import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createProjection, PROJFS_RESULT as result } from '../src/projection.ts'
import type { ProjectedEntry, ProjectedResource } from '../src/projection.ts'
import { mountResources } from '../src/mount.ts'
import { ProjfsError } from '../src/error.ts'

const limits = { maxFileBytes: 1024, maxTotalBytes: 4096, maxEntries: 16, maxEnumerations: 2 }
const names = {
  compare: (a: string, b: string) => a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0,
  matches: (name: string, pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`, 'i').test(name),
}
const resources = [{ path: 'reference/a.md', content: 'Alpha' }, { path: 'reference/b.md', content: 'Beta' }, { path: 'readme.txt', content: '说明' }]

function page(projection: ReturnType<typeof createProjection>, path: string, id: string, pattern: string | null, flags = 0, capacity = 50) {
  const entries: string[] = []
  const status = projection.enumerate(path, id, pattern, flags, (entry) => {
    if (entries.length >= capacity) return result.bufferFull
    entries.push(entry.name)
    return result.ok
  })
  return { entries, status }
}

describe('immutable ProjFS callback state', () => {
  it('enumerates native-sorted direct children, resumes full pages, and retains/restarts the expression', () => {
    const projection = createProjection(resources, limits, names)
    expect(projection.start('', 'root')).toBe(result.ok)
    expect(page(projection, '', 'root', null)).toEqual({ status: result.ok, entries: ['readme.txt', 'reference'] })
    expect(projection.start('REFERENCE', 'reference')).toBe(result.ok)
    expect(page(projection, 'reference', 'reference', '*.md', 0, 0)).toEqual({ status: result.bufferFull, entries: [] })
    expect(page(projection, 'reference', 'reference', '*.txt', 0, 1)).toEqual({ status: result.ok, entries: ['a.md'] })
    expect(page(projection, 'reference', 'reference', '*.txt')).toEqual({ status: result.ok, entries: ['b.md'] })
    expect(page(projection, 'reference', 'reference', 'b.*', 1)).toEqual({ status: result.ok, entries: ['b.md'] })
    expect(page(projection, 'reference', 'reference', null, 3)).toEqual({ status: result.ok, entries: ['a.md'] })
    expect(page(projection, 'reference', 'reference', null)).toEqual({ status: result.ok, entries: ['b.md'] })
  })

  it('bounds enumeration state and rejects unknown IDs, duplicates and cross-directory continuation', () => {
    const projection = createProjection(resources, limits, names)
    expect(projection.start('missing', 'missing')).toBe(result.notFound)
    expect(projection.start('readme.txt', 'file')).toBe(result.notFound)
    expect(projection.start('', 'a')).toBe(result.ok)
    expect(projection.start('', 'a')).toBe(result.invalid)
    expect(projection.start('reference', 'b')).toBe(result.ok)
    expect(projection.start('', 'c')).toBe(result.outOfMemory)
    expect(page(projection, 'reference', 'a', null).status).toBe(result.invalid)
    expect(page(projection, '', 'unknown', null).status).toBe(result.invalid)
    expect(projection.end('a')).toBe(result.ok)
    expect(projection.start('', 'c')).toBe(result.ok)
  })

  it('publishes placeholder identity, hydrates a complete frozen file, and rejects stale versions or invalid ranges', () => {
    const source: ProjectedResource[] = [{ path: 'report.txt', content: '原始' }]
    const projection = createProjection(source, limits, names)
    source[0]!.content = 'changed'
    let entry: ProjectedEntry | undefined
    expect(projection.placeholder('REPORT.TXT', (value) => { entry = value; return result.ok })).toBe(result.ok)
    expect(entry?.directory).toBe(false)
    expect(entry?.digest).toEqual(createHash('sha256').update('原始').digest())
    const write = vi.fn((bytes: Buffer) => { expect(bytes.toString()).toBe('原始'); return result.ok })
    expect(projection.data('report.txt', 1n, 2, entry?.digest, write)).toBe(result.ok)
    expect(projection.data('report.txt', 0n, 1, Buffer.alloc(32), write)).toBe(result.notFound)
    expect(projection.data('report.txt', -1n, 1, undefined, write)).toBe(result.invalid)
    expect(projection.data('report.txt', 99n, 1, undefined, write)).toBe(result.invalid)
    expect(projection.data('', 0n, 1, undefined, write)).toBe(result.notFound)
    expect(write).toHaveBeenCalledTimes(1)
    expect(projection.placeholder('missing', () => result.ok)).toBe(result.notFound)
  })

  it('propagates native failures without advancing the enumeration and refuses writes while active and all access after close', () => {
    const projection = createProjection(resources, limits, names)
    projection.start('reference', 'a')
    expect(projection.enumerate('reference', 'a', null, 0, () => result.denied)).toBe(result.denied)
    expect(page(projection, 'reference', 'a', null).entries).toEqual(['a.md', 'b.md'])
    for (const kind of [0x10, 0x20, 0x40, 0x1000]) expect(projection.notify(kind)).toBe(result.denied)
    expect(projection.notify(2)).toBe(result.ok)
    projection.close()
    expect(projection.start('', 'new')).toBe(result.denied)
    expect(page(projection, 'reference', 'a', null).status).toBe(result.denied)
    expect(projection.placeholder('readme.txt', () => result.ok)).toBe(result.denied)
    expect(projection.data('readme.txt', 0n, 1, undefined, () => result.ok)).toBe(result.denied)
    expect(projection.query('readme.txt')).toBe(result.denied)
    expect(projection.notify(2)).toBe(result.denied)
  })

  it.each(['../secret', 'a/../b', '/absolute', 'C:/drive', 'a//b', 'a\\b', 'a:stream', 'con.txt', 'LPT1', 'dir./file', 'x /f', 'a\0b'])('rejects unsafe resource path %j', (path) => {
    expect(() => createProjection([{ path, content: 'x' }], limits, names)).toThrow(ProjfsError)
  })

  it('bounds UTF-8 bytes, implicit directories and native case collisions before mounting', () => {
    expect(() => createProjection([{ path: 'a', content: '字'.repeat(342) }], limits, names)).toThrow('resource bytes')
    expect(() => createProjection([{ path: 'a/b/c', content: '' }], { ...limits, maxEntries: 2 }, names)).toThrow('files and directories')
    expect(() => createProjection([{ path: 'a', content: 'x' }, { path: 'A', content: 'y' }], limits, names)).toThrow('conflict')
    expect(() => createProjection([{ path: 'dir', content: 'x' }, { path: 'dir/a', content: '' }], limits, names)).toThrow('conflict')
    const colliding = { ...names, compare: (a: string, b: string) => names.compare(a.replace('x', 'y'), b.replace('x', 'y')) }
    expect(() => createProjection([{ path: 'x', content: '' }, { path: 'y', content: '' }], limits, colliding)).toThrow('native Windows collation')
  })
})

it('does no native work by default and validates limits before loading the optional component', async () => {
  const load = vi.fn()
  expect(await mountResources({}, load)).toBeUndefined()
  await expect(mountResources({ enabled: true }, load)).rejects.toMatchObject({ code: 'PROJFS_CONFIGURATION' })
  await expect(mountResources({ enabled: true, mountRoot: 'C:\\projection', maxFileBytes: NaN }, load)).rejects.toMatchObject({ code: 'PROJFS_CONFIGURATION' })
  await expect(mountResources({ enabled: true, mountRoot: 'C:\\projection', maxEnumerations: 5000 }, load)).rejects.toMatchObject({ code: 'PROJFS_CONFIGURATION' })
  expect(load).not.toHaveBeenCalled()
})

it('hands validated immutable callbacks to the native lifecycle and closes them on startup failure', async () => {
  const dispose = vi.fn(async () => {})
  const start = vi.fn(async (_root: string, callbacks: ReturnType<typeof createProjection>) => {
    expect(callbacks.query('reference/a.md')).toBe(result.ok)
    return { dispose }
  })
  const mount = await mountResources({ enabled: true, mountRoot: 'C:\\projection', resources }, async () => ({ names, start }))
  await mount?.dispose()
  expect(dispose).toHaveBeenCalledTimes(1)
  let failed: ReturnType<typeof createProjection> | undefined
  await expect(mountResources({ enabled: true, mountRoot: 'C:\\projection', resources }, async () => ({ names, async start(_root, callbacks) {
    failed = callbacks
    throw new ProjfsError('component inactive', 'PROJFS_UNAVAILABLE')
  } }))).rejects.toMatchObject({ code: 'PROJFS_UNAVAILABLE' })
  expect(failed?.query('reference/a.md')).toBe(result.denied)
})
