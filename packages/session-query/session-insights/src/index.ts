/**
 * The session-insights package: the `ctx.sessionInsights` Host service (the
 * default export) over the `sessionUsageLedger` projection unit and the
 * three-tier provenance pricing engine. The service owns the disposable
 * derived SQLite index behind its usage and cost overviews, the single-
 * session context inspector and fleet lineage, the pricing catalog listing
 * under the live overrides, and the contributor seam.
 *
 * @module @deepseek-ai/dsh-session-insights
 */

export { default, default as SessionInsightsService } from './service.ts'
export type { InsightsServiceConfig } from './service.ts'
export { DEFAULT_STALE_AFTER_DAYS } from './service.ts'
export { InsightsError } from './error.ts'
export type { InsightsErrorCode } from './error.ts'
export { openInsightsDatabase, SESSION_INSIGHTS_SQLITE_APPLICATION_ID, SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION } from './schema.ts'

export type * from './types.ts'
export {
  classifyUtcPeakSlot,
  promptBand,
  sessionUsageLedgerProjectionDefinition,
  utcDay,
} from './ledger-projection.ts'
export {
  GEMINI_4_CACHE_WRITE_EFFECTIVE_FROM,
  GEMINI_PROMO_ENDS,
  OFFICIAL_PRICING_VERIFIED_AT,
  OFFICIAL_VERIFIED_PRICING,
  PI_AI_CATALOG_PRICING,
  tokenRatesSchema,
  userPricingOverrideSchema,
} from './pricing-catalog.ts'
export {
  evaluateBucketCost,
  listEffectivePricingCatalog,
  resolveModelPricing,
  summarizeSessionCost,
} from './pricing-engine.ts'
export type { PricingCatalogListingOptions } from './pricing-engine.ts'
