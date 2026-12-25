/**
 * Host-only session projection tracking KV-cache-safe baseline injection and
 * extraction scheduling state without scanning raw session logs.
 *
 * @module @deepseek-ai/dsh-tool-memory/projection
 */

import { z } from 'zod'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-memory'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Route identity recorded from the most recent routed assistant reply. */
export interface AnsweredRoute {
  readonly provider: string
  readonly model: string
}

/** Per-session state maintained by the `memoryBaseline` projection. */
export interface MemoryBaselineProjectionState {
  /** Whether the next `agent/pre-step` should inject a frozen baseline snapshot. */
  readonly needsBaseline: boolean
  /** Digest of the most recently injected baseline, or `null` before injection. */
  readonly baselineDigest: string | null
  /** Count of completed `turn/end` events observed in this session. */
  readonly turnsCompleted: number
  /** Reserved persisted watermark (`-1` until an event records extraction). */
  readonly lastExtractedSeq: number
  /** Sequence number of the latest `compaction/summary` event, or `-1`. */
  readonly lastCompactionSeq: number
  /** Last provider/model pair that emitted an assistant message. */
  readonly answeredRoute: AnsweredRoute | null
}

/** Runtime schema validating persisted projection checkpoints. */
export const memoryBaselineStateSchema: z.ZodType<MemoryBaselineProjectionState> = z.object({
  needsBaseline: z.boolean(),
  baselineDigest: z.string().nullable(),
  turnsCompleted: z.number().int().nonnegative(),
  lastExtractedSeq: z.number().int().min(-1),
  lastCompactionSeq: z.number().int().min(-1),
  answeredRoute: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
  }).nullable(),
})

const INITIAL_STATE: MemoryBaselineProjectionState = {
  needsBaseline: true,
  baselineDigest: null,
  turnsCompleted: 0,
  lastExtractedSeq: -1,
  lastCompactionSeq: -1,
  answeredRoute: null,
}

/** Host-only projection definition driving once-per-session and post-compaction injection. */
export const memoryBaselineProjectionDefinition: ProjectionDefinition<
  'memoryBaseline',
  MemoryBaselineProjectionState
> = {
  key: 'memoryBaseline',
  stateVersion: 1,
  stateSchema: memoryBaselineStateSchema,
  init: () => INITIAL_STATE,
  apply: (state, event) => {
    if (event.type === 'user/message' && event.data.source.kind === 'memory-baseline') {
      return {
        ...state,
        needsBaseline: false,
        baselineDigest: event.data.source.digest,
      }
    }
    if (event.type === 'compaction/summary') {
      return {
        ...state,
        needsBaseline: true,
        lastCompactionSeq: event.seq,
      }
    }
    if (event.type === 'turn/end') {
      return {
        ...state,
        turnsCompleted: state.turnsCompleted + 1,
      }
    }
    if (event.type === 'assistant/message' && event.data.message.source.kind === 'model') {
      return {
        ...state,
        answeredRoute: {
          provider: event.data.message.source.provider,
          model: event.data.message.source.model,
        },
      }
    }
    return state
  },
}
