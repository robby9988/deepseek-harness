/**
 * The three-tier source-tracked pricing engine. A route's price comes from the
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
  PricingCatalogListingOptions,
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

/** Inclusive prompt-token bounds of each band; `gt512k` has no upper bound. */
const PROMPT_BAND_RANGE: Readonly<Record<UsagePromptBand, readonly [floor: number, ceiling: number]>> = {
  le100k: [0, 100_000],
  '100k_200k': [100_001, 200_000],
  '200k_272k': [200_001, 272_000],
  '272k_512k': [272_001, 512_000],
  gt512k: [512_001, Number.POSITIVE_INFINITY],
}

const OFFICIAL_BY_KEY: ReadonlyMap<string, ModelPricingEntry> = new Map(
  OFFICIAL_VERIFIED_PRICING.map(row => [row.key, row]),
)
const CATALOG_BY_KEY: ReadonlyMap<string, ModelPricingEntry> = new Map(
  PI_AI_CATALOG_PRICING.map(row => [row.key, row]),
)

/**
 * The catalog row of a user override. A bare `model` key lists with an
 * empty `provider`.
 * @param override - the override to project.
 * @returns the row carrying the override's rates and source metadata.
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
  offPeakRates?: TokenRates
  tiers: readonly PromptTierRates[]
  upcomingChange?: ScheduledPriceChange
}

function isZeroRates(rates: TokenRates): boolean {
  return rates.input === 0
    && rates.output === 0
    && rates.cacheRead === 0
    && rates.cacheWrite === 0
    && (rates.cacheWriteLong ?? 0) === 0
}

/**
 * Rates and tiers on one day, and the first change after it. Changes are
 * sorted chronologically by `effectiveFrom` and applied to both base and
 * off-peak rates when present.
 * @param row - the row's base rates and dated changes.
 * @param asOfDay - UTC day `YYYY-MM-DD` whose rates apply.
 * @returns the day's rates and tiers plus the first change not yet in effect.
 */
export function onDay(row: ModelPricingEntry, asOfDay: string): DayRates {
  const changes = [...(row.scheduledChanges ?? [])].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
  const upcomingChange = changes.find(change => change.effectiveFrom > asOfDay)
  let rates = row.rates
  let offPeakRates = row.offPeakRates
  const tiers = row.tiers ?? []
  for (const change of changes) {
    if (change.effectiveFrom > asOfDay) break
    if (change.rates !== undefined) {
      rates = { ...rates, ...change.rates }
      if (offPeakRates !== undefined) {
        offPeakRates = { ...offPeakRates, ...change.rates }
      }
    }
    if (change.cacheWriteInputMultiplier !== undefined) {
      rates = { ...rates, cacheWrite: rates.input * change.cacheWriteInputMultiplier }
      if (offPeakRates !== undefined) {
        offPeakRates = { ...offPeakRates, cacheWrite: offPeakRates.input * change.cacheWriteInputMultiplier }
      }
    }
  }
  return {
    rates,
    ...(offPeakRates === undefined ? {} : { offPeakRates }),
    tiers,
    ...(upcomingChange === undefined ? {} : { upcomingChange }),
  }
}

/**
 * Freshness of a priced route. Verification staleness takes precedence over
 * upcoming scheduled changes.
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
  if (row.verifiedAt !== undefined && nowMs - Date.parse(`${row.verifiedAt}T00:00:00Z`) > staleAfterDays * DAY_MS) {
    return 'stale'
  }
  if (upcomingChange !== undefined) return 'upcoming-change'
  return row.sourceKind === 'official-verified' ? 'fresh' : 'catalog-fallback'
}

/**
 * Resolve one route's price for the evaluation day.
 * @param provider - provider route.
 * @param model - model id.
 * @param options - evaluation day, clock, staleness age, and user overrides.
 * @returns the effective rates with their source metadata; `rates` is `null` for an unpriced route.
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
  const unpriced = isZeroRates(day.rates)
    && (day.offPeakRates === undefined || isZeroRates(day.offPeakRates))
    && row.knownFree !== true
  if (unpriced) {
    return { provider, model, key: row.key, rates: null, tiers: [], sourceKind: 'unpriced', freshness: 'unpriced', knownFree: false }
  }
  return {
    provider,
    model,
    key: row.key,
    rates: day.rates,
    ...(day.offPeakRates === undefined ? {} : { offPeakRates: day.offPeakRates }),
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
 * @returns the cost with the price's source metadata; `costUsd` is `null` for an unpriced route.
 */
export function evaluateBucketCost(
  bucket: UsageLedgerBucket,
  options: PricingEvaluationOptions,
): BucketCostEvaluation {
  const resolved = resolveModelPricing(bucket.provider, bucket.model, options)
  const sourceMetadata = {
    sourceKind: resolved.sourceKind,
    freshness: resolved.freshness,
    ...(resolved.sourceUrl === undefined ? {} : { sourceUrl: resolved.sourceUrl }),
    ...(resolved.verifiedAt === undefined ? {} : { verifiedAt: resolved.verifiedAt }),
  }
  if (resolved.rates === null) return { ...sourceMetadata, costUsd: null }
  const offPeak = resolved.offPeakRates
  const base = offPeak !== undefined && bucket.timeSlot === 'offpeak' ? offPeak : resolved.rates
  const [floor, ceiling] = PROMPT_BAND_RANGE[bucket.promptBand]
  const promptTotal = bucket.uncachedInputTokens
    + bucket.cacheReadTokens
    + bucket.cacheWriteTokens
    + (bucket.cacheWriteLongTokens ?? 0)
  const avgPrompt = bucket.requests > 0 ? promptTotal / bucket.requests : floor
  const effectivePrompt = Math.min(ceiling, Math.max(floor, avgPrompt))
  const rates = tierRatesFor(resolved.tiers, effectivePrompt) ?? base
  const cacheWriteLongRate = rates.cacheWriteLong ?? rates.cacheWrite
  const costUsd = (
    bucket.uncachedInputTokens * rates.input
    + bucket.outputTokens * rates.output
    + bucket.cacheReadTokens * rates.cacheRead
    + bucket.cacheWriteTokens * rates.cacheWrite
    + (bucket.cacheWriteLongTokens ?? 0) * cacheWriteLongRate
  ) / MILLION
  return { ...sourceMetadata, costUsd }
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
 * Summarize the cost of a session's ledger using a caller-supplied per-bucket
 * evaluator, grouping by route in first-seen order and propagating `null` when
 * any bucket of a route is unpriced.
 * @param buckets - the session's ledger cells.
 * @param evaluate - per-bucket cost evaluator.
 * @returns the priced total, which is `null` when any request is unpriced, and the per-route rows.
 */
export function summarizeCostWith(
  buckets: readonly UsageLedgerBucket[],
  evaluate: (bucket: UsageLedgerBucket) => BucketCostEvaluation,
): SessionCostSummary {
  const routes = new Map<string, ModelCostSummary>()
  let pricedTotal = 0
  let unpricedRequests = 0
  for (const bucket of buckets) {
    const evaluation = evaluate(bucket)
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
      route.costUsd = route.costUsd === null || evaluation.costUsd === null
        ? null
        : route.costUsd + evaluation.costUsd
      route.requests += bucket.requests
    }
    if (evaluation.costUsd === null) unpricedRequests += bucket.requests
    else pricedTotal += evaluation.costUsd
  }
  return { totalUsd: unpricedRequests === 0 ? pricedTotal : null, unpricedRequests, byModel: [...routes.values()] }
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
  return summarizeCostWith(buckets, bucket => evaluateBucketCost(bucket, options))
}
