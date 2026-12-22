/**
 * The world model served by the API (`GET /internal/world/workspaces/{id}`), the same one the apps draw.
 * Coordinates are tiles, origin top-left. `collision` has one string per row: `#` blocked, `.` floor.
 */
export interface RoomArea {
  x: number
  y: number
  width: number
  height: number
}

export interface MapRoom {
  id: string
  slug: string
  name: string
  type: string
  is_private: boolean
  /** The room's rules allow recording. Missing: no (older API). */
  recording?: boolean
  area: RoomArea
}

export interface WorkspaceWorld {
  workspace: { id: string; organization_id: string; slug: string; name: string }
  heartbeat_interval_seconds: number
  version: string
  width: number
  height: number
  collision: string[]
  rooms: MapRoom[]
  spawn: { x: number; y: number }
  /** Guests who may be inside right now; others are disconnected. Missing: not checked (older API). */
  guests?: string[]
  /** Show everyone a notice when a recording starts. */
  recording_notice?: boolean
}

export interface Tile {
  x: number
  y: number
}

/** Fast lookups over a world model: walls and which room a tile belongs to. */
export class Geometry {
  readonly width: number
  readonly height: number
  private readonly blocked: Uint8Array
  /** Index into rooms + 1 for every tile (0 = no room). */
  private readonly roomIndex: Uint16Array

  constructor(readonly world: WorkspaceWorld) {
    this.width = world.width
    this.height = world.height
    this.blocked = new Uint8Array(this.width * this.height)
    this.roomIndex = new Uint16Array(this.width * this.height)

    for (let y = 0; y < this.height; y++) {
      const row = world.collision[y] ?? ''
      for (let x = 0; x < this.width; x++) {
        this.blocked[y * this.width + x] = row[x] === '.' ? 0 : 1
      }
    }

    world.rooms.forEach((room, index) => {
      const { x, y, width, height } = room.area
      for (let ry = y; ry < y + height; ry++) {
        for (let rx = x; rx < x + width; rx++) {
          if (this.inside(rx, ry)) this.roomIndex[ry * this.width + rx] = index + 1
        }
      }
    })
  }

  inside(x: number, y: number): boolean {
    return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < this.width && y < this.height
  }

  isBlocked(x: number, y: number): boolean {
    return !this.inside(x, y) || this.blocked[y * this.width + x] === 1
  }

  roomAt(x: number, y: number): MapRoom | null {
    if (!this.inside(x, y)) return null
    const index = this.roomIndex[y * this.width + x] ?? 0
    return index === 0 ? null : (this.world.rooms[index - 1] ?? null)
  }

  /** May someone allowed into `allowedRooms` (and the hallway, unless they are a guest) stand on this tile? */
  canStand(x: number, y: number, allowedRooms: ReadonlySet<string>, hallway = true): boolean {
    if (this.isBlocked(x, y)) return false
    const room = this.roomAt(x, y)
    return room === null ? hallway : allowedRooms.has(room.id)
  }

  /**
   * The standable tile closest to `from` (breadth-first), preferring tiles nobody occupies.
   * Used to place arrivals next to each other instead of on top of each other.
   */
  nearestFree(from: Tile, allowedRooms: ReadonlySet<string>, occupied: ReadonlySet<string> = new Set(), hallway = true): Tile | null {
    let fallback: Tile | null = null
    const start = { x: clamp(from.x, 0, this.width - 1), y: clamp(from.y, 0, this.height - 1) }
    const seen = new Set([key(start)])
    const queue: Tile[] = [start]

    for (let i = 0; i < queue.length; i++) {
      const tile = queue[i]!
      if (this.canStand(tile.x, tile.y, allowedRooms, hallway)) {
        if (!occupied.has(key(tile))) return tile
        fallback ??= tile
      }
      for (const [dx, dy] of DIRECTIONS) {
        const next = { x: tile.x + dx, y: tile.y + dy }
        if (this.inside(next.x, next.y) && !seen.has(key(next))) {
          seen.add(key(next))
          queue.push(next)
        }
      }
    }

    return fallback
  }
}

const DIRECTIONS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const

export const key = (tile: Tile) => `${tile.x}:${tile.y}`

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
