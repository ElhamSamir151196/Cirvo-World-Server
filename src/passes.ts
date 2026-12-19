import { SignJWT } from 'jose'
import type { Space } from './spaces.js'

export const PASS_ISSUER = 'cirvo-world'
export const PASS_AUDIENCE = 'cirvo-api'
export const PASS_TTL_SECONDS = 60

export interface PassSubject {
  userId: string
  organizationId: string
  workspaceId: string
}

/**
 * Media passes: proof for the API that a member is in a conversation right now (signed with the
 * shared WORLD_TICKET_SECRET). The client trades it for a media join token (`POST /media/token`).
 */
export class PassSigner {
  private readonly key: Uint8Array

  constructor(secret: string, private readonly now: () => number = Date.now) {
    this.key = new TextEncoder().encode(secret)
  }

  sign(subject: PassSubject, space: Space): Promise<string> {
    const issuedAt = Math.floor(this.now() / 1000)
    return new SignJWT({ org: subject.organizationId, ws: subject.workspaceId, space: space.id, kind: space.kind, room: space.room })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(PASS_ISSUER)
      .setAudience(PASS_AUDIENCE)
      .setSubject(subject.userId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + PASS_TTL_SECONDS)
      .sign(this.key)
  }
}
