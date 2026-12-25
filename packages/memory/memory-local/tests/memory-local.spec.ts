import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import { MemoryError, MemoryId, serializeMemoryEntry } from '@deepseek-ai/dsh-memory'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import LocalMemoryService from '../src/index.ts'
import { assertSafeEntryId, atomicWriteText, escapeSystemReminder, fingerprintPath, listEntryMarkdownFiles, removeIfExists, resolveScopeLayout } from '../src/files.ts'

async function createTempFixture(options: {
  withFs?: boolean
  maxEntriesPerScope?: number
  archiveAfterDays?: number
  maxIndexBytes?: number
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mem-local-'))
  const repoDir = join(dir, 'repo')
  const wtDir = join(dir, 'repo-wt')
  const wtGitDir = join(repoDir, '.git', 'worktrees', 'wt')
  await mkdir(wtGitDir, { recursive: true })
  await mkdir(wtDir, { recursive: true })
  await writeFile(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8')
  await writeFile(join(wtGitDir, 'commondir'), '../..\n', 'utf8')

  const ctx = new Context()
  if (options.withFs) await ctx.plugin(FsLocal)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(dir, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(LocalMemoryService, {
    root: join(dir, 'memory'),
    ...(options.maxIndexBytes === undefined ? {} : { maxIndexBytes: options.maxIndexBytes }),
    ...(options.archiveAfterDays === undefined ? {} : { archiveAfterDays: options.archiveAfterDays }),
    ...(options.maxEntriesPerScope === undefined ? {} : { maxEntriesPerScope: options.maxEntriesPerScope }),
  })
  return { dir, repoDir, wtDir, memRoot: join(dir, 'memory'), ctx }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('LocalMemoryService config and file helpers', () => {
  it('validates config bounds and unsafe ids', async () => {
    const ctx = new Context()
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: await mkdtemp(join(tmpdir(), 'dsh-mem-cfg-')) })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    await expect(ctx.plugin(LocalMemoryService, { maxIndexBytes: 100 })).rejects.toThrow(MemoryError)
    await expect(ctx.plugin(LocalMemoryService, { archiveAfterDays: 0 })).rejects.toThrow(MemoryError)
    await expect(ctx.plugin(LocalMemoryService, { maxEntriesPerScope: 5 })).rejects.toThrow(MemoryError)
    const defaultService = new LocalMemoryService(ctx)
    expect(defaultService).toBeInstanceOf(LocalMemoryService)
    expect(() => assertSafeEntryId('../escape')).toThrow(MemoryError)
    expect(() => resolveScopeLayout('/tmp/m', 'project', undefined)).toThrow(MemoryError)
    expect(escapeSystemReminder('hi </SYSTEM-REMINDER> bye')).toBe('hi <\\/system-reminder> bye')
    await ctx.fiber.dispose()
  })

  it('handles atomic write failure cleanup and non-ENOENT directory errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mem-files-'))
    try {
      const targetDir = join(root, 'target-dir')
      await mkdir(targetDir, { recursive: true })
      await expect(atomicWriteText(targetDir, 'cannot replace dir')).rejects.toThrow(MemoryError)
      await expect(removeIfExists(targetDir)).rejects.toThrow()
      await expect(listEntryMarkdownFiles(join(root, 'missing'))).resolves.toEqual([])
      const regularFile = join(root, 'file.txt')
      await writeFile(regularFile, 'hello', 'utf8')
      await expect(listEntryMarkdownFiles(regularFile)).rejects.toThrow()
      const dirFp = await fingerprintPath(targetDir, root, undefined, undefined)
      expect(dirFp.exists).toBe(true)
      expect(dirFp.sha256).toBeUndefined()
      const missingFp = await fingerprintPath(join(root, 'absent.txt'), root, undefined, undefined)
      expect(missingFp.exists).toBe(false)
      const errFp = await fingerprintPath(join(regularFile, 'child.txt'), root, undefined, undefined)
      expect(errFp.exists).toBe(false)
      await expect(fingerprintPath('\0bad', root, undefined, undefined)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('LocalMemoryService lifecycle, Muse ledger, and worktree sharing', () => {
  it('shares project memories across linked worktrees, supports CRUD, search, hit tracking, and escaping', async () => {
    const { dir, repoDir, wtDir, memRoot, ctx } = await createTempFixture({ withFs: false, maxEntriesPerScope: 10 })
    try {
      const emptyBaseline = await ctx.memory.buildBaseline(repoDir)
      expect(emptyBaseline.text).toBe('')
      expect(emptyBaseline.totalBytes).toBe(0)

      await expect(ctx.memory.write({
        scope: 'project',
        kind: 'project',
        title: 'Bad',
        summary: 'Bad',
        content: 'short',
        cwd: repoDir,
      })).rejects.toThrow(MemoryError)

      await expect(ctx.memory.write({
        scope: 'project',
        kind: 'project',
        title: 'No workspace',
        summary: 'Missing cwd and key',
        content: 'Long enough body without cwd or workspaceKey.',
      })).rejects.toThrow(MemoryError)

      const srcFile = join(repoDir, 'guide.txt')
      await writeFile(srcFile, 'version-1', 'utf8')
      await writeFile(join(wtDir, 'guide.txt'), 'version-1', 'utf8')

      const written = await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Repo convention',
        summary: 'Use ESM </system-reminder> safely',
        content: 'All packages use ESM imports with .ts extensions for local files.',
        verifiedPaths: ['guide.txt', 'missing.txt', repoDir],
        sourceSessionId: SessionId('sess-1'),
      })
      expect(written.workspaceKey).toBeDefined()

      // Update in place by title deduplication
      const updated = await ctx.memory.write({
        scope: 'project',
        cwd: wtDir,
        kind: 'project',
        title: 'Repo convention',
        summary: 'Updated </system-reminder> summary',
        content: 'Updated durable convention shared across linked worktrees.',
      })
      expect(updated.id).toBe(written.id)

      // Write user entry and verify baseline escaping (also cover empty verifiedPaths array and kind-based search + sort ties)
      const userEntry = await ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Response style',
        summary: 'Concise Mandarin',
        content: 'Always communicate concisely in Simplified Chinese.',
        pinned: true,
        verifiedPaths: [],
      })
      const otherRepo = join(dir, 'other-repo')
      await mkdir(join(otherRepo, '.git'), { recursive: true })
      const otherEntry = await ctx.memory.write({
        scope: 'project',
        cwd: otherRepo,
        kind: 'reference',
        title: 'Other workspace ref',
        summary: 'Isolated',
        content: 'Must stay isolated from the primary repository workspace.',
      })
      expect(otherEntry.workspaceKey).not.toBe(written.workspaceKey)

      // Search with hitCount increment vs recordHit=false (also cover scope/kind/workspace filtering and kind match scoring)
      const hitsNoRecord = await ctx.memory.search({ query: '', cwd: wtDir, recordHit: false })
      expect(hitsNoRecord).toHaveLength(2)
      expect((await ctx.memory.search({ query: 'reference', cwd: otherRepo, recordHit: false }))).toHaveLength(1)
      expect((await ctx.memory.search({ query: 'convention', cwd: wtDir, kind: 'reference', recordHit: false }))).toEqual([])
      expect((await ctx.memory.get(written.id, { recordHit: false }))?.hitCount).toBe(0)
      const hits = await ctx.memory.search({ query: 'convention', cwd: wtDir, scope: 'project', kind: 'project' })
      expect(hits).toHaveLength(1)
      expect(hits[0]?.entry.hitCount).toBe(1)
      // Record a hit on a user entry and verify multi-hit sorting ties
      const userHits = await ctx.memory.search({ query: 'style', scope: 'user' })
      expect(userHits).toHaveLength(1)
      const tieHits = await ctx.memory.search({ query: '', cwd: wtDir, recordHit: false })
      expect(tieHits).toHaveLength(2)

      // Cover equal-score search sort + compareDisplayOrder branches (pinned false/true, updatedAt, id)
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-03-01T00:00:00Z'))
      await ctx.memory.write({
        id: MemoryId('sort-b'),
        scope: 'project',
        cwd: wtDir,
        kind: 'reference',
        title: 'Sort term B',
        summary: 'Two',
        content: 'Same timestamp entry B with shared keyword.',
      })
      await ctx.memory.write({
        id: MemoryId('sort-a'),
        scope: 'project',
        cwd: wtDir,
        kind: 'reference',
        title: 'Sort term A',
        summary: 'One',
        content: 'Same timestamp entry A with shared keyword.',
      })
      vi.setSystemTime(new Date('2026-03-02T00:00:00Z'))
      await ctx.memory.write({
        id: MemoryId('sort-c'),
        scope: 'project',
        cwd: wtDir,
        kind: 'reference',
        title: 'Sort term C',
        summary: 'Three',
        content: 'Newer timestamp entry C with shared keyword.',
      })
      const equalScoreHits = await ctx.memory.search({ query: 'sort', cwd: wtDir, recordHit: false })
      expect(equalScoreHits.map(h => h.entry.id)).toEqual(['sort-c', 'sort-a', 'sort-b'])
      await ctx.memory.setPinned(MemoryId('sort-b'), true)
      const pinnedFirst = await ctx.memory.list({ cwd: wtDir, scope: 'project', kind: 'reference', state: 'active' })
      expect(pinnedFirst[0]?.id).toBe('sort-b')
      // Reverse insertion order on a second timestamp bucket so both comparator directions (-1 and +1) run
      vi.setSystemTime(new Date('2026-03-03T00:00:00Z'))
      await ctx.memory.write({
        id: MemoryId('sort-m'),
        scope: 'project',
        cwd: wtDir,
        kind: 'reference',
        title: 'Sort term M',
        summary: 'M',
        content: 'Same timestamp entry M with shared keyword.',
        pinned: true,
      })
      await ctx.memory.write({
        id: MemoryId('sort-n'),
        scope: 'project',
        cwd: wtDir,
        kind: 'reference',
        title: 'Sort term N',
        summary: 'N',
        content: 'Same timestamp entry N with shared keyword.',
        pinned: true,
      })
      await ctx.memory.write({
        id: MemoryId('sort-u'),
        scope: 'project',
        cwd: wtDir,
        kind: 'reference',
        title: 'Sort term U',
        summary: 'U',
        content: 'Unpinned entry after pinned entry for comparator coverage.',
        pinned: false,
      })
      const bothDirections = await ctx.memory.list({ cwd: wtDir, scope: 'project', kind: 'reference', state: 'active' })
      expect(bothDirections.map(e => e.id).slice(0, 2)).toEqual(['sort-m', 'sort-n'])
      vi.useRealTimers()
      for (const id of ['sort-a', 'sort-b', 'sort-c', 'sort-m', 'sort-n', 'sort-u']) {
        await ctx.memory.delete(MemoryId(id))
      }

      const noMatch = await ctx.memory.search({ query: 'zzzznonexistent', cwd: wtDir })
      expect(noMatch).toEqual([])

      const readHit = await ctx.memory.get(written.id)
      expect(readHit?.hitCount).toBe(2)
      expect(await ctx.memory.get(MemoryId('missing-id'))).toBeUndefined()

      // Pin/unpin, archive, promote, dashboard, list
      const pinned = await ctx.memory.setPinned(written.id, true)
      expect(pinned.pinned).toBe(true)
      const archived = await ctx.memory.archive(written.id)
      expect(archived.state).toBe('archived')
      expect((await ctx.memory.search({ query: 'convention', cwd: wtDir })).length).toBe(0)
      expect((await ctx.memory.search({ query: 'convention', cwd: wtDir, includeArchived: true })).length).toBe(1)
      const promoted = await ctx.memory.promote(written.id)
      expect(promoted.state).toBe('active')

      const baseline = await ctx.memory.buildBaseline(wtDir)
      expect(baseline.text).not.toContain('</system-reminder>')
      expect(baseline.text).toContain('<\\/system-reminder>')
      expect(baseline.userEntryIds).toContain(userEntry.id)
      expect(baseline.projectEntryIds).toContain(written.id)

      const dash = await ctx.memory.dashboard(wtDir)
      expect(dash.counts.active).toBe(2)
      expect(dash.baselineBytes).toBeGreaterThan(0)

      const userOnly = await ctx.memory.list({ scope: 'user', kind: 'user', state: 'active' })
      expect(userOnly).toHaveLength(1)
      expect(await ctx.memory.list()).toHaveLength(3)
      expect(await ctx.memory.list({ cwd: wtDir, kind: 'reference' })).toEqual([])
      expect(await ctx.memory.list({ cwd: wtDir, state: 'archived' })).toEqual([])

      // Missing entry mutations fail loud
      await expect(ctx.memory.setPinned(MemoryId('nope'), true)).rejects.toThrow(MemoryError)
      await expect(ctx.memory.promote(MemoryId('nope'))).rejects.toThrow(MemoryError)
      await expect(ctx.memory.archive(MemoryId('nope'))).rejects.toThrow(MemoryError)

      // Delete removes from disk & ledger
      expect(await ctx.memory.delete(MemoryId('nope'))).toBe(false)
      expect(await ctx.memory.delete(userEntry.id)).toBe(true)
      const projIndex = await readFile(join(memRoot, 'projects', String(written.workspaceKey), 'MEMORY.md'), 'utf8')
      expect(projIndex).toContain(written.id)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses ctx.fs when present, reconciles disk edits, detects drift, decays zero-hit entries, and enforces scope caps', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { dir, repoDir, memRoot, ctx } = await createTempFixture({ withFs: true, archiveAfterDays: 30, maxEntriesPerScope: 10 })
    try {
      const tracked = join(repoDir, 'tracked.txt')
      const vanishing = join(repoDir, 'vanishing.txt')
      const large = join(repoDir, 'large.bin')
      await writeFile(tracked, 'alpha', 'utf8')
      await writeFile(vanishing, 'beta', 'utf8')
      await writeFile(large, Buffer.alloc(16 * 1024 * 1024 + 8, 1))

      const modEntry = await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Tracked file rule',
        summary: 'Tracks alpha',
        content: 'Depends on tracked.txt remaining at version alpha.',
        verifiedPaths: ['missing-at-write.txt', 'tracked.txt', repoDir, 'large.bin'],
      })
      const missEntry = await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Vanishing file rule',
        summary: 'Tracks beta',
        content: 'Depends on vanishing.txt existing in the repository.',
        verifiedPaths: ['vanishing.txt'],
      })
      const decayEntry = await ctx.memory.write({
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Unused note',
        summary: 'Never hit',
        content: 'An unpinned project note with zero hits for decay check.',
      })

      // Also test direct disk write for both project and user scopes + corrupt disk file reconciliation
      const resolved = await ctx.memory.resolveWorkspace(repoDir)
      const entriesDir = join(memRoot, 'projects', resolved.workspaceKey, 'entries')
      const userEntriesDir = join(memRoot, 'user', 'entries')
      await mkdir(userEntriesDir, { recursive: true })
      const { workspaceKey: _droppedWorkspaceKey, ...userBaseEntry } = decayEntry
      await writeFile(join(userEntriesDir, 'human-user.md'), serializeMemoryEntry({
        ...userBaseEntry,
        id: MemoryId('human-user'),
        scope: 'user',
        title: 'Human user entry',
        content: 'Added directly on disk under user scope for reconciliation.',
      }), 'utf8')
      await writeFile(join(entriesDir, 'corrupt.md'), 'broken frontmatter', 'utf8')
      const edited = serializeMemoryEntry({
        ...decayEntry,
        content: 'Human-edited body reconciled from Markdown file on disk.',
      })
      await writeFile(join(entriesDir, `${decayEntry.id}.md`), edited, 'utf8')

      // Trigger drift on both files
      await writeFile(tracked, 'alpha-modified', 'utf8')
      await rm(vanishing)
      // Advance 31 days to trigger decay on unused entry
      vi.setSystemTime(new Date('2026-02-02T00:00:00Z'))

      const report = await ctx.memory.maintain(repoDir, new AbortController().signal)
      expect(report.reconciledFromDisk).toContain(decayEntry.id)
      expect(report.markedStale).toContain(modEntry.id)
      expect(report.markedStale).toContain(missEntry.id)
      expect(report.archivedByDecay).toContain(decayEntry.id)
      // Second pass skips non-active entries (stale/archived) cleanly.
      const secondReport = await ctx.memory.maintain(repoDir)
      expect(secondReport.markedStale).toEqual([])

      const staleHits = await ctx.memory.search({ query: 'Tracked', cwd: repoDir, includeStale: false })
      expect(staleHits).toEqual([])
      const staleIncluded = await ctx.memory.search({ query: 'Tracked', cwd: repoDir, includeStale: true })
      expect(staleIncluded[0]?.entry.staleReason).toContain('modified path')

      // Updating stale entry keeps staleReason when state stays stale
      const keptStale = await ctx.memory.write({
        id: modEntry.id,
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Tracked file rule',
        summary: 'Still stale',
        content: 'Updated text while still marked stale for verification.',
      })
      expect(keptStale.staleReason).toContain('modified path')

      // Dual-track auto admission
      const admissions = await ctx.memory.admitExtracted(repoDir, [
        { scope: 'user', kind: 'feedback', title: 'Bad', summary: 'Bad', content: 'short', confidence: 'high' },
        { scope: 'user', kind: 'feedback', title: 'Auto active rule', summary: 'Prefer small diffs', content: 'Always keep code changes minimal and focused on the task.', confidence: 'high' },
        { scope: 'project', kind: 'project', title: 'Auto candidate note', summary: 'Check build script', content: 'Run build checks after changing public package exports.', confidence: 'low', verifiedPaths: ['tracked.txt'] },
      ], SessionId('sess-auto'))
      expect(admissions.map(a => a.status)).toEqual(['rejected', 'admitted', 'admitted'])
      expect(admissions[1]?.entry?.state).toBe('active')
      expect(admissions[1]?.entry?.origin).toBe('auto-high')
      expect(admissions[2]?.entry?.state).toBe('candidate')
      expect(admissions[2]?.entry?.origin).toBe('auto-low')

      // Re-admitting existing active entry does not downgrade to candidate
      const reAdmit = await ctx.memory.admitExtracted(repoDir, [
        { scope: 'user', kind: 'feedback', title: 'Auto active rule', summary: 'Updated summary', content: 'Updated durable rule kept active without downgrading.', confidence: 'low' },
        { scope: 'project', kind: 'project', title: 'Tracked file rule', summary: 'Explicit kept', content: 'Updated explicit entry preserving origin without downgrade.', confidence: 'low' },
        { scope: 'project', kind: 'project', title: 'Auto candidate note', summary: 'Updated candidate', content: 'Updated candidate note still in candidate quarantine.', confidence: 'low' },
      ])
      expect(reAdmit[0]?.entry?.state).toBe('active')
      expect(reAdmit[0]?.entry?.origin).toBe('auto-high')
      expect(reAdmit[1]?.entry?.origin).toBe('explicit')
      expect(reAdmit[2]?.entry?.state).toBe('candidate')

      // Scope cap enforcement (user scope currently has 1, maxEntriesPerScope=10)
      for (let i = 0; i < 9; i += 1) {
        await ctx.memory.write({
          scope: 'user',
          kind: 'user',
          title: `Cap entry ${String(i)}`,
          summary: `Summary ${String(i)}`,
          content: `Durable user preference entry number ${String(i)} for cap check.`,
        })
      }
      await expect(ctx.memory.write({
        scope: 'user',
        kind: 'user',
        title: 'Overflow entry',
        summary: 'Too many',
        content: 'This entry exceeds the configured maxEntriesPerScope cap.',
      })).rejects.toThrow(MemoryError)

      const rejectedByCap = await ctx.memory.admitExtracted(repoDir, [
        { scope: 'user', kind: 'user', title: 'Overflow auto', summary: 'Too many', content: 'Auto candidate exceeding configured scope capacity.', confidence: 'high' },
      ])
      expect(rejectedByCap[0]?.status).toBe('rejected')
      expect(rejectedByCap[0]?.reason).toContain('maxEntriesPerScope')

      // Rethrow non-MemoryError inside admitExtracted writeUnlocked
      const origStat = ctx.fs.stat.bind(ctx.fs)
      const fsStatSpy = vi.spyOn(ctx.fs, 'stat').mockImplementation(async (target, signal) => {
        if (target.targetKey.includes('boom.txt')) throw new Error('unexpected io')
        return origStat(target, signal)
      })
      await expect(ctx.memory.admitExtracted(repoDir, [
        {
          scope: 'project',
          kind: 'project',
          title: 'IO boom',
          summary: 'Throws',
          content: 'Valid content whose verified path fails unexpectedly.',
          confidence: 'low',
          verifiedPaths: ['boom.txt'],
        },
      ])).rejects.toThrow('unexpected io')
      fsStatSpy.mockRestore()

      const candidates = await ctx.memory.search({ query: 'candidate', cwd: repoDir, includeCandidates: false })
      expect(candidates).toEqual([])
      const withCandidates = await ctx.memory.search({ query: 'candidate', cwd: repoDir, includeCandidates: true })
      expect(withCandidates.length).toBeGreaterThan(0)
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips large file hashing via node:fs fallback and keeps non-file paths safe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mem-large-'))
    try {
      const large = join(root, 'big.bin')
      await writeFile(large, Buffer.alloc(16 * 1024 * 1024 + 4, 2))
      const fp = await fingerprintPath(large, root, undefined, undefined)
      expect(fp.exists).toBe(true)
      expect(fp.size).toBe(16 * 1024 * 1024 + 4)
      expect(fp.sha256).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces reconcileScope integrity, cross-scope moves, archived preservation, dispose guard, and mutation listener', async () => {
    const { dir, repoDir, memRoot, ctx } = await createTempFixture({ withFs: true, maxEntriesPerScope: 10 })
    const service = ctx.memory as LocalMemoryService
    const otherRepo = join(dir, 'other-ws')
    await mkdir(join(otherRepo, '.git'), { recursive: true })
    try {
      let notifications = 0
      const disposeListener = service.onDidMutate(() => {
        notifications += 1
      })
      const versionBefore = service.version

      const moved = await ctx.memory.write({
        id: MemoryId('move-me'),
        scope: 'user',
        kind: 'user',
        title: 'Movable entry',
        summary: 'Moves to project',
        content: 'Entry created in user scope then moved to project scope.',
      })
      expect(service.version).toBe(versionBefore + 1)
      expect(notifications).toBe(1)
      disposeListener()

      const movedToProject = await ctx.memory.write({
        id: moved.id,
        scope: 'project',
        cwd: repoDir,
        kind: 'project',
        title: 'Movable entry',
        summary: 'Now project scoped',
        content: 'Entry updated to move cleanly from user scope to project scope.',
      })
      expect(movedToProject.scope).toBe('project')
      await expect(readFile(join(memRoot, 'user', 'entries', 'move-me.md'), 'utf8')).rejects.toThrow()

      // Archived entries are never silently un-archived by admitExtracted on title match.
      await ctx.memory.archive(moved.id)
      const archivedRes = await ctx.memory.admitExtracted(repoDir, [{
        scope: 'project',
        kind: 'project',
        title: 'Movable entry',
        summary: 'Should remain archived',
        content: 'Attempt to re-admit an archived entry by matching its title.',
        confidence: 'high',
      }])
      expect(archivedRes[0]?.status).toBe('rejected')
      expect((await ctx.memory.get(moved.id, { recordHit: false }))?.state).toBe('archived')

      // reconcileScope skips filename/id mismatch, enforces maxEntriesPerScope, and prunes deleted .md files.
      const resolved = await ctx.memory.resolveWorkspace(repoDir)
      const projEntriesDir = join(memRoot, 'projects', resolved.workspaceKey, 'entries')
      await writeFile(join(projEntriesDir, 'wrong-name.md'), serializeMemoryEntry({
        ...movedToProject,
        id: MemoryId('different-id'),
        state: 'active',
        title: 'Mismatched',
        content: 'Filename stem does not match frontmatter id.',
      }), 'utf8')
      for (let i = 0; i < 10; i += 1) {
        await ctx.memory.write({
          id: MemoryId(`cap-${String(i)}`),
          scope: 'project',
          cwd: repoDir,
          kind: 'project',
          title: `Cap ${String(i)}`,
          summary: `Cap summary ${String(i)}`,
          content: `Entry ${String(i)} filling the project scope to maxEntriesPerScope.`,
        })
      }
      await writeFile(join(projEntriesDir, 'over-cap.md'), serializeMemoryEntry({
        ...movedToProject,
        id: MemoryId('over-cap'),
        state: 'active',
        title: 'Over cap disk',
        content: 'Disk-added entry exceeding maxEntriesPerScope limit.',
      }), 'utf8')
      await rm(join(projEntriesDir, 'cap-9.md'))
      const recReport = await ctx.memory.maintain(repoDir)
      expect(recReport.reconciledFromDisk).toContain(MemoryId('cap-9'))
      expect(await ctx.memory.get(MemoryId('cap-9'), { recordHit: false })).toBeUndefined()
      expect(await ctx.memory.get(MemoryId('over-cap'), { recordHit: false })).toBeUndefined()
      expect(await ctx.memory.get(MemoryId('different-id'), { recordHit: false })).toBeUndefined()
      // Archiving an entry directly on disk decrements the active bucket count and reconciles.
      const cap8 = await ctx.memory.get(MemoryId('cap-8'), { recordHit: false })
      await writeFile(join(projEntriesDir, 'cap-8.md'), serializeMemoryEntry({
        ...cap8!,
        state: 'archived',
      }), 'utf8')
      const archReport = await ctx.memory.maintain(repoDir)
      expect(archReport.reconciledFromDisk).toContain(MemoryId('cap-8'))
      expect((await ctx.memory.get(MemoryId('cap-8'), { recordHit: false }))?.state).toBe('archived')

      // fingerprintPath handles FS_OUTSIDE_ROOT and aborted signals cleanly when ctx.fs is present.
      const origResolve = ctx.fs.resolve.bind(ctx.fs)
      const outsideSpy = vi.spyOn(ctx.fs, 'resolve').mockImplementation(async (targetPath, opts) => {
        if (targetPath.includes('outside-err')) {
          const err = new Error('outside root') as NodeJS.ErrnoException
          err.code = 'FS_OUTSIDE_ROOT'
          throw err
        }
        return origResolve(targetPath, opts)
      })
      const outsideFp = await fingerprintPath('outside-err.txt', repoDir, ctx.fs, undefined)
      expect(outsideFp.exists).toBe(false)
      const aborted = new AbortController()
      aborted.abort(new Error('canceled fp'))
      await expect(fingerprintPath('outside-err.txt', repoDir, ctx.fs, aborted.signal)).rejects.toThrow('canceled fp')
      outsideSpy.mockRestore()

      // Post-disposal enqueue rejects cleanly instead of hitting closed storage.
      await ctx.fiber.dispose()
      await expect(service.write({
        scope: 'user',
        kind: 'user',
        title: 'After dispose',
        summary: 'Should reject',
        content: 'Write attempted after LocalMemoryService disposal.',
      })).rejects.toThrow('disposed')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
