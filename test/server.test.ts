import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PresenceReporter } from '../src/api.js'
import { CloseCode } from '../src/protocol.js'
import { startWorldServer, type WorldServer } from '../src/server.js'
import { jwtVerify } from 'jose'
import { BOARD, Client, eventually, FakeApi, ORG, SECRET, sleep, STUDIO, testConfig, ticket, WORKSPACE, worldModel } from './helpers.js'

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

async function walk(client: Client, steps: string[], startSeq = 1) {
  let seq = startSeq
  for (const dir of steps) {
    client.send({ type: 'move', dir, seq })
    await client.next('moved', (message) => message.seq === seq)
    seq += 1
    await sleep(110)
  }
}

describe('conversations', () => {
  it('puts people standing close in one conversation, with a media pass for each', async () => {
    const nour = await enter()
    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad', role: 'mentor' })

    const mine = await nour.client.next('media')
    const his = await omar.client.next('media')
    expect(mine.space).toMatchObject({ kind: 'nearby', room: null })
    expect(mine.space!.id).toMatch(/^near-[0-9a-f-]{36}$/)
    expect(his.space!.id).toBe(mine.space!.id)
    expect(await nour.client.next('spaces')).toEqual({ type: 'spaces', players: { 'user-nour': mine.space!.id, 'user-omar': mine.space!.id } })

    const { payload } = await jwtVerify(mine.space!.pass, new TextEncoder().encode(SECRET), { issuer: 'cirvo-world', audience: 'cirvo-api' })
    expect(payload).toMatchObject({ sub: 'user-nour', org: ORG, ws: WORKSPACE, space: mine.space!.id, kind: 'nearby', room: null })
    expect(payload.exp! - payload.iat!).toBe(60)

    // A fresh pass on request.
    nour.client.send({ type: 'media_pass' })
    expect((await nour.client.next('media')).space).toMatchObject({ id: mine.space!.id })

    // Walking away ends it for both; the API is told to disconnect them from the media room.
    await walk(nour.client, ['left', 'left', 'left'])
    expect((await nour.client.next('media')).space).toBeNull()
    expect((await omar.client.next('media')).space).toBeNull()
    await eventually(() =>
      expect(api.mediaLeftEvents.toSorted((a, b) => a.user_id.localeCompare(b.user_id))).toEqual([
        { user_id: 'user-nour', organization_id: ORG, workspace_id: WORKSPACE, space: mine.space!.id },
        { user_id: 'user-omar', organization_id: ORG, workspace_id: WORKSPACE, space: mine.space!.id },
      ]),
    )
  })

  it('puts everyone in a meeting room in its conversation, and leaves busy people alone in the hallway', async () => {
    const nour = await enter({ rooms: [STUDIO, BOARD] })
    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad' })
    await nour.client.next('media')

    omar.client.send({ type: 'status', status: 'busy' })
    expect((await nour.client.next('media')).space).toBeNull()

    // Into the Board room (a meeting room): a conversation even alone, the room's own.
    const right = nour.welcome.players.find((player) => player.id === 'user-nour')!.x < 5 ? ['right'] : []
    await walk(nour.client, [...right, 'up'])
    const meeting = await nour.client.next('media', (message) => message.space !== null)
    expect(meeting.space).toMatchObject({ id: `room-${BOARD}`, kind: 'room', room: BOARD })

    // Leaving the office leaves the conversation.
    nour.client.close()
    await eventually(() => expect(api.mediaLeftEvents).toContainEqual({ user_id: 'user-nour', organization_id: ORG, workspace_id: WORKSPACE, space: `room-${BOARD}` }))
  })
})

describe('world server', () => {
  it('welcomes members, shows them to each other and reports presence', async () => {
    const nour = await enter()
    expect(nour.welcome).toMatchObject({ you: 'user-nour', version: 'v1' })
    expect(nour.welcome.players).toEqual([{ id: 'user-nour', name: 'Nour Khalil', role: 'student', x: 4, y: 3, dir: 'down', room: null, status: 'available', idle: false, space: null, hand: null }])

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

describe('guests', () => {
  const visitor = { sub: 'guest-nadia', name: 'Nadia Visitor', role: 'guest', guest: true, rooms: [BOARD] }

  it('keeps a guest inside their room and shows them only the people in it', async () => {
    const nour = await enter({ rooms: [STUDIO, BOARD] })
    const guest = await enter(visitor)

    // In their room from the start, unaware of the member in the hallway (who does see them).
    expect(guest.welcome.players.map((player) => player.id)).toEqual(['guest-nadia'])
    expect(guest.welcome.players[0]).toMatchObject({ room: BOARD, role: 'guest' })
    expect((await nour.client.next('joined')).player).toMatchObject({ id: 'guest-nadia', room: BOARD })
    expect((await guest.client.next('media')).space).toMatchObject({ id: `room-${BOARD}`, kind: 'room' })

    // No way out: neither into the hallway nor off the map.
    guest.client.send({ type: 'move', dir: 'down', seq: 1 })
    guest.client.send({ type: 'move', dir: 'down', seq: 2 })
    expect(await guest.client.next('rejected')).toMatchObject({ reason: 'restricted' })

    // The member walks in and out: the guest sees them come and go.
    const right = nour.welcome.players.find((player) => player.id === 'user-nour')!.x < 5 ? ['right'] : []
    await walk(nour.client, [...right, 'up'])
    expect((await guest.client.next('joined')).player).toMatchObject({ id: 'user-nour', room: BOARD })
    expect(await guest.client.next('spaces', (message) => 'user-nour' in message.players)).toMatchObject({ players: { 'user-nour': `room-${BOARD}` } })
    await walk(nour.client, ['down'], 10)
    expect(await guest.client.next('left')).toEqual({ type: 'left', id: 'user-nour' })
    expect(guest.client.messages.filter((message) => message.type === 'moved' && message.id === 'user-nour')).toEqual([])

    // The API hears that the guest is here (it keeps no attendance for guests).
    await eventually(() => expect(api.events.some((item) => item.user_id === 'user-nour')).toBe(true))
    expect(api.events.filter((item) => item.user_id === 'guest-nadia').map((item) => item.type)).toContain('joined')
    guest.client.close()
    await eventually(() => expect(api.events.some((item) => item.user_id === 'guest-nadia' && item.type === 'left')).toBe(true))
  })

  it('delivers room messages only to the people in the room', async () => {
    const guest = await enter(visitor)
    const nour = await enter({ rooms: [STUDIO, BOARD] })
    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad' })

    // In the hallway there is no room to write to.
    nour.client.send({ type: 'chat', text: 'Hello?' })
    expect(await nour.client.next('chat_refused')).toEqual({ type: 'chat_refused', reason: 'no_room' })

    const right = nour.welcome.players.find((player) => player.id === 'user-nour')!.x < 5 ? ['right'] : []
    await walk(nour.client, [...right, 'up'])
    await guest.client.next('joined')

    guest.client.send({ type: 'chat', text: '  Good morning  ' })
    const message = await nour.client.next('chat')
    expect(message).toMatchObject({ from: 'guest-nadia', name: 'Nadia Visitor', room: BOARD, text: 'Good morning' })
    expect(await guest.client.next('chat')).toEqual(message)
    nour.client.send({ type: 'chat', text: 'Welcome!' })
    expect(await guest.client.next('chat')).toMatchObject({ from: 'user-nour', text: 'Welcome!' })

    // The member outside heard nothing.
    omar.client.send({ type: 'ping' })
    await omar.client.next('pong')
    expect(omar.client.messages.filter((item) => item.type === 'chat')).toEqual([])
  })

  it('keeps a guest out of the chat when their link does not allow it', async () => {
    const quiet = await enter({ ...visitor, chat: false })
    const other = await enter({ ...visitor, sub: 'guest-sami', name: 'Sami' })

    quiet.client.send({ type: 'chat', text: 'Hi' })
    expect(await quiet.client.next('chat_refused')).toMatchObject({ reason: 'not_allowed' })
    other.client.send({ type: 'chat', text: 'Anyone here?' })
    await other.client.next('chat')
    quiet.client.send({ type: 'ping' })
    await quiet.client.next('pong')
    expect(quiet.client.messages.filter((item) => item.type === 'chat')).toEqual([])
  })

  it('limits how fast someone can write, and refuses empty or very long messages', async () => {
    const { client } = await enter(visitor)
    for (let i = 0; i < 9; i++) client.send({ type: 'chat', text: `Message ${i}` })
    expect(await client.next('chat', (message) => message.text === 'Message 7')).toBeTruthy()
    expect(await client.next('chat_refused')).toMatchObject({ reason: 'too_fast' })

    client.send({ type: 'chat', text: 'x'.repeat(501) })
    expect(await client.whenClosed()).toMatchObject({ code: 4000 })
    const second = await enter({ ...visitor, sub: 'guest-sami' })
    second.client.send({ type: 'chat', text: '   ' })
    expect(await second.client.whenClosed()).toMatchObject({ code: 4000 })
  })

  it('shows reactions and raised hands to everyone who sees the person', async () => {
    const guest = await enter(visitor)
    const nour = await enter({ rooms: [STUDIO, BOARD] })
    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad' })

    // From the hallway: other members see it, the guest in the room doesn't.
    nour.client.send({ type: 'react', emoji: '👏' })
    expect(await omar.client.next('reaction')).toEqual({ type: 'reaction', id: 'user-nour', emoji: '👏' })
    expect(await nour.client.next('reaction')).toMatchObject({ id: 'user-nour' })
    guest.client.send({ type: 'ping' })
    await guest.client.next('pong')
    expect(guest.client.messages.filter((item) => item.type === 'reaction')).toEqual([])

    const right = nour.welcome.players.find((player) => player.id === 'user-nour')!.x < 5 ? ['right'] : []
    await walk(nour.client, [...right, 'up'])
    await guest.client.next('joined')
    guest.client.send({ type: 'hand', up: true })
    const { hand } = await nour.client.next('hand')
    expect(hand).toBeGreaterThan(0)
    // Someone who arrives later sees it as well.
    const late = await enter({ ...visitor, sub: 'guest-sami', name: 'Sami' })
    expect(late.welcome.players.find((player) => player.id === 'guest-nadia')).toMatchObject({ hand })
    guest.client.send({ type: 'hand', up: false })
    expect(await nour.client.next('hand')).toEqual({ type: 'hand', id: 'guest-nadia', hand: null })

    // Walking out of the room lowers it.
    nour.client.send({ type: 'hand', up: true })
    await nour.client.next('hand', (message) => message.id === 'user-nour' && message.hand !== null)
    await walk(nour.client, ['down'])
    expect(await nour.client.next('hand')).toEqual({ type: 'hand', id: 'user-nour', hand: null })
  })

  it('ignores reactions that come too fast and refuses anything that is not one of them', async () => {
    const { client } = await enter(visitor)
    for (let i = 0; i < 14; i++) client.send({ type: 'react', emoji: '🎉' })
    client.send({ type: 'ping' })
    await client.next('pong')
    // `next` may take messages out of the list: count what is left without asking for any.
    expect(client.messages.filter((item) => item.type === 'reaction')).toHaveLength(10)

    client.send({ type: 'react', emoji: 'not an emoji' })
    expect(await client.whenClosed()).toMatchObject({ code: 4000 })
  })

  it('tells everyone in the room about a recording, and ends it when the host walks out', async () => {
    const guest = await enter(visitor)
    const nour = await enter({ rooms: [STUDIO, BOARD], record: true })
    const omar = await enter({ sub: 'user-omar', name: 'Omar Haddad', rooms: [STUDIO, BOARD], record: true })

    nour.client.send({ type: 'record', on: true })
    expect(await nour.client.next('record_refused')).toEqual({ type: 'record_refused', reason: 'no_room' })

    const right = nour.welcome.players.find((player) => player.id === 'user-nour')!.x < 5 ? ['right'] : []
    await walk(nour.client, [...right, 'up'])
    nour.client.send({ type: 'record', on: true })
    const { recording } = await nour.client.next('recording')
    expect(recording).toMatchObject({ room: BOARD, by: 'user-nour', name: 'Nour Khalil', notice: true })
    expect(await guest.client.next('recording')).toEqual({ type: 'recording', recording })

    // Someone who comes in later is told too; guests can't record.
    const late = await enter({ ...visitor, sub: 'guest-sami', name: 'Sami', record: true })
    expect(await late.client.next('recording')).toEqual({ type: 'recording', recording })
    late.client.send({ type: 'record', on: true })
    expect(await late.client.next('record_refused')).toMatchObject({ reason: 'not_allowed' })

    nour.client.send({ type: 'record', on: false })
    expect(await guest.client.next('recording')).toEqual({ type: 'recording', recording: null })
    await nour.client.next('recording', (message) => message.recording === null)

    nour.client.send({ type: 'record', on: true })
    await guest.client.next('recording', (message) => message.recording !== null)
    await walk(nour.client, ['down'])
    expect(await guest.client.next('recording')).toEqual({ type: 'recording', recording: null })
    expect(await nour.client.next('recording', (message) => message.recording === null)).toBeTruthy()

    // The hallway heard nothing.
    omar.client.send({ type: 'ping' })
    await omar.client.next('pong')
    expect(omar.client.messages.filter((item) => item.type === 'recording')).toEqual([])
  })

  it('records only for people who may, in rooms that allow it, one at a time; and stops when the host disconnects', async () => {
    const inBoard = { rooms: [BOARD] }
    const model = worldModel({ spawn: { x: 6, y: 1 }, recording_notice: false })
    await server.close()
    await start()
    api.worlds.set(WORKSPACE, model)
    const host = await enter({ ...inBoard, record: true })
    const second = await enter({ ...inBoard, sub: 'user-omar', name: 'Omar Haddad', record: true })
    const student = await enter({ ...inBoard, sub: 'user-laila', name: 'Laila' })

    student.client.send({ type: 'record', on: true })
    expect(await student.client.next('record_refused')).toMatchObject({ reason: 'not_allowed' })
    host.client.send({ type: 'record', on: true })
    expect((await second.client.next('recording')).recording).toMatchObject({ by: 'user-nour', notice: false })
    second.client.send({ type: 'record', on: true })
    expect(await second.client.next('record_refused')).toMatchObject({ reason: 'busy' })
    // Someone else's "stop" doesn't end it.
    second.client.send({ type: 'record', on: false })
    second.client.send({ type: 'ping' })
    await second.client.next('pong')
    expect(second.client.messages.filter((item) => item.type === 'recording')).toEqual([])

    host.client.close()
    expect(await second.client.next('recording')).toEqual({ type: 'recording', recording: null })
  })

  it('opens a room with a fresh ticket, without leaving the office', async () => {
    const { client, welcome } = await enter()
    const right = welcome.players[0]!.x < 5 ? ['right'] : []
    await walk(client, right)
    client.send({ type: 'move', dir: 'up', seq: 90 })
    expect(await client.next('rejected')).toMatchObject({ seq: 90 })

    client.send({ type: 'access', ticket: await ticket({ rooms: [STUDIO, BOARD] }) })
    expect(await client.next('access')).toEqual({ type: 'access', rooms: [STUDIO, BOARD] })
    client.send({ type: 'move', dir: 'up', seq: 91 })
    expect(await client.next('moved', (message) => message.seq === 91)).toMatchObject({ room: BOARD })
    expect(client.closed).toBeNull()
  })

  it("doesn't take someone else's ticket or a guest's", async () => {
    const nour = await enter()
    nour.client.send({ type: 'access', ticket: await ticket({ sub: 'user-omar', rooms: [BOARD] }) })
    expect(await nour.client.whenClosed()).toMatchObject({ code: CloseCode.Unauthorized })

    const guest = await enter(visitor)
    guest.client.send({ type: 'access', ticket: await ticket({ sub: 'guest-nadia', rooms: [STUDIO] }) })
    expect(await guest.client.whenClosed()).toMatchObject({ code: CloseCode.Unauthorized })
  })

  it('stops a recording when the room no longer allows it', async () => {
    await server.close()
    await start({ refreshIntervalMs: 60 })
    api.worlds.set(WORKSPACE, worldModel({ spawn: { x: 6, y: 1 } }))
    const { client } = await enter({ rooms: [BOARD], record: true })
    client.send({ type: 'record', on: true })
    await client.next('recording')

    const model = worldModel({ version: 'v2' })
    api.worlds.set(WORKSPACE, { ...model, rooms: model.rooms.map((room) => ({ ...room, recording: false })) })
    expect(await client.next('recording')).toEqual({ type: 'recording', recording: null })
  })

  it('ends the visit when the API no longer lists the guest, when it expires, or when the room is gone', async () => {
    await server.close()
    await start({ refreshIntervalMs: 60, pingIntervalMs: 60 })

    api.worlds.set(WORKSPACE, worldModel({ guests: ['guest-nadia'] }))
    const revoked = await enter(visitor)
    await sleep(150)
    expect(revoked.client.closed).toBeNull()
    api.worlds.set(WORKSPACE, worldModel({ guests: [] }))
    expect(await revoked.client.whenClosed()).toEqual({ code: CloseCode.AccessEnded, reason: 'access_ended' })
    await eventually(() => expect(api.mediaLeftEvents).toContainEqual({ user_id: 'guest-nadia', organization_id: ORG, workspace_id: WORKSPACE, space: `room-${BOARD}` }))

    api.worlds.set(WORKSPACE, worldModel())
    const expired = await enter({ ...visitor, until: Math.floor(Date.now() / 1000) + 1 })
    expect((await expired.client.whenClosed()).code).toBe(CloseCode.AccessEnded)

    const homeless = await enter(visitor)
    const model = worldModel({ version: 'v2' })
    api.worlds.set(WORKSPACE, { ...model, rooms: model.rooms.filter((room) => room.id !== BOARD) })
    expect((await homeless.client.whenClosed()).code).toBe(CloseCode.AccessEnded)
  })

  it('looks for a brand-new room before turning a guest away', async () => {
    await enter()
    const model = worldModel({ version: 'v2' })
    api.worlds.set(WORKSPACE, { ...model, rooms: model.rooms.map((room) => (room.id === BOARD ? { ...room, id: 'room-new' } : room)) })
    const guest = await enter({ ...visitor, rooms: ['room-new'] })
    expect(guest.welcome.players[0]).toMatchObject({ room: 'room-new' })

    const lost = await Client.connect(server.port)
    clients.push(lost)
    lost.send({ type: 'auth', ticket: await ticket({ ...visitor, sub: 'guest-lost', rooms: ['room-nowhere'] }) })
    expect((await lost.whenClosed()).code).toBe(CloseCode.WorldUnavailable)
  })
})
