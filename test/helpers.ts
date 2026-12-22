import { SignJWT } from 'jose'
import WebSocket from 'ws'
import type { MediaLeftEvent, PresenceEvent, WorldApi } from '../src/api.js'
import { defaults, type Config } from '../src/config.js'
import type { WorkspaceWorld } from '../src/map.js'
import type { ServerMessage } from '../src/protocol.js'
import { AUDIENCE, ISSUER } from '../src/ticket.js'

export const SECRET = 's'.repeat(64)
export const ORG = '0193aaaa-0000-7000-8000-000000000001'
export const WORKSPACE = '0193aaaa-0000-7000-8000-0000000000aa'
export const STUDIO = 'room-studio'
export const BOARD = 'room-board'

/**
 *   0123456789
 * 0 ##########
 * 1 #SSS#BBB.#   S = Studio A (public), B = Board room (private)
 * 2 #SSS#BBB.#
 * 3 #.......##
 * 4 ##########
 */
export function worldModel(overrides: Partial<WorkspaceWorld> = {}): WorkspaceWorld {
  return {
    workspace: { id: WORKSPACE, organization_id: ORG, slug: 'acme', name: 'Acme' },
    heartbeat_interval_seconds: 30,
    version: 'v1',
    width: 10,
    height: 5,
    collision: ['##########', '#...#....#', '#...#....#', '#.......##', '##########'],
    rooms: [
      { id: STUDIO, slug: 'studio-a', name: 'Studio A', type: 'open', is_private: false, area: { x: 1, y: 1, width: 3, height: 2 } },
      { id: BOARD, slug: 'board-room', name: 'Board room', type: 'meeting', is_private: true, recording: true, area: { x: 5, y: 1, width: 3, height: 2 } },
    ],
    spawn: { x: 4, y: 3 },
    ...overrides,
  }
}

export class FakeApi implements WorldApi {
  events: PresenceEvent[] = []
  mediaLeftEvents: MediaLeftEvent[] = []
  worlds = new Map<string, WorkspaceWorld>([[WORKSPACE, worldModel()]])
  failPresence = false

  async workspace(id: string) {
    return this.worlds.get(id) ?? null
  }

  async presence(events: PresenceEvent[]) {
    if (this.failPresence) throw new Error('API down')
    this.events.push(...events)
  }

  async mediaLeft(events: MediaLeftEvent[]) {
    this.mediaLeftEvents.push(...events)
  }
}

export const testConfig = (overrides: Partial<Config> = {}): Config => ({
  ...defaults,
  port: 0,
  apiUrl: 'http://api.test',
  ticketSecret: SECRET,
  serviceKey: 'service-key',
  allowedOrigins: [],
  presenceFlushMs: 20,
  ...overrides,
})

export interface TicketClaims {
  sub?: string
  name?: string
  role?: string
  org?: string
  ws?: string
  rooms?: string[]
  jti?: string
  guest?: boolean
  chat?: boolean
  record?: boolean
  until?: number
  expiresIn?: number
  secret?: string
  audience?: string
}

let counter = 0

export function ticket(claims: TicketClaims = {}, now = Date.now()) {
  counter += 1
  const iat = Math.floor(now / 1000)
  return new SignJWT({
    name: claims.name ?? 'Nour Khalil',
    role: claims.role ?? 'student',
    org: claims.org ?? ORG,
    ws: claims.ws ?? WORKSPACE,
    rooms: claims.rooms ?? [STUDIO],
    ...(claims.record && { record: true }),
    ...(claims.guest && { guest: true, until: claims.until ?? iat + 3600, chat: claims.chat ?? true }),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(ISSUER)
    .setAudience(claims.audience ?? AUDIENCE)
    .setSubject(claims.sub ?? 'user-nour')
    .setJti(claims.jti ?? `ticket-${counter}`)
    .setIssuedAt(iat)
    .setExpirationTime(iat + (claims.expiresIn ?? 60))
    .sign(new TextEncoder().encode(claims.secret ?? SECRET))
}

/** A test client that records every frame and lets a test wait for a specific one. */
export class Client {
  readonly messages: ServerMessage[] = []
  closed: { code: number; reason: string } | null = null
  private waiters: { match: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = []
  private closeWaiters: ((c: { code: number; reason: string }) => void)[] = []

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage
      this.messages.push(message)
      this.waiters = this.waiters.filter((waiter) => {
        if (!waiter.match(message)) return true
        waiter.resolve(message)
        return false
      })
    })
    socket.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() }
      this.closeWaiters.forEach((resolve) => resolve(this.closed!))
    })
  }

  static connect(port: number, headers: Record<string, string> = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers })
      socket.once('open', () => resolve(new Client(socket)))
      socket.once('error', reject)
    })
  }

  send(message: unknown) {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message))
  }

  next<T extends ServerMessage['type']>(type: T, match: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true): Promise<Extract<ServerMessage, { type: T }>> {
    const found = this.messages.find((message) => message.type === type && match(message as Extract<ServerMessage, { type: T }>))
    if (found) {
      this.messages.splice(this.messages.indexOf(found), 1)
      return Promise.resolve(found as Extract<ServerMessage, { type: T }>)
    }
    return new Promise((resolve) =>
      this.waiters.push({
        match: (message) => message.type === type && match(message as Extract<ServerMessage, { type: T }>),
        resolve: (message) => {
          this.messages.splice(this.messages.indexOf(message), 1)
          resolve(message as Extract<ServerMessage, { type: T }>)
        },
      }),
    )
  }

  whenClosed(): Promise<{ code: number; reason: string }> {
    return this.closed ? Promise.resolve(this.closed) : new Promise((resolve) => this.closeWaiters.push(resolve))
  }

  close() {
    this.socket.close()
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function eventually(check: () => void, timeoutMs = 2000) {
  const started = Date.now()
  for (;;) {
    try {
      check()
      return
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error
      await sleep(10)
    }
  }
}
