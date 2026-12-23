/** Verified text retention, permissions, mutation races, and provider disposal. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, link, mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, truncate, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { FsError, type FsTarget, type FsTargetKey, type FsVersion } from '@deepseek-ai/dsh-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { LocalFileSystem, type Config } from '../src/index.ts'
import { ReadTextCache } from '../src/read-cache.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, open: vi.fn(original.open) }
})

const originalFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const contexts: Context[] = []
const directories: string[] = []
const releases: Array<() => void> = []
const pending: Promise<unknown>[] = []

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  await Promise.allSettled(pending.splice(0))
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
  vi.mocked(open).mockReset().mockImplementation(originalFs.open)
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true })
})

function barrier() {
  const entered = Promise.withResolvers<undefined>()
  const released = Promise.withResolvers<undefined>()
  const release = (): void => { released.resolve(undefined) }
  releases.push(release)
  return { reached: entered.promise, release, wait: async (): Promise<void> => { entered.resolve(undefined); await released.promise } }
}

async function setup(config: Config = { readCache: true }) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-read-cache-'))
  directories.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  const fiber = await ctx.plugin(LocalFileSystem, { cwd: root, ...config })
  const fs = ctx.fs as LocalFileSystem
  const file = async (name = 'file', content = 'original'): Promise<FsTarget> => {
    await writeFile(join(root, name), content)
    return fs.resolve(name)
  }
  return { root, ctx, fiber, fs, file }
}

function key(value: string): FsTargetKey { return brandString<FsTargetKey>(value) }
function version(value: string): FsVersion { return brandString<FsVersion>(value) }

describe('bounded immutable text retention', () => {
  it('evicts the least recently read entry and drops a mismatched version', () => {
    const cache = new ReadTextCache({ maxBytes: 8, maxFileBytes: 8, maxEntries: 2 })
    const add = (name: string): void => { cache.put(key(name), version('v1'), name, cache.generation) }
    add('a'); add('b')
    expect(cache.get(key('a'), version('v1'))).toBe('a')
    add('c')
    expect(cache.get(key('b'), version('v1'))).toBeUndefined()
    expect(cache.get(key('a'), version('v2'))).toBeUndefined()
    expect(cache.get(key('a'), version('v1'))).toBeUndefined()
    expect(cache.get(key('c'), version('v1'))).toBe('c')
  })

  it('charges UTF-16 text bytes, including multibyte text, and bounds empty entries', () => {
    const cache = new ReadTextCache({ maxBytes: 4, maxFileBytes: 32, maxEntries: 2 })
    const add = (name: string, text: string): void => { cache.put(key(name), version('v1'), text, cache.generation) }
    add('a', '中文')
    expect(cache.get(key('a'), version('v1'))).toBe('中文')
    add('b', '🚀')
    expect(cache.get(key('a'), version('v1'))).toBeUndefined()
    add('too-big', 'abc')
    expect(cache.get(key('too-big'), version('v1'))).toBeUndefined()
    expect(cache.get(key('b'), version('v1'))).toBe('🚀')
    add('b', '')
    add('c', '')
    add('d', '')
    expect(cache.get(key('b'), version('v1'))).toBeUndefined()
    expect(cache.get(key('c'), version('v1'))).toBe('')
    expect(cache.get(key('d'), version('v1'))).toBe('')
  })

  it('rejects late admission after invalidation or disposal without unbounded per-path history', () => {
    const cache = new ReadTextCache({ maxBytes: 8, maxFileBytes: 8, maxEntries: 2 })
    const initial = cache.generation
    cache.put(key('a'), version('v1'), 'a', initial)
    cache.invalidate([key('a')])
    cache.put(key('a'), version('v1'), 'a', initial)
    expect(cache.get(key('a'), version('v1'))).toBeUndefined()
    cache.put(key('b'), version('v1'), 'b', cache.generation)
    const active = cache.generation
    cache.dispose()
    cache.invalidate([key('b')])
    cache.put(key('b'), version('v1'), 'b', active)
    cache.put(key('c'), version('v1'), 'c', cache.generation)
    expect(cache.get(key('b'), version('v1'))).toBeUndefined()
    expect(cache.get(key('c'), version('v1'))).toBeUndefined()
  })
})

describe('local readText cache', () => {
  it.each([undefined, false])('keeps cache disabled for readCache=%s', async (readCache) => {
    const { fs, file } = await setup(readCache === undefined ? {} : { readCache })
    const target = await file()
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(target)).toBe('original')
    expect(await fs.readText(target)).toBe('original')
    expect(decoded).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
  })

  it('reopens every cache hit while reusing valid text without decoding again', async () => {
    const { fs, file } = await setup()
    const target = await file('file', '\ufeff中文\r\n🚀')
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(target)).toBe('中文\r\n🚀')
    expect(await fs.readText(target)).toBe('中文\r\n🚀')
    expect(decoded).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenLastCalledWith(target.targetKey, 'r')
  })

  it.each(['readCacheMaxBytes', 'readCacheMaxFileBytes', 'readCacheMaxEntries'] as const)('rejects invalid %s at plugin load', async (field) => {
    for (const limit of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const ctx = new Context()
      contexts.push(ctx)
      await expect(ctx.plugin(LocalFileSystem, { [field]: limit })).rejects.toThrow(`${field} must be a positive safe integer`)
    }
  })

  it.each([3, 4])('only admits complete raw text within the %s-byte file limit', async (readCacheMaxFileBytes) => {
    const { fs, file } = await setup({ readCache: true, readCacheMaxFileBytes })
    const target = await file('file', 'four')
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(target)).toBe('four')
    expect(await fs.readText(target)).toBe('four')
    expect(decoded).toHaveBeenCalledTimes(readCacheMaxFileBytes === 4 ? 1 : 2)
  })

  it('shares symlink aliases but observes a newly resolved retargeted alias', async () => {
    const { root, fs, file } = await setup()
    const first = await file('first', 'first')
    await file('second', 'other')
    await symlink(join(root, 'first'), join(root, 'alias'))
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(first)).toBe('first')
    expect(await fs.readText(await fs.resolve('alias'))).toBe('first')
    expect(decoded).toHaveBeenCalledTimes(1)
    await unlink(join(root, 'alias'))
    await symlink(join(root, 'second'), join(root, 'alias'))
    expect(await fs.readText(await fs.resolve('alias'))).toBe('other')
    expect(decoded).toHaveBeenCalledTimes(2)
  })

  it.each(['rewrite', 'hardlink', 'replace', 'truncate', 'recreate'] as const)('detects external %s independently of restored mtime', async (mutation) => {
    const { root, fs, file } = await setup()
    const target = await file('file', 'first')
    const path = join(root, 'file')
    const before = await stat(path)
    expect(await fs.readText(target)).toBe('first')
    let expected = 'other'
    if (mutation === 'rewrite') await writeFile(path, expected)
    if (mutation === 'hardlink') {
      const alias = join(root, 'hardlink')
      await link(path, alias)
      await writeFile(alias, expected)
    }
    if (mutation === 'replace') {
      const replacement = join(root, 'replacement')
      await writeFile(replacement, expected)
      await rename(replacement, path)
    }
    if (mutation === 'truncate') { await truncate(path, 2); expected = 'fi' }
    if (mutation === 'recreate') {
      await unlink(path)
      await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
      await writeFile(path, expected)
    }
    await utimes(path, before.atime, before.mtime)
    expect(await fs.readText(target)).toBe(expected)
  })

  it('does not retain a buffer returned to byte consumers', async () => {
    const { fs, file } = await setup()
    const target = await file()
    expect(await fs.readText(target)).toBe('original')
    const bytes = await fs.readBytes(target, undefined, 8)
    bytes.fill(0)
    expect(await fs.readText(target)).toBe('original')
    expect(await fs.readBytes(target, undefined, 8)).toEqual(Buffer.from('original'))
  })

  it('preserves text errors and aborts without retaining failed reads', async () => {
    const { root, fs, file } = await setup()
    const target = await file()
    await fs.readText(target)
    await expect(fs.readText(target, AbortSignal.abort())).rejects.toMatchObject({ code: 'FS_ABORTED' })
    for (const bytes of [Buffer.from([0, 1]), Buffer.from([0xff])]) {
      await writeFile(join(root, 'file'), bytes)
      await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
      await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
    }
    await unlink(join(root, 'file'))
    await mkdir(join(root, 'file'))
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
  })

  it('propagates a current open permission failure after a cached success', async () => {
    const { fs, file } = await setup()
    const target = await file()
    await fs.readText(target)
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    vi.mocked(open).mockRejectedValueOnce(denied)
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED', cause: denied })
    expect(await fs.readText(target)).toBe('original')
  })

  it('rechecks the opened object type after the regular-file preflight', async () => {
    const { root, fs, file } = await setup()
    const target = await file()
    const directory = await stat(root, { bigint: true })
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      const handle = await originalFs.open(path, flags, mode)
      vi.spyOn(handle, 'stat').mockResolvedValueOnce(directory)
      return handle
    })
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    expect(await fs.readText(target)).toBe('original')
  })

  it('maps a readFile AbortError and does not retain failed content', async () => {
    const { fs, file } = await setup()
    const target = await file()
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      const handle = await originalFs.open(path, flags, mode)
      vi.spyOn(handle, 'readFile').mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
      return handle
    })
    await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(await fs.readText(target)).toBe('original')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not bypass revoked OS read permission', async () => {
    const { fs, file } = await setup()
    const target = await file()
    await fs.readText(target)
    await chmod(target.targetKey, 0o000)
    try {
      await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    } finally { await chmod(target.targetKey, 0o600) }
  })
})

describe('cache admission races and mutations', () => {
  it('does not admit bytes whose metadata changes between reading and admission', async () => {
    const { root, fs, file } = await setup()
    const target = await file('file', 'first')
    const loaded = barrier()
    const admitted = vi.spyOn(ReadTextCache.prototype, 'put')
    fs.internals.inspectReadTextAfterRead = () => loaded.wait()
    const read = fs.readText(target)
    pending.push(read)
    await loaded.reached
    await writeFile(join(root, 'file'), 'other')
    const next = new Date(Date.now() + 5000)
    await utimes(join(root, 'file'), next, next)
    loaded.release()
    expect(await read).toBe('first')
    expect(admitted).not.toHaveBeenCalled()
    delete fs.internals.inspectReadTextAfterRead
    expect(await fs.readText(target)).toBe('other')
  })

  it('returns a complete growing file but does not admit bytes with a different initial size', async () => {
    const { fs, file } = await setup()
    const target = await file('file', 'small')
    const admitted = vi.spyOn(ReadTextCache.prototype, 'put')
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      const handle = await originalFs.open(path, flags, mode)
      const read = handle.readFile.bind(handle)
      vi.spyOn(handle, 'readFile').mockImplementationOnce(async () => {
        await writeFile(target.targetKey, 'grown content')
        return read()
      })
      return handle
    })
    expect(await fs.readText(target)).toBe('grown content')
    expect(admitted).not.toHaveBeenCalled()
    expect(await fs.readText(target)).toBe('grown content')
    expect(admitted).toHaveBeenCalledTimes(1)
  })

  it.each(['write', 'failed-write', 'dispose'] as const)('does not repopulate after overlapping %s', async (action) => {
    const { fs, file, fiber } = await setup()
    const target = await file()
    const loaded = barrier()
    fs.internals.inspectReadTextAfterRead = () => loaded.wait()
    const read = fs.readText(target)
    pending.push(read)
    await loaded.reached
    if (action === 'write') await fs.writeText(target, 'updated')
    if (action === 'failed-write') {
      await expect(fs.writeText(target, 'uncommitted', { kind: 'replaceIfVersion', version: version('stale') })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    }
    if (action === 'dispose') await fiber.dispose()
    loaded.release()
    expect(await read).toBe('original')
    delete fs.internals.inspectReadTextAfterRead
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(target)).toBe(action === 'write' ? 'updated' : 'original')
    expect(decoded).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('honors cancellation during the final close (cache hit: %s)', async (warm) => {
    const { fs, file } = await setup()
    const target = await file()
    if (warm) await fs.readText(target)
    const closing = barrier()
    vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
      const handle = await originalFs.open(path, flags, mode)
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
        await closing.wait()
        await close()
      })
      return handle
    })
    const controller = new AbortController()
    const read = fs.readText(target, controller.signal)
    pending.push(read)
    const result = expect(read).rejects.toMatchObject({ code: 'FS_ABORTED' })
    await closing.reached
    controller.abort()
    closing.release()
    await result
    if (!warm) {
      const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
      expect(await fs.readText(target)).toBe('original')
      expect(decoded).toHaveBeenCalledTimes(1)
    }
  })

  it('honors cancellation between content I/O and metadata admission', async () => {
    const { fs, file } = await setup()
    const target = await file()
    const controller = new AbortController()
    fs.internals.inspectReadTextAfterRead = () => { controller.abort() }
    await expect(fs.readText(target, controller.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    delete fs.internals.inspectReadTextAfterRead
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(target)).toBe('original')
    expect(decoded).toHaveBeenCalledTimes(1)
  })

  it.each(['writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile', 'moveFile'] as const)('invalidates %s targets while keeping disk and read results aligned', async (mutation) => {
    const { root, fs, file } = await setup()
    const target = await file('file', 'old\n')
    const destination = await file('destination', 'destination\n')
    await fs.readText(target)
    await fs.readText(destination)
    const [operation] = parsePatch('*** Begin Patch\n*** Update File: file\n@@\n-old\n+new\n*** End Patch')
    if (operation?.kind !== 'update') throw new Error('Expected update patch')
    switch (mutation) {
      case 'writeText': await fs.writeText(target, 'new\n'); break
      case 'writeBytes': await fs.writeBytes(target, Buffer.from('new\n')); break
      case 'editText': await fs.editText(target, { oldString: 'old', newString: 'new', replaceAll: false }); break
      case 'patchText': await fs.patchText(target, operation.hunks); break
      case 'deleteFile': await fs.deleteFile(target); break
      case 'moveFile': await fs.moveFile(target, destination, { hunks: operation.hunks }); break
    }
    if (mutation === 'deleteFile' || mutation === 'moveFile') {
      await expect(fs.readText(target)).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
      await expect(readFile(join(root, 'file'))).rejects.toMatchObject({ code: 'ENOENT' })
    } else {
      expect(await fs.readText(target)).toBe('new\n')
      expect(await readFile(join(root, 'file'), 'utf8')).toBe('new\n')
    }
    if (mutation === 'moveFile') {
      expect(await fs.readText(destination)).toBe('new\n')
      expect(await readFile(join(root, 'destination'), 'utf8')).toBe('new\n')
    }
  })

  it('invalidates both targets even when a move publishes but source removal fails', async () => {
    const { fs, file } = await setup()
    const source = await file('source', 'source\n')
    const destination = await file('destination', 'destination\n')
    await fs.readText(source)
    await fs.readText(destination)
    fs.internals.removeFile = async () => { throw new FsError('denied', 'FS_PERMISSION_DENIED') }
    const moved = await fs.moveFile(source, destination, {})
    expect(moved.sourceDeleted).toBe(false)
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await fs.readText(source)).toBe('source\n')
    expect(await fs.readText(destination)).toBe('source\n')
    expect(decoded).toHaveBeenCalledTimes(2)
  })

  it('discards an old cache at disposal and reloads the provider cold', async () => {
    const { fs, file, fiber, ctx, root } = await setup()
    const target = await file()
    await fs.readText(target)
    await fiber.dispose()
    expect(ctx.fs).toBeUndefined()
    await ctx.plugin(LocalFileSystem, { cwd: root, readCache: true })
    const decoded = vi.spyOn(TextDecoder.prototype, 'decode')
    expect(await ctx.fs.readText(await ctx.fs.resolve('file'))).toBe('original')
    expect(decoded).toHaveBeenCalledTimes(1)
  })
})
