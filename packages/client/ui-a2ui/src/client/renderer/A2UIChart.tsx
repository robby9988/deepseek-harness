/** Crisp pure-SVG A2UI charts drawn from theme tokens only, with no charting library. */
import type { A2UIFlatComponent } from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { propArray, propNumber, propText, type A2UIRenderContext } from './context.ts'
import css from './A2UIChart.module.css'

/** Plot geometry shared by the cartesian charts. */
const PLOT_LEFT = 12
const PLOT_RIGHT = 308
const PLOT_TOP = 12
const PLOT_BOTTOM = 148

/** Series colors, drawn from theme tokens only; a series beyond the list reuses the brand token. */
const SERIES_TOKENS: ReadonlyMap<number, string> = new Map([
  [0, '--dsw-alias-brand-primary'],
  [1, '--dsw-alias-state-success-primary'],
  [2, '--dsw-alias-state-warn-primary'],
  [3, '--dsw-alias-state-error-primary'],
])

/** One chart series as the surface declares it. */
interface ChartSeries {
  /** Datum member the series reads. */
  readonly key: string
  /** Legend label. */
  readonly label: string
}

/** One chart datum, normalized against the declared series order. */
interface ChartPoint {
  /** Category label. */
  readonly label: string
  /** One value per declared series, in series order. */
  readonly values: readonly number[]
}

/** Chart shapes the built-in catalog renders. */
type ChartKind = 'bar' | 'stackedBar' | 'line' | 'donut'

/**
 * Color token of one series.
 * @param index - zero-based series index.
 * @returns the token name.
 */
function tokenAt(index: number): string {
  return SERIES_TOKENS.get(index) ?? '--dsw-alias-brand-primary'
}

/**
 * Read one declared series.
 * @param value - one entry of the `series` prop.
 * @returns the series, or null when the entry declares no usable key.
 */
function readSeries(value: JsonValue | undefined): ChartSeries | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const key = value['key']
  if (typeof key !== 'string' || key === '') return null
  const label = value['label']
  return { key, label: typeof label === 'string' && label !== '' ? label : key }
}

/**
 * Read the declared series, falling back to one implicit `value` series.
 * @param component - chart component.
 * @param ctx - render context.
 * @returns the series in declaration order.
 */
function seriesOf(component: A2UIFlatComponent, ctx: A2UIRenderContext): readonly ChartSeries[] {
  const declared = propArray(component, 'series', ctx) ?? []
  const series: ChartSeries[] = []
  for (const entry of declared) {
    const read = readSeries(entry)
    if (read !== null) series.push(read)
  }
  return series.length > 0 ? series : [{ key: 'value', label: ctx.t('chart.legend') }]
}

/**
 * Read the chart data into points aligned with the declared series.
 * @param component - chart component.
 * @param ctx - render context.
 * @param series - declared series order.
 * @returns the points in declaration order.
 */
function pointsOf(
  component: A2UIFlatComponent,
  ctx: A2UIRenderContext,
  series: readonly ChartSeries[],
): readonly ChartPoint[] {
  const declared = propArray(component, 'data', ctx) ?? []
  const points: ChartPoint[] = []
  for (const entry of declared) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const label = entry['label']
    points.push({
      label: typeof label === 'string' ? label : '',
      values: series.map((one) => {
        const value = entry[one.key]
        return typeof value === 'number' && Number.isFinite(value) ? value : 0
      }),
    })
  }
  return points
}

/** Sum of one point's series values. */
function totalOf(point: ChartPoint): number {
  return point.values.reduce((sum, value) => sum + value, 0)
}

/** Largest plotted magnitude, never below one so a flat series still draws. */
function scaleOf(points: readonly ChartPoint[], limit: number | undefined): number {
  let largest = 0
  for (const point of points) {
    for (const value of point.values) largest = Math.max(largest, value)
    largest = Math.max(largest, totalOf(point))
  }
  return Math.max(largest, limit ?? 0, 1)
}

/** One legend row. */
function LegendRow({ color, label, value }: {
  readonly color: string
  readonly label: string
  readonly value: number
}) {
  return (
    <li className={css.legendRow}>
      <span className={css.swatch} style={{ background: `var(${color})` }} aria-hidden="true" />
      <span className={css.legendLabel}>{label}</span>
      <span className={css.legendValue}>{value}</span>
    </li>
  )
}

/**
 * Render one chart component.
 * @param props - the chart component and the render context.
 * @returns the chart, or its empty state when the surface declares no usable data.
 */
export function A2UIChart({ component, ctx }: {
  readonly component: A2UIFlatComponent
  readonly ctx: A2UIRenderContext
}) {
  const kindText = propText(component, 'chartType', ctx)
  const kind: ChartKind = kindText === 'stackedBar' || kindText === 'line' || kindText === 'donut' ? kindText : 'bar'
  const series = seriesOf(component, ctx)
  const points = pointsOf(component, ctx, series)
  const title = propText(component, 'title', ctx)
  const limit = propNumber(component, 'limit', ctx)
  if (points.length === 0) return <p className={css.empty}>{ctx.t('chart.empty')}</p>

  const scale = scaleOf(points, limit)
  const legendRows = kind === 'donut'
    ? points.map((point, index) => ({
      color: tokenAt(index),
      label: point.label,
      value: totalOf(point),
    }))
    : series.map((one, index) => ({
      color: tokenAt(index),
      label: one.label,
      /* v8 ignore next -- pointsOf aligns every point's values with the declared series, so the index is present. */
      value: points.reduce((sum, point) => sum + (point.values[index] ?? 0), 0),
    }))

  return (
    <figure className={css.root}>
      {title !== undefined && <figcaption className={css.title}>{title}</figcaption>}
      <svg
        className={css.plot}
        role="img"
        aria-label={title ?? ctx.t('chart.legend')}
        viewBox={kind === 'donut' ? '0 0 120 120' : '0 0 320 160'}
        preserveAspectRatio="xMidYMid meet"
      >
        {kind === 'donut'
          ? <DonutRings points={points} />
          : (
            <>
              {kind === 'line'
                ? series.map((one, index) => (
                  <polyline
                    key={one.key}
                    className={css.line}
                    style={{ stroke: `var(${tokenAt(index)})` }}
                    fill="none"
                    points={linePoints(points, index, scale)}
                  />
                ))
                : points.map((point, pointIndex) => (
                  <Bars
                    key={`${String(pointIndex)}:${point.label}`}
                    point={point}
                    index={pointIndex}
                    count={points.length}
                    scale={scale}
                    stacked={kind === 'stackedBar'}
                  />
                ))}
              {limit !== undefined && (
                <line className={css.limit} x1={PLOT_LEFT} x2={PLOT_RIGHT} y1={limitY(limit, scale)} y2={limitY(limit, scale)} />
              )}
            </>
          )}
      </svg>
      <ul className={css.legend}>
        {legendRows.map((row, index) => (
          <LegendRow key={`${String(index)}:${row.label}`} color={row.color} label={row.label} value={row.value} />
        ))}
      </ul>
      {limit !== undefined && kind !== 'donut' && (
        <p className={css.limitLabel}>{`${ctx.t('chart.limit')}: ${String(limit)}`}</p>
      )}
    </figure>
  )
}

/** Vertical position of one plotted magnitude. */
function valueY(value: number, scale: number): number {
  return PLOT_BOTTOM - ((PLOT_BOTTOM - PLOT_TOP) * value) / scale
}

/** Vertical position of the reference line. */
function limitY(limit: number, scale: number): number {
  return valueY(limit, scale)
}

/** Polyline vertices of one series. */
function linePoints(points: readonly ChartPoint[], index: number, scale: number): string {
  const step = points.length === 1 ? 0 : (PLOT_RIGHT - PLOT_LEFT) / (points.length - 1)
  return points
    .map((point, position) => {
      const x = points.length === 1 ? (PLOT_LEFT + PLOT_RIGHT) / 2 : PLOT_LEFT + step * position
      /* v8 ignore next -- pointsOf aligns every point's values with the declared series, so the index is present. */
      return `${String(x)},${String(valueY(point.values[index] ?? 0, scale))}`
    })
    .join(' ')
}

/** One bar, or one stacked bar of every series of a point. */
function Bars({ point, index, count, scale, stacked }: {
  readonly point: ChartPoint
  readonly index: number
  readonly count: number
  readonly scale: number
  readonly stacked: boolean
}) {
  const slot = (PLOT_RIGHT - PLOT_LEFT) / count
  const width = Math.max(2, slot - 6)
  const x = PLOT_LEFT + slot * index + (slot - width) / 2
  const segments = stacked ? point.values : [totalOf(point)]
  let floor = 0
  return (
    <g>
      {segments.map((value, position) => {
        const top = floor + value
        const y = valueY(top, scale)
        const height = Math.max(0, valueY(floor, scale) - y)
        floor = top
        return (
          <rect
            key={String(position)}
            className={css.bar}
            x={x}
            y={y}
            width={width}
            height={height}
            style={{ fill: `var(${tokenAt(stacked ? position : index)})` }}
          />
        )
      })}
    </g>
  )
}

/** One ring segment per point, sized by its total. */
function DonutRings({ points }: { readonly points: readonly ChartPoint[] }) {
  const positive = points.map((point, index) => ({ point, index, value: Math.max(0, totalOf(point)) }))
  const total = positive.reduce((sum, entry) => sum + entry.value, 0)
  if (total === 0) return null
  const radius = 44
  const center = 60
  let angle = -Math.PI / 2
  return (
    <g>
      {positive.map(({ point, index, value }) => {
        if (value === 0) return null
        const sweep = Math.min((value / total) * Math.PI * 2, Math.PI * 2 - 0.0001)
        const start = angle
        const end = angle + sweep
        angle = end
        const path = [
          `M ${String(center + radius * Math.cos(start))} ${String(center + radius * Math.sin(start))}`,
          `A ${String(radius)} ${String(radius)} 0 ${sweep > Math.PI ? '1' : '0'} 1`,
          `${String(center + radius * Math.cos(end))} ${String(center + radius * Math.sin(end))}`,
        ].join(' ')
        return (
          <path
            key={`${String(index)}:${point.label}`}
            className={css.arc}
            d={path}
            style={{ stroke: `var(${tokenAt(index)})` }}
          />
        )
      })}
    </g>
  )
}
