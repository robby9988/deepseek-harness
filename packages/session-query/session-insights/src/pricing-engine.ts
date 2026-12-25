/**
 * The three-tier provenance pricing engine. A route's price comes from the
 * first tier that knows it: a user override, a primary-source verified row,
 * or the pi-ai catalog. Rates are those in effect on the evaluation day, so
 * a dated change flips the price on its `effectiveFrom` day.
 *
 * An unknown route, or a row whose four base rates are all zero without a
 * `knownFree` mark, resolves as `'unpriced'` and evaluates to a `null`
 * cost; it never evaluates to `$0.00`.
 *
 * @module @deepseek-ai/dsh-session-insights/pricing-engine
 */

import { utcDay } from './ledger-projection.ts'
import { OFFICIAL_VERIFIED_PRICING, PI_AI_CATALOG_PRICING } from './pricing-catalog.ts'
import type {
  BucketCostEvaluation,
  ModelCostSummary,
  ModelPricingEntry,
  PricingEvaluationOptions,
  PricingFreshness,
  PromptTierRates,
  ResolvedModelPricing,
  ScheduledPriceChange,
  SessionCostSummary,
  TokenRates,
  UsageLedgerBucket,
  UsagePromptBand,
  UserPricingOverride,
} from './types.ts'

const MILLION = 1_000_000
const DAY_MS = 86_400_000

/** The lowest prompt-token total of each band: the figure a tier bound is tested against. */
const PROMPT_BAND_FLOOR: Readonly<Record<UsagePromptBand, number>> = {
  le100k: 0,
  '100k_200k': 100_001,
  '200k_272k': 200_001,
  '272k_512k': 272_001,
  gt512k: 512_001,
}

const OFFICIAL_BY_KEY: ReadonlyMap<string, ModelPricingEntry> = new Map(
  OFFICIAL_VERIFIED_PRICING.map(row => [row.key, row]),
)
const CATALOG_BY_KEY: ReadonlyMap<string, ModelPricingEntry> = new Map(
  PI_AI_CATALOG_PRICING.map(row => [row.key, row]),
)

/** Options of a catalog listing. */
export interface PricingCatalogListingOptions {
  /** User overrides, listed first and removing the lower-tier rows they cover. */
  overrides?: readonly UserPricingOverride[]
  /** Append the pi-ai catalog rows; the verified catalog alone is listed when omitted. */
  includeCatalogFallback?: boolean
}

/**
 * The catalog row of a user override. A bare `model` key lists with an
 * empty `provider`.
 * @param override - the override to project.
 * @returns the row carrying the override's rates and provenance.
 */
function overrideRow(override: UserPricingOverride): ModelPricingEntry {
  const separator = override.key.indexOf(':')
  return {
    key: override.key,
    provider: separator === -1 ? '' : override.key.slice(0, separator),
    model: override.key.slice(separator + 1),
    sourceKind: 'user-override',
    rates: override.rates,
    ...(override.offPeakRates === undefined ? {} : { offPeakRates: override.offPeakRates }),
    ...(override.knownFree === undefined ? {} : { knownFree: override.knownFree }),
    ...(override.note === undefined ? {} : { notes: override.note }),
    ...(override.updatedAt === undefined ? {} : { updatedAt: override.updatedAt }),
  }
}

/**
 * The user override of one route: the exact `${provider}:${model}` key wins
 * over a bare `model` key; the first override of a key form wins.
 * @param provider - provider route.
 * @param model - model id.
 * @param overrides - user overrides.
 * @returns the override's row, or `undefined` when neither key form matches.
 */
function overrideRowFor(
  provider: string,
  model: string,
  overrides: readonly UserPricingOverride[],
): ModelPricingEntry | undefined {
  const match = overrides.find(override => override.key === `${provider}:${model}`)
    ?? overrides.find(override => override.key === model)
  return match === undefined ? undefined : overrideRow(match)
}

/** One row's rates and tiers on one day, plus the first change after it. */
interface DayRates {
  rates: TokenRates
  tiers: readonly PromptTierRates[]
  upcomingChange?: ScheduledPriceChange
}

/**
 * Rates and tiers on one day, and the first change after it.
 * @param row - the row's base rates and dated changes.
 * @param asOfDay - UTC day `YYYY-MM-DD` whose rates apply.
 * @returns the day's rates and tiers plus the first change not yet in effect.
 */
function onDay(row: ModelPricingEntry, asOfDay: string): DayRates {
  const upcomingChange = row.scheduledChanges?.find(change => change.effectiveFrom > asOfDay)
  let rates = row.rates
  const tiers = row.tiers ?? []
  for (const change of row.scheduledChanges ?? []) {
    if (change.effectiveFrom > asOfDay) continue
    rates = { ...rates, ...change.rates }
    if (change.cacheWriteInputMultiplier !== undefined) {
      rates = { ...rates, cacheWrite: rates.input * change.cacheWriteInputMultiplier }
    }
  }
  return { rates, tiers, ...(upcomingChange === undefined ? {} : { upcomingChange }) }
}

/**
 * Freshness of a priced route.
 * @param row - the row that supplied the price.
 * @param upcomingChange - the next dated change, when one exists.
 * @param staleAfterDays - age in days after which the verification counts as stale.
 * @param nowMs - the clock the age is measured against.
 * @returns the freshness.
 */
function freshnessOf(
  row: ModelPricingEntry,
  upcomingChange: ScheduledPriceChange | undefined,
  staleAfterDays: number,
  nowMs: number,
): PricingFreshness {
  if (row.sourceKind === 'user-override') return 'user-override'
  if (upcomingChange !== undefined) return 'upcoming-change'
  if (row.verifiedAt !== undefined && nowMs - Date.parse(`${row.verifiedAt}T00:00:00Z`) > staleAfterDays * DAY_MS) {
    return 'stale'
  }
  return row.sourceKind === 'official-verified' ? 'fresh' : 'catalog-fallback'
}

/**
 * Resolve one route's price for the evaluation day.
 * @param provider - provider route.
 * @param model - model id.
 * @param options - evaluation day, clock, staleness age, and user overrides.
 * @returns the effective rates with their provenance; `rates` is `null` for an unpriced route.
 */
export function resolveModelPricing(
  provider: string,
  model: string,
  options: PricingEvaluationOptions,
): ResolvedModelPricing {
  const nowMs = options.nowMs ?? Date.now()
  const asOfDay = options.asOfDay ?? utcDay(nowMs)
  const routeKey = `${provider}:${model}`
  const row = overrideRowFor(provider, model, options.overrides ?? [])
    ?? OFFICIAL_BY_KEY.get(routeKey)
    ?? CATALOG_BY_KEY.get(routeKey)
  if (row === undefined) {
    return { provider, model, key: routeKey, rates: null, tiers: [], sourceKind: 'unpriced', freshness: 'unpriced', knownFree: false }
  }
  const day = onDay(row, asOfDay)
  const { input, output, cacheRead, cacheWrite } = day.rates
  const unpriced = input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && row.knownFree !== true
  if (unpriced) {
    return { provider, model, key: row.key, rates: null, tiers: [], sourceKind: 'unpriced', freshness: 'unpriced', knownFree: false }
  }
  return {
    provider,
    model,
    key: row.key,
    rates: day.rates,
    ...(row.offPeakRates === undefined ? {} : { offPeakRates: row.offPeakRates }),
    tiers: day.tiers,
    sourceKind: row.sourceKind,
    freshness: freshnessOf(row, day.upcomingChange, options.staleAfterDays, nowMs),
    ...(row.sourceUrl === undefined ? {} : { sourceUrl: row.sourceUrl }),
    ...(row.verifiedAt === undefined ? {} : { verifiedAt: row.verifiedAt }),
    knownFree: row.knownFree === true,
    ...(day.upcomingChange === undefined ? {} : { upcomingChange: day.upcomingChange }),
  }
}

/**
 * The rates of the passing tier with the highest bound.
 * @param tiers - the route's tiers.
 * @param promptTokens - the figure tested against each `inputTokensAbove`.
 * @returns the tier's rates, or `undefined` when no tier passes.
 */
function tierRatesFor(tiers: readonly PromptTierRates[], promptTokens: number): TokenRates | undefined {
  let selected: PromptTierRates | undefined
  for (const tier of tiers) {
    if (promptTokens > tier.inputTokensAbove && (selected === undefined || tier.inputTokensAbove > selected.inputTokensAbove)) {
      selected = tier
    }
  }
  return selected?.rates
}

/**
 * The USD cost of one ledger cell under its route's effective price.
 * Off-peak rates replace the base rates for an `'offpeak'` cell when the
 * route has them; a passing tier then replaces both. The cell's band stands
 * for its lowest prompt-token total. Long-retention cache writes bill at
 * `cacheWriteLong`, or at `cacheWrite` when the route has no long rate.
 * @param bucket - one ledger cell.
 * @param options - evaluation day, clock, staleness age, and user overrides.
 * @returns the cost with the price's provenance; `costUsd` is `null` for an unpriced route.
 */
export function evaluateBucketCost(
  bucket: UsageLedgerBucket,
  options: PricingEvaluationOptions,
): BucketCostEvaluation {
  const resolved = resolveModelPricing(bucket.provider, bucket.model, options)
  const provenance = {
    sourceKind: resolved.sourceKind,
    freshness: resolved.freshness,
    ...(resolved.sourceUrl === undefined ? {} : { sourceUrl: resolved.sourceUrl }),
    ...(resolved.verifiedAt === undefined ? {} : { verifiedAt: resolved.verifiedAt }),
  }
  if (resolved.rates === null) return { ...provenance, costUsd: null }
  const offPeak = resolved.offPeakRates
  const base = offPeak !== undefined && bucket.timeSlot === 'offpeak' ? offPeak : resolved.rates
  const rates = tierRatesFor(resolved.tiers, PROMPT_BAND_FLOOR[bucket.promptBand]) ?? base
  const cacheWriteLongRate = rates.cacheWriteLong ?? rates.cacheWrite
  const costUsd = (
    bucket.uncachedInputTokens * rates.input
    + bucket.outputTokens * rates.output
    + bucket.cacheReadTokens * rates.cacheRead
    + bucket.cacheWriteTokens * rates.cacheWrite
    + (bucket.cacheWriteLongTokens ?? 0) * cacheWriteLongRate
  ) / MILLION
  return { ...provenance, costUsd }
}

/**
 * The effective catalog for Settings: user overrides first, then every
 * verified row, then optionally the pi-ai rows. An override removes the
 * lower-tier rows its key covers.
 * @param options - overrides to merge and whether to append the pi-ai rows.
 * @returns the merged rows in precedence order.
 */
export function listEffectivePricingCatalog(options: PricingCatalogListingOptions = {}): ModelPricingEntry[] {
  const overrides = options.overrides ?? []
  const covered = new Set(overrides.map(override => override.key))
  const catalog = options.includeCatalogFallback === true
    ? [...OFFICIAL_VERIFIED_PRICING, ...PI_AI_CATALOG_PRICING]
    : OFFICIAL_VERIFIED_PRICING
  return [
    ...overrides.map(overrideRow),
    ...catalog.filter(row => !covered.has(row.key) && !covered.has(row.model)),
  ]
}

/**
 * The cost of a session's ledger, grouped by route in first-seen order.
 * @param buckets - the session's ledger cells.
 * @param options - evaluation day, clock, staleness age, and user overrides.
 * @returns the priced total, which is `null` when any request is unpriced, and the per-route rows.
 */
export function summarizeSessionCost(
  buckets: readonly UsageLedgerBucket[],
  options: PricingEvaluationOptions,
): SessionCostSummary {
  const routes = new Map<string, ModelCostSummary>()
  let pricedTotal = 0
  let unpricedRequests = 0
  for (const bucket of buckets) {
    const evaluation = evaluateBucketCost(bucket, options)
    const key = `${bucket.provider}:${bucket.model}`
    const route = routes.get(key)
    if (route === undefined) {
      routes.set(key, {
        provider: bucket.provider,
        model: bucket.model,
        costUsd: evaluation.costUsd,
        requests: bucket.requests,
        sourceKind: evaluation.sourceKind,
        freshness: evaluation.freshness,
      })
    } else {
      if (route.costUsd !== null && evaluation.costUsd !== null) route.costUsd += evaluation.costUsd
      route.requests += bucket.requests
    }
    if (evaluation.costUsd === null) unpricedRequests += bucket.requests
    else pricedTotal += evaluation.costUsd
  }
  const byModel = [...routes.values()]
  return { totalUsd: unpricedRequests === 0 ? pricedTotal : null, unpricedRequests, byModel }
}
