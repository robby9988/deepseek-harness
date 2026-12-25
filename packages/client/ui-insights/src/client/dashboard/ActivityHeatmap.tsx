/** Pure SVG 52-week usage activity heatmap with interactive day session drill-down. */

import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  InsightsDaySessionsRequest, InsightsDaySessionsResult, InsightsHeatmapPoint,
} from '@deepseek-ai/dsh-session-insights/client'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StatsTranslate } from '../locales.ts'
import { formatPercent, formatTokens } from '../performance/stats-format.ts'
import { buildHeatmapWeeks, formatUsd, heatmapLevel } from './chart-math.ts'
import css from './UsageDashboardPage.module.css'

/** Inputs for the 52-week heatmap and its day-level session drawer. */
export interface ActivityHeatmapProps {
  readonly points: readonly InsightsHeatmapPoint[]
  readonly cwd: string | null | undefined
  readonly provider: string | undefined
  readonly model: string | undefined
  readonly refreshToken: number
  readonly loadDaySessions: (request: InsightsDaySessionsRequest, signal: AbortSignal) => Promise<InsightsDaySessionsResult>
  readonly openSession: ((sessionId: SessionId) => void) | undefined
  readonly t: StatsTranslate
}

const CELL_SIZE = 12
const CELL_GAP = 3
const STEP = CELL_SIZE + CELL_GAP
const LABEL_TOP = 16

/**
 * Render the 52-week activity heatmap and load sessions for a selected UTC day on click.
 * @param props - heatmap points, active filters, day-sessions loader, session opener, and locale translator.
 * @returns heatmap card with optional day drill-down drawer.
 */
export function ActivityHeatmap({
  points, cwd, provider, model, refreshToken, loadDaySessions, openSession, t,
}: ActivityHeatmapProps): ReactElement {
  const weeks = useMemo(() => buildHeatmapWeeks(points), [points])
  const maxTokens = useMemo(
    () => points.reduce((best, point) => Math.max(best, point.totalTokens), 0),
    [points],
  )
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [drawerRetry, setDrawerRetry] = useState(0)
  const [dayResult, setDayResult] = useState<InsightsDaySessionsResult | null>(null)
  const [dayLoading, setDayLoading] = useState(false)
  const [dayError, setDayError] = useState(false)

  useEffect(() => {
    if (selectedDay === null) return undefined
    const controller = new AbortController()
    setDayLoading(true)
    setDayError(false)
    const request: InsightsDaySessionsRequest = {
      day: selectedDay,
      ...(cwd === undefined ? {} : { cwd }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    }
    loadDaySessions(request, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setDayResult(result)
      setDayLoading(false)
    }, () => {
      if (controller.signal.aborted) return
      setDayError(true)
      setDayLoading(false)
    })
    return () => { controller.abort() }
  }, [cwd, drawerRetry, loadDaySessions, model, provider, refreshToken, selectedDay])

  const width = Math.max(1, weeks.length * STEP - CELL_GAP)
  const height = LABEL_TOP + 7 * STEP - CELL_GAP

  return (
    <section className={css.card}>
      <div className={css.cardHeader}>
        <h3>{t('usage.heatmap.title')}</h3>
        <div className={css.heatmapLegend} aria-hidden="true">
          <span>{t('usage.heatmap.less')}</span>
          {([0, 1, 2, 3, 4] as const).map(level => (
            <span key={level} className={css.legendSquare} data-level={level} />
          ))}
          <span>{t('usage.heatmap.more')}</span>
        </div>
      </div>

      {weeks.length === 0 ? (
        <p className={css.empty}>{t('usage.empty')}</p>
      ) : (
        <div className={css.heatmapScroll}>
          <svg
            className={css.heatmapSvg}
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={t('usage.heatmap.title')}
          >
            {weeks.map(week => (
              <g key={week.index} transform={`translate(${week.index * STEP}, 0)`}>
                {week.monthLabel !== null && (
                  <text className={css.heatmapMonth} x={0} y={11}>{week.monthLabel}</text>
                )}
                {week.cells.map((cell, row) => {
                  if (cell === null) return null
                  const level = heatmapLevel(cell.totalTokens, maxTokens)
                  const selected = selectedDay === cell.day
                  const label = t('usage.heatmap.cellLabel', {
                    day: cell.day,
                    tokens: formatTokens(cell.totalTokens),
                    cost: formatUsd(cell.costUsd),
                    sessions: cell.sessionCount,
                  })
                  return (
                    <rect
                      key={cell.day}
                      className={css.heatmapCell}
                      x={0}
                      y={LABEL_TOP + row * STEP}
                      width={CELL_SIZE}
                      height={CELL_SIZE}
                      rx={2}
                      data-level={level}
                      data-selected={selected ? 'true' : undefined}
                      role="button"
                      tabIndex={0}
                      aria-label={label}
                      aria-pressed={selected}
                      onClick={() => { setSelectedDay(prev => (prev === cell.day ? null : cell.day)) }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setSelectedDay(prev => (prev === cell.day ? null : cell.day))
                        }
                      }}
                    >
                      <title>{label}</title>
                    </rect>
                  )
                })}
              </g>
            ))}
          </svg>
        </div>
      )}

      {selectedDay !== null && (
        <div className={css.dayDrawer} aria-busy={dayLoading}>
          <div className={css.dayDrawerHeader}>
            <h4>{t('usage.dayDrawer.title', { day: selectedDay })}</h4>
            <button type="button" className={css.ghostButton} onClick={() => { setSelectedDay(null) }}>
              {t('usage.dayDrawer.close')}
            </button>
          </div>
          {dayLoading && dayResult?.day !== selectedDay && (
            <div className={css.inlineStatus} role="status">
              <StateDot state="ongoing" />
              <span>{t('insights.loading')}</span>
            </div>
          )}
          {dayError && (
            <div className={css.inlineNotice} role="alert">
              <span>{t('usage.dayDrawer.loadFailed')}</span>
              <button
                type="button"
                className={css.secondaryButton}
                onClick={() => { setDrawerRetry(value => value + 1) }}
              >
                {t('insights.retry')}
              </button>
            </div>
          )}
          {!dayError && dayResult !== null && dayResult.day === selectedDay && (
            dayResult.sessions.length === 0 ? (
              <p className={css.empty}>{t('usage.dayDrawer.empty')}</p>
            ) : (
              <div className={css.tableWrap}>
                <table className={css.table}>
                  <thead>
                    <tr>
                      <th>{t('usage.col.session')}</th>
                      <th className={css.num}>{t('usage.col.tokens')}</th>
                      <th className={css.num}>{t('usage.col.cacheHit')}</th>
                      <th className={css.num}>{t('usage.col.cost')}</th>
                      <th className={css.num}>{t('usage.col.requests')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dayResult.sessions.map(session => (
                      <tr key={session.sessionId}>
                        <td>
                          {openSession !== undefined ? (
                            <button
                              type="button"
                              className={css.linkButton}
                              onClick={() => { openSession(brandString<SessionId>(session.sessionId)) }}
                            >
                              <StateDot state={session.live ? 'ongoing' : 'idle'} />
                              <span className={css.truncate}>{session.title ?? session.sessionId}</span>
                            </button>
                          ) : (
                            <span className={css.sessionLabel}>
                              <StateDot state={session.live ? 'ongoing' : 'idle'} />
                              <span className={css.truncate}>{session.title ?? session.sessionId}</span>
                            </span>
                          )}
                        </td>
                        <td className={css.num}>{formatTokens(session.totalTokens)}</td>
                        <td className={css.num}>{formatPercent(session.cacheHitRate)}</td>
                        <td className={css.num}>{formatUsd(session.costUsd)}</td>
                        <td className={css.num}>{session.requests}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}
        </div>
      )}
    </section>
  )
}
