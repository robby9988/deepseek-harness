// @vitest-environment jsdom
/**
 * ContextSubView and useInsightsResource behavior: pressure occupancy,
 * composition donut and legend, largest-item Trajectory jumps, disclosures,
 * extension metrics, error and unavailable states, refresh retention, and
 * request abort on refresh, Session change, or unmount.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ContextInspectionResult } from '@deepseek-ai/dsh-session-insights/client'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import { ContextSubView } from '../src/client/context/ContextSubView.tsx'
import { zh } from '../src/client/locales.ts'
import { unwrapRemoteResult } from '../src/client/use-insights-resource.ts'

const t = makeTranslate(zh)
const SID = brandString<SessionId>('ctx-session-1')
const SID_TWO = brandString<SessionId>('ctx-session-2')

function sampleContext(overrides: Partial<ContextInspectionResult> = {}): ContextInspectionResult {
  return {
    sessionId: SID,
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    pressure: {
      pressureTokens: 40_000,
      projectedTokens: 64_000,
      contextWindow: 128_000,
      occupancyPercent: 31.3,
    },
    breakdown: {
      systemTokens: 10_000,
      toolsTokens: 15_000,
      messageTokens: 39_000,
      heuristic: true,
    },
    systemSections: [
      { seq: 1, source: 'agent-instructions', chars: 800, estimatedTokens: 200, preview: 'System guide' },
      { seq: 2, source: null, chars: 400, estimatedTokens: 100, preview: 'Anonymous prompt' },
    ],
    tools: [
      { name: 'read_file', estimatedTokens: 420 },
    ],
    largestItems: [
      {
        seq: 10,
        turn: 2,
        step: 1,
        callId: 'call-read-1',
        kind: 'tool-result',
        role: 'tool',
        label: 'read_file',
        chars: 12_000,
        estimatedTokens: 3_000,
        preview: 'Large file output',
      },
      {
        seq: 12,
        turn: 2,
        step: 2,
        callId: null,
        kind: 'assistant',
        role: 'assistant',
        label: null,
        chars: 6_000,
        estimatedTokens: 1_500,
        preview: 'Assistant explanation',
      },
      {
        seq: 14,
        turn: null,
        step: null,
        callId: null,
        kind: 'user',
        role: 'user',
        label: null,
        chars: 2_000,
        estimatedTokens: 500,
        preview: 'Plain prompt',
      },
    ],
    compactions: [
      {
        seq: 15,
        time: 1_767_000_000_000,
        kind: 'summary',
        shadowedTokens: 25_000,
        summaryChars: 1_200,
        provider: 'deepseek',
        model: 'deepseek-flash',
      },
      {
        seq: 16,
        time: 1_767_000_005_000,
        kind: 'prune',
        shadowedTokens: 5_000,
        summaryChars: null,
        provider: null,
        model: null,
      },
    ],
    extensions: [
      { id: 'empty-ext', title: 'Hidden', metrics: [] },
      {
        id: 'optimizer',
        title: 'Token optimizer',
        metrics: [
          { key: 'saved', label: 'Saved', value: '12k', tone: 'positive', detail: 'Folded outputs' },
          { key: 'warn', label: 'Alert', value: '1', tone: 'warning' },
          { key: 'plain', label: 'Plain', value: '0' },
        ],
      },
    ],
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
})

describe('unwrapRemoteResult', () => {
  it('returns the payload on success and rejects with code on failure', async () => {
    const ok: RemoteResult<number> = { ok: true, value: 42 }
    await expect(unwrapRemoteResult(Promise.resolve(ok))).resolves.toBe(42)

    const failed: RemoteResult<number> = {
      ok: false,
      error: { isDSHRemoteError: true, name: 'RemoteError', code: 'insights/unavailable', message: 'missing provider', details: {} },
    }
    await expect(unwrapRemoteResult(Promise.resolve(failed))).rejects.toMatchObject({
      message: 'missing provider',
      code: 'insights/unavailable',
    })
  })
})

describe('ContextSubView', () => {
  it('renders pressure, heuristic composition, largest items, disclosures, compactions, and extensions', async () => {
    const inspectCall = vi.fn()
    const inspectRequest = vi.fn()
    const loadContext = vi.fn(async () => sampleContext())

    render(
      <ContextSubView
        sessionId={SID}
        loadContext={loadContext}
        inspectCall={inspectCall}
        inspectRequest={inspectRequest}
        t={t}
      />,
    )

    expect(screen.getByText('正在加载洞察…')).toBeTruthy()
    expect(await screen.findByText('已用 31.3%')).toBeTruthy()
    expect(screen.getByText('deepseek / deepseek-v4-pro')).toBeTruthy()
    expect(screen.getByText('近似估算')).toBeTruthy()
    expect(screen.getByText('agent-instructions')).toBeTruthy()
    expect(screen.getByText('未命名')).toBeTruthy()
    expect(screen.getByText('T2·S1')).toBeTruthy()
    expect(screen.getByText('T2·S2')).toBeTruthy()
    expect(screen.getByText('deepseek / deepseek-flash')).toBeTruthy()
    expect(screen.getByText('Token optimizer')).toBeTruthy()
    expect(screen.queryByText('Hidden')).toBeNull()

    const jumps = screen.getAllByRole('button', { name: '跳转' })
    expect(jumps).toHaveLength(2)
    fireEvent.click(jumps[0]!)
    fireEvent.click(jumps[1]!)
    expect(inspectCall).toHaveBeenCalledWith('call-read-1')
    expect(inspectRequest).toHaveBeenCalledWith(2, 2)
  })

  it('handles empty collections, zero composition total, missing route, and missing context window', async () => {
    const loadContext = vi.fn(async () => sampleContext({
      provider: null,
      model: null,
      pressure: {
        pressureTokens: 12_000,
        projectedTokens: null,
        contextWindow: null,
        occupancyPercent: null,
      },
      breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0, heuristic: true },
      systemSections: [],
      tools: [],
      largestItems: [],
      compactions: [],
      extensions: [],
    }))

    render(
      <ContextSubView
        sessionId={SID}
        loadContext={loadContext}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )

    expect(await screen.findByText('已用 0%')).toBeTruthy()
    expect(screen.getAllByText('暂无条目')).toHaveLength(4)
  })

  it('shows unavailable notice when loader is absent or fails with unavailable/sqlite-disabled codes', async () => {
    const { rerender } = render(
      <ContextSubView
        sessionId={SID}
        loadContext={undefined}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain('此环境无法检查上下文')

    const unavailable = vi.fn(async () => Promise.reject(Object.assign(new Error('gone'), { code: 'insights/unavailable' })))
    rerender(
      <ContextSubView
        sessionId={SID}
        loadContext={unavailable}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )
    expect((await screen.findByRole('alert')).textContent).toContain('此环境无法检查上下文')

    const disabled = vi.fn(async () => Promise.reject(Object.assign(new Error('off'), { code: 'insights/sqlite-disabled' })))
    rerender(
      <ContextSubView
        sessionId={SID_TWO}
        loadContext={disabled}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )
    expect((await screen.findByRole('alert')).textContent).toContain('此环境无法检查上下文')
  })

  it('uses composite keys for sectioned system rows sharing the same seq and falls back when occupancyPercent is null', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const loadContext = vi.fn(async () => sampleContext({
      pressure: {
        pressureTokens: 32_000,
        projectedTokens: 64_000,
        contextWindow: 128_000,
        occupancyPercent: null,
      },
      systemSections: [
        { seq: 1, source: 'core', chars: 100, estimatedTokens: 25, preview: 'Core' },
        { seq: 1, source: 'skills', chars: 200, estimatedTokens: 50, preview: 'Skills' },
        { seq: 1, source: null, chars: 50, estimatedTokens: 13, preview: 'Notice' },
      ],
    }))

    render(
      <ContextSubView
        sessionId={SID}
        loadContext={loadContext}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )

    expect(await screen.findByText('已用 50%')).toBeTruthy()
    expect(screen.getByText('core')).toBeTruthy()
    expect(screen.getByText('skills')).toBeTruthy()
    expect(screen.getByText('未命名')).toBeTruthy()
    const keyWarnings = consoleError.mock.calls.filter(args => String(args[0]).includes('same key'))
    expect(keyWarnings).toEqual([])
    consoleError.mockRestore()
  })

  it('retains prior data during refresh failure, retries cleanly, and ignores aborted settlements', async () => {
    let resolveFirst!: (value: ContextInspectionResult) => void
    let rejectSecond!: (reason: unknown) => void
    let resolveThird!: (value: ContextInspectionResult) => void
    let rejectAborted!: (reason: unknown) => void
    let resolveAborted!: (value: ContextInspectionResult) => void
    const signals: AbortSignal[] = []
    let callCount = 0

    const loadContext = vi.fn((_sid: SessionId, signal: AbortSignal) => {
      signals.push(signal)
      callCount += 1
      if (callCount === 1) return new Promise<ContextInspectionResult>((resolve) => { resolveFirst = resolve })
      if (callCount === 2) return new Promise<ContextInspectionResult>((_r, reject) => { rejectSecond = reject })
      if (callCount === 3) return new Promise<ContextInspectionResult>((resolve) => { resolveThird = resolve })
      if (callCount === 4) return new Promise<ContextInspectionResult>((_r, reject) => { rejectAborted = reject })
      return new Promise<ContextInspectionResult>((resolve) => { resolveAborted = resolve })
    })

    const { rerender, unmount } = render(
      <ContextSubView
        sessionId={SID}
        loadContext={loadContext}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )

    await act(async () => {
      resolveFirst(sampleContext())
    })
    expect(screen.getByText('已用 31.3%')).toBeTruthy()

    // Trigger refresh -> fails with generic error while retaining previous data.
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(screen.getByText('正在刷新…')).toBeTruthy()
    await act(async () => {
      rejectSecond('network-down')
    })
    expect(screen.getByRole('alert').textContent).toContain('上下文检查失败')
    expect(screen.getByText('已用 31.3%')).toBeTruthy()

    // Retry succeeds.
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await act(async () => {
      resolveThird(sampleContext({
        pressure: { pressureTokens: 32_000, projectedTokens: null, contextWindow: 128_000, occupancyPercent: 25 },
      }))
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('已用 25%')).toBeTruthy()

    // Abort in-flight rejection (on session switch) and resolution (on unmount) cleanly.
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    const signal4 = signals[3]!
    rerender(
      <ContextSubView
        sessionId={SID_TWO}
        loadContext={loadContext}
        inspectCall={undefined}
        inspectRequest={undefined}
        t={t}
      />,
    )
    expect(signal4.aborted).toBe(true)
    await act(async () => {
      rejectAborted(new Error('late reject'))
    })
    const signal5 = signals[4]!
    unmount()
    expect(signal5.aborted).toBe(true)
    await act(async () => {
      resolveAborted(sampleContext())
    })
  })
})
