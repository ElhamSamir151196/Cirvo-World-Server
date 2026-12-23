import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { MediaLeftReporter, PresenceReporter, type PresenceType, type WorldApi } from './api.js'
import type { Config } from './config.js'
import { StepBudget } from './movement.js'
import { CloseCode, parseClientMessage, type ChatRefusal, type Reaction, type ClientMessage, type ErrorCode } from './protocol.js'
import { PassSigner } from './passes.js'
import { TicketVerifier, type Ticket } from './ticket.js'
import { newConnectionId, send, World, type Connection, type Player } from './world.js'

interface LoadedWorld {
  world: World
  timers: NodeJS.Timeout[]
  unloadTimer: NodeJS.Timeout | null
}

interface Socket {
  socket: WebSocket
  alive: boolean
  connection: Connection | null
  messages: { second: number; count: number }
}

export interface WorldServer {
  port: number
  /** Live counters for /health and tests. */
  stats(): { worlds: number; players: number; pendingPresence: number }
  close(): Promise<void>
}

export interface Dependencies {
  config: Config
  api: WorldApi
  log?: (message: string) => void
  now?: () => number
}

/**
 * HTTP server with `GET /health` and the WebSocket endpoint. Worlds (one per workspace) are loaded from
 * the API when their first member arrives and unloaded a minute after the last one leaves.
 */
export async function startWorldServer({ config, api, log = console.log, now = Date.now }: Dependencies): Promise<WorldServer> {
  const tickets = new TicketVerifier(config.ticketSecret, now)
  const reporter = new PresenceReporter(api, log)
  const mediaLeft = new MediaLeftReporter(api, log)
  const passes = new PassSigner(config.ticketSecret, now)
  const worlds = new Map<string, LoadedWorld>()
  const loading = new Map<string, Promise<LoadedWorld | null>>()
  const sockets = new Set<Socket>()

  const http: Server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ status: 'ok', ...stats() }))
      return
    }
    response.writeHead(404).end()
  })

  const wss = new WebSocketServer({
    server: http,
    maxPayload: 4 * 1024,
    verifyClient: ({ origin }: { origin?: string }) => !origin || config.allowedOrigins.length === 0 || config.allowedOrigins.includes(origin),
  })

  // Attendance is for members only; of guests the API just keeps whether they are here (idle doesn't matter).
  const report = (connection: Connection, type: PresenceType) => {
    if (connection.ticket.guest && type.startsWith('idle')) return
    reporter.push({
      event_id: randomUUID(),
      user_id: connection.ticket.userId,
      organization_id: connection.ticket.organizationId,
      connection_id: connection.id,
      type,
    })
  }

  const leftSpace = (connection: Connection, space: string) =>
    mediaLeft.push({
      user_id: connection.ticket.userId,
      organization_id: connection.ticket.organizationId,
      workspace_id: connection.ticket.workspaceId,
      space,
    })

  const stats = () => ({
    worlds: worlds.size,
    players: [...worlds.values()].reduce((sum, loaded) => sum + loaded.world.players.size, 0),
    pendingPresence: reporter.pending,
  })

  // --- Worlds -------------------------------------------------------------------------------------

  function load(workspaceId: string): Promise<LoadedWorld | null> {
    const existing = worlds.get(workspaceId)
    if (existing) return Promise.resolve(existing)

    let pending = loading.get(workspaceId)
    if (!pending) {
      pending = api
        .workspace(workspaceId)
        .then((model) => {
          if (!model) return null
          const loaded: LoadedWorld = { world: new World(model), timers: [], unloadTimer: null }
          loaded.timers.push(setInterval(() => heartbeat(loaded), Math.max(config.minHeartbeatMs, (model.heartbeat_interval_seconds || 30) * 1000)), setInterval(() => void refresh(workspaceId, loaded), config.refreshIntervalMs))
          worlds.set(workspaceId, loaded)
          return loaded
        })
        .catch((error: Error) => {
          log(`workspace ${workspaceId} not loaded: ${error.message}`)
          return null
        })
        .finally(() => loading.delete(workspaceId))
      loading.set(workspaceId, pending)
    }
    return pending
  }

  /** Server-confirmed heartbeats: only connections that answered the last ping count. */
  function heartbeat(loaded: LoadedWorld) {
    for (const player of loaded.world.players.values()) {
      if (player.connection.alive) report(player.connection, 'heartbeat')
    }
  }

  async function refresh(workspaceId: string, loaded: LoadedWorld) {
    const askedAt = now()
    try {
      const model = await api.workspace(workspaceId)
      if (!model) {
        for (const player of loaded.world.players.values()) close(player.connection.socket, CloseCode.WorldUnavailable, 'world_unavailable')
        return
      }
      // Guests whose visit ended (revoked link, room closed to guests). Someone who came in after we asked isn't in the answer yet.
      const { guests } = model
      if (guests) {
        for (const { connection } of loaded.world.players.values()) {
          if (connection.ticket.guest && connection.since < askedAt && !guests.includes(connection.ticket.userId)) evict(connection)
        }
      }
      loaded.world.model.recording_notice = model.recording_notice
      if (model.version === loaded.world.version) return

      for (const player of loaded.world.update(model)) {
        loaded.world.publish(player, { type: 'moved', id: player.view.id, x: player.view.x, y: player.view.y, dir: player.view.dir, room: player.view.room })
      }
      for (const { connection } of loaded.world.homeless()) evict(connection)
      loaded.world.refreshGuestViews()
      loaded.world.broadcast({ type: 'world_updated', version: model.version })
      loaded.world.syncHands()
      loaded.world.syncRecordings()
      spaces(loaded.world)
    } catch (error) {
      log(`workspace ${workspaceId} not refreshed: ${(error as Error).message}`)
    }
  }

  function scheduleUnload(workspaceId: string, loaded: LoadedWorld) {
    if (loaded.world.players.size > 0 || loaded.unloadTimer) return
    loaded.unloadTimer = setTimeout(() => {
      if (loaded.world.players.size > 0) {
        loaded.unloadTimer = null
        return
      }
      loaded.timers.forEach(clearInterval)
      worlds.delete(workspaceId)
    }, config.idleWorldMs)
  }

  // --- Connections --------------------------------------------------------------------------------

  wss.on('connection', (socket: WebSocket, _request: IncomingMessage) => {
    const state: Socket = { socket, alive: true, connection: null, messages: { second: 0, count: 0 } }
    sockets.add(state)

    const authTimer = setTimeout(() => close(socket, CloseCode.AuthTimeout, 'auth_timeout'), config.authTimeoutMs)
    let authenticating = false

    socket.on('pong', () => {
      state.alive = true
      if (state.connection) state.connection.alive = true
    })

    socket.on('message', (data: RawData, isBinary: boolean) => {
      const second = Math.floor(now() / 1000)
      if (state.messages.second !== second) state.messages = { second, count: 0 }
      if (++state.messages.count > config.maxMessagesPerSecond) return close(socket, CloseCode.RateLimited, 'rate_limited')

      const message = isBinary ? null : parseClientMessage(data.toString())
      if (!message) return close(socket, CloseCode.BadMessage, 'bad_message')

      if (!state.connection) {
        if (message.type !== 'auth' || authenticating) return close(socket, CloseCode.Unauthorized, 'unauthorized')
        authenticating = true
        void authenticate(state, message.ticket).finally(() => clearTimeout(authTimer))
        return
      }

      handle(state.connection, message)
    })

    socket.on('close', () => {
      clearTimeout(authTimer)
      sockets.delete(state)
      if (state.connection) disconnect(state.connection)
    })
    socket.on('error', () => socket.terminate())
  })

  async function authenticate(state: Socket, token: string) {
    const ticket = await tickets.verify(token)
    if (!ticket) return close(state.socket, CloseCode.Unauthorized, 'unauthorized')

    const loaded = await load(ticket.workspaceId)
    if (state.socket.readyState !== state.socket.OPEN) return
    if (!loaded || loaded.world.model.workspace.organization_id !== ticket.organizationId) return close(state.socket, CloseCode.WorldUnavailable, 'world_unavailable')

    if (loaded.unloadTimer) {
      clearTimeout(loaded.unloadTimer)
      loaded.unloadTimer = null
    }
    // A guest's room may be newer than our copy of the map.
    if (ticket.guest && !loaded.world.arrival(ticket)) {
      await refresh(ticket.workspaceId, loaded)
      if (state.socket.readyState !== state.socket.OPEN) return scheduleUnload(ticket.workspaceId, loaded)
      if (!loaded.world.arrival(ticket)) {
        scheduleUnload(ticket.workspaceId, loaded)
        return close(state.socket, CloseCode.WorldUnavailable, 'world_unavailable')
      }
    }
    join(state, ticket, loaded.world)
  }

  function join(state: Socket, ticket: Ticket, world: World) {
    // One avatar per member: a second tab or device takes over and the first one is closed.
    const previous = world.players.get(ticket.userId)
    if (previous) {
      close(previous.connection.socket, CloseCode.Replaced, 'replaced')
      if (previous.space) leftSpace(previous.connection, previous.space.id)
      // The new tab isn't the one that was recording.
      world.stopRecording(ticket.userId)
    }

    const connection: Connection = {
      id: newConnectionId(),
      socket: state.socket,
      ticket,
      alive: true,
      budget: new StepBudget(config.stepIntervalMs, config.stepBurst, now()),
      chats: [],
      reactions: [],
      since: now(),
    }
    const player = world.add(connection)
    if (!player) return close(state.socket, CloseCode.WorldUnavailable, 'world_unavailable')
    state.connection = connection

    send(state.socket, { type: 'welcome', you: ticket.userId, version: world.version, players: world.viewsFor(player) })
    world.publish(player, { type: 'joined', player: { ...player.view } }, ticket.userId)
    report(connection, 'joined')
    world.syncRecordings()
    spaces(world)
  }

  // --- Conversations ------------------------------------------------------------------------------

  /** Recomputes conversations; tells everyone who talks with whom, and each changed player their pass. */
  function spaces(world: World) {
    const changes = world.updateSpaces(config.proximityRadius)
    if (changes.length === 0) return

    world.publishSpaces(changes)
    for (const { player, from } of changes) {
      if (from) leftSpace(player.connection, from.id)
      void sendMedia(player)
    }
  }

  async function sendMedia(player: Player) {
    const space = player.space
    if (!space) return send(player.connection.socket, { type: 'media', space: null })

    const { ticket } = player.connection
    const pass = await passes.sign({ userId: ticket.userId, organizationId: ticket.organizationId, workspaceId: ticket.workspaceId }, space)
    // They may have walked on while the pass was signed: only the current conversation counts.
    if (player.space?.id === space.id) send(player.connection.socket, { type: 'media', space: { ...space, pass } })
  }

  function handle(connection: Connection, message: ClientMessage) {
    const loaded = worlds.get(connection.ticket.workspaceId)
    const player = loaded?.world.players.get(connection.ticket.userId)
    if (!loaded || player?.connection !== connection) return

    switch (message.type) {
      case 'move':
        return move(loaded.world, player, message.dir, message.seq)
      case 'status':
        loaded.world.setStatus(player, message.status)
        loaded.world.publish(player, { type: 'presence', id: player.view.id, status: player.view.status, idle: player.view.idle })
        return spaces(loaded.world)
      case 'chat':
        return chat(loaded.world, player, message.text)
      case 'record':
        return record(loaded.world, player, message.on)
      case 'react':
        return react(loaded.world, player, message.emoji)
      case 'hand':
        return loaded.world.setHand(player, message.up, now())
      case 'access':
        return void updateAccess(connection, message.ticket)
      case 'media_pass':
        return void sendMedia(player)
      case 'idle':
        if (player.view.idle === message.idle) return
        player.view.idle = message.idle
        report(connection, message.idle ? 'idle_started' : 'idle_ended')
        return loaded.world.publish(player, { type: 'presence', id: player.view.id, status: player.view.status, idle: player.view.idle })
      case 'ping':
        return send(connection.socket, { type: 'pong' })
      case 'leave':
        return close(connection.socket, CloseCode.Normal, 'leave')
      case 'auth':
        return close(connection.socket, CloseCode.BadMessage, 'bad_message')
    }
  }

  /** Which rooms they may enter changed: a fresh ticket replaces the old one, without leaving the office. */
  async function updateAccess(connection: Connection, token: string) {
    const ticket = await tickets.verify(token)
    const { userId, workspaceId, organizationId, guest } = connection.ticket
    // The app reconnects with a new ticket after this.
    if (!ticket || guest || ticket.guest || ticket.userId !== userId || ticket.workspaceId !== workspaceId || ticket.organizationId !== organizationId) {
      return close(connection.socket, CloseCode.Unauthorized, 'unauthorized')
    }
    connection.ticket = ticket
    send(connection.socket, { type: 'access', rooms: [...ticket.rooms] })
  }

  /** Passes a message on to the room. Nothing is kept: people who come in later don't see it. */
  function chat(world: World, player: Player, text: string) {
    const { connection, view } = player
    const refuse = (reason: ChatRefusal) => send(connection.socket, { type: 'chat_refused', reason })
    if (!connection.ticket.chat) return refuse('not_allowed')
    if (!view.room) return refuse('no_room')

    const at = now()
    connection.chats = connection.chats.filter((sent) => sent > at - config.chatWindowMs)
    if (connection.chats.length >= config.chatBurst) return refuse('too_fast')
    connection.chats.push(at)
    world.publishChat({ id: randomUUID(), from: view.id, name: view.name, room: view.room, text, at })
  }

  /** Shows an emoji next to someone, to everyone who sees them. Nobody needs an answer when there are too many. */
  function react(world: World, player: Player, emoji: Reaction) {
    const { connection, view } = player
    const at = now()
    connection.reactions = connection.reactions.filter((sent) => sent > at - config.reactionWindowMs)
    if (connection.reactions.length >= config.reactionBurst) return
    connection.reactions.push(at)
    world.publish(player, { type: 'reaction', id: view.id, emoji })
  }

  /** The recording itself is made by the host's browser; this decides who may, and makes sure the room knows. */
  function record(world: World, player: Player, on: boolean) {
    const refused = on ? world.startRecording(player, now()) : null
    if (refused) return send(player.connection.socket, { type: 'record_refused', reason: refused })
    if (!on) world.stopRecording(player.view.id)
    world.syncRecordings()
  }

  function move(world: World, player: Player, direction: Parameters<World['move']>[1], seq: number) {
    const result = world.move(player, direction, now())
    const { id, x, y, dir, room } = player.view
    if (!result.ok) return send(player.connection.socket, { type: 'rejected', seq, reason: result.reason, x, y })

    send(player.connection.socket, { type: 'moved', id, x, y, dir, room, seq })
    world.publish(player, { type: 'moved', id, x, y, dir, room }, id)
    world.syncHands()
    world.syncRecordings()
    spaces(world)
  }

  function disconnect(connection: Connection) {
    const workspaceId = connection.ticket.workspaceId
    const loaded = worlds.get(workspaceId)
    const player = loaded?.world.players.get(connection.ticket.userId)
    if (loaded?.world.remove(connection)) {
      loaded.world.publishLeft(connection.ticket.userId)
      if (player?.space) leftSpace(connection, player.space.id)
      loaded.world.syncRecordings()
      spaces(loaded.world)
    }
    report(connection, 'left')
    if (loaded) scheduleUnload(workspaceId, loaded)
  }

  /** Ends a guest's visit at once, without waiting for their side to close. */
  function evict(connection: Connection) {
    for (const state of sockets) if (state.connection === connection) state.connection = null
    disconnect(connection)
    close(connection.socket, CloseCode.AccessEnded, 'access_ended')
  }

  // --- Liveness, presence and lifecycle -----------------------------------------------------------

  const pingTimer = setInterval(() => {
    for (const state of sockets) {
      const until = state.connection?.ticket.until
      if (state.connection && until && until <= now()) {
        evict(state.connection)
        continue
      }
      if (!state.alive) {
        state.socket.terminate()
        continue
      }
      state.alive = false
      if (state.connection) state.connection.alive = false
      state.socket.ping()
    }
  }, config.pingIntervalMs)

  const flushTimer = setInterval(() => {
    void reporter.flush()
    void mediaLeft.flush()
  }, config.presenceFlushMs)

  await new Promise<void>((resolve) => http.listen(config.port, resolve))
  const port = (http.address() as AddressInfo).port

  return {
    port,
    stats,
    async close() {
      clearInterval(pingTimer)
      clearInterval(flushTimer)
      for (const state of sockets) close(state.socket, CloseCode.ShuttingDown, 'shutting_down')
      // Let the close handlers queue their `left` events, then deliver what we can.
      await new Promise((resolve) => setTimeout(resolve, 50))
      for (const loaded of worlds.values()) {
        loaded.timers.forEach(clearInterval)
        if (loaded.unloadTimer) clearTimeout(loaded.unloadTimer)
      }
      worlds.clear()
      await Promise.all([reporter.flush(), mediaLeft.flush()])
      for (const state of sockets) state.socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => http.close(() => resolve())))
    },
  }
}

function close(socket: WebSocket, code: number, reason: ErrorCode | 'leave' | 'shutting_down') {
  if (socket.readyState !== socket.OPEN) return
  if (code >= 4000) send(socket, { type: 'error', code: reason as ErrorCode })
  socket.close(code, reason)
}
