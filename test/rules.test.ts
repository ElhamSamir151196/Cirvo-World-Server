import { describe, expect, it } from 'vitest'
import { Geometry } from '../src/map.js'
import { step, StepBudget } from '../src/movement.js'
import { parseClientMessage } from '../src/protocol.js'
import { BOARD, STUDIO, worldModel } from './helpers.js'

describe('geometry and movement', () => {
  const geometry = new Geometry(worldModel())
  const studioOnly = new Set([STUDIO])

  it('knows walls, the map edge and rooms', () => {
    expect(geometry.isBlocked(0, 0)).toBe(true)
    expect(geometry.isBlocked(1, 1)).toBe(false)
    expect(geometry.isBlocked(-1, 3)).toBe(true)
    expect(geometry.isBlocked(10, 3)).toBe(true)
    expect(geometry.isBlocked(1.5, 1)).toBe(true)
    expect(geometry.roomAt(2, 2)?.id).toBe(STUDIO)
    expect(geometry.roomAt(6, 1)?.id).toBe(BOARD)
    expect(geometry.roomAt(4, 3)).toBeNull()
  })

  it('moves one tile and refuses walls and rooms the ticket does not allow', () => {
    expect(step(geometry, { x: 4, y: 3 }, 'left', studioOnly)).toEqual({ ok: true, x: 3, y: 3 })
    expect(step(geometry, { x: 4, y: 3 }, 'up', studioOnly)).toEqual({ ok: false, reason: 'blocked' })
    expect(step(geometry, { x: 3, y: 3 }, 'up', studioOnly)).toEqual({ ok: true, x: 3, y: 2 })
    // Into the private board room: only with it in the ticket.
    expect(step(geometry, { x: 5, y: 3 }, 'up', studioOnly)).toEqual({ ok: false, reason: 'restricted' })
    expect(step(geometry, { x: 5, y: 3 }, 'up', new Set([STUDIO, BOARD]))).toEqual({ ok: true, x: 5, y: 2 })
    // The corridor tile at (8, 1) is outside any room.
    expect(geometry.canStand(8, 1, new Set())).toBe(true)
  })

  it('finds the nearest free tile, skipping occupied and forbidden ones', () => {
    expect(geometry.nearestFree({ x: 4, y: 3 }, studioOnly)).toEqual({ x: 4, y: 3 })
    const next = geometry.nearestFree({ x: 4, y: 3 }, studioOnly, new Set(['4:3']))
    expect(next).not.toEqual({ x: 4, y: 3 })
    expect(geometry.canStand(next!.x, next!.y, studioOnly)).toBe(true)
    // From inside a forbidden room, out to an allowed tile.
    const out = geometry.nearestFree({ x: 6, y: 1 }, studioOnly)!
    expect(geometry.roomAt(out.x, out.y)?.id).not.toBe(BOARD)
  })

  it('limits walking speed after a short burst', () => {
    const budget = new StepBudget(100, 3, 0)
    expect([budget.take(0), budget.take(0), budget.take(0), budget.take(0)]).toEqual([true, true, true, false])
    expect(budget.take(50)).toBe(false)
    expect(budget.take(100)).toBe(true)
    expect(budget.take(10_000) && budget.take(10_000) && budget.take(10_000)).toBe(true)
    expect(budget.take(10_000)).toBe(false)
  })
})

describe('client messages', () => {
  it('accepts only well-formed messages', () => {
    expect(parseClientMessage('{"type":"move","dir":"up","seq":4}')).toEqual({ type: 'move', dir: 'up', seq: 4 })
    expect(parseClientMessage('{"type":"move","dir":"north","seq":4}')).toBeNull()
    expect(parseClientMessage('{"type":"move","dir":"up","x":40,"y":2}')).toBeNull()
    expect(parseClientMessage('{"type":"teleport","x":1,"y":1}')).toBeNull()
    expect(parseClientMessage('{"type":"status","status":"busy"}')).toEqual({ type: 'status', status: 'busy' })
    expect(parseClientMessage('{"type":"status","status":"invisible"}')).toBeNull()
    expect(parseClientMessage('{"type":"idle","idle":"yes"}')).toBeNull()
    expect(parseClientMessage('not json')).toBeNull()
    expect(parseClientMessage('null')).toBeNull()
    expect(parseClientMessage('{"type":"auth","ticket":""}')).toBeNull()
  })
})
