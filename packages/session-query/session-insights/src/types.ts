/**
 * Pure types of the session-insights domain: the `sessionUsageLedger`
 * projection-key declaration, the usage ledger value types, and the pricing
 * provenance vocabulary shared by the catalog, the engine, and Settings UI.
 * Free of value imports so `./client` re-exports it to client aggregates.
 *
 * @module @deepseek-ai/dsh-session-insights/types
 */

import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

/**
 * Weekday peak or off-peak slot of one request settlement under a
 * provider's UTC weekday schedule; see {@link classifyUtcPeakSlot}.
 */
export type UsageTimeSlot = 'peak' | 'offpeak'

/**
 * Prompt-size band of one request. `promptTokens` is the billed prompt
 * total: uncached input plus cache-read plus cache-write tokens.
 */
export type UsagePromptBand = 'le100k' | '100k_200k' | '200k_272k' | '272k_512k' | 'gt512k'

/**
 * One cell of the per-session usage ledger: every request settled on the
 * same UTC day, under the same provider route, in the same time slot, and in
 * the same prompt band. Requests count model calls; compaction summaries that
 * report usage count as requests under their own summarization route.
 */
export interface UsageLedgerBucket {
  /** UTC day `YYYY-MM-DD` of the settlements. */
  day: string
  /** Provider route the settled request used; `'unknown'` when usage arrived before any route record. */
  provider: string
  /** Model id the settled request used; `'unknown'` when usage arrived before any route record. */
  model: string
  /** Peak slot of the settlements under the provider's UTC weekday schedule. */
  timeSlot: UsageTimeSlot
  /** Prompt-size band of the settlements. */
  promptBand: UsagePromptBand
  /** Summed uncached input tokens over the cell's requests. */
  uncachedInputTokens: number
  /** Summed output tokens over the cell's requests. */
  outputTokens: number
  /** Summed cache-read tokens over the cell's requests. */
  cacheReadTokens: number
  /** Summed cache-write tokens over the cell's requests. */
  cacheWriteTokens: number
  /** Cache-write tokens billed at the provider's long retention rate, when the route distinguishes it. */
  cacheWriteLongTokens?: number
  /** Settled requests folded into this cell. */
  requests: number
}

/** Per-day compaction activity: summarizing and pruning replacements and the tokens they shadowed. */
export interface UsageLedgerDayCompaction {
  /** UTC day `YYYY-MM-DD` of the compaction events. */
  day: string
  /** `compaction/summary` events on this day. */
  compactionCount: number
  /** `compaction/prune` events on this day. */
  pruneCount: number
  /** Summed `shadowedTokenCount` over both event kinds on this day. */
  shadowedTokens: number
}

/**
 * The `sessionUsageLedger` client value: the whole per-session usage ledger
 * grouped into cost-evaluable cells, plus per-day compaction activity.
 */
export interface SessionUsageLedgerProjection {
  buckets: readonly UsageLedgerBucket[]
  compactions: readonly UsageLedgerDayCompaction[]
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * Per-session usage ledger and compaction counts; see
     * {@link SessionUsageLedgerProjection}. Excluded from Session summary
     * payloads: the projection cache still checkpoints it, and a zero-I/O
     * `cachedSnapshot(meta, ['sessionUsageLedger'])` reads it on demand.
     */
    sessionUsageLedger: SessionProjectionSummaryExcluded<SessionUsageLedgerProjection>
  }
}

/** Where a resolved price came from, in precedence order. */
export type PricingSourceKind = 'user-override' | 'official-verified' | 'pi-ai-catalog' | 'unpriced'

/**
 * How current a resolved price is. `'upcoming-change'` — a scheduled change
 * takes effect after the evaluation day; `'stale'` — the verification date is
 * older than the caller's `staleAfterDays`.
 */
export type PricingFreshness = 'fresh' | 'upcoming-change' | 'stale' | 'user-override' | 'catalog-fallback' | 'unpriced'

/** USD list price per one million tokens. */
export interface TokenRates {
  /** Uncached input tokens. */
  input: number
  /** Output tokens. */
  output: number
  /** Cache-read (cache hit) input tokens. */
  cacheRead: number
  /** Cache-write input tokens at the provider's standard retention lifetime. */
  cacheWrite: number
  /** Cache writes at a long retention lifetime (12 hours for OpenAI, 1 hour for Anthropic); defaults to `cacheWrite`. */
  cacheWriteLong?: number
}

/**
 * Rates for requests whose prompt tokens exceed `inputTokensAbove`. A
 * resolution picks the passing tier with the highest `inputTokensAbove` and
 * falls back to the entry's base rates when none passes.
 */
export interface PromptTierRates {
  /** Exclusive lower bound on prompt tokens. */
  inputTokensAbove: number
  /** Price of every request above the bound. */
  rates: TokenRates
}

/**
 * A dated change to a row's rates. On or after `effectiveFrom` the change
 * replaces the fields it names; several changes apply in array order.
 */
export interface ScheduledPriceChange {
  /** First UTC day `YYYY-MM-DD` the change applies. */
  effectiveFrom: string
  /** Rate fields that replace the row's rates. */
  rates?: Partial<TokenRates>
  /**
   * Sets `cacheWrite` to this multiple of the `input` rate as already
   * adjusted by this change. For catalog rows whose base rates are read at
   * resolution time and therefore cannot be authored as absolute numbers.
   */
  cacheWriteInputMultiplier?: number
  note: string
}

/** A provider's UTC weekday peak schedule paired with one model's off-peak rates. */
export interface PeakWindowRule {
  kind: 'deepseek-utc-weekday'
  offPeakRates: TokenRates
  note: string
}

/** One model's price record in the merged catalog. */
export interface ModelPricingEntry {
  /** Catalog key: `${provider}:${model}`. */
  key: string
  provider: string
  model: string
  displayName?: string
  sourceKind: PricingSourceKind
  /** Primary-source page the rates were verified against. */
  sourceUrl?: string
  /** UTC day `YYYY-MM-DD` the rates were verified on. */
  verifiedAt?: string
  /** Base rates: the peak price under a `peakSchedule`, otherwise the only price. */
  rates: TokenRates
  /** Off-peak price under the row's `peakSchedule`. */
  offPeakRates?: TokenRates
  /** The UTC weekday peak schedule the row prices under, when it has one. */
  peakSchedule?: PeakWindowRule['kind']
  tiers?: readonly PromptTierRates[]
  scheduledChanges?: readonly ScheduledPriceChange[]
  /** The model is genuinely free, so zero rates evaluate to `$0.00` rather than unpriced. */
  knownFree?: boolean
  notes?: string
  /** UTC day `YYYY-MM-DD` the record was last written. */
  updatedAt?: string
}

/** A user-authored price for one route; `key` is `${provider}:${model}` or a bare `model`. */
export interface UserPricingOverride {
  /** `${provider}:${model}` wins over a bare `model` key for the same route. */
  key: string
  /** Base rates: the peak price when `offPeakRates` is set, otherwise the only price. */
  rates: TokenRates
  /** Off-peak price; presence alone enables the peak schedule for the route. */
  offPeakRates?: TokenRates
  /** The route is genuinely free, so zero rates evaluate to `$0.00` rather than unpriced. */
  knownFree?: boolean
  /** Free-text reason shown beside the override in Settings. */
  note?: string
  /** UTC day `YYYY-MM-DD` the override was last written. */
  updatedAt?: string
}

/** The effective price of one route on the evaluation day. `rates` is `null` for an unpriced route. */
export interface ResolvedModelPricing {
  provider: string
  model: string
  /** Catalog key that supplied the price; the `${provider}:${model}` route key when unpriced. */
  key: string
  /** Rates in effect on the evaluation day; `null` for an unpriced route. */
  rates: TokenRates | null
  /** Off-peak rates; their presence is what prices `'offpeak'` cells off-peak. */
  offPeakRates?: TokenRates
  tiers: readonly PromptTierRates[]
  sourceKind: PricingSourceKind
  freshness: PricingFreshness
  /** Primary-source page of a verified row. */
  sourceUrl?: string
  /** Verification day of a verified row. */
  verifiedAt?: string
  knownFree: boolean
  /** The next scheduled change after the evaluation day, when one exists. */
  upcomingChange?: ScheduledPriceChange
}

/** Inputs of a price resolution. */
export interface PricingEvaluationOptions {
  /** UTC day `YYYY-MM-DD` whose rates apply; defaults to the UTC day of `nowMs`. */
  asOfDay?: string
  /** Clock for staleness and the default `asOfDay`; defaults to `Date.now()`. */
  nowMs?: number
  /** Age in days after which a `verifiedAt` date counts as stale. */
  staleAfterDays: number
  /** User overrides, applied before every catalog tier. */
  overrides?: readonly UserPricingOverride[]
}

/** The cost of one ledger cell under the resolved price of its route. `costUsd` is `null` for an unpriced route. */
export interface BucketCostEvaluation {
  costUsd: number | null
  sourceKind: PricingSourceKind
  freshness: PricingFreshness
  /** Primary-source page, when a verified row supplied the price. */
  sourceUrl?: string
  /** Verification day, when a verified row supplied the price. */
  verifiedAt?: string
}

/** Cost of one route's requests within a session. `costUsd` is `null` for an unpriced route. */
export interface ModelCostSummary {
  provider: string
  model: string
  /** Sum over the route's priced requests; `null` for an unpriced route. */
  costUsd: number | null
  /** Settled requests on the route. */
  requests: number
  sourceKind: PricingSourceKind
  freshness: PricingFreshness
}

/**
 * Cost of a session's whole ledger. `totalUsd` is `null` when any request is
 * unpriced; `byModel` still prices every priced route.
 */
export interface SessionCostSummary {
  totalUsd: number | null
  /** Requests on unpriced routes. */
  unpricedRequests: number
  byModel: readonly ModelCostSummary[]
}
