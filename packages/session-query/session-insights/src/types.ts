/**
 * Pure types of the session-insights domain: the `sessionUsageLedger`
 * projection-key declaration, the usage ledger value types, the pricing
 * source-tracking vocabulary shared by the catalog, the engine, and Settings UI,
 * and the client-safe DTOs of the `ctx.sessionInsights` service. Free of
 * value imports so `./client` re-exports it to client aggregates.
 *
 * @module @deepseek-ai/dsh-session-insights/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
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
  offPeakRates?: TokenRates | undefined
  /** The route is genuinely free, so zero rates evaluate to `$0.00` rather than unpriced. */
  knownFree?: boolean
  /** Free-text reason shown beside the override in Settings. */
  note?: string
  /** UTC day `YYYY-MM-DD` the override was last written. */
  updatedAt?: string
}

/** Options of a catalog listing. */
export interface PricingCatalogListingOptions {
  /** User overrides, listed first and removing the lower-tier rows they cover. */
  overrides?: readonly UserPricingOverride[]
  /** Append the pi-ai catalog rows; the verified catalog alone is listed when omitted. */
  includeCatalogFallback?: boolean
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

/** A value produced synchronously or asynchronously. */
export type InsightsMaybePromise<T> = T | Promise<T>

/** When the derived SQLite index opens: at service start, at the first aggregate query, or never. */
export type InsightsOpenAt = 'first-query' | 'startup' | 'never'

/** SQLite journal mode of the derived index. */
export type InsightsJournalMode = 'wal' | 'delete' | 'truncate' | 'persist'

/**
 * A reporting window: a trailing preset counted back from today's UTC day
 * inclusive, `'all'` for the whole ledger, or an explicit inclusive
 * `YYYY-MM-DD` day range.
 */
export type InsightsDateRange = '7d' | '30d' | '90d' | '365d' | 'all' | {
  readonly fromDay: string
  readonly toDay: string
}

/** Request of {@link InsightsOverviewResult}. */
export interface InsightsOverviewRequest {
  /** Reporting window; defaults to `'30d'`. */
  range?: InsightsDateRange
  /** Exact working directory to report; `null` selects sessions created without one, omission reports every session. */
  cwd?: string | null
  /** Restricts usage to this provider route. */
  provider?: string
  /** Restricts usage to this model id. */
  model?: string
  /** Clock the window, streaks, and price staleness are measured against; defaults to the current time. */
  nowMs?: number
}

/**
 * Token totals over a set of settled requests. `cacheWriteLongTokens` counts
 * long-retention cache writes separately from `cacheWriteTokens`, matching the
 * additive billing formula.
 */
export interface InsightsTokenTotals {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteLongTokens: number
  /** Uncached input plus cache reads plus cache writes (standard and long retention). */
  totalPromptTokens: number
  /** `totalPromptTokens` plus output tokens. */
  totalTokens: number
  /** `cacheReadTokens / totalPromptTokens`, or `null` without prompt tokens; never an unweighted request average. */
  cacheHitRate: number | null
}

/**
 * Headline figures of one reporting window. Cost fields sum priced requests
 * only: `estimatedCostUsd` is `null` when no request in the window is priced,
 * and `unpricedRequests` says how much is missing from the estimate.
 */
export interface InsightsOverviewKpis extends InsightsTokenTotals {
  estimatedCostUsd: number | null
  pricedRequests: number
  unpricedRequests: number
  /** `${provider}:${model}` keys of the routes with unpriced requests, sorted. */
  unpricedModels: readonly string[]
  /** UTC days in the window with at least one settled request. */
  activeDays: number
  /**
   * Consecutive UTC days with at least one settled request ending at today's
   * UTC day; when today has no request yet, the run ends at yesterday instead,
   * and it is 0 when neither day has a request.
   */
  currentStreak: number
  /** Longest run of consecutive request-bearing UTC days in the window. */
  longestStreak: number
  /** Sessions with at least one request or compaction in the window. */
  sessionCount: number
  /** Settled requests in the window. */
  requestCount: number
  /** Closed turns over the reporting sessions, whole-log. */
  turns: number
  /** Closed steps over the reporting sessions, whole-log. */
  steps: number
  /** Mean first-token latency over steps that recorded one, or `null`. */
  avgTtftMs: number | null
  /** Mean decode speed in output tokens per second over decode-timed steps, or `null`. */
  avgTps: number | null
  compactionCount: number
  pruneCount: number
  shadowedTokens: number
}

/** One UTC day of the 52-week heatmap; inactive days carry zero figures and a `null` cost. */
export interface InsightsHeatmapPoint {
  day: string
  totalTokens: number
  costUsd: number | null
  /** Sessions with at least one request on this day. */
  sessionCount: number
  requestCount: number
}

/** One UTC day of the daily series; inactive days carry zero figures and a `null` cost. */
export interface InsightsDailyPoint extends InsightsTokenTotals {
  day: string
  costUsd: number | null
  requests: number
  compactionCount: number
  shadowedTokens: number
}

/** Usage and cost of one provider route in the window, priced with the overrides in effect at read time. */
export interface InsightsModelBreakdown extends InsightsTokenTotals {
  provider: string
  model: string
  requests: number
  costUsd: number | null
  sourceKind: PricingSourceKind
  freshness: PricingFreshness
  sourceUrl?: string
  verifiedAt?: string
  upcomingChange?: ScheduledPriceChange
}

/** Usage and cost of the sessions created in one working directory. */
export interface InsightsWorkspaceBreakdown extends InsightsTokenTotals {
  /** Creation working directory; `null` groups sessions created without one. */
  cwd: string | null
  sessionCount: number
  requests: number
  costUsd: number | null
}

/** One session's usage and cost within a reporting window. */
export interface InsightsSessionSummaryRow extends InsightsTokenTotals {
  sessionId: string
  /** Latest logged title, or `null`. */
  title: string | null
  cwd: string | null
  /** Creation time in Unix epoch milliseconds. */
  createdAt: number
  /** Whether the session is currently in `ctx.sessions`. */
  live: boolean
  requests: number
  /** Closed turns in the whole session. */
  turns: number
  /** Closed steps in the whole session. */
  steps: number
  costUsd: number | null
}

/** One extension metric; `tone` defaults to `'neutral'`. */
export interface InsightsExtensionMetric {
  key: string
  label: string
  value: string
  detail?: string
  tone?: 'neutral' | 'positive' | 'warning'
}

/** One titled group of extension metrics contributed by a plugin. */
export interface InsightsExtensionSection {
  /** Contributor-scoped section id, unique within one result. */
  id: string
  title: string
  metrics: readonly InsightsExtensionMetric[]
}

/** The complete overview of one reporting window. */
export interface InsightsOverviewResult {
  /** First filtered UTC day, or `null` for an unbounded start. */
  fromDay: string | null
  /** Last filtered UTC day, or `null` for an unbounded end. */
  toDay: string | null
  kpis: InsightsOverviewKpis
  /**
   * One point per UTC day of the heatmap window: the trailing 364 days ending
   * at today for presets and `'all'`, or the requested custom range.
   */
  heatmap: readonly InsightsHeatmapPoint[]
  /**
   * One point per UTC day of the series window: the requested preset, the
   * heatmap window for `'all'`, or the requested custom range.
   */
  dailySeries: readonly InsightsDailyPoint[]
  /** Routes in descending total tokens; ties keep the index order. */
  byModel: readonly InsightsModelBreakdown[]
  /** Working directories in descending total tokens; ties keep the index order. */
  byWorkspace: readonly InsightsWorkspaceBreakdown[]
  /** The ten sessions with the most total tokens in the window, in descending order. */
  topSessions: readonly InsightsSessionSummaryRow[]
  /** Contributor sections in registration order. */
  extensions: readonly InsightsExtensionSection[]
}

/** Request of {@link InsightsDaySessionsResult}. */
export interface InsightsDaySessionsRequest {
  /** The `YYYY-MM-DD` UTC day to report. */
  day: string
  /** Exact working directory; `null` selects sessions created without one, omission reports every session. */
  cwd?: string | null
  /** Restricts usage to this provider route. */
  provider?: string
  /** Restricts usage to this model id. */
  model?: string
  /** Clock the price staleness is measured against; defaults to the current time. */
  nowMs?: number
}

/** The sessions active on one UTC day. */
export interface InsightsDaySessionsResult {
  day: string
  /** Sessions with at least one request on the day, in descending total tokens, then ascending session id. */
  sessions: readonly InsightsSessionSummaryRow[]
}

/** Options of a context inspection. */
export interface InspectContextOptions {
  /** Most items `largestItems` returns; defaults to 10. */
  topItemsLimit?: number
}

/** One system-prompt section on the current surface. */
export interface ContextSystemSectionItem {
  /** Seq of the `system/message` event carrying the section. */
  seq: number
  /** Registration name of the source that admitted the section, or `null` for an unattributed prompt. */
  source: string | null
  chars: number
  estimatedTokens: number
  preview: string
}

/** The estimated size of one declared tool schema. */
export interface ContextToolSchemaItem {
  name: string
  estimatedTokens: number
}

/** One current surface item sized under the heuristic estimator. */
export interface ContextSurfaceItem {
  /** Seq of the surface event. */
  seq: number
  /** Turn the event was admitted in, or `null`. */
  turn: number | null
  /** Step the event was admitted in, or `null`. */
  step: number | null
  /** Tool call id of a tool result, or `null`. */
  callId: string | null
  kind: 'system' | 'user' | 'assistant' | 'tool-result' | 'other'
  role: string
  /** Tool name of a tool result, or `null`. */
  label: string | null
  chars: number
  estimatedTokens: number
  preview: string
}

/** One compaction event shadowing surface history. */
export interface ContextCompactionItem {
  /** Seq of the compaction event. */
  seq: number
  /** Event time in Unix epoch milliseconds. */
  time: number
  kind: 'summary' | 'prune'
  shadowedTokens: number
  /** Length of the summary text, or `null` for a prune. */
  summaryChars: number | null
  /** Provider route that wrote a summary, or `null` for a prune. */
  provider: string | null
  /** Model that wrote a summary, or `null` for a prune. */
  model: string | null
}

/** Occupancy figures of one session's latest request. */
export interface ContextPressure {
  /** Provider-reported prompt tokens of the latest settled request, or `null` before any usage. */
  pressureTokens: number | null
  /** Projected prompt tokens of the next request, or `null` without a live token meter. */
  projectedTokens: number | null
  /** Advertised context capacity of the latest route, or `null`. */
  contextWindow: number | null
  /** `pressureTokens / contextWindow` as a percentage, or `null` when either figure is missing. */
  occupancyPercent: number | null
}

/** The complete context inspection of one session. */
export interface ContextInspectionResult {
  sessionId: string
  /** Provider route of the latest request header, or `null` before any request. */
  provider: string | null
  /** Model of the latest request header, or `null` before any request. */
  model: string | null
  pressure: ContextPressure
  /** Heuristic composition of the current surface; `heuristic` is always `true`. */
  breakdown: {
    systemTokens: number
    toolsTokens: number
    messageTokens: number
    heuristic: true
  }
  systemSections: readonly ContextSystemSectionItem[]
  tools: readonly ContextToolSchemaItem[]
  largestItems: readonly ContextSurfaceItem[]
  compactions: readonly ContextCompactionItem[]
  /** Contributor sections in registration order. */
  extensions: readonly InsightsExtensionSection[]
}

/** One session of a fleet lineage tree. */
export interface FleetAgentNode {
  sessionId: string
  /** Session that created this one, or `null` at the top of the visible lineage. */
  parentSessionId: string | null
  title: string | null
  /** Creation time in Unix epoch milliseconds. */
  createdAt: number
  cwd: string | null
  /** Whether the session is currently in `ctx.sessions`. */
  live: boolean
  /** Whether this node is the session the fleet was requested for. */
  isTarget: boolean
  tokenUsage: {
    uncachedInputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
  }
  /** `cacheReadTokens / (uncachedInputTokens + cacheReadTokens + cacheWriteTokens)`, or `null` without prompt tokens. */
  cacheHitRate: number | null
  contextPressure: ContextPressure
  stats: {
    turns: number
    steps: number
    llmMs: number
    toolMs: number
  }
  /** Whole-ledger cost under the overrides in effect at read time. */
  costSummary: SessionCostSummary
  children: readonly FleetAgentNode[]
}

/** The complete lineage tree of one session and its totals. */
export interface FleetLineageResult {
  targetSessionId: string
  /** The outermost known ancestor; its children chain down to the target and the target's descendants. */
  root: FleetAgentNode
  rollup: {
    agentCount: number
    liveCount: number
    tokens: InsightsTokenTotals
    /** Sum of every node's priced routes, or `null` when no node has a priced request. */
    estimatedCostUsd: number | null
    /** Requests on unpriced routes over every node. */
    unpricedRequests: number
    turns: number
    steps: number
  }
}

/** What an overview contributor sees: the request as given and the core KPIs it extends. */
export interface InsightsOverviewContribution {
  readonly request: InsightsOverviewRequest
  readonly kpis: InsightsOverviewKpis
}

/** What a context contributor sees: the inspected session and its heuristic surface composition. */
export interface InsightsContextContribution {
  readonly sessionId: SessionId
  readonly breakdown: ContextInspectionResult['breakdown']
}

/**
 * A plugin extending insights results with its own sections. At least one
 * hook is set; each hook's sections are appended in registration order.
 */
export interface InsightsContributor {
  /** Stable unique id; a duplicate id is rejected. */
  readonly id: string
  /**
   * Contributes sections to an overview.
   * @param input - the overview request and its core KPIs.
   * @returns the sections to append to `extensions`.
   */
  overview?(input: InsightsOverviewContribution): InsightsMaybePromise<readonly InsightsExtensionSection[]>
  /**
   * Contributes sections to a context inspection.
   * @param input - the inspected session and its heuristic breakdown.
   * @returns the sections to append to `extensions`.
   */
  context?(input: InsightsContextContribution): InsightsMaybePromise<readonly InsightsExtensionSection[]>
}
