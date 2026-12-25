/**
 * Session insights rows of the shipped Web patch over a real Loader tree: the derived-index path, first-query
 * opening, and the namespace the controller serves.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { brandString } from '@deepseek-ai/dsh-brand'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import InsightsController from '@deepseek-ai/dsh-api-insights-controller'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as SessionStats from '@deepseek-ai/dsh-session-stats'
import SessionInsightsService from '@deepseek-ai/dsh-session-insights'
import { MemoryPersistence, NOW, TestSessionQueryEngine } from '../../../session-query/session-insights/tests/harness.ts'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

const SHIPPED_ROWS = ['session-insights', 'insights-controller']
/** The base-layer Session stack the insights service injects, mounted here through the same Loader. */
const STACK = [
  { id: 'session', name: 'cordis:session' },
  { id: 'projections', name: 'cordis:projections' },
  { id: 'persistence', name: 'cordis:persistence' },
  { id: 'query', name: 'cordis:query' },
  { id: 'stats', name: 'cordis:stats' },
]

afterEach(() => { vi.unstubAllEnvs() })

async function boot(mounted: readonly string[] = SHIPPED_ROWS): Promise<{ readonly ctx: Context; readonly dbPath: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-web-insights-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', join(root, 'home'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: 'web', dir: '/profile', patchPath: '/profile/cordis.patch.yml', installAnchor: join(root, 'package.json'),
    cwd: workspace, home: '/home', startedBundles: [], overlayPaths: [],
  })
  ctx.provide('dshHomePath', dshHomePath)
  ctx.baseUrl = 'file:///'
  await ctx.plugin(Loader).await()
  Object.assign(ctx.loader.builtins, {
    session: SessionStore,
    projections: SessionProjectionRegistry,
    persistence: MemoryPersistence,
    query: TestSessionQueryEngine,
    stats: SessionStats,
    'session-insights': SessionInsightsService,
    'insights-controller': InsightsController,
  })
  const shipped = loadOverlayPatches('insights-composition', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
    .flatMap(patch => patch.insert ?? [])
    .filter(row => SHIPPED_ROWS.includes(row.id))
    .map(row => ({ ...row, name: `cordis:${row.id}` }))
  expect(shipped.map(row => row.id)).toEqual(SHIPPED_ROWS)
  await ctx.loader.root.update([...STACK, ...shipped.filter(row => mounted.includes(row.id))])
  await ctx.loader.await()
  return { ctx, dbPath: join(root, 'home', 'storages', 'session-insights.db') }
}

it('mounts session-insights on the shared storages root, opens nothing at startup, and serves the namespace on the first query', async () => {
  const { ctx, dbPath } = await boot()
  expect(ctx.loader.resolve('session-insights').fiber?.effectiveConfig).toMatchObject({ path: dbPath, openAt: 'first-query' })
  expect(existsSync(dbPath)).toBe(false)
  expect(ctx.get('sessionInsights')).toBeDefined()
  expect(ctx.insightsController.typertRemote.namespace).toBe('insights')

  const overview = await ctx.insightsController.getOverview({ nowMs: NOW })
  expect(overview.kpis.requestCount).toBe(0)
  expect(existsSync(dbPath)).toBe(true)
  await expect(ctx.insightsController.getFleet(brandString<SessionId>('missing'))).rejects.toMatchObject({ code: 'insights/session-not-found' })
})

it('keeps the insights namespace registered and reports insights/unavailable while the service row is absent', async () => {
  const { ctx, dbPath } = await boot(['insights-controller'])
  expect(ctx.insightsController.typertRemote.namespace).toBe('insights')
  expect(ctx.get('sessionInsights')).toBeUndefined()
  await expect(ctx.insightsController.getOverview()).rejects.toMatchObject({ code: 'insights/unavailable' })
  expect(existsSync(dbPath)).toBe(false)
})
