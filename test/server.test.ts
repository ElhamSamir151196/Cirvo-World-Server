import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PresenceReporter } from '../src/api.js'
import { CloseCode } from '../src/protocol.js'
import { startWorldServer, type WorldServer } from '../src/server.js'
import { BOARD, Client, eventually, FakeApi, ORG, sleep, STUDIO, testConfig, ticket, worldModel } from './helpers.js'

let api: FakeApi
let server: WorldServer
const clients: Client[] = []

async function start(overrides: Parameters<typeof testConfig>[0] = {}) {
  server = await startWorldServer({ config: testConfig(overrides), api, log: () => {} })
}

async function enter(claims: Parameters<typeof ticket>[0] = {}) {
  const client = await Client.connect(server.port)
  clients.push(client)
  client.send({ type: 'auth', ticket: await ticket(claims) })
  const welcome = await client.next('welcome')
  return { client, welcome }
}

beforeEach(async () => {
  api = new FakeApi()
  await start()
})

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close())
  await server.close()
})

describe('world server', () => {
  it('welcomes members, shows them to each other and reports presence', async () => {
    const nour = await enter()
    expect(nour.welcome).toMatchObject({ you: 'user-nour', version: 'v1' })
    expect(nour.welcome.players).toEqual([{ id: 'user-nour', name: 'Nour Khalil', role: 'student', x: 4, y: 3, dir: 'down', room: null, status: 'available', idle: false }])

    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad', role: 'mentor' })
    // Arrivals don't stand on top of each other.
    const omarView = omar.welcome.players.find((player) => player.id === 'user-omar')!
    expect([omarView.x, omarView.y]).not.toEqual([4, 3])
    expect(omar.welcome.players.map((player) => player.id).toSorted()).toEqual(['user-nour', 'user-omar'])
    expect((await nour.client.next('joined')).player).toMatchObject({ id: 'user-omar', name: 'Omar Haddad' })

    omar.client.close()
    expect(await nour.client.next('left')).toEqual({ type: 'left', id: 'user-omar' })

    await eventually(() => expect(api.events.map((event) => `${event.user_id}:${event.type}`)).toEqual(['user-nour:joined', 'user-omar:joined', 'user-omar:left']))
    expect(api.events[0]).toMatchObject({ organization_id: ORG })
    expect(api.events[0]!.connection_id).toMatch(/^world-/)
    expect(new Set(api.events.map((event) => event.event_id)).size).toBe(3)
    expect(server.stats()).toMatchObject({ worlds: 1, players: 1 })
  })

  it('moves only where the rules allow and tells everyone', async () => {
    const nour = await enter()
    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad' })
    await nour.client.next('joined')

    nour.client.send({ type: 'move', dir: 'left', seq: 1 })
    expect(await nour.client.next('moved')).toEqual({ type: 'moved', id: 'user-nour', x: 3, y: 3, dir: 'left', room: null, seq: 1 })
    expect(await omar.client.next('moved', (m) => m.id === 'user-nour')).toEqual({ type: 'moved', id: 'user-nour', x: 3, y: 3, dir: 'left', room: null })

    await sleep(110)
    nour.client.send({ type: 'move', dir: 'up', seq: 2 })
    expect(await nour.client.next('moved')).toMatchObject({ x: 3, y: 2, room: STUDIO, seq: 2 })

    await sleep(110)
    nour.client.send({ type: 'move', dir: 'right', seq: 3 })
    expect(await nour.client.next('rejected')).toEqual({ type: 'rejected', seq: 3, reason: 'blocked', x: 3, y: 2 })
  })

  it('keeps people out of private rooms their ticket does not allow', async () => {
    const nour = await enter()
    nour.client.send({ type: 'move', dir: 'right', seq: 1 })
    await nour.client.next('moved')
    await sleep(110)
    nour.client.send({ type: 'move', dir: 'up', seq: 2 })
    expect(await nour.client.next('rejected')).toMatchObject({ seq: 2, reason: 'restricted', x: 5, y: 3 })

    const mentor = await enter({ sub: 'user-omar', rooms: [STUDIO, BOARD] })
    const arrival = mentor.welcome.players.find((player) => player.id === 'user-omar')!
    expect(arrival.x).not.toBe(5)
  })

  it('limits walking speed', async () => {
    const nour = await enter()
    for (let seq = 1; seq <= 5; seq++) nour.client.send({ type: 'move', dir: seq % 2 ? 'left' : 'right', seq })
    expect(await nour.client.next('rejected')).toMatchObject({ seq: 4, reason: 'too_fast' })
    expect(await nour.client.next('rejected')).toMatchObject({ seq: 5, reason: 'too_fast' })
  })

  it('refuses bad, replayed and foreign tickets', async () => {
    const forged = await Client.connect(server.port)
    clients.push(forged)
    forged.send({ type: 'auth', ticket: await ticket({ secret: 'x'.repeat(64) }) })
    expect(await forged.whenClosed()).toEqual({ code: CloseCode.Unauthorized, reason: 'unauthorized' })

    const token = await ticket()
    const first = await Client.connect(server.port)
    const replay = await Client.connect(server.port)
    clients.push(first, replay)
    first.send({ type: 'auth', ticket: token })
    await first.next('welcome')
    replay.send({ type: 'auth', ticket: token })
    expect((await replay.whenClosed()).code).toBe(CloseCode.Unauthorized)

    // A ticket for a workspace that doesn't exist / of another organization.
    const missing = await Client.connect(server.port)
    clients.push(missing)
    missing.send({ type: 'auth', ticket: await ticket({ ws: 'no-such-workspace' }) })
    expect((await missing.whenClosed()).code).toBe(CloseCode.WorldUnavailable)

    const foreign = await Client.connect(server.port)
    clients.push(foreign)
    foreign.send({ type: 'auth', ticket: await ticket({ sub: 'user-x', org: 'another-org' }) })
    expect((await foreign.whenClosed()).code).toBe(CloseCode.WorldUnavailable)

    // Moving before authenticating.
    const early = await Client.connect(server.port)
    clients.push(early)
    early.send({ type: 'move', dir: 'up', seq: 1 })
    expect((await early.whenClosed()).code).toBe(CloseCode.Unauthorized)

    const garbage = await Client.connect(server.port)
    clients.push(garbage)
    garbage.send('{"type":"teleport"}')
    expect((await garbage.whenClosed()).code).toBe(CloseCode.BadMessage)
  })

  it('closes connections that never authenticate or flood', async () => {
    await server.close()
    await start({ authTimeoutMs: 50, maxMessagesPerSecond: 5 })

    const silent = await Client.connect(server.port)
    clients.push(silent)
    expect(await silent.whenClosed()).toEqual({ code: CloseCode.AuthTimeout, reason: 'auth_timeout' })

    const nour = await enter()
    for (let i = 0; i < 10; i++) nour.client.send({ type: 'ping' })
    expect((await nour.client.whenClosed()).code).toBe(CloseCode.RateLimited)
  })

  it('keeps one avatar per member: a new tab replaces the old one', async () => {
    const first = await enter()
    const second = await enter()
    expect((await first.client.whenClosed()).code).toBe(CloseCode.Replaced)
    expect(second.welcome.players).toHaveLength(1)
    await sleep(30)
    expect(server.stats().players).toBe(1)

    await eventually(() => expect(api.events.map((event) => event.type)).toEqual(['joined', 'joined', 'left']))
    // The replaced connection's `left` is about the first connection only.
    expect(api.events[2]!.connection_id).toBe(api.events[0]!.connection_id)
    expect(api.events[1]!.connection_id).not.toBe(api.events[0]!.connection_id)
  })

  it('shares status and idle, and reports idle time', async () => {
    const nour = await enter()
    const omar = await enter({ sub: 'user-omar' })
    nour.client.send({ type: 'status', status: 'busy' })
    expect(await omar.client.next('presence')).toEqual({ type: 'presence', id: 'user-nour', status: 'busy', idle: false })

    nour.client.send({ type: 'idle', idle: true })
    nour.client.send({ type: 'idle', idle: true })
    expect(await omar.client.next('presence')).toMatchObject({ id: 'user-nour', idle: true })
    nour.client.send({ type: 'idle', idle: false })
    await omar.client.next('presence', (m) => !m.idle)

    await eventually(() => expect(api.events.filter((event) => event.user_id === 'user-nour').map((event) => event.type)).toEqual(['joined', 'idle_started', 'idle_ended']))
  })

  it('sends server-confirmed heartbeats only for live connections', async () => {
    await server.close()
    api.worlds.set(worldModel().workspace.id, worldModel({ heartbeat_interval_seconds: 0.05 } as never))
    await start({ minHeartbeatMs: 10 })
    await enter()

    await eventually(() => expect(api.events.filter((event) => event.type === 'heartbeat').length).toBeGreaterThanOrEqual(2))
  })

  it('applies map changes and moves people out of places they may no longer stand', async () => {
    await server.close()
    await start({ refreshIntervalMs: 50 })
    const nour = await enter()
    const omar = await enter({ sub: 'user-omar' })

    // A wall appears where Nour stands.
    const model = worldModel()
    api.worlds.set(model.workspace.id, { ...model, version: 'v2', collision: model.collision.map((row, y) => (y === 3 ? '#####...##' : row)) })

    expect(await nour.client.next('world_updated')).toEqual({ type: 'world_updated', version: 'v2' })
    const moved = await omar.client.next('moved', (m) => m.id === 'user-nour')
    expect([moved.x, moved.y]).not.toEqual([4, 3])
  })

  it('keeps presence when the API is down and delivers it later', async () => {
    api.failPresence = true
    const nour = await enter()
    nour.client.close()
    await sleep(100)
    expect(api.events).toEqual([])
    expect(server.stats().pendingPresence).toBe(2)

    api.failPresence = false
    await eventually(() => expect(api.events.map((event) => event.type)).toEqual(['joined', 'left']))
  })

  it('accepts only allowed browser origins', async () => {
    await server.close()
    await start({ allowedOrigins: ['http://localhost:5173'] })

    await expect(Client.connect(server.port, { Origin: 'https://evil.test' })).rejects.toThrow(/401/)
    const allowed = await Client.connect(server.port, { Origin: 'http://localhost:5173' })
    const app = await Client.connect(server.port)
    clients.push(allowed, app)
  })

  it('answers the health check', async () => {
    await enter()
    const health = (await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()) as Record<string, unknown>
    expect(health).toMatchObject({ status: 'ok', worlds: 1, players: 1 })
  })
})

const event = (type: 'joined' | 'heartbeat', n: number) => ({ event_id: `e${n}`, user_id: 'u', organization_id: ORG, connection_id: 'c', type })

describe('presence reporter', () => {
  it('sends in batches and drops old heartbeats first when the queue is full', async () => {
    const fake = new FakeApi()
    const reporter = new PresenceReporter(fake)

    for (let n = 0; n < 450; n++) reporter.push(event('heartbeat', n))
    await reporter.flush()
    expect(fake.events).toHaveLength(450)

    fake.failPresence = true
    reporter.push(event('joined', -1))
    for (let n = 0; n < PresenceReporter.MAX_QUEUE; n++) reporter.push(event('heartbeat', n))
    expect(reporter.pending).toBe(PresenceReporter.MAX_QUEUE)
    await reporter.flush()
    expect(reporter.pending).toBe(PresenceReporter.MAX_QUEUE)

    fake.failPresence = false
    fake.events = []
    await reporter.flush()
    expect(fake.events[0]).toMatchObject({ type: 'joined' })
  })
})
