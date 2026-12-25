/** Skills tab UI on the Plugins page: read-only multi-source discovery, 4-tab audit inspection, and managed skill lifecycle. */

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import {
  Button, Checkbox, IconCheckCircleFillRegular, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular, IconLayersOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSearchOutlineRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, Input, MarkdownText, Menu,
  MenuItemButton, Modal, SegmentedTabs, StateDot, Switch, Tag, Tooltip, fileSizeText, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  InstalledSkillEntry, SkillCatalogBudget, SkillFileDiff, SkillFilePreview, SkillGovernanceRecommendation,
  SkillMarketInspection, SkillMarketSourceKind, SkillMarketSourceSummary, SkillScope, SkillUsageStats,
} from '@deepseek-ai/dsh-api-remotes/client'
import {
  skillKey, type InstalledDetailState, type SkillDetailTab, type SkillInspectionState, type SkillListingState,
  type SkillMarketFace, type SkillMarketNotice, type SkillMarketState, type SkillSourceFailure,
} from './skill-store.ts'
import css from './SkillMarketSection.module.css'

/** Props of the Skills tab registered on `plugins.tab`. */
export type SkillMarketSectionProps = PropsRuntime<'plugins.tab'> & PropsLocale<'skillMarket'> & InjectFace<SkillMarketFace>

type Translate = SkillMarketSectionProps['t']

/** The injected actions, without the reactive sources the renderer binds as hooks. */
type SkillMarketActions = Omit<SkillMarketFace, 'hooks'>

type SkillAuditReport = SkillMarketInspection['audit']
type SkillAuditFinding = SkillAuditReport['findings'][number]
type SkillAuditRiskLevel = SkillAuditReport['riskLevel']
type SkillAuditSeverity = SkillAuditFinding['severity']

const SEARCH_DEBOUNCE_MS = 250

const SOURCE_KINDS: readonly { readonly value: SkillMarketSourceKind; readonly labelKey: 'kindSkillsSh' | 'kindGithub' | 'kindWellKnown' | 'kindDshIndex' }[] = [
  { value: 'skills-sh', labelKey: 'kindSkillsSh' },
  { value: 'github', labelKey: 'kindGithub' },
  { value: 'well-known', labelKey: 'kindWellKnown' },
  { value: 'dsh-index', labelKey: 'kindDshIndex' },
]

function scopeLabelKey(scope: SkillScope): 'scopeUser' | 'scopeWorkspace' | 'scopeSession' {
  if (scope === 'workspace') return 'scopeWorkspace'
  if (scope === 'session') return 'scopeSession'
  return 'scopeUser'
}

function riskTone(level: SkillAuditRiskLevel | SkillAuditSeverity): TagTone {
  switch (level) {
    case 'clean': return 'success'
    case 'info': return 'info'
    case 'warn': return 'warning'
    case 'high': return 'warning'
    case 'blocked': return 'danger'
  }
}

function riskLabelKey(level: SkillAuditRiskLevel | SkillAuditSeverity): 'auditClean' | 'auditInfo' | 'auditWarn' | 'auditHigh' | 'auditBlocked' {
  switch (level) {
    case 'clean': return 'auditClean'
    case 'info': return 'auditInfo'
    case 'warn': return 'auditWarn'
    case 'high': return 'auditHigh'
    case 'blocked': return 'auditBlocked'
  }
}

function sourceFailureKey(failure: SkillSourceFailure): 'sourceErrorInvalid' | 'sourceErrorBlocked' | 'sourceErrorUnavailable' | 'sourceErrorFailed' {
  switch (failure) {
    case 'invalid': return 'sourceErrorInvalid'
    case 'blocked': return 'sourceErrorBlocked'
    case 'unavailable': return 'sourceErrorUnavailable'
    case 'failed': return 'sourceErrorFailed'
  }
}

function diffStatusMeta(status: SkillFileDiff['status']): { readonly tone: TagTone; readonly key: 'diffAdded' | 'diffModified' | 'diffRemoved' | 'diffEqual' } {
  switch (status) {
    case 'added': return { tone: 'success', key: 'diffAdded' }
    case 'modified': return { tone: 'warning', key: 'diffModified' }
    case 'removed': return { tone: 'danger', key: 'diffRemoved' }
    case 'unchanged': return { tone: 'neutral', key: 'diffEqual' }
  }
}

function sourceDisplayTitle(source: SkillMarketSourceSummary): string {
  return source.title ?? source.id
}

function budgetStatusMeta(status: SkillCatalogBudget['status']): {
  readonly tone: TagTone
  readonly labelKey: 'budgetHealthy' | 'budgetElevated' | 'budgetOverBudget'
  readonly fillClass: string
} {
  switch (status) {
    case 'healthy': return { tone: 'success', labelKey: 'budgetHealthy', fillClass: css.meterFillHealthy as string }
    case 'elevated': return { tone: 'warning', labelKey: 'budgetElevated', fillClass: css.meterFillElevated as string }
    case 'over-budget': return { tone: 'danger', labelKey: 'budgetOverBudget', fillClass: css.meterFillOverBudget as string }
  }
}

function usageMetaText(usage: Readonly<Record<string, SkillUsageStats>>, name: string, t: Translate): string {
  const stats = usage[name]
  return stats !== undefined && stats.totalCount > 0
    ? t('usageHitCount', { count: String(stats.totalCount) })
    : t('usageNeverTriggered')
}

function CatalogBudgetBar({ budget, t }: {
  readonly budget: SkillCatalogBudget
  readonly t: Translate
}): ReactNode {
  const meta = budgetStatusMeta(budget.status)
  const percent = Math.min(100, Math.round(budget.ratio * 100))
  return (
    <section className={css.budgetBar} data-skill-budget-bar={budget.status}>
      <div className={css.budgetHead}>
        <div className={css.titleRow}>
          <h4 className={css.governanceTitle}>{t('budgetTitle')}</h4>
          <Tag tone={meta.tone}>{t(meta.labelKey)}</Tag>
        </div>
        <div className={css.budgetStats}>
          <span>{t('budgetActiveCount', { count: String(budget.activeModelSkillCount) })}</span>
          <span>{t('budgetTokenUsage', { used: String(budget.estimatedTokens), limit: String(budget.budgetTokens) })}</span>
        </div>
      </div>
      <div
        className={css.meterTrack}
        role="progressbar"
        aria-label={t('budgetTitle')}
        aria-valuemin={0}
        aria-valuemax={budget.budgetTokens}
        aria-valuenow={budget.estimatedTokens}
      >
        <div className={meta.fillClass} style={{ width: `${String(percent)}%` }} />
      </div>
    </section>
  )
}

function GovernancePanel({ recommendations, busyIds, t, onApply }: {
  readonly recommendations: readonly SkillGovernanceRecommendation[]
  readonly busyIds: readonly string[]
  readonly t: Translate
  readonly onApply: SkillMarketActions['applyRecommendation']
}): ReactNode {
  const [expanded, setExpanded] = useState(true)
  return (
    <section className={css.governancePanel} data-skill-governance-panel>
      <div className={css.governanceHead}>
        <h4 className={css.governanceTitle}>{t('governanceTitle', { count: String(recommendations.length) })}</h4>
        <Button variant="ghost" size="sm" onClick={() => { setExpanded(open => !open) }}>
          {t(expanded ? 'governanceCollapse' : 'governanceExpand')}
        </Button>
      </div>
      {!expanded ? null : (
        <ul className={css.governanceList}>
          {recommendations.map((rec) => {
            const busy = busyIds.includes(rec.id)
            const badge = rec.kind === 'demote-stale'
              ? { tone: 'warning' as const, text: t('governanceStaleBadge') }
              : rec.kind === 'resolve-overlap'
                ? { tone: 'warning' as const, text: t('governanceOverlapBadge', { pct: String(Math.round((rec.similarity ?? 0) * 100)) }) }
                : { tone: 'info' as const, text: t('governanceShadowBadge') }
            const detail = rec.kind === 'demote-stale'
              ? t('governanceStaleDetail', { days: String(rec.daysUnused ?? 0) })
              : rec.kind === 'resolve-overlap'
                ? t('governanceOverlapDetail', { other: rec.relatedSkillName ?? '', terms: (rec.sharedTerms ?? []).join(', ') })
                : t('governanceShadowDetail', { scopes: (rec.scopes ?? []).join(' / ') })
            return (
              <li key={rec.id} className={css.governanceRow} data-governance-rec={rec.kind}>
                <div className={css.main}>
                  <div className={css.titleRow}>
                    <span className={css.strong}>{rec.skillName}</span>
                    <Tag tone={badge.tone}>{badge.text}</Tag>
                  </div>
                  <p className={css.meta}>{detail}</p>
                </div>
                <div className={css.governanceActions}>
                  {rec.kind === 'resolve-shadow' ? null : (
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => { onApply(rec, 'demote-to-manual') }}>
                      {t('governanceDemoteAction')}
                    </Button>
                  )}
                  {rec.kind === 'resolve-overlap' ? null : (
                    <Button variant="outline" size="sm" disabled={busy} onClick={() => { onApply(rec, 'disable') }}>
                      {t('governanceDisableAction')}
                    </Button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function NoticeBanner({ notice, t, onDismiss }: {
  readonly notice: SkillMarketNotice
  readonly t: Translate
  readonly onDismiss: () => void
}): ReactNode {
  const isError = notice.kind === 'error'
  const text = notice.kind === 'installed'
    ? t('installedNotice', { name: notice.name })
    : notice.kind === 'rolled-back'
      ? t('rolledBackNotice', { name: notice.name, snapshot: notice.snapshot })
      : notice.kind === 'uninstalled'
        ? t('uninstalledNotice', { name: notice.name })
        : notice.kind === 'governance-applied'
          ? t(notice.mode === 'demote-to-manual' ? 'governanceAppliedDemote' : 'governanceAppliedDisable', { name: notice.name })
          : t('actionFailed', { reason: notice.reason })
  return (
    <div className={isError ? css.dangerNotice : css.successNotice} role="status" data-skill-notice={notice.kind}>
      <div className={css.noticeMain}>
        {isError
          ? <IconWarningOutlineRegular size={14} className={css.noticeIcon} aria-hidden="true" />
          : <IconCheckCircleFillRegular size={14} className={css.noticeIcon} aria-hidden="true" />}
        <span>{text}</span>
      </div>
      <Button variant="ghost" size="sm" aria-label={t('close')} icon={<IconCloseOutlineRegular size={12} />} onClick={onDismiss} />
    </div>
  )
}

function AuditFindingsView({ audit, t, onJumpToFile }: {
  readonly audit: SkillAuditReport
  readonly t: Translate
  readonly onJumpToFile?: (path: string) => void
}): ReactNode {
  return (
    <div className={css.detail} data-skill-audit-report={audit.riskLevel}>
      <div className={css.titleRow}>
        <Tag tone={riskTone(audit.riskLevel)}>{t(riskLabelKey(audit.riskLevel))}</Tag>
        <Tag tone="neutral">{t('auditCompanionScripts', { count: String(audit.companionScripts.length) })}</Tag>
        {audit.blockedBinaries.length > 0
          ? <Tag tone="danger">{t('auditBlockedBinaries', { count: String(audit.blockedBinaries.length) })}</Tag>
          : null}
        <Tag tone="outline">{t('auditFindings', { count: String(audit.findings.length) })}</Tag>
      </div>
      <dl className={css.facts}>
        <div>
          <dt>{t('auditDigest')}</dt>
          <dd className={css.mono}>{audit.digest}</dd>
        </div>
      </dl>
      {audit.findings.length === 0
        ? <p className={css.meta}>{t('auditNoFindings')}</p>
        : (
          <ul className={css.findingList}>
            {audit.findings.map((finding: SkillAuditFinding, index) => (
              <li key={`${finding.ruleId}:${finding.file}:${String(finding.line)}:${String(index)}`} className={css.findingRow}>
                <div className={css.findingHead}>
                  <div className={css.findingMeta}>
                    <Tag tone={riskTone(finding.severity)}>{t(riskLabelKey(finding.severity))}</Tag>
                    <span className={css.mono}>{finding.ruleId}</span>
                    <span className={css.mono}>{finding.file}</span>
                    <span>{t('auditLine', { line: String(finding.line) })}</span>
                  </div>
                  {onJumpToFile === undefined ? null : (
                    <Button variant="ghost" size="sm" onClick={() => { onJumpToFile(finding.file) }}>{t('jumpToFile')}</Button>
                  )}
                </div>
                <p className={css.noticeText}>{finding.summary}</p>
                {finding.excerpt === '' ? null : <pre className={css.excerpt}>{finding.excerpt}</pre>}
              </li>
            ))}
          </ul>
        )}
    </div>
  )
}

function FilesSplitView({ files, selectedFile, companionScripts, blockedBinaries, t, onSelect }: {
  readonly files: readonly SkillFilePreview[]
  readonly selectedFile: string | null
  readonly companionScripts: readonly string[]
  readonly blockedBinaries: readonly string[]
  readonly t: Translate
  readonly onSelect: (path: string) => void
}): ReactNode {
  const active = files.find(file => file.path === selectedFile) ?? files[0] ?? null
  return (
    <div className={css.filesLayout} data-skill-files>
      <ul className={css.fileList} aria-label={t('filesListLabel')}>
        {files.map(file => (
          <li key={file.path}>
            <button
              type="button"
              className={css.fileButton}
              data-selected={active?.path === file.path}
              onClick={() => { onSelect(file.path) }}
            >
              <span className={css.fileName}>{file.path}</span>
              {blockedBinaries.includes(file.path)
                ? <Tag tone="danger">{t('auditBlocked')}</Tag>
                : companionScripts.includes(file.path)
                  ? <Tag tone="warning">{t('auditWarn')}</Tag>
                  : null}
            </button>
          </li>
        ))}
      </ul>
      <div>
        {active === null ? null : (
          <div className={css.detail}>
            <p className={css.meta}>{active.path} · {fileSizeText(active.size)}</p>
            {active.binary
              ? <p className={css.meta}>{t('fileBinaryMarker')}</p>
              : (
                <>
                  {active.truncated ? <p className={css.meta}>{t('fileTruncatedNotice')}</p> : null}
                  <pre className={css.codeView}>{active.content ?? ''}</pre>
                </>
              )}
          </div>
        )}
      </div>
    </div>
  )
}

function InspectDetailView({ inspection, installed, t, face }: {
  readonly inspection: SkillInspectionState
  readonly installed: readonly InstalledSkillEntry[]
  readonly t: Translate
  readonly face: SkillMarketActions
}): ReactNode {
  const tabsId = useId()
  const markdownLabels = useMemo(() => ({
    code: {
      copyLabel: t('copy'),
      copiedLabel: t('copied'),
      toolbarLabels: { codeLabel: t('codeBlockTitle'), wrapLabel: t('codeBlockWrap'), unwrapLabel: t('codeBlockUnwrap') },
    },
    footnotes: t('footnotes'),
  }), [t])

  const value = inspection.value
  const audit = value?.audit
  const skillMarkdown = value?.files.find(file => file.path === 'SKILL.md')?.content ?? ''
  const skillName = value?.entry.name ?? inspection.entry.name
  const matchingInstalled = installed.find(item => item.name === skillName && item.scope === inspection.scope)
  const needsWorkspacePath = inspection.scope === 'workspace' && inspection.workspacePath.trim() === ''
  const installDisabled = inspection.installing || audit === undefined || audit.blocked || needsWorkspacePath

  return (
    <div className={css.detail} data-skill-inspect={inspection.entry.id}>
      <button type="button" className={css.crumb} onClick={face.closeInspect}>
        <IconChevronLeftOutlineRegular size={14} aria-hidden="true" />
        <span>{t('backToList')}</span>
      </button>

      <div className={css.detailHead}>
        <div className={css.main}>
          <div className={css.titleRow}>
            <h3 className={css.detailTitle}>{value?.entry.name ?? inspection.entry.name}</h3>
            {audit === undefined ? null : <Tag tone={riskTone(audit.riskLevel)}>{t(riskLabelKey(audit.riskLevel))}</Tag>}
            {value === null || value.packGuides.length === 0 ? null : (
              <Tag tone="info">{t('skillPackBadge', { count: String(value.packGuides.length) })}</Tag>
            )}
            {matchingInstalled === undefined ? null : <Tag tone="info">{t(scopeLabelKey(matchingInstalled.scope))}</Tag>}
          </div>
          {(value?.entry.description ?? inspection.entry.description) === undefined
            ? null
            : <p className={css.description}>{value?.entry.description ?? inspection.entry.description}</p>}
          {value === null
            ? null
            : <p className={css.meta}>{t('fileCountMeta', { count: String(value.files.length), size: fileSizeText(value.totalBytes) })}</p>}
        </div>
        <div className={css.detailActions}>
          <Button variant="outline" size="sm" icon={<IconRefreshOutlineRegular size={13} />} onClick={face.retryInspect}>{t('refresh')}</Button>
          {audit?.blocked
            ? (
              <Button variant="outline" size="sm" disabled>{t('installBlocked')}</Button>
            )
            : audit?.requiresConfirmation
              ? (
                <Button variant="primary" size="sm" disabled={installDisabled} onClick={() => { face.installInspected(true) }}>
                  {inspection.installing ? t('installing') : t('installNeedsConfirm')}
                </Button>
              )
              : (
                <Button variant="primary" size="sm" disabled={installDisabled} onClick={() => { face.installInspected(false) }}>
                  {inspection.installing ? t('installing') : matchingInstalled === undefined ? t('install') : t('update')}
                </Button>
              )}
        </div>
      </div>

      <div className={css.installPanel}>
        <div className={css.scopeRow}>
          <label className={css.field}>
            <span>{t('scopeLabel')}</span>
            <select
              className={css.select}
              aria-label={t('scopeLabel')}
              value={inspection.scope}
              onChange={(event) => { face.setInspectScope(event.target.value as SkillScope) }}
            >
              <option value="user">{t('scopeUser')}</option>
              <option value="workspace">{t('scopeWorkspace')}</option>
              <option value="session">{t('scopeSession')}</option>
            </select>
          </label>
          {inspection.scope === 'workspace' ? (
            <label className={css.field}>
              <span>{t('workspacePathLabel')}</span>
              <Input
                value={inspection.workspacePath}
                placeholder={t('workspacePathPlaceholder')}
                onChange={(event) => { face.setInspectWorkspacePath(event.target.value) }}
              />
            </label>
          ) : null}
          <Checkbox
            checked={inspection.modelInvocable}
            onChange={face.setInspectModelInvocable}
            label={t('modelAutoInvoke')}
            title={t('modelAutoInvokeHint')}
          />
        </div>
        <p className={css.meta}>{t('modelAutoInvokeHint')}</p>
      </div>

      {audit?.blocked ? (
        <div className={css.dangerNotice} role="alert" data-skill-audit-blocked>
          <div className={css.noticeMain}>
            <IconWarningOutlineRegular size={15} className={css.noticeIcon} aria-hidden="true" />
            <div>
              <p className={css.noticeTitle}>{t('installBlockedTitle')}</p>
              <p className={css.noticeText}>{t('installBlockedDescription')}</p>
            </div>
          </div>
        </div>
      ) : null}

      {audit !== undefined && !audit.blocked && audit.requiresConfirmation ? (
        <div className={css.notice} role="note" data-skill-audit-warning>
          <div className={css.noticeMain}>
            <IconWarningOutlineRegular size={15} className={css.noticeIcon} aria-hidden="true" />
            <div>
              <p className={css.noticeTitle}>{t('installConfirmTitle')}</p>
              <p className={css.noticeText}>{t('installConfirmDescription')}</p>
            </div>
          </div>
        </div>
      ) : null}

      {inspection.status === 'loading' ? (
        <p className={css.meta} role="status"><StateDot state="ongoing" /> {t('inspectLoading')}</p>
      ) : null}

      {inspection.status === 'error' ? (
        <div className={css.dangerNotice} role="alert">
          <div className={css.noticeMain}>
            <IconWarningOutlineRegular size={14} className={css.noticeIcon} aria-hidden="true" />
            <span>{inspection.error ?? t('inspectFailed')}</span>
          </div>
          <Button variant="outline" size="sm" onClick={face.retryInspect}>{t('retry')}</Button>
        </div>
      ) : null}

      {value === null ? null : (
        <>
          <SegmentedTabs<SkillDetailTab>
            size="sm"
            label={t('detailTabsLabel')}
            value={inspection.activeTab}
            onChange={face.setDetailTab}
            items={[
              { value: 'overview', label: t('tabOverview'), id: `${tabsId}-overview`, panelId: `${tabsId}-overview-panel` },
              { value: 'files', label: t('tabFiles'), id: `${tabsId}-files`, panelId: `${tabsId}-files-panel` },
              { value: 'audit', label: t('tabAudit'), id: `${tabsId}-audit`, panelId: `${tabsId}-audit-panel` },
              { value: 'versions', label: t('tabVersions'), id: `${tabsId}-versions`, panelId: `${tabsId}-versions-panel` },
            ]}
          />

          {inspection.activeTab === 'overview' ? (
            <div className={css.panelBox} role="tabpanel" id={`${tabsId}-overview-panel`} aria-labelledby={`${tabsId}-overview`}>
              <dl className={css.facts}>
                <div><dt>{t('factSource')}</dt><dd>{value.origin.source}</dd></div>
                {value.entry.author === undefined ? null : <div><dt>{t('factAuthor')}</dt><dd>{value.entry.author}</dd></div>}
                {value.entry.version === undefined ? null : <div><dt>{t('factVersion')}</dt><dd>{value.entry.version}</dd></div>}
                {value.entry.ref === undefined ? null : <div><dt>{t('factRef')}</dt><dd className={css.mono}>{value.entry.ref}</dd></div>}
                {value.entry.commit === undefined ? null : <div><dt>{t('factCommit')}</dt><dd className={css.mono}>{value.entry.commit}</dd></div>}
                {value.entry.skillPath === undefined ? null : <div><dt>{t('factPath')}</dt><dd className={css.mono}>{value.entry.skillPath}</dd></div>}
                <div><dt>{t('factAddress')}</dt><dd className={css.mono}>{value.entry.sourceUrl}</dd></div>
              </dl>
              {skillMarkdown === '' ? null : (
                <div className={css.subSection}>
                  <MarkdownText text={skillMarkdown} labels={markdownLabels} omitHtml />
                </div>
              )}
            </div>
          ) : null}

          {inspection.activeTab === 'files' ? (
            <div className={css.panelBox} role="tabpanel" id={`${tabsId}-files-panel`} aria-labelledby={`${tabsId}-files`}>
              <FilesSplitView
                files={value.files}
                selectedFile={inspection.selectedFile}
                companionScripts={value.audit.companionScripts}
                blockedBinaries={value.audit.blockedBinaries}
                t={t}
                onSelect={face.selectInspectFile}
              />
            </div>
          ) : null}

          {inspection.activeTab === 'audit' ? (
            <div className={css.panelBox} role="tabpanel" id={`${tabsId}-audit-panel`} aria-labelledby={`${tabsId}-audit`}>
              <AuditFindingsView audit={value.audit} t={t} onJumpToFile={face.selectInspectFile} />
            </div>
          ) : null}

          {inspection.activeTab === 'versions' ? (
            <div className={css.panelBox} role="tabpanel" id={`${tabsId}-versions-panel`} aria-labelledby={`${tabsId}-versions`}>
              <h4 className={css.sectionTitle}>{t('diffTitle')}</h4>
              {value.diff === undefined
                ? <p className={css.meta}>{t('diffNone')}</p>
                : value.diff.every(item => item.status === 'unchanged')
                  ? <p className={css.meta}>{t('diffUnchanged')}</p>
                  : (
                    <ul className={css.diffList}>
                      {value.diff.map((item: SkillFileDiff) => {
                        const badge = diffStatusMeta(item.status)
                        return (
                          <li key={item.path} className={css.diffRow}>
                            <div className={css.findingMeta}>
                              <Tag tone={badge.tone}>{t(badge.key)}</Tag>
                              <span className={css.mono}>{item.path}</span>
                            </div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

function InstalledDetailView({ detail, t, face }: {
  readonly detail: InstalledDetailState
  readonly t: Translate
  readonly face: SkillMarketActions
}): ReactNode {
  const { entry } = detail
  return (
    <div className={css.detail} data-skill-installed-detail={entry.name}>
      <button type="button" className={css.crumb} onClick={face.closeInstalledDetail}>
        <IconChevronLeftOutlineRegular size={14} aria-hidden="true" />
        <span>{t('backToList')}</span>
      </button>

      <div className={css.detailHead}>
        <div className={css.main}>
          <div className={css.titleRow}>
            <h3 className={css.detailTitle}>{entry.name}</h3>
            <Tag tone="info">{t(scopeLabelKey(entry.scope))}</Tag>
            <Tag tone={entry.enabled ? 'success' : 'neutral'}>{t(entry.enabled ? 'statusEnabled' : 'statusDisabled')}</Tag>
            <Tag tone={entry.modelInvocable ? 'info' : 'outline'}>{t(entry.modelInvocable ? 'statusAutoInvoke' : 'statusManualOnly')}</Tag>
          </div>
          <p className={css.description}>{entry.description}</p>
          {entry.path === undefined ? null : <p className={css.meta}>{entry.path}</p>}
        </div>
        <div className={css.detailActions}>
          <Button variant="outline" size="sm" disabled={detail.auditing} onClick={face.auditInstalledSkill}>
            {t('auditLiveAction')}
          </Button>
          <Button variant="outline" size="sm" icon={<IconTrashOutlineRegular size={13} />} onClick={() => { face.requestUninstall(true) }}>
            {t('uninstall')}
          </Button>
        </div>
      </div>

      {detail.liveAudit === null ? null : (
        <div className={css.panelBox}>
          <div className={detail.liveAudit.tampered ? css.dangerNotice : css.successNotice} role="status">
            <span>{t(detail.liveAudit.tampered ? 'auditTampered' : 'auditVerified')}</span>
          </div>
          <div className={css.subSection}>
            <AuditFindingsView audit={detail.liveAudit.report} t={t} />
          </div>
        </div>
      )}

      <div className={css.panelBox}>
        <h4 className={css.sectionTitle}>{t('tabFiles')}</h4>
        <div className={css.filesLayout}>
          <ul className={css.fileList} aria-label={t('filesListLabel')}>
            {entry.files.map(file => (
              <li key={file}>
                <button
                  type="button"
                  className={css.fileButton}
                  data-selected={detail.selectedFile === file}
                  onClick={() => { face.previewInstalledFile(file) }}
                >
                  <span className={css.fileName}>{file}</span>
                </button>
              </li>
            ))}
          </ul>
          <div>
            {detail.fileLoading
              ? <p className={css.meta}>{t('loading')}</p>
              : detail.filePreview === null
                ? null
                : detail.filePreview.binary
                  ? <p className={css.meta}>{t('fileBinaryMarker')}</p>
                  : (
                    <>
                      {detail.filePreview.truncated ? <p className={css.meta}>{t('fileTruncatedNotice')}</p> : null}
                      <pre className={css.codeView}>{detail.filePreview.content ?? ''}</pre>
                    </>
                  )}
          </div>
        </div>
      </div>

      <div className={css.panelBox}>
        <h4 className={css.sectionTitle}>{t('snapshotsTitle')}</h4>
        {entry.snapshots.length === 0
          ? <p className={css.meta}>{t('snapshotsEmpty')}</p>
          : (
            <ul className={css.snapshotList}>
              {entry.snapshots.map(snapshot => (
                <li key={snapshot.id} className={css.snapshotRow}>
                  <div className={css.main}>
                    <span className={css.strong}>{snapshot.id}</span>
                    <span className={css.meta}>{snapshot.digest.slice(0, 16)}{snapshot.version === undefined ? '' : ` · ${snapshot.version}`}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={detail.rollingBackId !== null}
                    onClick={() => { face.rollbackInstalledSkill(snapshot.id) }}
                  >
                    {detail.rollingBackId === snapshot.id ? t('rollingBack') : t('rollback')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
      </div>

      <Modal
        open={detail.confirmUninstall}
        onClose={() => { face.requestUninstall(false) }}
        title={t('uninstallTitle', { name: entry.name })}
        closeLabel={t('close')}
        tone="warning"
        description={t('uninstallDescription')}
        className={css.dialog as string}
        footer={(
          <>
            <Button variant="outline" onClick={() => { face.requestUninstall(false) }}>{t('cancel')}</Button>
            <Button variant="primary" disabled={detail.uninstalling} onClick={face.confirmUninstall}>{t('confirmUninstall')}</Button>
          </>
        )}
      />
    </div>
  )
}

function SourcesModal({ state, t, face }: {
  readonly state: SkillMarketState
  readonly t: Translate
  readonly face: SkillMarketActions
}): ReactNode {
  return (
    <Modal
      open={state.editingSources}
      onClose={face.toggleSourcesModal}
      title={t('sourcesTitle')}
      closeLabel={t('close')}
      description={t('sourcesDescription')}
      className={css.dialog as string}
    >
      <div className={css.dialogBody}>
        {state.sources.length === 0 ? null : (
          <ul className={css.sourceList} aria-label={t('sourcesLabel')}>
            {state.sources.map(source => (
              <li key={source.id} className={css.sourceRow}>
                <div className={css.main}>
                  <span className={css.strong}>{sourceDisplayTitle(source)}</span>
                  <span className={css.meta}>{source.kind} · {source.url}</span>
                  {source.error === undefined ? null : <span className={css.sourceError}>{source.error}</span>}
                </div>
                <Tooltip label={t('removeSource')} side="bottom" portal delayMs={300}>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<IconTrashOutlineRegular size={13} />}
                    aria-label={t('removeSourceNamed', { name: sourceDisplayTitle(source) })}
                    disabled={state.savingSources}
                    onClick={() => { face.removeSource(source.id) }}
                  />
                </Tooltip>
              </li>
            ))}
          </ul>
        )}

        <form className={css.sourceForm} onSubmit={(event) => { event.preventDefault(); face.addSource() }}>
          <label className={css.field}>
            <span>{t('sourceKind')}</span>
            <select
              className={css.select}
              aria-label={t('sourceKind')}
              value={state.sourceDraft.kind}
              disabled={state.savingSources}
              onChange={(event) => { face.editSourceDraft({ kind: event.target.value as SkillMarketSourceKind }) }}
            >
              {SOURCE_KINDS.map(item => <option key={item.value} value={item.value}>{t(item.labelKey)}</option>)}
            </select>
          </label>
          <label className={css.field}>
            <span>{t('sourceUrl')}</span>
            <Input
              value={state.sourceDraft.url}
              placeholder={t('sourceUrlPlaceholder')}
              disabled={state.savingSources}
              onChange={(event) => { face.editSourceDraft({ url: event.target.value }) }}
            />
          </label>
          <label className={css.field}>
            <span>{t('sourceId')}</span>
            <Input
              value={state.sourceDraft.id}
              placeholder={t('sourceIdPlaceholder')}
              disabled={state.savingSources}
              onChange={(event) => { face.editSourceDraft({ id: event.target.value }) }}
            />
          </label>
          <label className={css.field}>
            <span>{t('sourceTitle')}</span>
            <Input
              value={state.sourceDraft.title}
              placeholder={t('sourceTitlePlaceholder')}
              disabled={state.savingSources}
              onChange={(event) => { face.editSourceDraft({ title: event.target.value }) }}
            />
          </label>
          <div className={css.sourceActions}>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              icon={<IconPlusOutlineRegular size={13} />}
              disabled={state.savingSources || state.sourceDraft.url.trim() === ''}
            >
              {t('addSource')}
            </Button>
          </div>
        </form>

        {state.sourceFailure === null ? null : (
          <p className={css.sourceError} role="alert">{t(sourceFailureKey(state.sourceFailure))}</p>
        )}
        <div className={css.notice} role="note">
          <div className={css.noticeMain}>
            <IconWarningOutlineRegular size={14} className={css.noticeIcon} aria-hidden="true" />
            <span>{t('sourcesTrust')}</span>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function DiscoverResultsView({ sourceId, status, result, t, onInspect, onLoadMore }: {
  readonly sourceId: string
  readonly status: SkillListingState['status']
  readonly result: NonNullable<SkillListingState['result']>
  readonly t: Translate
  readonly onInspect: SkillMarketActions['openInspect']
  readonly onLoadMore: SkillMarketActions['loadMore']
}): ReactNode {
  if (result.entries.length === 0) {
    return (
      <div className={css.empty}>
        <p className={css.meta}>{t('emptySearch')}</p>
      </div>
    )
  }
  return (
    <>
      <ul className={css.cards}>
        {result.entries.map((entry) => {
          const scopes = result.installedScopes[entry.id] ?? []
          return (
            <li key={entry.id} className={css.card} data-skill-entry={entry.id}>
              <span className={css.icon} aria-hidden="true"><IconLayersOutlineRegular size={18} /></span>
              <div className={css.main}>
                <div className={css.titleRow}>
                  <button
                    type="button"
                    className={css.cardOpen}
                    aria-label={t('openEntry', { name: entry.name })}
                    onClick={() => { onInspect(sourceId, entry) }}
                  >
                    {entry.name}
                  </button>
                  {entry.version === undefined ? null : <Tag tone="neutral">{entry.version}</Tag>}
                  {scopes.map(scope => <Tag key={scope} tone="success">{t(scopeLabelKey(scope))}</Tag>)}
                  {entry.tags.map(tag => <Tag key={tag} tone="outline">{tag}</Tag>)}
                </div>
                {entry.description === undefined ? null : <p className={css.description}>{entry.description}</p>}
                <p className={css.meta}>
                  {entry.author === undefined ? entry.sourceUrl : `${entry.author} · ${entry.sourceUrl}`}
                </p>
              </div>
              <div className={css.cardEnd}>
                <Button variant="outline" size="sm" onClick={() => { onInspect(sourceId, entry) }}>
                  {t('tabAudit')}
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
      {result.nextOffset === null ? null : (
        <Button
          variant="outline"
          size="sm"
          className={css.more}
          disabled={status === 'more'}
          onClick={onLoadMore}
        >
          {t('showMore')}
        </Button>
      )}
    </>
  )
}

/**
 * Render the unified Skills tab inside the Plugins page.
 * @param props - `plugins.tab` owner props, locale translator, and injected `SkillMarketFace`.
 * @returns the Skills discovery and installed management view.
 */
export function SkillMarketSection(props: SkillMarketSectionProps): ReactNode {
  const { t } = props
  const state = props.useSkillMarket(snapshot => snapshot)
  const modeTabsId = useId()
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false)
  const [searchInput, setSearchInput] = useState(state.listing?.text ?? '')

  useEffect(() => { props.ensure() }, [props.ensure])

  useEffect(() => {
    const current = state.listing?.text ?? ''
    if (searchInput === current) return undefined
    const timer = setTimeout(() => { props.search(searchInput) }, SEARCH_DEBOUNCE_MS)
    return () => { clearTimeout(timer) }
  }, [searchInput, state.listing?.text, props.search])

  const selectedSource = state.sources.find(source => source.id === state.selectedSourceId) ?? null
  const installedCount = state.installed.length + state.external.length
  const installedLabel = installedCount > 0
    ? t('installedCountTab', { count: String(installedCount) })
    : t('installedTab')

  return (
    <div className={css.section} data-skill-market-tab>
      {state.notice === null ? null : <NoticeBanner notice={state.notice} t={t} onDismiss={props.dismissNotice} />}

      {state.inspection !== null ? (
        <InspectDetailView inspection={state.inspection} installed={state.installed} t={t} face={props} />
      ) : state.installedDetail !== null ? (
        <InstalledDetailView detail={state.installedDetail} t={t} face={props} />
      ) : (
        <>
          <div className={css.modeBar}>
            <SegmentedTabs
              size="sm"
              className={css.modeTabs}
              label={t('sectionTabsLabel')}
              value={state.mode}
              onChange={props.setMode}
              items={[
                { value: 'discover', label: t('discoverTab'), id: `${modeTabsId}-discover`, panelId: `${modeTabsId}-discover-panel` },
                { value: 'installed', label: installedLabel, id: `${modeTabsId}-installed`, panelId: `${modeTabsId}-installed-panel` },
              ]}
            />
            <Button variant="outline" size="sm" onClick={props.toggleSourcesModal}>{t('manageSources')}</Button>
          </div>

          {state.mode === 'discover' ? (
            <div className={css.section} role="tabpanel" id={`${modeTabsId}-discover-panel`} aria-labelledby={`${modeTabsId}-discover`}>
              {state.status === 'error' ? (
                <div className={css.dangerNotice} role="alert">
                  <span>{t('sourcesFailed')}</span>
                  <Button variant="outline" size="sm" onClick={props.reload}>{t('retry')}</Button>
                </div>
              ) : state.status === 'loading' || state.status === 'idle' ? (
                <p className={css.meta} role="status"><StateDot state="ongoing" /> {t('loading')}</p>
              ) : state.sources.length === 0 ? (
                <div className={css.empty}>
                  <h3 className={css.emptyTitle}>{t('emptySourcesTitle')}</h3>
                  <p className={css.meta}>{t('emptySourcesDescription')}</p>
                  <Button variant="primary" size="sm" onClick={props.toggleSourcesModal}>{t('addFirstSource')}</Button>
                </div>
              ) : (
                <>
                  <div className={css.toolbar}>
                    <Menu
                      open={sourceMenuOpen}
                      onClose={() => { setSourceMenuOpen(false) }}
                      portal
                      anchor={(
                        <Button
                          variant="outline"
                          size="sm"
                          className={css.sourceButton}
                          aria-label={t('sourceMenuLabel', { source: selectedSource === null ? '' : sourceDisplayTitle(selectedSource) })}
                          onClick={() => { setSourceMenuOpen(open => !open) }}
                        >
                          <span className={css.sourceName}>{selectedSource === null ? '' : sourceDisplayTitle(selectedSource)}</span>
                          <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
                        </Button>
                      )}
                    >
                      {state.sources.map(source => (
                        <MenuItemButton
                          key={source.id}
                          current={source.id === state.selectedSourceId}
                          onSelect={() => { setSourceMenuOpen(false); props.selectSource(source.id) }}
                        >
                          {sourceDisplayTitle(source)}
                        </MenuItemButton>
                      ))}
                      <MenuItemButton separatorBefore onSelect={() => { setSourceMenuOpen(false); props.toggleSourcesModal() }}>
                        {t('manageSources')}
                      </MenuItemButton>
                    </Menu>

                    <Input
                      className={css.search as string}
                      icon={<IconSearchOutlineRegular size={14} />}
                      value={searchInput}
                      placeholder={t('searchPlaceholder')}
                      aria-label={t('searchPlaceholder')}
                      onChange={(event) => { setSearchInput(event.target.value) }}
                    />

                    <Tooltip label={t('refresh')} side="bottom" portal delayMs={300}>
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={t('refresh')}
                        icon={<IconRefreshOutlineRegular size={13} />}
                        onClick={props.refreshSearch}
                      />
                    </Tooltip>
                  </div>

                  {state.listing?.status === 'error' ? (
                    <div className={css.notice} role="alert" data-skill-source-error>
                      <div className={css.noticeMain}>
                        <IconWarningOutlineRegular size={14} className={css.noticeIcon} aria-hidden="true" />
                        <div>
                          <p className={css.noticeTitle}>{t('searchFailed')}</p>
                          {state.listing.error === null ? null : <p className={css.noticeText}>{state.listing.error}</p>}
                        </div>
                      </div>
                      <Button variant="outline" size="sm" onClick={props.refreshSearch}>{t('retry')}</Button>
                    </div>
                  ) : null}

                  {state.listing?.status === 'loading' && state.listing.result === null ? (
                    <p className={css.meta} role="status"><StateDot state="ongoing" /> {t('loading')}</p>
                  ) : state.listing !== null && state.listing.result !== null ? (
                    <DiscoverResultsView
                      sourceId={state.listing.sourceId}
                      status={state.listing.status}
                      result={state.listing.result}
                      t={t}
                      onInspect={props.openInspect}
                      onLoadMore={props.loadMore}
                    />
                  ) : null}
                </>
              )}
            </div>
          ) : (
            <div className={css.section} role="tabpanel" id={`${modeTabsId}-installed-panel`} aria-labelledby={`${modeTabsId}-installed`}>
              {state.installedStatus === 'error' ? (
                <div className={css.dangerNotice} role="alert">
                  <span>{t('installedFailed')}</span>
                  <Button variant="outline" size="sm" onClick={props.reload}>{t('retry')}</Button>
                </div>
              ) : installedCount === 0 ? (
                <div className={css.empty}>
                  <p className={css.meta}>{t('installedEmpty')}</p>
                </div>
              ) : (
                <>
                  {state.governance === null ? null : <CatalogBudgetBar budget={state.governance.budget} t={t} />}
                  {state.governance === null || state.governance.recommendations.length === 0 ? null : (
                    <GovernancePanel
                      recommendations={state.governance.recommendations}
                      busyIds={state.busyRecommendationIds}
                      t={t}
                      onApply={props.applyRecommendation}
                    />
                  )}

                  {state.installed.length === 0 ? null : (
                    <section className={css.groupSection} data-managed-skills-section>
                      <h4 className={css.sectionTitle}>{t('managedSectionTitle')}</h4>
                      <ul className={css.cards}>
                        {state.installed.map((entry) => {
                          const key = skillKey(entry)
                          const busy = state.busyPolicyKeys.includes(key)
                          const guideCount = entry.packGuides?.length ?? 0
                          return (
                            <li key={key} className={css.card} data-installed-skill={entry.name}>
                              <span className={css.icon} aria-hidden="true"><IconLayersOutlineRegular size={18} /></span>
                              <div className={css.main}>
                                <div className={css.titleRow}>
                                  <button
                                    type="button"
                                    className={css.cardOpen}
                                    aria-label={t('openEntry', { name: entry.name })}
                                    onClick={() => { props.openInstalledDetail(entry) }}
                                  >
                                    {entry.name}
                                  </button>
                                  <Tag tone="info">{t(scopeLabelKey(entry.scope))}</Tag>
                                  {guideCount === 0 ? null : (
                                    <Tag tone="info">{t('skillPackBadge', { count: String(guideCount) })}</Tag>
                                  )}
                                  {entry.lastAudit === undefined ? null : (
                                    <Tag tone={riskTone(entry.lastAudit.riskLevel)}>{t(riskLabelKey(entry.lastAudit.riskLevel))}</Tag>
                                  )}
                                </div>
                                <p className={css.description}>{entry.description}</p>
                                <p className={css.meta}>
                                  {entry.lock?.source ?? entry.path ?? entry.scope}
                                  {state.governance === null ? null : ` · ${usageMetaText(state.governance.usage, entry.name, t)}`}
                                </p>
                              </div>
                              <div className={css.cardEnd}>
                                <span className={css.switchPair}>
                                  <span>{t(entry.modelInvocable ? 'statusAutoInvoke' : 'statusManualOnly')}</span>
                                  <Switch
                                    checked={entry.modelInvocable}
                                    disabled={busy}
                                    label={t('modelInvokeLabel', { name: entry.name })}
                                    onChange={(modelInvocable) => { props.toggleInstalledPolicy(entry, { modelInvocable }) }}
                                  />
                                </span>
                                <span className={css.switchPair}>
                                  <span>{t(entry.enabled ? 'statusEnabled' : 'statusDisabled')}</span>
                                  <Switch
                                    checked={entry.enabled}
                                    disabled={busy}
                                    label={t('enabledLabel', { name: entry.name })}
                                    onChange={(enabled) => { props.toggleInstalledPolicy(entry, { enabled }) }}
                                  />
                                </span>
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    </section>
                  )}

                  {state.external.length === 0 ? null : (
                    <section className={css.groupSection} data-external-skills-section>
                      <h4 className={css.sectionTitle}>{t('externalSectionTitle')}</h4>
                      <ul className={css.cards}>
                        {state.external.map((entry) => {
                          const busy = state.busyExternalNames.includes(entry.name)
                          const auditing = state.auditingExternalNames.includes(entry.name)
                          const liveAudit = state.externalAudits[entry.name]
                          return (
                            <li key={entry.name} className={css.externalCard} data-external-skill={entry.name}>
                              <div className={css.externalCardRow}>
                                <span className={css.icon} aria-hidden="true"><IconLayersOutlineRegular size={18} /></span>
                                <div className={css.main}>
                                  <div className={css.titleRow}>
                                    <span className={css.strong}>{entry.name}</span>
                                    <Tag tone="neutral">{entry.source}</Tag>
                                    {entry.packGuides.length === 0 ? null : (
                                      <Tag tone="info">{t('skillPackBadge', { count: String(entry.packGuides.length) })}</Tag>
                                    )}
                                    {entry.lastAudit === undefined ? null : (
                                      <Tag tone={riskTone(entry.lastAudit.riskLevel)}>{t(riskLabelKey(entry.lastAudit.riskLevel))}</Tag>
                                    )}
                                  </div>
                                  <p className={css.description}>{entry.description}</p>
                                  <p className={css.meta}>
                                    {entry.path ?? entry.provider}
                                    {state.governance === null ? null : ` · ${usageMetaText(state.governance.usage, entry.name, t)}`}
                                  </p>
                                </div>
                                <div className={css.cardEnd}>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={auditing}
                                    onClick={() => { props.auditExternalSkill(entry) }}
                                  >
                                    {auditing ? t('auditingExternal') : t('auditExternalAction')}
                                  </Button>
                                  <span className={css.switchPair}>
                                    <span>{t(entry.modelInvocable ? 'statusAutoInvoke' : 'statusManualOnly')}</span>
                                    <Switch
                                      checked={entry.modelInvocable}
                                      disabled={busy}
                                      label={t('modelInvokeLabel', { name: entry.name })}
                                      onChange={(modelInvocable) => { props.toggleExternalPolicy(entry, { modelInvocable }) }}
                                    />
                                  </span>
                                  <span className={css.switchPair}>
                                    <span>{t(entry.enabled ? 'statusEnabled' : 'statusDisabled')}</span>
                                    <Switch
                                      checked={entry.enabled}
                                      disabled={busy}
                                      label={t('enabledLabel', { name: entry.name })}
                                      onChange={(enabled) => { props.toggleExternalPolicy(entry, { enabled }) }}
                                    />
                                  </span>
                                </div>
                              </div>
                              {liveAudit === undefined ? null : (
                                <div className={css.externalAuditPanel}>
                                  <AuditFindingsView audit={liveAudit.report} t={t} />
                                </div>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    </section>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}

      <SourcesModal state={state} t={t} face={props} />
    </div>
  )
}
