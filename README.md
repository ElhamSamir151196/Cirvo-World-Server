# Cirvo World Server

Real-time server of the Cirvo virtual office: it keeps every avatar's position, decides every step
(**authoritative movement**), shows who is in the office (**presence**) and reports join, heartbeat and
leave signals to the API for **attendance**. It is the "Node.js + WebSockets world server" of the SRS,
kept apart from the Laravel API so avatar movement never goes through it (SRS §11 Performance).

| Repository | Role |
|---|---|
| [Cirvo-Backend](https://github.com/ElhamSamir151196/Cirvo-Backend) | Laravel API: maps, rooms, access rules, tickets, attendance |
| [Cirvo-Frontend](https://github.com/ElhamSamir151196/Cirvo-Frontend) | React web app: draws the office and talks to this server |
| **Cirvo-World-Server** (this) | Node.js + TypeScript WebSocket server |

## How it fits together

```
 App (web / mobile)                    Laravel API                         World server
 ─────────────────                     ───────────                         ────────────
 GET  /workspaces/{slug}/world  ──►    map, rooms, can_enter
 POST /workspaces/{slug}/world/ticket ► signed ticket (60 s) + url
 WebSocket url ───────────────────────────────────────────────────────►   verifies ticket (shared secret)
                                       GET /internal/world/workspaces/{id} ◄─ loads map + rooms (service key)
 move / status / idle ────────────────────────────────────────────────►   checks walls + room access
 ◄──────────────────────────────────────────────────────── moved / joined / left to everyone
                                       POST /internal/world/presence  ◄──── joined / heartbeat / left / idle
                                       → attendance events (source "world")
 ◄──────────────────────────────────────────────────────── media {space, pass} (your conversation)
 POST /media/token {pass}  ──────►     checks pass + room → LiveKit token
 LiveKit (audio / video / screen) ◄──  token
                                       POST /internal/world/media/left ◄─── walked away → removed from LiveKit room
```

- **The client never decides where it is.** It asks to step one tile; the server checks the map edge,
  walls and furniture, and whether the room it steps into is one the ticket allows (private rooms only
  for listed members and admins). Jumping, walking through walls or into a locked room is impossible
  even with a modified client (SRS §13.4).
- **Who you are comes from the ticket**, signed by the API with `WORLD_TICKET_SECRET` (HS256). It holds
  the user, organization, workspace and the rooms you may enter. It is valid for 60 seconds and **once**.
- **One avatar per member**: opening the office in a second tab or device takes over and closes the first
  connection, so connected time is never counted twice.
- **Heartbeats are server-confirmed**: the server pings every connection every 15 seconds and sends a
  `heartbeat` to the API at the organization's interval only for connections that answered. A tab
  that freezes or loses the network stops counting.
- **The API being down doesn't lose attendance**: presence is queued (up to 20,000 events) and delivered
  later; each event has its own id, so a batch sent twice is stored once.
- **Who talks with whom is decided here**, from where people stand (see "Conversations" below). The
  server hands each member a short **media pass** for their conversation; the API trades it for a
  LiveKit token. When someone walks away, the API is told to remove them from that media room, so a
  modified client can't keep listening.
- **Map changes apply live**: active worlds re-read the map and rooms every 30 seconds. Anyone now
  standing in a wall or in a room that became private is moved to the nearest allowed tile, and clients
  get `world_updated` so they reload the map.

## Getting started

Requires Node.js 22+ (developed on 24).

```bash
npm install
cp .env.example .env     # set WORLD_TICKET_SECRET and WORLD_SERVICE_KEY to the backend's values
npm run dev              # ws://localhost:8090, health check on http://localhost:8090/health
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8090` | WebSocket + `/health` port (the API tells clients the URL: backend `WORLD_URL`) |
| `API_URL` | `http://localhost:8000/api/v1` | Laravel API, reachable from this server |
| `WORLD_TICKET_SECRET` | — | Same as the backend's; at least 32 characters |
| `WORLD_SERVICE_KEY` | — | Same as the backend's; authenticates this server to the internal API |
| `ALLOWED_ORIGINS` | *(any)* | Comma-separated browser origins that may connect; apps without an `Origin` header are allowed |

## Production

This server runs as the `world` container of the backend's Docker stack, behind Caddy at
`wss://<world domain>` (see `DEPLOY.md` in the Cirvo-Backend repository). The stack builds it from this
repository with the `Dockerfile` here, so this folder must be cloned next to `Cirvo-Backend` on the server.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Run with reload on change |
| `npm run build` / `npm start` | Compile to `dist/` / run the compiled server |
| `npm test` | Vitest: rules, tickets, and the real server with WebSocket clients and a fake API |
| `npm run lint` / `npm run typecheck` | oxlint / TypeScript |

`docker build -t cirvo-world .` builds a production image (`node dist/index.js`, port 8090).

## Protocol

JSON text frames. Tile coordinates, origin top-left; `x` grows right, `y` grows down.

### 1. Connect

1. `GET /api/v1/workspaces/{slug}/world` — draw the office (`collision` rows: `#` blocked, `.` floor;
   `rooms` with `area` and `can_enter`; `furniture`; `spawn`).
2. `POST /api/v1/workspaces/{slug}/world/ticket` → `{ ticket, expires_at, url }`.
3. Open a WebSocket to `url` and send, within 5 seconds:

```json
{ "type": "auth", "ticket": "eyJhbGciOiJIUzI1NiIs…" }
```

A ticket is used once: ask for a new one for every (re)connection.

### 2. Client → server

| Message | Meaning |
|---|---|
| `{"type":"move","dir":"up"\|"down"\|"left"\|"right","seq":12}` | Step one tile. `seq` is yours (increasing) and comes back in the answer |
| `{"type":"status","status":"available"\|"busy"}` | What others see next to your name |
| `{"type":"idle","idle":true\|false}` | No keyboard / mouse / touch for a while (the web app uses 5 minutes); reported to attendance as idle time |
| `{"type":"ping"}` | Answered with `{"type":"pong"}` (optional; the server also uses WebSocket pings) |
| `{"type":"leave"}` | Leave the office (the server closes with 1000) |
| `{"type":"access","ticket"}` | A fresh ticket for the same member and workspace, after an admin let you into a room. Answered with `{"type":"access","rooms"}`; from then on you may enter those rooms. A ticket that doesn't fit closes the connection (4001) |
| `{"type":"media_pass"}` | A fresh pass for your current conversation (answered with `media`) |
| `{"type":"record","on":true}` | Start / stop recording the room you are in. The recording is made by your app; this makes sure everyone in the room is told |
| `{"type":"chat","text":"Hello"}` | A message to the people in your room (1–500 characters after trimming; at most 8 in 10 seconds) |
| `{"type":"react","emoji":"👍"}` | A short reaction: `👍` `❤️` `👏` `😂` `🎉` `😮`. More than 10 in 10 seconds are ignored |
| `{"type":"hand","up":true\|false}` | Raise / lower your hand |

Walking speed: after a burst of 3 steps, one step per 100 ms. Send at most one step every ~120 ms while a
key is held. More than 40 frames per second closes the connection.

### 3. Server → client

| Message | When |
|---|---|
| `{"type":"welcome","you":"<user id>","version":"<map version>","players":[Player…]}` | After `auth`; `players` includes you |
| `{"type":"joined","player":Player}` | Someone arrived |
| `{"type":"left","id":"<user id>"}` | Someone left or disconnected |
| `{"type":"moved","id","x","y","dir","room","seq"?}` | Someone stepped (or was moved after a map change). `seq` only in the answer to your own step |
| `{"type":"rejected","seq","reason","x","y"}` | Your step `seq` was refused: `blocked`, `restricted` (room not allowed) or `too_fast`; `x`/`y` is where you really are |
| `{"type":"presence","id","status","idle"}` | Someone's status or idle state changed |
| `{"type":"world_updated","version"}` | The map or rooms changed: reload `GET …/world` |
| `{"type":"access","rooms":[…]}` | Your fresh ticket counts: the rooms you may enter now (answer to `access`) |
| `{"type":"media","space":{"id","kind":"nearby"\|"room","room","pass"}\|null}` | To you only: the conversation you are in now (`null` = none). Trade `pass` (valid 60 s) at `POST /api/v1/media/token` and connect to LiveKit; on `null` disconnect |
| `{"type":"spaces","players":{"<user id>":"<space id>"\|null}}` | Conversations changed (only the players that changed), so apps can show who talks with whom |
| `{"type":"chat","id","from","name","room","text","at"}` | A message in the room you are in (your own too); `at` is the server time in ms. Live only: nothing is stored, and people who come in later don't get it |
| `{"type":"recording","recording":{"room","by","name","since","notice"}}` | The room you are in is being recorded, by whom and since when (`null`: no longer). Also sent when you walk in or out. `notice`: the organization wants everyone to get a visible notice. It ends by itself when the person recording leaves the room or disconnects |
| `{"type":"record_refused","reason"}` | You can't record: `no_room` (you are in the hallway), `not_allowed` (your role or the room's rules) or `busy` (someone else is recording) |
| `{"type":"chat_refused","reason"}` | Your message wasn't sent: `no_room` (you are in the hallway), `not_allowed` (the guest link doesn't allow chat) or `too_fast` |
| `{"type":"reaction","id","emoji"}` | Someone you see reacted (you too): show it next to them for a few seconds |
| `{"type":"hand","id","hand"}` | Someone raised (server time in ms: the smallest was first) or lowered (`null`) their hand. It goes down by itself when they walk into or out of a room |
| `{"type":"error","code"}` | Sent just before a close with a 4xxx code (below) |

`Player` = `{ "id", "name", "role": "admin"|"mentor"|"student"|"guest"|null, "x", "y", "dir", "room": "<room id>"|null, "status": "available"|"busy", "idle": false, "space": "<space id>"|null, "hand": <ms>|null }`

### Guests

A guest (from a public guest link) connects the same way with a ticket from
`POST /api/v1/guest-session/world/ticket`. The ticket carries `guest: true`, one room and `until`:

- they start in that room and can't leave it (`restricted`), not even into the hallway;
- they only hear about people in the room: someone walking in is `joined`, walking out is `left`;
- they don't count for attendance;
- they write and read room messages only when the ticket has `chat: true` (the link's Chat permission);
- they are disconnected (4005) when `until` passes, or when the API's `guests` list no longer has them
  (revoked link, room closed to guests; checked every 30 s).

### 5. Conversations

| Where you stand | Conversation |
|---|---|
| Meeting or guest room | Everyone in the room (`room-{room id}`), wherever they stand in it, busy or not, even alone |
| Focus room | None: a quiet room |
| Hallway, lobby or open room | Everyone within `PROXIMITY_RADIUS` tiles (default 3) of someone in the group, in the same room or both in the hallway (walls stop sound): `near-{uuid}`. Busy members are left out |

A group keeps its id while people join, leave or groups merge (the id most members already had), so
those already talking stay connected. What you may publish there (microphone, camera, screen) comes
from the room's media settings in the API (Rooms → Access rules); in the hallway: microphone and camera.

**Client-side prediction** (optional): move your own avatar immediately, then on `rejected` put it back
at `x`/`y`. Other avatars only move on `moved`.

### 4. Close codes

| Code | `error.code` | Meaning | What the app should do |
|---|---|---|---|
| 1000 | — | You sent `leave` | Nothing |
| 1001 | — | Server restarting | Reconnect with a new ticket after a short delay |
| 4000 | `bad_message` | Invalid frame | Fix the client |
| 4001 | `unauthorized` | Ticket invalid, expired or already used | Ask for a new ticket |
| 4002 | `replaced` | The same member opened the office elsewhere | Don't reconnect automatically; say so |
| 4003 | `world_unavailable` | Workspace not found / removed | Go back to the workspace list |
| 4004 | `auth_timeout` | No `auth` within 5 seconds | Reconnect |
| 4005 | `access_ended` | A guest's visit is over | Don't reconnect; say so |
| 4008 | `rate_limited` | Too many frames | Reconnect, and send less |

Any other drop (network): reconnect with a new ticket, backing off (1 s, 2 s, 4 s … up to 30 s).

## Internal API used by this server

Authenticated with `Authorization: Bearer {WORLD_SERVICE_KEY}`; not for apps.

| Endpoint | Used for |
|---|---|
| `GET /api/v1/internal/world/workspaces/{id}` | Map, rooms, the organization's heartbeat interval and the `guests` who may be inside, when a world loads, then every 30 s |
| `POST /api/v1/internal/world/presence` | `{ events: [{ event_id, user_id, organization_id, connection_id, type }] }` in batches |
| `POST /api/v1/internal/world/media/left` | `{ events: [{ user_id, organization_id, workspace_id, space }] }`: disconnect them from that media room |

## Project structure

```
src/
  index.ts      entry point (env, start, graceful shutdown)
  server.ts     HTTP + WebSocket server, worlds, connections, liveness, presence timers
  world.ts      one workspace's live state: players, steps, map updates, broadcasts
  map.ts        geometry over the API's world model: walls, rooms, nearest free tile
  movement.ts   the step rule and the walking speed limit
  protocol.ts   message types, validation and close codes
  ticket.ts     ticket verification (signature, issuer, audience, expiry, single use)
  spaces.ts     conversations: meeting rooms, quiet rooms, nearby groups with stable ids
  passes.ts     media passes for the API's media token
  api.ts        internal API client and the presence / media-left queues
test/           Vitest: unit tests and end-to-end tests over real WebSockets
```

## Scaling note

One process holds every workspace it serves in memory. To grow, run several processes and route each
workspace to one of them (sticky by workspace id); workspaces never share state, so this shards cleanly
(SRS §11 Scalability). Load-test before promising a concurrency target.
