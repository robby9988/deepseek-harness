/**
 * The `sessionUsageLedger` projection unit: a pure fold of route records,
 * provider-reported usage settlements, and compaction metering events into
 * per-day, per-route, per-slot, per-band usage cells and per-day compaction
 * counts.
 *
 * Route: the latest `request/header` or `request/context` record names the
 * provider and model of the settlements that follow it; usage settled
 * before any route record lands under `'unknown'`.
 *
 * Settlement: `assistant/message` and `assistant/attempt` contribute the
 * usage the token-meter's `tokenUsage` unit reads (`data.usage`, else the
 * last usage chunk of the embedded stream). A settlement for the same
 * `(turn, step)` as the previous one replaces it, so a streamed sample and
 * the final settlement of one attempt never both count; `llm/retry-started`
 * closes that slot so the retried attempt adds instead.
 *
 * `compaction/summary` usage is a one-shot call under its own `provider`
 * and `model` and always adds.
 *
 * @module @deepseek-ai/dsh-session-insights/ledger-projection
 */

import { z } from 'zod'
import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionUsageLedgerProjection, UsagePromptBand, UsageTimeSlot } from './types.ts'

type SettlementEvent = SessionEvent<'assistant/message' | 'assistant/attempt'>
type CompactionEvent = SessionEvent<'compaction/summary' | 'compaction/prune'>

const UNKNOWN_ROUTE = { provider: 'unknown', model: 'unknown' } as const

const count = z.number().int().nonnegative()

const tokensSchema = z.object({
  uncachedInputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
}).strict()

const cellKeySchema = z.object({
  day: z.string(),
  provider: z.string(),
  model: z.string(),
  timeSlot: z.enum(['peak', 'offpeak']),
  promptBand: z.enum(['le100k', '100k_200k', '200k_272k', '272k_512k', 'gt512k']),
}).strict()

/** One usage cell of the ledger: a cell key plus its summed tokens and request count. */
const bucketSchema = cellKeySchema.extend({ ...tokensSchema.shape, requests: count }).strict()

const compactionSchema = z.object({
  day: z.string(),
  compactionCount: count,
  pruneCount: count,
  shadowedTokens: count,
}).strict()

/** The usage-ledger unit's state schema; the state type is inferred from it. */
const ledgerStateSchema = z.object({
  inheritedEventCount: count,
  route: z.object({ provider: z.string(), model: z.string() }).strict().nullable(),
  buckets: z.array(bucketSchema),
  compactions: z.array(compactionSchema),
  lastAttempt: z.object({ turn: count, step: count, key: cellKeySchema, tokens: tokensSchema }).strict().nullable(),
}).strict()

type LedgerState = z.infer<typeof ledgerStateSchema>
type CellKey = z.infer<typeof cellKeySchema>
type LedgerTokens = z.infer<typeof tokensSchema>
type Bucket = z.infer<typeof bucketSchema>

const viewSchema: z.ZodType<SessionUsageLedgerProjection> = z.object({
  buckets: z.array(bucketSchema),
  compactions: z.array(compactionSchema),
}).strict()

/** Inclusive prompt-token upper bounds of the bounded bands, ascending; `gt512k` is unbounded. */
const PROMPT_BAND_CEILINGS: readonly (readonly [UsagePromptBand, number])[] = [
  ['le100k', 100_000],
  ['100k_200k', 200_000],
  ['200k_272k', 272_000],
  ['272k_512k', 512_000],
]

/**
 * The prompt band of a billed prompt total.
 * @param promptTokens - uncached input plus cache-read plus cache-write tokens.
 * @returns the band whose inclusive ceiling covers the total.
 */
export function promptBand(promptTokens: number): UsagePromptBand {
  for (const [band, ceiling] of PROMPT_BAND_CEILINGS) {
    if (promptTokens <= ceiling) return band
  }
  return 'gt512k'
}

/**
 * The peak slot of one instant under the UTC weekday schedule: Monday to
 * Friday, UTC hours `[1, 4)` and `[6, 10)` are peak; every other instant is
 * off-peak.
 * @param timeMs - Unix epoch milliseconds.
 * @returns `'peak'` or `'offpeak'`.
 */
export function classifyUtcPeakSlot(timeMs: number): UsageTimeSlot {
  const instant = new Date(timeMs)
  const weekday = instant.getUTCDay()
  const hour = instant.getUTCHours()
  const peakHours = (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)
  return weekday >= 1 && weekday <= 5 && peakHours ? 'peak' : 'offpeak'
}

/**
 * The UTC calendar day of one instant.
 * @param timeMs - Unix epoch milliseconds.
 * @returns `YYYY-MM-DD`.
 */
export function utcDay(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10)
}

/** The usage one durable Assistant settlement reports for its attempt, if any. */
function usageOf(event: SettlementEvent): TokenUsage | undefined {
  const settled = event.type === 'assistant/message' ? event.data.usage : undefined
  return settled ?? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

function tokensOf(usage: TokenUsage): LedgerTokens {
  return {
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
  }
}

function cellKey(timeMs: number, provider: string, model: string, tokens: LedgerTokens): CellKey {
  const promptTokens = tokens.uncachedInputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens
  return {
    day: utcDay(timeMs),
    provider,
    model,
    timeSlot: classifyUtcPeakSlot(timeMs),
    promptBand: promptBand(promptTokens),
  }
}

function sameCell(left: CellKey, right: CellKey): boolean {
  return left.day === right.day
    && left.provider === right.provider
    && left.model === right.model
    && left.timeSlot === right.timeSlot
    && left.promptBand === right.promptBand
}

function sameTokens(left: LedgerTokens, right: LedgerTokens): boolean {
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
}

/** One settled request added to (`+1`) or removed from (`-1`) its cell. */
function combined(bucket: Bucket, tokens: LedgerTokens, requestDelta: 1 | -1): Bucket {
  return {
    ...bucket,
    uncachedInputTokens: bucket.uncachedInputTokens + requestDelta * tokens.uncachedInputTokens,
    outputTokens: bucket.outputTokens + requestDelta * tokens.outputTokens,
    cacheReadTokens: bucket.cacheReadTokens + requestDelta * tokens.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens + requestDelta * tokens.cacheWriteTokens,
    requests: bucket.requests + requestDelta,
  }
}

function addUsage(buckets: readonly Bucket[], key: CellKey, tokens: LedgerTokens): Bucket[] {
  const index = buckets.findIndex(bucket => sameCell(bucket, key))
  if (index === -1) return [...buckets, { ...key, ...tokens, requests: 1 }]
  return buckets.map((bucket, at) => at === index ? combined(bucket, tokens, 1) : bucket)
}

/** A cell left without requests leaves the ledger. */
function removeUsage(buckets: readonly Bucket[], key: CellKey, tokens: LedgerTokens): Bucket[] {
  return buckets.flatMap((bucket) => {
    if (!sameCell(bucket, key)) return [bucket]
    const remaining = combined(bucket, tokens, -1)
    return remaining.requests === 0 ? [] : [remaining]
  })
}

function settle(state: LedgerState, event: SettlementEvent): LedgerState {
  const usage = usageOf(event)
  if (usage === undefined) return state
  const { turn, step } = event.data
  const tokens = tokensOf(usage)
  const route = state.route ?? UNKNOWN_ROUTE
  const key = cellKey(event.time, route.provider, route.model, tokens)
  const last = state.lastAttempt
  const replacing = last !== null && last.turn === turn && last.step === step ? last : null
  if (replacing !== null && sameCell(replacing.key, key) && sameTokens(replacing.tokens, tokens)) return state
  const buckets = replacing === null ? state.buckets : removeUsage(state.buckets, replacing.key, replacing.tokens)
  return { ...state, buckets: addUsage(buckets, key, tokens), lastAttempt: { turn, step, key, tokens } }
}

const COMPACTION_DELTA = {
  'compaction/summary': { compactionCount: 1, pruneCount: 0 },
  'compaction/prune': { compactionCount: 0, pruneCount: 1 },
} as const

function addCompaction(state: LedgerState, event: CompactionEvent): LedgerState {
  const day = utcDay(event.time)
  const delta = COMPACTION_DELTA[event.type]
  const shadowedTokens = event.data.shadowedTokenCount
  const index = state.compactions.findIndex(entry => entry.day === day)
  if (index === -1) return { ...state, compactions: [...state.compactions, { day, ...delta, shadowedTokens }] }
  const compactions = state.compactions.map((entry, at) =>
    at === index
      ? {
        ...entry,
        compactionCount: entry.compactionCount + delta.compactionCount,
        pruneCount: entry.pruneCount + delta.pruneCount,
        shadowedTokens: entry.shadowedTokens + shadowedTokens,
      }
      : entry)
  return { ...state, compactions }
}

function withRoute(state: LedgerState, provider: string, model: string): LedgerState {
  const current = state.route
  if (current !== null && current.provider === provider && current.model === model) return state
  return { ...state, route: { provider, model } }
}

/**
 * The `sessionUsageLedger` projection unit. Every event other than a route
 * record, a usage settlement, a retry start, or a compaction metering event
 * returns the same state reference.
 */
export const sessionUsageLedgerProjectionDefinition = {
  key: 'sessionUsageLedger',
  stateVersion: 2,
  stateSchema: ledgerStateSchema,
  init: (_header, inheritedEventCount) => ({ inheritedEventCount, route: null, buckets: [], compactions: [], lastAttempt: null }),
  apply: (state: LedgerState, event: SessionEvent): LedgerState => {
    switch (event.type) {
      case 'request/header':
        return withRoute(state, event.data.header.config.provider, event.data.header.config.model)
      case 'request/context':
        return withRoute(state, event.data.provider, event.data.model)
      case 'llm/retry-started': {
        if (event.seq < state.inheritedEventCount) return state
        const last = state.lastAttempt
        return last !== null && last.turn === event.data.turn && last.step === event.data.step
          ? { ...state, lastAttempt: null }
          : state
      }
      case 'assistant/message':
      case 'assistant/attempt':
        if (event.seq < state.inheritedEventCount) return state
        return settle(state, event)
      case 'compaction/summary': {
        if (event.seq < state.inheritedEventCount) return state
        const summarized = addCompaction(state, event)
        if (event.data.usage === undefined) return summarized
        const tokens = tokensOf(event.data.usage)
        const key = cellKey(event.time, event.data.provider, event.data.model, tokens)
        return { ...summarized, buckets: addUsage(summarized.buckets, key, tokens) }
      }
      case 'compaction/prune':
        if (event.seq < state.inheritedEventCount) return state
        return addCompaction(state, event)
      default:
        return state
    }
  },
  wire: {
    viewSchema,
    view: state => ({ buckets: state.buckets, compactions: state.compactions }),
    summary: false,
  },
} satisfies ProjectionDefinition<'sessionUsageLedger', LedgerState>
