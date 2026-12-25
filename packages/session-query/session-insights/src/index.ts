/**
 * The session-insights package: the `ctx.sessionInsights` Host service (the
 * default export) over the `sessionUsageLedger` projection unit and the
 * three-tier source-tracked pricing engine. The service owns the disposable
 * derived SQLite index behind its usage and cost overviews, the single-
 * session context inspector and fleet lineage, the pricing catalog listing
 * under the live overrides, and the contributor seam that lets plugins append
 * sections to its results.
 *
 * @module @deepseek-ai/dsh-session-insights
 */

import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import { inspectContext } from './context-inspector.ts'
import { getFleet } from './fleet.ts'
import { InsightsError } from './error.ts'
import { sessionUsageLedgerProjectionDefinition } from './ledger-projection.ts'
import { listEffectivePricingCatalog } from './pricing-engine.ts'
import { openInsightsDatabase } from './schema.ts'
import { InsightsSqliteStore, type InsightsSources } from './sqlite-store.ts'
import type { SessionFactsSources } from './session-facts.ts'
import type { PricingContext } from './aggregate.ts'
import type {
  InsightsContextContribution,
  InsightsContributor,
  InsightsDaySessionsRequest,
  InsightsDaySessionsResult,
  InsightsExtensionSection,
  InsightsJournalMode,
  InsightsOpenAt,
  InsightsOverviewContribution,
  InsightsOverviewRequest,
  InsightsOverviewResult,
  InspectContextOptions,
  ContextInspectionResult,
  FleetLineageResult,
  ModelPricingEntry,
  PricingCatalogListingOptions,
  UserPricingOverride,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session insights: usage and cost overviews, context inspection, and fleet lineage. */
    sessionInsights: SessionInsightsService
  }
}

/** Age in days after which a verified catalog date counts as stale, unless configured. */
export const DEFAULT_STALE_AFTER_DAYS = 30

const tokenRates = z.object({
  input: z.number().min(0),
  output: z.number().min(0),
  cacheRead: z.number().min(0),
  cacheWrite: z.number().min(0),
  cacheWriteLong: z.number().min(0),
})

const pricingOverride: z<UserPricingOverride> = z.object({
  key: z.string().required(),
  rates: tokenRates.required(),
  // A nested object alone materializes as `{}`, whose presence would enable
  // the peak schedule with no rates behind it; the undefined member keeps an
  // absent off-peak price absent.
  offPeakRates: z.union([tokenRates, z.const(undefined)]),
  knownFree: z.boolean(),
  note: z.string(),
  updatedAt: z.string(),
})

/**
 * Validated service configuration. `staleAfterDays` and `pricingOverrides`
 * are volatile: Settings edits update the same references in place, and every
 * cost is evaluated against them when it is read.
 */
export interface InsightsServiceConfig {
  /** File path of the disposable derived index; `:memory:` keeps it in process. */
  path: string
  /** When the derived index opens. Defaults to `'startup'`. */
  openAt: InsightsOpenAt
  /** Journal mode of the derived index. Defaults to `'wal'`. */
  journalMode: InsightsJournalMode
  /** Age in days after which a `verifiedAt` catalog date counts as stale. Defaults to 30. */
  staleAfterDays: Volatile<number>
  /** User price overrides, applied before every catalog tier. Defaults to none. */
  pricingOverrides: Volatile<readonly UserPricingOverride[]>
}

const Config = z.object({
  path: z.string().required(),
  openAt: z.union(['first-query', 'startup', 'never'] as const).default('startup'),
  journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
  staleAfterDays: z.number().step(1).min(0).default(DEFAULT_STALE_AFTER_DAYS).volatile(),
  pricingOverrides: z.array(pricingOverride).default([]).volatile(),
})

/** The `ctx.sessionInsights` service. */
export default class SessionInsightsService extends Service {
  static inject = ['sessions', 'sessionProjections', 'sessionQuery']
  static Config = Config

  private readonly _own = this.ctx
  private _ledger!: SessionFactsSources['ledger']
  private _opening: Promise<InsightsSqliteStore> | undefined
  private readonly _contributors = new Map<string, InsightsContributor>()

  constructor(ctx: Context, public readonly config: InsightsServiceConfig) {
    super(ctx, 'sessionInsights')
  }

  /** Register the ledger unit, own the index handle's lifetime, and open at startup when configured. */
  protected async [Service.init](): Promise<void> {
    this._ledger = await this._own.sessionProjections.register(sessionUsageLedgerProjectionDefinition)
    this._own.effect(() => () => {
      const opening = this._opening
      if (opening === undefined) return
      // A rejected opening holds no handle to close; wait for queued reads to drain before closing.
      return opening.then(store => store.close(), () => undefined)
    }, 'sessionInsights.storeClose')
    if (this.config.openAt === 'startup') await this._store()
  }

  private _sources(): InsightsSources {
    return {
      query: this._own.sessionQuery,
      projections: this._own.sessionProjections,
      ledger: this._ledger,
      persistence: this._own.get('sessionPersistence'),
      cache: this._own.get('sessionProjectionCache'),
      sessions: this._own.sessions,
    }
  }

  private _pricing(nowMs: number | undefined): PricingContext {
    return {
      nowMs: nowMs ?? Date.now(),
      staleAfterDays: this.config.staleAfterDays.get(),
      overrides: this.config.pricingOverrides.get(),
    }
  }

  /**
   * The derived index, opened on first use under `first-query`.
   * @returns the open store.
   * @throws {InsightsError} `INSIGHTS_SQLITE_DISABLED` under `never`; `INSIGHTS_DATABASE_FAILED` when the index cannot open.
   */
  private _store(): Promise<InsightsSqliteStore> {
    if (this.config.openAt === 'never') {
      throw new InsightsError(
        'session-insights: the derived index is disabled (openAt: never); overview and day queries are unavailable',
        'INSIGHTS_SQLITE_DISABLED',
      )
    }
    if (this._opening === undefined) {
      const opening = openInsightsDatabase(this.config.path, this.config.journalMode)
        .then(db => new InsightsSqliteStore(db, this._sources()))
      this._opening = opening
      opening.catch(() => {
        /* v8 ignore next -- guard against concurrent opening replacement */
        if (this._opening === opening) this._opening = undefined
      })
    }
    return this._opening
  }

  private async _overviewExtensions(input: InsightsOverviewContribution): Promise<InsightsExtensionSection[]> {
    const sections: InsightsExtensionSection[] = []
    for (const contributor of this._contributors.values()) {
      if (contributor.overview === undefined) continue
      try {
        sections.push(...await contributor.overview(input))
      } catch (error) {
        this._own.logger.warn(`session-insights: overview contributor "${contributor.id}" failed (section skipped): ${String(error)}`)
      }
    }
    return sections
  }

  private async _contextExtensions(input: InsightsContextContribution): Promise<InsightsExtensionSection[]> {
    const sections: InsightsExtensionSection[] = []
    for (const contributor of this._contributors.values()) {
      if (contributor.context === undefined) continue
      try {
        sections.push(...await contributor.context(input))
      } catch (error) {
        this._own.logger.warn(`session-insights: context contributor "${contributor.id}" failed (section skipped): ${String(error)}`)
      }
    }
    return sections
  }

  /**
   * The overview of one reporting window over the reconciled derived index.
   * @param request - the range, the session and route filters, and the clock; defaults to the trailing 30 days.
   * @returns the overview with every contributor's sections appended.
   * @throws {InsightsError} `INSIGHTS_SQLITE_DISABLED` under `openAt: 'never'`; `INSIGHTS_INVALID_REQUEST` for a
   *   malformed range; `INSIGHTS_DATABASE_FAILED` when SQLite fails.
   */
  async getOverview(request: InsightsOverviewRequest = {}): Promise<InsightsOverviewResult> {
    const { nowMs, ...rows } = request
    const pricing = this._pricing(nowMs)
    const overview = await (await this._store()).overview(rows, pricing)
    return { ...overview, extensions: await this._overviewExtensions({ request, kpis: overview.kpis }) }
  }

  /**
   * The sessions with a request on one UTC day.
   * @param request - the day, the session and route filters, and the clock.
   * @returns the day listing.
   * @throws {InsightsError} `INSIGHTS_SQLITE_DISABLED` under `openAt: 'never'`; `INSIGHTS_INVALID_REQUEST` for a
   *   malformed day; `INSIGHTS_DATABASE_FAILED` when SQLite fails.
   */
  async getDaySessions(request: InsightsDaySessionsRequest): Promise<InsightsDaySessionsResult> {
    const { nowMs, ...rows } = request
    return (await this._store()).daySessions(rows, this._pricing(nowMs))
  }

  /**
   * Inspect the context of one session.
   * @param sessionId - the live or persisted session to inspect.
   * @param options - the largest-items limit.
   * @returns the inspection with every contributor's sections appended.
   * @throws {InsightsError} `INSIGHTS_SESSION_NOT_FOUND` when the session is not in the logical corpus.
   */
  async inspectContext(sessionId: SessionId, options?: InspectContextOptions): Promise<ContextInspectionResult> {
    const result = await inspectContext({
      query: this._own.sessionQuery,
      projections: this._own.sessionProjections,
      tokenMeter: this._own.get('tokenMeter'),
      sessions: this._own.sessions,
    }, sessionId, options)
    return { ...result, extensions: await this._contextExtensions({ sessionId, breakdown: result.breakdown }) }
  }

  /**
   * The fleet lineage of one session.
   * @param sessionId - the session the tree is rooted around.
   * @returns the tree from the outermost known ancestor and its rollup.
   * @throws {InsightsError} `INSIGHTS_SESSION_NOT_FOUND` when the session is not in the logical corpus.
   */
  async getFleet(sessionId: SessionId): Promise<FleetLineageResult> {
    return getFleet({ query: this._own.sessionQuery, sources: this._sources(), pricing: this._pricing(undefined) }, sessionId)
  }

  /**
   * The effective pricing catalog: the configured overrides first, then the
   * verified rows, then optionally the pi-ai rows.
   * @param options - extra overrides listed before the configured ones, and whether to append the catalog fallback.
   * @returns the merged rows in precedence order.
   */
  listPricingCatalog(options: PricingCatalogListingOptions = {}): readonly ModelPricingEntry[] {
    const merged = new Map<string, UserPricingOverride>()
    for (const override of options.overrides ?? []) {
      if (!merged.has(override.key)) merged.set(override.key, override)
    }
    for (const override of this.config.pricingOverrides.get()) {
      if (!merged.has(override.key)) merged.set(override.key, override)
    }
    return listEffectivePricingCatalog({
      overrides: [...merged.values()],
      ...(options.includeCatalogFallback === undefined ? {} : { includeCatalogFallback: options.includeCatalogFallback }),
    })
  }

  /**
   * Register a contributor whose sections every overview and inspection appends.
   * The registration is an effect on the calling fiber, so disposing that
   * fiber removes the contributor; the returned disposer removes it earlier.
   * @param contributor - the contributor to register.
   * @returns an idempotent disposer.
   * @throws {InsightsError} `INSIGHTS_DUPLICATE_CONTRIBUTOR` when the id is already registered.
   */
  registerContributor(contributor: InsightsContributor): () => void {
    if (this._contributors.has(contributor.id)) {
      throw new InsightsError(`session-insights: contributor "${contributor.id}" is already registered`, 'INSIGHTS_DUPLICATE_CONTRIBUTOR')
    }
    this._contributors.set(contributor.id, contributor)
    // Cordis effect disposers settle once, so a stale call after a re-registration under the same id cannot remove it.
    const dispose = this.ctx.effect(() => () => {
      this._contributors.delete(contributor.id)
    }, 'sessionInsights.contributor')
    return () => {
      void dispose()
    }
  }
}

export { SessionInsightsService }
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
