/** Unified inventory, external/bundled skill policy toggles, Skill Pack guide discovery, and read-only audits. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { afterEach, expect, it, vi } from 'vitest'
import SkillManager, { type Config } from '../src/index.ts'

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actual, lstat: vi.fn(actual.lstat) }
})

const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

const tempDirs: string[] = []
afterEach(async () => {
  const fsp = await import('node:fs/promises')
  vi.mocked(fsp.lstat).mockImplementation(actualFs.lstat)
  for (const dir of tempDirs.splice(0)) await actualFs.rm(dir, { recursive: true, force: true })
})

interface Harness {
  readonly ctx: Context
  readonly manager: SkillManager
  readonly home: string
  readonly workspace: string
  readonly stateDir: string
}

function doc(name: string, description = 'Skill description'): string {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', 'Use the skill.', ''].join('\n')
}

async function mount(options: { registry?: boolean; overrides?: Partial<Config>; state?: unknown } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-skill-external-'))
  tempDirs.push(root)
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const stateDir = join(root, 'state')
  await mkdir(workspace, { recursive: true })
  if (options.state !== undefined) {
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'state.json'), JSON.stringify(options.state), 'utf8')
  }
  const ctx = new Context()
  if (options.registry !== false) await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillManager, {
    dshHome: home,
    stateDir,
    maxSkillBytes: 4096,
    maxFiles: 8,
    maxSnapshotsPerSkill: 2,
    maxPreviewFileBytes: 4096,
    ...options.overrides,
  })
  return { ctx, manager: ctx.skillManager, home, workspace, stateDir }
}

async function rejection(run: () => Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown> }> {
  try {
    await run()
  } catch (error) {
    return error as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error('expected the call to fail')
}

it('returns empty inventory when the skill registry is unavailable', async () => {
  const { manager } = await mount({ registry: false })
  expect(await manager.listInventory({})).toEqual({ managed: [], external: [] })
  expect(await rejection(() => manager.setExternalPolicy({ name: 'ghost', enabled: false, modelInvocable: false })))
    .toMatchObject({ code: 'skill-manager/not-found' })
})

it('separates managed skills (including session installs and pack guides) from external and bundled skills', async () => {
  const { ctx, manager, home, workspace } = await mount()
  const managedPack = await manager.installSkill({
    name: 'managed-pack',
    scope: 'user',
    files: { 'SKILL.md': doc('managed-pack'), 'guides/a.md': '# A' },
    lock: { source: 'https://example.test/pack', sourceType: 'github' },
  })
  expect(managedPack.entry.packGuides).toEqual(['guides/a.md'])
  await manager.installSkill({
    name: 'session-only',
    scope: 'session',
    files: { 'SKILL.md': doc('session-only') },
    lock: { source: 'https://example.test/session', sourceType: 'github' },
  })

  // Duplicate registration pointing into the managed directory must be excluded from external.
  ctx.skills.register({
    name: 'managed-pack',
    description: 'Managed copy',
    content: 'Body',
    source: 'user-dsh',
    provider: 'skill-filesystem',
    path: join(home, 'skills', 'managed-pack', 'SKILL.md'),
  })

  // External Skill Pack with nested guide, symlink, and non-guide file.
  const extDir = join(home, 'external-pack')
  await mkdir(join(extDir, 'guides', 'deep'), { recursive: true })
  await writeFile(join(extDir, 'SKILL.md'), doc('local-pack', 'Local pack'), 'utf8')
  await writeFile(join(extDir, 'guides', 'first.md'), '# First', 'utf8')
  await writeFile(join(extDir, 'guides', 'deep', 'second.md'), '# Second', 'utf8')
  await writeFile(join(extDir, 'guides', 'note.txt'), 'skip', 'utf8')
  await symlink(join(extDir, 'guides', 'first.md'), join(extDir, 'guides', 'link.md'), 'file')

  ctx.skills.register({
    name: 'local-pack',
    description: 'Local pack',
    content: 'Body',
    source: 'user-dsh',
    provider: 'skill-filesystem',
    path: join(extDir, 'SKILL.md'),
    resourceBase: { kind: 'directory', path: extDir },
  })
  ctx.skills.register({
    name: 'virtual-skill',
    description: 'Opaque skill',
    content: 'Body',
    source: 'runtime',
    resourceBase: { kind: 'opaque', description: 'memory' },
  })

  const inventory = await manager.listInventory({ workspacePath: workspace })
  expect(inventory.managed.map(item => item.name)).toEqual(['managed-pack', 'session-only'])
  expect(inventory.external.map(item => [item.name, item.packGuides])).toEqual([
    ['local-pack', ['guides/deep/second.md', 'guides/first.md']],
    ['virtual-skill', []],
  ])
})

it('handles lstat failures, guide collection bounds, and cached disabled/enabled external policies', async () => {
  const { ctx, manager, home } = await mount({
    overrides: { maxFiles: 2 },
    state: {
      version: 1,
      skills: {},
      externalPolicies: {
        'disabled-cached': {
          name: 'disabled-cached',
          enabled: false,
          description: 'Cached disabled skill',
          source: 'bundled',
          provider: 'dsh-cached',
          userInvocable: true,
        },
        'enabled-gone': {
          name: 'enabled-gone',
          enabled: true,
          description: 'Removed enabled skill',
          source: 'user-dsh',
          provider: 'skill-filesystem',
          userInvocable: true,
        },
      },
    },
  })
  const extDir = join(home, 'bounded')
  await mkdir(join(extDir, 'guides'), { recursive: true })
  await writeFile(join(extDir, 'SKILL.md'), doc('bounded'), 'utf8')
  await writeFile(join(extDir, 'guides', 'a.md'), '# A', 'utf8')
  await writeFile(join(extDir, 'guides', 'b.md'), '# B', 'utf8')
  await writeFile(join(extDir, 'guides', 'c.md'), '# C', 'utf8')
  await mkdir(join(extDir, 'guides', 'skip.fifo'))

  const fsp = await import('node:fs/promises')
  const broken = join(extDir, 'guides', 'a.md')
  vi.mocked(fsp.lstat).mockImplementation(async (target) => {
    if (String(target) === broken) throw new Error('stat failed')
    return await actualFs.lstat(target)
  })
  ctx.skills.register({
    name: 'bounded',
    description: 'Bounded',
    content: 'Body',
    source: 'user-dsh',
    provider: 'skill-filesystem',
    resourceBase: { kind: 'directory', path: extDir },
  })
  const inventory = await manager.listInventory({})
  expect(inventory.external.map(item => item.name)).toEqual(['bounded', 'disabled-cached'])
  const cached = inventory.external.find(item => item.name === 'disabled-cached')
  expect(cached).toMatchObject({ enabled: false, modelInvocable: true, packGuides: [] })
  expect(cached?.path).toBeUndefined()
})

it('skips missing guides directories cleanly and treats non-file non-dir entries without crashing', async () => {
  const { ctx, manager, home } = await mount()
  const extDir = join(home, 'no-guides')
  await mkdir(join(extDir, 'guides'), { recursive: true })
  await writeFile(join(extDir, 'SKILL.md'), doc('plain-ext'), 'utf8')
  await writeFile(join(extDir, 'guides', 'odd'), 'x', 'utf8')
  const fsp = await import('node:fs/promises')
  const oddPath = join(extDir, 'guides', 'odd')
  vi.mocked(fsp.lstat).mockImplementation(async (target) => {
    const stats = await actualFs.lstat(target)
    if (String(target) !== oddPath) return stats
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => false,
    })
  })
  ctx.skills.register({
    name: 'plain-ext',
    description: 'Plain',
    content: 'Body',
    source: 'user-dsh',
    provider: 'skill-filesystem',
    resourceBase: { kind: 'directory', path: extDir },
  })
  const inventory = await manager.listInventory({})
  expect(inventory.external.find(item => item.name === 'plain-ext')?.packGuides).toEqual([])
})

it('persists external policy overrides, hides disabled skills, and re-enables them from cached metadata', async () => {
  const { ctx, manager, home } = await mount()
  const events: string[] = []
  ctx.on('skill-manager/changed', () => { events.push('changed') })
  const extDir = join(home, 'bundle')
  await mkdir(join(extDir, 'guides'), { recursive: true })
  await writeFile(join(extDir, 'SKILL.md'), doc('bundle-skill', 'Bundled'), 'utf8')
  await writeFile(join(extDir, 'guides', 'one.md'), '# One', 'utf8')
  ctx.skills.register({
    name: 'bundle-skill',
    description: 'Bundled',
    content: 'Body',
    source: 'bundled',
    provider: 'dsh-bundle',
    invocation: { modelInvocable: false, userInvocable: true },
    resourceBase: { kind: 'directory', path: extDir },
  })

  expect(await rejection(() => manager.setExternalPolicy({ name: 'Bad Name', enabled: true, modelInvocable: true })))
    .toMatchObject({ code: 'skill-manager/invalid-request', details: { field: 'name' } })

  // Toggle OFF -> hidden from ctx.skills.list(), still visible in listInventory().
  const off = await manager.setExternalPolicy({ name: 'bundle-skill', enabled: false, modelInvocable: false })
  expect(off).toMatchObject({ name: 'bundle-skill', enabled: false, modelInvocable: false, packGuides: ['guides/one.md'] })
  expect(await ctx.skills.list()).toEqual([])
  expect((await manager.listInventory({})).external).toEqual([off])

  // Re-enable from cached metadata while ctx.skills.list() still hides it.
  const on = await manager.setExternalPolicy({ name: 'bundle-skill', enabled: true, modelInvocable: true })
  expect(on).toMatchObject({ enabled: true, modelInvocable: true, packGuides: ['guides/one.md'] })
  expect((await ctx.skills.list())[0]?.invocation.modelInvocable).toBe(true)

  // Non-directory external skill without path keeps cached path undefined and empty packGuides.
  ctx.skills.register({ name: 'mem-skill', description: 'Memory', content: 'Body', source: 'runtime' })
  const mem = await manager.setExternalPolicy({ name: 'mem-skill', enabled: false, modelInvocable: false })
  expect(mem.path).toBeUndefined()
  expect(mem.packGuides).toEqual([])
  const memOn = await manager.setExternalPolicy({ name: 'mem-skill', enabled: true, modelInvocable: false })
  expect(memOn.path).toBeUndefined()

  expect(events).toHaveLength(4)
})

it('audits external skill directories read-only, enforces limits, and emits only when the audit summary changes', async () => {
  const { ctx, manager, home } = await mount({ overrides: { maxFiles: 3, maxSkillBytes: 256 } })
  const events: string[] = []
  ctx.on('skill-manager/changed', () => { events.push('changed') })

  expect(await rejection(() => manager.auditExternal({ name: 'Bad Name' })))
    .toMatchObject({ code: 'skill-manager/invalid-request', details: { field: 'name' } })
  expect(await rejection(() => manager.auditExternal({ name: 'missing-skill' })))
    .toMatchObject({ code: 'skill-manager/not-found' })

  // Opaque skill without local path fails with no-local-directory.
  ctx.skills.register({ name: 'opaque-skill', description: 'Opaque', content: 'Body', source: 'runtime' })
  expect(await rejection(() => manager.auditExternal({ name: 'opaque-skill' })))
    .toMatchObject({ code: 'skill-manager/operation-failed', details: { reason: 'no-local-directory' } })

  // Skill with instruction path only (no resourceBase) resolves via dirname(path).
  const pathOnlyDir = join(home, 'path-only')
  await mkdir(join(pathOnlyDir, 'guides'), { recursive: true })
  await writeFile(join(pathOnlyDir, 'SKILL.md'), doc('path-only'), 'utf8')
  await writeFile(join(pathOnlyDir, 'guides', 'g.md'), '# G', 'utf8')
  ctx.skills.register({
    name: 'path-only',
    description: 'Path only',
    content: 'Body',
    source: 'user-dsh',
    provider: 'skill-filesystem',
    path: join(pathOnlyDir, 'SKILL.md'),
  })

  const first = await manager.auditExternal({ name: 'path-only' })
  expect(first).toMatchObject({ name: 'path-only', scope: 'user', tampered: false, report: { riskLevel: 'clean' } })
  expect(events).toHaveLength(1)

  // Identical repeat audit does not emit or rewrite state.
  const second = await manager.auditExternal({ name: 'path-only' })
  expect(second.report.digest).toBe(first.report.digest)
  expect(events).toHaveLength(1)

  // Auditing after disabling falls back to cached SKILL.md path and preserves existing modelInvocable/lastAudit.
  await manager.setExternalPolicy({ name: 'path-only', enabled: false, modelInvocable: false })
  events.length = 0
  await writeFile(join(pathOnlyDir, 'scripts.sh'), 'echo hi\n', 'utf8')
  const changed = await manager.auditExternal({ name: 'path-only' })
  expect(changed.report.riskLevel).toBe('warn')
  expect(events).toHaveLength(1)
  const refreshed = (await manager.listInventory({})).external.find(item => item.name === 'path-only')
  expect(refreshed?.lastAudit?.riskLevel).toBe('warn')
  expect(refreshed?.modelInvocable).toBe(false)

  // Live directory-based external skill audit + listInventory carrying lastAudit on a live skill.
  await manager.setExternalPolicy({ name: 'path-only', enabled: true, modelInvocable: false })
  const liveAudited = (await manager.listInventory({})).external.find(item => item.name === 'path-only')
  expect(liveAudited?.lastAudit?.riskLevel).toBe('warn')

  // Directory cached path (without SKILL.md suffix) + missing directory + limit checks.
  const dirCached = join(home, 'dir-cached')
  await mkdir(dirCached, { recursive: true })
  await writeFile(join(dirCached, 'SKILL.md'), doc('dir-cached'), 'utf8')
  ctx.skills.register({
    name: 'dir-cached',
    description: 'Dir cached',
    content: 'Body',
    source: 'bundled',
    provider: 'dsh-dir',
    resourceBase: { kind: 'directory', path: dirCached },
  })
  expect((await manager.auditExternal({ name: 'dir-cached' })).report.riskLevel).toBe('clean')
  await manager.setExternalPolicy({ name: 'dir-cached', enabled: false, modelInvocable: true })
  expect((await manager.auditExternal({ name: 'dir-cached' })).report.riskLevel).toBe('clean')

  // Enforce maxFiles.
  await writeFile(join(dirCached, 'a.md'), 'a', 'utf8')
  await writeFile(join(dirCached, 'b.md'), 'b', 'utf8')
  await writeFile(join(dirCached, 'c.md'), 'c', 'utf8')
  expect(await rejection(() => manager.auditExternal({ name: 'dir-cached' })))
    .toMatchObject({ code: 'skill-manager/limit-exceeded', details: { kind: 'files' } })

  // Enforce maxSkillBytes.
  await rm(join(dirCached, 'b.md'))
  await rm(join(dirCached, 'c.md'))
  await writeFile(join(dirCached, 'a.md'), 'x'.repeat(300), 'utf8')
  expect(await rejection(() => manager.auditExternal({ name: 'dir-cached' })))
    .toMatchObject({ code: 'skill-manager/limit-exceeded', details: { kind: 'bytes' } })

  // Unreadable / deleted directory reports skill-unreadable.
  await rm(dirCached, { recursive: true, force: true })
  const unreadable = await rejection(() => manager.auditExternal({ name: 'dir-cached' }))
  expect(unreadable).toMatchObject({ code: 'skill-manager/operation-failed' })
  expect(String(unreadable.details?.reason)).toContain('skill-unreadable')
})

it('skips excluded paths, symlinks, and non-regular entries in assertDirectoryBounds while still enforcing assertTreeBounds', async () => {
  const { ctx, manager, home } = await mount({ overrides: { maxFiles: 2, maxSkillBytes: 256 } })
  const extDir = join(home, 'ext-bounds')
  await mkdir(join(extDir, '.git'), { recursive: true })
  await mkdir(join(extDir, 'sub'), { recursive: true })
  await writeFile(join(extDir, 'SKILL.md'), doc('ext-bounds'), 'utf8')
  await writeFile(join(extDir, 'metadata.json'), '{}', 'utf8')
  await writeFile(join(extDir, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8')
  await writeFile(join(extDir, 'sub', 'a.md'), 'a', 'utf8')
  await writeFile(join(extDir, 'sub', 'skip.fifo'), '', 'utf8')
  await symlink(join(extDir, 'sub', 'a.md'), join(extDir, 'link-1.md'), 'file')
  await symlink(join(extDir, 'sub', 'a.md'), join(extDir, 'link-2.md'), 'file')

  const fsp = await import('node:fs/promises')
  vi.mocked(fsp.lstat).mockImplementation(async (target) => {
    const stats = await actualFs.lstat(target)
    if (String(target).endsWith('skip.fifo')) {
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => false,
      })
    }
    return stats
  })
  ctx.skills.register({
    name: 'ext-bounds',
    description: 'Bounds test',
    content: 'Body',
    source: 'user-dsh',
    provider: 'skill-filesystem',
    resourceBase: { kind: 'directory', path: extDir },
  })
  // Non-regular entry is skipped by assertDirectoryBounds and rejected by readSkillDirectory.
  expect(await rejection(() => manager.auditExternal({ name: 'ext-bounds' })))
    .toMatchObject({ code: 'skill-manager/operation-failed' })
  await rm(join(extDir, 'sub', 'skip.fifo'))

  // Symlinks slip past assertDirectoryBounds, then assertTreeBounds rejects total file count > 2.
  expect(await rejection(() => manager.auditExternal({ name: 'ext-bounds' })))
    .toMatchObject({ code: 'skill-manager/limit-exceeded', details: { kind: 'files' } })

  // Remove one symlink -> total files is 3 (SKILL.md + sub/a.md + link-1.md) -> still over maxFiles=2.
  await rm(join(extDir, 'link-2.md'))
  expect(await rejection(() => manager.auditExternal({ name: 'ext-bounds' })))
    .toMatchObject({ code: 'skill-manager/limit-exceeded', details: { kind: 'files' } })

  // Make sub/big.md fit within maxSkillBytes alone, while symlink duplication trips assertTreeBounds.
  await rm(join(extDir, 'link-1.md'))
  await rm(join(extDir, 'SKILL.md'))
  await writeFile(join(extDir, 'sub', 'big.md'), 'x'.repeat(160), 'utf8')
  await symlink(join(extDir, 'sub', 'big.md'), join(extDir, 'link-big.md'), 'file')
  await rm(join(extDir, 'sub', 'a.md'))
  expect(await rejection(() => manager.auditExternal({ name: 'ext-bounds' })))
    .toMatchObject({ code: 'skill-manager/limit-exceeded', details: { kind: 'bytes' } })
})

it('scopes workspace external policies per workspace and preserves workspace scope in auditExternal', async () => {
  const { ctx, manager, home } = await mount()
  const wsA = join(home, 'ws-a')
  const wsB = join(home, 'ws-b')
  const dirA = join(wsA, '.agents', 'skills', 'shared-tool')
  const dirB = join(wsB, '.agents', 'skills', 'shared-tool')
  await mkdir(dirA, { recursive: true })
  await mkdir(dirB, { recursive: true })
  await writeFile(join(dirA, 'SKILL.md'), doc('shared-tool', 'Workspace A'), 'utf8')
  await writeFile(join(dirB, 'SKILL.md'), doc('shared-tool', 'Workspace B'), 'utf8')

  const disposeA = ctx.skills.register({
    name: 'shared-tool',
    description: 'Workspace A',
    content: 'Body',
    source: 'workspace-agents',
    provider: 'skill-filesystem',
    path: join(dirA, 'SKILL.md'),
    resourceBase: { kind: 'directory', path: dirA },
  })

  const offA = await manager.setExternalPolicy({
    name: 'shared-tool', workspacePath: wsA, enabled: false, modelInvocable: false,
  })
  expect(offA.enabled).toBe(false)
  const auditA = await manager.auditExternal({ name: 'shared-tool', workspacePath: wsA })
  expect(auditA.scope).toBe('workspace')

  // Workspace A's disabled override must not leak into workspace B.
  disposeA()
  const invBEmpty = await manager.listInventory({ workspacePath: wsB })
  expect(invBEmpty.external.find(item => item.name === 'shared-tool')).toBeUndefined()

  ctx.skills.register({
    name: 'shared-tool',
    description: 'Workspace B',
    content: 'Body',
    source: 'workspace-agents',
    provider: 'skill-filesystem',
    path: join(dirB, 'SKILL.md'),
    resourceBase: { kind: 'directory', path: dirB },
  })
  const invB = await manager.listInventory({ workspacePath: wsB })
  expect(invB.external.find(item => item.name === 'shared-tool')?.enabled).toBe(true)
})
