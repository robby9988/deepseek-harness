import { once } from 'node:events'
import { open, unlink, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AsyncOutputCollector } from '../src/async-output.ts'
import { OutputTail } from '../src/output-tail.ts'
import { OutputCollector } from '../src/output.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open), unlink: vi.fn(actual.unlink) }
})

let root: string
let realOpen: typeof open
const handles: FileHandle[] = []
const sources: PassThrough[] = []
const collectors: AsyncOutputCollector[] = []
const releases: Array<() => void> = []

function barrier() {
  const held = Promise.withResolvers<undefined>()
  releases.push(() => { held.resolve(undefined) })
  return held
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-async-output-'))
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  realOpen = async (...args) => {
    const handle = await actual.open(...args)
    handles.push(handle)
    return handle
  }
  vi.mocked(open).mockReset().mockImplementation(realOpen)
  vi.mocked(unlink).mockReset().mockImplementation(actual.unlink)
})

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const source of sources.splice(0)) source.destroy()
  await Promise.allSettled(collectors.splice(0).map(collector => collector.seal(false)))
  vi.restoreAllMocks()
  for (const handle of handles.splice(0)) {
    try {
      await handle.close()
    } catch (_alreadyClosed) {
      // The fixture may have injected a close failure after releasing the real descriptor.
    }
  }
  await rm(root, { recursive: true, force: true })
})

function collection(maxBytes = 4, maxSpillBytes = 128, bufferBytes = 4) {
  const source = new PassThrough()
  source.on('error', () => {})
  sources.push(source)
  const failures: Array<{ error: unknown; label: string }> = []
  const collector = new AsyncOutputCollector(source, maxBytes, 'stdout', {
    maxBytes: maxSpillBytes, dir: root, onFailure: (error, label) => { failures.push({ error, label }) },
  }, bufferBytes)
  collectors.push(collector)
  return { source, collector, failures }
}

async function finish(input: Buffer | string, value = collection()) {
  const ended = once(value.source, 'end')
  value.source.end(input)
  await ended
  await value.collector.seal(true)
  return { ...value, output: value.collector.readFrom(0) }
}

describe('asynchronous output collection', () => {
  it.each(['', 'abcd'])('keeps an untruncated stream without opening a file: %j', async (input) => {
    const result = await finish(input)
    expect(result.output).toEqual({ text: input, nextOffset: Buffer.byteLength(input), lossy: false })
    expect(open).not.toHaveBeenCalled()
  })

  it('writes the exact raw stream while keeping a byte-coordinate tail', async () => {
    const input = Buffer.concat([Buffer.from('prefix 中文🙂 suffix'), Buffer.from([0xff, 0x00, 0xfe])])
    const result = await finish(input, collection(7, 128, 3))
    expect(result.output.text).toBe(input.subarray(-7).toString('utf8'))
    expect(result.output.nextOffset).toBe(input.length)
    expect(result.output.lossy).toBe(true)
    expect((await readFile(result.output.spillPath!)).equals(input)).toBe(true)
    if (process.platform !== 'win32') expect((await stat(result.output.spillPath!)).mode & 0o777).toBe(0o600)
  })

  it('advances an EOF arriving after the final buffered bytes were consumed', async () => {
    const value = collection()
    const drained = barrier()
    const read = value.source.read.bind(value.source)
    vi.spyOn(value.source, 'read').mockImplementation((size?: number) => {
      const result: unknown = read(size)
      if (size === 0 && value.collector.readFrom(0).nextOffset === 3) drained.resolve(undefined)
      return result
    })
    value.source.write('abc')
    await drained.promise
    const ended = once(value.source, 'end')
    value.source.end()
    await ended
    await value.collector.seal(true)
    expect(value.source.readableEnded).toBe(true)
    expect(value.collector.readFrom(0).text).toBe('abc')
  })

  it('advances an empty EOF arriving before the pump settlement reaction', async () => {
    const value = collection()
    const readable = new Promise<void>((resolve) => { value.source.once('readable', resolve) })
    value.source.write('abc')
    await readable
    const ended = once(value.source, 'end')
    value.source.end()
    await ended
    await value.collector.seal(true)
    expect(value.source.readableEnded).toBe(true)
    expect(value.collector.readFrom(0).text).toBe('abc')
  })

  it('continues bytes arriving before the preceding pump settlement reaction', async () => {
    const value = collection()
    const readable = new Promise<void>((resolve) => { value.source.once('readable', resolve) })
    value.source.write('abc')
    await readable
    const ended = once(value.source, 'end')
    value.source.end('XYZ')
    await ended
    await value.collector.seal(true)
    expect(value.collector.readFrom(0)).toMatchObject({ text: 'cXYZ', nextOffset: 6, lossy: true })
  })

  it('keeps live reads non-consuming and publishes no path before close', async () => {
    const opened = barrier()
    const release = barrier()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      opened.resolve(undefined)
      await release.promise
      return realOpen(...args)
    })
    const value = collection()
    const ended = once(value.source, 'end')
    value.source.end('abcdefghijkl')
    await opened.promise
    expect(value.collector.readFrom(0)).toEqual({ text: 'abcd', nextOffset: 4, lossy: false })
    expect(value.collector.readFrom(4)).toEqual({ text: '', nextOffset: 4, lossy: false })
    expect(value.source.readableLength).toBe(4)
    release.resolve(undefined)
    await ended
    await value.collector.seal(true)
    expect(value.collector.readFrom(4)).toMatchObject({ text: 'ijkl', nextOffset: 12, lossy: true })
    expect(await readFile(value.collector.readFrom(0).spillPath!, 'utf8')).toBe('abcdefghijkl')
  })

  it('isolates upstream bytes before transferring each written chunk to the tail', async () => {
    const opening = barrier()
    const release = barrier()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      opening.resolve(undefined)
      await release.promise
      return realOpen(...args)
    })
    const allocation = Buffer.alloc(1024 * 1024)
    allocation.write('abcdefgh', 100)
    const value = collection()
    const ended = once(value.source, 'end')
    value.source.end(allocation.subarray(100, 108))
    await opening.promise
    // Both bounded reads have completed; the first chunk is retained and the
    // second is awaiting the file. Neither may still borrow upstream storage.
    allocation.fill(0x78)
    expect(value.collector.readFrom(0).text).toBe('abcd')
    release.resolve(undefined)
    await ended
    await value.collector.seal(true)
    expect(value.collector.readFrom(0)).toMatchObject({ text: 'efgh', nextOffset: 8, lossy: true })
    expect(await readFile(value.collector.readFrom(0).spillPath!, 'utf8')).toBe('abcdefgh')
  })

  it('bounds every write even when one source chunk is much larger', async () => {
    const sizes: number[] = []
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args)
      const write = handle.writeFile.bind(handle)
      vi.spyOn(handle, 'writeFile').mockImplementation(async (...writeArgs) => {
        const bytes = writeArgs[0]
        if (!Buffer.isBuffer(bytes)) throw new Error('expected raw byte writes')
        sizes.push(bytes.length)
        await write(...writeArgs)
      })
      return handle
    })
    const input = Buffer.alloc(2 * 1024 * 1024, 0x61)
    input.write('last', input.length - 4)
    const result = await finish(input, collection(4, input.length, 8192))
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8192)
    expect(result.output.text).toBe('last')
    expect((await readFile(result.output.spillPath!)).equals(input)).toBe(true)
  })

  it('copies a retained fragment instead of retaining the large source buffer', () => {
    const input = Buffer.alloc(2 * 1024 * 1024, 0x61)
    const tail = new OutputTail(7, true)
    tail.push(input)
    expect(tail.buffers()).toHaveLength(1)
    expect(tail.buffers()[0]!.buffer).not.toBe(input.buffer)
    input.fill(0x62)
    expect(tail.readFrom(0)).toEqual({ text: 'aaaaaaa', nextOffset: input.length, lossy: true })
    tail.push(Buffer.from('z'))
    expect(tail.readFrom(input.length).text).toBe('z')
    expect(tail.snapshot().bytes.toString()).toBe('aaaaaaz')
  })

  it('preserves independent snapshots through the synchronous collector facade', () => {
    const collector = new OutputCollector(4, 'stdout', undefined)
    collector.push(Buffer.from('abcdef'))
    const snapshot = collector.snapshot()
    expect(snapshot).toEqual({ bytes: Buffer.from('cdef'), totalBytes: 6 })
    snapshot.bytes.fill(0x78)
    expect(collector.readFrom(0)).toEqual({ text: 'cdef', nextOffset: 6, lossy: true })
    collector.push(Buffer.from('g'))
    expect(snapshot.bytes.toString()).toBe('xxxx')
    expect(collector.finalize()).toEqual({ text: 'defg', truncated: true })
  })

  it('joins a held close before publishing a complete path and reuses its stop promise', async () => {
    const closing = barrier()
    const release = barrier()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args)
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        closing.resolve(undefined)
        await release.promise
        await close()
      })
      return handle
    })
    const value = collection()
    const ended = once(value.source, 'end')
    value.source.end('abcdefgh')
    await ended
    const sealed = value.collector.seal(true)
    expect(value.collector.seal(false)).toBe(sealed)
    let settled = false
    void sealed.then(() => { settled = true })
    await closing.promise
    expect(settled).toBe(false)
    expect(value.collector.readFrom(0).spillPath).toBeUndefined()
    release.resolve(undefined)
    await sealed
    expect(await readFile(value.collector.readFrom(0).spillPath!, 'utf8')).toBe('abcdefgh')
  })

  it('withdraws a forced stop while an open is pending and still joins its cleanup', async () => {
    const opening = barrier()
    const release = barrier()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      opening.resolve(undefined)
      await release.promise
      return realOpen(...args)
    })
    const value = collection()
    value.source.write('abcdefghijkl')
    await opening.promise
    let settled = false
    const stopped = value.collector.seal(false).then(() => { settled = true })
    expect(settled).toBe(false)
    expect(value.collector.readFrom(0).spillPath).toBeUndefined()
    release.resolve(undefined)
    await stopped
    expect(value.collector.readFrom(0)).toEqual({ text: 'efgh', nextOffset: 8, lossy: true })
    expect(await readdir(root)).toEqual([])
  })

  it.each([2, 8])('discards output beyond the whole-stream cap %i', async (cap) => {
    const result = await finish('abcdefghijkl', collection(4, cap))
    expect(result.output).toEqual({ text: 'ijkl', nextOffset: 12, lossy: true })
    expect(await readdir(root)).toEqual([])
    expect(result.failures).toEqual([])
    if (cap === 2) expect(open).not.toHaveBeenCalled()
  })

  it('reports an open failure once and continues retaining the tail', async () => {
    const error = Object.assign(new Error('removed directory'), { code: 'ENOENT' })
    vi.mocked(open).mockRejectedValueOnce(error)
    const result = await finish('abcdefghijklmnop')
    expect(result.output).toEqual({ text: 'mnop', nextOffset: 16, lossy: true })
    expect(result.failures).toEqual([{ error, label: 'stdout' }])
    expect(open).toHaveBeenCalledOnce()
    expect(unlink).not.toHaveBeenCalled()
  })

  it('keeps the original write failure when closing the failed file also rejects', async () => {
    const writeError = Object.assign(new Error('full device'), { code: 'ENOSPC' })
    const closeError = Object.assign(new Error('close fault'), { code: 'EIO' })
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args)
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(writeError)
      vi.spyOn(handle, 'close').mockImplementationOnce(async () => { await close(); throw closeError })
      return handle
    })
    const result = await finish('abcdefghijkl')
    expect(result.output).toEqual({ text: 'ijkl', nextOffset: 12, lossy: true })
    expect(result.failures).toEqual([{ error: writeError, label: 'stdout' }])
    expect(await readdir(root)).toEqual([])
  })

  it('withdraws a file whose final close fails', async () => {
    const closeError = new Error('delayed writeback failure')
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args)
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'close')
        .mockImplementationOnce(async () => { await close(); throw closeError })
        .mockRejectedValueOnce(new Error('second close fault'))
      return handle
    })
    const result = await finish('abcdefgh')
    expect(result.output.spillPath).toBeUndefined()
    expect(result.output.text).toBe('efgh')
    expect(result.failures).toEqual([{ error: closeError, label: 'stdout' }])
    expect(await readdir(root)).toEqual([])
  })

  it('leaves a failed exclusive-open path untouched', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let planted: Parameters<typeof open>[0] | undefined
    vi.mocked(open).mockImplementationOnce(async (path) => {
      planted = path
      await actual.writeFile(path, 'another owner')
      throw Object.assign(new Error('already exists'), { code: 'EEXIST' })
    })
    const result = await finish('abcdefgh')
    expect(result.output.spillPath).toBeUndefined()
    expect(unlink).not.toHaveBeenCalled()
    expect(await readFile(planted!, 'utf8')).toBe('another owner')
  })

  it('keeps a capped residue unadvertised when unlink fails', async () => {
    vi.mocked(unlink).mockRejectedValueOnce(new Error('busy file'))
    const result = await finish('abcdefghijkl', collection(4, 8))
    expect(result.output.spillPath).toBeUndefined()
    const [name] = await readdir(root)
    expect(name).toBeDefined()
    expect((await stat(join(root, name!))).size).toBeLessThanOrEqual(8)
  })

  it('contains a throwing failure reporter', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.mocked(open).mockRejectedValueOnce(new Error('open failure'))
    const source = new PassThrough()
    sources.push(source)
    const collector = new AsyncOutputCollector(source, 4, 'stdout', {
      maxBytes: 128, dir: root, onFailure: () => { throw new Error('report failure') },
    }, 4)
    collectors.push(collector)
    const ended = once(source, 'end')
    source.end('abcdefghijkl')
    await ended
    await collector.seal(true)
    expect(collector.readFrom(0).text).toBe('ijkl')
    expect(stderr).toHaveBeenCalledOnce()
    expect(String(stderr.mock.calls[0]![0])).toContain('spill failure reporter threw')
  })
})
