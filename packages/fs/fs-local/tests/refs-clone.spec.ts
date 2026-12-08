/** ReFS byte preservation, native admission, cancellation, and handle ownership without Windows. */

import { toNamespacedPath } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FsVersion } from '@deepseek-ai/dsh-fs'

function nativeFixture(size = 8195) {
  const state = {
    size, destinationSize: 0, cluster: 4096, fsName: 'ReFS', flags: 0x08000000,
    sourceAttributes: 0, destinationAttributes: 0, sourceDirectory: false, destinationDirectory: false,
    destinationLinks: 1, sourceVolume: 9n, destinationVolume: 9n, sameFile: false,
    sourceIntegrity: 0, destinationIntegrity: 0, destinationIntegrityFlags: 0,
    destinationCluster: 4096, integrityLength: 16, lastError: 5,
    statVolume: 9, statIndex: 0x100000002n, modified: 133000000000000123n, changed: 133000000000004567n,
    sourceOpen: 1n as bigint | null, destinationOpen: 2n as bigint | null,
    sourceOffset: 0, destinationOffset: 0, readLimit: Infinity, writeLimit: Infinity,
    readCount: undefined as number | undefined, writeCount: undefined as number | undefined,
    failures: new Set<string>(), closed: [] as bigint[], opened: [] as { path: string; access: number; share: number; flags: number }[],
    cloned: [] as { source: bigint; offset: number; target: number; length: number }[],
    destination: Buffer.alloc(Math.min(size, 65536)), source: Buffer.from('abc'.repeat(Math.ceil(Math.min(size, 65536) / 3))),
    afterClone: undefined as (() => void) | undefined,
  }
  const api = {
    CreateFileW(path: string, access: number, share: number, security: null,
      disposition: number, flags: number, template: null): bigint | null {
      expect([security, disposition, template]).toEqual([null, 3, null])
      state.opened.push({ path, access, share, flags })
      return access === 0x80000000 ? state.sourceOpen : state.destinationOpen
    },
    GetFileInformationByHandleEx(handle: bigint, kind: number, output: Buffer, length: number): number {
      expect(length).toBe(output.length)
      if (state.failures.has(`info:${kind}`)) return 0
      const source = handle === 1n
      if (kind === 0) {
        output.writeBigInt64LE(state.modified, 16)
        output.writeBigInt64LE(state.changed, 24)
      } else if (kind === 1) {
        output.writeBigInt64LE(BigInt(source ? state.size : state.destinationSize), 8)
        output.writeUInt32LE(source ? 1 : state.destinationLinks, 16)
        output[21] = Number(source ? state.sourceDirectory : state.destinationDirectory)
      } else if (kind === 9) {
        output.writeUInt32LE(source ? state.sourceAttributes : state.destinationAttributes)
      } else if (kind === 18) {
        output.writeBigUInt64LE(source ? state.sourceVolume : state.destinationVolume)
        output.writeBigUInt64LE(source || state.sameFile ? 1n : 2n, 8)
      } else throw new Error(`unexpected information class ${kind}`)
      return 1
    },
    GetFileInformationByHandle(handle: bigint, output: Buffer): number {
      expect(handle).toBe(1n)
      if (state.failures.has('legacy-info')) return 0
      output.writeUInt32LE(state.statVolume, 28)
      output.writeUInt32LE(Number(state.statIndex >> 32n), 44)
      output.writeUInt32LE(Number(state.statIndex & 0xffffffffn), 48)
      return 1
    },
    GetVolumeInformationByHandleW(handle: bigint, name: null, nameLength: number, serial: null,
      componentLength: null, flags: Buffer, fsName: Buffer, fsNameLength: number): number {
      expect([handle, name, nameLength, serial, componentLength, fsNameLength]).toEqual([1n, null, 0, null, null, 32])
      if (state.failures.has('volume')) return 0
      flags.writeUInt32LE(state.flags)
      fsName.write(state.fsName, 'utf16le')
      return 1
    },
    DeviceIoControl(handle: bigint, code: number, input: Buffer | null, inputLength: number,
      output: Buffer | null, outputLength: number, returned: Buffer, overlapped: null): number {
      expect(overlapped).toBeNull()
      if (code === 0x9027c) {
        expect([input, inputLength, outputLength]).toEqual([null, 0, 16])
        if (state.failures.has(`integrity:${handle}`)) return 0
        if (!output) throw new Error('missing integrity output')
        output.writeUInt16LE(handle === 1n ? state.sourceIntegrity : state.destinationIntegrity)
        output.writeUInt32LE(handle === 1n ? 0 : state.destinationIntegrityFlags, 4)
        output.writeUInt32LE(handle === 1n ? state.cluster : state.destinationCluster, 12)
        returned.writeUInt32LE(state.integrityLength)
        return 1
      }
      expect(code).toBe(0x98344)
      expect([handle, inputLength, output, outputLength]).toEqual([2n, 32, null, 0])
      if (state.failures.has('clone')) return 0
      if (!input) throw new Error('missing clone data')
      const part = {
        source: input.readBigUInt64LE(), offset: Number(input.readBigInt64LE(8)),
        target: Number(input.readBigInt64LE(16)), length: Number(input.readBigInt64LE(24)),
      }
      state.cloned.push(part)
      if (part.target < state.destination.length) {
        state.source.copy(state.destination, part.target, part.offset, Math.min(state.source.length, part.offset + part.length))
      }
      state.afterClone?.()
      return 1
    },
    SetFilePointerEx(handle: bigint, offset: bigint, result: null, method: number): number {
      expect([result, method]).toEqual([null, 0])
      if (state.failures.has(`pointer:${handle}`)) return 0
      if (handle === 1n) state.sourceOffset = Number(offset)
      else state.destinationOffset = Number(offset)
      return 1
    },
    SetEndOfFile(handle: bigint): number {
      expect(handle).toBe(2n)
      if (state.failures.has('eof')) return 0
      state.destinationSize = state.destinationOffset
      return 1
    },
    ReadFile(handle: bigint, output: Buffer, length: number, transferred: Buffer, overlapped: null): number {
      expect([handle, overlapped]).toEqual([1n, null])
      if (state.failures.has('read')) return 0
      const count = state.readCount ?? Math.min(length, state.readLimit)
      state.source.copy(output, 0, state.sourceOffset, state.sourceOffset + count)
      state.sourceOffset += count
      transferred.writeUInt32LE(count)
      return 1
    },
    WriteFile(handle: bigint, input: Buffer, length: number, transferred: Buffer, overlapped: null): number {
      expect([handle, overlapped]).toEqual([2n, null])
      if (state.failures.has('write')) return 0
      const count = state.writeCount ?? Math.min(length, state.writeLimit)
      input.copy(state.destination, state.destinationOffset, 0, count)
      state.destinationOffset += count
      transferred.writeUInt32LE(count)
      return 1
    },
    FlushFileBuffers(handle: bigint): number {
      expect(handle).toBe(2n)
      return Number(!state.failures.has('flush'))
    },
    CloseHandle(handle: bigint): number {
      state.closed.push(handle)
      return Number(!state.failures.has(`close:${handle}`))
    },
    GetLastError(): number { return state.lastError },
  }
  const load = vi.fn(() => ({
    func(definition: string) {
      if (definition.includes('CreateFileW')) return api.CreateFileW.bind(api)
      if (definition.includes('GetFileInformationByHandleEx')) return api.GetFileInformationByHandleEx.bind(api)
      if (definition.includes('GetFileInformationByHandle')) return api.GetFileInformationByHandle.bind(api)
      if (definition.includes('GetVolumeInformationByHandleW')) return api.GetVolumeInformationByHandleW.bind(api)
      if (definition.includes('DeviceIoControl')) return api.DeviceIoControl.bind(api)
      if (definition.includes('SetFilePointerEx')) return api.SetFilePointerEx.bind(api)
      if (definition.includes('SetEndOfFile')) return api.SetEndOfFile.bind(api)
      if (definition.includes('ReadFile')) return api.ReadFile.bind(api)
      if (definition.includes('WriteFile')) return api.WriteFile.bind(api)
      if (definition.includes('FlushFileBuffers')) return api.FlushFileBuffers.bind(api)
      if (definition.includes('CloseHandle')) return api.CloseHandle.bind(api)
      if (definition.includes('GetLastError')) return api.GetLastError.bind(api)
      throw new Error(`unexpected declaration ${definition}`)
    },
  }))
  return { state, api, load }
}

async function backend(fixture = nativeFixture()) {
  vi.resetModules()
  vi.doMock('koffi', () => ({ default: { load: fixture.load } }))
  const { createReFsCloneBackend } = await import('../src/refs-clone.ts')
  return { ...fixture, factory: createReFsCloneBackend, backend: createReFsCloneBackend() }
}

afterEach(() => { vi.doUnmock('koffi'); vi.resetModules() })

describe('ReFS snapshot capture', () => {
  it('owns lazy bindings, stable source handles, aligned extents, and exact tail bytes', async () => {
    const f = await backend()
    expect(f.load).not.toHaveBeenCalled()
    await expect(f.backend.clone('source', 'destination', f.state.size)).resolves.toBe('cloned')
    expect(f.state.opened).toEqual([
      { path: toNamespacedPath('source'), access: 0x80000000, share: 1, flags: 0x200000 },
      { path: toNamespacedPath('destination'), access: 0xc0000000, share: 0, flags: 0x200000 },
    ])
    expect(f.state.cloned).toEqual([{ source: 1n, offset: 0, target: 0, length: 8192 }])
    expect(f.state.destination).toEqual(f.state.source.subarray(0, f.state.size))
    expect(f.state.closed).toEqual([2n, 1n])
    f.state.destinationSize = 0
    await f.backend.clone('source', 'destination', f.state.size)
    expect(f.load).toHaveBeenCalledTimes(1)
    f.state.destinationSize = 0
    await f.factory().clone('source', 'destination', f.state.size)
    expect(f.load).toHaveBeenCalledTimes(2)
  })

  it('handles partial tail reads and writes without duplicating bytes', async () => {
    const f = await backend()
    f.state.readLimit = 2
    f.state.writeLimit = 1
    await f.backend.clone('source', 'destination', f.state.size)
    expect(f.state.destination).toEqual(f.state.source.subarray(0, f.state.size))
  })

  it('splits ranges below 4 GiB and supports 64 KiB allocation units', async () => {
    const f = await backend(nativeFixture(0x100010000))
    f.state.cluster = f.state.destinationCluster = 65536
    await f.backend.clone('source', 'destination', f.state.size)
    expect(f.state.cloned.map(part => [part.offset, part.length])).toEqual([[0, 0xffff0000], [0xffff0000, 0x20000]])
  })

  it.each([
    ['NTFS', (s: ReturnType<typeof nativeFixture>['state']) => { s.fsName = 'NTFS' }],
    ['capability missing', (s: ReturnType<typeof nativeFixture>['state']) => { s.flags = 0 }],
    ['sparse source', (s: ReturnType<typeof nativeFixture>['state']) => { s.sourceAttributes = 0x200 }],
    ['unknown cluster', (s: ReturnType<typeof nativeFixture>['state']) => { s.cluster = 512 }],
    ['small file', (s: ReturnType<typeof nativeFixture>['state']) => { s.size = 12 }],
    ['cross-volume', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationVolume = 10n }],
    ['integrity algorithm', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationIntegrity = 2 }],
    ['integrity flags', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationIntegrityFlags = 1 }],
    ['integrity cluster', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationCluster = 65536 }],
  ])('leaves staging empty when %s requires bounded copying', async (_name, configure) => {
    const f = await backend()
    configure(f.state)
    await expect(f.backend.clone('source', 'destination', f.state.size)).resolves.toBe('unsupported')
    expect(f.state.destinationSize).toBe(0)
    expect(f.state.cloned).toEqual([])
    expect(f.state.closed).toContain(1n)
  })

  it.each(['volume', 'integrity:1', 'integrity:2'])('treats only explicit unsupported results from %s as fallback', async (failure) => {
    for (const code of [1, 50]) {
      const f = await backend()
      f.state.lastError = code
      f.state.failures.add(failure)
      await expect(f.backend.clone('source', 'destination', f.state.size)).resolves.toBe('unsupported')
      expect(f.state.destinationSize).toBe(0)
    }
  })

  it.each([
    ['source directory', 'FS_NOT_REGULAR_FILE', (s: ReturnType<typeof nativeFixture>['state']) => { s.sourceDirectory = true }],
    ['destination directory', 'FS_NOT_REGULAR_FILE', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationDirectory = true }],
    ['source reparse point', 'FS_NOT_REGULAR_FILE', (s: ReturnType<typeof nativeFixture>['state']) => { s.sourceAttributes = 0x400 }],
    ['destination reparse point', 'FS_NOT_REGULAR_FILE', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationAttributes = 0x400 }],
    ['same file', 'FS_SAME_TARGET', (s: ReturnType<typeof nativeFixture>['state']) => { s.sameFile = true }],
    ['nonempty destination', 'FS_ALREADY_EXISTS', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationSize = 1 }],
    ['hard-linked destination', 'FS_IO_ERROR', (s: ReturnType<typeof nativeFixture>['state']) => { s.destinationLinks = 2 }],
    ['malformed integrity', 'FS_IO_ERROR', (s: ReturnType<typeof nativeFixture>['state']) => { s.integrityLength = 8 }],
  ])('rejects %s before writing a clone', async (_name, code, configure) => {
    const f = await backend()
    configure(f.state)
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({ name: 'FsError', code })
    expect(f.state.cloned).toEqual([])
  })

  it('rejects changed source size and closes the captured source', async () => {
    const f = await backend()
    await expect(f.backend.clone('source', 'destination', 123)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(f.state.closed).toEqual([1n])
  })

  it('binds the opened source to the provider stat version, including sub-millisecond timestamps', async () => {
    const f = await backend()
    const expected = brandString<FsVersion>('9:4294967298:8195:1655526400000012300:1655526400000456700')
    await expect(f.backend.clone('source', 'destination', f.state.size, undefined, expected)).resolves.toBe('cloned')
    expect(f.state.destination).toEqual(f.state.source.subarray(0, f.state.size))
  })

  it.each([
    ['volume', (s: ReturnType<typeof nativeFixture>['state']) => { s.statVolume = 10 }],
    ['index', (s: ReturnType<typeof nativeFixture>['state']) => { s.statIndex += 1n }],
    ['modified', (s: ReturnType<typeof nativeFixture>['state']) => { s.modified += 1n }],
    ['changed', (s: ReturnType<typeof nativeFixture>['state']) => { s.changed += 1n }],
  ])('refuses an equally sized replacement when its %s differs from the captured version', async (_name, configure) => {
    const f = await backend()
    configure(f.state)
    const expected = brandString<FsVersion>('9:4294967298:8195:1655526400000012300:1655526400000456700')
    await expect(f.backend.clone('source', 'destination', f.state.size, undefined, expected)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(f.state.destinationSize).toBe(0)
    expect(f.state.closed).toEqual([1n])
  })

  it.each(['legacy-info', 'info:0'])('does not bypass version binding when %s fails', async (failure) => {
    const f = await backend()
    f.state.failures.add(failure)
    await expect(f.backend.clone('source', 'destination', f.state.size, undefined, brandString<FsVersion>('expected'))).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(f.state.destinationSize).toBe(0)
    expect(f.state.closed).toEqual([1n])
  })

  it('reports an unexpected source metadata error without falling back to copying', async () => {
    const f = await backend()
    f.state.lastError = 87
    f.state.failures.add('legacy-info')
    await expect(f.backend.clone('source', 'destination', f.state.size, undefined, brandString<FsVersion>('expected'))).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    expect(f.state.destinationSize).toBe(0)
  })

  it.each([null, 0n, -1n, 0xffffffffn, 0xffffffffffffffffn])('rejects invalid source handle %s', async (sourceOpen) => {
    const f = await backend()
    f.state.sourceOpen = sourceOpen
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(f.state.closed).toEqual([])
  })

  it.each([[2, 'FS_NOT_FOUND'], [3, 'FS_NOT_FOUND'], [32, 'FS_IO_ERROR']])('maps destination open error %s without losing its cause', async (nativeCode, code) => {
    const f = await backend()
    f.state.destinationOpen = null
    f.state.lastError = nativeCode
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({ code, cause: { message: `CreateFileW failed with Win32 error ${nativeCode}` } })
    expect(f.state.closed).toEqual([1n])
  })

  it.each(['volume', 'info:1', 'info:9', 'info:18', 'integrity:1', 'integrity:2', 'pointer:1', 'pointer:2', 'eof', 'clone', 'read', 'write', 'flush'])('surfaces %s failures and closes acquired handles', async (failure) => {
    const f = await backend()
    f.state.failures.add(failure)
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({ name: 'FsError', code: 'FS_PERMISSION_DENIED' })
    expect(f.state.closed).toContain(1n)
    if (f.state.opened.length === 2) expect(f.state.closed).toEqual([2n, 1n])
  })

  it.each(['readCount', 'writeCount'] as const)('rejects invalid %s', async (field) => {
    for (const count of [0, 100]) {
      const f = await backend()
      f.state[field] = count
      await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
      expect(f.state.closed).toEqual([2n, 1n])
    }
  })

  it('honors cancellation before initialization and between native batches', async () => {
    const f = await backend()
    const controller = new AbortController()
    controller.abort('cancelled')
    await expect(f.backend.clone('source', 'destination', f.state.size, controller.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(f.load).not.toHaveBeenCalled()
    const second = new AbortController()
    f.state.afterClone = () => { second.abort() }
    await expect(f.backend.clone('source', 'destination', f.state.size, second.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(f.state.closed).toEqual([2n, 1n])
  })

  it('does not downgrade a native exception or loading failure to unsupported', async () => {
    const f = await backend()
    f.api.GetVolumeInformationByHandleW = () => { throw new Error('native exception') }
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({ code: 'FS_IO_ERROR', cause: { message: 'native exception' } })
    expect(f.state.closed).toEqual([1n])
    const broken = nativeFixture()
    broken.load.mockImplementation(() => { throw new Error('native loader unavailable') })
    const second = await backend(broken)
    await expect(second.backend.clone('source', 'destination', second.state.size)).rejects.toMatchObject({ code: 'FS_IO_ERROR', cause: { message: 'native loader unavailable' } })
  })

  it.each([false, true])('closes every handle when cleanup fails (primary failure: %s)', async (primary) => {
    const f = await backend()
    f.state.failures.add('close:1').add('close:2')
    if (primary) f.state.failures.add('clone')
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({
      code: 'FS_IO_ERROR', cause: { errors: expect.arrayContaining([expect.objectContaining({ code: 'FS_PERMISSION_DENIED' }) as Error]) as Error[] },
    })
    expect(f.state.closed).toEqual([2n, 1n])
  })

  it('still closes the source when the destination close raises a native exception', async () => {
    const f = await backend()
    f.api.CloseHandle = (handle) => {
      f.state.closed.push(handle)
      if (handle === 2n) throw new Error('close raised')
      return 1
    }
    await expect(f.backend.clone('source', 'destination', f.state.size)).rejects.toMatchObject({
      code: 'FS_IO_ERROR', cause: { errors: [expect.objectContaining({ cause: expect.objectContaining({ message: 'close raised' }) as Error }) as Error] },
    })
    expect(f.state.closed).toEqual([2n, 1n])
  })
})
