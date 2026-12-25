/**
 * The three-tier pricing engine: override precedence, verified-row tiers and
 * peak schedules, dated changes, the zero-price guard, staleness, the
 * Settings listing, and session totals with retroactive overrides.
 */

import { describe, expect, it } from 'vitest'
import {
  GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM,
  OFFICIAL_PRICING_VERIFIED_AT,
  OFFICIAL_VERIFIED_PRICING,
  PI_AI_CATALOG_PRICING,
  tokenRatesSchema,
  userPricingOverrideSchema,
} from '../src/pricing-catalog.ts'
import {
  evaluateBucketCost,
  listEffectivePricingCatalog,
  onDay,
  resolveModelPricing,
  summarizeCostWith,
  summarizeSessionCost,
} from '../src/pricing-engine.ts'
import type { ModelPricingEntry, PricingEvaluationOptions, UsageLedgerBucket, UsagePromptBand, UserPricingOverride } from '../src/types.ts'

const DAY = '2026-12-25'
const MILLION = 1_000_000

function at(asOfDay: string, extra: Partial<PricingEvaluationOptions> = {}): PricingEvaluationOptions {
  return { asOfDay, nowMs: Date.parse(`${asOfDay}T12:00:00Z`), staleAfterDays: 90, ...extra }
}

/** One request of 100k uncached input, 20k output, and 50k cache-read tokens unless overridden. */
function bucket(provider: string, model: string, fields: Partial<UsageLedgerBucket> = {}): UsageLedgerBucket {
  return {
    day: DAY,
    provider,
    model,
    timeSlot: 'peak',
    promptBand: 'le100k',
    uncachedInputTokens: 100_000,
    outputTokens: 20_000,
    cacheReadTokens: 50_000,
    cacheWriteTokens: 0,
    requests: 1,
    ...fields,
  }
}

function override(key: string, rates: UserPricingOverride['rates'], extra: Partial<UserPricingOverride> = {}): UserPricingOverride {
  return { key, rates, ...extra }
}

/** The priced cost of one cell; fails the test when the route is unpriced. */
function costOf(cell: UsageLedgerBucket, options: PricingEvaluationOptions): number {
  const cost = evaluateBucketCost(cell, options).costUsd
  if (cost === null) throw new Error(`unpriced route ${cell.provider}:${cell.model}`)
  return cost
}

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const NINES = { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 }

describe('override schemas', () => {
  it('accept a well-formed override and expose it typed', () => {
    const parsed = userPricingOverrideSchema.parse({
      key: 'deepseek:deepseek-flash',
      rates: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, cacheWriteLong: 3 },
      offPeakRates: { input: 0.5, output: 1, cacheRead: 0.25, cacheWrite: 0 },
      knownFree: false,
      note: 'negotiated',
      updatedAt: '2026-12-01',
    })
    expect(parsed.key).toBe('deepseek:deepseek-flash')
    expect(parsed.rates.cacheWriteLong).toBe(3)
    expect(tokenRatesSchema.parse({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 })).toEqual({
      input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0,
    })
  })

  it('reject negative rates, empty keys, and unknown fields', () => {
    expect(() => tokenRatesSchema.parse({ input: -1, output: 2, cacheRead: 0, cacheWrite: 0 })).toThrow()
    expect(() => userPricingOverrideSchema.parse({ key: '', rates: ZERO })).toThrow()
    expect(() => userPricingOverrideSchema.parse({ key: 'm', rates: ZERO, extra: true })).toThrow()
  })
})

describe('tier 1: user overrides', () => {
  it('take precedence over every catalog tier and report user-override freshness', () => {
    const options = at(DAY, { overrides: [override('deepseek:deepseek-flash', NINES, { note: 'negotiated' })] })
    const resolved = resolveModelPricing('deepseek', 'deepseek-flash', options)
    expect(resolved).toEqual({
      provider: 'deepseek', model: 'deepseek-flash', key: 'deepseek:deepseek-flash', rates: NINES, tiers: [],
      sourceKind: 'user-override', freshness: 'user-override', knownFree: false,
    })
    expect(costOf(bucket('deepseek', 'deepseek-flash'), options)).toBeCloseTo(1.53, 12)
  })

  it('match a bare model key for any provider, after the exact provider:model key', () => {
    const both = [override('gpt-6-luna', NINES), override('openai:gpt-6-luna', { input: 7, output: 7, cacheRead: 7, cacheWrite: 7 })]
    expect(resolveModelPricing('openai', 'gpt-6-luna', at(DAY, { overrides: both })).rates?.input).toBe(7)
    expect(resolveModelPricing('azure', 'gpt-6-luna', at(DAY, { overrides: both })).rates?.input).toBe(9)
    const firstWins = [override('openai:gpt-6-luna', NINES), override('openai:gpt-6-luna', ZERO)]
    expect(resolveModelPricing('openai', 'gpt-6-luna', at(DAY, { overrides: firstWins })).rates?.input).toBe(9)
  })

  it('price a route no catalog knows', () => {
    const resolved = resolveModelPricing('private', 'internal-small', at(DAY, { overrides: [override('private:internal-small', NINES)] }))
    expect(resolved).toMatchObject({ sourceKind: 'user-override', freshness: 'user-override', rates: NINES })
  })

  it('carry an off-peak table that prices offpeak cells', () => {
    const options = at(DAY, {
      overrides: [override('deepseek:deepseek-flash', NINES, { offPeakRates: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } })],
    })
    expect(resolveModelPricing('deepseek', 'deepseek-flash', options).offPeakRates).toEqual({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 })
    expect(costOf(bucket('deepseek', 'deepseek-flash'), options)).toBeCloseTo(1.53, 12)
    expect(costOf(bucket('deepseek', 'deepseek-flash', { timeSlot: 'offpeak' }), options)).toBeCloseTo(0.17, 12)
  })

  it('evaluate zero rates as $0.00 only when marked knownFree and treat cacheWriteLong/offPeakRates as priced', () => {
    const free = at(DAY, { overrides: [override('free-model', ZERO, { knownFree: true })] })
    expect(resolveModelPricing('x', 'free-model', free)).toMatchObject({ sourceKind: 'user-override', rates: ZERO, knownFree: true })
    expect(evaluateBucketCost(bucket('x', 'free-model'), free).costUsd).toBe(0)
    expect(resolveModelPricing('x', 'zero-model', at(DAY, { overrides: [override('zero-model', ZERO)] }))).toMatchObject({
      sourceKind: 'unpriced', freshness: 'unpriced', rates: null, knownFree: false,
    })
    const longOnly = resolveModelPricing('x', 'long-only', at(DAY, {
      overrides: [override('long-only', { ...ZERO, cacheWriteLong: 2 })],
    }))
    expect(longOnly.sourceKind).toBe('user-override')
    const offPeakOnly = resolveModelPricing('x', 'offpeak-only', at(DAY, {
      overrides: [override('offpeak-only', ZERO, { offPeakRates: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } })],
    }))
    expect(offPeakOnly.sourceKind).toBe('user-override')
  })

  it('sort scheduledChanges chronologically and apply them to offPeakRates too', () => {
    const outOfOrder: ModelPricingEntry = {
      key: 'custom:scheduled',
      provider: 'custom',
      model: 'scheduled',
      sourceKind: 'official-verified',
      rates: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      offPeakRates: { input: 0.5, output: 0.5, cacheRead: 0, cacheWrite: 0 },
      scheduledChanges: [
        { effectiveFrom: '2027-02-01', cacheWriteInputMultiplier: 1.5, note: 'feb' },
        { effectiveFrom: '2027-01-01', rates: { input: 2 }, note: 'jan' },
      ],
    }
    const before = onDay(outOfOrder, '2026-12-31')
    expect(before.upcomingChange?.effectiveFrom).toBe('2027-01-01')
    expect(before.rates.input).toBe(1)
    expect(before.offPeakRates?.input).toBe(0.5)

    const between = onDay(outOfOrder, '2027-01-15')
    expect(between.upcomingChange?.effectiveFrom).toBe('2027-02-01')
    expect(between.rates.input).toBe(2)
    expect(between.offPeakRates?.input).toBe(2)

    const after = onDay(outOfOrder, '2027-02-01')
    expect(after.upcomingChange).toBeUndefined()
    expect(after.rates).toEqual({ input: 2, output: 1, cacheRead: 0, cacheWrite: 3 })
    expect(after.offPeakRates).toEqual({ input: 2, output: 0.5, cacheRead: 0, cacheWrite: 3 })
  })
})

describe('tier 2: official verified rows', () => {
  it('price DeepSeek peak and off-peak cells from the UTC weekday schedule', () => {
    for (const provider of ['deepseek-official', 'deepseek']) {
      const peak = evaluateBucketCost(bucket(provider, 'deepseek-flash'), at(DAY))
      const offPeak = evaluateBucketCost(bucket(provider, 'deepseek-flash', { timeSlot: 'offpeak' }), at(DAY))
      expect(peak).toMatchObject({
        sourceKind: 'official-verified', freshness: 'fresh',
        sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing/', verifiedAt: OFFICIAL_PRICING_VERIFIED_AT,
      })
      expect(peak.costUsd).toBeCloseTo((100_000 * 0.3 + 20_000 * 1.2 + 50_000 * 0.006) / MILLION, 12)
      expect(offPeak.costUsd).toBeCloseTo((100_000 * 0.15 + 20_000 * 0.6 + 50_000 * 0.003) / MILLION, 12)
      expect(costOf(bucket(provider, 'deepseek-flash'), at(DAY)) / costOf(bucket(provider, 'deepseek-flash', { timeSlot: 'offpeak' }), at(DAY)))
        .toBeCloseTo(2, 12)
    }
    expect(costOf(bucket('deepseek', 'deepseek-v4-pro'), at(DAY))).toBeCloseTo((100_000 * 1.32 + 20_000 * 3.96 + 50_000 * 0.044) / MILLION, 12)
  })

  it('apply OpenAI long-context rates above 272k prompt tokens and bill long cache writes at their own rate', () => {
    const luna = { outputTokens: 100_000, cacheReadTokens: 100_000, cacheWriteTokens: 100_000, cacheWriteLongTokens: 100_000 }
    expect(costOf(bucket('openai', 'gpt-6-luna', luna), at(DAY))).toBeCloseTo(0.0985, 12)
    expect(costOf(bucket('openai', 'gpt-6-luna', { ...luna, promptBand: 'gt512k' }), at(DAY))).toBeCloseTo(0.172, 12)
    const bands: readonly UsagePromptBand[] = ['le100k', '100k_200k', '200k_272k', '272k_512k', 'gt512k']
    const costs = bands.map(promptBand =>
      evaluateBucketCost(bucket('openai', 'gpt-6.2-sol', { promptBand, uncachedInputTokens: MILLION, outputTokens: 0, cacheReadTokens: 0 }), at(DAY)).costUsd)
    expect(costs).toEqual([2, 2, 2, 4, 4])
    for (const model of ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.1-terra']) {
      expect(resolveModelPricing('openai', model, at(DAY)).tiers).toHaveLength(1)
    }
  })

  it("apply Claude Haiku's long-context tier above 100k prompt tokens and keep the flat models flat", () => {
    const one = { uncachedInputTokens: MILLION, outputTokens: 0, cacheReadTokens: 0 }
    expect(costOf(bucket('anthropic', 'claude-haiku-5-5', one), at(DAY))).toBeCloseTo(0.1, 12)
    expect(costOf(bucket('anthropic', 'claude-haiku-5-5', { ...one, promptBand: '100k_200k' }), at(DAY))).toBeCloseTo(0.5, 12)
    expect(costOf(bucket('anthropic', 'claude-haiku-5-5', { ...one, promptBand: 'gt512k' }), at(DAY))).toBeCloseTo(0.5, 12)
    for (const [model, input] of [['claude-fable-5-2', 8], ['claude-opus-5-6', 4], ['claude-sonnet-5-6', 2]] as const) {
      expect(costOf(bucket('anthropic', model, { ...one, promptBand: 'gt512k' }), at(DAY))).toBeCloseTo(input, 12)
    }
  })

  it('flip Gemini Flash from promotional to list pricing on 2027-01-01', () => {
    const one = { uncachedInputTokens: MILLION, outputTokens: 0, cacheReadTokens: 0 }
    const promo = resolveModelPricing('google', 'gemini-3.8-flash', at('2026-12-31'))
    expect(promo.rates).toEqual({ input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 })
    expect(promo.freshness).toBe('upcoming-change')
    expect(promo.upcomingChange).toMatchObject({ effectiveFrom: '2027-01-01', note: 'Promotional pricing ends 2026-12-31' })
    expect(costOf(bucket('google', 'gemini-3.8-flash', one), at('2026-12-31'))).toBeCloseTo(0.75, 12)
    const list = resolveModelPricing('google', 'gemini-3.8-flash', at('2027-01-01'))
    expect(list.rates).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 })
    expect(list.freshness).toBe('fresh')
    expect(list.upcomingChange).toBeUndefined()
    expect(costOf(bucket('google', 'gemini-3.8-flash', one), at('2027-01-01'))).toBeCloseTo(1.5, 12)
    expect(resolveModelPricing('google', 'gemini-3.7-flash', at(DAY)).freshness).toBe('upcoming-change')
  })

  it('report stale once the verification is older than staleAfterDays, independently of the evaluation day', () => {
    const late = { nowMs: Date.parse('2027-01-24T00:00:00Z'), staleAfterDays: 30 }
    expect(resolveModelPricing('openai', 'gpt-6-luna', at('2026-12-25', late)).freshness).toBe('stale')
    const edge = { nowMs: Date.parse('2027-01-23T00:00:00Z'), staleAfterDays: 30 }
    expect(resolveModelPricing('openai', 'gpt-6-luna', at('2026-12-25', edge)).freshness).toBe('fresh')
    expect(evaluateBucketCost(bucket('openai', 'gpt-6-luna'), at('2026-12-25', late)).freshness).toBe('stale')
    expect(resolveModelPricing('google', 'gemini-3.8-flash', at('2026-12-31', late)).freshness).toBe('stale')
  })

  it('default the clock to Date.now() and the evaluation day to its UTC day', () => {
    expect(resolveModelPricing('openai', 'gpt-6-luna', { staleAfterDays: 36_500 })).toMatchObject({
      key: 'openai:gpt-6-luna', sourceKind: 'official-verified', freshness: 'fresh',
    })
  })

  it('beat the pi-ai catalog for the same route', () => {
    expect(PI_AI_CATALOG_PRICING.some(row => row.key === 'anthropic:claude-haiku-5-5')).toBe(true)
    expect(resolveModelPricing('anthropic', 'claude-haiku-5-5', at(DAY)).sourceKind).toBe('official-verified')
    expect(OFFICIAL_VERIFIED_PRICING.every(row => row.verifiedAt === OFFICIAL_PRICING_VERIFIED_AT)).toBe(true)
  })
})

describe('tier 3: pi-ai catalog fallback', () => {
  const uncached = { uncachedInputTokens: MILLION, outputTokens: 0, cacheReadTokens: 0 }

  it('apply the Gemini 4 cache-write rule from 2027-01-12 without inventing base rates', () => {
    expect(GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM).toBe('2027-01-12')
    const before = resolveModelPricing('google', 'gemini-4-argon', at('2027-01-11'))
    expect(before.rates).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 })
    expect(before).toMatchObject({ sourceKind: 'pi-ai-catalog', freshness: 'upcoming-change', key: 'google:gemini-4-argon', knownFree: false })
    expect(before.upcomingChange).toMatchObject({ effectiveFrom: '2027-01-12', cacheWriteInputMultiplier: 1.25 })
    expect(before.sourceUrl).toBeUndefined()
    expect(before.verifiedAt).toBeUndefined()
    expect(costOf(bucket('google', 'gemini-4-argon', { ...uncached, cacheWriteTokens: MILLION }), at('2027-01-11'))).toBeCloseTo(2, 12)
    const after = resolveModelPricing('google', 'gemini-4-argon', at('2027-01-12'))
    expect(after.rates).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 })
    expect(after.freshness).toBe('catalog-fallback')
    expect(after.upcomingChange).toBeUndefined()
    expect(costOf(bucket('google', 'gemini-4-argon', { ...uncached, cacheWriteTokens: MILLION }), at('2027-01-12'))).toBeCloseTo(4.5, 12)
  })

  it('pick the passing tier with the highest bound including non-aligned thresholds inside a band', () => {
    const qwen = PI_AI_CATALOG_PRICING.find(row => row.key === 'openrouter:qwen/qwen3.7-flash')
    expect(qwen?.tiers).toHaveLength(2)
    // Inside 200k_272k: 220k hits the 32k tier (0.1), 260k hits the 256k tier (0.2).
    const first = evaluateBucketCost(
      bucket('openrouter', 'qwen/qwen3.7-flash', { uncachedInputTokens: 220_000, outputTokens: 0, cacheReadTokens: 0, promptBand: '200k_272k' }),
      at(DAY),
    )
    expect(first).toMatchObject({ sourceKind: 'pi-ai-catalog', freshness: 'catalog-fallback' })
    expect(first.costUsd).toBeCloseTo(0.22 * 0.1, 12)
    const above256k = evaluateBucketCost(
      bucket('openrouter', 'qwen/qwen3.7-flash', { uncachedInputTokens: 260_000, outputTokens: 0, cacheReadTokens: 0, promptBand: '200k_272k' }),
      at(DAY),
    )
    expect(above256k.costUsd).toBeCloseTo(0.26 * 0.2, 12)
    expect(costOf(bucket('openrouter', 'qwen/qwen3.7-flash', { uncachedInputTokens: 600_000, outputTokens: 0, cacheReadTokens: 0, promptBand: 'gt512k' }), at(DAY))).toBeCloseTo(0.6 * 0.2, 12)
    expect(resolveModelPricing('openrouter', 'qwen/qwen3.7-flash', at(DAY)).rates).toEqual(qwen?.rates)
    const longWrite = { promptBand: '200k_272k' as const, uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteLongTokens: 200_000 }
    expect(costOf(bucket('openrouter', 'qwen/qwen3.7-flash', longWrite), at(DAY))).toBeCloseTo(0.2 * 0.125, 12)
    // Zero-request buckets fall back to the band floor.
    expect(costOf(bucket('openrouter', 'qwen/qwen3.7-flash', { ...longWrite, requests: 0 }), at(DAY))).toBeCloseTo(0.2 * 0.125, 12)
    expect('sourceUrl' in first).toBe(false)
    expect('verifiedAt' in first).toBe(false)
  })

  it('resolve an all-zero catalog row as unpriced with a null cost, never $0.00', () => {
    const cell = bucket('google', 'gemma-4-26b-a4b-it', uncached)
    expect(resolveModelPricing('google', 'gemma-4-26b-a4b-it', at(DAY))).toMatchObject({
      rates: null, sourceKind: 'unpriced', freshness: 'unpriced', knownFree: false,
    })
    expect(evaluateBucketCost(cell, at(DAY))).toEqual({ costUsd: null, sourceKind: 'unpriced', freshness: 'unpriced' })
  })
})

describe('unpriced routes', () => {
  it('resolve an unknown route as unpriced under its route key', () => {
    expect(resolveModelPricing('nobody', 'nothing', at(DAY))).toEqual({
      provider: 'nobody', model: 'nothing', key: 'nobody:nothing', rates: null, tiers: [],
      sourceKind: 'unpriced', freshness: 'unpriced', knownFree: false,
    })
    expect(evaluateBucketCost(bucket('nobody', 'nothing'), at(DAY))).toEqual({
      costUsd: null, sourceKind: 'unpriced', freshness: 'unpriced',
    })
  })
})

describe('listEffectivePricingCatalog', () => {
  it('list overrides first and the verified catalog without pi-ai rows, dropping the rows an override covers', () => {
    expect(listEffectivePricingCatalog()).toHaveLength(OFFICIAL_VERIFIED_PRICING.length)
    const overrides = [
      override('deepseek:deepseek-flash', { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }, {
        offPeakRates: ZERO, knownFree: false, note: 'negotiated', updatedAt: '2026-12-01',
      }),
      override('gpt-6-luna', ZERO),
    ]
    const merged = listEffectivePricingCatalog({ overrides })
    expect(merged.slice(0, 2)).toEqual([
      {
        key: 'deepseek:deepseek-flash', provider: 'deepseek', model: 'deepseek-flash', sourceKind: 'user-override',
        rates: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }, offPeakRates: ZERO, knownFree: false,
        notes: 'negotiated', updatedAt: '2026-12-01',
      },
      { key: 'gpt-6-luna', provider: '', model: 'gpt-6-luna', sourceKind: 'user-override', rates: ZERO },
    ])
    expect(merged).toHaveLength(OFFICIAL_VERIFIED_PRICING.length)
    expect(merged.filter(row => row.key === 'deepseek:deepseek-flash').map(row => row.sourceKind)).toEqual(['user-override'])
    expect(merged.some(row => row.model === 'gpt-6-luna' && row.sourceKind !== 'user-override')).toBe(false)
    expect(merged.some(row => row.key === 'deepseek-official:deepseek-flash')).toBe(true)
  })

  it('append the pi-ai rows on request', () => {
    const listed = listEffectivePricingCatalog({ includeCatalogFallback: true })
    expect(listed).toHaveLength(OFFICIAL_VERIFIED_PRICING.length + PI_AI_CATALOG_PRICING.length)
    expect(listed.at(-1)?.sourceKind).toBe('pi-ai-catalog')
  })
})

describe('summarizeSessionCost', () => {
  const options = at(DAY)

  it('sum each route over its cells in first-seen order', () => {
    const summary = summarizeSessionCost([
      bucket('openai', 'gpt-6-luna'),
      bucket('deepseek', 'deepseek-flash', { timeSlot: 'offpeak' }),
      bucket('deepseek', 'deepseek-flash', { uncachedInputTokens: 300_000, outputTokens: 60_000, cacheReadTokens: 150_000, requests: 3 }),
      bucket('openai', 'gpt-6-luna', { day: '2026-12-26', promptBand: 'gt512k', requests: 2 }),
    ], options)
    expect(summary.byModel.map(row => [row.provider, row.model, row.requests])).toEqual([
      ['openai', 'gpt-6-luna', 3], ['deepseek', 'deepseek-flash', 4],
    ])
    expect(summary.byModel[0]?.costUsd).toBeCloseTo(0.0205 + 0.036, 12)
    expect(summary.byModel[1]?.costUsd).toBeCloseTo(3 * 0.0543 + 0.02715, 12)
    expect(summary.totalUsd).toBeCloseTo(0.0205 + 0.036 + 3 * 0.0543 + 0.02715, 12)
    expect(summary.unpricedRequests).toBe(0)
  })

  it('null the total while an unpriced route has requests, and count those requests', () => {
    const summary = summarizeSessionCost([
      bucket('google', 'gemma-4-26b-a4b-it'),
      bucket('openai', 'gpt-6-luna'),
      bucket('google', 'gemma-4-26b-a4b-it', { day: '2026-12-26', requests: 4 }),
    ], options)
    expect(summary.totalUsd).toBeNull()
    expect(summary.unpricedRequests).toBe(5)
    expect(summary.byModel).toMatchObject([
      { provider: 'google', model: 'gemma-4-26b-a4b-it', costUsd: null, requests: 5, sourceKind: 'unpriced', freshness: 'unpriced' },
      { provider: 'openai', model: 'gpt-6-luna', requests: 1, sourceKind: 'official-verified', freshness: 'fresh' },
    ])
    expect(summary.byModel[1]?.costUsd).toBeCloseTo(0.0205, 12)
  })

  it('total an empty ledger at zero', () => {
    expect(summarizeSessionCost([], options)).toEqual({ totalUsd: 0, unpricedRequests: 0, byModel: [] })
  })

  it('null a route costUsd when a later bucket of the same route is unpriced', () => {
    // Gemini 3.8 Flash switches on 2027-01-01; use an override on one route via per-day pricing by mixing an unpriced cell.
    const summary = summarizeSessionCost([
      bucket('google', 'gemma-4-26b-a4b-it'),
      bucket('google', 'gemma-4-26b-a4b-it'),
    ], options)
    expect(summary.totalUsd).toBeNull()
    expect(summary.byModel[0]?.costUsd).toBeNull()
    // Mixed priced then unpriced for the same route via scheduled change / summarizeCostWith.
    const mixed = summarizeCostWith(
      [bucket('openai', 'gpt-6-luna'), bucket('openai', 'gpt-6-luna')],
      (() => {
        let i = 0
        return () => {
          i += 1
          return { costUsd: i === 1 ? 0.5 : null, sourceKind: i === 1 ? 'official-verified' : 'unpriced', freshness: i === 1 ? 'fresh' : 'unpriced' }
        }
      })(),
    )
    expect(mixed.totalUsd).toBeNull()
    expect(mixed.unpricedRequests).toBe(1)
    expect(mixed.byModel[0]).toMatchObject({ provider: 'openai', model: 'gpt-6-luna', costUsd: null, requests: 2 })
  })
})

describe('retroactive override recalculation', () => {
  const ledger: readonly UsageLedgerBucket[] = [
    bucket('deepseek', 'deepseek-flash'),
    bucket('deepseek', 'deepseek-flash', { timeSlot: 'offpeak', uncachedInputTokens: 200_000, outputTokens: 40_000, cacheReadTokens: 100_000, requests: 2 }),
    bucket('openai', 'gpt-6-luna'),
  ]

  it('re-evaluate a whole ledger against an override added after the usage was recorded', () => {
    const official = summarizeSessionCost(ledger, at(DAY))
    const overridden = summarizeSessionCost(ledger, at(DAY, { overrides: [override('deepseek:deepseek-flash', NINES)] }))
    expect(official.byModel[0]).toMatchObject({ sourceKind: 'official-verified', freshness: 'fresh', requests: 3 })
    expect(official.byModel[0]?.costUsd).toBeCloseTo(0.0543 + 2 * 0.02715, 12)
    expect(overridden.byModel[0]).toMatchObject({ sourceKind: 'user-override', freshness: 'user-override', requests: 3 })
    expect(overridden.byModel[0]?.costUsd).toBeCloseTo(1.53 + 3.06, 12)
    expect(overridden.byModel[1]).toEqual(official.byModel[1])
    expect(overridden.totalUsd).toBeCloseTo(1.53 + 3.06 + 0.0205, 12)
  })
})
