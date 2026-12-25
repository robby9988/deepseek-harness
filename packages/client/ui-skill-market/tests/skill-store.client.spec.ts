// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ExternalSkillEntry, InstalledSkillAuditResult, InstalledSkillEntry, RemoteFailure, SkillFilePreview,
  SkillGovernanceRecommendation, SkillGovernanceReport, SkillMarketEntry, SkillMarketInspection,
  SkillMarketSearchResult, SkillMarketSourceSummary,
} from '@deepseek-ai/dsh-api-remotes/client'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  SkillMarketController, skillKey, suggestSourceId, workspacePathOf,
} from '../src/client/skill-store.ts'

type SkillAuditReport = SkillMarketInspection['audit']

const SOURCES: SkillMarketSourceSummary[] = [
  { id: 'skills-sh', kind: 'skills-sh', url: 'https://skills.sh', title: 'skills.sh' },
  { id: 'repo', kind: 'github', url: 'owner/repo' },
]

const ENTRY_ALPHA: SkillMarketEntry = {
  id: 'owner/repo/alpha',
  name: 'alpha',
  description: 'Alpha skill',
  author: 'Ann',
  version: '1.0.0',
  tags: ['audit'],
  sourceUrl: 'https://github.com/owner/repo/tree/HEAD/alpha',
}

const CLEAN_AUDIT: SkillAuditReport = {
  digest: 'a'.repeat(64),
  riskLevel: 'clean',
  requiresConfirmation: false,
  blocked: false,
  companionScripts: [],
  blockedBinaries: [],
  findings: [],
}

const WARN_AUDIT: SkillAuditReport = {
  digest: 'b'.repeat(64),
  riskLevel: 'warn',
  requiresConfirmation: true,
  blocked: false,
  companionScripts: ['scripts/setup.ps1'],
  blockedBinaries: [],
  findings: [{
    severity: 'warn',
    ruleId: 'companion-script',
    file: 'scripts/setup.ps1',
    line: 1,
    excerpt: 'Write-Output "hi"',
    summary: 'Companion script included in skill package.',
  }],
}

const BLOCKED_AUDIT: SkillAuditReport = {
  digest: 'c'.repeat(64),
  riskLevel: 'blocked',
  requiresConfirmation: false,
  blocked: true,
  companionScripts: [],
  blockedBinaries: ['bin/tool.exe'],
  findings: [{
    severity: 'blocked',
    ruleId: 'blocked-binary',
    file: 'bin/tool.exe',
    line: 1,
    excerpt: '',
    summary: 'Disallowed binary executable detected.',
  }],
}

const INSTALLED_ALPHA: InstalledSkillEntry = {
  name: 'alpha',
  description: 'Alpha skill',
  scope: 'user',
  path: 'C:\\Users\\demo\\.dsh\\skills\\alpha',
  enabled: true,
  modelInvocable: false,
  userInvocable: true,
  lock: { source: 'https://github.com/owner/repo', sourceType: 'github', computedHash: 'a'.repeat(64) },
  lastAudit: { riskLevel: 'clean', digest: 'a'.repeat(64), companionScripts: [], findingCount: 0 },
  snapshots: [{ id: 'snap-1', digest: '0'.repeat(64), createdAt: 1000, version: '0.9.0' }],
  files: ['SKILL.md', 'notes.md'],
}

const INSTALLED_WORKSPACE: InstalledSkillEntry = {
  ...INSTALLED_ALPHA,
  name: 'ws-skill',
  scope: 'workspace',
  path: 'C:\\proj\\.dsh\\skills\\ws-skill',
  files: ['notes.md'],
}

const EXTERNAL_PATHFINDER: ExternalSkillEntry = {
  name: 'pathfinder',
  description: 'Layered reasoning guides',
  source: 'bundled',
  provider: 'dsh-pathfinder',
  path: 'C:\\pkg\\assets\\pathfinder',
  enabled: true,
  modelInvocable: false,
  userInvocable: true,
  packGuides: ['guides/engineering-architecture.md'],
}

function makeInspection(audit: SkillAuditReport = CLEAN_AUDIT): SkillMarketInspection {
  return {
    entry: ENTRY_ALPHA,
    files: [
      { path: 'SKILL.md', size: 32, binary: false, truncated: false, content: '# Alpha' },
      { path: 'scripts/setup.ps1', size: 20, binary: false, truncated: false, content: 'Write-Output "hi"' },
    ],
    audit,
    totalBytes: 52,
    origin: { source: 'https://github.com/owner/repo', sourceType: 'github', skillName: 'alpha', via: 'skills-sh' },
    diff: [{ path: 'SKILL.md', status: 'modified', binary: false }],
    packGuides: [],
  }
}

function fail(code: RemoteFailure['code'], message: string): { readonly ok: false; readonly error: RemoteFailure } {
  return { ok: false, error: { code, message, details: {} } as RemoteFailure }
}

const GOVERNANCE_REPORT: SkillGovernanceReport = {
  generatedAt: 1000,
  staleAfterDays: 30,
  budget: {
    activeModelSkillCount: 1,
    totalInstalledCount: 3,
    totalCatalogChars: 64,
    estimatedTokens: 16,
    budgetTokens: 2000,
    ratio: 0.008,
    status: 'healthy',
  },
  usage: {
    alpha: { totalCount: 3, modelCount: 2, manualCount: 1, lastUsedAt: 900, sessionCount: 1 },
  },
  overlaps: [],
  recommendations: [{
    id: 'demote-stale:managed:user:alpha',
    kind: 'demote-stale',
    skillName: 'alpha',
    targetKind: 'managed',
    scope: 'user',
    daysUnused: 45,
    suggestedAction: 'demote-to-manual',
  }],
}

function createHarness(overrides: {
  skillMarket?: Partial<Record<'listSources' | 'search' | 'inspect' | 'installSkill' | 'setSources', ReturnType<typeof vi.fn>>>
  skillManager?: Partial<Record<'listInventory' | 'getGovernance' | 'previewFile' | 'auditInstalled' | 'rollback' | 'setPolicy' | 'setExternalPolicy' | 'auditExternal' | 'uninstall', ReturnType<typeof vi.fn>>>
} = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const skillMarket = {
    listSources: vi.fn(async () => ({ ok: true as const, value: SOURCES })),
    search: vi.fn(async (sourceId: string): Promise<{ ok: true; value: SkillMarketSearchResult }> => ({
      ok: true,
      value: {
        sourceId,
        entries: [ENTRY_ALPHA],
        total: 2,
        nextOffset: 1,
        installedScopes: { [ENTRY_ALPHA.id]: ['user'] },
        warnings: [],
      },
    })),
    inspect: vi.fn(async () => ({ ok: true as const, value: makeInspection() })),
    installSkill: vi.fn(async () => ({
      ok: true as const,
      value: {
        entry: INSTALLED_ALPHA,
        audit: CLEAN_AUDIT,
        lock: INSTALLED_ALPHA.lock!,
      },
    })),
    setSources: vi.fn(async () => ({ ok: true as const, value: undefined })),
    ...overrides.skillMarket,
  }
  const skillManager = {
    listInventory: vi.fn(async () => ({
      ok: true as const,
      value: { managed: [INSTALLED_ALPHA, INSTALLED_WORKSPACE], external: [EXTERNAL_PATHFINDER] },
    })),
    getGovernance: vi.fn(async () => ({
      ok: true as const,
      value: GOVERNANCE_REPORT,
    })),
    previewFile: vi.fn(async ({ path }: { path: string }): Promise<{ ok: true; value: SkillFilePreview }> => ({
      ok: true,
      value: { path, size: 12, binary: false, truncated: false, content: `content:${path}` },
    })),
    auditInstalled: vi.fn(async (): Promise<{ ok: true; value: InstalledSkillAuditResult }> => ({
      ok: true,
      value: { name: 'alpha', scope: 'user', report: CLEAN_AUDIT, lockedHash: CLEAN_AUDIT.digest, tampered: false },
    })),
    rollback: vi.fn(async () => ({
      ok: true as const,
      value: { entry: INSTALLED_ALPHA, restored: INSTALLED_ALPHA.snapshots[0]! },
    })),
    setPolicy: vi.fn(async ({ enabled, modelInvocable }: { enabled: boolean; modelInvocable: boolean }) => ({
      ok: true as const,
      value: { ...INSTALLED_ALPHA, enabled, modelInvocable },
    })),
    setExternalPolicy: vi.fn(async ({ name, enabled, modelInvocable }: { name: string; enabled: boolean; modelInvocable: boolean }) => ({
      ok: true as const,
      value: { ...EXTERNAL_PATHFINDER, name, enabled, modelInvocable },
    })),
    auditExternal: vi.fn(async ({ name }: { name: string }): Promise<{ ok: true; value: InstalledSkillAuditResult }> => ({
      ok: true,
      value: { name, scope: 'user', report: WARN_AUDIT, tampered: false },
    })),
    uninstall: vi.fn(async () => ({ ok: true as const, value: { removed: true } })),
    ...overrides.skillManager,
  }
  new TestRemote(ctx, { skillMarket, skillManager })
  const controller = new SkillMarketController(ctx)
  const face = controller.face()
  return { ctx, controller, face, skillMarket, skillManager }
}

describe('skill-store helpers', () => {
  it('builds stable keys, suggested source ids, and workspace roots', () => {
    expect(skillKey({ scope: 'session', name: 'demo' })).toBe('session:demo:')
    expect(suggestSourceId('https://github.com/Owner/My_Repo/', 'github')).toBe('github-com-owner-my-repo')
    expect(suggestSourceId('///', 'well-known')).toBe('well-known')
    expect(workspacePathOf(INSTALLED_ALPHA)).toBeUndefined()
    expect(workspacePathOf(INSTALLED_WORKSPACE)).toBe('C:\\proj')
    expect(workspacePathOf({ scope: 'workspace', path: 'C:\\other\\path' })).toBeUndefined()
  })
})

describe('SkillMarketController', () => {
  it('loads sources and initial search, paginates, switches sources, and isolates source errors', async () => {
    const { face, skillMarket } = createHarness()
    face.ensure()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })
    expect(face.hooks.skillMarket.getSnapshot().selectedSourceId).toBe('skills-sh')

    // Load more appends entries and merges installedScopes.
    skillMarket.search.mockResolvedValueOnce({
      ok: true,
      value: {
        sourceId: 'skills-sh',
        entries: [{ ...ENTRY_ALPHA, id: 'owner/repo/beta', name: 'beta' }],
        total: 2,
        nextOffset: null,
        installedScopes: {},
        warnings: [],
      },
    })
    face.loadMore()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.result?.entries).toHaveLength(2) })
    // No-op when nextOffset is null.
    face.loadMore()

    // Select same source is a no-op; switching to another source isolates errors.
    face.selectSource('skills-sh')
    skillMarket.search.mockResolvedValueOnce(fail('skill-market/fetch-failed', 'network down'))
    face.selectSource('repo')
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('error') })
    expect(face.hooks.skillMarket.getSnapshot().listing?.error).toBe('network down')

    // Load-more error keeps status error cleanly.
    skillMarket.search.mockResolvedValueOnce({
      ok: true,
      value: { sourceId: 'repo', entries: [ENTRY_ALPHA], total: 2, nextOffset: 1, installedScopes: {}, warnings: [] },
    })
    face.refreshSearch()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })
    skillMarket.search.mockResolvedValueOnce(fail('skill-market/fetch-failed', 'page 2 failed'))
    face.loadMore()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.error).toBe('page 2 failed') })

    face.search('alpha')
    await vi.waitFor(() => { expect(skillMarket.search).toHaveBeenLastCalledWith('repo', { text: 'alpha', offset: 0, limit: 25 }) })
  })

  it('handles empty source list, listSources error, and installed list error', async () => {
    const { face, skillMarket, skillManager } = createHarness({
      skillMarket: { listSources: vi.fn(async () => fail('skill-market/fetch-failed', 'boom')) },
      skillManager: { listInventory: vi.fn(async () => fail('skill-manager/operation-failed', 'disk')) },
    })
    face.ensure()
    await vi.waitFor(() => {
      expect(face.hooks.skillMarket.getSnapshot().status).toBe('error')
      expect(face.hooks.skillMarket.getSnapshot().installedStatus).toBe('error')
    })

    // Empty source list clears selectedSourceId and ignores search/refresh.
    skillMarket.listSources.mockResolvedValueOnce({ ok: true, value: [] })
    skillManager.listInventory.mockResolvedValueOnce({ ok: true, value: { managed: [], external: [] } })
    face.reload()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })
    expect(face.hooks.skillMarket.getSnapshot().selectedSourceId).toBeNull()
    face.search('abc')
    face.refreshSearch()
    expect(skillMarket.search).not.toHaveBeenCalled()
  })

  it('inspects, switches detail tabs/scopes, and installs clean, confirmed-warn, and blocked entries', async () => {
    const { face, skillMarket } = createHarness()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })

    // No-op detail mutations while no inspection is open.
    face.setDetailTab('audit')
    face.selectInspectFile('SKILL.md')
    face.setInspectScope('session')
    face.setInspectWorkspacePath('C:\\proj')
    face.setInspectModelInvocable(true)
    face.retryInspect()
    face.installInspected(false)

    // Open inspection with warning audit.
    skillMarket.inspect.mockResolvedValueOnce({ ok: true, value: makeInspection(WARN_AUDIT) })
    face.openInspect('skills-sh', ENTRY_ALPHA)
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().inspection?.status).toBe('ready') })
    expect(face.hooks.skillMarket.getSnapshot().inspection?.selectedFile).toBe('SKILL.md')

    face.setDetailTab('audit')
    face.selectInspectFile('scripts/setup.ps1')
    expect(face.hooks.skillMarket.getSnapshot().inspection?.activeTab).toBe('files')
    expect(face.hooks.skillMarket.getSnapshot().inspection?.selectedFile).toBe('scripts/setup.ps1')

    // Scope changes: same scope no-op, workspace with empty path skips inspect, workspace with path inspects.
    face.setInspectScope('user')
    face.setInspectScope('workspace')
    expect(skillMarket.inspect).toHaveBeenCalledTimes(1)
    face.setInspectWorkspacePath('C:\\proj')
    face.setInspectModelInvocable(true)
    skillMarket.inspect.mockResolvedValueOnce({ ok: true, value: makeInspection(WARN_AUDIT) })
    face.retryInspect()
    await vi.waitFor(() => { expect(skillMarket.inspect).toHaveBeenCalledTimes(2) })
    expect(skillMarket.inspect).toHaveBeenLastCalledWith('skills-sh', ENTRY_ALPHA.id, {
      scope: 'workspace', workspacePath: 'C:\\proj', refresh: true,
    })

    // Confirm and install warned package -> sends acknowledgedAuditDigest.
    face.installInspected(true)
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'installed', name: 'alpha' }) })
    expect(skillMarket.installSkill).toHaveBeenCalledWith('skills-sh', ENTRY_ALPHA.id, {
      scope: 'workspace', workspacePath: 'C:\\proj', modelInvocable: true, acknowledgedAuditDigest: WARN_AUDIT.digest,
    })
    face.dismissNotice()
    expect(face.hooks.skillMarket.getSnapshot().notice).toBeNull()

    // Install error surfaces notice.
    skillMarket.installSkill.mockResolvedValueOnce(fail('skill-market/confirmation-required', 'confirm needed'))
    face.installInspected(false)
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'confirm needed' }) })

    // Blocked audit refuses install without calling remote.
    skillMarket.inspect.mockResolvedValueOnce({ ok: true, value: makeInspection(BLOCKED_AUDIT) })
    face.setInspectScope('session')
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().inspection?.value?.audit.blocked).toBe(true) })
    const callsBeforeBlocked = skillMarket.installSkill.mock.calls.length
    face.installInspected(true)
    expect(skillMarket.installSkill).toHaveBeenCalledTimes(callsBeforeBlocked)

    // Inspect failure surfaces error state.
    skillMarket.inspect.mockResolvedValueOnce(fail('skill-market/fetch-failed', 'inspect failed'))
    face.retryInspect()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().inspection?.status).toBe('error') })

    // Inspect returning no SKILL.md selects first file or null.
    skillMarket.inspect.mockResolvedValueOnce({
      ok: true,
      value: { ...makeInspection(CLEAN_AUDIT), files: [] },
    })
    face.retryInspect()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().inspection?.selectedFile).toBeNull() })

    face.closeInspect()
    expect(face.hooks.skillMarket.getSnapshot().inspection).toBeNull()
  })

  it('manages installed skills: detail preview, live audit, rollback, policy switches, and uninstall', async () => {
    const { face, skillManager } = createHarness()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installed).toHaveLength(2) })

    // No-op installed detail actions before opening one.
    face.previewInstalledFile('SKILL.md')
    face.auditInstalledSkill()
    face.rollbackInstalledSkill()
    face.requestUninstall(true)
    face.confirmUninstall()

    face.setMode('installed')
    face.openInstalledDetail(INSTALLED_ALPHA)
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.filePreview?.content).toBe('content:SKILL.md') })

    // Preview another file & error branch.
    skillManager.previewFile.mockResolvedValueOnce(fail('skill-manager/not-found', 'gone'))
    face.previewInstalledFile('notes.md')
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'gone' }) })

    // Live audit success & error.
    face.auditInstalledSkill()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.liveAudit?.tampered).toBe(false) })
    skillManager.auditInstalled.mockResolvedValueOnce(fail('skill-manager/operation-failed', 'audit err'))
    face.auditInstalledSkill()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'audit err' }) })

    // Rollback success & error.
    face.rollbackInstalledSkill('snap-1')
    await vi.waitFor(() => {
      expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'rolled-back', name: 'alpha', snapshot: 'snap-1' })
    })
    skillManager.rollback.mockResolvedValueOnce(fail('skill-manager/snapshot-not-found', 'missing snap'))
    face.rollbackInstalledSkill()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'missing snap' }) })

    // Policy toggle success & error (also with workspacePath on workspace skill).
    face.toggleInstalledPolicy(INSTALLED_ALPHA, { modelInvocable: true })
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.entry.modelInvocable).toBe(true) })
    skillManager.setPolicy.mockResolvedValueOnce(fail('skill-manager/operation-failed', 'policy err'))
    face.toggleInstalledPolicy(INSTALLED_WORKSPACE, { enabled: false })
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'policy err' }) })

    // Uninstall error then success.
    face.requestUninstall(true)
    expect(face.hooks.skillMarket.getSnapshot().installedDetail?.confirmUninstall).toBe(true)
    skillManager.uninstall.mockResolvedValueOnce(fail('skill-manager/operation-failed', 'locked'))
    face.confirmUninstall()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'locked' }) })

    skillManager.listInventory.mockResolvedValueOnce({ ok: true, value: { managed: [INSTALLED_WORKSPACE], external: [] } })
    face.confirmUninstall()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'uninstalled', name: 'alpha' }) })
    expect(face.hooks.skillMarket.getSnapshot().installedDetail).toBeNull()

    // External policy toggle (success, duplicate guard, failure) and external audit (success, duplicate guard, failure).
    const otherExternal: ExternalSkillEntry = { ...EXTERNAL_PATHFINDER, name: 'office', packGuides: [] }
    const { controller: extCtrl, face: extFace, skillManager: extMgr } = createHarness({
      skillManager: {
        listInventory: vi.fn(async () => ({
          ok: true as const,
          value: { managed: [], external: [EXTERNAL_PATHFINDER, otherExternal] },
        })),
      },
    })
    extFace.ensure()
    await vi.waitFor(() => { expect(extFace.hooks.skillMarket.getSnapshot().external).toHaveLength(2) })
    extFace.toggleExternalPolicy(EXTERNAL_PATHFINDER, { enabled: false })
    extFace.toggleExternalPolicy(EXTERNAL_PATHFINDER, { enabled: true })
    expect(extMgr.setExternalPolicy).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(extFace.hooks.skillMarket.getSnapshot().external.find(i => i.name === 'pathfinder')?.enabled).toBe(false)
    })
    extMgr.setExternalPolicy.mockResolvedValueOnce(fail('skill-manager/operation-failed', 'ext policy err'))
    extFace.toggleExternalPolicy(otherExternal, { modelInvocable: true })
    await vi.waitFor(() => {
      expect(extFace.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'ext policy err' })
    })
    extFace.auditExternalSkill(EXTERNAL_PATHFINDER)
    extFace.auditExternalSkill(EXTERNAL_PATHFINDER)
    expect(extMgr.auditExternal).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(extFace.hooks.skillMarket.getSnapshot().externalAudits.pathfinder?.report.riskLevel).toBe('warn')
      expect(extFace.hooks.skillMarket.getSnapshot().external.find(i => i.name === 'pathfinder')?.lastAudit?.riskLevel).toBe('warn')
    })
    extMgr.auditExternal.mockResolvedValueOnce(fail('skill-manager/operation-failed', 'ext audit err'))
    extFace.auditExternalSkill(otherExternal)
    await vi.waitFor(() => {
      expect(extFace.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'ext audit err' })
    })
    let resolveExtPolicy!: (v: { ok: true; value: ExternalSkillEntry }) => void
    let resolveExtAudit!: (v: { ok: true; value: InstalledSkillAuditResult }) => void
    extMgr.setExternalPolicy.mockImplementationOnce(() => new Promise((r) => { resolveExtPolicy = r }))
    extMgr.auditExternal.mockImplementationOnce(() => new Promise((r) => { resolveExtAudit = r }))
    extFace.toggleExternalPolicy(EXTERNAL_PATHFINDER, { enabled: true })
    extFace.auditExternalSkill(otherExternal)
    extCtrl.dispose()
    resolveExtPolicy({ ok: true, value: EXTERNAL_PATHFINDER })
    resolveExtAudit({ ok: true, value: { name: 'office', scope: 'user', report: CLEAN_AUDIT, tampered: false } })
    await Promise.resolve()

    // Open workspace skill without SKILL.md (falls back to first file) then close.
    face.openInstalledDetail({ ...INSTALLED_WORKSPACE, files: [] })
    expect(face.hooks.skillMarket.getSnapshot().installedDetail?.selectedFile).toBeNull()
    face.openInstalledDetail(INSTALLED_WORKSPACE)
    await vi.waitFor(() => {
      expect(skillManager.previewFile).toHaveBeenLastCalledWith({
        name: 'ws-skill', scope: 'workspace', path: 'notes.md', workspacePath: 'C:\\proj',
      })
    })
    face.closeInstalledDetail()
    expect(face.hooks.skillMarket.getSnapshot().installedDetail).toBeNull()
  })

  it('adds and removes sources and classifies setSources failures', async () => {
    const { face, skillMarket } = createHarness()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })

    face.toggleSourcesModal()
    expect(face.hooks.skillMarket.getSnapshot().editingSources).toBe(true)

    // Blank URL is ignored.
    face.addSource()
    expect(skillMarket.setSources).not.toHaveBeenCalled()

    // Add source with suggested id & optional title.
    face.editSourceDraft({ kind: 'github', url: 'acme/skills', title: 'Acme' })
    face.addSource()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().sourceDraft.url).toBe('') })
    expect(skillMarket.setSources).toHaveBeenCalledWith([
      { id: 'skills-sh', kind: 'skills-sh', url: 'https://skills.sh', title: 'skills.sh' },
      { id: 'repo', kind: 'github', url: 'owner/repo' },
      { id: 'acme-skills', kind: 'github', url: 'acme/skills', title: 'Acme' },
    ])

    // Explicit id + error classifications.
    for (const [code, expected] of [
      ['skill-market/blocked-host', 'blocked'],
      ['skill-market/invalid-source', 'invalid'],
      ['skill-market/unavailable', 'unavailable'],
      ['skill-market/fetch-failed', 'failed'],
    ] as const) {
      skillMarket.setSources.mockResolvedValueOnce(fail(code, 'err'))
      face.editSourceDraft({ id: 'custom', kind: 'well-known', url: 'https://x.example', title: '' })
      face.addSource()
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().sourceFailure).toBe(expected) })
    }

    // Remove source with title so the remaining untitled source exercises the title-free serialization branch.
    face.removeSource('skills-sh')
    await vi.waitFor(() => {
      expect(skillMarket.setSources).toHaveBeenLastCalledWith([
        { id: 'repo', kind: 'github', url: 'owner/repo' },
      ])
      expect(face.hooks.skillMarket.getSnapshot().savingSources).toBe(false)
    })

    // In-flight saveSources blocks duplicate removeSource.
    let resolveSave!: (value: { ok: true; value: undefined }) => void
    skillMarket.setSources.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve }))
    face.removeSource('repo')
    face.removeSource('repo')
    await vi.waitFor(() => { expect(skillMarket.setSources).toHaveBeenCalledTimes(7) })
    resolveSave({ ok: true, value: undefined })
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().savingSources).toBe(false) })
    expect(skillMarket.setSources).toHaveBeenCalledTimes(7)
  })

  it('ignores late settlements after disposal and refreshes on host invalidations', async () => {
    let resolveList!: (value: { ok: true; value: SkillMarketSourceSummary[] }) => void
    const { controller, face, skillMarket } = createHarness({
      skillMarket: { listSources: vi.fn(() => new Promise((resolve) => { resolveList = resolve })) },
    })
    face.ensure()
    controller.dispose()
    resolveList({ ok: true, value: SOURCES })
    await Promise.resolve()
    expect(face.hooks.skillMarket.getSnapshot().status).toBe('loading')
    expect(skillMarket.search).not.toHaveBeenCalled()
  })

  it('covers stale async drops, clean user install, mode switching, and mid-flight closures/disposals', async () => {
    // 1. Mode switch to discover, selectSource/refreshSearch with null listing, connectionReset when active,
    //    and loadInstalled clearing an installedDetail whose entry vanished.
    {
      const { controller, face, skillMarket, skillManager } = createHarness()
      face.ensure()
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })
      face.setMode('discover')
      controller.connectionReset()
      await vi.waitFor(() => { expect(skillMarket.listSources).toHaveBeenCalledTimes(2) })

      // Force listing null via empty sources then restore and selectSource / refreshSearch without a listing.
      skillMarket.listSources.mockResolvedValueOnce({ ok: true, value: [] })
      controller.sourcesChanged()
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing).toBeNull() })
      face.selectSource('skills-sh')
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })

      // Open installedDetail then have loadInstalled return [] so refreshedDetail is undefined.
      face.openInstalledDetail(INSTALLED_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
      skillManager.listInventory.mockResolvedValueOnce({ ok: true, value: { managed: [], external: [] } })
      controller.installedChanged()
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail).toBeNull() })

      // Refresh search when listing is null (selectedSourceId present, listing cleared).
      controller.store.set({ ...controller.store.getSnapshot(), selectedSourceId: 'skills-sh', listing: null })
      face.refreshSearch()
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })
    }

    // 2. Clean user-scope install (no workspacePath, no acknowledgeRisk) + closing inspection mid-install
    //    with listing null, plus superseded search / loadMore / inspect / preview / audit / rollback / uninstall.
    {
      let resolveInstall!: (value: { ok: true; value: { entry: InstalledSkillEntry; audit: SkillAuditReport; lock: NonNullable<InstalledSkillEntry['lock']> } }) => void
      let resolveAudit!: (value: { ok: true; value: InstalledSkillAuditResult }) => void
      let resolveRollback!: (value: { ok: true; value: { entry: InstalledSkillEntry; restored: InstalledSkillEntry['snapshots'][number] } }) => void
      let resolveRollbackFail!: (value: { ok: false; error: RemoteFailure }) => void
      let resolveUninstallFail!: (value: { ok: false; error: RemoteFailure }) => void
      let resolvePreview!: (value: { ok: true; value: SkillFilePreview }) => void
      const { controller, face, skillMarket, skillManager } = createHarness()
      face.ensure()
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })

      // Clean user-scope install with listing=null and inspection closed before install resolves.
      face.openInspect('skills-sh', ENTRY_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().inspection?.status).toBe('ready') })
      controller.store.set({ ...controller.store.getSnapshot(), listing: null })
      skillMarket.installSkill.mockImplementationOnce(() => new Promise((resolve) => { resolveInstall = resolve }))
      face.installInspected(false)
      face.closeInspect()
      resolveInstall({ ok: true, value: { entry: INSTALLED_ALPHA, audit: CLEAN_AUDIT, lock: INSTALLED_ALPHA.lock! } })
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'installed', name: 'alpha' }) })

      // Close installed detail mid preview / audit / rollback (ok + error) / uninstall (error).
      face.openInstalledDetail(INSTALLED_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })

      skillManager.previewFile.mockImplementationOnce(() => new Promise((resolve) => { resolvePreview = resolve }))
      face.previewInstalledFile('notes.md')
      face.closeInstalledDetail()
      resolvePreview({ ok: true, value: { path: 'notes.md', size: 1, binary: false, truncated: false, content: 'x' } })
      await Promise.resolve()

      face.openInstalledDetail(INSTALLED_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
      skillManager.auditInstalled.mockImplementationOnce(() => new Promise((resolve) => { resolveAudit = resolve }))
      face.auditInstalledSkill()
      face.closeInstalledDetail()
      resolveAudit({ ok: true, value: { name: 'alpha', scope: 'user', report: CLEAN_AUDIT, lockedHash: CLEAN_AUDIT.digest, tampered: false } })
      await Promise.resolve()

      face.openInstalledDetail(INSTALLED_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
      skillManager.rollback.mockImplementationOnce(() => new Promise((resolve) => { resolveRollback = resolve }))
      face.rollbackInstalledSkill('snap-1')
      face.closeInstalledDetail()
      resolveRollback({ ok: true, value: { entry: INSTALLED_ALPHA, restored: INSTALLED_ALPHA.snapshots[0]! } })
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'rolled-back', name: 'alpha', snapshot: 'snap-1' }) })

      face.openInstalledDetail(INSTALLED_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
      skillManager.rollback.mockImplementationOnce(() => new Promise((resolve) => { resolveRollbackFail = resolve }))
      face.rollbackInstalledSkill('snap-1')
      face.closeInstalledDetail()
      resolveRollbackFail(fail('skill-manager/snapshot-not-found', 'gone'))
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'gone' }) })

      face.openInstalledDetail(INSTALLED_ALPHA)
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
      skillManager.uninstall.mockImplementationOnce(() => new Promise((resolve) => { resolveUninstallFail = resolve }))
      face.confirmUninstall()
      face.closeInstalledDetail()
      resolveUninstallFail(fail('skill-manager/operation-failed', 'busy'))
      await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'busy' }) })

      // Policy toggle while installedDetail is closed -> updates installed[] without touching detail.
      face.toggleInstalledPolicy(INSTALLED_ALPHA, { enabled: false })
      await vi.waitFor(() => {
        expect(face.hooks.skillMarket.getSnapshot().installed.find(i => i.name === 'alpha')?.enabled).toBe(false)
      })
    }

    // 3. Disposal mid-flight across search, loadMore, inspect, install, preview, audit, rollback, uninstall,
    //    and saveSources (both before and after loadSources).
    {
      const disposals: Array<() => Promise<void>> = [
        async () => {
          let res!: (v: { ok: true; value: SkillMarketSearchResult }) => void
          const { controller, face, skillMarket } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })
          skillMarket.search.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.search('late')
          controller.dispose()
          res({ ok: true, value: { sourceId: 'skills-sh', entries: [], total: 0, nextOffset: null, installedScopes: {}, warnings: [] } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: SkillMarketSearchResult }) => void
          const { controller, face, skillMarket } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().listing?.status).toBe('ready') })
          skillMarket.search.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.loadMore()
          controller.dispose()
          res({ ok: true, value: { sourceId: 'skills-sh', entries: [], total: 2, nextOffset: null, installedScopes: {}, warnings: [] } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: SkillMarketInspection }) => void
          const { controller, face, skillMarket } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })
          skillMarket.inspect.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.openInspect('skills-sh', ENTRY_ALPHA)
          controller.dispose()
          res({ ok: true, value: makeInspection() })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: { entry: InstalledSkillEntry; audit: SkillAuditReport; lock: NonNullable<InstalledSkillEntry['lock']> } }) => void
          const { controller, face, skillMarket } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })
          face.openInspect('skills-sh', ENTRY_ALPHA)
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().inspection?.status).toBe('ready') })
          skillMarket.installSkill.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.installInspected(false)
          controller.dispose()
          res({ ok: true, value: { entry: INSTALLED_ALPHA, audit: CLEAN_AUDIT, lock: INSTALLED_ALPHA.lock! } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: SkillFilePreview }) => void
          const { controller, face, skillManager } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installed).toHaveLength(2) })
          skillManager.previewFile.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.openInstalledDetail(INSTALLED_ALPHA)
          controller.dispose()
          res({ ok: true, value: { path: 'SKILL.md', size: 1, binary: false, truncated: false, content: 'x' } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: InstalledSkillAuditResult }) => void
          const { controller, face, skillManager } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installed).toHaveLength(2) })
          face.openInstalledDetail(INSTALLED_ALPHA)
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
          skillManager.auditInstalled.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.auditInstalledSkill()
          controller.dispose()
          res({ ok: true, value: { name: 'alpha', scope: 'user', report: CLEAN_AUDIT, lockedHash: CLEAN_AUDIT.digest, tampered: false } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: { entry: InstalledSkillEntry; restored: InstalledSkillEntry['snapshots'][number] } }) => void
          const { controller, face, skillManager } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installed).toHaveLength(2) })
          face.openInstalledDetail(INSTALLED_ALPHA)
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
          skillManager.rollback.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.rollbackInstalledSkill('snap-1')
          controller.dispose()
          res({ ok: true, value: { entry: INSTALLED_ALPHA, restored: INSTALLED_ALPHA.snapshots[0]! } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: { removed: boolean } }) => void
          const { controller, face, skillManager } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installed).toHaveLength(2) })
          face.openInstalledDetail(INSTALLED_ALPHA)
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedDetail?.fileLoading).toBe(false) })
          skillManager.uninstall.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.confirmUninstall()
          controller.dispose()
          res({ ok: true, value: { removed: true } })
          await Promise.resolve()
        },
        async () => {
          let res!: (v: { ok: true; value: undefined }) => void
          const { controller, face, skillMarket } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })
          skillMarket.setSources.mockImplementationOnce(() => new Promise((r) => { res = r }))
          face.removeSource('repo')
          controller.dispose()
          res({ ok: true, value: undefined })
          await Promise.resolve()
        },
        async () => {
          let resList!: (v: { ok: true; value: SkillMarketSourceSummary[] }) => void
          const { controller, face, skillMarket } = createHarness()
          face.ensure()
          await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })
          skillMarket.listSources.mockImplementationOnce(() => new Promise((r) => { resList = r }))
          face.removeSource('repo')
          await vi.waitFor(() => { expect(skillMarket.listSources).toHaveBeenCalledTimes(2) })
          controller.dispose()
          resList({ ok: true, value: SOURCES })
          await Promise.resolve()
        },
      ]
      for (const run of disposals) await run()
    }
  })

  it('handles stale inspection drop, concurrent policy guard, and disposal mid-mutation', async () => {
    let resolveInspect!: (value: { ok: true; value: SkillMarketInspection }) => void
    let resolvePolicy!: (value: { ok: true; value: InstalledSkillEntry }) => void
    const { controller, face, skillMarket, skillManager } = createHarness()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().status).toBe('ready') })

    // Close inspection before inspect resolves -> late response ignored.
    skillMarket.inspect.mockImplementationOnce(() => new Promise((resolve) => { resolveInspect = resolve }))
    face.openInspect('skills-sh', ENTRY_ALPHA)
    face.closeInspect()
    resolveInspect({ ok: true, value: makeInspection() })
    await Promise.resolve()
    expect(face.hooks.skillMarket.getSnapshot().inspection).toBeNull()

    // Concurrent policy toggle for the same skill is ignored while first is in flight.
    skillManager.setPolicy.mockImplementationOnce(() => new Promise((resolve) => { resolvePolicy = resolve }))
    face.toggleInstalledPolicy(INSTALLED_ALPHA, { enabled: false })
    face.toggleInstalledPolicy(INSTALLED_ALPHA, { enabled: true })
    expect(skillManager.setPolicy).toHaveBeenCalledTimes(1)
    controller.dispose()
    resolvePolicy({ ok: true, value: { ...INSTALLED_ALPHA, enabled: false } })
    await Promise.resolve()
    expect(face.hooks.skillMarket.getSnapshot().busyPolicyKeys).toHaveLength(1)
  })

  it('loads governance gracefully on failure and applies managed/external recommendations with guards', async () => {
    // Governance failure keeps inventory ready with governance: null.
    const failedGov = createHarness({
      skillManager: { getGovernance: vi.fn(async () => fail('skill-manager/operation-failed', 'unavailable')) },
    })
    failedGov.face.ensure()
    await vi.waitFor(() => { expect(failedGov.face.hooks.skillMarket.getSnapshot().installedStatus).toBe('ready') })
    expect(failedGov.face.hooks.skillMarket.getSnapshot().governance).toBeNull()

    const { controller, face, skillManager } = createHarness()
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().governance).toEqual(GOVERNANCE_REPORT) })

    const managedRec: SkillGovernanceRecommendation = {
      id: 'rec-ws',
      kind: 'demote-stale',
      skillName: 'ws-skill',
      targetKind: 'managed',
      scope: 'workspace',
      workspacePath: 'C:\\proj',
      daysUnused: 40,
      suggestedAction: 'demote-to-manual',
    }
    face.applyRecommendation(managedRec, 'demote-to-manual')
    await vi.waitFor(() => {
      expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({
        kind: 'governance-applied', name: 'ws-skill', mode: 'demote-to-manual',
      })
    })
    expect(skillManager.setPolicy).toHaveBeenCalledWith({
      name: 'ws-skill', scope: 'workspace', workspacePath: 'C:\\proj', enabled: true, modelInvocable: false,
    })

    // Managed recommendation without explicit scope defaults to user, and error path surfaces notice.
    skillManager.setPolicy.mockResolvedValueOnce(fail('skill-manager/operation-failed', 'denied'))
    face.applyRecommendation({
      id: 'rec-default', kind: 'resolve-shadow', skillName: 'alpha', targetKind: 'managed', suggestedAction: 'disable',
    }, 'disable')
    await vi.waitFor(() => {
      expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({ kind: 'error', reason: 'denied' })
    })
    expect(skillManager.setPolicy).toHaveBeenLastCalledWith({
      name: 'alpha', scope: 'user', enabled: false, modelInvocable: false,
    })

    // External recommendation with workspacePath.
    face.applyRecommendation({
      id: 'rec-ext', kind: 'resolve-overlap', skillName: 'pathfinder', targetKind: 'external',
      workspacePath: 'C:\\proj', suggestedAction: 'demote-to-manual',
    }, 'disable')
    await vi.waitFor(() => {
      expect(face.hooks.skillMarket.getSnapshot().notice).toEqual({
        kind: 'governance-applied', name: 'pathfinder', mode: 'disable',
      })
    })
    expect(skillManager.setExternalPolicy).toHaveBeenCalledWith({
      name: 'pathfinder', workspacePath: 'C:\\proj', enabled: false, modelInvocable: false,
    })

    // Concurrent duplicate recommendation id is ignored, and disposal suppresses late settlement.
    let resolveExt!: (v: { ok: true; value: ExternalSkillEntry }) => void
    skillManager.setExternalPolicy.mockImplementationOnce(() => new Promise((r) => { resolveExt = r }))
    const extRec: SkillGovernanceRecommendation = {
      id: 'rec-inflight', kind: 'demote-stale', skillName: 'pathfinder', targetKind: 'external', suggestedAction: 'demote-to-manual',
    }
    face.applyRecommendation(extRec, 'demote-to-manual')
    face.applyRecommendation(extRec, 'disable')
    expect(skillManager.setExternalPolicy).toHaveBeenCalledTimes(2)
    controller.dispose()
    resolveExt({ ok: true, value: EXTERNAL_PATHFINDER })
    await Promise.resolve()
    expect(face.hooks.skillMarket.getSnapshot().busyRecommendationIds).toContain('rec-inflight')
  })

  it('passes active workspacePath from optional workspaces/sessions services and preserves modelInvocable when disabling', async () => {
    const { ctx, face, skillManager } = createHarness()
    ctx.provide('workspaces', {
      list: {
        getSnapshot: () => ({
          items: [
            { path: 'C:\\ws-old', sessionIds: ['s1'] },
            { path: 'C:\\ws-new', sessionIds: ['s2'] },
          ],
        }),
      },
    })
    ctx.provide('sessions', {
      list: {
        getSnapshot: () => ({
          byId: {
            s1: { updatedAt: 100 },
            s2: { updatedAt: 500 },
          },
        }),
      },
    })
    face.ensure()
    await vi.waitFor(() => { expect(face.hooks.skillMarket.getSnapshot().installedStatus).toBe('ready') })
    expect(skillManager.listInventory).toHaveBeenCalledWith({ workspacePath: 'C:\\ws-new' })
    expect(skillManager.getGovernance).toHaveBeenCalledWith({ workspacePath: 'C:\\ws-new' })

    // Managed disable preserves existing modelInvocable: true.
    const autoSkill: InstalledSkillEntry = { ...INSTALLED_ALPHA, name: 'auto-skill', modelInvocable: true }
    skillManager.listInventory.mockResolvedValueOnce({
      ok: true, value: { managed: [autoSkill], external: [{ ...EXTERNAL_PATHFINDER, modelInvocable: true }] },
    })
    face.reload()
    await vi.waitFor(() => {
      expect(face.hooks.skillMarket.getSnapshot().installed.some(item => item.name === 'auto-skill')).toBe(true)
    })

    face.applyRecommendation({
      id: 'rec-disable-m', kind: 'resolve-shadow', skillName: 'auto-skill', targetKind: 'managed', scope: 'user', suggestedAction: 'disable',
    }, 'disable')
    await vi.waitFor(() => {
      expect(skillManager.setPolicy).toHaveBeenCalledWith({
        name: 'auto-skill', scope: 'user', enabled: false, modelInvocable: true,
      })
    })

    face.applyRecommendation({
      id: 'rec-disable-e', kind: 'resolve-shadow', skillName: 'pathfinder', targetKind: 'external', suggestedAction: 'disable',
    }, 'disable')
    await vi.waitFor(() => {
      expect(skillManager.setExternalPolicy).toHaveBeenCalledWith({
        name: 'pathfinder', enabled: false, modelInvocable: true,
      })
    })

    // Single workspace + missing sessions fallback + disabling unknown skill defaults modelInvocable to false.
    const single = createHarness()
    single.ctx.provide('workspaces', {
      list: { getSnapshot: () => ({ items: [{ path: 'C:\\only' }] }) },
    })
    single.face.ensure()
    await vi.waitFor(() => { expect(single.skillManager.listInventory).toHaveBeenCalledWith({ workspacePath: 'C:\\only' }) })

    const fallback = createHarness()
    fallback.ctx.provide('workspaces', {
      list: { getSnapshot: () => ({ items: [{ path: 'C:\\first' }, { path: 'C:\\second' }] }) },
    })
    fallback.face.ensure()
    await vi.waitFor(() => { expect(fallback.skillManager.listInventory).toHaveBeenCalledWith({ workspacePath: 'C:\\first' }) })

    // Multi-workspace with sessions lacking updatedAt falls back to createdAt / 0 and skips empty sessionIds.
    const createdOnly = createHarness()
    createdOnly.ctx.provide('workspaces', {
      list: {
        getSnapshot: () => ({
          items: [
            { path: 'C:\\empty' },
            { path: 'C:\\created', sessionIds: ['sc', 'sn'] },
          ],
        }),
      },
    })
    createdOnly.ctx.provide('sessions', {
      list: {
        getSnapshot: () => ({
          byId: { sc: { createdAt: 50 } },
        }),
      },
    })
    createdOnly.face.ensure()
    await vi.waitFor(() => { expect(createdOnly.skillManager.listInventory).toHaveBeenCalledWith({ workspacePath: 'C:\\created' }) })

    const noMatches = createHarness()
    noMatches.ctx.provide('workspaces', {
      list: {
        getSnapshot: () => ({
          items: [
            { path: 'C:\\a', sessionIds: [] },
            { path: 'C:\\b', sessionIds: [] },
          ],
        }),
      },
    })
    noMatches.ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: {} }) } })
    noMatches.face.ensure()
    await vi.waitFor(() => { expect(noMatches.skillManager.listInventory).toHaveBeenCalledWith({ workspacePath: 'C:\\a' }) })

    fallback.face.applyRecommendation({
      id: 'rec-disable-ws', kind: 'resolve-shadow', skillName: 'ws-skill', targetKind: 'managed', scope: 'workspace', workspacePath: 'C:\\proj', suggestedAction: 'disable',
    }, 'disable')
    await vi.waitFor(() => {
      expect(fallback.skillManager.setPolicy).toHaveBeenCalledWith({
        name: 'ws-skill', scope: 'workspace', workspacePath: 'C:\\proj', enabled: false, modelInvocable: false,
      })
    })
    fallback.face.applyRecommendation({
      id: 'rec-disable-missing-m', kind: 'resolve-shadow', skillName: 'ghost-m', targetKind: 'managed', suggestedAction: 'disable',
    }, 'disable')
    await vi.waitFor(() => {
      expect(fallback.skillManager.setPolicy).toHaveBeenCalledWith({
        name: 'ghost-m', scope: 'user', enabled: false, modelInvocable: false,
      })
    })
    fallback.face.applyRecommendation({
      id: 'rec-disable-missing-e', kind: 'resolve-shadow', skillName: 'ghost-e', targetKind: 'external', suggestedAction: 'disable',
    }, 'disable')
    await vi.waitFor(() => {
      expect(fallback.skillManager.setExternalPolicy).toHaveBeenCalledWith({
        name: 'ghost-e', enabled: false, modelInvocable: false,
      })
    })
  })
})
