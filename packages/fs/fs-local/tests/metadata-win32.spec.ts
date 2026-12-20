import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { createWindowsMetadataBackend } from '../src/metadata-win32.ts'
import type { MetadataNative } from '../src/metadata-win32.ts'

const limits = { maxBytes: 1024, maxFileBytes: 1024 * 1024, maxStreams: 8 }
const path = 'C:\\work\\report.txt'
const streamName = ':deepseek-harness.metadata:$DATA'

function stream(id: number, name: string, data: Buffer): Buffer {
  const nameBytes = Buffer.from(name, 'utf16le')
  const header = Buffer.alloc(20)
  header.writeUInt32LE(id)
  header.writeBigUInt64LE(BigInt(data.length), 8)
  header.writeUInt32LE(nameBytes.length, 16)
  return Buffer.concat([header, nameBytes, data])
}

function fixture() {
  const state = {
    primary: Buffer.from('primary content'), streams: new Map<string, Buffer>(),
    backup: Buffer.alloc(0), backupOffset: 0, primaryOffset: 0, written: Buffer.alloc(0),
    opens: [] as { path: string; access: number; share: number; disposition: number; flags: number }[],
    closes: [] as bigint[], cleanup: [] as string[], skipped: [] as bigint[], failures: new Set<string>(),
    fsName: 'NTFS', flags: 0x40000, attributes: 0, readLimit: 7, writeLimit: 17,
    zeroWrite: false, zeroRead: false, volume: 1, index: 2,
  }
  const api: MetadataNative = {
    pointerBytes: 8,
    createFile(path, access, share, _security, disposition, flags) {
      state.opens.push({ path, access, share, disposition, flags })
      if (state.failures.has('open')) return -1n
      state.primaryOffset = 0
      state.backupOffset = 0
      state.written = Buffer.alloc(0)
      state.backup = Buffer.concat([stream(1, '', state.primary), ...[...state.streams].map(([name, data]) => stream(4, name, data))])
      return 1n
    },
    information(_handle, kind, output) {
      if (kind === 9) output.writeUInt32LE(state.attributes)
      else if (kind === 1) output.writeBigInt64LE(BigInt(state.primary.length), 8)
      else if (kind === 0) {
        output.writeBigInt64LE(116444736000000000n, 16)
        output.writeBigInt64LE(116444736000000000n, 24)
      } else throw new Error(`unknown information class ${kind}`)
      return 1
    },
    legacyInformation(_handle, output) {
      output.writeUInt32LE(state.volume, 28)
      output.writeUInt32LE(state.index, 48)
      return 1
    },
    volume(_handle, _name, _nameLength, _serial, _component, flags, fsName) {
      flags.writeUInt32LE(state.flags)
      fsName.write(state.fsName, 'utf16le')
      return 1
    },
    pointer(_handle, offset) { state.primaryOffset = Number(offset); return 1 },
    read(_handle, output, length, transferred) {
      const count = state.zeroRead ? 0 : Math.min(length, state.readLimit, state.primary.length - state.primaryOffset)
      state.primary.copy(output, 0, state.primaryOffset, state.primaryOffset + count)
      state.primaryOffset += count
      transferred.writeUInt32LE(count)
      return 1
    },
    backupRead(_handle, output, length, transferred, abort, security) {
      expect(security).toBe(0)
      if (abort) { state.cleanup.push('read'); return Number(!state.failures.has('cleanup')) }
      if (output === null) throw new Error('missing read buffer')
      const count = Math.min(length, state.readLimit, state.backup.length - state.backupOffset)
      state.backup.copy(output, 0, state.backupOffset, state.backupOffset + count)
      state.backupOffset += count
      transferred.writeUInt32LE(count)
      return 1
    },
    backupSeek(_handle, low, high, readLow, readHigh) {
      const count = BigInt(low) | BigInt(high) << 32n
      state.skipped.push(count)
      state.backupOffset += Number(count)
      readLow.writeUInt32LE(low)
      readHigh.writeUInt32LE(high)
      return 1
    },
    backupWrite(_handle, input, length, transferred, abort, security) {
      expect(security).toBe(0)
      if (abort) { state.cleanup.push('write'); return Number(!state.failures.has('cleanup')) }
      if (input === null) throw new Error('missing write buffer')
      if (state.failures.has('write')) return 0
      const count = state.zeroWrite ? 0 : Math.min(length, state.writeLimit)
      state.written = Buffer.concat([state.written, input.subarray(0, count)])
      transferred.writeUInt32LE(count)
      if (state.written.length >= 20) {
        const nameBytes = state.written.readUInt32LE(16)
        const dataBytes = Number(state.written.readBigUInt64LE(8))
        if (state.written.length === 20 + nameBytes + dataBytes) {
          expect(state.written.readUInt32LE()).toBe(4)
          expect(state.written.readUInt32LE(4)).toBe(0)
          const name = state.written.subarray(20, 20 + nameBytes).toString('utf16le')
          state.streams.set(name, Buffer.from(state.written.subarray(20 + nameBytes)))
        }
      }
      return 1
    },
    flush() { return Number(!state.failures.has('flush')) },
    close(handle) { state.closes.push(handle); return Number(!state.failures.has('close')) },
    lastError() { return 5 },
  }
  const backend = createWindowsMetadataBackend(async () => api)
  const version = () => FsVersion(`${state.volume}:${state.index}:${state.primary.length}:0:0`)
  return { state, api, backend, version }
}

describe('handle-bound NTFS companion metadata', () => {
  it('writes only the fixed alternate stream, round-trips Unicode and preserves primary and unrelated streams', async () => {
    const f = fixture()
    const primary = Buffer.from(f.state.primary)
    f.state.streams.set(':Zone.Identifier:$DATA', Buffer.from('ZoneId=3'))
    await f.backend.write(path, f.version(), { summary: '季度汇总', indexId: 'idx-17' }, limits)
    expect(f.state.primary).toEqual(primary)
    expect(f.state.streams.get(':Zone.Identifier:$DATA')?.toString()).toBe('ZoneId=3')
    expect(await f.backend.read(path, f.version(), limits)).toEqual({ state: 'present', metadata: { summary: '季度汇总', indexId: 'idx-17' } })
    expect(f.state.opens.every(open => open.disposition === 3 && open.share === 1)).toBe(true)
    expect(f.state.closes).toEqual([1n, 1n])
    expect(f.state.cleanup).toEqual(['write', 'read'])
    expect(f.state.skipped).toContain(BigInt(primary.length))
    const record: unknown = JSON.parse(f.state.streams.get(streamName)!.toString())
    expect(record).toMatchObject({ sha256: createHash('sha256').update(primary).digest('hex') })
  })

  it('distinguishes absent, cleared and stale records without returning stale summary text', async () => {
    const f = fixture()
    expect(await f.backend.read(path, f.version(), limits)).toEqual({ state: 'absent' })
    await f.backend.write(path, f.version(), { summary: 'old' }, limits)
    f.state.primary = Buffer.from('different primary content')
    expect(await f.backend.read(path, f.version(), limits)).toEqual({ state: 'stale' })
    await f.backend.write(path, f.version(), null, limits)
    expect(await f.backend.read(path, f.version(), limits)).toEqual({ state: 'absent' })
  })

  it('rejects changed identity, non-NTFS volumes, reparse points, and oversized files before writing', async () => {
    const f = fixture()
    await expect(f.backend.write(path, FsVersion('stale'), {}, limits)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    f.state.fsName = 'ReFS'
    await expect(f.backend.write(path, f.version(), {}, limits)).rejects.toMatchObject({ code: 'FS_METADATA_UNAVAILABLE' })
    f.state.fsName = 'NTFS'
    f.state.attributes = 0x400
    await expect(f.backend.read(path, f.version(), limits)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    f.state.attributes = 0
    await expect(f.backend.write(path, f.version(), {}, { ...limits, maxFileBytes: 1 })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    expect(f.state.written.length).toBe(0)
    expect(f.state.closes).toHaveLength(4)
  })

  it('bounds the full record and all stream enumeration, and rejects corrupt UTF-8/JSON', async () => {
    const f = fixture()
    await expect(f.backend.write(path, f.version(), { summary: '文'.repeat(1000) }, limits)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    expect(f.state.written.length).toBe(0)
    f.state.streams.set(':other:$DATA', Buffer.from('data'))
    await expect(f.backend.read(path, f.version(), { ...limits, maxStreams: 1 })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    for (const malformed of [Buffer.from('{'), Buffer.from([0xff]), Buffer.from('{"version":2}')]) {
      f.state.streams.set(streamName, malformed)
      await expect(f.backend.read(path, f.version(), limits)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    }
  })

  it('never opens UNC, device, relative or preselected stream paths and never creates an absent primary', async () => {
    const f = fixture()
    for (const invalid of ['relative.txt', '\\\\server\\share\\file', '\\\\?\\C:\\file', 'C:\\file:Zone.Identifier']) {
      await expect(f.backend.write(invalid, f.version(), {}, limits)).rejects.toMatchObject({ code: 'FS_METADATA_UNAVAILABLE' })
    }
    expect(f.state.opens).toHaveLength(0)
    f.state.failures.add('open')
    await expect(f.backend.write(path, f.version(), {}, limits)).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    expect(f.state.opens[0]?.disposition).toBe(3)
    expect(f.state.closes).toHaveLength(0)
  })

  it('rejects zero-progress I/O and still releases context and handle after cleanup failures', async () => {
    const f = fixture()
    f.state.zeroWrite = true
    await expect(f.backend.write(path, f.version(), {}, limits)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    f.state.zeroWrite = false
    f.state.zeroRead = true
    await expect(f.backend.write(path, f.version(), {}, limits)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    f.state.zeroRead = false
    f.state.failures.add('cleanup')
    f.state.failures.add('write')
    const failure: unknown = await f.backend.write(path, f.version(), {}, limits).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'FS_IO_ERROR' })
    expect(failure).toBeInstanceOf(Error)
    if (failure instanceof Error) expect(failure.cause).toBeInstanceOf(AggregateError)
    expect(f.state.closes).toHaveLength(3)
    expect(f.state.cleanup).toEqual(['write', 'write', 'write'])
  })

  it('honors cancellation before opening and between bounded primary reads', async () => {
    const f = fixture()
    const early = new AbortController()
    early.abort()
    await expect(f.backend.read(path, f.version(), limits, early.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(f.state.opens).toHaveLength(0)
    const active = new AbortController()
    const read = f.api.read.bind(f.api)
    f.api.read = (...args) => { const result = read(...args); active.abort(); return result }
    await expect(f.backend.write(path, f.version(), {}, limits, active.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    expect(f.state.written.length).toBe(0)
    expect(f.state.closes).toEqual([1n])
  })
})
