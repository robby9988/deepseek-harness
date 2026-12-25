/** Session context occupancy, heuristic composition, and largest-item inspection. */

import type { ReactElement } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  ContextInspectionResult, ContextSurfaceItem, InsightsExtensionSection,
} from '@deepseek-ai/dsh-session-insights/client'
import type { ConvViewOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StatsTranslate } from '../locales.ts'
import { formatPercent, formatTokens } from '../performance/stats-format.ts'
import { useInsightsResource, type InsightsResourceError } from '../use-insights-resource.ts'
import css from './ContextSubView.module.css'

/** Remote and navigation inputs for the Context sub-view. */
export interface ContextSubViewProps {
  readonly sessionId: SessionId
  readonly loadContext: ((sessionId: SessionId, signal: AbortSignal) => Promise<ContextInspectionResult>) | undefined
  readonly inspectCall: ConvViewOwnerProps['inspectCall']
  readonly inspectRequest: ConvViewOwnerProps['inspectRequest']
  readonly t: StatsTranslate
}

const DONUT_RADIUS = 45
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS

function ResourceNotice({ error, onRetry, t }: {
  readonly error: InsightsResourceError
  readonly onRetry: () => void
  readonly t: StatsTranslate
}): ReactElement {
  return (
    <div className={css.notice} role="alert">
      <span>{t(error === 'unavailable' ? 'context.unavailable' : 'context.loadFailed')}</span>
      <button type="button" onClick={onRetry}>{t('insights.retry')}</button>
    </div>
  )
}

function LargestItem({ item, inspectCall, inspectRequest, t }: {
  readonly item: ContextSurfaceItem
  readonly inspectCall: ConvViewOwnerProps['inspectCall']
  readonly inspectRequest: ConvViewOwnerProps['inspectRequest']
  readonly t: StatsTranslate
}): ReactElement {
  const { callId, turn, step } = item
  const open = callId !== null && inspectCall !== undefined
    ? () => { inspectCall(callId) }
    : turn !== null && step !== null && inspectRequest !== undefined
      ? () => { inspectRequest(turn, step) }
      : undefined
  return (
    <li className={css.item}>
      <div className={css.itemHeading}>
        <span className={css.tag}>{item.kind}</span>
        <span className={css.itemTitle}>{item.label ?? item.role}</span>
        <span className={css.metric}>#{item.seq}</span>
        {turn !== null && step !== null && <span className={css.metric}>{t('context.turnStep', { turn, step })}</span>}
        <span className={css.metric}>{t('context.chars', { count: formatTokens(item.chars) })}</span>
        <span className={css.metric}>{t('context.tokens', { count: formatTokens(item.estimatedTokens) })}</span>
        {open !== undefined && <button type="button" className={css.jump} onClick={open}>{t('context.jump')}</button>}
      </div>
      <div className={css.preview} title={item.preview}>{item.preview}</div>
    </li>
  )
}

function ExtensionSection({ section }: { readonly section: InsightsExtensionSection }): ReactElement {
  return (
    <section className={css.section}>
      <h3>{section.title}</h3>
      <div className={css.pills}>
        {section.metrics.map(metric => (
          <span key={metric.key} className={`${css.pill} ${css[metric.tone ?? 'neutral']}`} title={metric.detail}>{metric.label}: {metric.value}</span>
        ))}
      </div>
    </section>
  )
}

/**
 * Render one Session's provider-anchored pressure and inspected request surfaces.
 * @param props - Session identity, Remote loader, inspection actions, and locale seat.
 * @returns context sections or the corresponding loading and failure state.
 */
export function ContextSubView({ sessionId, loadContext, inspectCall, inspectRequest, t }: ContextSubViewProps): ReactElement {
  const { data, error, loading, refresh } = useInsightsResource(sessionId, loadContext)
  const pressure = data?.pressure
  const occupied = pressure === undefined ? null : pressure.projectedTokens ?? pressure.pressureTokens
  const occupancy = pressure === undefined
    ? 0
    : pressure.occupancyPercent !== null
      ? Math.round(pressure.occupancyPercent * 10) / 10
      : occupied !== null && pressure.contextWindow !== null && pressure.contextWindow > 0
        ? Math.round(occupied / pressure.contextWindow * 1000) / 10
        : 0
  const breakdown = data?.breakdown
  const composition = breakdown === undefined ? [] : [
    { key: 'system', label: 'context.system', tokens: breakdown.systemTokens, color: css.system },
    { key: 'tools', label: 'context.tools', tokens: breakdown.toolsTokens, color: css.tools },
    { key: 'messages', label: 'context.messages', tokens: breakdown.messageTokens, color: css.messages },
  ] as const
  const compositionTotal = composition.reduce((sum, item) => sum + item.tokens, 0)
  let donutOffset = 0

  return (
    <div className={css.root}>
      <div className={css.toolbar}>
        <h2>{t('insights.context')}</h2>
        {loading && data !== null && <span className={css.refreshing} role="status">{t('insights.refreshing')}</span>}
        <button type="button" onClick={refresh} disabled={loading}>{t('insights.refresh')}</button>
      </div>
      {loading && data === null && (
        <div className={css.loading} role="status"><StateDot state="ongoing" />{t('insights.loading')}</div>
      )}
      {error !== null && <ResourceNotice error={error} onRetry={refresh} t={t} />}
      {data !== null && pressure !== undefined && breakdown !== undefined && (
        <div className={css.content} aria-busy={loading}>
          <section className={css.summary}>
            <div className={css.summaryHeading}>
              <h3>{t('context.occupancy')}</h3>
              {(data.provider !== null || data.model !== null) && (
                <span className={css.route}>{[data.provider, data.model].filter(value => value !== null).join(' / ')}</span>
              )}
            </div>
            <div className={css.pressureReading}>
              <span>{t('context.occupancyValue', { percent: occupancy })}</span>
              <span>{t('context.pressureDetail', {
                pressure: formatTokens(pressure.pressureTokens),
                projected: formatTokens(pressure.projectedTokens),
                capacity: formatTokens(pressure.contextWindow),
              })}</span>
            </div>
            <div
              className={css.pressureTrack}
              role="meter"
              aria-label={t('context.occupancy')}
              aria-valuenow={occupancy}
              aria-valuemin={0}
              aria-valuemax={100}
              title={t('context.pressureDetail', {
                pressure: formatTokens(pressure.pressureTokens),
                projected: formatTokens(pressure.projectedTokens),
                capacity: formatTokens(pressure.contextWindow),
              })}
            >
              <div className={css.pressureFill} style={{ width: `${Math.min(100, occupancy)}%` }} />
            </div>
            <div className={css.composition}>
              <svg className={css.donut} viewBox="0 0 120 120" role="img" aria-label={t('context.composition')}>
                <circle className={css.donutTrack} cx="60" cy="60" r={DONUT_RADIUS} />
                {composition.map((item) => {
                  const share = compositionTotal === 0 ? 0 : item.tokens / compositionTotal
                  const offset = donutOffset
                  donutOffset += share * DONUT_CIRCUMFERENCE
                  return (
                    <circle
                      key={item.key}
                      className={`${css.donutSegment} ${item.color}`}
                      cx="60"
                      cy="60"
                      r={DONUT_RADIUS}
                      strokeDasharray={`${share * DONUT_CIRCUMFERENCE} ${DONUT_CIRCUMFERENCE}`}
                      strokeDashoffset={-offset}
                    />
                  )
                })}
              </svg>
              <div className={css.legend}>
                <div className={css.heuristic}>{t('context.heuristic')}</div>
                {composition.map(item => (
                  <div key={item.key} className={css.legendRow}>
                    <span className={`${css.swatch} ${item.color}`} />
                    <span>{t(item.label)}</span>
                    <span>{t('context.compositionShare', {
                      tokens: formatTokens(item.tokens),
                      percent: formatPercent(compositionTotal === 0 ? 0 : item.tokens / compositionTotal),
                    })}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <section className={css.section}>
            <h3>{t('context.largestItems')}</h3>
            {data.largestItems.length === 0 ? <p className={css.empty}>{t('context.empty')}</p> : (
              <ul className={css.items}>
                {data.largestItems.map(item => (
                  <LargestItem key={item.seq} item={item} inspectCall={inspectCall} inspectRequest={inspectRequest} t={t} />
                ))}
              </ul>
            )}
          </section>

          <details className={css.section}>
            <summary>{t('context.systemSections')}<span className={css.count}>{data.systemSections.length}</span></summary>
            {data.systemSections.length === 0 ? <p className={css.empty}>{t('context.empty')}</p> : data.systemSections.map((item, index) => (
              <div key={`${item.seq}:${item.source ?? 'unnamed'}:${index}`} className={css.disclosureRow}>
                <div className={css.itemHeading}>
                  <span>{item.source ?? t('context.unnamed')}</span>
                  <span className={css.metric}>#{item.seq}</span>
                  <span className={css.metric}>{t('context.chars', { count: formatTokens(item.chars) })}</span>
                  <span className={css.metric}>{t('context.tokens', { count: formatTokens(item.estimatedTokens) })}</span>
                </div>
                <div className={css.preview} title={item.preview}>{item.preview}</div>
              </div>
            ))}
          </details>

          <details className={css.section}>
            <summary>{t('context.toolSchemas')}<span className={css.count}>{data.tools.length}</span></summary>
            {data.tools.length === 0 ? <p className={css.empty}>{t('context.empty')}</p> : (
              <ul className={css.toolList}>
                {data.tools.map(item => (
                  <li key={item.name}><span>{item.name}</span><span>{t('context.tokens', { count: formatTokens(item.estimatedTokens) })}</span></li>
                ))}
              </ul>
            )}
          </details>

          <section className={css.section}>
            <h3>{t('context.compactions')}</h3>
            {data.compactions.length === 0 ? <p className={css.empty}>{t('context.empty')}</p> : (
              <ul className={css.items}>
                {data.compactions.map(item => (
                  <li key={item.seq} className={css.compaction}>
                    <span className={css.tag}>{item.kind}</span>
                    <span>#{item.seq}</span>
                    <span>{t('context.shadowed', { count: formatTokens(item.shadowedTokens) })}</span>
                    <span>{t('context.summaryChars', { count: formatTokens(item.summaryChars) })}</span>
                    {(item.provider !== null || item.model !== null) && <span>{[item.provider, item.model].filter(value => value !== null).join(' / ')}</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {data.extensions.filter(section => section.metrics.length > 0).map(section => (
            <ExtensionSection key={section.id} section={section} />
          ))}
        </div>
      )}
    </div>
  )
}
