import { describe, expect, it } from 'vitest'
import { TicketVerifier } from '../src/ticket.js'
import { BOARD, ORG, SECRET, STUDIO, ticket, WORKSPACE } from './helpers.js'

describe('tickets', () => {
  it('reads a valid ticket once', async () => {
    const verifier = new TicketVerifier(SECRET)
    const token = await ticket({ rooms: [STUDIO, BOARD], role: 'mentor' })

    const verified = await verifier.verify(token)
    expect(verified).toMatchObject({ userId: 'user-nour', name: 'Nour Khalil', role: 'mentor', organizationId: ORG, workspaceId: WORKSPACE })
    expect([...verified!.rooms]).toEqual([STUDIO, BOARD])

    // A replayed ticket is refused.
    expect(await verifier.verify(token)).toBeNull()
  })

  it('refuses expired, foreign and tampered tickets', async () => {
    const now = Date.now()
    const verifier = new TicketVerifier(SECRET, () => now + 61_000)
    expect(await verifier.verify(await ticket({}, now))).toBeNull()

    const fresh = new TicketVerifier(SECRET)
    expect(await fresh.verify(await ticket({ secret: 'x'.repeat(64) }))).toBeNull()
    expect(await fresh.verify(await ticket({ audience: 'someone-else' }))).toBeNull()

    const [header, payload, signature] = (await ticket()).split('.')
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString())
    const forged = Buffer.from(JSON.stringify({ ...claims, rooms: [STUDIO, BOARD] })).toString('base64url')
    expect(await fresh.verify(`${header}.${forged}.${signature}`)).toBeNull()
    expect(await fresh.verify('not-a-jwt')).toBeNull()
  })
})
