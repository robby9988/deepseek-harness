/** Fault injection at actual file handles and mocked native checkpoint boundaries. */
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FsError, type FsVersion } from '@deepseek-ai/dsh-fs'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocalFileSystem } from '../src/index.ts'
import { probe } from '../src/fsio.ts'

const native = vi.hoisted(() => ({
  clone: vi.fn<(source: string, destination: string, size: number, signal?: AbortSignal, version?: FsVersion) => Promise<'cloned' | 'unsupported'>>(),
  protectDirectory: vi.fn<(path: string) => Promise<void>>(),
  readDacl: vi.fn<(path: string, version: FsVersion) => Promise<Uint8Array>>(),
  restoreDacl: vi.fn<(path: string, descriptor: Uint8Array) => Promise<void>>(),
}))

vi.mock('../src/refs-clone.ts', () => ({ createReFsCloneBackend: () => ({ clone: native.clone }) }))
vi.mock('../src/refs-security.ts', () => ({ createReFsSecurityBackend: () => native }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
vi.mock('../src/fsio.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/fsio.ts')>()
  return { ...actual, probe: vi.fn(actual.probe) }
})

const actualIo = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const actualFsio = await vi.importActual<typeof import('../src/fsio.ts')>('../src/fsio.ts')

beforeEach(() => {
  vi.mocked(open).mockReset().mockImplementation(actualIo.open)
  vi.mocked(probe).mockReset().mockImplementation(actualFsio.probe)
  native.clone.mockReset().mockResolvedValue('unsupported')
  native.protectDirectory.mockReset().mockResolvedValue(undefined)
  native.readDacl.mockReset().mockResolvedValue(Uint8Array.from([1, 2, 3]))
  native.restoreDacl.mockReset().mockResolvedValue(undefined)
})

async function setup(content = 'original') {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-io-'))
  const ctx = new Context()
  const fiber = await ctx.plugin(LocalFileSystem, { cwd: directory, checkpoints: { enabled: true } })
  onTestFinished(async () => {
    try { await fiber.dispose() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  const fs = ctx.fs as LocalFileSystem
  const path = join(directory, 'file.txt')
  await writeFile(path, content)
  const target = await fs.resolve('file.txt')
  return { fs, path, target, directory, owner: {}, text: () => readFile(path, 'utf8') }
}

describe('Windows checkpoint security composition (mocked native boundary)', () => {
  it.each([false, true])('retains the original descriptor and applies it only on restoration (injected: %s)', async (injected) => {
    const t = await setup()
    t.fs.checkpointInternals.platform = 'win32'
    const original = await t.fs.stat(t.target)
    const descriptor = Uint8Array.from([9, 8, 7])
    const readDacl = injected ? vi.fn(async () => descriptor) : native.readDacl.mockResolvedValue(descriptor)
    const protect = injected ? vi.fn(async () => undefined) : native.protectDirectory
    const restore = injected ? vi.fn(async () => undefined) : native.restoreDacl
    if (injected) Object.assign(t.fs.checkpointInternals, { readDacl, protectDirectory: protect, restoreDacl: restore })
    const { checkpoint } = await t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target))
    if (!checkpoint) throw new Error('Expected deletion history')
    expect(readDacl).toHaveBeenCalledWith(t.target.targetKey, original?.version)
    expect(protect).toHaveBeenCalledTimes(1)
    expect(restore).not.toHaveBeenCalled()
    expect(native.clone).toHaveBeenCalledWith(t.target.targetKey, expect.any(String), 8, undefined, original?.version)
    expect(await t.fs.rollbackCheckpoint(t.owner, checkpoint.id)).toMatchObject({ status: 'completed' })
    expect(protect).toHaveBeenCalledTimes(2)
    expect(restore).toHaveBeenCalledWith(expect.stringContaining('.dsh-checkpoint-'), descriptor)
    expect(await t.text()).toBe('original')
  })

  it('fails before creating a backup when reading the original security descriptor fails', async () => {
    const t = await setup()
    t.fs.checkpointInternals.platform = 'win32'
    native.readDacl.mockRejectedValue(Object.assign(new Error('read denied'), { code: 'EACCES' }))
    await expect(t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target)))
      .rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(await t.text()).toBe('original')
    expect(await readdir(t.directory)).toEqual(['file.txt'])
    expect(native.clone).not.toHaveBeenCalled()
  })

  it('removes the private directory and refuses mutation if applying its isolation fails', async () => {
    const t = await setup()
    t.fs.checkpointInternals.platform = 'win32'
    native.protectDirectory.mockRejectedValue(new FsError('private directory cannot be protected', 'FS_PERMISSION_DENIED'))
    await expect(t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target)))
      .rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(await t.text()).toBe('original')
    expect(await readdir(t.directory)).toEqual(['file.txt'])
  })
})

describe('bounded copy and backup identity', () => {
  it.each(['different identity', 'different size', 'directory'] as const)('rejects an opened source with %s before copying', async (kind) => {
    const t = await setup()
    t.fs.checkpointInternals.clone = async () => 'unsupported'
    const other = join(t.directory, 'other')
    if (kind === 'directory') await mkdir(other)
    else await writeFile(other, kind === 'different size' ? 'x' : 'external')
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      if (path !== t.path || flags !== 'r') return actualIo.open(path, flags, mode)
      const handle = await actualIo.open(kind === 'directory' ? t.path : other, flags, mode)
      if (kind === 'directory') vi.spyOn(handle, 'stat').mockResolvedValueOnce(await actualIo.stat(other, { bigint: true }))
      return handle
    })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(t.target, 'ours')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text()).toBe('original')
    expect(await t.fs.listCheckpoints(t.owner)).toEqual([])
  })

  it('rejects a source that reaches EOF before its captured length', async () => {
    const t = await setup()
    t.fs.checkpointInternals.clone = async () => 'unsupported'
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await actualIo.open(path, flags, mode)
      if (path === t.path && flags === 'r') vi.spyOn(handle, 'read').mockResolvedValueOnce({ bytesRead: 0, buffer: Buffer.alloc(0) })
      return handle
    })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target)))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text()).toBe('original')
    expect(await readdir(t.directory)).toEqual(['file.txt'])
  })

  it('rejects a source that grows beyond its captured length', async () => {
    const t = await setup('')
    t.fs.checkpointInternals.clone = async () => 'unsupported'
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await actualIo.open(path, flags, mode)
      if (path === t.path && flags === 'r') vi.spyOn(handle, 'read').mockResolvedValueOnce({ bytesRead: 1, buffer: Buffer.from('x') })
      return handle
    })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target)))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text()).toBe('')
  })

  it('rejects a source handle whose version changes after copying the expected bytes', async () => {
    const t = await setup()
    t.fs.checkpointInternals.clone = async () => 'unsupported'
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await actualIo.open(path, flags, mode)
      if (path === t.path && flags === 'r') {
        const before = await handle.stat({ bigint: true })
        const after = await handle.stat({ bigint: true })
        after.ctimeNs += 1n
        vi.spyOn(handle, 'stat').mockResolvedValueOnce(before).mockResolvedValueOnce(after)
      }
      return handle
    })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target)))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text()).toBe('original')
  })

  it.each(['missing', 'directory', 'wrong size'] as const)('rejects a native clone that leaves a %s backup', async (kind) => {
    const t = await setup()
    t.fs.checkpointInternals.clone = async (_source, destination) => {
      if (kind === 'wrong size') await writeFile(destination, 'x')
      else {
        await rm(destination)
        if (kind === 'directory') await mkdir(destination)
      }
      return 'cloned'
    }
    await expect(t.fs.captureChanges(t.owner, () => t.fs.deleteFile(t.target))).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    expect(await t.text()).toBe('original')
    expect(await readdir(t.directory)).toEqual(['file.txt'])
  })
})

describe('capture boundary conflicts', () => {
  it('rejects a change between backup verification and the actual mutation guard', async () => {
    const t = await setup()
    t.fs.checkpointInternals.clone = async () => 'unsupported'
    let changed = false
    vi.mocked(probe).mockImplementation(async (path) => {
      const result = await actualFsio.probe(path)
      if (!changed && path.includes('.dsh-checkpoint-')) {
        changed = true
        await writeFile(t.path, 'external change')
      }
      return result
    })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(t.target, 'ours')))
      .rejects.toMatchObject({ code: 'FS_CHECKPOINT_CONFLICT' })
    expect(await t.text()).toBe('external change')
  })

  it('marks an uninspectable failed mutation unknown and retains its original error', async () => {
    const t = await setup()
    t.fs.checkpointInternals.clone = async () => 'unsupported'
    const failure = new Error('publication failed')
    let failed = false
    t.fs.internals.inspectTemp = () => { failed = true; throw failure }
    vi.mocked(probe).mockImplementation((path) => {
      if (failed && path === t.path) return Promise.reject(new FsError('inspection denied', 'FS_PERMISSION_DENIED'))
      return actualFsio.probe(path)
    })
    await expect(t.fs.captureChanges(t.owner, () => t.fs.writeText(t.target, 'ours'))).rejects.toBe(failure)
    expect((await t.fs.listCheckpoints(t.owner))[0]?.state).toBe('unknown')
    expect(await t.text()).toBe('original')
  })
})
