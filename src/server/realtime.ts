import type { WebSocket } from 'ws'

export const EPHEMERAL_EVENTS = new Set([
  'typing',
  'presence',
  'call.signal',
  'chat.delivered',
])

export type EventSink = (
  userId: string,
  event: Record<string, unknown>,
) => Promise<number | null>

/** Pushes events to open sockets of the listed users. */
export interface Hub {
  push(userIds: string[], event: Record<string, unknown>): void
  count(userId: string): number
  /** Closes every open socket of a user (logout-all, password reset). */
  closeUser?(userId: string): void
  /** Attaches a sink that persists non-ephemeral events and returns a per-user seq. */
  setSink?(sink: EventSink): void
}

/** In-process WebSocket hub. One app instance keeps one hub. */
export class MemoryHub implements Hub {
  private sockets = new Map<string, Set<WebSocket>>()
  private sink: EventSink | null = null
  private queues = new Map<string, Promise<void>>()

  setSink(sink: EventSink): void {
    this.sink = sink
  }

  add(userId: string, socket: WebSocket): void {
    let set = this.sockets.get(userId)
    if (!set) {
      set = new Set()
      this.sockets.set(userId, set)
    }
    set.add(socket)
  }

  /** Removes a socket and returns how many sockets the user still has open. */
  remove(userId: string, socket: WebSocket): number {
    const set = this.sockets.get(userId)
    if (!set) return 0
    set.delete(socket)
    if (set.size === 0) {
      this.sockets.delete(userId)
      return 0
    }
    return set.size
  }

  count(userId: string): number {
    return this.sockets.get(userId)?.size ?? 0
  }

  closeUser(userId: string): void {
    const set = this.sockets.get(userId)
    if (!set) return
    for (const socket of set) {
      try {
        socket.close(4001, 'Signed out')
      } catch {
        // Already closed.
      }
    }
    this.sockets.delete(userId)
  }

  private sendToUser(userId: string, payload: Record<string, unknown>): void {
    const set = this.sockets.get(userId)
    if (!set) return
    const text = JSON.stringify(payload)
    for (const socket of set) {
      if (socket.readyState !== 1) continue
      try {
        socket.send(text)
      } catch {
        set.delete(socket)
      }
    }
  }

  push(userIds: string[], event: Record<string, unknown>): void {
    const unique = [...new Set(userIds)]
    if (unique.length === 0) return
    const eventType = typeof event.type === 'string' ? event.type : ''
    const shouldPersist =
      Boolean(this.sink) &&
      !EPHEMERAL_EVENTS.has(eventType) &&
      typeof event.seq !== 'number'

    if (!shouldPersist || !this.sink) {
      for (const userId of unique) {
        this.sendToUser(userId, event)
      }
      return
    }

    const sink = this.sink
    for (const userId of unique) {
      const prev = this.queues.get(userId) ?? Promise.resolve()
      const next = prev
        .then(async () => {
          let seq: number | null = null
          try {
            seq = await sink(userId, event)
          } catch {
            seq = null
          }
          const payload = seq !== null ? { ...event, seq } : event
          this.sendToUser(userId, payload)
        })
        .catch(() => undefined)
      this.queues.set(userId, next)
      next.finally(() => {
        if (this.queues.get(userId) === next) {
          this.queues.delete(userId)
        }
      })
    }
  }
}

/** Test double that records every push. */
export class FakeHub implements Hub {
  pushed: { userId: string; event: Record<string, unknown> }[] = []
  count(): number {
    return 0
  }
  push(userIds: string[], event: Record<string, unknown>): void {
    for (const userId of new Set(userIds)) {
      this.pushed.push({ userId, event })
    }
  }
}
