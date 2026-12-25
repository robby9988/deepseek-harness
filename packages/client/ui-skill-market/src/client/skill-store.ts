/** React-free state controller for the Skills tab: sources, read-only discovery, 4-tab audit inspection, and managed skill lifecycle. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  ExternalSkillEntry, InstalledSkillAuditResult, InstalledSkillEntry, RemoteFailure, SkillFilePreview,
  SkillGovernanceRecommendation, SkillGovernanceReport, SkillMarketEntry, SkillMarketInspection,
  SkillMarketSearchResult, SkillMarketSourceConfig, SkillMarketSourceKind, SkillMarketSourceSummary, SkillScope,
} from '@deepseek-ai/dsh-api-remotes/client'

/** Sub-views inside the Skills tab on the Plugins page. */
export type SkillMarketMode = 'discover' | 'installed'

/** Four inspection tabs for one discovered skill. */
export type SkillDetailTab = 'overview' | 'files' | 'audit' | 'versions'

/** Why a source list write failed. */
export type SkillSourceFailure = 'invalid' | 'blocked' | 'unavailable' | 'failed'

/** Feedback banner emitted after a committed lifecycle mutation. */
export type SkillMarketNotice =
  | { readonly kind: 'installed'; readonly name: string }
  | { readonly kind: 'rolled-back'; readonly name: string; readonly snapshot: string }
  | { readonly kind: 'uninstalled'; readonly name: string }
  | { readonly kind: 'governance-applied'; readonly name: string; readonly mode: 'demote-to-manual' | 'disable' }
  | { readonly kind: 'error'; readonly reason: string }

/** Search state for the selected skill source. */
export interface SkillListingState {
  readonly sourceId: string
  readonly text: string
  readonly status: 'loading' | 'more' | 'ready' | 'error'
  readonly result: SkillMarketSearchResult | null
  readonly error: string | null
}

/** Inspection state for one discovered skill entry. */
export interface SkillInspectionState {
  readonly sourceId: string
  readonly entry: SkillMarketEntry
  readonly scope: SkillScope
  readonly workspacePath: string
  readonly modelInvocable: boolean
  readonly activeTab: SkillDetailTab
  readonly selectedFile: string | null
  readonly status: 'loading' | 'ready' | 'error'
  readonly value: SkillMarketInspection | null
  readonly error: string | null
  readonly installing: boolean
}

/** Detail state for one installed managed skill. */
export interface InstalledDetailState {
  readonly entry: InstalledSkillEntry
  readonly selectedFile: string | null
  readonly filePreview: SkillFilePreview | null
  readonly fileLoading: boolean
  readonly liveAudit: InstalledSkillAuditResult | null
  readonly auditing: boolean
  readonly rollingBackId: string | null
  readonly confirmUninstall: boolean
  readonly uninstalling: boolean
}

/** Source editor draft inside the Manage sources dialog. */
export interface SourceDraft {
  readonly id: string
  readonly kind: SkillMarketSourceKind
  readonly url: string
  readonly title: string
}

/** Complete snapshot state of the Skills tab. */
export interface SkillMarketState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly mode: SkillMarketMode
  readonly sources: readonly SkillMarketSourceSummary[]
  readonly selectedSourceId: string | null
  readonly listing: SkillListingState | null
  readonly installedStatus: 'idle' | 'loading' | 'ready' | 'error'
  readonly installed: readonly InstalledSkillEntry[]
  readonly external: readonly ExternalSkillEntry[]
  readonly governance: SkillGovernanceReport | null
  readonly busyPolicyKeys: readonly string[]
  readonly busyExternalNames: readonly string[]
  readonly busyRecommendationIds: readonly string[]
  readonly auditingExternalNames: readonly string[]
  readonly externalAudits: Readonly<Record<string, InstalledSkillAuditResult>>
  readonly inspection: SkillInspectionState | null
  readonly installedDetail: InstalledDetailState | null
  readonly editingSources: boolean
  readonly sourceDraft: SourceDraft
  readonly savingSources: boolean
  readonly sourceFailure: SkillSourceFailure | null
  readonly notice: SkillMarketNotice | null
}

/** Injected state hooks and callbacks passed to the Skills tab component. */
export interface SkillMarketFace {
  readonly hooks: {
    /** Reactive tab state, bound as `useSkillMarket`. */
    readonly skillMarket: SnapshotStore<SkillMarketState>
  }
  readonly ensure: () => void
  readonly reload: () => void
  readonly setMode: (mode: SkillMarketMode) => void
  readonly selectSource: (sourceId: string) => void
  readonly search: (text: string) => void
  readonly refreshSearch: () => void
  readonly loadMore: () => void
  readonly openInspect: (sourceId: string, entry: SkillMarketEntry) => void
  readonly closeInspect: () => void
  readonly setDetailTab: (tab: SkillDetailTab) => void
  readonly selectInspectFile: (path: string) => void
  readonly setInspectScope: (scope: SkillScope) => void
  readonly setInspectWorkspacePath: (workspacePath: string) => void
  readonly setInspectModelInvocable: (value: boolean) => void
  readonly retryInspect: () => void
  readonly installInspected: (acknowledgeRisk: boolean) => void
  readonly openInstalledDetail: (entry: InstalledSkillEntry) => void
  readonly closeInstalledDetail: () => void
  readonly previewInstalledFile: (path: string) => void
  readonly auditInstalledSkill: () => void
  readonly rollbackInstalledSkill: (snapshotId?: string) => void
  readonly requestUninstall: (open: boolean) => void
  readonly confirmUninstall: () => void
  readonly toggleInstalledPolicy: (
    entry: InstalledSkillEntry,
    patch: { readonly enabled?: boolean; readonly modelInvocable?: boolean },
  ) => void
  readonly toggleExternalPolicy: (
    entry: ExternalSkillEntry,
    patch: { readonly enabled?: boolean; readonly modelInvocable?: boolean },
  ) => void
  readonly auditExternalSkill: (entry: ExternalSkillEntry) => void
  readonly applyRecommendation: (rec: SkillGovernanceRecommendation, mode: 'demote-to-manual' | 'disable') => void
  readonly toggleSourcesModal: () => void
  readonly editSourceDraft: (patch: Partial<SourceDraft>) => void
  readonly addSource: () => void
  readonly removeSource: (sourceId: string) => void
  readonly dismissNotice: () => void
}

/** Default page size requested from `skillMarket.search`. */
export const SKILL_PAGE_SIZE = 25

const INITIAL_DRAFT: SourceDraft = { id: '', kind: 'github', url: '', title: '' }

const INITIAL_STATE: SkillMarketState = {
  status: 'idle',
  mode: 'discover',
  sources: [],
  selectedSourceId: null,
  listing: null,
  installedStatus: 'idle',
  installed: [],
  external: [],
  governance: null,
  busyPolicyKeys: [],
  busyExternalNames: [],
  busyRecommendationIds: [],
  auditingExternalNames: [],
  externalAudits: {},
  inspection: null,
  installedDetail: null,
  editingSources: false,
  sourceDraft: INITIAL_DRAFT,
  savingSources: false,
  sourceFailure: null,
  notice: null,
}

/**
 * Build a unique identity key for one managed skill row across scopes.
 * @param entry - installed skill identity fields.
 * @returns composite key combining scope, name, and path.
 */
export function skillKey(entry: Pick<InstalledSkillEntry, 'scope' | 'name' | 'path'>): string {
  return `${entry.scope}:${entry.name}:${entry.path ?? ''}`
}

/** Classify a `setSources` Remote error into a localized failure kind. */
function classifySourceFailure(error: RemoteFailure): SkillSourceFailure {
  if (error.code === 'skill-market/blocked-host') return 'blocked'
  if (error.code === 'skill-market/invalid-source' || error.code === 'skill-market/invalid-request') return 'invalid'
  if (error.code === 'skill-market/unavailable') return 'unavailable'
  return 'failed'
}

/**
 * Derive a lowercase slug id from a pasted URL or repository shorthand when the user leaves id blank.
 * @param url - source URL or repository shorthand entered by the user.
 * @param kind - selected adapter kind used as fallback when the URL yields no slug characters.
 * @returns slugified source identifier of at most 48 characters.
 */
export function suggestSourceId(url: string, kind: SkillMarketSourceKind): string {
  const cleaned = url.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  const candidate = cleaned.slice(0, 48).replace(/-+$/gu, '')
  return candidate === '' ? kind : candidate
}

/**
 * Extract the workspace root from an installed skill path (`<root>/.dsh/skills/<name>`), when applicable.
 * @param entry - installed skill scope and on-disk path.
 * @returns workspace root path for workspace-scoped skills, or `undefined` otherwise.
 */
export function workspacePathOf(entry: Pick<InstalledSkillEntry, 'scope' | 'path'>): string | undefined {
  if (entry.scope !== 'workspace' || entry.path === undefined) return undefined
  const normalized = entry.path.replaceAll('\\', '/')
  const marker = '/.dsh/skills/'
  const index = normalized.lastIndexOf(marker)
  return index > 0 ? entry.path.slice(0, index) : undefined
}

/** Owns all `skillMarket` and `skillManager` Remote reads and mutations for one Client tab. */
export class SkillMarketController {
  /** Shared reactive tab state. */
  readonly store: SnapshotStore<SkillMarketState> = createSnapshotStore<SkillMarketState>(INITIAL_STATE)
  private disposed = false
  private sourcesSeq = 0
  private searchSeq = 0
  private inspectSeq = 0
  private installedSeq = 0
  private fileSeq = 0

  /**
   * @param ctx - browser plugin context exposing `remote.skillMarket` and `remote.skillManager`.
   */
  constructor(private readonly ctx: ClientContext) {}

  /** Stop publishing late settlements after plugin teardown. */
  dispose(): void {
    this.disposed = true
  }

  /**
   * Build the injected face consumed by the Skills tab component.
   * @returns hooks and action callbacks.
   */
  face(): SkillMarketFace {
    return {
      hooks: { skillMarket: this.store },
      ensure: () => {
        if (this.state().status === 'idle') void this.loadInitial()
      },
      reload: () => { void this.loadInitial() },
      setMode: (mode) => {
        this.patch({ mode, inspection: null, installedDetail: null })
        if (mode === 'installed') void this.loadInstalled()
      },
      selectSource: (sourceId) => {
        if (this.state().selectedSourceId === sourceId && this.state().listing?.sourceId === sourceId) return
        const text = this.state().listing?.text ?? ''
        this.patch({ selectedSourceId: sourceId, inspection: null })
        void this.loadSearch(sourceId, text, false)
      },
      search: (text) => {
        const sourceId = this.state().selectedSourceId
        if (sourceId !== null) void this.loadSearch(sourceId, text, false)
      },
      refreshSearch: () => {
        const sourceId = this.state().selectedSourceId
        if (sourceId !== null) void this.loadSearch(sourceId, this.state().listing?.text ?? '', true)
      },
      loadMore: () => { void this.loadMoreResults() },
      openInspect: (sourceId, entry) => {
        const inspection: SkillInspectionState = {
          sourceId,
          entry,
          scope: 'user',
          workspacePath: '',
          modelInvocable: false,
          activeTab: 'overview',
          selectedFile: null,
          status: 'loading',
          value: null,
          error: null,
          installing: false,
        }
        this.patch({ inspection, notice: null })
        void this.runInspect(false)
      },
      closeInspect: () => { this.patch({ inspection: null }) },
      setDetailTab: (activeTab) => {
        const inspection = this.state().inspection
        if (inspection !== null) this.patch({ inspection: { ...inspection, activeTab } })
      },
      selectInspectFile: (path) => {
        const inspection = this.state().inspection
        if (inspection !== null) this.patch({ inspection: { ...inspection, selectedFile: path, activeTab: 'files' } })
      },
      setInspectScope: (scope) => {
        const inspection = this.state().inspection
        if (inspection === null || inspection.scope === scope) return
        this.patch({ inspection: { ...inspection, scope } })
        if (scope !== 'workspace' || inspection.workspacePath.trim() !== '') void this.runInspect(false)
      },
      setInspectWorkspacePath: (workspacePath) => {
        const inspection = this.state().inspection
        if (inspection !== null) this.patch({ inspection: { ...inspection, workspacePath } })
      },
      setInspectModelInvocable: (modelInvocable) => {
        const inspection = this.state().inspection
        if (inspection !== null) this.patch({ inspection: { ...inspection, modelInvocable } })
      },
      retryInspect: () => { void this.runInspect(true) },
      installInspected: (acknowledgeRisk) => { void this.runInstall(acknowledgeRisk) },
      openInstalledDetail: (entry) => {
        const firstFile = entry.files.includes('SKILL.md') ? 'SKILL.md' : entry.files[0] ?? null
        this.patch({
          installedDetail: {
            entry,
            selectedFile: firstFile,
            filePreview: null,
            fileLoading: firstFile !== null,
            liveAudit: null,
            auditing: false,
            rollingBackId: null,
            confirmUninstall: false,
            uninstalling: false,
          },
          notice: null,
        })
        if (firstFile !== null) void this.loadInstalledFile(entry, firstFile)
      },
      closeInstalledDetail: () => { this.patch({ installedDetail: null }) },
      previewInstalledFile: (path) => {
        const detail = this.state().installedDetail
        if (detail === null) return
        this.patch({ installedDetail: { ...detail, selectedFile: path, fileLoading: true } })
        void this.loadInstalledFile(detail.entry, path)
      },
      auditInstalledSkill: () => { void this.runInstalledAudit() },
      rollbackInstalledSkill: (snapshotId) => { void this.runRollback(snapshotId) },
      requestUninstall: (open) => {
        const detail = this.state().installedDetail
        if (detail !== null) this.patch({ installedDetail: { ...detail, confirmUninstall: open } })
      },
      confirmUninstall: () => { void this.runUninstall() },
      toggleInstalledPolicy: (entry, patch) => { void this.runPolicyToggle(entry, patch) },
      toggleExternalPolicy: (entry, patch) => { void this.runExternalPolicyToggle(entry, patch) },
      auditExternalSkill: (entry) => { void this.runExternalAudit(entry) },
      applyRecommendation: (rec, mode) => { void this.runRecommendation(rec, mode) },
      toggleSourcesModal: () => {
        const editingSources = !this.state().editingSources
        this.patch({ editingSources, sourceFailure: null })
      },
      editSourceDraft: (patch) => {
        this.patch({ sourceDraft: { ...this.state().sourceDraft, ...patch }, sourceFailure: null })
      },
      addSource: () => { void this.runAddSource() },
      removeSource: (sourceId) => { void this.runRemoveSource(sourceId) },
      dismissNotice: () => { this.patch({ notice: null }) },
    }
  }

  /** React to Host `skill-market/changed` invalidations while the tab has been opened. */
  sourcesChanged(): void {
    if (this.state().status !== 'idle') void this.loadSources()
  }

  /** React to Host `skill-manager/changed` invalidations while the tab has been opened. */
  installedChanged(): void {
    if (this.state().status === 'idle') return
    void this.loadInstalled()
    const listing = this.state().listing
    if (listing?.status === 'ready') void this.loadSearch(listing.sourceId, listing.text, false)
  }

  /** Reload both sources and installed skills after a connection reset. */
  connectionReset(): void {
    if (this.state().status !== 'idle') void this.loadInitial()
  }

  private state(): SkillMarketState {
    return this.store.getSnapshot()
  }

  private patch(next: Partial<SkillMarketState>): void {
    this.store.set({ ...this.state(), ...next })
  }

  private async loadInitial(): Promise<void> {
    await Promise.all([this.loadSources(), this.loadInstalled()])
  }

  private async loadSources(): Promise<void> {
    const seq = ++this.sourcesSeq
    if (this.state().status === 'idle') this.patch({ status: 'loading' })
    const answer = await this.ctx.remote.skillMarket.listSources()
    if (this.disposed || seq !== this.sourcesSeq) return
    if (!answer.ok) {
      this.patch({ status: 'error' })
      return
    }
    const sources = answer.value
    const prev = this.state().selectedSourceId
    const selectedSourceId = sources.some(source => source.id === prev) ? prev : sources[0]?.id ?? null
    this.patch({ status: 'ready', sources, selectedSourceId })
    if (selectedSourceId === null) {
      this.patch({ listing: null })
      return
    }
    const listing = this.state().listing
    if (listing === null || listing.sourceId !== selectedSourceId) {
      void this.loadSearch(selectedSourceId, listing?.text ?? '', false)
    }
  }

  private activeWorkspacePath(): string | undefined {
    const context = this.ctx as { get(name: string): unknown }
    const workspaces = context.get('workspaces') as {
      readonly list?: {
        readonly getSnapshot: () => {
          readonly items?: readonly { readonly path: string; readonly sessionIds?: readonly string[] }[]
        }
      }
    } | undefined
    const items = workspaces?.list?.getSnapshot().items
    if (items === undefined || items.length === 0) return undefined
    if (items.length === 1) return items[0]?.path
    const sessions = context.get('sessions') as {
      readonly list?: {
        readonly getSnapshot: () => {
          readonly byId?: Readonly<Record<string, { readonly updatedAt?: number; readonly createdAt?: number }>>
        }
      }
    } | undefined
    const byId = sessions?.list?.getSnapshot().byId
    if (byId !== undefined) {
      let bestPath: string | undefined
      let bestTime = -1
      for (const item of items) {
        for (const sessionId of item.sessionIds ?? []) {
          const summary = byId[sessionId]
          const time = summary?.updatedAt ?? summary?.createdAt ?? 0
          if (time > bestTime) {
            bestTime = time
            bestPath = item.path
          }
        }
      }
      if (bestPath !== undefined) return bestPath
    }
    return items[0]?.path
  }

  private async loadInstalled(): Promise<void> {
    const seq = ++this.installedSeq
    if (this.state().installedStatus === 'idle') this.patch({ installedStatus: 'loading' })
    const workspacePath = this.activeWorkspacePath()
    const request = workspacePath === undefined ? {} : { workspacePath }
    const [answer, governanceAnswer] = await Promise.all([
      this.ctx.remote.skillManager.listInventory(request),
      this.ctx.remote.skillManager.getGovernance(request),
    ])
    if (this.disposed || seq !== this.installedSeq) return
    if (!answer.ok) {
      this.patch({ installedStatus: 'error' })
      return
    }
    const { managed: installed, external } = answer.value
    const currentDetail = this.state().installedDetail
    let nextDetail: InstalledDetailState | null = null
    if (currentDetail !== null) {
      const refreshed = installed.find(item => skillKey(item) === skillKey(currentDetail.entry))
      if (refreshed !== undefined) nextDetail = { ...currentDetail, entry: refreshed }
    }
    this.patch({
      installedStatus: 'ready',
      installed,
      external,
      governance: governanceAnswer.ok ? governanceAnswer.value : null,
      installedDetail: nextDetail,
    })
  }

  private async loadSearch(sourceId: string, text: string, refresh: boolean): Promise<void> {
    const seq = ++this.searchSeq
    const current = this.state().listing
    const kept = current?.sourceId === sourceId ? current.result : null
    this.patch({
      listing: { sourceId, text, status: 'loading', result: kept, error: null },
    })
    const answer = await this.ctx.remote.skillMarket.search(sourceId, {
      text, offset: 0, limit: SKILL_PAGE_SIZE, ...refresh ? { refresh: true } : {},
    })
    if (this.disposed || seq !== this.searchSeq) return
    if (!answer.ok) {
      this.patch({
        listing: { sourceId, text, status: 'error', result: kept, error: answer.error.message },
      })
      return
    }
    this.patch({
      listing: { sourceId, text, status: 'ready', result: answer.value, error: null },
    })
  }

  private async loadMoreResults(): Promise<void> {
    const listing = this.state().listing
    if (listing?.status !== 'ready' || listing.result?.nextOffset == null) return
    const seq = ++this.searchSeq
    const { sourceId, text } = listing
    const result = listing.result
    const offset = listing.result.nextOffset
    this.patch({ listing: { ...listing, status: 'more', error: null } })
    const answer = await this.ctx.remote.skillMarket.search(sourceId, {
      text, offset, limit: SKILL_PAGE_SIZE,
    })
    if (this.disposed || seq !== this.searchSeq) return
    if (!answer.ok) {
      this.patch({ listing: { ...listing, status: 'error', error: answer.error.message } })
      return
    }
    const merged: SkillMarketSearchResult = {
      ...answer.value,
      entries: [...result.entries, ...answer.value.entries],
      installedScopes: { ...result.installedScopes, ...answer.value.installedScopes },
    }
    this.patch({ listing: { sourceId, text, status: 'ready', result: merged, error: null } })
  }

  private async runInspect(refresh: boolean): Promise<void> {
    const current = this.state().inspection
    if (current === null) return
    const seq = ++this.inspectSeq
    this.patch({ inspection: { ...current, status: 'loading', error: null } })
    const workspacePath = current.scope === 'workspace' ? current.workspacePath.trim() : ''
    const answer = await this.ctx.remote.skillMarket.inspect(current.sourceId, current.entry.id, {
      scope: current.scope,
      ...workspacePath === '' ? {} : { workspacePath },
      ...refresh ? { refresh: true } : {},
    })
    if (this.disposed || seq !== this.inspectSeq) return
    const latest = this.state().inspection
    if (latest === null) return
    if (!answer.ok) {
      this.patch({ inspection: { ...latest, status: 'error', error: answer.error.message } })
      return
    }
    const files = answer.value.files
    const defaultFile = files.find(file => file.path === 'SKILL.md')?.path ?? files[0]?.path ?? null
    const selectedFile = latest.selectedFile !== null && files.some(file => file.path === latest.selectedFile)
      ? latest.selectedFile
      : defaultFile
    this.patch({
      inspection: { ...latest, status: 'ready', value: answer.value, error: null, selectedFile },
    })
  }

  private skillTarget(entry: Pick<InstalledSkillEntry, 'name' | 'scope' | 'path'>): {
    readonly name: string
    readonly scope: SkillScope
    readonly workspacePath?: string
  } {
    const workspacePath = workspacePathOf(entry)
    return { name: entry.name, scope: entry.scope, ...workspacePath === undefined ? {} : { workspacePath } }
  }

  private clearInstalling(): Partial<SkillMarketState> {
    const latest = this.state().inspection
    return latest === null ? {} : { inspection: { ...latest, installing: false } }
  }

  private async runInstall(acknowledgeRisk: boolean): Promise<void> {
    const inspection = this.state().inspection
    if (inspection === null || inspection.status !== 'ready' || inspection.value === null || inspection.installing) return
    const { audit } = inspection.value
    if (audit.blocked) return
    const workspacePath = inspection.scope === 'workspace' ? inspection.workspacePath.trim() : ''
    this.patch({ inspection: { ...inspection, installing: true }, notice: null })
    const answer = await this.ctx.remote.skillMarket.installSkill(inspection.sourceId, inspection.entry.id, {
      scope: inspection.scope,
      ...workspacePath === '' ? {} : { workspacePath },
      modelInvocable: inspection.modelInvocable,
      ...acknowledgeRisk ? { acknowledgedAuditDigest: audit.digest } : {},
    })
    if (this.disposed) return
    if (!answer.ok) {
      this.patch({ ...this.clearInstalling(), notice: { kind: 'error', reason: answer.error.message } })
      return
    }
    this.patch({ ...this.clearInstalling(), notice: { kind: 'installed', name: answer.value.entry.name } })
    await this.loadInstalled()
    const listing = this.state().listing
    if (listing !== null) void this.loadSearch(listing.sourceId, listing.text, false)
    if (this.state().inspection !== null) void this.runInspect(false)
  }

  private async loadInstalledFile(entry: InstalledSkillEntry, path: string): Promise<void> {
    const seq = ++this.fileSeq
    const answer = await this.ctx.remote.skillManager.previewFile({ ...this.skillTarget(entry), path })
    if (this.disposed || seq !== this.fileSeq) return
    const detail = this.state().installedDetail
    if (detail === null || skillKey(detail.entry) !== skillKey(entry)) return
    if (!answer.ok) {
      this.patch({
        installedDetail: { ...detail, fileLoading: false, filePreview: null },
        notice: { kind: 'error', reason: answer.error.message },
      })
      return
    }
    this.patch({ installedDetail: { ...detail, fileLoading: false, filePreview: answer.value } })
  }

  private async runInstalledAudit(): Promise<void> {
    const detail = this.state().installedDetail
    if (detail === null || detail.auditing) return
    const targetKey = skillKey(detail.entry)
    this.patch({ installedDetail: { ...detail, auditing: true }, notice: null })
    const answer = await this.ctx.remote.skillManager.auditInstalled(this.skillTarget(detail.entry))
    if (this.disposed) return
    const latest = this.state().installedDetail
    if (latest === null || skillKey(latest.entry) !== targetKey) return
    if (!answer.ok) {
      this.patch({
        installedDetail: { ...latest, auditing: false },
        notice: { kind: 'error', reason: answer.error.message },
      })
      return
    }
    this.patch({ installedDetail: { ...latest, auditing: false, liveAudit: answer.value } })
  }

  private async runRollback(snapshotId?: string): Promise<void> {
    const detail = this.state().installedDetail
    if (detail === null || detail.rollingBackId !== null) return
    const targetKey = skillKey(detail.entry)
    this.patch({ installedDetail: { ...detail, rollingBackId: snapshotId ?? 'latest' }, notice: null })
    const answer = await this.ctx.remote.skillManager.rollback({
      ...this.skillTarget(detail.entry),
      ...snapshotId === undefined ? {} : { snapshotId },
    })
    if (this.disposed) return
    const latest = this.state().installedDetail
    const stillMatching = latest !== null && skillKey(latest.entry) === targetKey
    if (!answer.ok) {
      this.patch({
        ...stillMatching ? { installedDetail: { ...latest, rollingBackId: null } } : {},
        notice: { kind: 'error', reason: answer.error.message },
      })
      return
    }
    this.patch({
      ...stillMatching
        ? { installedDetail: { ...latest, entry: answer.value.entry, rollingBackId: null, liveAudit: null } }
        : {},
      notice: { kind: 'rolled-back', name: answer.value.entry.name, snapshot: answer.value.restored.id },
    })
    await this.loadInstalled()
    const currentDetail = this.state().installedDetail
    if (currentDetail !== null && currentDetail.selectedFile !== null) {
      void this.loadInstalledFile(currentDetail.entry, currentDetail.selectedFile)
    }
  }

  private async runUninstall(): Promise<void> {
    const detail = this.state().installedDetail
    if (detail === null || detail.uninstalling) return
    const name = detail.entry.name
    this.patch({ installedDetail: { ...detail, uninstalling: true }, notice: null })
    const answer = await this.ctx.remote.skillManager.uninstall(this.skillTarget(detail.entry))
    if (this.disposed) return
    if (!answer.ok) {
      const latest = this.state().installedDetail
      this.patch({
        ...latest === null ? {} : { installedDetail: { ...latest, uninstalling: false, confirmUninstall: false } },
        notice: { kind: 'error', reason: answer.error.message },
      })
      return
    }
    this.patch({ installedDetail: null, notice: { kind: 'uninstalled', name } })
    await this.loadInstalled()
  }

  private async runPolicyToggle(
    entry: InstalledSkillEntry,
    patch: { readonly enabled?: boolean; readonly modelInvocable?: boolean },
  ): Promise<void> {
    const key = skillKey(entry)
    if (this.state().busyPolicyKeys.includes(key)) return
    this.patch({ busyPolicyKeys: [...this.state().busyPolicyKeys, key], notice: null })
    const answer = await this.ctx.remote.skillManager.setPolicy({
      ...this.skillTarget(entry),
      enabled: patch.enabled ?? entry.enabled,
      modelInvocable: patch.modelInvocable ?? entry.modelInvocable,
    })
    if (this.disposed) return
    const busyPolicyKeys = this.state().busyPolicyKeys.filter(item => item !== key)
    if (!answer.ok) {
      this.patch({ busyPolicyKeys, notice: { kind: 'error', reason: answer.error.message } })
      return
    }
    const updated = answer.value
    const installed = this.state().installed.map(item => skillKey(item) === key ? updated : item)
    const detail = this.state().installedDetail
    this.patch({
      busyPolicyKeys,
      installed,
      installedDetail: detail !== null && skillKey(detail.entry) === key ? { ...detail, entry: updated } : detail,
    })
  }

  private async runExternalPolicyToggle(
    entry: ExternalSkillEntry,
    patch: { readonly enabled?: boolean; readonly modelInvocable?: boolean },
  ): Promise<void> {
    if (this.state().busyExternalNames.includes(entry.name)) return
    this.patch({ busyExternalNames: [...this.state().busyExternalNames, entry.name], notice: null })
    const answer = await this.ctx.remote.skillManager.setExternalPolicy({
      name: entry.name,
      enabled: patch.enabled ?? entry.enabled,
      modelInvocable: patch.modelInvocable ?? entry.modelInvocable,
    })
    if (this.disposed) return
    const busyExternalNames = this.state().busyExternalNames.filter(item => item !== entry.name)
    if (!answer.ok) {
      this.patch({ busyExternalNames, notice: { kind: 'error', reason: answer.error.message } })
      return
    }
    const updated = answer.value
    this.patch({
      busyExternalNames,
      external: this.state().external.map(item => item.name === entry.name ? updated : item),
    })
  }

  private async runExternalAudit(entry: ExternalSkillEntry): Promise<void> {
    if (this.state().auditingExternalNames.includes(entry.name)) return
    this.patch({ auditingExternalNames: [...this.state().auditingExternalNames, entry.name], notice: null })
    const answer = await this.ctx.remote.skillManager.auditExternal({ name: entry.name })
    if (this.disposed) return
    const auditingExternalNames = this.state().auditingExternalNames.filter(item => item !== entry.name)
    if (!answer.ok) {
      this.patch({ auditingExternalNames, notice: { kind: 'error', reason: answer.error.message } })
      return
    }
    const result = answer.value
    const summary = {
      riskLevel: result.report.riskLevel,
      digest: result.report.digest,
      companionScripts: [...result.report.companionScripts],
      findingCount: result.report.findings.length,
    }
    this.patch({
      auditingExternalNames,
      externalAudits: { ...this.state().externalAudits, [entry.name]: result },
      external: this.state().external.map(item => item.name === entry.name ? { ...item, lastAudit: summary } : item),
    })
  }

  private async runRecommendation(
    rec: SkillGovernanceRecommendation,
    mode: 'demote-to-manual' | 'disable',
  ): Promise<void> {
    if (this.state().busyRecommendationIds.includes(rec.id)) return
    this.patch({ busyRecommendationIds: [...this.state().busyRecommendationIds, rec.id], notice: null })
    const enabled = mode === 'demote-to-manual'
    let modelInvocable = false
    if (mode === 'disable') {
      if (rec.targetKind === 'managed') {
        const current = this.state().installed.find(item => (
          item.name === rec.skillName
          && item.scope === (rec.scope ?? 'user')
          && (rec.workspacePath === undefined || workspacePathOf(item) === rec.workspacePath)
        ))
        modelInvocable = current?.modelInvocable ?? false
      } else {
        const current = this.state().external.find(item => item.name === rec.skillName)
        modelInvocable = current?.modelInvocable ?? false
      }
    }
    const answer = rec.targetKind === 'managed'
      ? await this.ctx.remote.skillManager.setPolicy({
        name: rec.skillName,
        scope: rec.scope ?? 'user',
        ...rec.workspacePath === undefined ? {} : { workspacePath: rec.workspacePath },
        enabled,
        modelInvocable,
      })
      : await this.ctx.remote.skillManager.setExternalPolicy({
        name: rec.skillName,
        ...rec.workspacePath === undefined ? {} : { workspacePath: rec.workspacePath },
        enabled,
        modelInvocable,
      })
    if (this.disposed) return
    const busyRecommendationIds = this.state().busyRecommendationIds.filter(item => item !== rec.id)
    if (!answer.ok) {
      this.patch({ busyRecommendationIds, notice: { kind: 'error', reason: answer.error.message } })
      return
    }
    this.patch({ busyRecommendationIds, notice: { kind: 'governance-applied', name: rec.skillName, mode } })
    await this.loadInstalled()
  }

  private async runAddSource(): Promise<void> {
    const { sourceDraft, sources, savingSources } = this.state()
    const url = sourceDraft.url.trim()
    if (savingSources || url === '') return
    const id = sourceDraft.id.trim() === '' ? suggestSourceId(url, sourceDraft.kind) : sourceDraft.id.trim()
    const title = sourceDraft.title.trim()
    const next: SkillMarketSourceConfig[] = [
      ...sources.map(({ id: sid, kind, url: surl, title: stitle }) => ({
        id: sid, kind, url: surl, ...stitle === undefined ? {} : { title: stitle },
      })),
      { id, kind: sourceDraft.kind, url, ...title === '' ? {} : { title } },
    ]
    await this.saveSources(next, true, id)
  }

  private async runRemoveSource(sourceId: string): Promise<void> {
    const { sources, savingSources } = this.state()
    if (savingSources) return
    const next: SkillMarketSourceConfig[] = sources
      .filter(source => source.id !== sourceId)
      .map(({ id, kind, url, title }) => ({ id, kind, url, ...title === undefined ? {} : { title } }))
    await this.saveSources(next, false)
  }

  private async saveSources(sources: SkillMarketSourceConfig[], resetDraft: boolean, selectId?: string): Promise<void> {
    this.patch({ savingSources: true, sourceFailure: null })
    const answer = await this.ctx.remote.skillMarket.setSources(sources)
    if (this.disposed) return
    if (!answer.ok) {
      this.patch({ savingSources: false, sourceFailure: classifySourceFailure(answer.error) })
      return
    }
    if (selectId !== undefined) this.patch({ selectedSourceId: selectId })
    await this.loadSources()
    if (this.disposed) return
    this.patch({
      savingSources: false,
      ...resetDraft ? { sourceDraft: INITIAL_DRAFT } : {},
    })
  }
}
