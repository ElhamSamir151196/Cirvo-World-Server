import type { WorkspaceWorld } from './map.js'

export type PresenceType = 'joined' | 'heartbeat' | 'left' | 'idle_started' | 'idle_ended'

export interface PresenceEvent {
  event_id: string
  user_id: string
  organization_id: string
  connection_id: string
  type: PresenceType
}

/** What the world server needs from the Laravel API (an interface, so tests can use a fake). */
export interface WorldApi {
  workspace(id: string): Promise<WorkspaceWorld | null>
  presence(events: PresenceEvent[]): Promise<void>
}

/** The internal API, authenticated with the shared service key. */
export class HttpWorldApi implements WorldApi {
  constructor(
    private readonly baseUrl: string,
    private readonly serviceKey: string,
  ) {}

  async workspace(id: string): Promise<WorkspaceWorld | null> {
    const response = await fetch(`${this.baseUrl}/internal/world/workspaces/${encodeURIComponent(id)}`, { headers: this.headers() })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Workspace ${id}: HTTP ${response.status}`)
    return ((await response.json()) as { data: WorkspaceWorld }).data
  }

  async presence(events: PresenceEvent[]): Promise<void> {
    const response = await fetch(`${this.baseUrl}/internal/world/presence`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    })
    // 422 means the batch itself is wrong: retrying won't help.
    if (!response.ok && response.status !== 422) throw new Error(`Presence: HTTP ${response.status}`)
  }

  private headers() {
    return { Accept: 'application/json', Authorization: `Bearer ${this.serviceKey}` }
  }
}

/**
 * Sends presence to the API in batches and keeps them when the API is down, in order, so attendance
 * catches up later. Every event has its own id, so a batch sent twice is stored once.
 */
export class PresenceReporter {
  static readonly BATCH = 200
  static readonly MAX_QUEUE = 20_000

  private queue: PresenceEvent[] = []
  private flushing: Promise<void> | null = null
  private failures = 0

  constructor(
    private readonly api: WorldApi,
    private readonly log: (message: string) => void = () => {},
  ) {}

  push(event: PresenceEvent) {
    this.queue.push(event)
    if (this.queue.length > PresenceReporter.MAX_QUEUE) {
      // Heartbeats are the least valuable: drop the oldest of them first.
      const index = this.queue.findIndex((item) => item.type === 'heartbeat')
      this.queue.splice(index === -1 ? 0 : index, 1)
    }
  }

  get pending() {
    return this.queue.length
  }

  /** Sends everything queued; on failure the events stay queued for the next flush. */
  flush(): Promise<void> {
    this.flushing ??= this.send().finally(() => {
      this.flushing = null
    })
    return this.flushing
  }

  private async send() {
    while (this.queue.length > 0) {
      const batch = this.queue.slice(0, PresenceReporter.BATCH)
      try {
        await this.api.presence(batch)
        this.queue.splice(0, batch.length)
        this.failures = 0
      } catch (error) {
        this.failures += 1
        if (this.failures === 1 || this.failures % 30 === 0) this.log(`presence not delivered (${this.queue.length} queued): ${(error as Error).message}`)
        return
      }
    }
  }
}
