// @vitest-environment jsdom
/**
 * Unit tests for InsightsPanelIcon, ActivityHeatmap (including day drill-down drawer),
 * and DailyTrendChart (4-bucket stacked bars and monotone cache-hit curve).
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  InsightsDailyPoint,
  InsightsDaySessionsRequest,
  InsightsDaySessionsResult,
  InsightsHeatmapPoint,
} from '@deepseek-ai/dsh-session-insights/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ActivityHeatmap } from '../src/client/dashboard/ActivityHeatmap.tsx'
import { DailyTrendChart } from '../src/client/dashboard/DailyTrendChart.tsx'
import { InsightsPanelIcon } from '../src/client/dashboard/InsightsPanelIcon.tsx'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh)

afterEach(() => {
  cleanup()
})

describe('InsightsPanelIcon', () => {
  it('renders the sidebar icon SVG at the requested edge length', () => {
    const { container } = render(<InsightsPanelIcon {...({} as GlobalStandardProps)} size={18} active={false} />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('18')
    expect(svg?.getAttribute('height')).toBe('18')
  })
})

describe('ActivityHeatmap', () => {
  const samplePoints: InsightsHeatmapPoint[] = [
    { day: '2026-12-19', totalTokens: 0, costUsd: 0, sessionCount: 0, requestCount: 0 },
    { day: '2026-12-20', totalTokens: 1_000, costUsd: 0.01, sessionCount: 1, requestCount: 1 },
    { day: '2026-12-21', totalTokens: 3_000, costUsd: 0.03, sessionCount: 2, requestCount: 2 },
    { day: '2026-12-22', totalTokens: 4_000, costUsd: 0.04, sessionCount: 1, requestCount: 1 },
  ]

  it('renders an empty notice when no heatmap points exist', () => {
    render(
      <ActivityHeatmap
        points={[]}
        cwd={undefined}
        provider={undefined}
        model={undefined}
        refreshToken={0}
        loadDaySessions={vi.fn()}
        openSession={undefined}
        t={t}
      />,
    )
    expect(screen.getByText('暂无记录')).toBeTruthy()
  })

  it('toggles day drill-down via click and keyboard, handles error/retry, empty day, and opens sessions', async () => {
    const dayResult: InsightsDaySessionsResult = {
      day: '2026-12-20',
      sessions: [
        {
          sessionId: 'sess-a',
          title: 'Alpha session',
          cwd: '/repo',
          createdAt: 1_766_000_000_000,
          live: true,
          uncachedInputTokens: 200,
          outputTokens: 300,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          totalPromptTokens: 700,
          totalTokens: 1_000,
          cacheHitRate: 0.5,
          costUsd: 0.01,
          requests: 2,
          turns: 1,
          steps: 2,
        },
        {
          sessionId: 'sess-b',
          title: null,
          cwd: null,
          createdAt: 1_766_000_100_000,
          live: false,
          uncachedInputTokens: 300,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          totalPromptTokens: 300,
          totalTokens: 500,
          cacheHitRate: null,
          costUsd: null,
          requests: 1,
          turns: 1,
          steps: 1,
        },
      ],
    }

    let call = 0
    const loadDaySessions = vi.fn((_req: InsightsDaySessionsRequest, _sig: AbortSignal) => {
      call += 1
      if (call === 1) return Promise.reject(new Error('boom'))
      if (call === 2) return Promise.resolve(dayResult)
      return Promise.resolve({ day: '2026-12-21', sessions: [] })
    })
    const openSession = vi.fn()

    const { rerender } = render(
      <ActivityHeatmap
        points={samplePoints}
        cwd="/repo"
        provider="deepseek"
        model="deepseek-v4"
        refreshToken={0}
        loadDaySessions={loadDaySessions}
        openSession={openSession}
        t={t}
      />,
    )

    const cell20 = screen.getByRole('button', { name: /2026-12-20/ })
    const cell21 = screen.getByRole('button', { name: /2026-12-21/ })

    // First click triggers failed load -> retry succeeds.
    fireEvent.click(cell20)
    expect(await screen.findByText('当日会话加载失败')).toBeTruthy()
    expect(loadDaySessions).toHaveBeenCalledWith(
      { day: '2026-12-20', cwd: '/repo', provider: 'deepseek', model: 'deepseek-v4' },
      expect.any(AbortSignal),
    )

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('Alpha session')).toBeTruthy()
    expect(screen.getByText('sess-b')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Alpha session/ }))
    expect(openSession).toHaveBeenCalledWith(brandString<SessionId>('sess-a'))

    // Without openSession, renders plain non-button labels.
    rerender(
      <ActivityHeatmap
        points={samplePoints}
        cwd={undefined}
        provider={undefined}
        model={undefined}
        refreshToken={1}
        loadDaySessions={loadDaySessions}
        openSession={undefined}
        t={t}
      />,
    )
    await act(async () => {})
    expect(screen.queryByRole('button', { name: /Alpha session/ })).toBeNull()

    // Non-activation key does nothing; Enter opens empty day 2026-12-21; Space closes it.
    fireEvent.keyDown(cell21, { key: 'Escape' })
    fireEvent.keyDown(cell21, { key: 'Enter' })
    expect(await screen.findByText('当日没有匹配的会话')).toBeTruthy()

    // Close button clears drawer.
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByText('2026-12-21 的会话')).toBeNull()

    // Space opens and pressing Space again closes via keyboard.
    fireEvent.keyDown(cell21, { key: ' ' })
    expect(await screen.findByText('2026-12-21 的会话')).toBeTruthy()
    fireEvent.keyDown(cell21, { key: ' ' })
    expect(screen.queryByText('2026-12-21 的会话')).toBeNull()

    // Click opens and clicking same cell closes.
    fireEvent.click(cell21)
    expect(await screen.findByText('2026-12-21 的会话')).toBeTruthy()
    fireEvent.click(cell21)
    expect(screen.queryByText('2026-12-21 的会话')).toBeNull()
  })

  it('ignores aborted day session resolutions and rejections on unmount', async () => {
    let rejectFn!: (err: unknown) => void
    let resolveFn!: (value: InsightsDaySessionsResult) => void
    const signals: AbortSignal[] = []
    let count = 0
    const loadDaySessions = vi.fn((_req: InsightsDaySessionsRequest, signal: AbortSignal) => {
      signals.push(signal)
      count += 1
      if (count === 1) return new Promise<InsightsDaySessionsResult>((_r, reject) => { rejectFn = reject })
      return new Promise<InsightsDaySessionsResult>((resolve) => { resolveFn = resolve })
    })

    const { unmount } = render(
      <ActivityHeatmap
        points={samplePoints}
        cwd={undefined}
        provider={undefined}
        model={undefined}
        refreshToken={0}
        loadDaySessions={loadDaySessions}
        openSession={undefined}
        t={t}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /2026-12-20/ }))
    fireEvent.click(screen.getByRole('button', { name: /2026-12-21/ }))
    expect(signals[0]?.aborted).toBe(true)
    await act(async () => {
      rejectFn(new Error('aborted'))
    })

    unmount()
    expect(signals[1]?.aborted).toBe(true)
    await act(async () => {
      resolveFn({ day: '2026-12-21', sessions: [] })
    })
  })
})

describe('DailyTrendChart', () => {
  it('shows empty notice when series is empty or all zero', () => {
    const { rerender } = render(<DailyTrendChart series={[]} t={t} />)
    expect(screen.getByText('暂无记录')).toBeTruthy()

    rerender(
      <DailyTrendChart
        series={[{
          day: '2026-12-20',
          uncachedInputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWriteLongTokens: 0,
          totalPromptTokens: 0,
          totalTokens: 0,
          cacheHitRate: null,
          costUsd: 0,
          requests: 0,
          compactionCount: 0,
          shadowedTokens: 0,
        }]}
        t={t}
      />,
    )
    expect(screen.getByText('暂无记录')).toBeTruthy()
  })

  it('renders stacked segments, curve, and updates readout on hover, focus, and click', () => {
    const series: InsightsDailyPoint[] = [
      {
        day: '2026-12-20',
        uncachedInputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 700,
        cacheWriteTokens: 0,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 900,
        totalTokens: 1_000,
        cacheHitRate: 0.7,
        costUsd: 0.02,
        requests: 2,
        compactionCount: 0,
        shadowedTokens: 0,
      },
      {
        day: '2026-12-21',
        uncachedInputTokens: 300,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 200,
        cacheWriteLongTokens: 0,
        totalPromptTokens: 500,
        totalTokens: 500,
        cacheHitRate: null,
        costUsd: null,
        requests: 1,
        compactionCount: 0,
        shadowedTokens: 0,
      },
    ]

    const { container, rerender } = render(<DailyTrendChart series={series} t={t} />)
    expect(screen.getByText('悬停或聚焦任意柱体查看当日明细')).toBeTruthy()
    expect(container.querySelector('path')).not.toBeNull()

    const bars = screen.getAllByRole('button')
    expect(bars).toHaveLength(2)

    fireEvent.mouseEnter(bars[0]!)
    expect(screen.getByText(/2026-12-20：1,000 tokens/)).toBeTruthy()

    fireEvent.focus(bars[1]!)
    expect(screen.getByText(/2026-12-21：500 tokens/)).toBeTruthy()

    fireEvent.click(bars[0]!)
    expect(screen.getByText(/2026-12-20：1,000 tokens/)).toBeTruthy()

    // If the filtered series no longer contains activeDay, revert cleanly to hint text.
    rerender(<DailyTrendChart series={series.slice(1)} t={t} />)
    expect(screen.getByText('悬停或聚焦任意柱体查看当日明细')).toBeTruthy()
  })

  it('omits curve path when every day lacks a cache hit rate and handles multi-week label stride', () => {
    const eightDays: InsightsDailyPoint[] = Array.from({ length: 8 }, (_, idx) => ({
      day: `2026-12-${String(10 + idx).padStart(2, '0')}`,
      uncachedInputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWriteLongTokens: 0,
      totalPromptTokens: 100,
      totalTokens: 150,
      cacheHitRate: null,
      costUsd: null,
      requests: 1,
      compactionCount: 0,
      shadowedTokens: 0,
    }))
    const { container } = render(<DailyTrendChart series={eightDays} t={t} />)
    expect(container.querySelector('path')).toBeNull()
    expect(screen.getByText('12-17')).toBeTruthy()
  })
})
