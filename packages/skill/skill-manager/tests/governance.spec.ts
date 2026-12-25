/** Pure governance engine and `SkillManager.getGovernance` lifecycle & persistence tests. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { type SessionEventMap, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DAY_MS, aggregateSkillUsage, buildGovernanceRecommendations, computeCatalogBudget,
  detectDescriptionOverlaps, estimateCatalogTokens, pruneSessionUsage, tokenizeDescription,
  type GovernanceSkillCandidate,
} from '../src/governance.ts'
import SkillManager, { type Config } from '../src/index.ts'
import { skillStateKey } from '../src/state.ts'

type CallId = SessionEventMap['tool/call']['callId']
type MessageId = SessionEventMap['user/message']['id']

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-skill-gov-'))
  tempDirs.push(root)
  return root
}

function skillDoc(name: string, description: string): string {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', 'Guide body.', ''].join('\n')
}

async function mountWithSessions(overrides: Partial<Config> = {}, initialState?: unknown) {
  const root = await tempRoot()
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const stateDir = join(root, 'state')
  await mkdir(workspace, { recursive: true })
  if (initialState !== undefined) {
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'state.json'), JSON.stringify(initialState), 'utf8')
  }
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SkillManager, {
    dshHome: home,
    stateDir,
    maxSkillBytes: 16 * 1024,
    maxFiles: 16,
    maxSnapshotsPerSkill: 2,
    maxPreviewFileBytes: 4096,
    catalogTokenBudget: 2000,
    staleAfterDays: 30,
    overlapThreshold: 0.45,
    maxTrackedSessions: 10,
    ...overrides,
  })
  return { ctx, manager: ctx.skillManager, sessions: ctx.sessions, home, workspace, stateDir }
}

describe('governance pure helpers', () => {
  it('estimates tokens deterministically for empty, ASCII, and CJK descriptions', () => {
    expect(estimateCatalogTokens('')).toBe(0)
    expect(estimateCatalogTokens('abcd')).toBe(1)
    expect(estimateCatalogTokens('abcde')).toBe(2)
    // CJK ideographs across BMP/Ext-A/Compatibility ranges.
    expect(estimateCatalogTokens('中文㐀豈')).toBe(Math.ceil(3 * 0.7))
    expect(estimateCatalogTokens('中文 test')).toBe(Math.ceil(2 * 0.7 + 5 / 4))
  })

  it('aggregates persisted and live usage without double-counting and prunes old sessions', () => {
    const persisted = {
      s1: { skills: { alpha: { modelCount: 2, manualCount: 0, lastUsedAt: 100 } } },
      s2: {
        skills: {
          alpha: { modelCount: 0, manualCount: 1, lastUsedAt: 200 },
          zero: { modelCount: 0, manualCount: 0, lastUsedAt: 50 },
        },
      },
      empty: { skills: {} },
    }
    const live = {
      s1: {
        skills: {
          alpha: { modelCount: 5, manualCount: 1, lastUsedAt: 300 },
          beta: { modelCount: 1, manualCount: 0, lastUsedAt: 250 },
        },
      },
      s3: { skills: { alpha: { modelCount: 1, manualCount: 0, lastUsedAt: 400 } } },
    }
    const usage = aggregateSkillUsage(persisted, live)
    expect(usage).toEqual({
      alpha: { totalCount: 8, modelCount: 6, manualCount: 2, lastUsedAt: 400, sessionCount: 3 },
      beta: { totalCount: 1, modelCount: 1, manualCount: 0, lastUsedAt: 250, sessionCount: 1 },
    })

    const pruned = pruneSessionUsage({
      a: { skills: { x: { modelCount: 1, manualCount: 0, lastUsedAt: 10 }, y: { modelCount: 1, manualCount: 0, lastUsedAt: 5 } } },
      b: { skills: { x: { modelCount: 1, manualCount: 0, lastUsedAt: 30 } } },
      c: { skills: { x: { modelCount: 1, manualCount: 0, lastUsedAt: 30 } } },
      d: { skills: {} },
    }, 2)
    expect(Object.keys(pruned)).toEqual(['c', 'b'])
  })

  it('computes catalog budget across healthy, elevated, and over-budget thresholds with dedup and clamping', () => {
    const longDesc = 'a'.repeat(600)
    const candidates: GovernanceSkillCandidate[] = [
      { name: 'alpha', description: longDesc, enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
      { name: 'alpha', description: 'short', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'workspace' },
      { name: 'manual', description: 'manual only', enabled: true, modelInvocable: false, targetKind: 'managed', scope: 'user' },
      { name: 'off', description: 'disabled', enabled: false, modelInvocable: true, targetKind: 'external', sourceLabel: 'bundled' },
      { name: 'ext', description: 'external short', enabled: true, modelInvocable: true, targetKind: 'external', sourceLabel: 'bundled' },
    ]
    const healthy = computeCatalogBudget(candidates, 2000)
    expect(healthy.activeModelSkillCount).toBe(2)
    expect(healthy.totalInstalledCount).toBe(5)
    expect(healthy.status).toBe('healthy')

    const clamped = computeCatalogBudget([
      { name: 'long', description: longDesc, enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
    ], 150)
    expect(clamped.totalCatalogChars).toBe('- `long`: '.length + 500)
    expect(clamped.status).toBe('elevated')

    const over = computeCatalogBudget([
      { name: 'long', description: longDesc, enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
    ], 100)
    expect(over.status).toBe('over-budget')
  })

  it('detects Latin and CJK description overlaps, skips empty unions, and sorts deterministically', () => {
    expect([...tokenizeDescription('The quick brown fox and 代码审查助手')]).toEqual([
      'quick', 'brown', 'fox', '代码', '码审', '审查', '查助', '助手',
    ])
    const candidates: GovernanceSkillCandidate[] = [
      { name: 'empty-a', description: 'the and', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
      { name: 'empty-b', description: 'for with', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
      { name: 'a-review', description: 'code review pull request diff security audit checklist', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
      { name: 'b-review', description: 'code review pull request diff security audit checklist', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
      { name: 'c-review', description: 'code review pull request diff security audit checklist', enabled: true, modelInvocable: true, targetKind: 'external', sourceLabel: 'user-dsh' },
    ]
    const overlaps = detectDescriptionOverlaps(candidates, 0.5)
    expect(overlaps[0]).toMatchObject({ skillA: 'a-review', skillB: 'b-review', similarity: 1 })
    expect(overlaps[1]).toMatchObject({ skillA: 'a-review', skillB: 'c-review', similarity: 1 })
    expect(overlaps[0]?.sharedTerms).toHaveLength(6)
    expect(overlaps).toHaveLength(3)
  })

  it('builds stale, overlap, and multi-scope shadow recommendations without flagging fresh skills', () => {
    const now = 100 * DAY_MS
    const candidates: GovernanceSkillCandidate[] = [
      { name: 'stale-used', description: 'unique alpha description', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user' },
      { name: 'stale-ext', description: 'unique zeta description', enabled: true, modelInvocable: true, targetKind: 'external', installedAt: now - 31 * DAY_MS },
      { name: 'manual-only', description: 'unique manual description', enabled: true, modelInvocable: false, targetKind: 'managed', scope: 'user', installedAt: now - 90 * DAY_MS },
      { name: 'stale-new', description: 'unique beta description', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'workspace', workspacePath: '/ws', installedAt: now - 40 * DAY_MS },
      { name: 'fresh', description: 'unique gamma description', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'user', installedAt: now - 5 * DAY_MS },
      { name: 'unknown-ext', description: 'unique delta description', enabled: true, modelInvocable: true, targetKind: 'external' },
      { name: 'dup', description: 'unique epsilon description', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'session' },
      { name: 'dup', description: 'unique epsilon description', enabled: true, modelInvocable: true, targetKind: 'managed', scope: 'workspace', workspacePath: '/ws' },
      { name: 'dup', description: 'unique epsilon description', enabled: true, modelInvocable: true, targetKind: 'external' },
      { name: 'dup-off', description: 'disabled copy', enabled: false, modelInvocable: true, targetKind: 'managed', scope: 'user' },
    ]
    const overlaps = [
      { skillA: 'fresh', skillB: 'unknown-ext', similarity: 0.6, sharedTerms: ['unique'] },
      { skillA: 'missing-winner', skillB: 'unknown-ext', similarity: 0.5, sharedTerms: ['unique'] },
    ]
    const recs = buildGovernanceRecommendations({
      candidates,
      usage: { 'stale-used': { totalCount: 1, modelCount: 1, manualCount: 0, lastUsedAt: now - 35 * DAY_MS, sessionCount: 1 } },
      overlaps,
      now,
      staleAfterDays: 30,
    })
    expect(recs.find(r => r.kind === 'demote-stale' && r.skillName === 'stale-used')?.daysUnused).toBe(35)
    expect(recs.find(r => r.kind === 'demote-stale' && r.skillName === 'stale-ext')).toMatchObject({
      id: 'demote-stale:external:external:stale-ext', targetKind: 'external', daysUnused: 31,
    })
    expect(recs.find(r => r.kind === 'demote-stale' && r.skillName === 'manual-only')).toBeUndefined()
    expect(recs.find(r => r.kind === 'demote-stale' && r.skillName === 'stale-new')).toMatchObject({
      targetKind: 'managed', scope: 'workspace', workspacePath: '/ws', daysUnused: 40,
    })
    expect(recs.find(r => r.kind === 'demote-stale' && r.skillName === 'fresh')).toBeUndefined()
    expect(recs.find(r => r.kind === 'demote-stale' && r.skillName === 'unknown-ext')).toBeUndefined()
    expect(recs.find(r => r.kind === 'resolve-overlap')).toMatchObject({
      skillName: 'fresh', relatedSkillName: 'unknown-ext', similarity: 0.6,
    })

    const usageRecs = buildGovernanceRecommendations({
      candidates,
      usage: {
        'fresh': { totalCount: 10, modelCount: 10, manualCount: 0, lastUsedAt: now - DAY_MS, sessionCount: 2 },
        'unknown-ext': { totalCount: 1, modelCount: 1, manualCount: 0, lastUsedAt: now - DAY_MS, sessionCount: 1 },
      },
      overlaps: [{ skillA: 'fresh', skillB: 'unknown-ext', similarity: 0.6, sharedTerms: ['unique'] }],
      now,
      staleAfterDays: 30,
    })
    expect(usageRecs.find(r => r.kind === 'resolve-overlap')).toMatchObject({
      id: 'resolve-overlap:unknown-ext:fresh',
      skillName: 'unknown-ext',
      relatedSkillName: 'fresh',
    })

    const tieRecs = buildGovernanceRecommendations({
      candidates,
      usage: {
        'fresh': { totalCount: 2, modelCount: 2, manualCount: 0, lastUsedAt: now - 2 * DAY_MS, sessionCount: 1 },
        'unknown-ext': { totalCount: 2, modelCount: 2, manualCount: 0, lastUsedAt: now - 10 * DAY_MS, sessionCount: 1 },
      },
      overlaps: [{ skillA: 'fresh', skillB: 'unknown-ext', similarity: 0.6, sharedTerms: ['unique'] }],
      now,
      staleAfterDays: 30,
    })
    expect(tieRecs.find(r => r.kind === 'resolve-overlap')).toMatchObject({
      skillName: 'unknown-ext',
      relatedSkillName: 'fresh',
    })
    expect(recs.find(r => r.kind === 'resolve-shadow' && r.skillName === 'dup')).toMatchObject({
      targetKind: 'external', scopes: ['session', 'workspace', 'external'], suggestedAction: 'disable',
    })
  })
})

describe('SkillManager.getGovernance integration', () => {
  it('tracks live session usage, persists on turn/end and disposal, and never double-counts after restart', async () => {
    const first = await mountWithSessions()
    await first.manager.installSkill({
      name: 'alpha',
      scope: 'user',
      files: { 'SKILL.md': skillDoc('alpha', 'Alpha deploy pipeline helper') },
      lock: { source: 'https://example.test/alpha', sourceType: 'github' },
      modelInvocable: true,
    })
    await first.manager.installSkill({
      name: 'alpha',
      scope: 'workspace',
      workspacePath: first.workspace,
      files: { 'SKILL.md': skillDoc('alpha', 'Alpha deploy pipeline helper') },
      lock: { source: 'https://example.test/alpha-ws', sourceType: 'github' },
      modelInvocable: true,
    })
    // Also install a session-scoped skill (no installedAt) and one external skill so all candidate paths run.
    await first.manager.installSkill({
      name: 'sess-temp',
      scope: 'session',
      files: { 'SKILL.md': skillDoc('sess-temp', 'Temporary session skill') },
      lock: { source: 'https://example.test/sess', sourceType: 'github' },
    })
    first.ctx.skills.register({
      name: 'ext-guide',
      description: 'External guide for testing',
      source: 'bundled',
      provider: 'ext-provider',
      content: 'Guide.',
    })
    // Wait a tick for async projection handle acquisition.
    await Promise.resolve()
    await Promise.resolve()

    // Empty session stays unpersisted.
    const emptySession = first.sessions.create('s-empty' as SessionId)
    emptySession.append('turn/start', { turn: 1 })
    emptySession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const session = first.sessions.create('s-live' as SessionId)
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'c1' as CallId, name: 'skill', arguments: '{"name":"alpha"}',
    })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: 'tr1' as MessageId,
        toolCallId: 'c1' as CallId,
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'c1' as CallId },
      },
    }, { surfaceOp: 'append' })
    session.append('user/message', {
      role: 'user',
      id: 'm1' as MessageId,
      content: [{ type: 'text', text: '/alpha' }],
      source: { kind: 'skill-invocation', name: 'alpha', form: 'instructions' },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const report = await first.manager.getGovernance({ workspacePath: first.workspace })
    expect(report.usage.alpha).toMatchObject({ totalCount: 2, modelCount: 1, manualCount: 1, sessionCount: 1 })
    expect(report.recommendations.some(r => r.kind === 'resolve-shadow' && r.skillName === 'alpha')).toBe(true)
    // Also call without workspacePath so external candidate omits workspacePath and usageHandle runs without workspace.
    const globalReport = await first.manager.getGovernance({})
    expect(globalReport.usage.alpha?.totalCount).toBe(2)

    // Wait for async persistence triggered by turn/end.
    await vi.waitFor(async () => {
      const raw = JSON.parse(await readFile(join(first.stateDir, 'state.json'), 'utf8')) as {
        sessionUsage?: Record<string, unknown>
        skills: Record<string, { installedAt?: number }>
      }
      expect(raw.sessionUsage?.['s-live']).toBeDefined()
      expect(raw.sessionUsage?.['s-empty']).toBeUndefined()
      expect(raw.skills[skillStateKey('user', undefined, 'alpha')]?.installedAt).toBeTypeOf('number')
    })

    // Re-run report: live session overwrites persisted copy (no double-counting!).
    const secondReport = await first.manager.getGovernance({ workspacePath: first.workspace })
    expect(secondReport.usage.alpha?.totalCount).toBe(2)

    await first.ctx.fiber.dispose()

    // Restart with fresh empty SessionStore against the same stateDir.
    const ctx2 = new Context()
    await ctx2.plugin(SkillRegistry)
    await ctx2.plugin(SessionStore)
    await ctx2.plugin(SessionProjectionRegistry)
    await ctx2.plugin(SkillManager, {
      dshHome: first.home,
      stateDir: first.stateDir,
      maxSkillBytes: 16 * 1024,
      maxFiles: 16,
      maxSnapshotsPerSkill: 2,
      maxPreviewFileBytes: 4096,
      catalogTokenBudget: 2000,
      staleAfterDays: 30,
      overlapThreshold: 0.45,
      maxTrackedSessions: 10,
    })
    const restarted = await ctx2.skillManager.getGovernance({})
    expect(restarted.usage.alpha?.totalCount).toBe(2)
    await ctx2.fiber.dispose()
  })

  it('handles disposal during pending registration, registration rejection, and persistence errors', async () => {
    // 1. Disposal while register() is still pending releases the late handle cleanly.
    const lateDispose = vi.fn(async () => undefined)
    let resolveLate!: (value: { dispose: () => Promise<void>; stateOf: () => { skills: {} } }) => void
    const root1 = await tempRoot()
    const ctx1 = new Context()
    await ctx1.plugin(SessionStore)
    ctx1.provide('sessionProjections', {
      register: () => new Promise((resolve) => { resolveLate = resolve }),
    })
    await ctx1.plugin(SkillManager, { dshHome: join(root1, 'h'), stateDir: join(root1, 's') })
    // Calling getGovernance and firing turn/end before register() resolves are safe no-ops.
    expect((await ctx1.skillManager.getGovernance({})).usage).toEqual({})
    const earlySession = ctx1.sessions.create('s-early' as SessionId)
    earlySession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx1.fiber.dispose()
    resolveLate({ dispose: lateDispose, stateOf: () => ({ skills: {} }) })
    await Promise.resolve()
    await Promise.resolve()
    expect(lateDispose).toHaveBeenCalledTimes(1)

    // 2. Registration rejection logs a warning without failing activation.
    const root2 = await tempRoot()
    const ctx2 = new Context()
    const warnSpy = vi.spyOn(ctx2.logger, 'warn')
    await ctx2.plugin(SessionStore)
    ctx2.provide('sessionProjections', {
      register: () => Promise.reject(new Error('boom')),
    })
    await ctx2.plugin(SkillManager, { dshHome: join(root2, 'h'), stateDir: join(root2, 's') })
    await vi.waitFor(() => {
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('boom'))
    })
    await ctx2.fiber.dispose()

    // 3. Persistence error on turn/end logs a warning cleanly.
    const harness = await mountWithSessions()
    const warn3 = vi.spyOn(harness.ctx.logger, 'warn')
    await Promise.resolve()
    await Promise.resolve()
    await mkdir(harness.stateDir, { recursive: true })
    await writeFile(join(harness.stateDir, 'state.json'), '{broken', 'utf8')
    const s = harness.sessions.create('s-err' as SessionId)
    s.append('tool/call', {
      turn: 1, step: 1, callId: 'c1' as CallId, name: 'skill', arguments: '{"name":"alpha"}',
    })
    s.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: 'tr1' as MessageId,
        toolCallId: 'c1' as CallId,
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'c1' as CallId },
      },
    }, { surfaceOp: 'append' })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.waitFor(() => {
      expect(warn3).toHaveBeenCalledWith(expect.stringContaining('failed to persist usage'))
    })
    await harness.ctx.fiber.dispose()
  })
})
