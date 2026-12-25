import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FsVersion, type FileSystem, type FsInfo, type FsTarget } from '@deepseek-ai/dsh-fs'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  classifyAutoAdmission,
  evaluateNoiseAdmission,
  isEligibleForDecay,
  MemoryError,
  MemoryId,
  MemoryService,
  MemoryWorkspaceKey,
  parseMemoryEntry,
  renderMemoryIndex,
  resolveWorkspaceKey,
  serializeMemoryEntry,
  type MemoryEntry,
} from '../src/index.ts'

function makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: MemoryId('mem-001'),
    scope: 'project',
    workspaceKey: MemoryWorkspaceKey('demo-0123456789'),
    kind: 'project',
    state: 'active',
    origin: 'explicit',
    title: 'Build command',
    summary: 'Run pnpm build before release',
    content: 'Always run pnpm build before releasing packages in this monorepo.',
    pinned: false,
    hitCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    verifiedPaths: [],
    ...overrides,
  }
}

describe('MemoryError and MemoryService base', () => {
  it('constructs typed MemoryError with stable code and cause', () => {
    const cause = new Error('disk full')
    const error = new MemoryError('write failed', 'MEMORY_STORAGE_ERROR', { cause })
    expect(error.name).toBe('MemoryError')
    expect(error.code).toBe('MEMORY_STORAGE_ERROR')
    expect(error.message).toBe('write failed')
    expect(error.cause).toBe(cause)
  })

  it('registers subclass name on ctx.memory', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    class StubMemory extends MemoryService {
      override resolveWorkspace = async () => ({ workspaceKey: MemoryWorkspaceKey('s-1'), projectRoot: '/tmp' })
      override buildBaseline = async () => ({ workspaceKey: MemoryWorkspaceKey('s-1'), text: '', digest: '0', userEntryIds: [], projectEntryIds: [], totalBytes: 0 })
      override search = async () => []
      override get = async () => undefined
      override write = async () => makeEntry()
      override admitExtracted = async () => []
      override setPinned = async () => makeEntry()
      override promote = async () => makeEntry()
      override archive = async () => makeEntry()
      override delete = async () => false
      override list = async () => []
      override maintain = async () => ({ workspaceKey: MemoryWorkspaceKey('s-1'), checkedCount: 0, markedStale: [], archivedByDecay: [], reconciledFromDisk: [] })
      override dashboard = async () => ({ workspaceKey: MemoryWorkspaceKey('s-1'), projectRoot: '/tmp', counts: { active: 0, candidate: 0, stale: 0, archived: 0 }, baselineBytes: 0, entries: [] })
    }
    const ctx = new Context()
    await ctx.plugin(StubMemory)
    expect(ctx.memory).toBeInstanceOf(MemoryService)
    await ctx.fiber.dispose()
  })
})

describe('resolveWorkspaceKey', () => {
  it('shares the exact same key across main repo and linked Git worktrees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mem-ws-'))
    try {
      const mainRepo = join(root, 'MyRepo')
      const mainGit = join(mainRepo, '.git')
      const wt1 = join(root, 'worktree-one')
      const wt2 = join(root, 'worktree-two')
      const wt1GitDir = join(mainGit, 'worktrees', 'wt1')
      const wt2GitDir = join(mainGit, 'worktrees', 'wt2')
      const wt2Subdir = join(wt2, 'packages', 'sub')
      const bareWt = join(root, 'bare-wt')
      const bareGitDir = join(root, 'standalone-gitdir')
      const noGit = join(root, '!!!')

      await mkdir(wt1GitDir, { recursive: true })
      await mkdir(wt2GitDir, { recursive: true })
      await mkdir(wt2Subdir, { recursive: true })
      await mkdir(wt1, { recursive: true })
      await mkdir(bareWt, { recursive: true })
      await mkdir(bareGitDir, { recursive: true })
      await mkdir(noGit, { recursive: true })

      await writeFile(join(wt1, '.git'), `gitdir: ${wt1GitDir}\n`, 'utf8')
      await writeFile(join(wt1GitDir, 'commondir'), '../..\n', 'utf8')
      await writeFile(join(wt2, '.git'), 'gitdir: ../MyRepo/.git/worktrees/wt2\n', 'utf8')
      await writeFile(join(wt2GitDir, 'commondir'), '../..\n', 'utf8')
      await writeFile(join(bareWt, '.git'), `gitdir: ${bareGitDir}\n`, 'utf8')

      const mainResolved = await resolveWorkspaceKey(mainRepo)
      const wt1Resolved = await resolveWorkspaceKey(wt1)
      const wt2Resolved = await resolveWorkspaceKey(wt2Subdir)
      const bareResolved = await resolveWorkspaceKey(bareWt)
      const fallbackResolved = await resolveWorkspaceKey(noGit)

      expect(wt1Resolved.workspaceKey).toBe(mainResolved.workspaceKey)
      expect(wt2Resolved.workspaceKey).toBe(mainResolved.workspaceKey)
      expect(mainResolved.sharedGitDir).toBeDefined()
      expect(wt1Resolved.sharedGitDir).toBe(mainResolved.sharedGitDir)
      expect(bareResolved.sharedGitDir).toContain('standalone-gitdir')
      expect(fallbackResolved.sharedGitDir).toBeUndefined()
      expect(fallbackResolved.workspaceKey).toMatch(/^workspace-[0-9a-f]{10}$/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps walking when a .git file lacks a gitdir directive', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mem-invalid-git-'))
    try {
      const child = join(root, 'repo')
      await mkdir(child, { recursive: true })
      await writeFile(join(child, '.git'), 'not a gitdir file\n', 'utf8')
      const resolved = await resolveWorkspaceKey(child)
      expect(resolved.sharedGitDir).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('supports an optional FileSystem provider and propagates non-ENOENT errors', async () => {
    const files = new Map<string, string>([
      ['/repo/.git', 'gitdir: /repo/.git-meta'],
      ['/repo/.git-meta/commondir', '/shared/.git'],
    ])
    const types = new Map<string, FsInfo['type']>([
      ['/repo/.git', 'file'],
      ['/repo/.git-meta/commondir', 'file'],
      ['/symlink/.git', 'other'],
    ])
    const keyOf = (target: FsTarget): string =>
      target.targetKey.replaceAll('\\', '/').replace(/^[A-Za-z]:/, '')
    const makeFakeFs = (impl: Partial<FileSystem>): FileSystem =>
      Object.assign(Object.create(null) as FileSystem, impl)
    const fakeFs = makeFakeFs({
      resolve: async (path: string) => ({ targetKey: path }) as FsTarget,
      stat: async (target: FsTarget) => {
        const type = types.get(keyOf(target))
        return type === undefined ? undefined : { version: FsVersion('v1'), type, size: 10 }
      },
      readText: async (target: FsTarget) => files.get(keyOf(target)) ?? '',
    })

    const controller = new AbortController()
    const resolved = await resolveWorkspaceKey('/repo', fakeFs, controller.signal)
    expect(resolved.sharedGitDir).toContain('shared/.git')

    const resolvedNoSig = await resolveWorkspaceKey('/repo', fakeFs)
    expect(resolvedNoSig.sharedGitDir).toContain('shared/.git')

    const symResolved = await resolveWorkspaceKey('/symlink', fakeFs)
    expect(symResolved.sharedGitDir).toBeUndefined()

    const failingFs = makeFakeFs({
      resolve: async (path: string) => ({ targetKey: path }) as FsTarget,
      stat: async () => ({ version: FsVersion('v1'), type: 'directory', size: 0 }),
      readText: async () => '',
    })
    const dirResolved = await resolveWorkspaceKey('/dir', failingFs)
    expect(dirResolved.sharedGitDir).toContain('.git')

    const errFs = makeFakeFs({
      resolve: async () => {
        const err = new Error('permission denied') as NodeJS.ErrnoException
        err.code = 'EACCES'
        throw err
      },
      stat: async () => undefined,
      readText: async () => '',
    })
    await expect(resolveWorkspaceKey('/denied', errFs)).rejects.toThrow('permission denied')

    const nativeErr = await resolveWorkspaceKey('\0invalid').catch((e: unknown) => e)
    expect(nativeErr).toBeInstanceOf(Error)
  })
})

describe('codec (serializeMemoryEntry, parseMemoryEntry, renderMemoryIndex)', () => {
  it('round-trips full entry metadata including verifiedPaths and special characters', () => {
    const entry = makeEntry({
      title: 'Quote: "test" #hash',
      summary: 'Line 1\nLine 2',
      content: 'Body with details\nand multiple lines.',
      pinned: true,
      hitCount: 3,
      lastHitAt: 1_700_000_123_000,
      sourceSessionId: SessionId('sess-42'),
      staleReason: 'modified path: src/index.ts',
      verifiedPaths: [
        { path: 'src/index.ts', exists: true, size: 120, sha256: 'abcdef' },
        { path: 'src/missing.ts', exists: false },
      ],
    })
    const serialized = serializeMemoryEntry(entry)
    const parsed = parseMemoryEntry(serialized.replaceAll('\n', '\r\n'))
    expect(parsed).toEqual(entry)
  })

  it('round-trips minimal user entry with empty verifiedPaths and human unquoted scalars', () => {
    const raw = [
      '---',
      'id: mem-human',
      'scope: user',
      'kind: user',
      'state: active',
      'origin: user',
      'title: Prefer concise replies',
      'summary: Keep replies short and direct',
      'pinned: false',
      'hitCount: 0',
      'createdAt: 100',
      'updatedAt: 200',
      '',
      'verifiedPaths:',
      '  - path: "src/guide.ts"',
      '    exists: true',
      '    ignoredKey: value',
      '    noColonLine',
      'extraField: ignored',
      '---',
      '',
      'User prefers concise technical answers.',
      '',
    ].join('\n')
    const parsed = parseMemoryEntry(raw)
    expect(parsed.id).toBe('mem-human')
    expect(parsed.scope).toBe('user')
    expect(parsed.workspaceKey).toBeUndefined()
    expect(parsed.verifiedPaths).toEqual([{ path: 'src/guide.ts', exists: true }])

    const serialized = serializeMemoryEntry(parsed)
    expect(parseMemoryEntry(serialized).verifiedPaths).toEqual(parsed.verifiedPaths)
  })

  it('rejects malformed frontmatter cleanly', () => {
    expect(() => parseMemoryEntry('no frontmatter')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\n')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nno colon line\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "unterminated\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: false\nhitCount: 0\ncreatedAt: 1\nupdatedAt: 1\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "123\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: bad\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: false\nhitCount: 0\ncreatedAt: 1\nupdatedAt: 1\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: false\nhitCount: 0\ncreatedAt: 1\nupdatedAt: 1\nverifiedPaths:\n  - noColon\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: maybe\nhitCount: 0\ncreatedAt: 1\nupdatedAt: 1\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: false\nhitCount: -1\ncreatedAt: 1\nupdatedAt: 1\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: false\nhitCount: 0\ncreatedAt: 1\nupdatedAt: 1\nverifiedPaths:\n  - path: "x"\n---\nbody')).toThrow(MemoryError)
    expect(() => parseMemoryEntry('---\nid: "a"\nscope: user\nkind: user\nstate: active\norigin: user\ntitle: "t"\nsummary: "s"\npinned: false\nhitCount: 0\ncreatedAt: 1\nupdatedAt: 1\nverifiedPaths:\n  - path: "x"\n    exists: nope\n---\nbody')).toThrow(MemoryError)
  })

  it('ranks deterministically, adds badges, and enforces strict UTF-8 byte budget', () => {
    const empty = renderMemoryIndex([makeEntry({ state: 'candidate' }), makeEntry({ id: MemoryId('m2'), state: 'archived' })], 512, 'Project')
    expect(empty).toEqual({ text: '', includedIds: [], omittedCount: 0, totalBytes: 0 })

    const entries: MemoryEntry[] = [
      makeEntry({ id: MemoryId('ref'), kind: 'reference', title: 'Docs', summary: 'Link to docs', hitCount: 10, updatedAt: 5 }),
      makeEntry({ id: MemoryId('fb-auto'), kind: 'feedback', origin: 'auto-high', title: 'Use strict TS', summary: 'Never add any casts', hitCount: 1, updatedAt: 5 }),
      makeEntry({ id: MemoryId('usr-stale'), kind: 'user', state: 'stale', title: 'Old path', summary: 'Moved file', hitCount: 2, updatedAt: 5 }),
      makeEntry({ id: MemoryId('pin-low'), kind: 'reference', pinned: true, title: 'Pinned ref', summary: 'Always visible', hitCount: 0, updatedAt: 1 }),
      makeEntry({ id: MemoryId('fb-hit'), kind: 'feedback', title: 'Higher hit', summary: 'Checked often', hitCount: 5, updatedAt: 2 }),
      makeEntry({ id: MemoryId('fb-tie-b'), kind: 'feedback', title: 'Tie B', summary: 'Same score B', hitCount: 1, updatedAt: 5 }),
      makeEntry({ id: MemoryId('fb-tie-a'), kind: 'feedback', title: 'Tie A', summary: 'Same score A', hitCount: 1, updatedAt: 6 }),
      makeEntry({ id: MemoryId('fb-id-a'), kind: 'feedback', title: 'ID A', summary: 'Same hit and time', hitCount: 1, updatedAt: 5 }),
      makeEntry({ id: MemoryId('fb-id-z'), kind: 'feedback', title: 'ID Z', summary: 'Same hit and time Z', hitCount: 1, updatedAt: 5 }),
    ]

    const full = renderMemoryIndex(entries, 4096, 'Project Memory')
    expect(full.omittedCount).toBe(0)
    expect(full.includedIds[0]).toBe('pin-low')
    expect(full.includedIds[1]).toBe('fb-hit')
    expect(full.text).toContain('[pin]')
    expect(full.text).toContain('[auto]')
    expect(full.text).toContain('[stale: unverified]')

    const bounded = renderMemoryIndex(entries, 240, 'Project Memory')
    expect(bounded.totalBytes).toBeLessThanOrEqual(240)
    expect(bounded.omittedCount).toBeGreaterThan(0)
    expect(bounded.text).toContain('additional memories searchable via memory_search')

    const tiny = renderMemoryIndex(
      [makeEntry({ title: '中文标题非常长用于测试UTF8截断边界情况', summary: '多字节内容测试' })],
      16,
      '标题超长非常非常长',
    )
    expect(tiny.totalBytes).toBeLessThanOrEqual(16)
    expect(tiny.omittedCount).toBe(1)
  })
})

describe('governance rules', () => {
  it('filters empty, too-short, and transient noise while accepting durable facts', () => {
    expect(evaluateNoiseAdmission({ title: 'Valid rule', summary: 'Use pnpm test', content: 'Always run targeted pnpm vitest commands for verification.' }))
      .toEqual({ accepted: true })
    expect(evaluateNoiseAdmission({ title: '  ', summary: 's', content: 'long enough durable content here' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 't', summary: '  ', content: 'long enough durable content here' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 't', summary: 's', content: 'too short' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 'Server', summary: 'Failed on localhost:3000', content: 'Cannot start dev server on localhost:3000 right now.' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 'Session', summary: 'Trace id', content: 'session_id: abcdef12345 failed during retry loop.' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 'Crash', summary: 'Stack dump', content: '2026-01-01T12:00:00Z Error: boom at main (index.ts:1)' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 'Log', summary: 'Commit entry', content: 'commit 0123456789abcdef\nAuthor: Someone' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 'One-liner', summary: 'Commit', content: 'abc1234 feat add something temporary here' }).accepted).toBe(false)
    expect(evaluateNoiseAdmission({ title: 'WIP: refactor', summary: 'Halfway done', content: 'Currently working on refactoring the module.' }).accepted).toBe(false)
  })

  it('classifies dual-track auto-admission', () => {
    expect(classifyAutoAdmission({ kind: 'feedback', confidence: 'high' })).toEqual({ origin: 'auto-high', state: 'active' })
    expect(classifyAutoAdmission({ kind: 'user', confidence: 'high' })).toEqual({ origin: 'auto-high', state: 'active' })
    expect(classifyAutoAdmission({ kind: 'project', confidence: 'high' })).toEqual({ origin: 'auto-low', state: 'candidate' })
    expect(classifyAutoAdmission({ kind: 'reference', confidence: 'high' })).toEqual({ origin: 'auto-low', state: 'candidate' })
    expect(classifyAutoAdmission({ kind: 'feedback', confidence: 'low' })).toEqual({ origin: 'auto-low', state: 'candidate' })
  })

  it('evaluates zero-hit decay eligibility', () => {
    const day = 86_400_000
    const createdAt = 1_000_000
    expect(isEligibleForDecay({ state: 'active', pinned: false, hitCount: 0, createdAt }, createdAt + 30 * day, 30)).toBe(true)
    expect(isEligibleForDecay({ state: 'active', pinned: false, hitCount: 0, createdAt }, createdAt + 29 * day, 30)).toBe(false)
    expect(isEligibleForDecay({ state: 'active', pinned: true, hitCount: 0, createdAt }, createdAt + 60 * day, 30)).toBe(false)
    expect(isEligibleForDecay({ state: 'active', pinned: false, hitCount: 1, createdAt }, createdAt + 60 * day, 30)).toBe(false)
    expect(isEligibleForDecay({ state: 'candidate', pinned: false, hitCount: 0, createdAt }, createdAt + 60 * day, 30)).toBe(false)
    expect(isEligibleForDecay({ state: 'active', pinned: false, hitCount: 0, createdAt, lastHitAt: createdAt + 20 * day }, createdAt + 40 * day, 30)).toBe(false)
  })
})
