// @vitest-environment jsdom
/**
 * FleetSubView presentation and navigation behavior: rollup KPIs, recursive
 * agent tree rendering, current-session marking, clickable session switching,
 * unpriced badges, and loading / unavailable / retry error states.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { FleetAgentNode, FleetLineageResult } from '@deepseek-ai/dsh-session-insights/client'
import { FleetSubView } from '../src/client/fleet/FleetSubView.tsx'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh)
const ROOT_SID = brandString<SessionId>('fleet-root')
const TARGET_SID = brandString<SessionId>('fleet-target')
const CHILD_SID = brandString<SessionId>('fleet-child')

function nodeFixture(overrides: Partial<FleetAgentNode> = {}): FleetAgentNode {
  return {
    sessionId: ROOT_SID,
    parentSessionId: null,
    title: 'Root coordinator',
    createdAt: 1_767_000_000_000,
    cwd: 'C:/repo/dsh',
    live: true,
    isTarget: false,
    tokenUsage: {
      uncachedInputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 500,
    },
    cacheHitRate: 4_000 / 5_500,
    contextPressure: {
      pressureTokens: 32_000,
      projectedTokens: 64_000,
      contextWindow: 128_000,
      occupancyPercent: 25,
    },
    stats: { turns: 2, steps: 5, llmMs: 1_200, toolMs: 300 },
    costSummary: { totalUsd: 0.0425, unpricedRequests: 0, byModel: [] },
    children: [],
    ...overrides,
  }
}

function fleetFixture(overrides: Partial<FleetLineageResult> = {}): FleetLineageResult {
  const child = nodeFixture({
    sessionId: CHILD_SID,
    parentSessionId: TARGET_SID,
    title: null,
    cwd: null,
    live: false,
    isTarget: false,
    contextPressure: {
      pressureTokens: 16_000,
      projectedTokens: null,
      contextWindow: null,
      occupancyPercent: null,
    },
    costSummary: { totalUsd: null, unpricedRequests: 2, byModel: [] },
  })
  const target = nodeFixture({
    sessionId: TARGET_SID,
    parentSessionId: ROOT_SID,
    title: 'Active worker',
    isTarget: true,
    children: [child],
  })
  const root = nodeFixture({
    children: [target],
  })
  return {
    targetSessionId: TARGET_SID,
    root,
    rollup: {
      agentCount: 3,
      liveCount: 2,
      tokens: {
        uncachedInputTokens: 3_000,
        outputTokens: 1_500,
        cacheReadTokens: 12_000,
        cacheWriteTokens: 1_500,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 16_500,
        totalTokens: 18_000,
        cacheHitRate: 12_000 / 16_500,
      },
      estimatedCostUsd: 0.085,
      unpricedRequests: 2,
      turns: 6,
      steps: 15,
    },
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
})

describe('FleetSubView', () => {
  it('renders rollup KPIs, recursive tree, unpriced hint, and opens clicked sibling sessions', async () => {
    const loadFleet = vi.fn(async () => fleetFixture())
    const openSession = vi.fn()

    render(
      <FleetSubView
        sessionId={TARGET_SID}
        loadFleet={loadFleet}
        openSession={openSession}
        t={t}
      />,
    )

    expect(screen.getByText('正在加载洞察…')).toBeTruthy()
    expect(await screen.findByText('2 / 3 活跃')).toBeTruthy()
    expect(screen.getByText('$0.0850')).toBeTruthy()
    expect(screen.getByText('2 次请求未定价')).toBeTruthy()
    expect(screen.getByText('6 轮 · 15 步')).toBeTruthy()
    expect(screen.getByText('当前')).toBeTruthy()
    expect(screen.getAllByText('C:/repo/dsh')).toHaveLength(2)
    expect(screen.getByText(CHILD_SID)).toBeTruthy()
    // occupancyPercent (25%) wins over projectedTokens / contextWindow (50%).
    expect(screen.getAllByText('上下文 25%').length).toBeGreaterThanOrEqual(1)

    const rootButton = screen.getByRole('button', { name: /Root coordinator/ })
    fireEvent.click(rootButton)
    expect(openSession).toHaveBeenCalledWith(ROOT_SID)

    const childButton = screen.getByRole('button', { name: new RegExp(CHILD_SID) })
    fireEvent.click(childButton)
    expect(openSession).toHaveBeenCalledWith(CHILD_SID)
  })

  it('renders non-interactive nodes when openSession is absent and hides unpriced hint when zero', async () => {
    const base = fleetFixture()
    const loadFleet = vi.fn(async () => fleetFixture({
      root: nodeFixture({
        contextPressure: {
          pressureTokens: 32_000,
          projectedTokens: 64_000,
          contextWindow: 128_000,
          occupancyPercent: null,
        },
        children: [
          nodeFixture({
            sessionId: CHILD_SID,
            parentSessionId: ROOT_SID,
            isTarget: true,
            contextPressure: {
              pressureTokens: 100,
              projectedTokens: null,
              contextWindow: null,
              occupancyPercent: null,
            },
          }),
        ],
      }),
      rollup: {
        ...base.rollup,
        estimatedCostUsd: null,
        unpricedRequests: 0,
      },
    }))

    render(
      <FleetSubView
        sessionId={TARGET_SID}
        loadFleet={loadFleet}
        openSession={undefined}
        t={t}
      />,
    )

    expect(await screen.findByText('2 / 3 活跃')).toBeTruthy()
    expect(screen.getByText('上下文 50%')).toBeTruthy()
    expect(screen.getByText('上下文 0%')).toBeTruthy()
    expect(screen.queryByText(/次请求未定价/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Root coordinator/ })).toBeNull()
  })

  it('shows unavailable and failure notices and allows retrying a failed refresh', async () => {
    const { rerender } = render(
      <FleetSubView
        sessionId={TARGET_SID}
        loadFleet={undefined}
        openSession={undefined}
        t={t}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain('此环境无法读取智能体舰队')

    let fail = true
    const loadFleet = vi.fn(async () => {
      if (fail) throw new Error('fleet-boom')
      return fleetFixture()
    })
    rerender(
      <FleetSubView
        sessionId={TARGET_SID}
        loadFleet={loadFleet}
        openSession={undefined}
        t={t}
      />,
    )
    expect((await screen.findByRole('alert')).textContent).toContain('舰队数据加载失败')

    fail = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('2 / 3 活跃')).toBeTruthy()

    // Triggering refresh with existing data renders the refreshing status badge.
    let resolveRefresh!: (value: FleetLineageResult) => void
    loadFleet.mockImplementationOnce(() => new Promise<FleetLineageResult>((resolve) => { resolveRefresh = resolve }))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(screen.getByText('正在刷新…')).toBeTruthy()
    await act(async () => {
      resolveRefresh(fleetFixture())
    })
    expect(screen.queryByText('正在刷新…')).toBeNull()
  })
})
