// @vitest-environment jsdom
/**
 * Tests for UsageDashboardPage (overview KPIs, heatmap, trend, model/workspace/session
 * breakdowns, filters, extensions, error/unavailable states, pricing tab switch)
 * and Slice 3 plugin wiring (sidebar.panellist + main panel gated by insights/getOverview).
 */

import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel, type GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  InsightsOverviewRequest,
  InsightsOverviewResult,
  ModelPricingEntry,
} from '@deepseek-ai/dsh-session-insights/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { UsageDashboardPage, type UsageDashboardInjected } from '../src/client/dashboard/UsageDashboardPage.tsx'
import { apply as clientApply, inject as clientInject, PANEL_ID } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { EMPTY_STATS_SNAPSHOT } from '../src/client/performance/stats-snapshot-builder.ts'

const t = makeTranslate(zh)
const SID = brandString<SessionId>('usage-sess-1')

function sampleOverview(overrides: Partial<InsightsOverviewResult> = {}): InsightsOverviewResult {
  return {
    fromDay: '2026-12-01',
    toDay: '2026-12-25',
    kpis: {
      totalTokens: 120_000,
      uncachedInputTokens: 30_000,
      outputTokens: 20_000,
      cacheReadTokens: 60_000,
      cacheWriteTokens: 10_000,
      cacheWriteLongTokens: 0,
      totalPromptTokens: 100_000,
      cacheHitRate: 0.6,
      estimatedCostUsd: 1.25,
      pricedRequests: 8,
      unpricedRequests: 2,
      unpricedModels: ['acme/unpriced'],
      requestCount: 10,
      activeDays: 3,
      currentStreak: 2,
      longestStreak: 3,
      sessionCount: 2,
      turns: 5,
      steps: 10,
      avgTps: 42.5,
      avgTtftMs: 320,
      compactionCount: 1,
      pruneCount: 2,
      shadowedTokens: 15_000,
    },
    heatmap: [{ day: '2026-12-24', totalTokens: 60_000, costUsd: 0.75, sessionCount: 2, requestCount: 5 }],
    dailySeries: [{
      day: '2026-12-24',
      uncachedInputTokens: 30_000,
      outputTokens: 20_000,
      cacheReadTokens: 60_000,
      cacheWriteTokens: 10_000,
      cacheWriteLongTokens: 0,
      totalPromptTokens: 100_000,
      totalTokens: 120_000,
      cacheHitRate: 0.6,
      costUsd: 1.25,
      requests: 10,
      compactionCount: 1,
      shadowedTokens: 15_000,
    }],
    byModel: [
      {
        provider: 'deepseek',
        model: 'deepseek-v4',
        totalTokens: 80_000,
        uncachedInputTokens: 20_000,
        outputTokens: 10_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 70_000,
        cacheHitRate: 0.71,
        costUsd: 0.9,
        requests: 8,
        sourceKind: 'official-verified',
        freshness: 'stale',
        verifiedAt: '2026-10-01',
        sourceUrl: 'https://example.com/ds',
        upcomingChange: { effectiveFrom: '2027-01-01', note: 'New tier' },
      },
      {
        provider: 'custom',
        model: 'override-model',
        totalTokens: 20_000,
        uncachedInputTokens: 5_000,
        outputTokens: 5_000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 15_000,
        cacheHitRate: 0.66,
        costUsd: 0.35,
        requests: 1,
        sourceKind: 'user-override',
        freshness: 'user-override',
      },
      {
        provider: 'acme',
        model: 'unpriced',
        totalTokens: 15_000,
        uncachedInputTokens: 5_000,
        outputTokens: 5_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 5_000,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 10_000,
        cacheHitRate: 0,
        costUsd: null,
        requests: 1,
        sourceKind: 'unpriced',
        freshness: 'unpriced',
      },
      {
        provider: 'fallback',
        model: 'catalog-model',
        totalTokens: 5_000,
        uncachedInputTokens: 2_000,
        outputTokens: 3_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 2_000,
        cacheHitRate: 0,
        costUsd: 0.05,
        requests: 1,
        sourceKind: 'pi-ai-catalog',
        freshness: 'catalog-fallback',
      },
    ],
    byWorkspace: [
      {
        cwd: 'C:/repo/alpha',
        sessionCount: 1,
        requests: 8,
        uncachedInputTokens: 25_000,
        outputTokens: 15_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 10_000,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 85_000,
        totalTokens: 100_000,
        cacheHitRate: 0.58,
        costUsd: 1.0,
      },
      {
        cwd: null,
        sessionCount: 1,
        requests: 2,
        uncachedInputTokens: 5_000,
        outputTokens: 5_000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 15_000,
        totalTokens: 20_000,
        cacheHitRate: 0.66,
        costUsd: 0.25,
      },
    ],
    topSessions: [
      {
        sessionId: 'sess-top-1',
        title: 'Primary task',
        cwd: 'C:/repo/alpha',
        createdAt: 1_766_000_000_000,
        live: true,
        uncachedInputTokens: 25_000,
        outputTokens: 15_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 10_000,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 85_000,
        totalTokens: 100_000,
        cacheHitRate: 0.7,
        costUsd: 1.0,
        requests: 8,
        turns: 4,
        steps: 8,
      },
      {
        sessionId: 'sess-top-2',
        title: null,
        cwd: null,
        createdAt: 1_766_000_100_000,
        live: false,
        uncachedInputTokens: 5_000,
        outputTokens: 5_000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 15_000,
        totalTokens: 20_000,
        cacheHitRate: null,
        costUsd: null,
        requests: 2,
        turns: 1,
        steps: 2,
      },
    ],
    extensions: [
      { id: 'empty', title: 'Hidden section', metrics: [] },
      {
        id: 'opt',
        title: 'Savings',
        metrics: [
          { key: 'a', label: 'Saved', value: '5k', tone: 'positive', detail: 'folded' },
          { key: 'b', label: 'Warn', value: '1', tone: 'warning' },
          { key: 'c', label: 'Plain', value: '0' },
        ],
      },
    ],
    ...overrides,
  }
}

const CATALOG: ModelPricingEntry[] = [
  {
    key: 'deepseek/deepseek-v4',
    provider: 'deepseek',
    model: 'deepseek-v4',
    sourceKind: 'official-verified',
    rates: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
  },
]

afterEach(() => {
  cleanup()
})

describe('UsageDashboardPage', () => {
  it('renders KPIs, breakdowns, filters, extensions, switches to pricing tab, and handles empty states', async () => {
    const loadOverview = vi.fn(async (_req: InsightsOverviewRequest, _sig: AbortSignal) => sampleOverview())
    const openSession = vi.fn()

    const { rerender } = render(
      <UsageDashboardPage
        {...({} as GlobalStandardProps)}
        loadOverview={loadOverview}
        loadDaySessions={vi.fn(async () => ({ day: '2026-12-24', sessions: [] }))}
        loadPricingCatalog={vi.fn(async () => CATALOG)}
        savePricingOverrides={vi.fn(async () => {})}
        openSession={openSession}
        useRemoteAccess={() => true}
        t={t}
      />,
    )

    expect(screen.getByText('正在加载洞察…')).toBeTruthy()
    expect((await screen.findAllByText('120,000')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('$1.25')).toBeTruthy()
    expect(screen.getByText('已过期')).toBeTruthy()
    expect(screen.getByText('计划调价（2027-01-01）：New tier')).toBeTruthy()
    expect(screen.getByText('Savings')).toBeTruthy()
    expect(screen.queryByText('Hidden section')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Primary task/ }))
    expect(openSession).toHaveBeenCalledWith(brandString<SessionId>('sess-top-1'))

    // Range button, workspace filter (specific & null), and model filter.
    fireEvent.click(screen.getByRole('button', { name: '7 天' }))
    await waitFor(() => {
      expect(loadOverview).toHaveBeenLastCalledWith({ range: '7d' }, expect.any(AbortSignal))
    })

    const wsSelect = screen.getByLabelText('筛选工作区')
    fireEvent.change(wsSelect, { target: { value: 'C:/repo/alpha' } })
    await waitFor(() => {
      expect(loadOverview).toHaveBeenLastCalledWith({ range: '7d', cwd: 'C:/repo/alpha' }, expect.any(AbortSignal))
    })
    fireEvent.change(wsSelect, { target: { value: '__null__' } })
    await waitFor(() => {
      expect(loadOverview).toHaveBeenLastCalledWith({ range: '7d', cwd: null }, expect.any(AbortSignal))
    })
    fireEvent.change(wsSelect, { target: { value: '__all__' } })

    const modelSelect = screen.getByLabelText('筛选模型')
    fireEvent.change(modelSelect, { target: { value: 'deepseek\u0000deepseek-v4' } })
    await waitFor(() => {
      expect(loadOverview).toHaveBeenLastCalledWith(
        { range: '7d', provider: 'deepseek', model: 'deepseek-v4' },
        expect.any(AbortSignal),
      )
    })

    // Refresh button triggers reload.
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(screen.getByText('正在刷新…')).toBeTruthy()
    await waitFor(() => { expect(screen.queryByText('正在刷新…')).toBeNull() })

    // Re-render without openSession and with empty breakdowns.
    loadOverview.mockResolvedValueOnce(sampleOverview({
      kpis: { ...sampleOverview().kpis, unpricedRequests: 0, unpricedModels: [] },
      byModel: [],
      byWorkspace: [],
      topSessions: [],
      heatmap: [],
      dailySeries: [],
      extensions: [],
    }))
    rerender(
      <UsageDashboardPage
        {...({} as GlobalStandardProps)}
        loadOverview={loadOverview}
        loadDaySessions={vi.fn(async () => ({ day: '2026-12-24', sessions: [] }))}
        loadPricingCatalog={vi.fn(async () => CATALOG)}
        savePricingOverrides={undefined}
        openSession={undefined}
        useRemoteAccess={() => false}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect((await screen.findAllByText('暂无记录')).length).toBeGreaterThanOrEqual(3)

    // Switch back to populated and use Configure pricing button.
    loadOverview.mockResolvedValueOnce(sampleOverview())
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    fireEvent.click(await screen.findByRole('button', { name: '配置定价' }))
    expect(await screen.findByText('参考定价目录')).toBeTruthy()
  })

  it('shows plain session labels when openSession is omitted and surfaces unavailable / error / retry states', async () => {
    let call = 0
    const loadOverview = vi.fn(() => {
      call += 1
      if (call === 1) return Promise.reject(Object.assign(new Error('off'), { code: 'insights/unavailable' }))
      if (call === 2) return Promise.reject(Object.assign(new Error('db off'), { code: 'insights/sqlite-disabled' }))
      if (call === 3) return Promise.reject(new Error('network'))
      return Promise.resolve(sampleOverview())
    })

    render(
      <UsageDashboardPage
        {...({} as GlobalStandardProps)}
        loadOverview={loadOverview}
        loadDaySessions={vi.fn()}
        loadPricingCatalog={vi.fn(async () => CATALOG)}
        savePricingOverrides={undefined}
        openSession={undefined}
        useRemoteAccess={() => false}
        t={t}
      />,
    )

    expect((await screen.findByRole('alert')).textContent).toContain('此环境无法读取全局用量统计')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect((await screen.findByRole('alert')).textContent).toContain('此环境无法读取全局用量统计')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect((await screen.findByRole('alert')).textContent).toContain('用量概览加载失败')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('Primary task')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Primary task/ })).toBeNull()
  })

  it('ignores aborted overview settlements on filter change and unmount', async () => {
    let rejectFirst!: (err: unknown) => void
    let resolveSecond!: (res: InsightsOverviewResult) => void
    const signals: AbortSignal[] = []
    let count = 0
    const loadOverview = vi.fn((_req: InsightsOverviewRequest, signal: AbortSignal) => {
      signals.push(signal)
      count += 1
      if (count === 1) return new Promise<InsightsOverviewResult>((_r, reject) => { rejectFirst = reject })
      return new Promise<InsightsOverviewResult>((resolve) => { resolveSecond = resolve })
    })

    const { unmount } = render(
      <UsageDashboardPage
        {...({} as GlobalStandardProps)}
        loadOverview={loadOverview}
        loadDaySessions={vi.fn()}
        loadPricingCatalog={vi.fn(async () => [])}
        savePricingOverrides={undefined}
        openSession={undefined}
        useRemoteAccess={() => false}
        t={t}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '90 天' }))
    expect(signals[0]?.aborted).toBe(true)
    await act(async () => { rejectFirst(new Error('aborted')) })

    unmount()
    expect(signals[1]?.aborted).toBe(true)
    await act(async () => { resolveSecond(sampleOverview()) })
  })
})

describe('ui-insights slice 3 plugin wiring', () => {
  it('registers root-scoped sidebar.panellist and main panel gated by insights/getOverview', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()

    const selectPanel = vi.fn()
    const openSession = vi.fn()
    const openView = vi.fn(() => true)
    const getOverview = vi.fn(async () => ({ ok: true as const, value: sampleOverview() }))
    const getDaySessions = vi.fn(async () => ({ ok: true as const, value: { day: '2026-12-24', sessions: [] } }))
    const listPricingCatalog = vi.fn(async () => ({ ok: true as const, value: CATALOG }))
    const settingsUpdate = vi.fn(async () => ({ ok: true as const, value: undefined }))

    ctx.provide('locale', { register: vi.fn(() => () => {}), bind: () => t })
    ctx.provide('sessions', { binding: () => undefined })
    ctx.provide('uiConversation', {
      events: { register: vi.fn(() => () => {}) },
      views: { register: vi.fn(() => () => {}) },
      binding: () => ({ target: () => ({ getSnapshot: () => EMPTY_STATS_SNAPSHOT, subscribe: () => () => {} }) }),
      imageUrl: vi.fn(async () => null),
      openView,
    })
    ctx.provide('remote', {
      insights: { getOverview, getDaySessions, listPricingCatalog },
      settings: { update: settingsUpdate },
    })
    ctx.provide('remote.insights', { getOverview, getDaySessions, listPricingCatalog })
    ctx.provide('remote.settings', { update: settingsUpdate })
    ctx.provide('remoteAccess', {
      whenAccess: (_perm: string, fn: () => Generator<() => void>) => {
        const disposers = [...fn()]
        return () => { for (const d of disposers) d() }
      },
    })
    ctx.provide('layout', { selectPanel })
    ctx.provide('uiWorkspace', { openSession })

    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.view': { kind: 'list', scope: 'session' },
        'conversation.context.actions': { kind: 'list', scope: 'session' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        main: { kind: 'keyed', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ apply: clientApply, inject: clientInject })
    await fiber.await()

    const panelEntry = ctx.slots.entriesOfSlot('sidebar.panellist').find(entry => entry.options.id === PANEL_ID)!
    expect(resolveSlotLabel(panelEntry.options.label)).toBe('用量洞察')

    const mainEntry = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === PANEL_ID)!
    const injected = mainEntry.inject!()
    const signal = new AbortController().signal

    const loadOverview = injected.loadOverview as UsageDashboardInjected['loadOverview']
    const loadDaySessions = injected.loadDaySessions as UsageDashboardInjected['loadDaySessions']
    const loadPricingCatalog = injected.loadPricingCatalog as UsageDashboardInjected['loadPricingCatalog']
    const savePricingOverrides = injected.savePricingOverrides as UsageDashboardInjected['savePricingOverrides']
    const injectedOpenSession = injected.openSession as UsageDashboardInjected['openSession']

    await expect(loadOverview({ range: '30d' }, signal)).resolves.toMatchObject({ kpis: { totalTokens: 120_000 } })
    await expect(loadDaySessions({ day: '2026-12-24' }, signal)).resolves.toEqual({ day: '2026-12-24', sessions: [] })
    await expect(loadPricingCatalog({ includeCatalogFallback: true })).resolves.toEqual(CATALOG)
    await savePricingOverrides!([{
      key: 'acme/x',
      rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    }])
    expect(settingsUpdate).toHaveBeenCalledWith(
      'session-insights',
      { pricingOverrides: [{ key: 'acme/x', rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } }] },
      undefined,
    )

    injectedOpenSession!(SID)
    expect(selectPanel).toHaveBeenCalledWith(null)
    expect(openSession).toHaveBeenCalledWith(SID)
    expect(openView).toHaveBeenCalledWith(SID, 'insights', { kind: 'insights-tab', tab: 'context' })

    await fiber.dispose()
  })

  it('omits savePricingOverrides and openSession when optional services are absent', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()

    ctx.provide('locale', { register: vi.fn(() => () => {}), bind: () => t })
    ctx.provide('sessions', { binding: () => undefined })
    ctx.provide('uiConversation', {
      events: { register: vi.fn(() => () => {}) },
      views: { register: vi.fn(() => () => {}) },
      binding: () => ({ target: () => ({ getSnapshot: () => EMPTY_STATS_SNAPSHOT, subscribe: () => () => {} }) }),
      imageUrl: vi.fn(async () => null),
      openView: vi.fn(() => true),
    })
    const insights = {
      getOverview: vi.fn(async () => ({ ok: true as const, value: sampleOverview() })),
      getDaySessions: vi.fn(async () => ({ ok: true as const, value: { day: '2026-12-24', sessions: [] } })),
      listPricingCatalog: vi.fn(async () => ({ ok: true as const, value: [] })),
    }
    ctx.provide('remote', { insights })
    ctx.provide('remote.insights', insights)
    ctx.provide('remoteAccess', {
      whenAccess: (_perm: string, fn: () => Generator<() => void>) => {
        const disposers = [...fn()]
        return () => { for (const d of disposers) d() }
      },
    })
    ctx.provide('layout', { selectPanel: vi.fn() })

    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.view': { kind: 'list', scope: 'session' },
        'conversation.context.actions': { kind: 'list', scope: 'session' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        main: { kind: 'keyed', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ apply: clientApply, inject: clientInject })
    await fiber.await()

    const mainEntry = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === PANEL_ID)!
    const injected = mainEntry.inject!()
    expect(injected.savePricingOverrides).toBeUndefined()
    expect(injected.openSession).toBeUndefined()

    await fiber.dispose()
  })

  it('rejects lazily resolved main panel calls when optional services are unloaded after injection', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()

    ctx.provide('locale', { register: vi.fn(() => () => {}), bind: () => t })
    ctx.provide('sessions', { binding: () => undefined })
    ctx.provide('uiConversation', {
      events: { register: vi.fn(() => () => {}) },
      views: { register: vi.fn(() => () => {}) },
      binding: () => ({ target: () => ({ getSnapshot: () => EMPTY_STATS_SNAPSHOT, subscribe: () => () => {} }) }),
      imageUrl: vi.fn(async () => null),
      openView: vi.fn(() => true),
    })
    const insights = {
      getOverview: vi.fn(async () => ({ ok: true as const, value: sampleOverview() })),
      getDaySessions: vi.fn(async () => ({ ok: true as const, value: { day: '2026-12-24', sessions: [] } })),
      listPricingCatalog: vi.fn(async () => ({ ok: true as const, value: [] })),
    }
    const settings = { update: vi.fn(async () => ({ ok: true as const, value: undefined })) }
    const selectPanel = vi.fn()
    const openSession = vi.fn()
    ctx.provide('remote', { insights, settings })
    ctx.provide('remote.insights', insights)
    ctx.provide('remote.settings', settings)
    ctx.provide('uiWorkspace', { openSession })
    ctx.provide('remoteAccess', {
      whenAccess: (_perm: string, fn: () => Generator<() => void>) => {
        const disposers = [...fn()]
        return () => { for (const d of disposers) d() }
      },
    })
    ctx.provide('layout', { selectPanel })

    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.view': { kind: 'list', scope: 'session' },
        'conversation.context.actions': { kind: 'list', scope: 'session' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        main: { kind: 'keyed', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ apply: clientApply, inject: clientInject })
    await fiber.await()

    const mainEntry = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === PANEL_ID)!
    const injected = mainEntry.inject!() as Partial<UsageDashboardInjected>

    // Simulate optional services unloading after injection.
    vi.spyOn(ctx, 'get').mockImplementation(() => undefined)
    const signal = new AbortController().signal
    await expect(injected.loadOverview!({}, signal)).rejects.toMatchObject({ code: 'insights/unavailable' })
    await expect(injected.loadDaySessions!({ day: '2026-12-24' }, signal)).rejects.toMatchObject({ code: 'insights/unavailable' })
    await expect(injected.loadPricingCatalog!()).rejects.toMatchObject({ code: 'insights/unavailable' })
    await expect(injected.savePricingOverrides!([])).rejects.toMatchObject({ code: 'insights/unavailable' })
    injected.openSession!(SID)
    expect(selectPanel).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()

    await fiber.dispose()
  })
})
