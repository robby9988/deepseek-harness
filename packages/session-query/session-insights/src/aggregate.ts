/**
 * Pure aggregation of indexed session facts: reporting windows, streaks,
 * token totals, cost rollups under live pricing, and the overview and day
 * session DTOs. No I/O. Every bucket is priced when it is read, with the
 * overrides in effect at that moment and the rates of its own day, so a price
 * edit recalculates all history without re-indexing.
 *
 * @module @deepseek-ai/dsh-session-insights/aggregate
 */

import { utcDay } from './ledger-projection.ts'
import { evaluateBucketCost, resolveModelPricing } from './pricing-engine.ts'
import { InsightsError } from './error.ts'
import type {
  BucketCostEvaluation,
  InsightsDailyPoint,
  InsightsDateRange,
  InsightsHeatmapPoint,
  InsightsModelBreakdown,
  InsightsOverviewResult,
  InsightsSessionSummaryRow,
  InsightsTokenTotals,
  InsightsWorkspaceBreakdown,
  ModelCostSummary,
  PricingEvaluationOptions,
  SessionCostSummary,
  UsageLedgerBucket,
  UserPricingOverride,
} from './types.ts'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/types'

/** Days in the 52-week heatmap window. */
export const HEATMAP_DAYS = 364

/** Sessions `topSessions` returns. */
export const TOP_SESSIONS_LIMIT = 10

const PRESET_DAYS: Readonly<Record<Exclude<InsightsDateRange, 'all' | { fromDay: string }>, number>> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '365d': 365,
}

const DAY_MS = 86_400_000
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** One indexed session: its header facts, liveness, and whole-log stats. */
export interface IndexedSession {
  id: string
  createdAt: number
  cwd: string | null
  title: string | null
  live: boolean
  stats: SessionStatsProjection
}

/** One indexed ledger cell with the session that owns it; the long cache-write count is always stored. */
export type IndexedBucket = Omit<UsageLedgerBucket, 'cacheWriteLongTokens'> & TokenColumns & { sessionId: string }

/** One indexed day of compaction activity. */
export interface IndexedCompaction {
  sessionId: string
  day: string
  compactionCount: number
  pruneCount: number
  shadowedTokens: number
}

/** The resolved reporting window of one overview. */
export interface DayWindow {
  /** First filtered UTC day, or `null` for an unbounded start. */
  fromDay: string | null
  /** Last filtered UTC day, or `null` for an unbounded end. */
  toDay: string | null
  /** First day of the dense heatmap. */
  heatmapFromDay: string
  /** Last day of the dense heatmap. */
  heatmapToDay: string
  /** First day of the dense daily series. */
  seriesFromDay: string
  /** Last day of the dense daily series. */
  seriesToDay: string
}

/** Session and route restrictions shared by the overview and the day listing; `undefined` leaves a dimension unrestricted. */
export interface OverviewFilter {
  /** Exact creation directory; `null` selects sessions created without one. */
  cwd: string | null | undefined
  provider: string | undefined
  model: string | undefined
}

/** The clock and the live pricing every cost in one read is evaluated under. */
export interface PricingContext {
  nowMs: number
  staleAfterDays: number
  overrides: readonly UserPricingOverride[]
}

/** The indexed rows one overview aggregates. */
export interface OverviewInput {
  window: DayWindow
  filter: OverviewFilter
  pricing: PricingContext
  sessions: readonly IndexedSession[]
  /** Already restricted to the filtered days. */
  buckets: readonly IndexedBucket[]
  /** Already restricted to the filtered days. */
  compactions: readonly IndexedCompaction[]
}

/**
 * Whether a string is a real UTC calendar day in `YYYY-MM-DD` form.
 * @param value - the candidate day.
 * @returns `true` only when it round-trips through a UTC instant.
 */
export function isUtcDay(value: string): boolean {
  if (!DAY_PATTERN.test(value)) return false
  const ms = Date.parse(`${value}T00:00:00Z`)
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

/**
 * Shift a UTC day by whole days.
 * @param day - the `YYYY-MM-DD` day to shift.
 * @param delta - signed day count.
 * @returns the shifted `YYYY-MM-DD` day.
 */
export function addDays(day: string, delta: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10)
}

/**
 * Resolve the reporting window of a request. Presets span their days ending
 * at today; `'all'` is unbounded; a custom range is validated.
 * @param range - the requested range, defaulting to `'30d'`.
 * @param nowMs - the clock that defines today.
 * @returns the filter days and the dense heatmap and series windows.
 * @throws {InsightsError} `INSIGHTS_INVALID_REQUEST` for a malformed or inverted custom range.
 */
export function resolveRange(range: InsightsDateRange | undefined, nowMs: number): DayWindow {
  const today = utcDay(nowMs)
  const heatmapFromDay = addDays(today, -(HEATMAP_DAYS - 1))
  const resolved = range ?? '30d'
  if (resolved === 'all') {
    return { fromDay: null, toDay: null, heatmapFromDay, heatmapToDay: today, seriesFromDay: heatmapFromDay, seriesToDay: today }
  }
  if (typeof resolved === 'string') {
    const fromDay = addDays(today, -(PRESET_DAYS[resolved] - 1))
    return { fromDay, toDay: today, heatmapFromDay, heatmapToDay: today, seriesFromDay: fromDay, seriesToDay: today }
  }
  const { fromDay, toDay } = resolved
  if (!isUtcDay(fromDay) || !isUtcDay(toDay) || fromDay > toDay) {
    throw new InsightsError(
      `session-insights: invalid date range ${JSON.stringify(resolved)}; fromDay and toDay must be YYYY-MM-DD days in order`,
      'INSIGHTS_INVALID_REQUEST',
    )
  }
  return { fromDay, toDay, heatmapFromDay: fromDay, heatmapToDay: toDay, seriesFromDay: fromDay, seriesToDay: toDay }
}

/**
 * The current streak: consecutive request-bearing UTC days ending at today,
 * or at yesterday when today has no request yet.
 * @param activeDays - the request-bearing UTC days.
 * @param today - today's UTC day.
 * @returns the run length; 0 when neither today nor yesterday is active.
 */
export function currentStreak(activeDays: ReadonlySet<string>, today: string): number {
  let cursor = activeDays.has(today) ? today : addDays(today, -1)
  if (!activeDays.has(cursor)) return 0
  let streak = 0
  while (activeDays.has(cursor)) {
    streak += 1
    cursor = addDays(cursor, -1)
  }
  return streak
}

/**
 * The longest run of consecutive request-bearing UTC days.
 * @param activeDays - the request-bearing UTC days.
 * @returns the longest run length; 0 without any active day.
 */
export function longestStreak(activeDays: ReadonlySet<string>): number {
  const days = [...activeDays].sort()
  let longest = 0
  let run = 0
  let previous: string | undefined
  for (const day of days) {
    run = previous !== undefined && addDays(previous, 1) === day ? run + 1 : 1
    longest = Math.max(longest, run)
    previous = day
  }
  return longest
}

/** The five summed usage columns. */
export interface TokenColumns {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWriteLongTokens: number
}

type TokenSum = TokenColumns

function emptyTokenSum(): TokenSum {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0 }
}

function addTokens(sum: TokenSum, tokens: TokenColumns): void {
  sum.uncachedInputTokens += tokens.uncachedInputTokens
  sum.outputTokens += tokens.outputTokens
  sum.cacheReadTokens += tokens.cacheReadTokens
  sum.cacheWriteTokens += tokens.cacheWriteTokens
  sum.cacheWriteLongTokens += tokens.cacheWriteLongTokens
}

/**
 * The token totals of summed buckets.
 * @param sum - the summed token columns.
 * @returns the totals with the token-weighted cache hit rate.
 */
export function tokenTotalsOf(sum: TokenSum): InsightsTokenTotals {
  const totalPromptTokens = sum.uncachedInputTokens + sum.cacheReadTokens + sum.cacheWriteTokens
  return {
    ...sum,
    totalPromptTokens,
    totalTokens: totalPromptTokens + sum.outputTokens,
    cacheHitRate: totalPromptTokens > 0 ? sum.cacheReadTokens / totalPromptTokens : null,
  }
}

/** Zero totals of an empty set of requests. */
export const EMPTY_TOKEN_TOTALS: InsightsTokenTotals = Object.freeze(tokenTotalsOf(emptyTokenSum()))

function totalTokensOf(sum: TokenSum): number {
  return sum.uncachedInputTokens + sum.cacheReadTokens + sum.cacheWriteTokens + sum.outputTokens
}

/**
 * Priced and unpriced requests of a set of buckets. `costUsd` is `null` until
 * the first priced request, so an unpriced or empty set never reads as `$0.00`.
 */
export class CostRollup {
  private _priced = 0
  private _unpriced = 0
  private _cost = 0
  private readonly _unpricedRoutes = new Set<string>()

  /**
   * Add one bucket's evaluation.
   * @param bucket - the priced bucket.
   * @param evaluation - the bucket's cost under the live pricing.
   */
  add(bucket: UsageLedgerBucket, evaluation: BucketCostEvaluation): void {
    if (evaluation.costUsd === null) {
      this._unpriced += bucket.requests
      this._unpricedRoutes.add(`${bucket.provider}:${bucket.model}`)
      return
    }
    this._priced += bucket.requests
    this._cost += evaluation.costUsd
  }

  /** Requests on priced routes. */
  get pricedRequests(): number {
    return this._priced
  }

  /** Requests on unpriced routes. */
  get unpricedRequests(): number {
    return this._unpriced
  }

  /** `${provider}:${model}` keys of the routes with unpriced requests, sorted. */
  get unpricedRoutes(): readonly string[] {
    return [...this._unpricedRoutes].sort()
  }

  /** Sum over priced requests, or `null` before the first priced request. */
  get costUsd(): number | null {
    return this._priced === 0 ? null : this._cost
  }

  /**
   * Absorb every request of another rollup.
   * @param other - the rollup whose requests join this one.
   */
  merge(other: CostRollup): void {
    this._priced += other._priced
    this._unpriced += other._unpriced
    this._cost += other._cost
    for (const route of other._unpricedRoutes) this._unpricedRoutes.add(route)
  }
}

/**
 * Price one bucket under the live pricing and the rates of its own day.
 * @param bucket - the bucket to price.
 * @param pricing - the clock, staleness age, and overrides in effect.
 * @returns the bucket's cost evaluation.
 */
export function priceBucket(bucket: UsageLedgerBucket, pricing: PricingContext): BucketCostEvaluation {
  return evaluateBucketCost(bucket, {
    asOfDay: bucket.day,
    nowMs: pricing.nowMs,
    staleAfterDays: pricing.staleAfterDays,
    overrides: pricing.overrides,
  })
}

function pricingOptions(pricing: PricingContext, asOfDay: string): PricingEvaluationOptions {
  return { asOfDay, nowMs: pricing.nowMs, staleAfterDays: pricing.staleAfterDays, overrides: pricing.overrides }
}

/**
 * The whole-ledger cost summary of one session under the live pricing.
 * @param buckets - the session's ledger cells.
 * @param pricing - the clock, staleness age, and overrides in effect.
 * @returns the per-route rows in first-seen order; `totalUsd` is `null` when any request is unpriced.
 */
export function costSummaryOf(buckets: readonly UsageLedgerBucket[], pricing: PricingContext): SessionCostSummary {
  const routes = new Map<string, ModelCostSummary>()
  let total = 0
  let unpricedRequests = 0
  for (const bucket of buckets) {
    const evaluation = priceBucket(bucket, pricing)
    const key = `${bucket.provider}:${bucket.model}`
    const route = routes.get(key) ?? {
      provider: bucket.provider,
      model: bucket.model,
      costUsd: 0,
      requests: 0,
      sourceKind: evaluation.sourceKind,
      freshness: evaluation.freshness,
    }
    routes.set(key, {
      ...route,
      requests: route.requests + bucket.requests,
      costUsd: route.costUsd === null || evaluation.costUsd === null ? null : route.costUsd + evaluation.costUsd,
    })
    if (evaluation.costUsd === null) {
      unpricedRequests += bucket.requests
    } else {
      total += evaluation.costUsd
    }
  }
  return {
    totalUsd: unpricedRequests === 0 ? total : null,
    unpricedRequests,
    byModel: [...routes.values()],
  }
}

interface SessionAccumulator {
  tokens: TokenSum
  cost: CostRollup
  requests: number
}

interface DayAccumulator {
  tokens: TokenSum
  cost: CostRollup
  sessions: Set<string>
  requests: number
  compactionCount: number
  pruneCount: number
  shadowedTokens: number
}

function sessionRow(session: IndexedSession, accumulator: SessionAccumulator): InsightsSessionSummaryRow {
  return {
    sessionId: session.id,
    title: session.title,
    cwd: session.cwd,
    createdAt: session.createdAt,
    live: session.live,
    requests: accumulator.requests,
    turns: session.stats.turns,
    steps: session.stats.steps,
    costUsd: accumulator.cost.costUsd,
    ...tokenTotalsOf(accumulator.tokens),
  }
}

function newDay(): DayAccumulator {
  return {
    tokens: emptyTokenSum(),
    cost: new CostRollup(),
    sessions: new Set(),
    requests: 0,
    compactionCount: 0,
    pruneCount: 0,
    shadowedTokens: 0,
  }
}

/**
 * Aggregate the indexed rows of one reporting window into the overview DTOs.
 * Ties in a ranking keep the index order of the rows, which the store reads deterministically.
 * @param input - the window, filters, live pricing, and day-restricted rows.
 * @returns the overview without contributor sections.
 */
export function buildOverview(input: OverviewInput): InsightsOverviewResult {
  const { window, filter, pricing } = input
  // Every bucket and compaction row carries an indexed session, so restricting the
  // sessions first restricts the rows without a per-row lookup.
  const sessionsById = new Map(input.sessions
    .filter(session => filter.cwd === undefined || session.cwd === filter.cwd)
    .map(session => [session.id, session]))
  const routeFiltered = filter.provider !== undefined || filter.model !== undefined
  const routeMatches = (bucket: IndexedBucket): boolean =>
    (filter.provider === undefined || bucket.provider === filter.provider)
    && (filter.model === undefined || bucket.model === filter.model)

  const buckets = input.buckets.filter(bucket => sessionsById.has(bucket.sessionId) && routeMatches(bucket))
  const requestSessions = new Set(buckets.map(bucket => bucket.sessionId))
  const compactions = input.compactions.filter(compaction =>
    sessionsById.has(compaction.sessionId) && (!routeFiltered || requestSessions.has(compaction.sessionId)))
  const activeIds = new Set([...requestSessions, ...compactions.map(compaction => compaction.sessionId)])
  const activeSessions = [...sessionsById.values()].filter(session => activeIds.has(session.id))

  const totals = emptyTokenSum()
  const cost = new CostRollup()
  const days = new Map<string, DayAccumulator>()
  const perSession = new Map<string, SessionAccumulator>()
  const perModel = new Map<string, { provider: string; model: string } & SessionAccumulator>()
  for (const bucket of buckets) {
    const evaluation = priceBucket(bucket, pricing)
    addTokens(totals, bucket)
    cost.add(bucket, evaluation)
    const day = days.get(bucket.day) ?? newDay()
    days.set(bucket.day, day)
    addTokens(day.tokens, bucket)
    day.cost.add(bucket, evaluation)
    day.sessions.add(bucket.sessionId)
    day.requests += bucket.requests
    const session = perSession.get(bucket.sessionId) ?? { tokens: emptyTokenSum(), cost: new CostRollup(), requests: 0 }
    perSession.set(bucket.sessionId, session)
    addTokens(session.tokens, bucket)
    session.cost.add(bucket, evaluation)
    session.requests += bucket.requests
    const modelKey = `${bucket.provider}:${bucket.model}`
    const model = perModel.get(modelKey)
      ?? { provider: bucket.provider, model: bucket.model, tokens: emptyTokenSum(), cost: new CostRollup(), requests: 0 }
    perModel.set(modelKey, model)
    addTokens(model.tokens, bucket)
    model.cost.add(bucket, evaluation)
    model.requests += bucket.requests
  }
  for (const compaction of compactions) {
    const day = days.get(compaction.day) ?? newDay()
    days.set(compaction.day, day)
    day.compactionCount += compaction.compactionCount
    day.pruneCount += compaction.pruneCount
    day.shadowedTokens += compaction.shadowedTokens
  }

  let turns = 0
  let steps = 0
  let ttftMs = 0
  let ttftSteps = 0
  let decodeMs = 0
  let decodeTokens = 0
  for (const { stats } of activeSessions) {
    turns += stats.turns
    steps += stats.steps
    ttftMs += stats.ttftMs
    ttftSteps += stats.ttftSteps
    decodeMs += stats.decodeMs
    decodeTokens += stats.decodeTokens
  }
  let compactionCount = 0
  let pruneCount = 0
  let shadowedTokens = 0
  for (const compaction of compactions) {
    compactionCount += compaction.compactionCount
    pruneCount += compaction.pruneCount
    shadowedTokens += compaction.shadowedTokens
  }

  const activeDays = new Set(buckets.map(bucket => bucket.day))
  const heatmap: InsightsHeatmapPoint[] = []
  for (let day = window.heatmapFromDay; day <= window.heatmapToDay; day = addDays(day, 1)) {
    const accumulator = days.get(day)
    heatmap.push({
      day,
      totalTokens: accumulator === undefined ? 0 : totalTokensOf(accumulator.tokens),
      costUsd: accumulator?.cost.costUsd ?? null,
      sessionCount: accumulator?.sessions.size ?? 0,
      requestCount: accumulator?.requests ?? 0,
    })
  }
  const dailySeries: InsightsDailyPoint[] = []
  for (let day = window.seriesFromDay; day <= window.seriesToDay; day = addDays(day, 1)) {
    const accumulator = days.get(day)
    dailySeries.push({
      day,
      costUsd: accumulator?.cost.costUsd ?? null,
      requests: accumulator?.requests ?? 0,
      compactionCount: accumulator?.compactionCount ?? 0,
      shadowedTokens: accumulator?.shadowedTokens ?? 0,
      ...tokenTotalsOf(accumulator?.tokens ?? emptyTokenSum()),
    })
  }

  const provenanceDay = window.toDay ?? utcDay(pricing.nowMs)
  const byModel: InsightsModelBreakdown[] = [...perModel.values()]
    .map((model) => {
      const resolved = resolveModelPricing(model.provider, model.model, pricingOptions(pricing, provenanceDay))
      return {
        provider: model.provider,
        model: model.model,
        requests: model.requests,
        costUsd: model.cost.costUsd,
        sourceKind: resolved.sourceKind,
        freshness: resolved.freshness,
        ...resolved.sourceUrl === undefined ? {} : { sourceUrl: resolved.sourceUrl },
        ...resolved.verifiedAt === undefined ? {} : { verifiedAt: resolved.verifiedAt },
        ...resolved.upcomingChange === undefined ? {} : { upcomingChange: resolved.upcomingChange },
        ...tokenTotalsOf(model.tokens),
      }
    })
    .sort((left, right) => right.totalTokens - left.totalTokens)

  const workspaces = new Map<string | null, { cwd: string | null; sessionCount: number } & SessionAccumulator>()
  for (const session of activeSessions) {
    const workspace = workspaces.get(session.cwd)
      ?? { cwd: session.cwd, sessionCount: 0, tokens: emptyTokenSum(), cost: new CostRollup(), requests: 0 }
    workspaces.set(session.cwd, workspace)
    workspace.sessionCount += 1
    // A compaction-only session joins the workspace count without any request row.
    const accumulator = perSession.get(session.id)
    if (accumulator === undefined) continue
    addTokens(workspace.tokens, accumulator.tokens)
    workspace.cost.merge(accumulator.cost)
    workspace.requests += accumulator.requests
  }
  const byWorkspace: InsightsWorkspaceBreakdown[] = [...workspaces.values()]
    .map(workspace => ({
      cwd: workspace.cwd,
      sessionCount: workspace.sessionCount,
      requests: workspace.requests,
      costUsd: workspace.cost.costUsd,
      ...tokenTotalsOf(workspace.tokens),
    }))
    .sort((left, right) => right.totalTokens - left.totalTokens)

  const topSessions: InsightsSessionSummaryRow[] = rankedSessions(activeSessions, perSession)
    .slice(0, TOP_SESSIONS_LIMIT)
    .map(entry => sessionRow(entry.session, entry.accumulator))

  return {
    fromDay: window.fromDay,
    toDay: window.toDay,
    kpis: {
      ...tokenTotalsOf(totals),
      estimatedCostUsd: cost.costUsd,
      pricedRequests: cost.pricedRequests,
      unpricedRequests: cost.unpricedRequests,
      unpricedModels: cost.unpricedRoutes,
      activeDays: activeDays.size,
      currentStreak: currentStreak(activeDays, utcDay(pricing.nowMs)),
      longestStreak: longestStreak(activeDays),
      sessionCount: activeIds.size,
      requestCount: cost.pricedRequests + cost.unpricedRequests,
      turns,
      steps,
      avgTtftMs: ttftSteps > 0 ? ttftMs / ttftSteps : null,
      avgTps: decodeMs > 0 ? decodeTokens / (decodeMs / 1000) : null,
      compactionCount,
      pruneCount,
      shadowedTokens,
    },
    heatmap,
    dailySeries,
    byModel,
    byWorkspace,
    topSessions,
    extensions: [],
  }
}

/**
 * The sessions that carry an accumulator, most total tokens first, then by id.
 * @param sessions - the indexed sessions to rank.
 * @param perSession - the per-session accumulators; a session without one is skipped.
 * @returns the ranked session and accumulator pairs.
 */
function rankedSessions(
  sessions: Iterable<IndexedSession>,
  perSession: ReadonlyMap<string, SessionAccumulator>,
): Array<{ session: IndexedSession; accumulator: SessionAccumulator }> {
  const ranked: Array<{ session: IndexedSession; accumulator: SessionAccumulator }> = []
  for (const session of sessions) {
    const accumulator = perSession.get(session.id)
    if (accumulator !== undefined) ranked.push({ session, accumulator })
  }
  return ranked.sort((left, right) =>
    totalTokensOf(right.accumulator.tokens) - totalTokensOf(left.accumulator.tokens)
    || left.session.id.localeCompare(right.session.id))
}

/** The indexed rows one day listing aggregates. */
export interface DaySessionsInput {
  filter: OverviewFilter
  pricing: PricingContext
  sessions: readonly IndexedSession[]
  /** Already restricted to the requested day. */
  buckets: readonly IndexedBucket[]
}

/**
 * Aggregate one day's indexed rows into the day listing rows.
 * @param input - the filters, live pricing, sessions, and the day's buckets.
 * @returns the sessions with a request on the day, most tokens first.
 */
export function buildDaySessions(input: DaySessionsInput): InsightsSessionSummaryRow[] {
  const { filter } = input
  const sessionsById = new Map(input.sessions
    .filter(session => filter.cwd === undefined || session.cwd === filter.cwd)
    .map(session => [session.id, session]))
  const perSession = new Map<string, SessionAccumulator>()
  for (const bucket of input.buckets) {
    if (!sessionsById.has(bucket.sessionId)) continue
    if (filter.provider !== undefined && bucket.provider !== filter.provider) continue
    if (filter.model !== undefined && bucket.model !== filter.model) continue
    const accumulator = perSession.get(bucket.sessionId) ?? { tokens: emptyTokenSum(), cost: new CostRollup(), requests: 0 }
    perSession.set(bucket.sessionId, accumulator)
    addTokens(accumulator.tokens, bucket)
    accumulator.cost.add(bucket, priceBucket(bucket, input.pricing))
    accumulator.requests += bucket.requests
  }
  return rankedSessions(sessionsById.values(), perSession).map(entry => sessionRow(entry.session, entry.accumulator))
}
