/** Bounded, attempt-owned, best-effort preparation for complete tool-call blocks. @module */

const MAX_PREFETCHES = 3

/** Runs only explicitly declared warm-up callbacks; it never dispatches tools. */
export class AttemptPrefetcher {
  private readonly controller = new AbortController()
  private readonly seen = new Set<string>()
  private active = 0
  private disposed = false
  private readonly onParentAbort = (): void => this.dispose()

  constructor(private readonly parent: AbortSignal) {
    if (parent.aborted) this.dispose()
    else parent.addEventListener('abort', this.onParentAbort, { once: true })
  }

  /** Attempt-scoped signal supplied to every warm-up callback. */
  get signal(): AbortSignal { return this.controller.signal }

  /** Start one unique warm-up if capacity remains; errors are intentionally isolated. */
  offer(key: string, warm: (signal: AbortSignal) => Promise<void>): void {
    if (this.disposed || this.controller.signal.aborted || this.active >= MAX_PREFETCHES || this.seen.has(key)) return
    this.seen.add(key)
    this.active += 1
    const signal = this.controller.signal
    void Promise.resolve()
      .then(() => signal.aborted ? undefined : warm(signal))
      .catch(() => undefined)
      .finally(() => { this.active -= 1 })
  }

  /** Abort outstanding work when the attempt is abandoned or its tool batch settles. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.parent.removeEventListener('abort', this.onParentAbort)
    this.controller.abort()
  }
}
