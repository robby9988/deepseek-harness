/** Pure SVG daily 4-bucket stacked token bars overlaid with a monotone cache-hit curve. */

import { useMemo, useState, type ReactElement } from 'react'
import type { InsightsDailyPoint } from '@deepseek-ai/dsh-session-insights/client'
import type { StatsTranslate } from '../locales.ts'
import { formatPercent, formatTokens } from '../performance/stats-format.ts'
import { formatUsd, monotoneCubicPath, type ChartPoint } from './chart-math.ts'
import css from './UsageDashboardPage.module.css'

/** Inputs for the daily stacked bar and cache-hit trend chart. */
export interface DailyTrendChartProps {
  readonly series: readonly InsightsDailyPoint[]
  readonly t: StatsTranslate
}

const CHART_WIDTH = 680
const CHART_HEIGHT = 200
const PAD_LEFT = 48
const PAD_RIGHT = 44
const PAD_TOP = 16
const PAD_BOTTOM = 26
const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM

/**
 * Render the daily token breakdown bars and token-weighted cache-hit rate curve.
 * @param props - daily series points and locale translator.
 * @returns trend chart card with interactive day readout.
 */
export function DailyTrendChart({ series, t }: DailyTrendChartProps): ReactElement {
  const [activeDay, setActiveDay] = useState<string | null>(null)
  const maxTokens = useMemo(
    () => series.reduce((best, point) => Math.max(best, point.totalTokens), 0),
    [series],
  )
  const hasActivity = maxTokens > 0

  const { barWidth, slotWidth, curvePath, curveDots } = useMemo(() => {
    const count = Math.max(1, series.length)
    const slot = PLOT_WIDTH / count
    const bar = Math.max(2, Math.min(24, slot * 0.72))
    const points: ChartPoint[] = []
    for (const [index, point] of series.entries()) {
      if (point.cacheHitRate === null) continue
      const x = PAD_LEFT + slot * index + slot / 2
      const clampedRate = Math.min(1, Math.max(0, point.cacheHitRate))
      const y = PAD_TOP + PLOT_HEIGHT * (1 - clampedRate)
      points.push({ x, y })
    }
    return {
      barWidth: bar,
      slotWidth: slot,
      curvePath: monotoneCubicPath(points, PAD_TOP, PAD_TOP + PLOT_HEIGHT),
      curveDots: points,
    }
  }, [series])

  const inspected = activeDay === null ? null : (series.find(point => point.day === activeDay) ?? null)
  const labelStride = Math.max(1, Math.ceil(series.length / 6))

  return (
    <section className={css.card}>
      <div className={css.cardHeader}>
        <h3>{t('usage.trend.title')}</h3>
        <div className={css.trendLegend}>
          <span className={css.trendLegendItem}>
            <span className={`${css.swatch} ${css.bucketCacheRead}`} />
            {t('usage.bucket.cacheRead')}
          </span>
          <span className={css.trendLegendItem}>
            <span className={`${css.swatch} ${css.bucketInput}`} />
            {t('usage.bucket.input')}
          </span>
          <span className={css.trendLegendItem}>
            <span className={`${css.swatch} ${css.bucketCacheWrite}`} />
            {t('usage.bucket.cacheWrite')}
          </span>
          <span className={css.trendLegendItem}>
            <span className={`${css.swatch} ${css.bucketOutput}`} />
            {t('usage.bucket.output')}
          </span>
          <span className={css.trendLegendItem}>
            <span className={css.curveSwatch} />
            {t('usage.bucket.cacheRate')}
          </span>
        </div>
      </div>

      {!hasActivity ? (
        <p className={css.empty}>{t('usage.empty')}</p>
      ) : (
        <>
          <div className={css.trendReadout} aria-live="polite">
            {inspected !== null ? (
              <span>{t('usage.trend.readout', {
                day: inspected.day,
                tokens: formatTokens(inspected.totalTokens),
                cache: formatPercent(inspected.cacheHitRate),
                cost: formatUsd(inspected.costUsd),
              })}</span>
            ) : (
              <span className={css.mutedText}>{t('usage.trend.hint')}</span>
            )}
          </div>
          <div className={css.trendScroll}>
            <svg
              className={css.trendSvg}
              viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
              role="img"
              aria-label={t('usage.trend.title')}
            >
              {[0, 0.5, 1].map((fraction) => {
                const y = PAD_TOP + PLOT_HEIGHT * (1 - fraction)
                return (
                  <g key={fraction}>
                    <line
                      className={css.gridLine}
                      x1={PAD_LEFT}
                      x2={CHART_WIDTH - PAD_RIGHT}
                      y1={y}
                      y2={y}
                    />
                    <text className={css.axisLabel} x={PAD_LEFT - 6} y={y + 3} textAnchor="end">
                      {formatTokens(Math.round(maxTokens * fraction))}
                    </text>
                    <text className={css.axisLabel} x={CHART_WIDTH - PAD_RIGHT + 6} y={y + 3} textAnchor="start">
                      {`${Math.round(fraction * 100)}%`}
                    </text>
                  </g>
                )
              })}

              {series.map((point, index) => {
                const x = PAD_LEFT + slotWidth * index + (slotWidth - barWidth) / 2
                let cursorY = PAD_TOP + PLOT_HEIGHT
                const segments = [
                  { key: 'cacheRead', value: point.cacheReadTokens, className: css.barCacheRead },
                  { key: 'input', value: point.uncachedInputTokens, className: css.barInput },
                  { key: 'cacheWrite', value: point.cacheWriteTokens, className: css.barCacheWrite },
                  { key: 'output', value: point.outputTokens, className: css.barOutput },
                ] as const
                return (
                  <g
                    key={point.day}
                    className={css.barGroup}
                    tabIndex={0}
                    role="button"
                    aria-label={t('usage.trend.readout', {
                      day: point.day,
                      tokens: formatTokens(point.totalTokens),
                      cache: formatPercent(point.cacheHitRate),
                      cost: formatUsd(point.costUsd),
                    })}
                    onMouseEnter={() => { setActiveDay(point.day) }}
                    onFocus={() => { setActiveDay(point.day) }}
                    onClick={() => { setActiveDay(point.day) }}
                  >
                    <rect
                      className={css.barHitArea}
                      x={PAD_LEFT + slotWidth * index}
                      y={PAD_TOP}
                      width={slotWidth}
                      height={PLOT_HEIGHT}
                      data-active={activeDay === point.day ? 'true' : undefined}
                    />
                    {segments.map((segment) => {
                      if (segment.value <= 0) return null
                      const h = (segment.value / maxTokens) * PLOT_HEIGHT
                      cursorY -= h
                      return (
                        <rect
                          key={segment.key}
                          className={segment.className}
                          x={x}
                          y={cursorY}
                          width={barWidth}
                          height={h}
                        />
                      )
                    })}
                    {(index % labelStride === 0 || index === series.length - 1) && (
                      <text
                        className={css.axisLabel}
                        x={PAD_LEFT + slotWidth * index + slotWidth / 2}
                        y={CHART_HEIGHT - 6}
                        textAnchor="middle"
                      >
                        {point.day.slice(5)}
                      </text>
                    )}
                  </g>
                )
              })}

              {curvePath !== '' && (
                <path className={css.cacheCurve} d={curvePath} />
              )}
              {curveDots.map((dot, index) => (
                <circle
                  key={`${dot.x}-${index}`}
                  className={css.cacheDot}
                  cx={dot.x}
                  cy={dot.y}
                  r={2.5}
                />
              ))}
            </svg>
          </div>
        </>
      )}
    </section>
  )
}
