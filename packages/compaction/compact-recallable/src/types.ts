/**
 * Configuration vocabulary for the prefix-cache-aware recallable compaction backend.
 *
 * @module @deepseek-ai/dsh-compact-recallable/types
 */

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'compaction': true
  }
}

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'

/** Policy fields shared by the default policy and exact model overrides. */
export interface RecallablePolicyConfig {
  /** Window fraction for pressure; capped at context window minus reserved output and `headroomTokens`. Defaults to `0.8`. */
  thresholdRatio?: number
  /** Additional pressure headroom beyond the routed output reservation. Non-negative integer; defaults to `65536`. */
  headroomTokens?: number
  /** Recent context retained as a fraction of context window minus reserved output tokens. Defaults to `0.16`. */
  retainRatio?: number
  /** Absolute recent-context budget; mutually exclusive with `retainRatio`. */
  retainTokens?: number
  /** Summary provider; set together with `summarizationModel`, or inherit the conversation target. */
  summarizationProvider?: string
  /** Summary model; set together with `summarizationProvider`, or inherit the conversation target. */
  summarizationModel?: string
  /** Provider generation cap for summarization. Defaults to the resolved `headroomTokens`; an explicit cap must be positive. */
  maxTokens?: number
  /** Extra attempts after the first compaction when pressure remains above threshold. Defaults to `1`. */
  compactionRetries?: number
  /** Maximum retries after canonical context overflow; `0` disables recovery. Defaults to `1`. */
  maxOverflowRetries?: number
  /** Target token size for each frozen index chunk. Integer `>= 256` and `>= stubTokens * 2`; defaults to `8000`. */
  chunkTokens?: number
  /** Maximum token budget for each frozen index stub. Integer `>= 64` and `<= 0.25 * chunkTokens`; defaults to `250`. */
  stubTokens?: number
  /** Maximum token budget for the mutable state checkpoint. Integer `>= 128`; defaults to `2048`. */
  stateMaxTokens?: number
  /** Number of most recent committed stubs included for chronological continuity. Integer `>= 0`; defaults to `2`. */
  recentStubsContext?: number
}

/** Exact provider/model override merged over the default compaction policy. */
export interface ModelRecallableCompactPolicyConfig extends RecallablePolicyConfig {
  /** Registered provider route to match. */
  provider: string
  /** Exact routed model id to match within `provider`. */
  model: string
}

/** Recallable compaction configuration with an optional exact-target policy table. */
export interface RecallableCompactionConfig extends RecallablePolicyConfig {
  /** Exact provider/model overrides; duplicate targets fail plugin load. */
  modelPolicies?: ModelRecallableCompactPolicyConfig[]
  /** Enable automatic step-boundary pressure and overflow-recovery listeners. Defaults to `true`. */
  auto?: boolean
}

/** Exactly one validated retention form. */
export type ResolvedRetention =
  | { readonly retainRatio: number; readonly retainTokens?: never }
  | { readonly retainRatio?: never; readonly retainTokens: number }

/** Validated policy fields shared before and after exact-target matching. */
interface ResolvedPolicyFields {
  readonly thresholdRatio: number
  readonly headroomTokens: number
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
  readonly compactionRetries: number
  readonly maxOverflowRetries: number
  readonly chunkTokens: number
  readonly stubTokens: number
  readonly stateMaxTokens: number
  readonly recentStubsContext: number
}

/** Validated immutable config whose target-specific defaults remain unresolved. */
export type ResolvedRecallableConfig = ResolvedPolicyFields & ResolvedRetention & {
  readonly modelPolicies: readonly Readonly<ModelRecallableCompactPolicyConfig>[]
  readonly auto: boolean
}

/** Fully merged policy for one routed conversation target, before capacity scaling. */
export type ResolvedRecallableTargetPolicy = ResolvedPolicyFields & ResolvedRetention & {
  readonly target: Pick<LlmCallConfig, 'provider' | 'model'>
}

/** One routed model's concrete pressure, retention, and chunking budgets. */
export type ResolvedRecallableCompactSpec = Omit<
  ResolvedRecallableTargetPolicy,
  'retainRatio' | 'retainTokens' | 'headroomTokens'
> & {
  /** Adapter-declared full window; token budgets below exclude reserved output tokens. */
  readonly contextWindow: number
  readonly thresholdTokens: number
  readonly retainTokens: number
}

/** Recallable chunking budgets passed to the planner and summarizer. */
export interface RecallChunkBudgets {
  readonly chunkTokens: number
  readonly stubTokens: number
  readonly stateMaxTokens: number
  readonly recentStubsContext: number
}
