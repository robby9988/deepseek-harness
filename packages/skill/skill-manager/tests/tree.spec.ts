/** Tree decoding, staging, and atomic directory replacement, including Windows rename retries. */
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async () => {
  const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actualFs, rename: vi.fn(actualFs.rename), rm: vi.fn(actualFs.rm) }
})

const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const { copySkillSnapshot, decodeSkillTree, pathExists, swapSkillDirectory, writeSkillTree } = await import('../src/tree.ts')

/** Install bounds small enough to exercise in a test. */
const LIMITS = { maxFiles: 4, maxSkillBytes: 64 }

/** Every temp directory this file creates, removed after each test. */
const tempDirs: string[] = []
const originalPlatform = process.platform

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  for (const dir of tempDirs.splice(0)) await actualFs.rm(dir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.mocked(rename).mockClear()
  vi.mocked(rm).mockClear()
  vi.mocked(rename).mockImplementation(actualFs.rename)
  vi.mocked(rm).mockImplementation(actualFs.rm)
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-tree-'))
  tempDirs.push(dir)
  return dir
}

/** A one-file tree below `dir`. */
function tree(content: string): Map<string, Uint8Array> {
  return new Map([['SKILL.md', Uint8Array.from(Buffer.from(content, 'utf8'))]])
}

async function installed(root: string, name: string, content: string): Promise<string> {
  const target = join(root, name)
  await writeSkillTree(target, tree(content))
  return target
}

/** The staging sibling every replacement starts from. */
async function staging(root: string, content: string): Promise<string> {
  return await installed(root, 'staging', content)
}

/** Failure of one call, or a failure when the call succeeds. */
function failure(run: () => unknown): { code?: string; details?: Record<string, unknown> } {
  try {
    run()
  } catch (error) {
    return error as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error('expected the call to fail')
}

/** Failure of one asynchronous call, or a failure when the call succeeds. */
async function asyncFailure(run: () => Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown> }> {
  try {
    await run()
  } catch (error) {
    return error as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error('expected the call to fail')
}

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

/** Replacement callbacks that treat any leftover backup as a test failure. */
function strictSwap(commit: () => Promise<void>): {
  commit: () => Promise<void>
  onStaleBackup: (backup: string, error: unknown) => void
} {
  return { commit, onStaleBackup: () => { throw new Error('unexpected stale backup') } }
}

it('decodes text and binary files with normalized paths', () => {
  const decoded = decodeSkillTree(
    { './SKILL.md': 'name: demo\n', 'manual\\guide.md': 'Guide' },
    { 'assets/icon.bin': Buffer.from([0, 1, 2]).toString('base64') },
    LIMITS,
  )
  expect([...decoded.files.keys()]).toEqual(['SKILL.md', 'manual/guide.md', 'assets/icon.bin'])
  expect(decoded.totalBytes).toBe(Buffer.byteLength('name: demo\n') + Buffer.byteLength('Guide') + 3)
  expect(decoded.files.get('assets/icon.bin')).toEqual(Buffer.from([0, 1, 2]))
})

it.each([
  ['an unsafe text path', { '../escape.md': 'x' }, undefined, 'files'],
  ['an unsafe binary path', {}, { '/abs.bin': 'AA==' }, 'binaryFiles'],
  ['a duplicate path across both maps', { 'a.md': 'x' }, { 'a.md': 'AA==' }, 'binaryFiles'],
  ['a path that is both a file and a directory', { a: 'x', 'a/b.md': 'y' }, undefined, 'files'],
  ['binary content that is not canonical base64', {}, { 'a.bin': 'AA' }, 'binaryFiles'],
])('rejects %s', (_label, files, binaryFiles, field) => {
  expect(failure(() => decodeSkillTree(files, binaryFiles, LIMITS))).toMatchObject({
    code: 'skill-manager/invalid-request',
    details: { field },
  })
})

it('rejects a proposal with too many files', () => {
  const files = Object.fromEntries(Array.from({ length: 5 }, (_unused, index) => [`f${index}.md`, 'x']))
  expect(failure(() => decodeSkillTree(files, undefined, LIMITS))).toMatchObject({
    code: 'skill-manager/limit-exceeded',
    details: { kind: 'files', actual: 5, limit: 4 },
  })
})

it('rejects a proposal that is too large', () => {
  expect(failure(() => decodeSkillTree({ 'big.md': 'x'.repeat(65) }, undefined, LIMITS))).toMatchObject({
    code: 'skill-manager/limit-exceeded',
    details: { kind: 'bytes', actual: 65, limit: 64 },
  })
})

it('writes every decoded file below the target directory', async () => {
  const dir = join(await tempDir(), 'tree')
  await writeSkillTree(dir, new Map([
    ['SKILL.md', Uint8Array.from(Buffer.from('name: demo\n', 'utf8'))],
    ['manual/guide.md', Uint8Array.from(Buffer.from('Guide', 'utf8'))],
  ]))
  expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe('name: demo\n')
  expect(await readFile(join(dir, 'manual', 'guide.md'), 'utf8')).toBe('Guide')
})

it('copies an installed tree into a new snapshot directory', async () => {
  const root = await tempDir()
  const target = await installed(root, 'demo', 'name: demo\n')
  await copySkillSnapshot(target, join(root, 'snapshots', 'demo', '1'))
  expect(await readFile(join(root, 'snapshots', 'demo', '1', 'SKILL.md'), 'utf8')).toBe('name: demo\n')
})

it('installs into a free target without leaving a backup', async () => {
  const root = await tempDir()
  const target = join(root, 'demo')
  let commits = 0
  await swapSkillDirectory(target, await staging(root, 'first'), strictSwap(async () => { commits += 1 }))
  expect(commits).toBe(1)
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('first')
  expect(await readdir(root)).toEqual(['demo'])
})

it('replaces an installed target and discards the previous copy after the commit', async () => {
  const root = await tempDir()
  const target = await installed(root, 'demo', 'old')
  const committed: string[] = []
  await swapSkillDirectory(target, await staging(root, 'new'), strictSwap(async () => {
    committed.push(await readFile(join(target, 'SKILL.md'), 'utf8'))
  }))
  expect(committed).toEqual(['new'])
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('new')
  expect(await readdir(root)).toEqual(['demo'])
})

it('restores the previous copy when the commit fails', async () => {
  const root = await tempDir()
  const target = await installed(root, 'demo', 'old')
  await expect(swapSkillDirectory(target, await staging(root, 'new'), strictSwap(async () => {
    throw new Error('commit failed')
  }))).rejects.toThrow('commit failed')
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('old')
  expect(await readdir(root)).toEqual(['demo'])
})

it('removes the staging tree when the replacement rename fails', async () => {
  const root = await tempDir()
  const target = await installed(root, 'demo', 'old')
  vi.mocked(rename)
    .mockImplementationOnce(actualFs.rename)
    .mockRejectedValueOnce(new Error('rename failed'))
  await expect(swapSkillDirectory(target, await staging(root, 'new'), strictSwap(async () => {
    throw new Error('unreachable commit')
  }))).rejects.toThrow('rename failed')
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('old')
  expect(await readdir(root)).toEqual(['demo'])
})

it('reports a restore failure when the previous copy cannot come back', async () => {
  const root = await tempDir()
  const target = await installed(root, 'demo', 'old')
  vi.mocked(rename)
    .mockImplementationOnce(actualFs.rename)
    .mockImplementationOnce(actualFs.rename)
    .mockRejectedValueOnce('restore failed')
  const error = await asyncFailure(async () => {
    await swapSkillDirectory(target, await staging(root, 'new'), {
      commit: async () => { throw new Error('commit failed') },
      onStaleBackup: () => {},
    })
  })
  expect(error).toMatchObject({ code: 'skill-manager/operation-failed', details: { reason: 'restore-failed' } })
  expect(await readdir(root)).toEqual([expect.stringContaining('demo.bak-')])
})

it('reports a stale backup instead of failing the replacement', async () => {
  const root = await tempDir()
  const target = await installed(root, 'demo', 'old')
  vi.mocked(rm).mockRejectedValueOnce(new Error('busy'))
  const stale: string[] = []
  await swapSkillDirectory(target, await staging(root, 'new'), {
    commit: async () => {},
    onStaleBackup: (backup) => { stale.push(backup) },
  })
  expect(stale).toEqual([expect.stringContaining('demo.bak-')])
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('new')
})

it('reports existing and missing paths', async () => {
  const root = await tempDir()
  await writeFile(join(root, 'file.txt'), 'x', 'utf8')
  expect(await pathExists(join(root, 'file.txt'))).toBe(true)
  expect(await pathExists(join(root, 'missing.txt'))).toBe(false)
})

it('propagates a probe failure other than a missing path', async () => {
  const root = await tempDir()
  await expect(pathExists(join(root, 'bad\0name'))).rejects.toThrow()
})

it('retries a transient Windows rename', async () => {
  stubPlatform('win32')
  const root = await tempDir()
  const target = await installed(root, 'demo', 'old')
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
  await swapSkillDirectory(target, await staging(root, 'new'), strictSwap(async () => {}))
  expect(vi.mocked(rename)).toHaveBeenCalledTimes(3)
  expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('new')
})

it('gives up on a transient rename after the retry limit', async () => {
  stubPlatform('win32')
  const root = await tempDir()
  const target = join(root, 'demo')
  vi.mocked(rename).mockRejectedValue(Object.assign(new Error('busy'), { code: 'EPERM' }))
  await expect(swapSkillDirectory(target, await staging(root, 'new'), strictSwap(async () => {})))
    .rejects.toThrow('busy')
  expect(vi.mocked(rename)).toHaveBeenCalledTimes(9)
}, 20_000)

it('does not retry a transient rename off Windows', async () => {
  stubPlatform('linux')
  const root = await tempDir()
  const target = join(root, 'demo')
  vi.mocked(rename).mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))
  await expect(swapSkillDirectory(target, await staging(root, 'new'), strictSwap(async () => {})))
    .rejects.toThrow('busy')
  expect(vi.mocked(rename)).toHaveBeenCalledTimes(1)
})
