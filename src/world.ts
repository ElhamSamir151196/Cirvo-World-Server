import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { Geometry, key, type WorkspaceWorld } from './map.js'
import { step, StepBudget, type Direction, type MoveResult } from './movement.js'
import type { PlayerStatus, PlayerView, ServerMessage } from './protocol.js'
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
}

export interface Player {
  view: PlayerView
  connection: Connection
  space: Space | null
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
 * receives every change, so all clients show the same positions (SRS FR-VO-02).
 */
export class World {
  readonly players = new Map<string, Player>()
  geometry: Geometry

  constructor(model: WorkspaceWorld) {
    this.geometry = new Geometry(model)
  }

  get model(): WorkspaceWorld {
    return this.geometry.world
  }

  get version(): string {
    return this.model.version
  }

  /** Places a member next to the spawn point (on a free tile when there is one). */
  add(connection: Connection): Player {
    const { ticket } = connection
    const tile = this.geometry.nearestFree(this.model.spawn, ticket.rooms, this.occupied()) ?? this.model.spawn
    const player: Player = {
      connection,
      space: null,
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

    const result = step(this.geometry, player.view, direction, player.connection.ticket.rooms)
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

  /**
   * Applies a new map / room setup. Members standing where they no longer may (a wall was added, the
   * room was removed or made private) are moved to the nearest place they may stand. Returns them.
   */
  update(model: WorkspaceWorld): Player[] {
    this.geometry = new Geometry(model)
    const moved: Player[] = []
    for (const player of this.players.values()) {
      const { x, y } = player.view
      if (!this.geometry.canStand(x, y, player.connection.ticket.rooms)) {
        const tile = this.geometry.nearestFree({ x, y }, player.connection.ticket.rooms, this.occupied()) ?? model.spawn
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

  views(): PlayerView[] {
    return [...this.players.values()].map((player) => ({ ...player.view }))
  }

  broadcast(message: ServerMessage, exceptUserId?: string) {
    const frame = JSON.stringify(message)
    for (const [userId, player] of this.players) {
      if (userId !== exceptUserId) send(player.connection.socket, frame)
    }
  }

  private occupied(): Set<string> {
    return new Set([...this.players.values()].map((player) => key(player.view)))
  }
}

export function send(socket: WebSocket, message: ServerMessage | string) {
  if (socket.readyState === socket.OPEN) socket.send(typeof message === 'string' ? message : JSON.stringify(message))
}
