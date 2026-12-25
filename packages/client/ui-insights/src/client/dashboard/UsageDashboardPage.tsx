/** Global Sidebar Usage Insights page: KPIs, 52-week heatmap, daily trend, breakdowns, and editable pricing catalog. */

import { useCallback, useEffect, useId, useMemo, useState, type ReactElement } from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  InsightsDateRange, InsightsDaySessionsRequest, InsightsDaySessionsResult,
  InsightsOverviewRequest, InsightsOverviewResult, ModelPricingEntry,
  PricingCatalogListingOptions, UserPricingOverride,
} from '@deepseek-ai/dsh-session-insights/client'
import { SegmentedControl, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { StatsTranslate } from '../locales.ts'
import { formatMs, formatPercent, formatTokens, formatTps } from '../performance/stats-format.ts'
import { ActivityHeatmap } from './ActivityHeatmap.tsx'
import { DailyTrendChart } from './DailyTrendChart.tsx'
import { PricingCatalogPanel } from './PricingCatalogPanel.tsx'
import { formatUsd } from './chart-math.ts'
import css from './UsageDashboardPage.module.css'

/** Business callbacks injected into the global Usage Insights `main` panel. */
export interface UsageDashboardInjected {
  readonly loadOverview: (request: InsightsOverviewRequest, signal: AbortSignal) => Promise<InsightsOverviewResult>
  readonly loadDaySessions: (request: InsightsDaySessionsRequest, signal: AbortSignal) => Promise<InsightsDaySessionsResult>
  readonly loadPricingCatalog: (options?: PricingCatalogListingOptions) => Promise<readonly ModelPricingEntry[]>
  readonly savePricingOverrides: ((overrides: readonly UserPricingOverride[]) => Promise<void>) | undefined
  readonly openSession: ((sessionId: SessionId) => void) | undefined
}

/** Composed props of the global Usage Insights page. */
export type UsageDashboardPageProps =
  PropsRuntime<'main'>
  & PropsLocale<'ui-insights'>
  & InjectFace<UsageDashboardInjected>

type PresetRange = Extract<InsightsDateRange, string>
type DashboardSection = 'overview' | 'pricing'

const PRESET_RANGES: readonly PresetRange[] = ['7d', '30d', '90d', '365d', 'all']
const ALL_FILTER = '__all__'
const NO_WORKSPACE_FILTER = '__null__'

function isUnavailableError(reason: unknown): boolean {
  return reason instanceof Error
    && 'code' in reason
    && (reason.code === 'insights/unavailable' || reason.code === 'insights/sqlite-disabled')
}

function modelFilterKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}

function parseModelFilter(value: string): { readonly provider?: string; readonly model?: string } {
  if (value === ALL_FILTER) return {}
  const sep = value.indexOf('\u0000')
  return { provider: value.slice(0, sep), model: value.slice(sep + 1) }
}

function parseWorkspaceFilter(value: string): string | null | undefined {
  if (value === ALL_FILTER) return undefined
  if (value === NO_WORKSPACE_FILTER) return null
  return value
}

function sourceBadgeClass(kind: ModelPricingEntry['sourceKind']): string | undefined {
  if (kind === 'user-override') return `${css.badge} ${css.badgeOverride}`
  if (kind === 'official-verified') return `${css.badge} ${css.badgeVerified}`
  if (kind === 'unpriced') return `${css.badge} ${css.badgeWarn}`
  return css.badge
}

function OverviewBody({
  data, cwd, provider, model, refreshToken, loadDaySessions, openSession, onManagePricing, t,
}: {
  readonly data: InsightsOverviewResult
  readonly cwd: string | null | undefined
  readonly provider: string | undefined
  readonly model: string | undefined
  readonly refreshToken: number
  readonly loadDaySessions: UsageDashboardInjected['loadDaySessions']
  readonly openSession: UsageDashboardInjected['openSession']
  readonly onManagePricing: () => void
  readonly t: StatsTranslate
}): ReactElement {
  const { kpis } = data
  const totalRequests = kpis.pricedRequests + kpis.unpricedRequests

  return (
    <>
      <div className={css.kpiGrid}>
        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.tokens')}</div>
          <div className={css.kpiValue}>{formatTokens(kpis.totalTokens)}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.tokensDetail', {
              input: formatTokens(kpis.uncachedInputTokens),
              output: formatTokens(kpis.outputTokens),
              read: formatTokens(kpis.cacheReadTokens),
              write: formatTokens(kpis.cacheWriteTokens),
            })}
          </div>
        </div>

        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.cost')}</div>
          <div className={css.kpiValue}>{formatUsd(kpis.estimatedCostUsd)}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.costCoverage', { priced: kpis.pricedRequests, total: totalRequests })}
          </div>
          {kpis.unpricedRequests > 0 && (
            <>
              <div className={css.kpiWarn}>{t('usage.kpi.unpricedCount', { count: kpis.unpricedRequests })}</div>
              <button type="button" className={css.kpiAction} onClick={onManagePricing}>
                {t('usage.kpi.managePricing')}
              </button>
            </>
          )}
        </div>

        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.cacheHit')}</div>
          <div className={css.kpiValue}>{formatPercent(kpis.cacheHitRate)}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.cacheHitDetail', { requests: kpis.requestCount })}
          </div>
        </div>

        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.streak')}</div>
          <div className={css.kpiValue}>{t('usage.kpi.streakValue', { days: kpis.activeDays })}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.streakDetail', { current: kpis.currentStreak, longest: kpis.longestStreak })}
          </div>
        </div>

        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.sessions')}</div>
          <div className={css.kpiValue}>{kpis.sessionCount}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.sessionsDetail', { turns: kpis.turns, steps: kpis.steps })}
          </div>
        </div>

        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.speed')}</div>
          <div className={css.kpiValue}>{formatTps(kpis.avgTps)}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.speedDetail', { ttft: formatMs(kpis.avgTtftMs) })}
          </div>
        </div>

        <div className={css.kpiCard}>
          <div className={css.kpiLabel}>{t('usage.kpi.compactions')}</div>
          <div className={css.kpiValue}>{kpis.compactionCount}</div>
          <div className={css.kpiMeta}>
            {t('usage.kpi.compactionsDetail', {
              tokens: formatTokens(kpis.shadowedTokens),
              prunes: kpis.pruneCount,
            })}
          </div>
        </div>
      </div>

      <ActivityHeatmap
        points={data.heatmap}
        cwd={cwd}
        provider={provider}
        model={model}
        refreshToken={refreshToken}
        loadDaySessions={loadDaySessions}
        openSession={openSession}
        t={t}
      />

      <DailyTrendChart series={data.dailySeries} t={t} />

      <div className={css.twoCol}>
        <section className={css.card}>
          <div className={css.cardHeader}>
            <h3>{t('usage.byModel.title')}</h3>
          </div>
          {data.byModel.length === 0 ? (
            <p className={css.empty}>{t('usage.empty')}</p>
          ) : (
            <div className={css.tableWrap}>
              <table className={css.table}>
                <thead>
                  <tr>
                    <th>{t('usage.col.model')}</th>
                    <th className={css.num}>{t('usage.col.tokens')}</th>
                    <th className={css.num}>{t('usage.col.cacheHit')}</th>
                    <th className={css.num}>{t('usage.col.cost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.byModel.map(row => (
                    <tr key={`${row.provider}:${row.model}`}>
                      <td>
                        <div>{`${row.provider} / ${row.model}`}</div>
                        <div className={css.sourceMeta}>
                          <span className={sourceBadgeClass(row.sourceKind)}>
                            {t(`pricing.source.${row.sourceKind}`)}
                          </span>
                          {row.freshness === 'stale' && (
                            <span className={`${css.badge} ${css.badgeWarn}`}>{t('pricing.stale')}</span>
                          )}
                          {row.verifiedAt !== undefined && (
                            <span className={css.badge}>{t('pricing.verifiedAt', { date: row.verifiedAt })}</span>
                          )}
                          {row.sourceUrl !== undefined && (
                            <a
                              className={css.sourceLink}
                              href={row.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {t('pricing.sourceLink')}
                            </a>
                          )}
                        </div>
                        {row.upcomingChange !== undefined && (
                          <div className={css.alertNote}>
                            {t('pricing.upcomingChange', {
                              date: row.upcomingChange.effectiveFrom,
                              note: row.upcomingChange.note,
                            })}
                          </div>
                        )}
                      </td>
                      <td className={css.num}>{formatTokens(row.totalTokens)}</td>
                      <td className={css.num}>{formatPercent(row.cacheHitRate)}</td>
                      <td className={css.num}>{formatUsd(row.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className={css.card}>
          <div className={css.cardHeader}>
            <h3>{t('usage.byWorkspace.title')}</h3>
          </div>
          {data.byWorkspace.length === 0 ? (
            <p className={css.empty}>{t('usage.empty')}</p>
          ) : (
            <div className={css.tableWrap}>
              <table className={css.table}>
                <thead>
                  <tr>
                    <th>{t('usage.col.workspace')}</th>
                    <th className={css.num}>{t('usage.col.sessions')}</th>
                    <th className={css.num}>{t('usage.col.tokens')}</th>
                    <th className={css.num}>{t('usage.col.cost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.byWorkspace.map((row) => {
                    const label = row.cwd ?? t('usage.filter.noWorkspace')
                    return (
                      <tr key={row.cwd ?? NO_WORKSPACE_FILTER}>
                        <td><span className={css.truncate} title={label}>{label}</span></td>
                        <td className={css.num}>{row.sessionCount}</td>
                        <td className={css.num}>{formatTokens(row.totalTokens)}</td>
                        <td className={css.num}>{formatUsd(row.costUsd)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className={css.card}>
        <div className={css.cardHeader}>
          <h3>{t('usage.topSessions.title')}</h3>
        </div>
        {data.topSessions.length === 0 ? (
          <p className={css.empty}>{t('usage.empty')}</p>
        ) : (
          <div className={css.tableWrap}>
            <table className={css.table}>
              <thead>
                <tr>
                  <th>{t('usage.col.session')}</th>
                  <th className={css.num}>{t('usage.col.tokens')}</th>
                  <th className={css.num}>{t('usage.col.cacheHit')}</th>
                  <th className={css.num}>{t('usage.col.cost')}</th>
                  <th className={css.num}>{t('usage.col.turnsSteps')}</th>
                </tr>
              </thead>
              <tbody>
                {data.topSessions.map(session => (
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
                    <td className={css.num}>{t('fleet.turnsSteps', { turns: session.turns, steps: session.steps })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {data.extensions.filter(section => section.metrics.length > 0).map(section => (
        <section key={section.id} className={css.card}>
          <div className={css.cardHeader}>
            <h3>{section.title}</h3>
          </div>
          <div className={css.pills}>
            {section.metrics.map(metric => (
              <span
                key={metric.key}
                className={`${css.pill} ${css[metric.tone ?? 'neutral']}`}
                title={metric.detail}
              >
                {`${metric.label}: ${metric.value}`}
              </span>
            ))}
          </div>
        </section>
      ))}
    </>
  )
}

/**
 * Render the global Usage Insights panel in the main column, pairing cross-session analytics with the editable pricing catalog.
 * @param props - Remote loaders, Settings write callback, Workspace opener, access hook, and locale seat.
 * @returns global Usage Insights page element.
 */
export function UsageDashboardPage({
  loadOverview, loadDaySessions, loadPricingCatalog, savePricingOverrides, openSession, useRemoteAccess, t,
}: UsageDashboardPageProps): ReactElement {
  const [section, setSection] = useState<DashboardSection>('overview')
  const [range, setRange] = useState<PresetRange>('30d')
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(ALL_FILTER)
  const [modelFilter, setModelFilter] = useState<string>(ALL_FILTER)
  const [refreshToken, setRefreshToken] = useState(0)
  const [data, setData] = useState<InsightsOverviewResult | null>(null)
  const [knownWorkspaces, setKnownWorkspaces] = useState<readonly (string | null)[]>([])
  const [knownModels, setKnownModels] = useState<readonly { readonly provider: string; readonly model: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<'error' | 'unavailable' | null>(null)
  const tabsId = useId()

  const canEditPricing = useRemoteAccess('settings/update')
  const cwd = parseWorkspaceFilter(workspaceFilter)
  const { provider, model } = parseModelFilter(modelFilter)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const request: InsightsOverviewRequest = {
      range,
      ...(cwd === undefined ? {} : { cwd }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    }
    loadOverview(request, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setData(result)
      setLoading(false)
      setKnownWorkspaces((prev) => {
        const next = new Set<string | null>(prev)
        for (const row of result.byWorkspace) next.add(row.cwd)
        return [...next]
      })
      setKnownModels((prev) => {
        const map = new Map(prev.map(item => [modelFilterKey(item.provider, item.model), item]))
        for (const row of result.byModel) {
          map.set(modelFilterKey(row.provider, row.model), { provider: row.provider, model: row.model })
        }
        return [...map.values()]
      })
    }, (reason: unknown) => {
      if (controller.signal.aborted) return
      setError(isUnavailableError(reason) ? 'unavailable' : 'error')
      setLoading(false)
    })
    return () => { controller.abort() }
  }, [cwd, loadOverview, model, provider, range, refreshToken])

  const triggerRefresh = useCallback(() => {
    setRefreshToken(value => value + 1)
  }, [])

  const unpricedModels = useMemo(() => data?.kpis.unpricedModels ?? [], [data])

  return (
    <div className={css.page}>
      <div className={css.scroller}>
        <div className={css.container}>
          <header className={css.pageHeader}>
            <div className={css.pageHeading}>
              <h1 className={css.pageTitle}>{t('panel.usage')}</h1>
              <p className={css.pageSubtitle}>{t('usage.subtitle')}</p>
            </div>
            <div className={css.headerControls}>
              <SegmentedControl<DashboardSection>
                id={tabsId}
                label={t('usage.tabs.label')}
                value={section}
                options={[
                  { value: 'overview', label: t('usage.tab.overview') },
                  { value: 'pricing', label: t('usage.tab.pricing') },
                ]}
                onChange={setSection}
              />
              <button
                type="button"
                className={css.secondaryButton}
                disabled={loading}
                onClick={triggerRefresh}
              >
                {t('insights.refresh')}
              </button>
            </div>
          </header>

          {section === 'overview' && (
            <>
              <div className={css.filterBar}>
                <div className={css.rangeGroup} role="group" aria-label={t('usage.range.label')}>
                  {PRESET_RANGES.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      className={css.rangeButton}
                      data-active={range === preset ? 'true' : undefined}
                      aria-pressed={range === preset}
                      onClick={() => { setRange(preset) }}
                    >
                      {t(`usage.range.${preset}`)}
                    </button>
                  ))}
                </div>

                <select
                  className={css.filterSelect}
                  aria-label={t('usage.filter.workspace')}
                  value={workspaceFilter}
                  onChange={(event) => { setWorkspaceFilter(event.target.value) }}
                >
                  <option value={ALL_FILTER}>{t('usage.filter.allWorkspaces')}</option>
                  {knownWorkspaces.map(entry => (
                    <option
                      key={entry ?? NO_WORKSPACE_FILTER}
                      value={entry ?? NO_WORKSPACE_FILTER}
                    >
                      {entry ?? t('usage.filter.noWorkspace')}
                    </option>
                  ))}
                </select>

                <select
                  className={css.filterSelect}
                  aria-label={t('usage.filter.model')}
                  value={modelFilter}
                  onChange={(event) => { setModelFilter(event.target.value) }}
                >
                  <option value={ALL_FILTER}>{t('usage.filter.allModels')}</option>
                  {knownModels.map((entry) => {
                    const key = modelFilterKey(entry.provider, entry.model)
                    return (
                      <option key={key} value={key}>{`${entry.provider} / ${entry.model}`}</option>
                    )
                  })}
                </select>

                {loading && data !== null && (
                  <span className={css.mutedText} role="status">{t('insights.refreshing')}</span>
                )}
              </div>

              {loading && data === null && (
                <div className={css.loadingCenter} role="status">
                  <StateDot state="ongoing" />
                  <span>{t('insights.loading')}</span>
                </div>
              )}

              {error !== null && (
                <div className={css.notice} role="alert">
                  <span>{t(error === 'unavailable' ? 'usage.unavailable' : 'usage.loadFailed')}</span>
                  <button type="button" className={css.secondaryButton} onClick={triggerRefresh}>
                    {t('insights.retry')}
                  </button>
                </div>
              )}

              {data !== null && (
                <OverviewBody
                  data={data}
                  cwd={cwd}
                  provider={provider}
                  model={model}
                  refreshToken={refreshToken}
                  loadDaySessions={loadDaySessions}
                  openSession={openSession}
                  onManagePricing={() => { setSection('pricing') }}
                  t={t}
                />
              )}
            </>
          )}

          {section === 'pricing' && (
            <PricingCatalogPanel
              loadPricingCatalog={loadPricingCatalog}
              savePricingOverrides={savePricingOverrides}
              canEdit={canEditPricing}
              unpricedModels={unpricedModels}
              onPricingChanged={triggerRefresh}
              t={t}
            />
          )}
        </div>
      </div>
    </div>
  )
}
