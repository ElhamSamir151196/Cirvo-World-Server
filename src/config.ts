/** Settings from the environment (see .env.example). */
export interface Config {
  port: number
  apiUrl: string
  ticketSecret: string
  serviceKey: string
  allowedOrigins: string[]
  /** Minimum time between two steps (ms), after a short burst. */
  stepIntervalMs: number
  stepBurst: number
  /** WebSocket ping; a connection that misses one pong is dropped. */
  pingIntervalMs: number
  authTimeoutMs: number
  /** How often an active world re-reads its map and rooms from the API. */
  refreshIntervalMs: number
  /** How long an empty world stays loaded. */
  idleWorldMs: number
  /** Client frames allowed per second before the connection is closed. */
  maxMessagesPerSecond: number
  /** Room messages one person may send within `chatWindowMs`. */
  chatBurst: number
  chatWindowMs: number
  /** Emoji reactions one person may send within `reactionWindowMs`; more are ignored. */
  reactionBurst: number
  reactionWindowMs: number
  presenceFlushMs: number
  /** Floor for the organization's heartbeat interval (the API allows 10 seconds and more). */
  minHeartbeatMs: number
  /** People within this many tiles of each other talk (in the hallway, lobbies and open rooms). */
  proximityRadius: number
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const ticketSecret = env.WORLD_TICKET_SECRET ?? ''
  const serviceKey = env.WORLD_SERVICE_KEY ?? ''
  if (ticketSecret.length < 32) throw new Error('WORLD_TICKET_SECRET must be set (at least 32 characters), the same value as in the API.')
  if (serviceKey === '') throw new Error('WORLD_SERVICE_KEY must be set, the same value as in the API.')

  return {
    ...defaults,
    port: Number(env.PORT ?? 8090),
    apiUrl: (env.API_URL ?? 'http://localhost:8000/api/v1').replace(/\/+$/, ''),
    ticketSecret,
    serviceKey,
    proximityRadius: Number(env.PROXIMITY_RADIUS ?? defaults.proximityRadius),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  }
}

export const defaults = {
  stepIntervalMs: 100,
  stepBurst: 3,
  pingIntervalMs: 15_000,
  authTimeoutMs: 5_000,
  refreshIntervalMs: 30_000,
  idleWorldMs: 60_000,
  maxMessagesPerSecond: 40,
  chatBurst: 8,
  chatWindowMs: 10_000,
  reactionBurst: 10,
  reactionWindowMs: 10_000,
  presenceFlushMs: 2_000,
  minHeartbeatMs: 10_000,
  proximityRadius: 3,
} satisfies Partial<Config>
