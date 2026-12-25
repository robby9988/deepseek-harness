/**
 * Live volatile pricing overrides end to end: a Settings write through the
 * settings controller persists into the profile patch, reaches the active
 * `ctx.sessionInsights` Config references without a reload, and recalculates
 * every historical cost through the insights namespace on the next read.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, onTestFinished } from 'vitest'
import { type Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import SettingsController from '@deepseek-ai/dsh-api-settings-controller'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Hmr from '@deepseek-ai/dsh-hmr'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as SessionStats from '@deepseek-ai/dsh-session-stats'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import SessionInsightsService, { type UserPricingOverride } from '@deepseek-ai/dsh-session-insights'
import Settings from '@deepseek-ai/dsh-settings'
import {
  LogBuilder,
  MemoryPersistence,
  MONDAY,
  NOW,
  TestSessionQueryEngine,
  UNPRICED,
  usage,
} from '../../../session-query/session-insights/tests/harness.ts'
import InsightsController from '../src/index.ts'

const titleUnit = {
  name: 'test-title-unit',
  inject: ['sessionProjections'],
  async apply(ctx: Context): Promise<void> {
    await ctx.sessionProjections.register(titleProjectionDefinition)
  },
}

/** The price of one `uncached=1000, output=200` request under the test override. */
const OVERRIDDEN_COST = (1000 * 1 + 200 * 2) / 1_000_000

const override: UserPricingOverride = {
  key: `${UNPRICED.provider}:${UNPRICED.model}`,
  rates: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  note: 'negotiated',
  updatedAt: '2026-01-07',
}

/**
 * Boot the real Loader tree: settings over the config editor, the session stack, the insights service as a Loader
 * entry, and both controllers.
 */
async function bootComposition(): Promise<{ readonly ctx: Context; readonly patchPath: string }> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'insights-override-')))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({
    name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'settings', name: 'cordis:settings' },
    { id: 'session', name: 'cordis:session' },
    { id: 'projections', name: 'cordis:projections' },
    { id: 'persistence', name: 'cordis:persistence' },
    { id: 'query', name: 'cordis:query' },
    { id: 'stats', name: 'cordis:stats' },
    { id: 'titles', name: 'cordis:titles' },
    { id: 'session-insights', name: 'cordis:session-insights', config: { path: ':memory:', openAt: 'first-query' } },
    { id: 'insights-controller', name: 'cordis:insights-controller' },
    { id: 'settings-controller', name: 'cordis:settings-controller' },
  ] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const patchPath = join(dir, 'cordis.patch.yml')
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath,
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [],
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (ctx) => {
    ctx.provide('profileContext', profile)
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    Object.assign(ctx.loader.builtins, {
      editor: ConfigEditor,
      settings: Settings,
      session: SessionStore,
      projections: SessionProjectionRegistry,
      persistence: MemoryPersistence,
      query: TestSessionQueryEngine,
      stats: SessionStats,
      titles: titleUnit,
      'session-insights': SessionInsightsService,
      'insights-controller': InsightsController,
      'settings-controller': SettingsController,
    })
  })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(Timer)
  const hmr = ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await hmr.await()
  await ctx.hmr.runExclusive(async () => {})
  return { ctx, patchPath }
}

describe('live volatile pricing overrides through Settings', () => {
  it('persists an override into the profile patch and recalculates every historical cost on the next read', async () => {
    const { ctx, patchPath } = await bootComposition()
    const persistence = ctx.get('sessionPersistence') as MemoryPersistence
    persistence.store('late', new LogBuilder().header(MONDAY, UNPRICED).turn(MONDAY, 1, usage(1000, 200)))

    const before = await ctx.insightsController.getOverview({ nowMs: NOW })
    expect(before.kpis).toMatchObject({ estimatedCostUsd: null, pricedRequests: 0, unpricedRequests: 1, unpricedModels: [override.key] })
    expect(before.byModel[0]).toMatchObject({ ...UNPRICED, sourceKind: 'unpriced', costUsd: null })
    expect(ctx.sessionInsights.config.pricingOverrides.get()).toEqual([])
    expect(readFileSync(patchPath, 'utf8')).not.toContain('pricingOverrides')

    const overrideJson = {
      key: override.key,
      rates: { ...override.rates },
      note: 'negotiated',
      updatedAt: '2026-01-07',
    }
    const view = await ctx.settingsController.update('session-insights', { pricingOverrides: [overrideJson] }, undefined)
    expect(view).toMatchObject({ ns: 'session-insights', value: { pricingOverrides: [override] } })
    expect(ctx.sessionInsights.config.pricingOverrides.get()).toEqual([override])
    const stored = readFileSync(patchPath, 'utf8')
    expect(stored).toContain('session-insights')
    expect(stored).toContain('pricingOverrides')

    const after = await ctx.insightsController.getOverview({ nowMs: NOW })
    expect(after.kpis).toMatchObject({ estimatedCostUsd: OVERRIDDEN_COST, pricedRequests: 1, unpricedRequests: 0, unpricedModels: [] })
    expect(after.byModel[0]).toMatchObject({ ...UNPRICED, sourceKind: 'user-override', freshness: 'user-override', costUsd: OVERRIDDEN_COST })
    expect(after.topSessions[0]).toMatchObject({ sessionId: 'late', costUsd: OVERRIDDEN_COST })
    const catalog = ctx.insightsController.listPricingCatalog()
    expect(catalog[0]).toMatchObject({ key: override.key, sourceKind: 'user-override', rates: override.rates, notes: 'negotiated' })
    expect(catalog.filter(row => row.sourceKind === 'user-override')).toHaveLength(1)

    const removed = await ctx.settingsController.replace('session-insights', { pricingOverrides: [] }, undefined)
    expect(removed.value).toMatchObject({ pricingOverrides: [] })
    const cleared = await ctx.insightsController.getOverview({ nowMs: NOW })
    expect(cleared.kpis).toMatchObject({ estimatedCostUsd: null, unpricedRequests: 1 })
  })

  it('applies a staleAfterDays write to the price freshness on the next read', async () => {
    const { ctx } = await bootComposition()
    const persistence = ctx.get('sessionPersistence') as MemoryPersistence
    const day = Date.UTC(2026, 11, 30)
    const nowMs = Date.UTC(2026, 11, 31)
    persistence.store('verified', new LogBuilder().header(day).turn(day, 1, usage(1000, 200)))
    const fresh = await ctx.insightsController.getOverview({ nowMs })
    expect(fresh.byModel[0]).toMatchObject({ sourceKind: 'official-verified', freshness: 'fresh' })

    const view = await ctx.settingsController.update('session-insights', { staleAfterDays: 0 }, undefined)
    expect(view.value).toMatchObject({ staleAfterDays: 0 })
    expect(ctx.sessionInsights.config.staleAfterDays.get()).toBe(0)
    const stale = await ctx.insightsController.getOverview({ nowMs })
    expect(stale.byModel[0]).toMatchObject({ sourceKind: 'official-verified', freshness: 'stale' })
  })
})
