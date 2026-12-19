import type { WorkspaceWorld } from './map.js'

export type PresenceType = 'joined' | 'heartbeat' | 'left' | 'idle_started' | 'idle_ended'

export interface PresenceEvent {
  event_id: string
  user_id: string
  organization_id: string
  connection_id: string
  type: PresenceType
}

/** A member left a conversation: the API disconnects them from its media room. */
export interface MediaLeftEvent {
  user_id: string
  organization_id: string
  workspace_id: string
  space: string
}

/** What the world server needs from the Laravel API (an interface, so tests can use a fake). */
export interface WorldApi {
  workspace(id: string): Promise<WorkspaceWorld | null>
  presence(events: PresenceEvent[]): Promise<void>
  mediaLeft(events: MediaLeftEvent[]): Promise<void>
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

  presence(events: PresenceEvent[]): Promise<void> {
    return this.post('presence', events)
  }

  mediaLeft(events: MediaLeftEvent[]): Promise<void> {
    return this.post('media/left', events)
  }

  private async post(path: string, events: unknown[]): Promise<void> {
    const response = await fetch(`${this.baseUrl}/internal/world/${path}`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    })
    // 422 means the batch itself is wrong: retrying won't help.
    if (!response.ok && response.status !== 422) throw new Error(`${path}: HTTP ${response.status}`)
  }

  private headers() {
    return { Accept: 'application/json', Authorization: `Bearer ${this.serviceKey}` }
  }
}

/**
 * Sends events to the API in batches and keeps them when the API is down, in order, so the API
 * catches up later. Retried batches are safe: presence events have their own ids, and removing
 * someone from a media room twice does nothing.
 */
export class BatchReporter<T> {
  private queue: T[] = []
  private flushing: Promise<void> | null = null
  private failures = 0

  constructor(
    private readonly name: string,
    private readonly deliver: (batch: T[]) => Promise<void>,
    private readonly batchSize: number,
    private readonly maxQueue: number,
    /** Which queued event to drop first when the queue is full (index, or -1 for the oldest). */
    private readonly dropIndex: (queue: T[]) => number = () => -1,
    private readonly log: (message: string) => void = () => {},
  ) {}

  push(event: T) {
    this.queue.push(event)
    if (this.queue.length > this.maxQueue) {
      const index = this.dropIndex(this.queue)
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
      const batch = this.queue.slice(0, this.batchSize)
      try {
        await this.deliver(batch)
        this.queue.splice(0, batch.length)
        this.failures = 0
      } catch (error) {
        this.failures += 1
        if (this.failures === 1 || this.failures % 30 === 0) this.log(`${this.name} not delivered (${this.queue.length} queued): ${(error as Error).message}`)
        return
      }
    }
  }
}

/** Presence for attendance. When the queue is full, the oldest heartbeats go first (the least valuable). */
export class PresenceReporter extends BatchReporter<PresenceEvent> {
  static readonly BATCH = 200
  static readonly MAX_QUEUE = 20_000

  constructor(api: WorldApi, log: (message: string) => void = () => {}) {
    super('presence', (batch) => api.presence(batch), PresenceReporter.BATCH, PresenceReporter.MAX_QUEUE, (queue) => queue.findIndex((item) => item.type === 'heartbeat'), log)
  }
}

/** Members to disconnect from media rooms. */
export class MediaLeftReporter extends BatchReporter<MediaLeftEvent> {
  static readonly BATCH = 200
  static readonly MAX_QUEUE = 5_000

  constructor(api: WorldApi, log: (message: string) => void = () => {}) {
    super('media left', (batch) => api.mediaLeft(batch), MediaLeftReporter.BATCH, MediaLeftReporter.MAX_QUEUE, () => -1, log)
  }
}
