import type { Direction, RejectReason } from './movement.js'
import type { SpaceKind } from './spaces.js'

/**
 * WebSocket protocol (JSON text frames). The first message must be `auth`; anything else, or nothing
 * within 5 seconds, closes the connection. See README "Protocol" for the full description.
 */
export type ClientMessage =
  | { type: 'auth'; ticket: string }
  | { type: 'move'; dir: Direction; seq: number }
  | { type: 'status'; status: PlayerStatus }
  | { type: 'idle'; idle: boolean }
  | { type: 'ping' }
  | { type: 'leave' }
  /** A fresh pass for the current conversation (the last one expired before it was used). */
  | { type: 'media_pass' }
  /** A message to everyone in the room you are in. */
  | { type: 'chat'; text: string }
  /** Start / stop recording the room you are in; everyone in it is told. */
  | { type: 'record'; on: boolean }
  /** A short emoji reaction, shown next to you for a moment. */
  | { type: 'react'; emoji: Reaction }
  /** Raise / lower your hand. */
  | { type: 'hand'; up: boolean }
  /** A fresh ticket for this connection: an admin just let you into a room. */
  | { type: 'access'; ticket: string }

export const REACTIONS = ['👍', '❤️', '👏', '😂', '🎉', '😮'] as const
export type Reaction = (typeof REACTIONS)[number]

export type PlayerStatus = 'available' | 'busy'

export interface PlayerView {
  id: string
  name: string
  role: string | null
  x: number
  y: number
  dir: Direction
  room: string | null
  status: PlayerStatus
  idle: boolean
  /** The conversation this player is in (see spaces.ts), so apps can show who talks with whom. */
  space: string | null
  /** When they raised their hand (server time in ms), so apps can show who was first; null = it isn't raised. */
  hand: number | null
}

/** Sent to you only: the conversation you are in now, with a pass for the media token. */
export interface MediaSpace {
  id: string
  kind: SpaceKind
  room: string | null
  pass: string
}

/** A room message. Delivered live and never stored. */
export interface ChatMessage {
  id: string
  from: string
  name: string
  room: string
  text: string
  /** Server time (ms). */
  at: number
}

/** `no_room`: you are in the hallway. `not_allowed`: the guest link doesn't allow chat. */
export type ChatRefusal = 'no_room' | 'not_allowed' | 'too_fast'

export const MAX_CHAT_LENGTH = 500

/** A room being recorded, as told to the people in it. */
export interface RoomRecording {
  room: string
  by: string
  name: string
  /** Server time (ms). */
  since: number
  /** The organization wants a notice shown to everyone, not only the recording mark. */
  notice: boolean
}

/** `no_room`: you are in the hallway. `not_allowed`: your role or the room doesn't allow it. `busy`: someone else records it. */
export type RecordRefusal = 'no_room' | 'not_allowed' | 'busy'

export type ServerMessage =
  | { type: 'welcome'; you: string; version: string; players: PlayerView[] }
  | { type: 'joined'; player: PlayerView }
  | { type: 'left'; id: string }
  | { type: 'moved'; id: string; x: number; y: number; dir: Direction; room: string | null; seq?: number }
  | { type: 'rejected'; seq: number; reason: RejectReason; x: number; y: number }
  | { type: 'presence'; id: string; status: PlayerStatus; idle: boolean }
  | { type: 'world_updated'; version: string }
  | { type: 'media'; space: MediaSpace | null }
  /** Conversations that changed: player id → space id (null = not in one). */
  | { type: 'spaces'; players: Record<string, string | null> }
  | ({ type: 'chat' } & ChatMessage)
  | { type: 'chat_refused'; reason: ChatRefusal }
  /** The recording of the room you are in now (null = none): sent when it changes and when you walk in or out. */
  | { type: 'recording'; recording: RoomRecording | null }
  | { type: 'record_refused'; reason: RecordRefusal }
  | { type: 'reaction'; id: string; emoji: Reaction }
  /** Someone raised or lowered their hand (yours too). */
  | { type: 'hand'; id: string; hand: number | null }
  /** Your fresh ticket counts from now on (answer to `access`). */
  | { type: 'access'; rooms: string[] }
  | { type: 'pong' }
  | { type: 'error'; code: ErrorCode }

/** Close codes (4000-4999 are free for applications). */
export const CloseCode = {
  Normal: 1000,
  ShuttingDown: 1001,
  BadMessage: 4000,
  Unauthorized: 4001,
  Replaced: 4002,
  WorldUnavailable: 4003,
  AuthTimeout: 4004,
  /** A guest's visit is over: the link was revoked or expired, or the room stopped allowing guests. */
  AccessEnded: 4005,
  RateLimited: 4008,
} as const

export type ErrorCode = 'bad_message' | 'unauthorized' | 'replaced' | 'world_unavailable' | 'auth_timeout' | 'access_ended' | 'rate_limited'

const DIRECTIONS = new Set(['up', 'down', 'left', 'right'])
const STATUSES = new Set(['available', 'busy'])
const EMOJIS = new Set<unknown>(REACTIONS)

/** Parses and validates one client frame; null when it isn't a valid message. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null) return null
  const message = data as Record<string, unknown>

  switch (message.type) {
    case 'auth':
    case 'access':
      return typeof message.ticket === 'string' && message.ticket.length > 0 && message.ticket.length < 4096 ? { type: message.type, ticket: message.ticket } : null
    case 'move':
      return typeof message.dir === 'string' && DIRECTIONS.has(message.dir) && Number.isSafeInteger(message.seq)
        ? { type: 'move', dir: message.dir as Direction, seq: message.seq as number }
        : null
    case 'status':
      return typeof message.status === 'string' && STATUSES.has(message.status) ? { type: 'status', status: message.status as PlayerStatus } : null
    case 'idle':
      return typeof message.idle === 'boolean' ? { type: 'idle', idle: message.idle } : null
    case 'ping':
      return { type: 'ping' }
    case 'leave':
      return { type: 'leave' }
    case 'media_pass':
      return { type: 'media_pass' }
    case 'chat': {
      const text = typeof message.text === 'string' ? message.text.trim() : ''
      return text.length > 0 && text.length <= MAX_CHAT_LENGTH ? { type: 'chat', text } : null
    }
    case 'record':
      return typeof message.on === 'boolean' ? { type: 'record', on: message.on } : null
    case 'react':
      return EMOJIS.has(message.emoji) ? { type: 'react', emoji: message.emoji as Reaction } : null
    case 'hand':
      return typeof message.up === 'boolean' ? { type: 'hand', up: message.up } : null
    default:
      return null
  }
}
