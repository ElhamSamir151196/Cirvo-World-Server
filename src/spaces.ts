import { randomUUID } from 'node:crypto'
import type { MapRoom } from './map.js'
import type { PlayerStatus } from './protocol.js'

/**
 * Conversations ("spaces") in the office, decided from where people stand:
 * - meeting and guest rooms: everyone inside talks together (`room-{room id}`), wherever they stand;
 * - focus rooms: quiet, no conversation;
 * - hallway, lobby and open rooms: people within `radius` tiles of each other, in the same area (walls
 *   stop sound), form a group (`near-{uuid}`); chains count (A near B, B near C → one group). Busy
 *   members are left out of these groups (they can still walk into a meeting).
 */
export type SpaceKind = 'nearby' | 'room'

export interface Space {
  id: string
  kind: SpaceKind
  /** The room the conversation is in (null = hallway). */
  room: string | null
}

export interface Placed {
  id: string
  x: number
  y: number
  room: string | null
  status: PlayerStatus
}

const ROOM_TYPES = new Set(['meeting', 'guest'])
const QUIET_TYPES = new Set(['focus'])

export const roomSpaceId = (roomId: string) => `room-${roomId}`

/**
 * Assigns every player their space (or none). `previous` keeps group ids stable: a group that grows,
 * shrinks or merges keeps the id most of its members already had, so their media connection stays.
 */
export function computeSpaces(players: Placed[], rooms: ReadonlyMap<string, MapRoom>, radius: number, previous: ReadonlyMap<string, Space | null>, newId: () => string = randomUUID): Map<string, Space | null> {
  const result = new Map<string, Space | null>(players.map((player) => [player.id, null]))
  const nearby: Placed[] = []

  for (const player of players) {
    const type = player.room ? rooms.get(player.room)?.type : undefined
    if (player.room && type && ROOM_TYPES.has(type)) result.set(player.id, { id: roomSpaceId(player.room), kind: 'room', room: player.room })
    else if (!(type && QUIET_TYPES.has(type)) && player.status === 'available') nearby.push(player)
  }

  // Union-find over pairs that can hear each other.
  const parent = nearby.map((_, index) => index)
  const find = (index: number): number => {
    const up = parent[index]!
    return up === index ? index : (parent[index] = find(up))
  }
  const limit = radius * radius
  for (let a = 0; a < nearby.length; a++) {
    for (let b = a + 1; b < nearby.length; b++) {
      const first = nearby[a]!
      const second = nearby[b]!
      const dx = first.x - second.x
      const dy = first.y - second.y
      if (first.room === second.room && dx * dx + dy * dy <= limit) parent[find(a)] = find(b)
    }
  }

  const groups = new Map<number, Placed[]>()
  nearby.forEach((player, index) => {
    const root = find(index)
    groups.set(root, [...(groups.get(root) ?? []), player])
  })

  // Biggest groups pick their id first, so a split leaves the old id with the larger part.
  const used = new Set<string>()
  const sorted = [...groups.values()].filter((group) => group.length > 1).toSorted((a, b) => b.length - a.length)
  for (const group of sorted) {
    const votes = new Map<string, number>()
    for (const player of group) {
      const space = previous.get(player.id)
      if (space?.kind === 'nearby' && !used.has(space.id)) votes.set(space.id, (votes.get(space.id) ?? 0) + 1)
    }
    const kept = [...votes.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]
    const id = kept ?? `near-${newId()}`
    used.add(id)
    for (const player of group) result.set(player.id, { id, kind: 'nearby', room: player.room })
  }

  return result
}
