/** Pure math, SVG geometry, cost formatting, and pricing-override helpers for the Usage Insights dashboard. */

import type {
  InsightsHeatmapPoint, ModelPricingEntry, TokenRates, UserPricingOverride,
} from '@deepseek-ai/dsh-session-insights/client'
import { DASH } from '../performance/stats-format.ts'

/** One 2D SVG coordinate on a chart canvas. */
export interface ChartPoint {
  readonly x: number
  readonly y: number
}

/** One column of the 52-week contribution heatmap (Sunday row 0 through Saturday row 6). */
export interface HeatmapWeek {
  readonly index: number
  /** Month tag `YYYY-MM` shown above this column when a new month starts, or `null`. */
  readonly monthLabel: string | null
  readonly cells: readonly (InsightsHeatmapPoint | null)[]
}

/** JSON-serializable wire object matching `UserPricingOverride` for `remote.settings.update`. */
export interface SerializedPricingOverride {
  readonly [field: string]: string | number | boolean | Record<string, number>
}

/**
 * Format an estimated USD amount with adaptive precision for micro-costs and larger totals.
 * @param value - USD amount or `null` when unpriced.
 * @returns formatted currency string or an em dash.
 */
export function formatUsd(value: number | null): string {
  if (value === null) return DASH
  if (value === 0) return '$0.00'
  if (value < 0.01) return `$${value.toFixed(4)}`
  if (value < 100) return `$${value.toFixed(2)}`
  return `$${Math.round(value).toLocaleString('en-US')}`
}

/**
 * Format one USD-per-million-tokens list rate for compact catalog tables.
 * @param rate - non-negative USD per 1M tokens.
 * @returns formatted rate string without trailing noise zeros.
 */
export function formatRate(rate: number): string {
  if (rate === 0) return '$0'
  return `$${Number(rate.toFixed(4))}`
}

/**
 * Bucket a day's token total into a five-step heatmap intensity level (`0` = inactive, `1..4` = quartile ramp).
 * @param tokens - day's total token count.
 * @param maxTokens - maximum single-day token count in the heatmap.
 * @returns integer level `0..4`.
 */
export function heatmapLevel(tokens: number, maxTokens: number): 0 | 1 | 2 | 3 | 4 {
  if (tokens <= 0 || maxTokens <= 0) return 0
  const ratio = tokens / maxTokens
  if (ratio <= 0.25) return 1
  if (ratio <= 0.5) return 2
  if (ratio <= 0.75) return 3
  return 4
}

/**
 * Arrange chronologically ordered UTC daily points into Sunday–Saturday week columns with month headers.
 * @param points - daily heatmap entries in ascending `YYYY-MM-DD` order.
 * @returns week columns aligned to UTC weekday rows (`0..6`).
 */
export function buildHeatmapWeeks(points: readonly InsightsHeatmapPoint[]): readonly HeatmapWeek[] {
  if (points.length === 0) return []
  const weeks: { index: number; monthLabel: string | null; cells: (InsightsHeatmapPoint | null)[] }[] = []
  let current: (InsightsHeatmapPoint | null)[] = Array.from({ length: 7 }, () => null)
  let currentMonth: string | null = null
  let lastSeenMonth: string | null = null

  for (const point of points) {
    const weekday = new Date(`${point.day}T00:00:00Z`).getUTCDay()
    const month = point.day.slice(0, 7)
    if (weekday === 0 && current.some(cell => cell !== null)) {
      weeks.push({ index: weeks.length, monthLabel: currentMonth, cells: current })
      current = Array.from({ length: 7 }, () => null)
      currentMonth = null
    }
    if (month !== lastSeenMonth) {
      if (currentMonth === null) currentMonth = month
      lastSeenMonth = month
    }
    current[weekday] = point
  }
  weeks.push({ index: weeks.length, monthLabel: currentMonth, cells: current })
  // Suppress the partial leading label when the next month starts within 4 columns (60px).
  const firstNextLabel = weeks.slice(1).findIndex(week => week.monthLabel !== null)
  if (firstNextLabel >= 0 && firstNextLabel + 1 < 4) {
    return weeks.map((week, idx) => (idx === 0 ? { ...week, monthLabel: null } : week))
  }
  return weeks
}

/**
 * Build a Fritsch–Carlson monotone cubic Hermite SVG path clamped to `[minY, maxY]` so rates never overshoot bounds.
 * @param points - ordered `(x, y)` coordinates with strictly increasing `x`.
 * @param minY - inclusive upper-bound pixel coordinate (e.g. 100% top).
 * @param maxY - inclusive lower-bound pixel coordinate (e.g. 0% bottom).
 * @returns SVG `d` path string, or empty string when `points` is empty.
 */
export function monotoneCubicPath(points: readonly ChartPoint[], minY: number, maxY: number): string {
  const first = points[0]
  if (first === undefined) return ''
  const clamp = (y: number): number => Math.min(maxY, Math.max(minY, y))
  const fmt = (v: number): string => Number(v.toFixed(2)).toString()
  if (points.length === 1) {
    return `M ${fmt(first.x)} ${fmt(clamp(first.y))}`
  }

  const segments: { p0: ChartPoint; p1: ChartPoint; h: number; s: number; m0: number; m1: number }[] = []
  let prev = first
  for (const curr of points.slice(1)) {
    const h = curr.x - prev.x
    const s = h === 0 ? 0 : (curr.y - prev.y) / h
    segments.push({ p0: prev, p1: curr, h, s, m0: s, m1: s })
    prev = curr
  }

  // Average interior tangents where neighboring slopes share sign; flatten turning points.
  let prevSeg: (typeof segments)[number] | undefined
  for (const seg of segments) {
    if (prevSeg !== undefined) {
      const tangent = prevSeg.s * seg.s <= 0 ? 0 : (prevSeg.s + seg.s) / 2
      prevSeg.m1 = tangent
      seg.m0 = tangent
    }
    prevSeg = seg
  }

  // Fritsch–Carlson overshoot limiter: keep alpha^2 + beta^2 <= 9.
  for (const seg of segments) {
    if (seg.s === 0) {
      seg.m0 = 0
      seg.m1 = 0
      continue
    }
    const alpha = seg.m0 / seg.s
    const beta = seg.m1 / seg.s
    const norm = Math.hypot(alpha, beta)
    if (norm > 3) {
      const scale = 3 / norm
      seg.m0 = scale * alpha * seg.s
      seg.m1 = scale * beta * seg.s
    }
  }

  let path = `M ${fmt(first.x)} ${fmt(clamp(first.y))}`
  for (const seg of segments) {
    const c1x = seg.p0.x + seg.h / 3
    const c1y = clamp(seg.p0.y + seg.m0 * seg.h / 3)
    const c2x = seg.p1.x - seg.h / 3
    const c2y = clamp(seg.p1.y - seg.m1 * seg.h / 3)
    path += ` C ${fmt(c1x)} ${fmt(c1y)}, ${fmt(c2x)} ${fmt(c2y)}, ${fmt(seg.p1.x)} ${fmt(clamp(seg.p1.y))}`
  }
  return path
}

/**
 * Parse a user-entered USD-per-1M rate string.
 * @param raw - text field input.
 * @returns non-negative finite number, or `null` when empty or invalid.
 */
export function parseRateInput(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0) return null
  return value
}

/**
 * Convert a catalog row with `sourceKind === 'user-override'` back into a `UserPricingOverride`.
 * @param entry - catalog entry produced by `listPricingCatalog`.
 * @returns equivalent `UserPricingOverride`.
 */
export function entryToOverride(entry: ModelPricingEntry): UserPricingOverride {
  return {
    key: entry.key,
    rates: { ...entry.rates },
    ...(entry.offPeakRates === undefined ? {} : { offPeakRates: { ...entry.offPeakRates } }),
    ...(entry.knownFree === undefined ? {} : { knownFree: entry.knownFree }),
    ...(entry.notes === undefined ? {} : { note: entry.notes }),
    ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
  }
}

function serializeRates(rates: TokenRates): Record<string, number> {
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead,
    cacheWrite: rates.cacheWrite,
    ...(rates.cacheWriteLong === undefined ? {} : { cacheWriteLong: rates.cacheWriteLong }),
  }
}

/**
 * Strip undefined fields from pricing overrides so they satisfy the Host settings wire schema.
 * @param overrides - ordered list of user pricing overrides.
 * @returns plain JSON-serializable objects ready for `remote.settings.update`.
 */
export function serializeOverrides(overrides: readonly UserPricingOverride[]): SerializedPricingOverride[] {
  return overrides.map(override => ({
    key: override.key,
    rates: serializeRates(override.rates),
    ...(override.offPeakRates === undefined ? {} : { offPeakRates: serializeRates(override.offPeakRates) }),
    ...(override.knownFree === undefined ? {} : { knownFree: override.knownFree }),
    ...(override.note === undefined ? {} : { note: override.note }),
    ...(override.updatedAt === undefined ? {} : { updatedAt: override.updatedAt }),
  }))
}
