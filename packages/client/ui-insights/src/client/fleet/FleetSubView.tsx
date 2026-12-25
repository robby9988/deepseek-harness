/** Recursive Session lineage with rolled-up token, cache, cost, and activity figures. */

import type { ReactElement } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FleetAgentNode, FleetLineageResult } from '@deepseek-ai/dsh-session-insights/client'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StatsTranslate } from '../locales.ts'
import { DASH, formatPercent, formatTokens } from '../performance/stats-format.ts'
import { useInsightsResource, type InsightsResourceError } from '../use-insights-resource.ts'
import css from './FleetSubView.module.css'

/** Remote and Workspace-navigation inputs for the Fleet sub-view. */
export interface FleetSubViewProps {
  readonly sessionId: SessionId
  readonly loadFleet: ((sessionId: SessionId, signal: AbortSignal) => Promise<FleetLineageResult>) | undefined
  readonly openSession: ((sessionId: SessionId) => void) | undefined
  readonly t: StatsTranslate
}

function totalTokens(node: FleetAgentNode): number {
  const usage = node.tokenUsage
  return usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

function formatCost(value: number | null): string {
  return value === null ? DASH : `$${value.toFixed(4)}`
}

function FleetNodeCard({ node, openSession, t }: {
  readonly node: FleetAgentNode
  readonly openSession: FleetSubViewProps['openSession']
  readonly t: StatsTranslate
}): ReactElement {
  const occupied = node.contextPressure.projectedTokens ?? node.contextPressure.pressureTokens
  const occupancy = node.contextPressure.occupancyPercent !== null
    ? Math.round(node.contextPressure.occupancyPercent * 10) / 10
    : occupied !== null && node.contextPressure.contextWindow !== null && node.contextPressure.contextWindow > 0
      ? Math.round(occupied / node.contextPressure.contextWindow * 1000) / 10
      : 0
  const usage = node.tokenUsage
  const body = (
    <>
      <div className={css.nodeHeading}>
        <StateDot state={node.live ? 'ongoing' : 'idle'} />
        <span className={css.nodeTitle}>{node.title ?? node.sessionId}</span>
        {node.isTarget && <span className={css.current}>{t('fleet.current')}</span>}
      </div>
      {node.cwd !== null && <div className={css.cwd} title={node.cwd}>{node.cwd}</div>}
      <div className={css.nodeOccupancy}>
        <div className={css.miniTrack} aria-hidden>
          <div className={css.miniFill} style={{ width: `${Math.min(100, occupancy)}%` }} />
        </div>
        <span>{t('fleet.occupancy', { percent: occupancy })}</span>
      </div>
      <div className={css.nodeMetrics}>
        <span>{t('fleet.tokens', { count: formatTokens(totalTokens(node)) })}</span>
        <span>{t('fleet.cache', { percent: formatPercent(node.cacheHitRate) })}</span>
        <span>{t('fleet.turnsSteps', { turns: node.stats.turns, steps: node.stats.steps })}</span>
        <span>{formatCost(node.costSummary.totalUsd)}</span>
      </div>
      <span className={css.usageDetail}>
        {t('fleet.tokenBreakdown', {
          input: formatTokens(usage.uncachedInputTokens),
          output: formatTokens(usage.outputTokens),
          read: formatTokens(usage.cacheReadTokens),
          write: formatTokens(usage.cacheWriteTokens),
        })}
      </span>
    </>
  )
  if (!node.isTarget && openSession !== undefined) {
    return <button type="button" className={css.nodeButton} onClick={() => { openSession(brandString<SessionId>(node.sessionId)) }}>{body}</button>
  }
  return <div className={css.nodeButton} data-current={node.isTarget || undefined}>{body}</div>
}

function FleetTree({ node, openSession, t }: {
  readonly node: FleetAgentNode
  readonly openSession: FleetSubViewProps['openSession']
  readonly t: StatsTranslate
}): ReactElement {
  return (
    <li className={css.treeItem}>
      <FleetNodeCard node={node} openSession={openSession} t={t} />
      {node.children.length > 0 && (
        <ul className={css.children}>
          {node.children.map(child => <FleetTree key={child.sessionId} node={child} openSession={openSession} t={t} />)}
        </ul>
      )}
    </li>
  )
}

function ResourceNotice({ error, onRetry, t }: {
  readonly error: InsightsResourceError
  readonly onRetry: () => void
  readonly t: StatsTranslate
}): ReactElement {
  return (
    <div className={css.notice} role="alert">
      <span>{t(error === 'unavailable' ? 'fleet.unavailable' : 'fleet.loadFailed')}</span>
      <button type="button" onClick={onRetry}>{t('insights.retry')}</button>
    </div>
  )
}

/**
 * Render the target Session's ancestors and recursive descendant fleet.
 * @param props - Session identity, Remote loader, Workspace opener, and locale seat.
 * @returns rollup figures and the interactive agent tree.
 */
export function FleetSubView({ sessionId, loadFleet, openSession, t }: FleetSubViewProps): ReactElement {
  const { data, error, loading, refresh } = useInsightsResource(sessionId, loadFleet)
  return (
    <div className={css.root}>
      <div className={css.toolbar}>
        <h2>{t('insights.fleet')}</h2>
        {loading && data !== null && <span role="status">{t('insights.refreshing')}</span>}
        <button type="button" onClick={refresh} disabled={loading}>{t('insights.refresh')}</button>
      </div>
      {loading && data === null && (
        <div className={css.loading} role="status"><StateDot state="ongoing" />{t('insights.loading')}</div>
      )}
      {error !== null && <ResourceNotice error={error} onRetry={refresh} t={t} />}
      {data !== null && (
        <div className={css.content} aria-busy={loading}>
          <dl className={css.kpis}>
            <div><dt>{t('fleet.agents')}</dt><dd>{t('fleet.agentCount', { live: data.rollup.liveCount, total: data.rollup.agentCount })}</dd></div>
            <div>
              <dt>{t('fleet.totalTokens')}</dt>
              <dd title={t('fleet.tokenBreakdown', {
                input: formatTokens(data.rollup.tokens.uncachedInputTokens),
                output: formatTokens(data.rollup.tokens.outputTokens),
                read: formatTokens(data.rollup.tokens.cacheReadTokens),
                write: formatTokens(data.rollup.tokens.cacheWriteTokens),
              })}>{formatTokens(data.rollup.tokens.totalTokens)}</dd>
            </div>
            <div><dt>{t('fleet.cacheHit')}</dt><dd>{formatPercent(data.rollup.tokens.cacheHitRate)}</dd></div>
            <div>
              <dt>{t('fleet.estimatedCost')}</dt>
              <dd>{formatCost(data.rollup.estimatedCostUsd)}</dd>
              {data.rollup.unpricedRequests > 0 && <dd className={css.unpriced}>{t('fleet.unpriced', { count: data.rollup.unpricedRequests })}</dd>}
            </div>
            <div><dt>{t('fleet.activity')}</dt><dd>{t('fleet.turnsSteps', { turns: data.rollup.turns, steps: data.rollup.steps })}</dd></div>
          </dl>
          <section className={css.tree}>
            <h3>{t('fleet.tree')}</h3>
            <ul className={css.treeRoot}><FleetTree node={data.root} openSession={openSession} t={t} /></ul>
          </section>
        </div>
      )}
    </div>
  )
}
