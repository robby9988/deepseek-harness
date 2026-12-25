/**
 * The disposable derived SQLite aggregator: the ownership guard, the three
 * `openAt` modes, serialized reconciliation against persistence, the live
 * session store, and the projection cache, and the overview and day listing
 * math under live pricing.
 */

import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { updateVolatile } from '@deepseek-ai/cosmokit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import SessionInsightsService, {
  InsightsError,
  SESSION_INSIGHTS_SQLITE_APPLICATION_ID,
  SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION,
  openInsightsDatabase,
} from '@deepseek-ai/dsh-session-insights'
import type {
  InsightsErrorCode,
  InsightsOverviewKpis,
  InsightsTokenTotals,
  UserPricingOverride,
} from '@deepseek-ai/dsh-session-insights'
import {
  EMPTY_TOKEN_TOTALS,
  buildDaySessions,
  buildOverview,
  resolveRange,
} from '@deepseek-ai/dsh-session-insights/src/aggregate.ts'
import type {
  IndexedBucket,
  IndexedSession,
  PricingContext,
} from '@deepseek-ai/dsh-session-insights/src/aggregate.ts'
import type { LedgerState } from '@deepseek-ai/dsh-session-insights/src/session-facts.ts'
import { InsightsSqliteStore } from '@deepseek-ai/dsh-session-insights/src/sqlite-store.ts'
import {
  ALPHA_CWD,
  BETA_CWD,
  DEEPSEEK,
  LogBuilder,
  MONDAY,
  NOW,
  TUESDAY,
  UNPRICED,
  WEDNESDAY,
  liveSession,
  mount,
  usage,
} from './harness.ts'

const roots: string[] = []

async function directory(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-insights-')))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A matcher for an `InsightsError` whose message contains `messagePart`. */
function failure(code: InsightsErrorCode, messagePart?: string): Error {
  return expect.objectContaining({
    code,
    ...(messagePart === undefined ? {} : { message: expect.stringContaining(messagePart) as string }),
  }) as Error
}

function override(key: string, rates: UserPricingOverride['rates']): UserPricingOverride {
  return { key, rates }
}

/** The peak DeepSeek Flash price of one `uncached=1000, output=200, read=3000, write=500` request. */
const FLASH_COST = 0.000558
/** The peak DeepSeek V4 Pro price of one `uncached=2000, output=100, read=1000` request. */
const PRO_COST = (2000 * 1.32 + 100 * 3.96 + 1000 * 0.044) / 1_000_000

describe('derived index ownership guard', () => {
  it('refuses a database with another application id, an unowned non-empty file, and unrecognized user tables', async () => {
    const dir = await directory()
    const foreign = join(dir, 'foreign.sqlite')
    const other = new DatabaseSync(foreign)
    other.exec('CREATE TABLE canonical (id TEXT) STRICT')
    other.exec('PRAGMA application_id = 12345')
    other.close()
    await expect(openInsightsDatabase(foreign, 'wal')).rejects.toMatchObject(
      failure('INSIGHTS_DATABASE_FAILED', 'another application'),
    )

    const unowned = join(dir, 'unowned.sqlite')
    const plain = new DatabaseSync(unowned)
    plain.exec('CREATE TABLE notes (id TEXT) STRICT')
    plain.close()
    await expect(openInsightsDatabase(unowned, 'wal')).rejects.toMatchObject(
      failure('INSIGHTS_DATABASE_FAILED', 'not an empty or recognized derived index'),
    )

    const stray = join(dir, 'stray.sqlite')
    const owned = new DatabaseSync(stray)
    owned.exec(`PRAGMA application_id = ${SESSION_INSIGHTS_SQLITE_APPLICATION_ID}`)
    owned.exec('CREATE TABLE stranger (id TEXT) STRICT')
    owned.close()
    await expect(openInsightsDatabase(stray, 'wal')).rejects.toMatchObject(
      failure('INSIGHTS_DATABASE_FAILED', 'unrecognized user tables: stranger'),
    )
    expect(existsSync(join(dir, 'missing', 'nested.sqlite'))).toBe(false)
  })

  it('creates a missing file owner-only and resets an owned file at another schema version', async () => {
    const dir = await directory()
    const fresh = join(dir, 'nested', 'fresh.sqlite')
    const db = await openInsightsDatabase(fresh, 'wal')
    const pragma = db.prepare('PRAGMA application_id').get() as { application_id: number }
    expect(pragma.application_id).toBe(SESSION_INSIGHTS_SQLITE_APPLICATION_ID)
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(version.user_version).toBe(SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION)
    db.close()
    expect((await stat(fresh)).size).toBeGreaterThan(0)

    const stale = join(dir, 'stale.sqlite')
    const legacy = new DatabaseSync(stale)
    legacy.exec(`PRAGMA application_id = ${SESSION_INSIGHTS_SQLITE_APPLICATION_ID}`)
    legacy.exec('PRAGMA user_version = 99')
    legacy.exec('CREATE TABLE persisted_sessions (id TEXT PRIMARY KEY, legacy TEXT NOT NULL) STRICT')
    legacy.exec("INSERT INTO persisted_sessions VALUES ('old', 'x')")
    legacy.close()
    const reset = await openInsightsDatabase(stale, 'delete')
    expect(reset.prepare('SELECT COUNT(*) AS n FROM persisted_sessions').get()).toEqual({ n: 0 })
    expect(reset.prepare('SELECT revision FROM persisted_sessions LIMIT 1').all()).toEqual([])
    reset.close()
  })

  it('recovers a corrupted derived index file and removes its sidecars instead of failing', async () => {
    const dir = await directory()
    const garbage = join(dir, 'garbage.sqlite')
    await writeFile(garbage, 'this is not a database file at all, just text that sqlite cannot read')
    await writeFile(`${garbage}-wal`, 'stale wal bytes')
    await writeFile(`${garbage}-shm`, 'stale shm bytes')
    const rebuilt = await openInsightsDatabase(garbage, 'wal')
    expect(rebuilt.prepare('PRAGMA application_id').get()).toEqual({ application_id: SESSION_INSIGHTS_SQLITE_APPLICATION_ID })
    expect(rebuilt.prepare('PRAGMA user_version').get()).toEqual({ user_version: SESSION_INSIGHTS_SQLITE_SCHEMA_VERSION })
    rebuilt.close()
  })

  it('reports a non-corruption open error as a database failure', async () => {
    const dir = await directory()
    await expect(openInsightsDatabase(dir, 'wal')).rejects.toBeInstanceOf(InsightsError)
  })
})

describe('openAt', () => {
  it('opens at startup by default', async () => {
    const { ctx } = await mount()
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(overview.kpis.requestCount).toBe(0)
    expect(overview.extensions).toEqual([])
    await ctx.fiber.dispose()
  })

  it('opens on the first query under first-query, creating the file only then', async () => {
    const dir = await directory()
    const path = join(dir, 'lazy.sqlite')
    const { ctx } = await mount({ config: { path, openAt: 'first-query' } })
    expect(existsSync(path)).toBe(false)
    await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(existsSync(path)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('rejects aggregate queries under never while inspectors and the catalog keep working', async () => {
    const dir = await directory()
    const path = join(dir, 'never.sqlite')
    const { ctx, persistence } = await mount({ config: { path, openAt: 'never' } })
    persistence.store('cold', new LogBuilder().header(MONDAY).turn(MONDAY, 1, usage(10, 2)))
    await expect(ctx.sessionInsights.getOverview({ nowMs: NOW })).rejects.toMatchObject(
      failure('INSIGHTS_SQLITE_DISABLED'),
    )
    await expect(ctx.sessionInsights.getDaySessions({ day: '2026-01-05', nowMs: NOW })).rejects.toMatchObject(
      failure('INSIGHTS_SQLITE_DISABLED'),
    )
    const inspected = await ctx.sessionInsights.inspectContext(brandString<SessionId>('cold'))
    expect(inspected.sessionId).toBe('cold')
    const fleet = await ctx.sessionInsights.getFleet(brandString<SessionId>('cold'))
    expect(fleet.rollup.agentCount).toBe(1)
    expect(ctx.sessionInsights.listPricingCatalog().length).toBeGreaterThan(0)
    expect(existsSync(path)).toBe(false)
    await ctx.fiber.dispose()
  })
})

describe('reconciliation', () => {
  it('cold-folds a persisted session once per revision and lists it with its header facts', async () => {
    const { ctx, persistence } = await mount()
    persistence.store(
      'cold-1',
      new LogBuilder().title(MONDAY, 'Cold one').turn(MONDAY, 1, usage(10, 2)).turn(MONDAY + 1_000, 2, usage(20, 3)),
      { cwd: ALPHA_CWD },
    )
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    const first = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(readSession).toHaveBeenCalledTimes(1)
    expect(readSession).toHaveBeenCalledWith(brandString('cold-1'))
    expect(first.topSessions).toEqual([expect.objectContaining({
      sessionId: 'cold-1',
      title: 'Cold one',
      cwd: ALPHA_CWD,
      live: false,
      turns: 2,
      requests: 2,
      uncachedInputTokens: 30,
      outputTokens: 5,
      cacheHitRate: 0,
    })])
    await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(readSession).toHaveBeenCalledTimes(1)

    persistence.store('cold-1', new LogBuilder().turn(MONDAY, 1, usage(100, 0)), { cwd: ALPHA_CWD, revision: 'r2' })
    const updated = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(readSession).toHaveBeenCalledTimes(2)
    expect(updated.kpis.uncachedInputTokens).toBe(100)
    expect(updated.topSessions[0]?.title).toBeNull()

    persistence.entries.delete(brandString<SessionId>('cold-1'))
    const removed = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(removed.kpis.sessionCount).toBe(0)
    expect(removed.topSessions).toEqual([])
    await ctx.fiber.dispose()
  })

  it('serves a session whose cache snapshot is complete and fresh, and re-folds partial or stale snapshots', async () => {
    const stats = { turns: 4, steps: 5, llmMs: 60, toolMs: 70, ttftMs: 8, ttftSteps: 2, decodeMs: 90, decodeTokens: 12 }
    const ledger = {
      buckets: [{
        day: '2026-01-05', provider: DEEPSEEK.provider, model: DEEPSEEK.model, timeSlot: 'peak', promptBand: 'le100k',
        uncachedInputTokens: 7, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1,
      }],
      compactions: [{ day: '2026-01-05', compactionCount: 1, pruneCount: 0, shadowedTokens: 40 }],
    }
    const { ctx, persistence } = await mount({
      cache: (meta) => {
        if (meta.id === brandString('cached')) {
          return { asOfSeq: 9, values: { sessionUsageLedger: ledger, sessionStats: stats, title: 'From cache' } }
        }
        if (meta.id === brandString('ledger-only')) return { asOfSeq: 9, values: { sessionUsageLedger: ledger } }
        if (meta.id === brandString('stale')) {
          return { asOfSeq: 1, values: { sessionUsageLedger: ledger, sessionStats: stats, title: 'Stale cache' } }
        }
        return undefined
      },
    })
    persistence.store('cached', new LogBuilder().turn(MONDAY, 1, usage(999, 999)))
    persistence.store('ledger-only', new LogBuilder().turn(MONDAY, 1, usage(11, 2)))
    persistence.store('stale', new LogBuilder().turn(MONDAY, 1, usage(22, 3)), { reportEventCount: true })
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(readSession).toHaveBeenCalledTimes(2)
    expect(readSession).not.toHaveBeenCalledWith(brandString('cached'))
    expect(readSession).toHaveBeenCalledWith(brandString('ledger-only'))
    expect(readSession).toHaveBeenCalledWith(brandString('stale'))
    expect(overview.topSessions).toEqual([
      expect.objectContaining({ sessionId: 'stale', title: null, turns: 1, steps: 1, uncachedInputTokens: 22 }),
      expect.objectContaining({ sessionId: 'ledger-only', title: null, turns: 1, steps: 1, uncachedInputTokens: 11 }),
      expect.objectContaining({ sessionId: 'cached', title: 'From cache', turns: 4, steps: 5, uncachedInputTokens: 7 }),
    ])
    expect(overview.kpis.compactionCount).toBe(1)
    expect(overview.kpis.shadowedTokens).toBe(40)
    await ctx.fiber.dispose()
  })

  it('does not double-count inherited events from forked sessions in overview totals', async () => {
    const { ctx, persistence } = await mount()
    const parentLog = new LogBuilder().header(MONDAY).turn(MONDAY, 1, usage(1000, 100))
    const inheritedCount = parentLog.events.length
    const childLog = new LogBuilder()
    for (const ev of parentLog.events) childLog.events.push(ev)
    childLog.events.push({ seq: inheritedCount, time: TUESDAY, type: 'session/end-seed', data: { inherited: true } } as never)
    const childOwn = new LogBuilder().turn(TUESDAY, 2, usage(250, 25))
    let seq = inheritedCount + 1
    for (const ev of childOwn.events) childLog.events.push({ ...ev, seq: seq++ } as never)
    persistence.store('parent', parentLog, { cwd: ALPHA_CWD })
    persistence.store('child', childLog, {
      cwd: ALPHA_CWD,
      parentSession: 'parent',
      inheritedEventCount: inheritedCount,
    })
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(overview.kpis.uncachedInputTokens).toBe(1250)
    expect(overview.kpis.outputTokens).toBe(125)
    expect(overview.kpis.requestCount).toBe(2)
    await ctx.fiber.dispose()
  })

  it('shadows a persisted session with its live rows and indexes live-only sessions', async () => {
    const { ctx, persistence } = await mount()
    persistence.store('both', new LogBuilder().turn(MONDAY, 1, usage(1000, 1000)), { cwd: ALPHA_CWD })
    liveSession(ctx, 'both', new LogBuilder().title(MONDAY, 'Live now').turn(TUESDAY, 1, usage(5, 1)), { cwd: ALPHA_CWD })
    liveSession(ctx, 'live-only', new LogBuilder().turn(TUESDAY, 1, usage(50, 5)), { cwd: BETA_CWD })
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(readSession).not.toHaveBeenCalled()
    expect(overview.topSessions.map(row => [row.sessionId, row.live, row.uncachedInputTokens, row.title])).toEqual([
      ['live-only', true, 50, null],
      ['both', true, 5, 'Live now'],
    ])
    expect(overview.kpis.uncachedInputTokens).toBe(55)
    const day = await ctx.sessionInsights.getDaySessions({ day: '2026-01-05', nowMs: NOW })
    expect(day.sessions).toEqual([])
    await ctx.fiber.dispose()
  })

  it('folds a live session from its log when an optional fact unit is not mounted', async () => {
    const { ctx } = await mount({ stats: false })
    liveSession(ctx, 'live', new LogBuilder().turn(MONDAY, 1, usage(8, 2)), { cwd: ALPHA_CWD })
    const readSession = vi.spyOn(ctx.sessionQuery, 'readSession')
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(readSession).toHaveBeenCalledTimes(1)
    expect(overview.topSessions[0]).toMatchObject({
      sessionId: 'live', live: true, turns: 1, steps: 1, uncachedInputTokens: 8,
    })
    await ctx.fiber.dispose()
  })
})

const TOKENS: InsightsTokenTotals = {
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWriteLongTokens: 0,
  totalPromptTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
}

function kpis(partial: Partial<InsightsOverviewKpis>): InsightsOverviewKpis {
  return {
    ...TOKENS,
    pricedRequests: 0,
    unpricedRequests: 0,
    unpricedModels: [],
    estimatedCostUsd: null,
    activeDays: 0,
    currentStreak: 0,
    longestStreak: 0,
    sessionCount: 0,
    requestCount: 0,
    turns: 0,
    steps: 0,
    avgTtftMs: null,
    avgTps: null,
    compactionCount: 0,
    pruneCount: 0,
    shadowedTokens: 0,
    ...partial,
  }
}

describe('overview', () => {
  async function corpus() {
    const { ctx, persistence } = await mount()
    persistence.store(
      'alpha-mon',
      new LogBuilder().header(MONDAY).turn(MONDAY, 1, usage(1000, 200, 3000, 500)),
      { cwd: ALPHA_CWD },
    )
    persistence.store(
      'beta-tue',
      new LogBuilder().header(TUESDAY, { provider: DEEPSEEK.provider, model: 'deepseek-v4-pro' })
        .turn(TUESDAY, 1, usage(2000, 100, 1000, 0)),
      { cwd: BETA_CWD, createdAt: TUESDAY },
    )
    persistence.store(
      'mystery-tue',
      new LogBuilder().header(TUESDAY, UNPRICED).turn(TUESDAY, 1, usage(400, 40)).prune(TUESDAY + 5_000, 64),
      { cwd: ALPHA_CWD, createdAt: TUESDAY },
    )
    return { ctx, persistence }
  }

  it('reports every session of the window with token-weighted cache hit rates and per-route pricing source', async () => {
    const { ctx } = await corpus()
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(overview.fromDay).toBe('2025-12-09')
    expect(overview.toDay).toBe('2026-01-07')
    expect(overview.kpis).toEqual(kpis({
      uncachedInputTokens: 3400,
      outputTokens: 340,
      cacheReadTokens: 4000,
      cacheWriteTokens: 500,
      totalPromptTokens: 7900,
      totalTokens: 8240,
      cacheHitRate: 4000 / 7900,
      estimatedCostUsd: FLASH_COST + PRO_COST,
      pricedRequests: 2,
      unpricedRequests: 1,
      unpricedModels: ['mystery:unknown-model'],
      activeDays: 2,
      currentStreak: 2,
      longestStreak: 2,
      sessionCount: 3,
      requestCount: 3,
      turns: 3,
      steps: 3,
      avgTtftMs: null,
      avgTps: null,
      compactionCount: 0,
      pruneCount: 1,
      shadowedTokens: 64,
    }))
    expect(overview.byModel).toEqual([
      expect.objectContaining({
        provider: DEEPSEEK.provider, model: DEEPSEEK.model, requests: 1, costUsd: FLASH_COST,
        sourceKind: 'official-verified', freshness: 'fresh', cacheHitRate: 3000 / 4500,
      }),
      expect.objectContaining({
        provider: DEEPSEEK.provider, model: 'deepseek-v4-pro', requests: 1,
        sourceKind: 'official-verified', freshness: 'fresh', cacheHitRate: 1000 / 3000,
      }),
      expect.objectContaining({
        provider: UNPRICED.provider, model: UNPRICED.model, requests: 1, costUsd: null,
        sourceKind: 'unpriced', freshness: 'unpriced',
      }),
    ])
    expect(overview.byWorkspace).toEqual([
      expect.objectContaining({ cwd: ALPHA_CWD, sessionCount: 2, requests: 2 }),
      expect.objectContaining({ cwd: BETA_CWD, sessionCount: 1, requests: 1 }),
    ])
    expect(overview.topSessions.map(row => row.sessionId)).toEqual(['alpha-mon', 'beta-tue', 'mystery-tue'])
    await ctx.fiber.dispose()
  })

  it('filters by cwd, provider, model, and custom day ranges', async () => {
    const { ctx } = await corpus()
    const alpha = await ctx.sessionInsights.getOverview({ nowMs: NOW, cwd: ALPHA_CWD })
    expect(alpha.kpis.sessionCount).toBe(2)
    expect(alpha.byWorkspace.map(row => row.cwd)).toEqual([ALPHA_CWD])
    const unpriced = await ctx.sessionInsights.getOverview({ nowMs: NOW, provider: UNPRICED.provider })
    expect(unpriced.kpis).toMatchObject({
      sessionCount: 1, requestCount: 1, estimatedCostUsd: null, pricedRequests: 0, unpricedRequests: 1, pruneCount: 1,
    })
    const pro = await ctx.sessionInsights.getOverview({ nowMs: NOW, model: 'deepseek-v4-pro' })
    expect(pro.kpis).toMatchObject({ sessionCount: 1, requestCount: 1, unpricedRequests: 0 })
    expect(pro.byModel.map(row => row.model)).toEqual(['deepseek-v4-pro'])
    const tuesday = await ctx.sessionInsights.getOverview({
      nowMs: NOW, range: { fromDay: '2026-01-06', toDay: '2026-01-06' },
    })
    expect(tuesday).toMatchObject({ fromDay: '2026-01-06', toDay: '2026-01-06' })
    expect(tuesday.kpis).toMatchObject({ sessionCount: 2, requestCount: 2, activeDays: 1, currentStreak: 1, longestStreak: 1 })
    expect(tuesday.heatmap.map(point => point.day)).toEqual(['2026-01-06'])
    const none = await ctx.sessionInsights.getOverview({ nowMs: NOW, cwd: null })
    expect(none.kpis.sessionCount).toBe(0)
    const all = await ctx.sessionInsights.getOverview({ nowMs: NOW, range: 'all' })
    expect(all).toMatchObject({ fromDay: null, toDay: null })
    expect(all.heatmap.at(-1)?.day).toBe('2026-01-07')
    await expect(ctx.sessionInsights.getOverview({ nowMs: NOW, range: { fromDay: '2026-01-07', toDay: '2026-01-06' } }))
      .rejects.toMatchObject(failure('INSIGHTS_INVALID_REQUEST'))
    await expect(ctx.sessionInsights.getOverview({ nowMs: NOW, range: { fromDay: '2026-1-6', toDay: '2026-01-06' } }))
      .rejects.toMatchObject(failure('INSIGHTS_INVALID_REQUEST'))
    await expect(ctx.sessionInsights.getDaySessions({ day: 'yesterday', nowMs: NOW }))
      .rejects.toMatchObject(failure('INSIGHTS_INVALID_REQUEST'))
    await ctx.fiber.dispose()
  })

  it('emits a dense 364-day heatmap ending today and a dense series over the preset', async () => {
    const { ctx } = await corpus()
    const overview = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(overview.heatmap).toHaveLength(364)
    expect(overview.heatmap[0]).toEqual({ day: '2025-01-09', totalTokens: 0, costUsd: null, sessionCount: 0, requestCount: 0 })
    expect(overview.heatmap.at(-1)).toEqual({ day: '2026-01-07', totalTokens: 0, costUsd: null, sessionCount: 0, requestCount: 0 })
    expect(overview.heatmap.filter(point => point.requestCount > 0)).toEqual([
      { day: '2026-01-05', totalTokens: 4700, costUsd: FLASH_COST, sessionCount: 1, requestCount: 1 },
      { day: '2026-01-06', totalTokens: 3540, costUsd: PRO_COST, sessionCount: 2, requestCount: 2 },
    ])
    expect(overview.dailySeries).toHaveLength(30)
    expect(overview.dailySeries[0]).toEqual({
      ...TOKENS, day: '2025-12-09', costUsd: null, requests: 0, compactionCount: 0, shadowedTokens: 0,
    })
    expect(overview.dailySeries.find(point => point.day === '2026-01-06')).toMatchObject({ requests: 2, shadowedTokens: 64 })
    expect(resolveRange('7d', NOW)).toMatchObject({ fromDay: '2026-01-01', toDay: '2026-01-07', seriesFromDay: '2026-01-01' })
    expect(resolveRange('365d', NOW)).toMatchObject({ fromDay: '2025-01-08', toDay: '2026-01-07' })
    await ctx.fiber.dispose()
  })

  it('counts the current streak ending today, or yesterday before today has activity, and the longest run', async () => {
    const { ctx, persistence } = await mount()
    persistence.store('mon', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    const beforeToday = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(beforeToday.kpis).toMatchObject({ currentStreak: 0, longestStreak: 1 })
    persistence.store('tue', new LogBuilder().turn(TUESDAY, 1, usage(1, 1)))
    const yesterday = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(yesterday.kpis).toMatchObject({ currentStreak: 2, longestStreak: 2 })
    liveSession(ctx, 'wed', new LogBuilder().turn(WEDNESDAY, 1, usage(1, 1)))
    const today = await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(today.kpis).toMatchObject({ currentStreak: 3, longestStreak: 3 })
    await ctx.fiber.dispose()
  })

  it('recalculates every historical cost the moment a price override or the staleness age changes', async () => {
    const { ctx, persistence } = await mount()
    const late = Date.UTC(2027, 0, 14, 1, 0, 0)
    const range = { fromDay: '2027-01-14', toDay: '2027-01-20' }
    persistence.store(
      'late',
      new LogBuilder().header(late).turn(late, 1, usage(1000, 200, 3000, 500)),
      { cwd: ALPHA_CWD, createdAt: late },
    )
    const nowMs = Date.UTC(2027, 0, 20)
    const before = await ctx.sessionInsights.getOverview({ nowMs, range })
    expect(before.kpis.estimatedCostUsd).toBe(FLASH_COST)
    expect(before.byModel[0]).toMatchObject({ sourceKind: 'official-verified', freshness: 'fresh' })

    const config = ctx.sessionInsights.config
    const overrides = (pricingOverrides: readonly UserPricingOverride[]) =>
      SessionInsightsService.Config({ path: ':memory:', pricingOverrides: [...pricingOverrides] }).pricingOverrides
    updateVolatile(config.pricingOverrides, overrides([
      override(`${DEEPSEEK.provider}:${DEEPSEEK.model}`, { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 }),
    ]))
    const overridden = await ctx.sessionInsights.getOverview({ nowMs, range })
    expect(overridden.kpis.estimatedCostUsd).toBe(0.00195)
    expect(overridden.byModel[0]).toMatchObject({
      sourceKind: 'user-override', freshness: 'user-override', costUsd: 0.00195,
    })
    expect(overridden.heatmap[0]).toMatchObject({ day: '2027-01-14', costUsd: 0.00195 })

    updateVolatile(config.staleAfterDays, SessionInsightsService.Config({ path: ':memory:', staleAfterDays: 10 }).staleAfterDays)
    updateVolatile(config.pricingOverrides, overrides([]))
    const stale = await ctx.sessionInsights.getOverview({ nowMs, range })
    expect(stale.kpis.estimatedCostUsd).toBe(FLASH_COST)
    expect(stale.byModel[0]).toMatchObject({ sourceKind: 'official-verified', freshness: 'stale' })
    expect(ctx.sessionInsights.listPricingCatalog()[0]).toMatchObject({ sourceKind: 'official-verified' })
    updateVolatile(config.pricingOverrides, overrides([
      override(DEEPSEEK.model, { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 }),
    ]))
    expect(ctx.sessionInsights.listPricingCatalog()[0]).toMatchObject({
      key: DEEPSEEK.model, sourceKind: 'user-override', provider: '',
    })
    const deduped = ctx.sessionInsights.listPricingCatalog({
      overrides: [
        override(DEEPSEEK.model, { input: 3, output: 3, cacheRead: 3, cacheWrite: 3 }),
        override(DEEPSEEK.model, { input: 4, output: 4, cacheRead: 4, cacheWrite: 4 }),
      ],
    })
    expect(deduped.filter(row => row.key === DEEPSEEK.model)).toEqual([
      expect.objectContaining({ key: DEEPSEEK.model, rates: { input: 3, output: 3, cacheRead: 3, cacheWrite: 3 } }),
    ])
    const withFallback = ctx.sessionInsights.listPricingCatalog({ includeCatalogFallback: true }).length
    expect(withFallback).toBeGreaterThan(ctx.sessionInsights.listPricingCatalog().length)
    await ctx.fiber.dispose()
  })

  it('lists the sessions of one day with the day request and route filters', async () => {
    const { ctx } = await corpus()
    const day = await ctx.sessionInsights.getDaySessions({ day: '2026-01-06', nowMs: NOW })
    expect(day.sessions.map(row => [row.sessionId, row.totalTokens, row.costUsd])).toEqual([
      ['beta-tue', 3100, PRO_COST],
      ['mystery-tue', 440, null],
    ])
    const byModel = await ctx.sessionInsights.getDaySessions({ day: '2026-01-06', nowMs: NOW, model: 'deepseek-v4-pro' })
    expect(byModel).toMatchObject({ sessions: [expect.objectContaining({ sessionId: 'beta-tue' })] })
    const byCwd = await ctx.sessionInsights.getDaySessions({ day: '2026-01-06', nowMs: NOW, cwd: BETA_CWD })
    expect(byCwd).toMatchObject({ sessions: [expect.objectContaining({ sessionId: 'beta-tue' })] })
    const byProvider = await ctx.sessionInsights.getDaySessions({
      day: '2026-01-06', nowMs: NOW, provider: UNPRICED.provider,
    })
    expect(byProvider).toMatchObject({ sessions: [expect.objectContaining({ sessionId: 'mystery-tue' })] })
    await ctx.fiber.dispose()
  })
})

describe('cache key selection', () => {
  it('is passed to the cache exactly as the fact keys', async () => {
    const cache = vi.fn((_meta: SessionHeader, _keys: unknown) => undefined)
    const { ctx, persistence } = await mount({ cache })
    persistence.store('cold', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    await ctx.sessionInsights.getOverview({ nowMs: NOW })
    expect(cache).toHaveBeenCalledWith(
      expect.objectContaining({ id: brandString('cold') }),
      ['sessionUsageLedger', 'sessionStats', 'title'],
    )
    await ctx.fiber.dispose()
  })
})

describe('pure aggregation', () => {
  const stats = (over: Partial<IndexedSession['stats']> = {}): IndexedSession['stats'] => ({
    turns: 1, steps: 2, llmMs: 10, toolMs: 20, ttftMs: 200, ttftSteps: 2, decodeMs: 2_000, decodeTokens: 100, ...over,
  })
  const session = (id: string, cwd: string | null, over: Partial<IndexedSession['stats']> = {}): IndexedSession => ({
    id, createdAt: 0, cwd, title: null, live: false, stats: stats(over),
  })
  interface Tokens {
    uncached: number
    output: number
    read?: number
    write?: number
    long?: number
  }
  const bucket = (
    sessionId: string,
    provider: string,
    model: string,
    tokens: Tokens,
    day = '2026-01-05',
  ): IndexedBucket => ({
    sessionId,
    day,
    provider,
    model,
    timeSlot: 'peak',
    promptBand: 'le100k',
    uncachedInputTokens: tokens.uncached,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.read ?? 0,
    cacheWriteTokens: tokens.write ?? 0,
    cacheWriteLongTokens: tokens.long ?? 0,
    requests: 1,
  })
  const pricing: PricingContext = { nowMs: NOW, staleAfterDays: 30, overrides: [] }
  const window = resolveRange('7d', NOW)
  const noFilter = { cwd: undefined, provider: undefined, model: undefined }

  it('derives the KPI averages, long cache writes, null hit rates, and a compaction-only day and session', () => {
    const quiet = { turns: 0, steps: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 }
    const overview = buildOverview({
      window,
      filter: noFilter,
      pricing,
      sessions: [session('a', '/a'), session('quiet', '/a', quiet)],
      buckets: [bucket('a', DEEPSEEK.provider, DEEPSEEK.model, { uncached: 0, output: 10, write: 4, long: 1 }, '2026-01-05')],
      compactions: [{ sessionId: 'quiet', day: '2026-01-07', compactionCount: 1, pruneCount: 2, shadowedTokens: 9 }],
    })
    expect(overview.kpis).toMatchObject({
      avgTtftMs: 100, avgTps: 50, cacheHitRate: 0, cacheWriteTokens: 4, cacheWriteLongTokens: 1,
      totalPromptTokens: 5, totalTokens: 15,
      compactionCount: 1, pruneCount: 2, sessionCount: 2, requestCount: 1, turns: 1,
    })
    expect(overview.dailySeries.find(point => point.day === '2026-01-07'))
      .toMatchObject({ requests: 0, compactionCount: 1, shadowedTokens: 9, costUsd: null })
    expect(overview.byWorkspace).toEqual([expect.objectContaining({ cwd: '/a', sessionCount: 2, requests: 1 })])
    expect(overview.topSessions.map(row => row.sessionId)).toEqual(['a'])
    const outputOnly = buildOverview({
      window,
      filter: noFilter,
      pricing,
      sessions: [session('a', '/a')],
      buckets: [bucket('a', DEEPSEEK.provider, DEEPSEEK.model, { uncached: 0, output: 10 })],
      compactions: [],
    })
    expect(outputOnly.kpis.cacheHitRate).toBeNull()
  })

  it('ranks routes and workspaces by tokens with ties in index order, and reports an upcoming price change', () => {
    const overview = buildOverview({
      window,
      filter: noFilter,
      pricing,
      sessions: [session('g', null), session('h', '/b'), session('i', '/a'), session('gem', '/a')],
      buckets: [
        bucket('g', 'zeta', 'model', { uncached: 1, output: 0 }),
        bucket('h', 'alpha', 'model', { uncached: 1, output: 0 }),
        bucket('i', 'alpha', 'other', { uncached: 1, output: 0 }),
        bucket('gem', 'google', 'gemini-3.8-flash', { uncached: 1000, output: 10 }),
      ],
      compactions: [],
    })
    // Ties keep the bucket order: zeta is read before the two alpha routes, and the null workspace before /b.
    expect(overview.byModel.map(row => `${row.provider}:${row.model}`))
      .toEqual(['google:gemini-3.8-flash', 'zeta:model', 'alpha:model', 'alpha:other'])
    expect(overview.byWorkspace.map(row => row.cwd)).toEqual(['/a', null, '/b'])
    const gemini = overview.byModel[0]
    expect(gemini).toMatchObject({
      sourceKind: 'official-verified', freshness: 'upcoming-change', upcomingChange: { effectiveFrom: '2027-01-01' },
    })
    expect(gemini?.sourceUrl).toBeDefined()
    expect(gemini?.verifiedAt).toBeDefined()
    const nextYear = buildOverview({
      window: resolveRange({ fromDay: '2027-01-05', toDay: '2027-01-05' }, Date.UTC(2027, 0, 6)),
      filter: noFilter,
      pricing: { nowMs: Date.UTC(2027, 0, 6), staleAfterDays: 30, overrides: [] },
      sessions: [session('gem', '/a')],
      buckets: [bucket('gem', 'google', 'gemini-3.8-flash', { uncached: 1000, output: 10 }, '2027-01-05')],
      compactions: [],
    })
    expect(nextYear.byModel[0]).toMatchObject({ freshness: 'fresh', costUsd: (1000 * 1.5 + 10 * 7.5) / 1_000_000 })
    expect(nextYear.byModel[0]?.upcomingChange).toBeUndefined()
  })

  it('ranks day sessions most tokens first and applies the provider filter', () => {
    const rows = buildDaySessions({
      filter: { cwd: undefined, provider: DEEPSEEK.provider, model: undefined },
      pricing,
      sessions: [session('a', '/a'), session('b', '/b')],
      buckets: [
        bucket('a', DEEPSEEK.provider, DEEPSEEK.model, { uncached: 1, output: 1 }),
        bucket('b', UNPRICED.provider, UNPRICED.model, { uncached: 50, output: 50 }),
      ],
    })
    expect(rows.map(row => row.sessionId)).toEqual(['a'])
    expect(EMPTY_TOKEN_TOTALS.cacheHitRate).toBeNull()
  })
})

describe('SQLite failures', () => {
  it('reports a failed read with the database code', async () => {
    const { ctx } = await mount()
    const db = await openInsightsDatabase(':memory:', 'wal')
    const ledger: ProjectionHandle<LedgerState> = {
      stateOf: () => {
        throw new Error('unused')
      },
      readerFor: () => () => {
        throw new Error('unused')
      },
      dispose: () => Promise.resolve(),
    }
    const store = new InsightsSqliteStore(db, {
      sessions: ctx.sessions,
      query: ctx.sessionQuery,
      projections: ctx.sessionProjections,
      ledger,
      persistence: undefined,
      cache: undefined,
    })
    db.close()
    await expect(store.overview({}, { nowMs: NOW, staleAfterDays: 30, overrides: [] }))
      .rejects.toMatchObject(failure('INSIGHTS_DATABASE_FAILED'))
    await ctx.fiber.dispose()
  })

  it('waits for queued reconciliations before closing and rejects reconciliations queued after close', async () => {
    const { ctx } = await mount()
    const db = await openInsightsDatabase(':memory:', 'wal')
    const ledger: ProjectionHandle<LedgerState> = {
      stateOf: () => {
        throw new Error('unused')
      },
      readerFor: () => () => {
        throw new Error('unused')
      },
      dispose: () => Promise.resolve(),
    }
    const store = new InsightsSqliteStore(db, {
      sessions: ctx.sessions,
      query: ctx.sessionQuery,
      projections: ctx.sessionProjections,
      ledger,
      persistence: undefined,
      cache: undefined,
    })
    const pending = store.reconcile()
    const closing = store.close()
    await expect(store.reconcile()).rejects.toMatchObject(failure('INSIGHTS_DATABASE_FAILED'))
    await pending
    await closing
    await store.close()
    await ctx.fiber.dispose()
  })

  it('keeps the reconciliation queue alive after a failed listing and rolls back a row SQLite refuses', async () => {
    let poison = false
    const { ctx, persistence } = await mount({
      cache: (meta) => {
        if (meta.id !== brandString('poisoned') || !poison) return undefined
        // A fractional request count violates the STRICT integer column, so SQLite refuses the row.
        const cell = {
          day: '2026-01-05', provider: DEEPSEEK.provider, model: DEEPSEEK.model, timeSlot: 'peak', promptBand: 'le100k',
          uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 1.5,
        }
        return {
          asOfSeq: 1,
          values: {
            sessionUsageLedger: { buckets: [cell], compactions: [] },
            sessionStats: { turns: 1, steps: 1, llmMs: 1, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 },
            title: null,
          },
        }
      },
    })
    persistence.store('poisoned', new LogBuilder().turn(MONDAY, 1, usage(1, 1)))
    const list = vi.spyOn(persistence, 'list').mockRejectedValueOnce(new Error('listing failed'))
    await expect(ctx.sessionInsights.getOverview({ nowMs: NOW })).rejects.toThrow('listing failed')
    list.mockRestore()
    poison = true
    await expect(ctx.sessionInsights.getOverview({ nowMs: NOW }))
      .rejects.toMatchObject(failure('INSIGHTS_DATABASE_FAILED'))
    poison = false
    expect((await ctx.sessionInsights.getOverview({ nowMs: NOW })).kpis.requestCount).toBe(1)
    await ctx.fiber.dispose()
  })

  it('reopens an owned file at the current schema version without resetting it', async () => {
    const dir = await directory()
    const path = join(dir, 'current.sqlite')
    const first = await openInsightsDatabase(path, 'wal')
    const insert = 'INSERT INTO persisted_compactions (session_id, day, compaction_count, prune_count, shadowed_tokens) '
      + 'VALUES (?, ?, ?, ?, ?)'
    first.prepare(insert).run('s', '2026-01-05', 1, 0, 5)
    first.close()
    const second = await openInsightsDatabase(path, 'wal')
    expect(second.prepare('SELECT COUNT(*) AS n FROM persisted_compactions').get()).toEqual({ n: 1 })
    second.close()
  })
})
