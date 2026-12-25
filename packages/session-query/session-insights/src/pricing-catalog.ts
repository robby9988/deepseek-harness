/**
 * The three-tier pricing catalog: the user-override schema, the
 * primary-source verified rows, and the pi-ai catalog index that serves as
 * the unverified fallback tier.
 *
 * Verified rows carry the page they were read from and the day they were
 * verified; the pi-ai index carries neither, so the engine reports it as
 * `'catalog-fallback'`. The index is built once at module load: the
 * `providers/all` import dominates its cost and a synchronous resolver
 * cannot defer an ESM import.
 *
 * @module @deepseek-ai/dsh-session-insights/pricing-catalog
 */

import { z } from 'zod'
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import type {
  ModelPricingEntry,
  PeakWindowRule,
  PromptTierRates,
  ScheduledPriceChange,
  TokenRates,
  UserPricingOverride,
} from './types.ts'

/** UTC day the primary-source rows were last verified against their pages. */
export const OFFICIAL_PRICING_VERIFIED_AT = '2026-12-24'

/** The day Gemini promotional pricing ends; list prices resume the next day. */
export const GEMINI_PROMO_ENDS = '2026-12-31'

/** The day Gemini 4 cache writes start billing at 1.25x the base input rate. */
export const GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM = '2027-01-12'

const usdPerMillion = z.number().nonnegative()

/** Zod schema of {@link TokenRates}. */
export const tokenRatesSchema = z.object({
  input: usdPerMillion,
  output: usdPerMillion,
  cacheRead: usdPerMillion,
  cacheWrite: usdPerMillion,
  cacheWriteLong: usdPerMillion.exactOptional(),
}).strict()

/** Zod schema of a user pricing override as Settings and cordis.yml store it. */
export const userPricingOverrideSchema: z.ZodType<UserPricingOverride> = z.object({
  key: z.string().min(1),
  rates: tokenRatesSchema,
  offPeakRates: tokenRatesSchema.exactOptional(),
  knownFree: z.boolean().exactOptional(),
  note: z.string().exactOptional(),
  updatedAt: z.string().exactOptional(),
}).strict()

type PriceList = readonly [input: number, output: number, cacheRead: number, cacheWrite: number, cacheWriteLong?: number]

/**
 * Token rates from a USD-per-million price list.
 * @param list - `input, output, cacheRead, cacheWrite[, cacheWriteLong]`.
 * @returns the rates, with `cacheWriteLong` only when the list has one.
 */
function rates(...list: PriceList): TokenRates {
  const [input, output, cacheRead, cacheWrite, cacheWriteLong] = list
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cacheWriteLong === undefined ? {} : { cacheWriteLong }),
  }
}

const DEEPSEEK_PRICING_URL = 'https://api-docs.deepseek.com/quick_start/pricing/'
const OPENAI_PRICING_URL = 'https://developers.openai.com/api/docs/pricing.md'
const ANTHROPIC_PRICING_URL = 'https://platform.claude.com/docs/en/about-claude/pricing'
const GEMINI_PRICING_URL = 'https://aistudio.google.com/docs/pricing'
const GEMINI_CACHING_URL = 'https://aistudio.google.com/docs/caching'

/** Provider routes the DeepSeek official rows price. */
const DEEPSEEK_PROVIDERS: readonly string[] = ['deepseek-official', 'deepseek']

const DEEPSEEK_SCHEDULE_NOTE =
  'Off-peak is half price on the UTC weekday schedule; CN statutory holidays are off-peak and need a manual override.'

const ANTHROPIC_TIERS_NOTE =
  'Long-context tiers above 200k prompt tokens for Fable, Opus, and Sonnet are not verified and omitted.'

/** The prompt-size boundary above which OpenAI long-context rates apply. */
const OPENAI_LONG_CONTEXT_ABOVE = 272_000

/** The prompt-size boundary above which Claude Haiku long-context rates apply. */
const ANTHROPIC_HAIKU_LONG_CONTEXT_ABOVE = 100_000

/** The Gemini 4 cache-write rule: a multiple of the row's own base input rate, so no base rate is authored here. */
const GEMINI_4_CACHE_WRITE_CHANGE: ScheduledPriceChange = {
  effectiveFrom: GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM,
  cacheWriteInputMultiplier: 1.25,
  note: `Gemini 4 cache writes bill at 1.25x the base input rate; ${GEMINI_CACHING_URL}`,
}

/**
 * The peak schedule rule of one DeepSeek model.
 * @param offPeakRates - the model's off-peak rates.
 * @returns the rule pairing the UTC weekday schedule with those rates.
 */
function deepseekRule(offPeakRates: TokenRates): PeakWindowRule {
  return { kind: 'deepseek-utc-weekday', offPeakRates, note: DEEPSEEK_SCHEDULE_NOTE }
}

/**
 * DeepSeek rows for one model under every {@link DEEPSEEK_PROVIDERS} route.
 * @param model - model id.
 * @param displayName - marketing name.
 * @param peak - peak-hour rates.
 * @param rule - the model's off-peak rule.
 * @returns one verified row per provider route.
 */
function deepseekRows(model: string, displayName: string, peak: TokenRates, rule: PeakWindowRule): ModelPricingEntry[] {
  return DEEPSEEK_PROVIDERS.map((provider): ModelPricingEntry => ({
    key: `${provider}:${model}`,
    provider,
    model,
    displayName,
    sourceKind: 'official-verified',
    sourceUrl: DEEPSEEK_PRICING_URL,
    verifiedAt: OFFICIAL_PRICING_VERIFIED_AT,
    rates: peak,
    offPeakRates: rule.offPeakRates,
    peakSchedule: rule.kind,
    notes: rule.note,
  }))
}

/**
 * One verified row.
 * @param provider - provider route.
 * @param model - model id.
 * @param sourceUrl - primary-source page.
 * @param base - base rates.
 * @param extras - tiers, scheduled changes, or notes.
 * @returns the row.
 */
function verifiedRow(
  provider: string,
  model: string,
  sourceUrl: string,
  base: TokenRates,
  extras: Pick<ModelPricingEntry, 'tiers' | 'scheduledChanges' | 'notes'> = {},
): ModelPricingEntry {
  return {
    key: `${provider}:${model}`,
    provider,
    model,
    sourceKind: 'official-verified',
    sourceUrl,
    verifiedAt: OFFICIAL_PRICING_VERIFIED_AT,
    rates: base,
    ...extras,
  }
}

/** OpenAI rows: long-context rates above 272k prompt tokens; cache writes at 1.25x input for 30 minutes and 2.5x for 12 hours. */
function openaiRows(): ModelPricingEntry[] {
  const table: readonly (readonly [model: string, short: PriceList, long: PriceList])[] = [
    ['gpt-6.3-astra', [8, 40, 0.4, 10, 20], [16, 60, 0.8, 20, 40]],
    ['gpt-6.2-astra', [8, 40, 0.4, 10, 20], [16, 60, 0.8, 20, 40]],
    ['gpt-6.2-sol', [2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10]],
    ['gpt-6.1-terra', [1, 5, 0.05, 1.25, 2.5], [2, 7.5, 0.1, 2.5, 5]],
    ['gpt-6-luna', [0.1, 0.5, 0.01, 0.125, 0.25], [0.2, 0.75, 0.02, 0.25, 0.5]],
  ]
  return table.map(([model, short, long]) =>
    verifiedRow('openai', model, OPENAI_PRICING_URL, rates(...short), {
      tiers: [{ inputTokensAbove: OPENAI_LONG_CONTEXT_ABOVE, rates: rates(...long) }],
    }))
}

/** Anthropic rows: cache writes at 1.25x input for 5 minutes and 2x for 1 hour; Haiku's single long-context tier above 100k. */
function anthropicRows(): ModelPricingEntry[] {
  const flat: readonly (readonly [model: string, base: PriceList])[] = [
    ['claude-fable-5-2', [8, 40, 0.2, 10, 16]],
    ['claude-opus-5-6', [4, 20, 0.2, 5, 8]],
    ['claude-sonnet-5-6', [2, 10, 0.1, 2.5, 4]],
  ]
  const haiku = verifiedRow('anthropic', 'claude-haiku-5-5', ANTHROPIC_PRICING_URL, rates(0.1, 0.5, 0.01, 0.125, 0.2), {
    tiers: [{ inputTokensAbove: ANTHROPIC_HAIKU_LONG_CONTEXT_ABOVE, rates: rates(0.5, 2.5, 0.05, 0.625, 1) }],
  })
  return [
    ...flat.map(([model, base]) => verifiedRow('anthropic', model, ANTHROPIC_PRICING_URL, rates(...base), {
      notes: ANTHROPIC_TIERS_NOTE,
    })),
    haiku,
  ]
}

/** Gemini Flash rows: promotional prices through 2026-12-31, list prices from 2027-01-01. */
function geminiRows(): ModelPricingEntry[] {
  const promoEnd: ScheduledPriceChange = {
    effectiveFrom: '2027-01-01',
    rates: rates(1.5, 7.5, 0.15, 0),
    note: `Promotional pricing ends ${GEMINI_PROMO_ENDS}`,
  }
  return ['gemini-3.8-flash', 'gemini-3.7-flash'].map(model =>
    verifiedRow('google', model, GEMINI_PRICING_URL, rates(0.75, 3.75, 0.075, 0), {
      scheduledChanges: [promoEnd],
      notes: `Cache pricing: ${GEMINI_CACHING_URL}`,
    }))
}

/** Every primary-source verified row. */
export const OFFICIAL_VERIFIED_PRICING: readonly ModelPricingEntry[] = [
  ...deepseekRows('deepseek-flash', 'DeepSeek Flash', rates(0.3, 1.2, 0.006, 0), deepseekRule(rates(0.15, 0.6, 0.003, 0))),
  ...deepseekRows('deepseek-v4-pro', 'DeepSeek V4 Pro', rates(1.32, 3.96, 0.044, 0), deepseekRule(rates(0.66, 1.98, 0.022, 0))),
  ...openaiRows(),
  ...anthropicRows(),
  ...geminiRows(),
]

/**
 * The pi-ai built-in chat catalog as unverified fallback rows. Gemini 4 rows
 * carry the dated cache-write rule; every base rate stays the catalog's own,
 * since no primary source for these rows has been verified.
 */
export const PI_AI_CATALOG_PRICING: readonly ModelPricingEntry[] = getBuiltinProviders().flatMap(provider =>
  getBuiltinModels(provider).map((model): ModelPricingEntry => {
    const tiers: readonly PromptTierRates[] | undefined = model.cost.tiers?.map(tier => ({
      inputTokensAbove: tier.inputTokensAbove,
      rates: rates(tier.input, tier.output, tier.cacheRead, tier.cacheWrite),
    }))
    return {
      key: `${provider}:${model.id}`,
      provider,
      model: model.id,
      displayName: model.name,
      sourceKind: 'pi-ai-catalog',
      rates: rates(model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite),
      ...(tiers === undefined ? {} : { tiers }),
      ...(model.id.startsWith('gemini-4') ? { scheduledChanges: [GEMINI_4_CACHE_WRITE_CHANGE] } : {}),
    }
  }))
