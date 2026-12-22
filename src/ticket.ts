import { errors, jwtVerify } from 'jose'

/** What a verified ticket (issued by the API, `POST /workspaces/{slug}/world/ticket`) tells us. */
export interface Ticket {
  id: string
  userId: string
  name: string
  role: string | null
  organizationId: string
  workspaceId: string
  rooms: Set<string>
  /** A guest from a guest link: stays inside their one room and only sees the people in it. */
  guest: boolean
  /** May write and read room messages: members always, guests when their link allows it. */
  chat: boolean
  /** May record rooms that allow it. */
  record: boolean
  /** When the visit ends (guests), in ms. */
  until: number | null
  expiresAt: number
}

export const ISSUER = 'cirvo-api'
export const AUDIENCE = 'cirvo-world'

/**
 * Checks signature (HS256, shared secret), issuer, audience and expiry, and that each ticket is used
 * once: a ticket copied from a log or a proxy can't open a second connection.
 */
export class TicketVerifier {
  private readonly key: Uint8Array
  private readonly used = new Map<string, number>()

  constructor(secret: string, private readonly now: () => number = Date.now) {
    this.key = new TextEncoder().encode(secret)
  }

  async verify(token: string): Promise<Ticket | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: new Date(this.now()),
        requiredClaims: ['jti', 'sub', 'exp', 'org', 'ws'],
      })

      const rooms = payload.rooms
      if (typeof payload.org !== 'string' || typeof payload.ws !== 'string' || !Array.isArray(rooms) || !rooms.every((room) => typeof room === 'string')) return null

      const guest = payload.guest === true
      const until = typeof payload.until === 'number' ? payload.until * 1000 : null
      if (guest && (rooms.length !== 1 || until === null)) return null

      this.forgetExpired()
      if (this.used.has(payload.jti!)) return null
      const expiresAt = payload.exp! * 1000
      this.used.set(payload.jti!, expiresAt)

      return {
        id: payload.jti!,
        userId: payload.sub!,
        name: typeof payload.name === 'string' ? payload.name : '',
        role: typeof payload.role === 'string' ? payload.role : null,
        organizationId: payload.org,
        workspaceId: payload.ws,
        rooms: new Set(rooms as string[]),
        guest,
        chat: !guest || payload.chat === true,
        record: !guest && payload.record === true,
        until,
        expiresAt,
      }
    } catch (error) {
      if (error instanceof errors.JOSEError) return null
      throw error
    }
  }

  private forgetExpired() {
    const now = this.now()
    for (const [id, expiresAt] of this.used) {
      if (expiresAt < now) this.used.delete(id)
    }
  }
}
