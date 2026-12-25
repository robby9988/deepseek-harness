/** Cleanup failures after a commit: an undeletable backup or pruned snapshot is reported, never fatal. */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import SkillManager, { type Config } from '../src/index.ts'
import type { SkillInstallFilesRequest } from '../src/types.ts'

vi.mock('node:fs/promises', async () => {
  const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actualFs, rm: vi.fn(actualFs.rm) }
})

const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

/** Every temp directory this file creates, removed after each test. */
const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await actualFs.rm(dir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.mocked(rm).mockImplementation(actualFs.rm)
})

interface Harness {
  readonly manager: SkillManager
  readonly home: string
}

async function mount(overrides: Partial<Config> = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-skill-manager-failures-'))
  tempDirs.push(root)
  const home = join(root, 'home')
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillManager, {
    dshHome: home,
    stateDir: join(root, 'state'),
    maxSkillBytes: 4096,
    maxFiles: 8,
    maxSnapshotsPerSkill: 2,
    maxPreviewFileBytes: 4096,
    ...overrides,
  })
  return { manager: ctx.skillManager, home }
}

/** One `SKILL.md` whose body identifies the install. */
function variant(name: string, body: string): Record<string, string> {
  return { 'SKILL.md': ['---', `name: ${name}`, 'description: Demo skill', '---', '', body, ''].join('\n') }
}

function installRequest(name: string, overrides: Partial<SkillInstallFilesRequest> = {}): SkillInstallFilesRequest {
  return {
    name,
    scope: 'user',
    files: variant(name, 'Use the demo skill.'),
    lock: { source: 'https://example.test/demo', sourceType: 'github' },
    ...overrides,
  }
}

/** Make every deletion whose path contains `fragment` fail. */
function refuseDeletionOf(fragment: string, failure: unknown = new Error('busy')): void {
  vi.mocked(rm).mockImplementation(async (path, options) => {
    if (String(path).includes(fragment)) throw failure
    await actualFs.rm(path, options)
  })
}

it('keeps an undeletable previous copy beside the installed skill', async () => {
  const { manager, home } = await mount()
  await manager.installSkill(installRequest('demo', { files: variant('demo', 'first') }))
  refuseDeletionOf('.bak-')
  const result = await manager.installSkill(installRequest('demo', { files: variant('demo', 'second') }))
  expect(result.entry.name).toBe('demo')
  expect(await readFile(join(home, 'skills', 'demo', 'SKILL.md'), 'utf8')).toContain('second')
  const entries = await readdir(join(home, 'skills'))
  expect(entries.filter(entry => entry.startsWith('demo.bak-'))).toHaveLength(1)
})

it('keeps an undeletable pruned snapshot', async () => {
  const { manager, home } = await mount({ maxSnapshotsPerSkill: 1 })
  await manager.installSkill(installRequest('demo', { files: variant('demo', 'first') }))
  await manager.installSkill(installRequest('demo', { files: variant('demo', 'second') }))
  refuseDeletionOf(join('snapshots', 'demo'), 'busy')
  const third = await manager.installSkill(installRequest('demo', { files: variant('demo', 'third') }))
  expect(third.entry.snapshots).toHaveLength(1)
  expect(await readdir(join(home, 'skills', 'snapshots', 'demo'))).toHaveLength(2)
})

it('restores a retained copy whose previous tree cannot be deleted', async () => {
  const { manager, home } = await mount()
  await manager.installSkill(installRequest('demo', { files: variant('demo', 'first') }))
  await manager.installSkill(installRequest('demo', { files: variant('demo', 'second') }))
  refuseDeletionOf('.bak-')
  const restored = await manager.rollback({ name: 'demo', scope: 'user' })
  expect(restored.restored.id).toBeTypeOf('string')
  expect(await readFile(join(home, 'skills', 'demo', 'SKILL.md'), 'utf8')).toContain('first')
  const entries = await readdir(join(home, 'skills'))
  expect(entries.filter(entry => entry.startsWith('demo.bak-'))).toHaveLength(1)
})
