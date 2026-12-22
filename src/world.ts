import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { Geometry, key, type Tile, type WorkspaceWorld } from './map.js'
import { step, StepBudget, type Direction, type MoveResult } from './movement.js'
import type { ChatMessage, PlayerStatus, PlayerView, RecordRefusal, RoomRecording, ServerMessage } from './protocol.js'
import { computeSpaces, type Space } from './spaces.js'
import type { Ticket } from './ticket.js'

/** One open WebSocket of one member. */
export interface Connection {
  /** Reported to attendance as `connection_id`. */
  id: string
  socket: WebSocket
  ticket: Ticket
  alive: boolean
  budget: StepBudget
  /** When their latest room messages were sent (ms), to limit flooding. */
  chats: number[]
  /** The same for their emoji reactions. */
  reactions: number[]
  /** When they came in (ms). */
  since: number
}

export interface Player {
  view: PlayerView
  connection: Connection
  space: Space | null
  /** Guests: the players shown to them (their room only). Null: everyone. */
  sees: Set<string> | null
  /** The recording they were last told about. */
  recording: RoomRecording | null
  /** Where they raised their hand (room id; null = the hallway). */
  handRoom: string | null
}

/** A player whose conversation changed. */
export interface SpaceChange {
  player: Player
  from: Space | null
  to: Space | null
}

export const newConnectionId = () => `world-${randomUUID()}`

/**
 * The live state of one workspace: who is connected and where they stand. Everyone in the workspace
 * receives every change, so all clients show the same positions (SRS FR-VO-02). Guests are the exception:
 * they only hear about people in their own room.
 */
export class World {
  readonly players = new Map<string, Player>()
  geometry: Geometry
  /** Rooms being recorded, by room id. */
  private readonly recordings = new Map<string, RoomRecording>()

  constructor(model: WorkspaceWorld) {
    this.geometry = new Geometry(model)
  }

  get model(): WorkspaceWorld {
    return this.geometry.world
  }

  get version(): string {
    return this.model.version
  }

  /** Where someone arrives: members next to the spawn point, guests in the middle of their room (null = it isn't on the map). */
  arrival(ticket: Ticket): Tile | null {
    if (!ticket.guest) return this.geometry.nearestFree(this.model.spawn, ticket.rooms, this.occupied()) ?? this.model.spawn

    const area = this.model.rooms.find((room) => ticket.rooms.has(room.id))?.area
    if (!area) return null
    const middle = { x: area.x + Math.floor(area.width / 2), y: area.y + Math.floor(area.height / 2) }
    return this.geometry.nearestFree(middle, ticket.rooms, this.occupied(), false)
  }

  /** Places someone on the map; null when a guest's room isn't on it. */
  add(connection: Connection): Player | null {
    const { ticket } = connection
    const tile = this.arrival(ticket)
    if (!tile) return null
    const player: Player = {
      connection,
      space: null,
      recording: null,
      handRoom: null,
      sees: ticket.guest ? new Set([ticket.userId]) : null,
      view: {
        id: ticket.userId,
        name: ticket.name,
        role: ticket.role,
        x: tile.x,
        y: tile.y,
        dir: 'down',
        room: this.geometry.roomAt(tile.x, tile.y)?.id ?? null,
        status: 'available',
        idle: false,
        space: null,
        hand: null,
      },
    }
    this.players.set(ticket.userId, player)
    return player
  }

  /** Removes the member if this connection is still theirs (a replaced connection removes nothing). */
  remove(connection: Connection): boolean {
    const player = this.players.get(connection.ticket.userId)
    if (player?.connection !== connection) return false
    this.players.delete(connection.ticket.userId)
    return true
  }

  move(player: Player, direction: Direction, now: number): MoveResult {
    if (!player.connection.budget.take(now)) return { ok: false, reason: 'too_fast' }

    const result = step(this.geometry, player.view, direction, player.connection.ticket.rooms, !player.connection.ticket.guest)
    if (result.ok) {
      player.view.x = result.x
      player.view.y = result.y
      player.view.room = this.geometry.roomAt(result.x, result.y)?.id ?? null
    }
    player.view.dir = direction
    return result
  }

  setStatus(player: Player, status: PlayerStatus) {
    player.view.status = status
  }

  /** Raises or lowers a hand; everyone who sees them is told. */
  setHand(player: Player, up: boolean, now: number) {
    if (up === (player.view.hand !== null)) return
    player.view.hand = up ? now : null
    player.handRoom = player.view.room
    this.publish(player, { type: 'hand', id: player.view.id, hand: player.view.hand })
  }

  /** A raised hand is meant for the room it was raised in: it goes down when they walk in or out. */
  syncHands() {
    for (const player of this.players.values()) {
      if (player.view.hand !== null && player.view.room !== player.handRoom) this.setHand(player, false, 0)
    }
  }

  /**
   * Applies a new map / room setup. Members standing where they no longer may (a wall was added, the
   * room was removed or made private) are moved to the nearest place they may stand. Returns them.
   */
  update(model: WorkspaceWorld): Player[] {
    this.geometry = new Geometry(model)
    const moved: Player[] = []
    for (const player of this.players.values()) {
      const { x, y } = player.view
      const { rooms, guest } = player.connection.ticket
      if (!this.geometry.canStand(x, y, rooms, !guest)) {
        // A guest without a room left stays put: the server disconnects them (see `homeless`).
        const tile = this.geometry.nearestFree({ x, y }, rooms, this.occupied(), !guest) ?? (guest ? { x, y } : model.spawn)
        player.view.x = tile.x
        player.view.y = tile.y
        moved.push(player)
      }
      player.view.room = this.geometry.roomAt(player.view.x, player.view.y)?.id ?? null
    }
    return moved
  }

  /**
   * Recomputes who talks with whom (after anyone moved, arrived, left or changed status) and returns
   * the players whose conversation changed.
   */
  updateSpaces(radius: number): SpaceChange[] {
    const players = [...this.players.values()]
    const previous = new Map(players.map((player) => [player.view.id, player.space]))
    const rooms = new Map(this.model.rooms.map((room) => [room.id, room]))
    const next = computeSpaces(players.map((player) => player.view), rooms, radius, previous)

    const changes: SpaceChange[] = []
    for (const player of players) {
      const to = next.get(player.view.id) ?? null
      if ((player.space?.id ?? null) === (to?.id ?? null)) continue
      changes.push({ player, from: player.space, to })
      player.space = to
      player.view.space = to?.id ?? null
    }
    return changes
  }

  /** Guests who may no longer stand anywhere (their room was removed from the map). */
  homeless(): Player[] {
    return [...this.players.values()].filter(({ view, connection: { ticket } }) => ticket.guest && !this.geometry.canStand(view.x, view.y, ticket.rooms, false))
  }

  /** Everyone this player sees when they arrive. */
  viewsFor(viewer: Player): PlayerView[] {
    const visible = [...this.players.values()].filter((player) => !viewer.sees || this.sameRoom(viewer, player))
    if (viewer.sees) viewer.sees = new Set(visible.map((player) => player.view.id))
    return visible.map((player) => ({ ...player.view }))
  }

  /** To everyone, whatever they see. */
  broadcast(message: ServerMessage) {
    const frame = JSON.stringify(message)
    for (const player of this.players.values()) send(player.connection.socket, frame)
  }

  /**
   * News about one player. Guests get it while that player is in their room; when the player walks in or
   * out, guests see them arrive (`joined`) or go (`left`) instead.
   */
  publish(about: Player, message: ServerMessage, exceptUserId?: string) {
    const frame = JSON.stringify(message)
    for (const [userId, viewer] of this.players) {
      if (userId === exceptUserId) continue
      if (this.reveal(viewer, about)) send(viewer.connection.socket, frame)
    }
  }

  /** Someone left the office. */
  publishLeft(id: string) {
    for (const viewer of this.players.values()) {
      if (!viewer.sees || viewer.sees.delete(id)) send(viewer.connection.socket, { type: 'left', id })
    }
  }

  /** Who talks with whom: guests only learn about the people they see. */
  publishSpaces(changes: SpaceChange[]) {
    const all = changes.map(({ player, to }) => [player.view.id, to?.id ?? null] as const)
    const frame = JSON.stringify({ type: 'spaces', players: Object.fromEntries(all) })
    for (const viewer of this.players.values()) {
      if (!viewer.sees) {
        send(viewer.connection.socket, frame)
        continue
      }
      const seen = all.filter(([id]) => viewer.sees!.has(id))
      if (seen.length > 0) send(viewer.connection.socket, { type: 'spaces', players: Object.fromEntries(seen) })
    }
  }

  /** To everyone in the room who may chat, the sender included. */
  publishChat(message: ChatMessage) {
    const frame = JSON.stringify({ type: 'chat', ...message })
    for (const { view, connection } of this.players.values()) {
      if (view.room === message.room && connection.ticket.chat) send(connection.socket, frame)
    }
  }

  /** Starts recording the room the player is in; the reason when they can't. */
  startRecording({ view, connection }: Player, now: number): RecordRefusal | null {
    if (!connection.ticket.record) return 'not_allowed'
    if (!view.room) return 'no_room'
    if (!this.model.rooms.find((room) => room.id === view.room)?.recording) return 'not_allowed'
    const current = this.recordings.get(view.room)
    if (current && current.by !== view.id) return 'busy'
    if (!current) this.recordings.set(view.room, { room: view.room, by: view.id, name: view.name, since: now, notice: this.model.recording_notice ?? true })
    return null
  }

  stopRecording(playerId: string) {
    for (const [room, recording] of this.recordings) if (recording.by === playerId) this.recordings.delete(room)
  }

  /**
   * After anyone moved, arrived or left, or the rooms changed: a recording ends when whoever records it
   * leaves the room or the room stops allowing it, and everyone hears about the recording of the room they are in.
   */
  syncRecordings() {
    for (const [id, { by }] of this.recordings) {
      if (this.players.get(by)?.view.room !== id || !this.model.rooms.find((room) => room.id === id)?.recording) this.recordings.delete(id)
    }
    for (const player of this.players.values()) {
      const recording = (player.view.room && this.recordings.get(player.view.room)) || null
      if (recording === player.recording) continue
      player.recording = recording
      send(player.connection.socket, { type: 'recording', recording })
    }
  }

  /** After the rooms changed: brings what guests see up to date. */
  refreshGuestViews() {
    for (const viewer of this.players.values()) {
      if (viewer.sees) for (const player of this.players.values()) this.reveal(viewer, player)
    }
  }

  /** Does the viewer already see this player (and still may)? Sends `joined` / `left` when that changes. */
  private reveal(viewer: Player, about: Player): boolean {
    if (!viewer.sees) return true
    const { id } = about.view
    const now = this.sameRoom(viewer, about)
    const before = viewer.sees.has(id)
    if (now && !before) {
      viewer.sees.add(id)
      send(viewer.connection.socket, { type: 'joined', player: { ...about.view } })
    } else if (!now && before) {
      viewer.sees.delete(id)
      send(viewer.connection.socket, { type: 'left', id })
    }
    return now && before
  }

  private sameRoom(viewer: Player, other: Player): boolean {
    return viewer === other || (viewer.view.room !== null && viewer.view.room === other.view.room)
  }

  private occupied(): Set<string> {
    return new Set([...this.players.values()].map((player) => key(player.view)))
  }
}

export function send(socket: WebSocket, message: ServerMessage | string) {
  if (socket.readyState === socket.OPEN) socket.send(typeof message === 'string' ? message : JSON.stringify(message))
}
