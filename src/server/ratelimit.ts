/**
 * Simple in-memory fixed-window rate limiter. One app instance keeps one
 * limiter. Good enough for a small FChat server.
 */
export class RateLimiter {
  private entries = new Map<string, { count: number; resetAt: number }>()
  private lastPrune = 0

  /**
   * Returns null when allowed. Returns the wait time in seconds when blocked.
   */
  reset(): void {
    this.entries.clear()
  }

  hit(
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
  ): number | null {
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now
      for (const [entryKey, entry] of this.entries) {
        if (entry.resetAt <= now) this.entries.delete(entryKey)
      }
    }
    const current = this.entries.get(key)
    if (!current || current.resetAt <= now) {
      this.entries.set(key, { count: 1, resetAt: now + windowMs })
      return null
    }
    if (current.count >= limit) {
      return Math.max(1, Math.ceil((current.resetAt - now) / 1000))
    }
    current.count += 1
    return null
  }
}
