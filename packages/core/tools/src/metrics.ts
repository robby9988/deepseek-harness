/** Opt-in, process-local wall-clock measurements of the shared tool pipeline. @module */
import type { ToolCallId } from '@deepseek-ai/dsh-llm'

/** Mutually exclusive stages measured after a call enters pipeline preparation. */
export interface ToolExecutionPhases {
  /** Definition lookup and lossless argument snapshot; tool-owned schema validation stays in dispatch. */
  readonly prepare: number
  /** Pre/post-execute policy, approval waits, and execution guards. */
  readonly policy: number
  /** Around-dispatch wrappers and the tool body, including provider preparation and in-body I/O. */
  readonly dispatch: number
  /** Pipeline output validation, rendering, content transforms, and result materialization. */
  readonly finalize: number
  /** Time between prepared, dispatched, and completed stages, including ordered result settlement. */
  readonly settlementWait: number
  /** Preparation entry through the frozen final result, excluding result and metric observers. */
  readonly total: number
}

/** Frozen timing event; arguments, result values, and provider credentials are never included. */
export interface ToolExecutionMetrics {
  readonly toolName: string
  readonly callId: ToolCallId
  readonly rootCallId: ToolCallId
  readonly isError: boolean
  /** Whether execute or prepareRead was invoked, including rejection of its own arguments. */
  readonly dispatched: boolean
  /** Whether this call joined another in-flight prepared read in its native batch. */
  readonly singleflightHit: boolean
  readonly phasesMs: ToolExecutionPhases
}

/** A stage other than the total, which is derived from the monotonic start and end timestamps. */
type ToolTimingPhase = Exclude<keyof ToolExecutionPhases, 'total'>

/** One pipeline-owned span; no timers or callbacks outlive the invocation. @internal */
export class ToolTimingSpan {
  private readonly startedAt = performance.now()
  private changedAt = this.startedAt
  private phase: ToolTimingPhase = 'prepare'
  private readonly phases = { prepare: 0, policy: 0, dispatch: 0, finalize: 0, settlementWait: 0 }
  private singleflightHit = false

  /** Record that another call started this invocation's prepared acquisition. */
  markSingleflightHit(): void {
    this.singleflightHit = true
  }

  /**
   * End the current stage and enter another stage at the same timestamp.
   * @param phase - the stage that owns subsequent elapsed time.
   */
  enter(phase: ToolTimingPhase): void {
    const now = performance.now()
    this.phases[this.phase] += now - this.changedAt
    this.changedAt = now
    this.phase = phase
  }

  /**
   * Attribute synchronous nested work without counting it in the enclosing stage.
   * @param phase - the stage owning the nested work.
   * @param operation - synchronous pipeline operation, whose failure still records elapsed time.
   * @returns the operation's result.
   */
  measure<T>(phase: ToolTimingPhase, operation: () => T): T {
    const previous = this.phase
    this.enter(phase)
    try {
      return operation()
    } finally {
      this.enter(previous)
    }
  }

  /**
   * Close the span before observers receive the frozen outcome.
   * @param identity - call identity and final outcome, without arguments or result content.
   * @returns a deeply frozen process-local timing event.
   */
  finish(identity: Omit<ToolExecutionMetrics, 'phasesMs' | 'singleflightHit'>): ToolExecutionMetrics {
    this.enter(this.phase)
    return Object.freeze({
      ...identity,
      singleflightHit: this.singleflightHit,
      phasesMs: Object.freeze({ ...this.phases, total: this.changedAt - this.startedAt }),
    })
  }
}
