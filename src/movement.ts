import type { Geometry, Tile } from './map.js'

export type Direction = 'up' | 'down' | 'left' | 'right'

export const DIRECTIONS: Record<Direction, Tile> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}

export type RejectReason = 'blocked' | 'restricted' | 'too_fast'

export type MoveResult = { ok: true; x: number; y: number } | { ok: false; reason: RejectReason }

/**
 * The only way to move: one tile in one direction. The server decides; a crafted client can't jump,
 * walk through walls, leave the map or step into a room its ticket doesn't allow (SRS 13.4).
 * `hallway` false (guests) also keeps them from leaving their room.
 */
export function step(geometry: Geometry, from: Tile, direction: Direction, allowedRooms: ReadonlySet<string>, hallway = true): MoveResult {
  const delta = DIRECTIONS[direction]
  const x = from.x + delta.x
  const y = from.y + delta.y

  if (geometry.isBlocked(x, y)) return { ok: false, reason: 'blocked' }

  const room = geometry.roomAt(x, y)
  if (room === null ? !hallway : !allowedRooms.has(room.id)) return { ok: false, reason: 'restricted' }

  return { ok: true, x, y }
}

/**
 * Walking speed limit: a small burst, then one step per `intervalMs`. Holding a key on a client that
 * sends faster than the server allows just gets `too_fast` answers; nobody can outrun others.
 */
export class StepBudget {
  private tokens: number
  private updatedAt: number

  constructor(
    private readonly intervalMs: number,
    private readonly burst: number,
    now: number,
  ) {
    this.tokens = burst
    this.updatedAt = now
  }

  take(now: number): boolean {
    this.tokens = Math.min(this.burst, this.tokens + (now - this.updatedAt) / this.intervalMs)
    this.updatedAt = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}
