// @vitest-environment jsdom
/**
 * Unified InsightsView shell, ContextAction slot button, and plugin wiring for
 * Context/Fleet remote loading, Workspace session opening, ContextMeter action,
 * and zero-side-effect /context command navigation.
 */

import { Context } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel, type GlobalStandardProps, type SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ContextInspectionResult, FleetLineageResult } from '@deepseek-ai/dsh-session-insights/client'
import { ContextAction, type ContextActionInjected } from '../src/client/ContextAction.tsx'
import { InsightsView, type InsightsViewInjected } from '../src/client/InsightsView.tsx'
import { apply as clientApply, inject as clientInject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { createStatsPreferences } from '../src/client/performance/stats-preferences.ts'
import { EMPTY_STATS_SNAPSHOT } from '../src/client/performance/stats-snapshot-builder.ts'

const t = makeTranslate(zh)
const SID = brandString<SessionId>('insights-session-1')

function emptyContext(): ContextInspectionResult {
  return {
    sessionId: SID,
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    pressure: { pressureTokens: 10_000, projectedTokens: null, contextWindow: 100_000, occupancyPercent: 10 },
    breakdown: { systemTokens: 2_000, toolsTokens: 3_000, messageTokens: 5_000, heuristic: true },
    systemSections: [],
    tools: [],
    largestItems: [],
    compactions: [],
    extensions: [],
  }
}

function emptyFleet(): FleetLineageResult {
  return {
    targetSessionId: SID,
    root: {
      sessionId: SID,
      parentSessionId: null,
      title: 'Solo agent',
      createdAt: 1_767_000_000_000,
      cwd: null,
      live: true,
      isTarget: true,
      tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cacheHitRate: 0,
      contextPressure: { pressureTokens: 100, projectedTokens: null, contextWindow: 1000, occupancyPercent: 10 },
      stats: { turns: 1, steps: 1, llmMs: 100, toolMs: 0 },
      costSummary: { totalUsd: 0.001, unpricedRequests: 0, byModel: [] },
      children: [],
    },
    rollup: {
      agentCount: 1,
      liveCount: 1,
      tokens: {
        uncachedInputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 100,
        totalTokens: 150,
        cacheHitRate: 0,
      },
      estimatedCostUsd: 0.001,
      unpricedRequests: 0,
      turns: 1,
      steps: 1,
    },
  }
}

afterEach(() => {
  cleanup()
})

describe('InsightsView and ContextAction', () => {
  it('switches across Performance, Context, and Fleet sub-tabs and consumes insights-tab view requests', async () => {
    const snapshotStore = createSnapshotStore(EMPTY_STATS_SNAPSHOT)
    const preferencesStore = createStatsPreferences()
    const completeViewRequest = vi.fn()
    const loadContext = vi.fn(async () => emptyContext())
    const loadFleet = vi.fn(async () => emptyFleet())

    const baseProps = {
      ...({} as SessionStandardProps),
      ...({} as GlobalStandardProps),
      sessionId: SID,
      useProjection: () => undefined,
      useStats: bindSnapshotSelector(snapshotStore),
      usePreferences: bindSnapshotSelector(preferencesStore),
      setPreferences: vi.fn(),
      cancel: vi.fn(),
      loadOlder: vi.fn(async () => 'exhausted' as const),
      consumeOlder: vi.fn(),
      loadImage: vi.fn(async () => ''),
      loadContext,
      loadFleet,
      openSession: vi.fn(),
      inspectCall: vi.fn(),
      inspectRequest: vi.fn(),
      openView: vi.fn(() => true),
      completeViewRequest,
      viewRequest: null as { view: string; focus: { kind: 'insights-tab'; tab: 'context' | 'performance' | 'fleet' } | { kind: 'request'; turn: number; step: number } } | null,
      t,
    }

    const { rerender } = render(<InsightsView {...baseProps} />)
    expect(screen.getByRole('tab', { name: '性能' }).getAttribute('aria-selected')).toBe('true')

    // Unrelated view request is ignored.
    rerender(<InsightsView {...baseProps} viewRequest={{ view: 'trajectory', focus: { kind: 'request', turn: 1, step: 1 } }} />)
    expect(completeViewRequest).not.toHaveBeenCalled()

    // Targeted insights-tab request activates Context and clears the one-shot request.
    rerender(<InsightsView {...baseProps} viewRequest={{ view: 'insights', focus: { kind: 'insights-tab', tab: 'context' } }} />)
    expect(completeViewRequest).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('已用 10%')).toBeTruthy()

    // Manual tab switch activates Fleet.
    fireEvent.click(screen.getByRole('tab', { name: '舰队' }))
    expect(await screen.findByText('Solo agent')).toBeTruthy()
  })

  it('dismisses the context popover and opens Context Insights when ContextAction is clicked', () => {
    const onDismiss = vi.fn()
    const open = vi.fn()
    render(<ContextAction {...({} as SessionStandardProps)} {...({} as GlobalStandardProps)} onDismiss={onDismiss} open={open} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '深度透视上下文' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe('ui-insights slice 2B plugin wiring', () => {
  it('wires Remote loaders, Workspace session opener, context action slot, and /context command', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()

    const openView = vi.fn(() => true)
    const openSession = vi.fn()
    const selectPanel = vi.fn()
    const inspectContext = vi.fn(async () => ({ ok: true as const, value: emptyContext() }))
    const getFleet = vi.fn(async () => ({ ok: true as const, value: emptyFleet() }))
    const commands: Array<{
      name: string
      label: () => string
      description: () => string
      available: (session: { sessionId: SessionId }) => boolean
      ui: { kind: 'action'; run: (session: { sessionId: SessionId }) => void }
    }> = []

    const sessionBinding = {
      session: {
        getSnapshot: () => ({ openState: 'open', loadingOlder: false, historyLoadStatus: 'idle', hasMore: false }),
        subscribe: () => () => {},
        loadOlder: vi.fn(async () => {}),
        consumeOlder: vi.fn(),
      },
    }

    ctx.provide('locale', {
      register: vi.fn(() => () => {}),
      bind: () => t,
    })
    ctx.provide('sessions', {
      binding: (id: SessionId) => (id === SID ? sessionBinding : undefined),
    })
    ctx.provide('uiConversation', {
      events: { register: vi.fn(() => () => {}) },
      views: { register: vi.fn(() => () => {}) },
      binding: () => ({ target: () => ({ getSnapshot: () => EMPTY_STATS_SNAPSHOT, subscribe: () => () => {} }) }),
      imageUrl: vi.fn(async () => null),
      openView,
    })
    ctx.provide('remote.insights', { inspectContext, getFleet })
    ctx.provide('uiWorkspace', { openSession })
    ctx.provide('layout', { selectPanel })
    ctx.provide('commandUi', {
      register: (entry: typeof commands[number]) => {
        commands.push(entry)
        return () => {}
      },
    })

    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.view': { kind: 'list', scope: 'session' },
        'conversation.context.actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ apply: clientApply, inject: clientInject })
    await fiber.await()

    // 1. conversation.view inject delegates to Remote insights and uiWorkspace.
    const viewEntry = ctx.slots.entriesOfSlot('conversation.view').find(entry => entry.options.id === 'insights')!
    const injectView = viewEntry.inject as NonNullable<typeof viewEntry.inject> & ((id: SessionId) => InsightsViewInjected)
    const injected = injectView(SID)
    const controller = new AbortController()
    await expect(injected.loadContext!(SID, controller.signal)).resolves.toMatchObject({ sessionId: SID })
    await expect(injected.loadFleet!(SID, controller.signal)).resolves.toMatchObject({ targetSessionId: SID })
    expect(inspectContext).toHaveBeenCalledWith(SID, undefined, controller.signal)
    expect(getFleet).toHaveBeenCalledWith(SID, controller.signal)
    injected.openSession!(SID)
    expect(openSession).toHaveBeenCalledWith(SID)

    // 2. conversation.context.actions opens Insights -> Context.
    const actionEntry = ctx.slots.entriesOfSlot('conversation.context.actions').find(entry => entry.options.id === 'open-context-insights')!
    const injectAction = actionEntry.inject as NonNullable<typeof actionEntry.inject> & ((id: SessionId) => ContextActionInjected)
    const actionInjected = injectAction(SID)
    actionInjected.open()
    expect(openView).toHaveBeenCalledWith(SID, 'insights', { kind: 'insights-tab', tab: 'context' })

    // 3. /context slash command opens Insights -> Context and clears active main panel.
    expect(commands).toHaveLength(1)
    const cmd = commands[0]!
    expect(cmd.name).toBe('context')
    expect(resolveSlotLabel(cmd.label)).toBe('上下文透视')
    expect(cmd.description()).toContain('不发送模型请求')
    expect(cmd.available({ sessionId: SID })).toBe(true)
    expect(cmd.available({ sessionId: brandString<SessionId>('unbound') })).toBe(false)
    cmd.ui.run({ sessionId: SID })
    expect(selectPanel).toHaveBeenCalledWith(null)
    expect(openView).toHaveBeenLastCalledWith(SID, 'insights', { kind: 'insights-tab', tab: 'context' })

    await fiber.dispose()
  })

  it('resolves remote.insights lazily and rejects with insights/unavailable when absent at call time', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()

    const sessionBinding = {
      session: {
        getSnapshot: () => ({ openState: 'open', loadingOlder: false, historyLoadStatus: 'idle', hasMore: false }),
        subscribe: () => () => {},
        loadOlder: vi.fn(async () => {}),
        consumeOlder: vi.fn(),
      },
    }

    ctx.provide('locale', { register: vi.fn(() => () => {}), bind: () => t })
    ctx.provide('sessions', { binding: (id: SessionId) => (id === SID ? sessionBinding : undefined) })
    ctx.provide('uiConversation', {
      events: { register: vi.fn(() => () => {}) },
      views: { register: vi.fn(() => () => {}) },
      binding: () => ({ target: () => ({ getSnapshot: () => EMPTY_STATS_SNAPSHOT, subscribe: () => () => {} }) }),
      imageUrl: vi.fn(async () => null),
      openView: vi.fn(() => true),
    })
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.view': { kind: 'list', scope: 'session' },
        'conversation.context.actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ apply: clientApply, inject: clientInject })
    await fiber.await()

    const viewEntry = ctx.slots.entriesOfSlot('conversation.view').find(entry => entry.options.id === 'insights')!
    const injectView = viewEntry.inject as NonNullable<typeof viewEntry.inject> & ((id: SessionId) => InsightsViewInjected)
    const injected = injectView(SID)
    const signal = new AbortController().signal

    await expect(injected.loadContext!(SID, signal)).rejects.toMatchObject({ code: 'insights/unavailable' })
    await expect(injected.loadFleet!(SID, signal)).rejects.toMatchObject({ code: 'insights/unavailable' })

    const inspectContext = vi.fn(async () => ({ ok: true as const, value: emptyContext() }))
    const getFleet = vi.fn(async () => ({ ok: true as const, value: emptyFleet() }))
    ctx.provide('remote.insights', { inspectContext, getFleet })

    await expect(injected.loadContext!(SID, signal)).resolves.toMatchObject({ sessionId: SID })
    await expect(injected.loadFleet!(SID, signal)).resolves.toMatchObject({ targetSessionId: SID })

    await fiber.dispose()
  })
})
