/** Handle-bound NTFS companion metadata, confined to one fixed alternate data stream. */

import { createHash } from 'node:crypto'
import { toNamespacedPath, win32 } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsCompanionMetadata, FsCompanionMetadataRead, FsVersion } from '@deepseek-ai/dsh-fs'
import { assertWindowsSourceVersion } from './refs-version.ts'

type Handle = bigint
type BackupIo = (handle: Handle, bytes: Buffer | null, length: number, transferred: Buffer,
  abort: number, security: number, context: Buffer) => number

/** Native calls owned by one metadata backend; exported for deterministic boundary tests. */
export interface MetadataNative {
  pointerBytes: number
  createFile(path: string, access: number, share: number, security: null, disposition: number, flags: number, template: null): Handle | null
  information(handle: Handle, kind: number, output: Buffer, length: number): number
  legacyInformation(handle: Handle, output: Buffer): number
  volume(handle: Handle, name: null, nameLength: number, serial: null,
    componentLength: null, flags: Buffer, fsName: Buffer, fsNameLength: number): number
  read(handle: Handle, bytes: Buffer, length: number, transferred: Buffer, overlapped: null): number
  pointer(handle: Handle, offset: bigint, result: null, method: number): number
  backupRead: BackupIo
  backupWrite: BackupIo
  backupSeek(handle: Handle, low: number, high: number, readLow: Buffer, readHigh: Buffer, context: Buffer): number
  flush(handle: Handle): number
  close(handle: Handle): number
  lastError(): number
}

/** Deployment bounds for the complete record, the primary bytes hashed, and stream enumeration. */
export interface MetadataLimits {
  maxBytes: number
  maxFileBytes: number
  maxStreams: number
}

/** Native provider operations; all target versions are checked on the opened primary file. */
export interface WindowsMetadataBackend {
  /** Read and validate a record while holding a non-write-shared primary handle. */
  read(path: string, expected: FsVersion, limits: MetadataLimits, signal?: AbortSignal): Promise<FsCompanionMetadataRead>
  /** Store or clear one record through BackupWrite; primary bytes and other streams are untouched. */
  write(path: string, expected: FsVersion, metadata: FsCompanionMetadata | null,
    limits: MetadataLimits, signal?: AbortSignal): Promise<void>
}

const STREAM_NAME = ':deepseek-harness.metadata:$DATA'
const STREAM_HEADER_BYTES = 20

async function loadNative(): Promise<MetadataNative> {
  const koffi = (await import('koffi')).default
  const kernel = koffi.load('kernel32.dll')
  return {
    pointerBytes: koffi.sizeof('void *'),
    createFile: kernel.func('void * __stdcall CreateFileW(const char16_t *path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)') as MetadataNative['createFile'],
    information: kernel.func('int __stdcall GetFileInformationByHandleEx(void *handle, int kind, void *output, uint32_t length)') as MetadataNative['information'],
    legacyInformation: kernel.func('int __stdcall GetFileInformationByHandle(void *handle, void *output)') as MetadataNative['legacyInformation'],
    volume: kernel.func('int __stdcall GetVolumeInformationByHandleW(void *handle, void *name, uint32_t nameLength, void *serial, void *componentLength, void *flags, void *fsName, uint32_t fsNameLength)') as MetadataNative['volume'],
    read: kernel.func('int __stdcall ReadFile(void *handle, void *bytes, uint32_t length, void *transferred, void *overlapped)') as MetadataNative['read'],
    pointer: kernel.func('int __stdcall SetFilePointerEx(void *handle, int64_t offset, void *result, uint32_t method)') as MetadataNative['pointer'],
    backupRead: kernel.func('int __stdcall BackupRead(void *handle, void *bytes, uint32_t length, void *transferred, int abort, int security, void *context)') as BackupIo,
    backupWrite: kernel.func('int __stdcall BackupWrite(void *handle, const void *bytes, uint32_t length, void *transferred, int abort, int security, void *context)') as BackupIo,
    backupSeek: kernel.func('int __stdcall BackupSeek(void *handle, uint32_t low, uint32_t high, void *readLow, void *readHigh, void *context)') as MetadataNative['backupSeek'],
    flush: kernel.func('int __stdcall FlushFileBuffers(void *handle)') as MetadataNative['flush'],
    close: kernel.func('int __stdcall CloseHandle(void *handle)') as MetadataNative['close'],
    lastError: kernel.func('uint32_t __stdcall GetLastError()') as MetadataNative['lastError'],
  }
}

function requireResult(api: MetadataNative, result: number, operation: string): void {
  if (result !== 0) return
  const code = api.lastError()
  throw new FsError(`${operation} failed with Win32 error ${code}`, code === 5 ? 'FS_PERMISSION_DENIED'
    : code === 2 || code === 3 ? 'FS_NOT_FOUND' : 'FS_IO_ERROR')
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new FsError('companion metadata operation aborted', 'FS_ABORTED', { cause: signal.reason })
}

function openPrimary(api: MetadataNative, path: string, write: boolean): Handle {
  if (!/^[A-Za-z]:[\\/]/.test(path) || /[\u0000-\u001f"]/.test(path) || path.slice(2).includes(':') || !win32.isAbsolute(path)) {
    throw new FsError('companion metadata requires an absolute local primary-file path', 'FS_METADATA_UNAVAILABLE')
  }
  // OPEN_EXISTING never creates a primary file. BackupWrite addresses its stream through this handle.
  const handle = api.createFile(toNamespacedPath(path), write ? 0xc0000000 : 0x80000000, 1, null, 3, 0x02200000, null)
  if (handle === null || handle === 0n || handle === -1n || handle === 0xffffffffn || handle === 0xffffffffffffffffn) {
    requireResult(api, 0, 'CreateFileW(metadata primary)')
    throw new FsError('invalid primary-file handle', 'FS_IO_ERROR')
  }
  return handle
}

function inspectPrimary(api: MetadataNative, handle: Handle, expected: FsVersion, limits: MetadataLimits): number {
  const attributes = Buffer.alloc(8)
  const standard = Buffer.alloc(24)
  requireResult(api, api.information(handle, 9, attributes, attributes.length), 'GetFileInformationByHandleEx(FileAttributeTagInfo)')
  requireResult(api, api.information(handle, 1, standard, standard.length), 'GetFileInformationByHandleEx(FileStandardInfo)')
  if ((attributes.readUInt32LE() & 0x410) !== 0 || standard[21] !== 0) {
    throw new FsError('companion metadata requires a regular file without reparse points', 'FS_NOT_REGULAR_FILE')
  }
  const flags = Buffer.alloc(4)
  const fsName = Buffer.alloc(64)
  requireResult(api, api.volume(handle, null, 0, null, null, flags, fsName, 32), 'GetVolumeInformationByHandleW')
  if (fsName.toString('utf16le').replace(/\0.*$/su, '') !== 'NTFS' || (flags.readUInt32LE() & 0x40000) === 0) {
    throw new FsError('companion metadata requires an NTFS volume with named streams', 'FS_METADATA_UNAVAILABLE')
  }
  const size = standard.readBigInt64LE(8)
  if (size < 0n || size > BigInt(limits.maxFileBytes)) throw new FsError('file exceeds the companion metadata hash budget', 'FS_TOO_LARGE')
  assertWindowsSourceVersion(api, handle, expected)
  return Number(size)
}

async function digest(api: MetadataNative, handle: Handle, size: number, signal?: AbortSignal): Promise<string> {
  requireResult(api, api.pointer(handle, 0n, null, 0), 'SetFilePointerEx')
  const hash = createHash('sha256')
  const bytes = Buffer.alloc(Math.min(size, 64 * 1024))
  const transferred = Buffer.alloc(4)
  let remaining = size
  while (remaining > 0) {
    cancelled(signal)
    requireResult(api, api.read(handle, bytes, Math.min(bytes.length, remaining), transferred, null), 'ReadFile(metadata digest)')
    const count = transferred.readUInt32LE()
    if (count === 0 || count > Math.min(bytes.length, remaining)) throw new FsError('invalid primary-file read length', 'FS_IO_ERROR')
    hash.update(bytes.subarray(0, count))
    remaining -= count
    await setImmediate()
  }
  return hash.digest('hex')
}

function recordBytes(hash: string, metadata: FsCompanionMetadata | null, maximum: number): Buffer {
  const bytes = Buffer.from(JSON.stringify({ version: 1, sha256: hash, metadata }), 'utf8')
  if (bytes.length > maximum) throw new FsError('companion metadata exceeds the complete record byte limit', 'FS_TOO_LARGE')
  return bytes
}

function decodeRecord(bytes: Buffer): { sha256: string; metadata: FsCompanionMetadata | null } {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (value === null || typeof value !== 'object' || !('version' in value) || value.version !== 1
    || !('sha256' in value) || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)
    || !('metadata' in value) || Object.keys(value).some(key => !['version', 'sha256', 'metadata'].includes(key))) {
    throw new FsError('invalid companion metadata record', 'FS_IO_ERROR')
  }
  if (value.metadata === null) return { sha256: value.sha256, metadata: null }
  const metadata = value.metadata
  if (typeof metadata !== 'object' || Object.keys(metadata).some(key => key !== 'summary' && key !== 'indexId')
    || ('summary' in metadata && typeof metadata.summary !== 'string')
    || ('indexId' in metadata && typeof metadata.indexId !== 'string')) {
    throw new FsError('invalid companion metadata fields', 'FS_IO_ERROR')
  }
  return { sha256: value.sha256, metadata: {
    ...'summary' in metadata && typeof metadata.summary === 'string' ? { summary: metadata.summary } : {},
    ...'indexId' in metadata && typeof metadata.indexId === 'string' ? { indexId: metadata.indexId } : {},
  } }
}

function readPart(api: MetadataNative, handle: Handle, context: Buffer, length: number, eof = false): Buffer | undefined {
  const output = Buffer.alloc(length)
  const transferred = Buffer.alloc(4)
  let offset = 0
  while (offset < length) {
    requireResult(api, api.backupRead(handle, output.subarray(offset), length - offset, transferred, 0, 0, context), 'BackupRead')
    const count = transferred.readUInt32LE()
    if (count === 0 && eof && offset === 0) return undefined
    if (count === 0 || count > length - offset) throw new FsError('truncated metadata backup stream', 'FS_IO_ERROR')
    offset += count
  }
  return output
}

async function readRecord(api: MetadataNative, handle: Handle, context: Buffer, limits: MetadataLimits,
  signal?: AbortSignal): Promise<Buffer | undefined> {
  for (let index = 0; index < limits.maxStreams; index++) {
    cancelled(signal)
    const header = readPart(api, handle, context, STREAM_HEADER_BYTES, true)
    if (header === undefined) return undefined
    const length = header.readBigUInt64LE(8)
    const nameBytes = header.readUInt32LE(16)
    if (nameBytes > 65536 || nameBytes % 2 !== 0) throw new FsError('invalid NTFS stream name length', 'FS_IO_ERROR')
    const name = readPart(api, handle, context, nameBytes)?.toString('utf16le')
    if (header.readUInt32LE() === 4 && name?.toLowerCase() === STREAM_NAME.toLowerCase()) {
      if (length > BigInt(limits.maxBytes)) throw new FsError('companion metadata exceeds the record byte limit', 'FS_TOO_LARGE')
      return readPart(api, handle, context, Number(length))
    }
    if (length > 0n) {
      const low = Buffer.alloc(4)
      const high = Buffer.alloc(4)
      requireResult(api, api.backupSeek(handle, Number(length & 0xffffffffn), Number(length >> 32n), low, high, context), 'BackupSeek')
      if ((BigInt(high.readUInt32LE()) << 32n | BigInt(low.readUInt32LE())) !== length) throw new FsError('truncated skipped NTFS stream', 'FS_IO_ERROR')
    }
    await setImmediate()
  }
  throw new FsError('companion metadata stream enumeration exceeded its configured limit', 'FS_TOO_LARGE')
}

function writeRecord(api: MetadataNative, handle: Handle, context: Buffer, bytes: Buffer): void {
  const name = Buffer.from(STREAM_NAME, 'utf16le')
  const header = Buffer.alloc(STREAM_HEADER_BYTES)
  header.writeUInt32LE(4)
  header.writeBigUInt64LE(BigInt(bytes.length), 8)
  header.writeUInt32LE(name.length, 16)
  const packet = Buffer.concat([header, name, bytes])
  const transferred = Buffer.alloc(4)
  let offset = 0
  while (offset < packet.length) {
    requireResult(api, api.backupWrite(handle, packet.subarray(offset), packet.length - offset, transferred, 0, 0, context), 'BackupWrite')
    const count = transferred.readUInt32LE()
    if (count === 0 || count > packet.length - offset) throw new FsError('invalid companion metadata write length', 'FS_IO_ERROR')
    offset += count
  }
  requireResult(api, api.flush(handle), 'FlushFileBuffers')
}

/**
 * Create an instance-owned, lazy Windows metadata backend; importing this file loads no native library.
 * @param load - optional native loader used by deterministic tests; omission loads kernel32 through Koffi.
 * @returns a backend that never creates a primary file and writes only its fixed metadata stream.
 */
export function createWindowsMetadataBackend(load: () => Promise<MetadataNative> = loadNative): WindowsMetadataBackend {
  let pending: Promise<MetadataNative> | undefined
  async function use<T>(path: string, expected: FsVersion, limits: MetadataLimits, write: boolean,
    action: (api: MetadataNative, handle: Handle, context: Buffer, size: number) => Promise<T>, signal?: AbortSignal): Promise<T> {
    cancelled(signal)
    const api = await (pending ??= load().catch((cause: unknown) => {
      throw new FsError('Windows companion metadata support could not be loaded', 'FS_METADATA_UNAVAILABLE', { cause })
    }))
    cancelled(signal)
    if (api.pointerBytes !== 4 && api.pointerBytes !== 8) throw new FsError('unsupported Windows pointer width', 'FS_IO_ERROR')
    const handle = openPrimary(api, path, write)
    const context = Buffer.alloc(api.pointerBytes)
    let result: { ok: true; value: T } | { ok: false; error: unknown }
    try {
      const size = inspectPrimary(api, handle, expected, limits)
      result = { ok: true, value: await action(api, handle, context, size) }
    } catch (error) {
      result = { ok: false, error: error instanceof FsError ? error : new FsError('companion metadata operation failed', 'FS_IO_ERROR', { cause: error }) }
    }
    const failures: unknown[] = result.ok ? [] : [result.error]
    try {
      requireResult(api, (write ? api.backupWrite : api.backupRead)(handle, null, 0, Buffer.alloc(4), 1, 0, context), 'Backup context cleanup')
    } catch (error) { failures.push(error) }
    try { requireResult(api, api.close(handle), 'CloseHandle') } catch (error) { failures.push(error) }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new FsError('companion metadata operation or cleanup failed', 'FS_IO_ERROR', { cause: new AggregateError(failures) })
    if (!result.ok) throw result.error
    return result.value
  }
  return {
    read(path, expected, limits, signal) {
      return use(path, expected, limits, false, async (api, handle, context, size) => {
        const bytes = await readRecord(api, handle, context, limits, signal)
        if (bytes === undefined) return { state: 'absent' }
        const record = decodeRecord(bytes)
        if (record.metadata === null) return { state: 'absent' }
        const sha256 = await digest(api, handle, size, signal)
        cancelled(signal)
        return sha256 === record.sha256 ? { state: 'present', metadata: record.metadata } : { state: 'stale' }
      }, signal)
    },
    write(path, expected, metadata, limits, signal) {
      return use(path, expected, limits, true, async (api, handle, context, size) => {
        const hash = await digest(api, handle, size, signal)
        const bytes = recordBytes(hash, metadata, limits.maxBytes)
        cancelled(signal)
        writeRecord(api, handle, context, bytes)
      }, signal)
    },
  }
}
