/** Pure unit tests for Usage Insights dashboard math, SVG curves, and pricing override serialization. */

import { describe, expect, it } from 'vitest'
import type { InsightsHeatmapPoint, ModelPricingEntry } from '@deepseek-ai/dsh-session-insights/client'
import {
  buildHeatmapWeeks,
  entryToOverride,
  formatRate,
  formatUsd,
  heatmapLevel,
  monotoneCubicPath,
  parseRateInput,
  serializeOverrides,
} from '../src/client/dashboard/chart-math.ts'

describe('formatUsd and formatRate', () => {
  it('formats null, zero, micro, standard, and large USD amounts', () => {
    expect(formatUsd(null)).toBe('—')
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(0.00123)).toBe('$0.0012')
    expect(formatUsd(12.345)).toBe('$12.35')
    expect(formatUsd(1234.6)).toBe('$1,235')
  })

  it('formats million-token rates without trailing noise zeros', () => {
    expect(formatRate(0)).toBe('$0')
    expect(formatRate(2.5)).toBe('$2.5')
    expect(formatRate(0.123456)).toBe('$0.1235')
  })
})

describe('heatmapLevel and buildHeatmapWeeks', () => {
  it('buckets token totals into levels 0 through 4', () => {
    expect(heatmapLevel(0, 100)).toBe(0)
    expect(heatmapLevel(50, 0)).toBe(0)
    expect(heatmapLevel(25, 100)).toBe(1)
    expect(heatmapLevel(50, 100)).toBe(2)
    expect(heatmapLevel(75, 100)).toBe(3)
    expect(heatmapLevel(100, 100)).toBe(4)
  })

  it('groups UTC daily points into Sunday-Saturday columns with month labels', () => {
    expect(buildHeatmapWeeks([])).toEqual([])
    const pts: InsightsHeatmapPoint[] = [
      // 2026-01-31 is Saturday (weekday 6)
      { day: '2026-01-31', totalTokens: 10, costUsd: 0.01, sessionCount: 1, requestCount: 1 },
      // 2026-02-01 is Sunday (weekday 0) -> starts new week & new month
      { day: '2026-02-01', totalTokens: 20, costUsd: 0.02, sessionCount: 2, requestCount: 2 },
      // 2026-02-02 is Monday (weekday 1) -> same week & same month
      { day: '2026-02-02', totalTokens: 30, costUsd: 0.03, sessionCount: 1, requestCount: 1 },
      // 2026-03-01 is Sunday -> new week & new month
      { day: '2026-03-01', totalTokens: 40, costUsd: 0.04, sessionCount: 1, requestCount: 1 },
      // 2026-03-02 is Monday
      { day: '2026-03-02', totalTokens: 50, costUsd: 0.05, sessionCount: 1, requestCount: 1 },
    ]
    const weeks = buildHeatmapWeeks(pts)
    expect(weeks).toHaveLength(3)
    // Week 1 starts only 1 column after week 0, so the partial leading label is suppressed to avoid overlap.
    expect(weeks[0]?.monthLabel).toBeNull()
    expect(weeks[0]?.cells[6]?.day).toBe('2026-01-31')
    expect(weeks[1]?.monthLabel).toBe('2026-02')
    expect(weeks[1]?.cells[0]?.day).toBe('2026-02-01')
    expect(weeks[1]?.cells[1]?.day).toBe('2026-02-02')
    expect(weeks[2]?.monthLabel).toBe('2026-03')
  })

  it('keeps the first new month label when a month boundary falls mid-week', () => {
    // 2026-02-28 (Sat) is in week starting 2026-02-27 (Fri)
    const pts: InsightsHeatmapPoint[] = [
      { day: '2026-02-27', totalTokens: 1, costUsd: null, sessionCount: 1, requestCount: 1 },
      { day: '2026-02-28', totalTokens: 2, costUsd: null, sessionCount: 1, requestCount: 1 },
      { day: '2026-03-02', totalTokens: 3, costUsd: null, sessionCount: 1, requestCount: 1 },
    ]
    const weeks = buildHeatmapWeeks(pts)
    expect(weeks).toHaveLength(1)
    expect(weeks[0]?.monthLabel).toBe('2026-02')
  })
})

describe('monotoneCubicPath', () => {
  it('handles empty and single-point series with clamping', () => {
    expect(monotoneCubicPath([], 10, 100)).toBe('')
    expect(monotoneCubicPath([{ x: 5, y: 200 }], 10, 100)).toBe('M 5 100')
    expect(monotoneCubicPath([{ x: 5, y: -5 }], 10, 100)).toBe('M 5 10')
  })

  it('produces clamped Fritsch-Carlson cubic paths across flat, turning, zero-dx, and steep segments', () => {
    const path = monotoneCubicPath([
      { x: 0, y: 100 },
      { x: 10, y: 100 },
      { x: 10, y: 100 },
      { x: 20, y: 10 },
      { x: 30, y: 95 },
      { x: 40, y: 12 },
      { x: 50, y: 10 },
      { x: 150, y: 10 },
    ], 10, 100)
    expect(path.startsWith('M 0 100 C ')).toBe(true)

    // Steep-to-shallow same-sign slopes trigger overshoot norm > 3 limiter.
    const steep = monotoneCubicPath([
      { x: 0, y: 100 },
      { x: 10, y: 90 },
      { x: 20, y: 10 },
      { x: 30, y: 9 },
    ], 0, 100)
    expect(steep).toContain(' C ')
  })
})

describe('parseRateInput, entryToOverride, and serializeOverrides', () => {
  it('validates non-negative finite numbers', () => {
    expect(parseRateInput('')).toBeNull()
    expect(parseRateInput('   ')).toBeNull()
    expect(parseRateInput('-1')).toBeNull()
    expect(parseRateInput('abc')).toBeNull()
    expect(parseRateInput('Infinity')).toBeNull()
    expect(parseRateInput('0')).toBe(0)
    expect(parseRateInput(' 1.25 ')).toBe(1.25)
  })

  it('converts and serializes both minimal and full pricing entries without undefined fields', () => {
    const minimalEntry: ModelPricingEntry = {
      key: 'acme/mini',
      provider: 'acme',
      model: 'mini',
      sourceKind: 'user-override',
      rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    }
    const minimalOverride = entryToOverride(minimalEntry)
    expect(minimalOverride).toEqual({
      key: 'acme/mini',
      rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    })
    expect(serializeOverrides([minimalOverride])).toEqual([
      { key: 'acme/mini', rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } },
    ])

    const fullEntry: ModelPricingEntry = {
      key: 'deepseek/v4',
      provider: 'deepseek',
      model: 'v4',
      sourceKind: 'user-override',
      rates: { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 0.4, cacheWriteLong: 0.8 },
      offPeakRates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      knownFree: true,
      notes: 'custom contract',
      updatedAt: '2026-12-01',
    }
    const fullOverride = entryToOverride(fullEntry)
    expect(serializeOverrides([fullOverride])).toEqual([{
      key: 'deepseek/v4',
      rates: { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 0.4, cacheWriteLong: 0.8 },
      offPeakRates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      knownFree: true,
      note: 'custom contract',
      updatedAt: '2026-12-01',
    }])
  })
})
