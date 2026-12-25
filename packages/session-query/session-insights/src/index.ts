/**
 * Function plugin registering the `sessionUsageLedger` projection unit and
 * publishing the pricing engine. The unit folds every committed session
 * event into a per-day, per-route usage ledger served through the
 * session-projection seam; the engine prices that ledger against the
 * three-tier catalog. The plugin owns only the fold; delivery is the
 * seam's.
 *
 * @module @deepseek-ai/dsh-session-insights
 */

import type { Context } from '@deepseek-ai/cordis'
import { classifyUtcPeakSlot, promptBand, sessionUsageLedgerProjectionDefinition, utcDay } from './ledger-projection.ts'
import {
  GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM,
  GEMINI_PROMO_ENDS,
  OFFICIAL_PRICING_VERIFIED_AT,
  OFFICIAL_VERIFIED_PRICING,
  PI_AI_CATALOG_PRICING,
  tokenRatesSchema,
  userPricingOverrideSchema,
} from './pricing-catalog.ts'
import {
  evaluateBucketCost,
  listEffectivePricingCatalog,
  resolveModelPricing,
  summarizeSessionCost,
  type PricingCatalogListingOptions,
} from './pricing-engine.ts'

export type * from './types.ts'
export {
  classifyUtcPeakSlot,
  promptBand,
  sessionUsageLedgerProjectionDefinition,
  utcDay,
  GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM,
  GEMINI_PROMO_ENDS,
  OFFICIAL_PRICING_VERIFIED_AT,
  OFFICIAL_VERIFIED_PRICING,
  PI_AI_CATALOG_PRICING,
  tokenRatesSchema,
  userPricingOverrideSchema,
  evaluateBucketCost,
  listEffectivePricingCatalog,
  resolveModelPricing,
  summarizeSessionCost,
}
export type { PricingCatalogListingOptions }

/** Cordis plugin name. */
export const name = 'session-insights'
/** The projection registry is the plugin's whole purpose; without it the fiber stays pending. */
export const inject = ['sessionProjections']

/**
 * Register the `sessionUsageLedger` unit; the registration is an effect on
 * this plugin's fiber, so unloading removes the key.
 * @param ctx - registrant context carrying the projection registry.
 * @returns when the plugin is ready.
 */
export async function apply(ctx: Context): Promise<void> {
  await ctx.sessionProjections.register(sessionUsageLedgerProjectionDefinition)
}
