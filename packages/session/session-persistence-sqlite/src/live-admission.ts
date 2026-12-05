/** Provider-wide bounds on live event copies awaiting worker admission. @module */
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Maximum live records retained across a provider's Host-side handle queues. */
export const LIVE_ADMISSION_MAX_EVENTS = 4096
/** Maximum serialized event bytes retained across those queues, including the in-flight batches. */
export const LIVE_ADMISSION_MAX_BYTES = 64 * 1024 * 1024

/** A full queue permanently refuses new live records; accepted records remain owned until acknowledgement. */
export class LiveAdmissionBudget {
  private readonly retained = new Map<SessionEvent, number>()
  private bytes = 0
  private refused: Error | undefined

  /** Latched admission failure, shared by every handle of this provider. */
  get failure(): Error | undefined { return this.refused }

  /**
   * Claim one exclusively owned event and its measured JSON byte size.
   * @param event - detached Host snapshot retained until worker admission succeeds.
   * @param bytes - UTF-8 byte length of the event's serialized JSON.
   */
  admit(event: SessionEvent, bytes: number): void {
    if (this.refused !== undefined) throw this.refused
    if (this.retained.size >= LIVE_ADMISSION_MAX_EVENTS || this.bytes + bytes > LIVE_ADMISSION_MAX_BYTES) {
      this.refused = new HarnessError(
        'SQLite live event admission exceeded 4096 events or 64 MiB while storage was busy; accepted events still drain, '
          + 'but this Session has unsaved events. Restart the Host before resuming', 'SESSION_STORAGE_FAILED',
      )
      throw this.refused
    }
    this.retained.set(event, bytes)
    this.bytes += bytes
  }

  /**
   * Release only events whose worker admission completed successfully.
   * @param events - exact Host snapshots acknowledged by the worker.
   */
  acknowledge(events: readonly SessionEvent[]): void {
    for (const event of events) {
      const bytes = this.retained.get(event)
      if (bytes === undefined) throw new Error('SQLite live admission acknowledged an unowned event')
      this.retained.delete(event)
      this.bytes -= bytes
    }
  }
}
