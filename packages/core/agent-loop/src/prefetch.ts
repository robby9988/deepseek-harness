/** Bounded, attempt-owned, best-effort preparation for complete tool-call blocks. @module */
import type { ToolCallId } from '@deepseek-ai/dsh-llm'

const MAX_PREFETCHES = 3

/** Runs only explicitly declared warm-up callbacks; it never dispatches tools. */
export class AttemptPrefetcher implements AsyncDisposable {
  private readonly controller = new AbortController()
  private readonly seen = new Set<ToolCallId>()
  private readonly pending = new Set<Promise<void>>()
  private readonly onParentAbort = (): void => this.dispose()

  constructor(private readonly parent: AbortSignal) {
    if (parent.aborted) this.dispose()
    else parent.addEventListener('abort', this.onParentAbort, { once: true })
  }

  /** Attempt-scoped signal supplied to every warm-up callback. */
  get signal(): AbortSignal { return this.controller.signal }

  /**
   * Start one unique warm-up if capacity remains. Warm-up failures stay local to the attempt.
   * @param key - call id used to suppress duplicate blocks in this attempt.
   * @param warm - read-only work that honors the signal and joins its own resources.
   */
  offer(key: ToolCallId, warm: (signal: AbortSignal) => Promise<void>): void {
    const signal = this.controller.signal
    if (signal.aborted || this.pending.size >= MAX_PREFETCHES || this.seen.has(key)) return
    this.seen.add(key)
    const pending = Promise.resolve()
      .then(() => signal.aborted ? undefined : warm(signal))
      .catch(() => undefined)
    this.pending.add(pending)
    void pending.then(() => { this.pending.delete(pending) })
  }

  /** Request cancellation of outstanding warm-ups. */
  dispose(): void {
    this.parent.removeEventListener('abort', this.onParentAbort)
    this.controller.abort()
  }

  /** Abort the attempt and wait for every started warm-up to settle. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.dispose()
    await Promise.all(this.pending)
  }
}
