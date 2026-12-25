import { Context, Service } from '@deepseek-ai/cordis'
import type { SkillAuditReport, SkillLockEntry } from '@deepseek-ai/dsh-skill-audit'
import type {
  InstalledSkillEntry, ManagedSkillListRequest, SkillDiffRequest, SkillFileDiff, SkillInstallFilesRequest,
  SkillInstallResult, SkillScope,
} from '@deepseek-ai/dsh-skill-manager/types'
import type { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SkillSourceAdapter, SkillSourceTree } from '../src/adapters.ts'
import SkillMarket, { type Config } from '../src/index.ts'
import type { SkillMarketEntry, SkillMarketQuery, SkillMarketSourceConfig } from '../src/types.ts'
import { skillDocument } from './support.ts'

const SOURCE: SkillMarketSourceConfig = { id: 'src', kind: 'fake', url: 'https://x.example' }
const ORIGIN = {
  source: 'https://github.com/owner/repo',
  sourceType: 'github',
  sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha',
  ref: 'HEAD',
  skillName: 'alpha',
  via: 'src',
} as const
const REPORT: SkillAuditReport = {
  digest: 'd'.repeat(64), riskLevel: 'clean', requiresConfirmation: false, blocked: false,
  companionScripts: [], blockedBinaries: [], findings: [],
}
const DOCUMENT = skillDocument('alpha')

/** One configured source list and read limits, as a plugin config writes them. */
type Input = Partial<{
  sources: SkillMarketSourceConfig[]
  fetchTimeoutMs: number
  maxIndexBytes: number
  maxArchiveBytes: number
  maxArchiveFiles: number
  maxSkillBytes: number
  maxFiles: number
  maxPreviewFileBytes: number
  cacheTtlMs: number
  maxCachedListings: number
  maxCachedTrees: number
  blockedHosts: string[]
}>

/** What one mounted market delegates to. */
interface MountOptions {
  installed?: InstalledSkillEntry[]
  install?: (request: SkillInstallFilesRequest) => Promise<SkillInstallResult>
  previewDiff?: (request: SkillDiffRequest) => Promise<SkillFileDiff[]>
  settings?: (ns: string, patch: object) => Promise<void>
  entryId?: boolean
  manager?: boolean
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

function entry(id: string, fields: Partial<SkillMarketEntry> = {}): SkillMarketEntry {
  return { id, name: id, description: `Description of ${id}`, tags: [], sourceUrl: `https://x.example/${id}`, ...fields }
}

function tree(files: Record<string, Uint8Array> = { 'SKILL.md': text(DOCUMENT) }): SkillSourceTree {
  return { entry: entry('alpha'), files: new Map(Object.entries(files)), origin: ORIGIN }
}

function fakeAdapter(fields: Partial<SkillSourceAdapter> = {}): SkillSourceAdapter {
  return {
    kind: 'fake',
    problem: () => undefined,
    list: () => Promise.resolve({ entries: [], warnings: [] }),
    fetch: () => {
      throw new Error('the test did not stub this read')
    },
    ...fields,
  }
}

function installed(name: string, scope: SkillScope, lock?: SkillLockEntry): InstalledSkillEntry {
  return {
    name, description: 'Does one thing', scope, enabled: true, modelInvocable: false, userInvocable: true,
    snapshots: [], files: ['SKILL.md'], ...lock === undefined ? {} : { lock },
  }
}

async function mount(config: Input = {}, options: MountOptions = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  if (options.manager !== false) {
    const install = options.install ?? (async (request: SkillInstallFilesRequest): Promise<SkillInstallResult> => ({
      entry: installed(request.name, request.scope),
      report: REPORT,
    }))
    const previewDiff = options.previewDiff ?? (async (): Promise<SkillFileDiff[]> => [])
    class Manager extends Service {
      constructor(inner: Context) { super(inner, 'skillManager') }
      list(_request: ManagedSkillListRequest) { return Promise.resolve(options.installed ?? []) }
      installSkill(request: SkillInstallFilesRequest) { return install(request) }
      previewDiff(request: SkillDiffRequest) { return previewDiff(request) }
    }
    await ctx.plugin(Manager)
  }
  if (options.settings !== undefined) {
    const update = options.settings
    class Settings extends Service {
      constructor(inner: Context) { super(inner, 'settings') }
      update(ns: string, patch: object) { return update(ns, patch) }
    }
    await ctx.plugin(Settings)
  }
  class MountedMarket extends SkillMarket {
    constructor(inner: Context, resolved: Config) {
      if (options.entryId !== false) Object.defineProperty(inner.fiber, 'entry', { value: { options: { id: 'skill-market' } } })
      super(inner, resolved)
    }
  }
  await ctx.plugin(MountedMarket, { sources: [], ...config })
  return { ctx, market: ctx.skillMarket }
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(() => {
    throw new Error('expected a failure')
  }, (error: unknown) => error)
}

it('lists every configured source with the reason it is unusable', async () => {
  const { market } = await mount({
    sources: [
      { id: 'first', kind: 'fake', url: 'https://a.example' },
      { id: 'bad-kind', kind: 'other', url: 'https://b.example' },
      { id: 'bad-url', kind: 'github', url: 'not a repository', title: 'Pinned' },
      { id: 'first', kind: 'fake', url: 'https://duplicate.example' },
    ],
  })
  market.registerAdapter(fakeAdapter())
  expect(market.listSources()).toEqual([
    { id: 'first', kind: 'fake', url: 'https://a.example' },
    { id: 'bad-kind', kind: 'other', url: 'https://b.example', error: 'unknown source kind other' },
    { id: 'bad-url', kind: 'github', url: 'not a repository', title: 'Pinned', error: 'not a GitHub repository address' },
  ])
})

it('writes the configured sources through Settings', async () => {
  const update = vi.fn(async () => {})
  const { market } = await mount({}, { settings: update })
  market.registerAdapter(fakeAdapter())
  await market.setSources([
    { id: 'one', kind: 'fake', url: 'https://a.example' },
    { id: 'two', kind: 'github', url: 'owner/repo', title: 'Pinned' },
  ])
  expect(update).toHaveBeenCalledWith('skill-market', {
    sources: [
      { id: 'one', kind: 'fake', url: 'https://a.example' },
      { id: 'two', kind: 'github', url: 'owner/repo', title: 'Pinned' },
    ],
  })
})

it('refuses a malformed source list', async () => {
  const { market } = await mount({}, { settings: async () => {} })
  const error = await failure(market.setSources([{ id: 'one' } as never]))
  expect(error).toMatchObject({ code: 'skill-market/invalid-request', details: { field: 'sources' } })
})

it.each([
  ['an id Settings does not accept', [{ id: 'One', kind: 'fake', url: 'https://a.example' }], 'One', 'the id must be lowercase letters, digits, and dashes'],
  [
    'a duplicated id',
    [{ id: 'one', kind: 'fake', url: 'https://a.example' }, { id: 'one', kind: 'fake', url: 'https://b.example' }],
    'one',
    'another source already carries this id',
  ],
  ['a source no adapter reads', [{ id: 'one', kind: 'nope', url: 'https://a.example' }], 'one', 'unknown source kind nope'],
])('refuses to configure %s', async (_case, sources, sourceId, reason) => {
  const update = vi.fn(async () => {})
  const { market } = await mount({}, { settings: update })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.setSources(sources))
  expect(error).toMatchObject({ code: 'skill-market/invalid-source', details: { sourceId, reason } })
  expect(update).not.toHaveBeenCalled()
})

it.each([
  ['Settings is not mounted', {}],
  ['the plugin has no entry id', { entryId: false, settings: async () => {} }],
])('refuses to write sources when %s', async (_case, options) => {
  const { market } = await mount({}, options)
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.setSources([{ id: 'one', kind: 'fake', url: 'https://a.example' }]))
  expect(error).toMatchObject({ code: 'skill-market/unavailable', details: { service: 'settings', reason: 'not-mounted' } })
})

it('searches one source and reports where its entries are installed', async () => {
  const entries = [entry('alpha'), entry('beta', { tags: ['pdf'] }), entry('gamma', { author: 'Ann' })]
  const list = vi.fn(async () => ({ entries, warnings: ['gamma: something'] }))
  const managerList = vi.fn(async (_request: ManagedSkillListRequest) => [installed('beta', 'user'), installed('beta', 'workspace')])
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  class Manager extends Service {
    constructor(inner: Context) { super(inner, 'skillManager') }
    list(request: ManagedSkillListRequest) { return managerList(request) }
  }
  await ctx.plugin(Manager)
  class MountedMarket extends SkillMarket {
    constructor(inner: Context, resolved: Config) {
      Object.defineProperty(inner.fiber, 'entry', { value: { options: { id: 'skill-market' } } })
      super(inner, resolved)
    }
  }
  await ctx.plugin(MountedMarket, { sources: [SOURCE] })
  ctx.skillMarket.registerAdapter(fakeAdapter({ list }))
  const result = await ctx.skillMarket.search('src', { text: 'PDF', offset: 0, limit: 10, workspacePath: '/work' })
  expect(result).toEqual({
    sourceId: 'src',
    entries: [entries[1]],
    total: 1,
    nextOffset: null,
    installedScopes: { beta: ['user', 'workspace'] },
    warnings: ['gamma: something'],
  })
  expect(managerList).toHaveBeenCalledWith({ workspacePath: '/work' })
  expect(list).toHaveBeenCalledWith(SOURCE, expect.objectContaining({ text: 'PDF' }))
})

it.each([
  ['description of alpha', ['alpha']],
  ['ann', ['beta']],
  ['pdf', ['gamma']],
  ['other.example', ['delta']],
  ['zzz', []],
])('matches %s against an entry\'s fields', async (needle, expected) => {
  const entries = [
    entry('alpha'),
    { id: 'beta', name: 'beta', tags: [], sourceUrl: 'https://x.example/beta', author: 'Ann' },
    entry('gamma', { tags: ['pdf'] }),
    entry('delta', { sourceUrl: 'https://other.example/delta' }),
  ]
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list: async () => ({ entries, warnings: [] }) }))
  const result = await market.search('src', { text: needle, offset: 0, limit: 10 })
  expect(result.entries.map(found => found.id)).toEqual(expected)
})

it('pages the matches of one search', async () => {
  const entries = [entry('alpha'), entry('beta'), entry('gamma')]
  const list = vi.fn(async () => ({ entries, warnings: [] }))
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list }))
  const first = await market.search('src', { text: '', offset: 0, limit: 2 })
  expect([first.entries.map(found => found.id), first.total, first.nextOffset]).toEqual([['alpha', 'beta'], 3, 2])
  const last = await market.search('src', { text: '', offset: 2, limit: 2 })
  expect([last.entries.map(found => found.id), last.total, last.nextOffset]).toEqual([['gamma'], 3, null])
  expect(list).toHaveBeenCalledOnce()
})

it('searches with the default page when the request names none', async () => {
  const entries = Array.from({ length: 30 }, (_unused, index) => entry(`skill-${String(index)}`))
  const list = vi.fn(async () => ({ entries, warnings: [] }))
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list }))
  const result = await market.search('src', {} as SkillMarketQuery)
  expect([result.entries.length, result.total, result.nextOffset]).toEqual([25, 30, 25])
  expect(list).toHaveBeenCalledWith(SOURCE, expect.objectContaining({ text: '' }))
})

it.each([
  ['no configured source', 'missing', 'skill-market/unknown-source'],
  ['a source of an unknown kind', 'other', 'skill-market/invalid-source'],
  ['a source the adapter refuses', 'broken', 'skill-market/invalid-source'],
])('refuses to search %s', async (_case, sourceId, code) => {
  const { market } = await mount({
    sources: [SOURCE, { id: 'other', kind: 'nope', url: 'https://y.example' }, { id: 'broken', kind: 'fake', url: 'https://z.example' }],
  })
  market.registerAdapter(fakeAdapter({
    problem: source => source.id === 'broken' ? 'refused by the adapter' : undefined,
  }))
  const error = await failure(market.search(sourceId, { text: '', offset: 0, limit: 10 }))
  expect(error).toMatchObject({ code })
})

it.each([
  { limit: 0 },
  { limit: 101 },
  { offset: -1 },
  { offset: 1.5 },
])('refuses the query %j', async (fields) => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.search('src', { text: '', offset: 0, limit: 10, ...fields }))
  expect(error).toMatchObject({ code: 'skill-market/invalid-request', details: { field: 'query' } })
})

it('reads one listing once for concurrent and repeated searches', async () => {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const list = vi.fn(async () => {
    await gate
    return { entries: [entry('alpha')], warnings: [] }
  })
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list }))
  const query = { text: 'a', offset: 0, limit: 10 }
  const both = Promise.all([market.search('src', query), market.search('src', query)])
  release()
  await both
  await market.search('src', query)
  expect(list).toHaveBeenCalledOnce()
})

it('reads the listing again when the request refreshes or the cached page expired', async () => {
  const list = vi.fn(async () => ({ entries: [], warnings: [] }))
  const { market } = await mount({ sources: [SOURCE], cacheTtlMs: 0 })
  market.registerAdapter(fakeAdapter({ list }))
  const query = { text: '', offset: 0, limit: 10 }
  await market.search('src', query)
  await market.search('src', query)
  await market.search('src', { ...query, refresh: true })
  expect(list).toHaveBeenCalledTimes(3)
})

it('retries a listing that failed', async () => {
  const list = vi.fn()
    .mockRejectedValueOnce(new Error('source is down'))
    .mockResolvedValue({ entries: [entry('alpha')], warnings: [] })
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list }))
  const query = { text: '', offset: 0, limit: 10 }
  await expect(market.search('src', query)).rejects.toThrow('source is down')
  const result = await market.search('src', query)
  expect(result.entries.map(found => found.id)).toEqual(['alpha'])
  expect(list).toHaveBeenCalledTimes(2)
})

it('reads a source through the adapter registered last for its kind', async () => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list: async () => ({ entries: [entry('first')], warnings: [] }) }))
  market.registerAdapter(fakeAdapter({ list: async () => ({ entries: [entry('second')], warnings: [] }) }))
  const result = await market.search('src', { text: '', offset: 0, limit: 10 })
  expect(result.entries.map(found => found.id)).toEqual(['second'])
})

it('drops cached reads and announces the change when Settings updates the plugin', async () => {
  const list = vi.fn(async () => ({ entries: [], warnings: [] }))
  const fetchTree = vi.fn(async () => tree())
  const { ctx, market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ list, fetch: fetchTree }))
  let changed = 0
  ctx.on('skill-market/changed', () => {
    changed += 1
  })
  await market.search('src', { text: '', offset: 0, limit: 10 })
  await market.inspect('src', 'alpha', {})
  ctx.emit('loader/volatile-update', [['sources']])
  expect(changed).toBe(1)
  await market.search('src', { text: '', offset: 0, limit: 10 })
  await market.inspect('src', 'alpha', {})
  expect(list).toHaveBeenCalledTimes(2)
  expect(fetchTree).toHaveBeenCalledTimes(2)
})

it('inspects one entry: previews, audit, size, and Skill Pack guides', async () => {
  const files = {
    'SKILL.md': text(DOCUMENT),
    'guides/architecture.md': text('# Architecture'),
    'guides/testing.MD': text('# Testing'),
    'reference.md': text('notes'),
    'logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
  }
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ fetch: async () => tree(files) }))
  const inspection = await market.inspect('src', 'alpha', {})
  expect(inspection.entry).toEqual(entry('alpha'))
  expect(inspection.files).toEqual([
    { path: 'SKILL.md', size: text(DOCUMENT).byteLength, binary: false, truncated: false, content: DOCUMENT },
    { path: 'guides/architecture.md', size: 14, binary: false, truncated: false, content: '# Architecture' },
    { path: 'guides/testing.MD', size: 9, binary: false, truncated: false, content: '# Testing' },
    { path: 'logo.png', size: 6, binary: true, truncated: false },
    { path: 'reference.md', size: 5, binary: false, truncated: false, content: 'notes' },
  ])
  expect(inspection.packGuides).toEqual(['guides/architecture.md', 'guides/testing.MD'])
  expect(inspection.audit.riskLevel).toBe('clean')
  expect(inspection.totalBytes).toBe(text(DOCUMENT).byteLength + 34)
  expect(inspection.origin).toEqual(ORIGIN)
  expect(inspection.diff).toBeUndefined()
})

it('truncates a preview that passes the per-file bound', async () => {
  const { market } = await mount({ sources: [SOURCE], maxPreviewFileBytes: 4 })
  market.registerAdapter(fakeAdapter({ fetch: async () => tree({ 'SKILL.md': text('abcdefgh') }) }))
  const inspection = await market.inspect('src', 'alpha', {})
  expect(inspection.files).toEqual([{ path: 'SKILL.md', size: 8, binary: false, truncated: true, content: 'abcd' }])
})

it('compares an entry with the installed skill of the same name', async () => {
  const previewDiff = vi.fn(async () => [{ path: 'SKILL.md', status: 'modified' as const, binary: false }])
  const { market } = await mount({ sources: [SOURCE] }, { installed: [installed('alpha', 'user')], previewDiff })
  market.registerAdapter(fakeAdapter({ fetch: async () => tree() }))
  const inspection = await market.inspect('src', 'alpha', { scope: 'user', workspacePath: '/work' })
  expect(inspection.diff).toEqual([{ path: 'SKILL.md', status: 'modified', binary: false }])
  expect(previewDiff).toHaveBeenCalledWith({
    name: 'alpha', scope: 'user', files: { 'SKILL.md': DOCUMENT }, workspacePath: '/work',
  })
})

it('compares an entry whose tree holds binary files', async () => {
  const previewDiff = vi.fn(async () => [{ path: 'logo.png', status: 'added' as const, binary: true }])
  const { market } = await mount({ sources: [SOURCE] }, { installed: [installed('alpha', 'user')], previewDiff })
  const files = { 'SKILL.md': text(DOCUMENT), 'logo.png': new Uint8Array([0, 1, 2]) }
  market.registerAdapter(fakeAdapter({ fetch: async () => tree(files) }))
  const inspection = await market.inspect('src', 'alpha', { scope: 'user' })
  expect(inspection.diff).toEqual([{ path: 'logo.png', status: 'added', binary: true }])
  expect(previewDiff).toHaveBeenCalledWith({
    name: 'alpha', scope: 'user', files: { 'SKILL.md': DOCUMENT },
    binaryFiles: { 'logo.png': Buffer.from([0, 1, 2]).toString('base64') },
  })
})

it.each([
  ['the request names no scope', {}, [installed('alpha', 'user')]],
  ['nothing is installed under that name', { scope: 'user' } as const, [installed('other', 'user')]],
  ['the skill is installed in another scope', { scope: 'workspace' } as const, [installed('alpha', 'user')]],
])('reports no diff when %s', async (_case, request, installedSkills) => {
  const { market } = await mount({ sources: [SOURCE] }, { installed: installedSkills })
  market.registerAdapter(fakeAdapter({ fetch: async () => tree() }))
  const inspection = await market.inspect('src', 'alpha', request)
  expect(inspection.diff).toBeUndefined()
})

it('searches and inspects without a skill manager', async () => {
  const { market } = await mount({ sources: [SOURCE] }, { manager: false })
  market.registerAdapter(fakeAdapter({
    list: async () => ({ entries: [entry('alpha')], warnings: [] }),
    fetch: async () => tree(),
  }))
  const result = await market.search('src', { text: '', offset: 0, limit: 10 })
  expect(result.installedScopes).toEqual({})
  const inspection = await market.inspect('src', 'alpha', { scope: 'user' })
  expect(inspection.diff).toBeUndefined()
})

it('refuses an inspect request with an unknown scope', async () => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.inspect('src', 'alpha', { scope: 'global' as never }))
  expect(error).toMatchObject({ code: 'skill-market/invalid-request', details: { field: 'request' } })
})

it.each([
  ['more files than an entry may hold', { maxFiles: 1 }, tree({ 'SKILL.md': text('a'), 'reference.md': text('b') }), 1],
  ['more bytes than an entry may hold', { maxSkillBytes: 2 }, tree({ 'SKILL.md': text('abc') }), 2],
])('refuses an entry with %s', async (_case, config, entryTree, limit) => {
  const { market } = await mount({ sources: [SOURCE], ...config })
  market.registerAdapter(fakeAdapter({ fetch: async () => entryTree }))
  const error = await failure(market.inspect('src', 'alpha', {}))
  expect(error).toMatchObject({ code: 'skill-market/too-large', details: { url: 'https://x.example/alpha', limit } })
})

it('reads one tree once until the request refreshes', async () => {
  const fetchTree = vi.fn(async () => tree())
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ fetch: fetchTree }))
  await market.inspect('src', 'alpha', {})
  await market.inspect('src', 'alpha', {})
  await market.inspect('src', 'alpha', { refresh: true })
  expect(fetchTree).toHaveBeenCalledTimes(2)
})

it('installs one entry into a scope', async () => {
  const install = vi.fn(async (request: SkillInstallFilesRequest) => ({
    entry: installed(request.name, request.scope, { ...request.lock, computedHash: 'c'.repeat(64) }),
    report: REPORT,
    snapshotCreated: { id: 'snapshot-1', digest: 'd'.repeat(64), createdAt: 1 },
  }))
  const { market } = await mount({ sources: [SOURCE] }, { install })
  market.registerAdapter(fakeAdapter({
    fetch: async () => tree({ 'SKILL.md': text(DOCUMENT), 'logo.png': new Uint8Array([0, 1, 2]) }),
  }))
  const result = await market.installSkill('src', 'alpha', { scope: 'workspace', workspacePath: '/work', modelInvocable: true })
  const digest = install.mock.calls[0]?.[0].acknowledgedAuditDigest
  expect(digest).toMatch(/^[0-9a-f]{64}$/u)
  expect(install).toHaveBeenCalledWith({
    name: 'alpha',
    scope: 'workspace',
    files: { 'SKILL.md': DOCUMENT },
    binaryFiles: { 'logo.png': Buffer.from([0, 1, 2]).toString('base64') },
    lock: ORIGIN,
    acknowledgedAuditDigest: digest,
    workspacePath: '/work',
    modelInvocable: true,
  })
  expect(result.entry.name).toBe('alpha')
  expect(result.audit).toBe(REPORT)
  expect(result.lock).toEqual({ ...ORIGIN, computedHash: 'c'.repeat(64) })
  expect(result.snapshotCreated).toEqual({ id: 'snapshot-1', digest: 'd'.repeat(64), createdAt: 1 })
})

it('records the source lock fields when the manager returns none', async () => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter({ fetch: async () => tree() }))
  const result = await market.installSkill('src', 'alpha', { scope: 'user' })
  expect(result.lock.computedHash).toMatch(/^[0-9a-f]{64}$/u)
  expect(result.lock).toEqual({ ...ORIGIN, computedHash: result.lock.computedHash })
  expect(result.snapshotCreated).toBeUndefined()
})

it('requires the acknowledged audit digest for a tree the audit flags', async () => {
  const install = vi.fn(async (request: SkillInstallFilesRequest) => ({
    entry: installed(request.name, request.scope),
    report: REPORT,
  }))
  const { market } = await mount({ sources: [SOURCE] }, { install })
  market.registerAdapter(fakeAdapter({
    fetch: async () => tree({ 'SKILL.md': text(DOCUMENT), 'run.sh': text('echo hello\n') }),
  }))
  const error = await failure(market.installSkill('src', 'alpha', { scope: 'user' }))
  expect(error).toMatchObject({ code: 'skill-market/confirmation-required', details: { name: 'alpha' } })
  expect(install).not.toHaveBeenCalled()
  const { report } = (error as RemoteError<'skill-market/confirmation-required'>).details
  const result = await market.installSkill('src', 'alpha', { scope: 'user', acknowledgedAuditDigest: report.digest })
  expect(result.entry.name).toBe('alpha')
  expect(install).toHaveBeenCalledOnce()
})

it('refuses a tree the audit blocks', async () => {
  const install = vi.fn()
  const { market } = await mount({ sources: [SOURCE] }, { install })
  market.registerAdapter(fakeAdapter({
    fetch: async () => tree({ 'SKILL.md': text(DOCUMENT), 'tool.exe': text('MZ') }),
  }))
  const error = await failure(market.installSkill('src', 'alpha', { scope: 'user' }))
  expect(error).toMatchObject({ code: 'skill-market/audit-blocked', details: { name: 'alpha' } })
  expect(install).not.toHaveBeenCalled()
})

it('refuses the workspace scope without a workspace path', async () => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.installSkill('src', 'alpha', { scope: 'workspace' }))
  expect(error).toMatchObject({ code: 'skill-market/invalid-request', details: { field: 'workspacePath' } })
})

it('refuses an install request with an unknown scope', async () => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.installSkill('src', 'alpha', { scope: 'global' as never }))
  expect(error).toMatchObject({ code: 'skill-market/invalid-request', details: { field: 'request' } })
})

it('refuses to install without a skill manager', async () => {
  const { market } = await mount({ sources: [SOURCE] }, { manager: false })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.installSkill('src', 'alpha', { scope: 'user' }))
  expect(error).toMatchObject({ code: 'skill-market/unavailable', details: { service: 'skillManager', reason: 'not-mounted' } })
})

it('refuses to install from an unknown source', async () => {
  const { market } = await mount({ sources: [SOURCE] })
  market.registerAdapter(fakeAdapter())
  const error = await failure(market.installSkill('missing', 'alpha', { scope: 'user' }))
  expect(error).toMatchObject({ code: 'skill-market/unknown-source', details: { sourceId: 'missing' } })
})

it('preserves non-UTF-8 bytes losslessly as base64 and marks their previews binary', async () => {
  const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0xc3, 0x28])
  const install = vi.fn(async (request: SkillInstallFilesRequest) => ({
    entry: installed(request.name, request.scope),
    report: REPORT,
  }))
  const { market } = await mount({ sources: [SOURCE] }, { install })
  market.registerAdapter(fakeAdapter({
    fetch: async () => tree({ 'SKILL.md': text(DOCUMENT), 'raw.txt': invalidUtf8 }),
  }))

  const inspection = await market.inspect('src', 'alpha', {})
  expect(inspection.files.find(file => file.path === 'raw.txt')).toEqual({
    path: 'raw.txt',
    size: invalidUtf8.byteLength,
    binary: true,
    truncated: false,
  })

  await market.installSkill('src', 'alpha', { scope: 'user' })
  expect(install).toHaveBeenCalledWith(expect.objectContaining({
    binaryFiles: { 'raw.txt': Buffer.from(invalidUtf8).toString('base64') },
  }))
})

it('evicts the least recently used cached listings and trees when cache caps are reached', async () => {
  const list = vi.fn(async () => ({ entries: [entry('alpha')], warnings: [] }))
  const fetchTree = vi.fn(async () => tree())
  const { market } = await mount({ sources: [SOURCE], maxCachedListings: 2, maxCachedTrees: 2 })
  market.registerAdapter(fakeAdapter({ list, fetch: fetchTree }))

  await market.search('src', { text: 'a', offset: 0, limit: 10 })
  await market.search('src', { text: 'b', offset: 0, limit: 10 })
  // Refresh 'a' as MRU so 'b' is evicted when 'c' arrives.
  await market.search('src', { text: 'a', offset: 0, limit: 10 })
  await market.search('src', { text: 'c', offset: 0, limit: 10 })
  expect(list).toHaveBeenCalledTimes(3)
  await market.search('src', { text: 'a', offset: 0, limit: 10 })
  expect(list).toHaveBeenCalledTimes(3)
  await market.search('src', { text: 'b', offset: 0, limit: 10 })
  expect(list).toHaveBeenCalledTimes(4)

  await market.inspect('src', 'one', {})
  await market.inspect('src', 'two', {})
  await market.inspect('src', 'one', {})
  await market.inspect('src', 'three', {})
  expect(fetchTree).toHaveBeenCalledTimes(3)
  await market.inspect('src', 'one', {})
  expect(fetchTree).toHaveBeenCalledTimes(3)
  await market.inspect('src', 'two', {})
  expect(fetchTree).toHaveBeenCalledTimes(4)
})
