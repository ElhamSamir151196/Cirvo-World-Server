import { describe, expect, it } from 'vitest'
import type { MapRoom } from '../src/map.js'
import { computeSpaces, type Placed, type Space } from '../src/spaces.js'

const room = (id: string, type: string): MapRoom => ({ id, slug: id, name: id, type, is_private: false, area: { x: 0, y: 0, width: 1, height: 1 } })
const rooms = new Map([room('open', 'open'), room('meet', 'meeting'), room('quiet', 'focus')].map((item) => [item.id, item]))
const at = (id: string, x: number, y: number, extra: Partial<Placed> = {}): Placed => ({ id, x, y, room: null, status: 'available', ...extra })

let counter = 0
const ids = () => `id-${++counter}`
const spaceOf = (result: Map<string, Space | null>, id: string) => result.get(id)?.id ?? null

describe('conversations', () => {
  it('groups people within the radius, chains included, and leaves loners out', () => {
    const result = computeSpaces([at('a', 0, 0), at('b', 3, 0), at('c', 5, 2), at('d', 20, 20)], rooms, 3, new Map(), ids)
    expect(spaceOf(result, 'a')).toMatch(/^near-id-/)
    expect(spaceOf(result, 'b')).toBe(spaceOf(result, 'a'))
    expect(spaceOf(result, 'c')).toBe(spaceOf(result, 'a'))
    expect(result.get('d')).toBeNull()
    expect(result.get('a')).toMatchObject({ kind: 'nearby', room: null })
  })

  it('does not group across walls, and keeps focus rooms quiet', () => {
    const result = computeSpaces([at('a', 0, 0), at('b', 1, 0, { room: 'open' }), at('c', 1, 1, { room: 'quiet' }), at('d', 2, 1, { room: 'quiet' })], rooms, 3, new Map(), ids)
    expect([...result.values()]).toEqual([null, null, null, null])
  })

  it('puts a whole meeting room together, busy people too; busy people elsewhere are left alone', () => {
    const result = computeSpaces([at('a', 0, 0, { room: 'meet' }), at('b', 9, 9, { room: 'meet', status: 'busy' }), at('c', 1, 1), at('d', 1, 2, { status: 'busy' })], rooms, 3, new Map(), ids)
    expect(result.get('a')).toEqual({ id: 'room-meet', kind: 'room', room: 'meet' })
    expect(spaceOf(result, 'b')).toBe('room-meet')
    expect(result.get('c')).toBeNull()
    expect(result.get('d')).toBeNull()
  })

  it('keeps a group id while people join, merge and split', () => {
    const first = computeSpaces([at('a', 0, 0), at('b', 1, 0)], rooms, 3, new Map(), ids)
    const group = spaceOf(first, 'a')

    const joined = computeSpaces([at('a', 0, 0), at('b', 1, 0), at('c', 2, 0)], rooms, 3, first, ids)
    expect(spaceOf(joined, 'c')).toBe(group)

    // A pair elsewhere, then everyone together: the bigger group's id wins.
    const pair = computeSpaces([at('x', 10, 0), at('y', 11, 0)], rooms, 3, new Map(), ids)
    const previous = new Map([...joined, ...pair])
    const merged = computeSpaces([at('a', 4, 0), at('b', 5, 0), at('c', 6, 0), at('x', 7, 0), at('y', 8, 0)], rooms, 3, previous, ids)
    expect(new Set([...merged.values()].map((space) => space?.id))).toEqual(new Set([group]))

    // Split: the larger part keeps the id, the other gets a new one.
    const split = computeSpaces([at('a', 0, 0), at('b', 1, 0), at('c', 2, 0), at('x', 20, 0), at('y', 21, 0)], rooms, 3, merged, ids)
    expect(spaceOf(split, 'a')).toBe(group)
    expect(spaceOf(split, 'x')).not.toBe(group)
    expect(spaceOf(split, 'x')).toBe(spaceOf(split, 'y'))
  })
})
