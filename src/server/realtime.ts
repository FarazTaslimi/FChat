import type { WebSocket } from 'ws'

/** Pushes events to open sockets of the listed users. */
export interface Hub {
  push(userIds: string[], event: Record<string, unknown>): void
  count(userId: string): number
  /** Closes every open socket of a user (logout-all, password reset). */
  closeUser?(userId: string): void
}

/** In-process WebSocket hub. One app instance keeps one hub. */
export class MemoryHub implements Hub {
  private sockets = new Map<string, Set<WebSocket>>()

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

  push(userIds: string[], event: Record<string, unknown>): void {
    const text = JSON.stringify(event)
    for (const userId of new Set(userIds)) {
      const set = this.sockets.get(userId)
      if (!set) continue
      for (const socket of set) {
        if (socket.readyState !== 1) continue
        try {
          socket.send(text)
        } catch {
          set.delete(socket)
        }
      }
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
