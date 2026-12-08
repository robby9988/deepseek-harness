/** ReFS block cloning into an existing private staging file; bindings belong to one backend. */

import { toNamespacedPath } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { FsError, type FsErrorCode, type FsVersion } from '@deepseek-ai/dsh-fs'
import { assertWindowsSourceVersion } from './refs-version.ts'

type Handle = bigint
type CreateFile = (path: string, access: number, share: number, security: null,
  disposition: number, flags: number, template: null) => Handle | null
type FileInfo = (handle: Handle, kind: number, output: Buffer, length: number) => number
type VolumeInfo = (handle: Handle, name: null, nameLength: number, serial: null,
  componentLength: null, flags: Buffer, fsName: Buffer, fsNameLength: number) => number
type DeviceControl = (handle: Handle, code: number, input: Buffer | null, inputLength: number,
  output: Buffer | null, outputLength: number, returned: Buffer, overlapped: null) => number
type FilePointer = (handle: Handle, offset: bigint, result: null, method: number) => number
type FileIo = (handle: Handle, bytes: Buffer, length: number, transferred: Buffer, overlapped: null) => number

interface NativeApi {
  createFile: CreateFile
  information: FileInfo
  legacyInformation: (handle: Handle, output: Buffer) => number
  volume: VolumeInfo
  control: DeviceControl
  pointer: FilePointer
  endOfFile: (handle: Handle) => number
  read: FileIo
  write: FileIo
  flush: (handle: Handle) => number
  close: (handle: Handle) => number
  lastError: () => number
}

const FILE_SUPPORTS_BLOCK_REFCOUNTING = 0x08000000
const FSCTL_GET_INTEGRITY_INFORMATION = 0x0009027c
const FSCTL_DUPLICATE_EXTENTS_TO_FILE = 0x00098344
const FILE_ATTRIBUTE_SPARSE_FILE = 0x00000200
const FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400
// ReFS supports 4 KiB and 64 KiB allocation units. Unknown formats use bounded copy.
const REFS_CLUSTER_SIZES = new Set([4096, 65536])

/** The local snapshot owner supplies and owns the protected staging file. */
export interface ReFsCloneBackend {
  /**
   * Clone aligned extents and copy the final partial cluster while holding a read-only source.
   * `unsupported` leaves the destination untouched. A failure after cloning starts can leave
   * partial staging data; the caller must discard it. The source is never written.
   * Synchronous native calls settle before cancellation is observed; no hard timeout is promised.
   * @param source - resolved source path; its final component must not be a reparse point.
   * @param destination - existing empty private file, with no open handles and exactly one link.
   * @param expectedBytes - safe nonnegative source size already admitted by the snapshot budget.
   * @param signal - cancellation checked before native work and between clone batches.
   * @param expectedVersion - provider's captured Node stat version, checked on the opened source.
   * @returns `cloned` for a complete synced copy, or `unsupported` for bounded-copy fallback.
   */
  clone(source: string, destination: string, expectedBytes: number, signal?: AbortSignal, expectedVersion?: FsVersion): Promise<'cloned' | 'unsupported'>
}

async function loadApi(): Promise<NativeApi> {
  const koffi = (await import('koffi')).default
  const library = koffi.load('kernel32.dll')
  return {
    createFile: library.func('void * __stdcall CreateFileW(const char16_t *path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)') as CreateFile,
    information: library.func('int __stdcall GetFileInformationByHandleEx(void *handle, int kind, void *output, uint32_t length)') as FileInfo,
    legacyInformation: library.func('int __stdcall GetFileInformationByHandle(void *handle, void *output)') as NativeApi['legacyInformation'],
    volume: library.func('int __stdcall GetVolumeInformationByHandleW(void *handle, void *name, uint32_t nameLength, void *serial, void *componentLength, void *flags, void *fsName, uint32_t fsNameLength)') as VolumeInfo,
    control: library.func('int __stdcall DeviceIoControl(void *handle, uint32_t code, const void *input, uint32_t inputLength, void *output, uint32_t outputLength, void *returned, void *overlapped)') as DeviceControl,
    pointer: library.func('int __stdcall SetFilePointerEx(void *handle, int64_t offset, void *result, uint32_t method)') as FilePointer,
    endOfFile: library.func('int __stdcall SetEndOfFile(void *handle)') as NativeApi['endOfFile'],
    read: library.func('int __stdcall ReadFile(void *handle, void *bytes, uint32_t length, void *transferred, void *overlapped)') as FileIo,
    write: library.func('int __stdcall WriteFile(void *handle, const void *bytes, uint32_t length, void *transferred, void *overlapped)') as FileIo,
    flush: library.func('int __stdcall FlushFileBuffers(void *handle)') as NativeApi['flush'],
    close: library.func('int __stdcall CloseHandle(void *handle)') as NativeApi['close'],
    lastError: library.func('uint32_t __stdcall GetLastError()') as NativeApi['lastError'],
  }
}

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new FsError('snapshot cloning aborted', 'FS_ABORTED', { cause: signal.reason })
}

function nativeFailure(operation: string, code: number): FsError {
  const cause = new Error(`${operation} failed with Win32 error ${code}`)
  const fsCode: FsErrorCode = code === 5 ? 'FS_PERMISSION_DENIED'
    : code === 2 || code === 3 ? 'FS_NOT_FOUND' : 'FS_IO_ERROR'
  return new FsError(`cannot clone snapshot: ${cause.message}`, fsCode, { cause })
}

function requireSuccess(api: NativeApi, success: number, operation: string): void {
  if (success === 0) throw nativeFailure(operation, api.lastError())
}

function openFile(api: NativeApi, path: string, write: boolean, handles: Handle[]): Handle {
  // Read sharing blocks concurrent write/delete handles for the whole capture.
  const handle = api.createFile(toNamespacedPath(path), write ? 0xc0000000 : 0x80000000,
    write ? 0 : 1, null, 3, 0x00200000, null)
  if (handle === null || handle === 0n || handle === -1n || handle === 0xffffffffn || handle === 0xffffffffffffffffn) {
    throw nativeFailure('CreateFileW', api.lastError())
  }
  handles.push(handle)
  return handle
}

function information(api: NativeApi, handle: Handle): { size: bigint; links: number; attributes: number; identity: Buffer } {
  const standard = Buffer.alloc(24)
  const attributes = Buffer.alloc(8)
  const identity = Buffer.alloc(24)
  requireSuccess(api, api.information(handle, 1, standard, standard.length), 'GetFileInformationByHandleEx(FileStandardInfo)')
  requireSuccess(api, api.information(handle, 9, attributes, attributes.length), 'GetFileInformationByHandleEx(FileAttributeTagInfo)')
  if (standard[21] !== 0 || (attributes.readUInt32LE(0) & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    throw new FsError('snapshot cloning requires regular files without reparse points', 'FS_NOT_REGULAR_FILE')
  }
  requireSuccess(api, api.information(handle, 18, identity, identity.length), 'GetFileInformationByHandleEx(FileIdInfo)')
  return { size: standard.readBigInt64LE(8), links: standard.readUInt32LE(16), attributes: attributes.readUInt32LE(0), identity }
}

function integrity(api: NativeApi, handle: Handle): Buffer | undefined {
  const output = Buffer.alloc(16)
  const returned = Buffer.alloc(4)
  if (api.control(handle, FSCTL_GET_INTEGRITY_INFORMATION, null, 0, output, output.length, returned, null) === 0) {
    const code = api.lastError()
    if (code === 1 || code === 50) return undefined
    throw nativeFailure('FSCTL_GET_INTEGRITY_INFORMATION', code)
  }
  if (returned.readUInt32LE(0) !== output.length) throw new FsError('invalid ReFS integrity information length', 'FS_IO_ERROR')
  return output
}

async function copyTail(api: NativeApi, source: Handle, destination: Handle, offset: number,
  length: number, signal: AbortSignal | undefined): Promise<void> {
  requireSuccess(api, api.pointer(source, BigInt(offset), null, 0), 'SetFilePointerEx(source)')
  requireSuccess(api, api.pointer(destination, BigInt(offset), null, 0), 'SetFilePointerEx(destination)')
  const buffer = Buffer.alloc(length)
  const transferred = Buffer.alloc(4)
  let remaining = length
  while (remaining > 0) {
    checkAbort(signal)
    requireSuccess(api, api.read(source, buffer, remaining, transferred, null), 'ReadFile')
    const read = transferred.readUInt32LE(0)
    if (read === 0 || read > remaining) throw new FsError('source changed or returned an invalid snapshot byte count', 'FS_IO_ERROR')
    let written = 0
    while (written < read) {
      requireSuccess(api, api.write(destination, buffer.subarray(written, read), read - written, transferred, null), 'WriteFile')
      const count = transferred.readUInt32LE(0)
      if (count === 0 || count > read - written) throw new FsError('invalid snapshot write byte count', 'FS_IO_ERROR')
      written += count
    }
    remaining -= read
    await setImmediate()
  }
}

async function clone(api: NativeApi, sourcePath: string, destinationPath: string, expectedBytes: number, signal: AbortSignal | undefined, handles: Handle[], expectedVersion: FsVersion | undefined): Promise<'cloned' | 'unsupported'> {
  const source = openFile(api, sourcePath, false, handles)
  const flags = Buffer.alloc(4)
  const fsName = Buffer.alloc(64)
  if (api.volume(source, null, 0, null, null, flags, fsName, 32) === 0) {
    const code = api.lastError()
    if (code === 1 || code === 50) return 'unsupported'
    throw nativeFailure('GetVolumeInformationByHandleW', code)
  }
  if (fsName.toString('utf16le').replace(/\0.*$/su, '') !== 'ReFS'
    || (flags.readUInt32LE(0) & FILE_SUPPORTS_BLOCK_REFCOUNTING) === 0) return 'unsupported'

  const sourceInfo = information(api, source)
  if (sourceInfo.size !== BigInt(expectedBytes)) throw new FsError('source size changed before snapshot cloning', 'FS_STALE_VERSION')
  assertWindowsSourceVersion(api, source, expectedVersion)
  if ((sourceInfo.attributes & FILE_ATTRIBUTE_SPARSE_FILE) !== 0) return 'unsupported'
  const sourceIntegrity = integrity(api, source)
  if (sourceIntegrity === undefined) return 'unsupported'
  const cluster = sourceIntegrity.readUInt32LE(12)
  if (!REFS_CLUSTER_SIZES.has(cluster) || expectedBytes < cluster) return 'unsupported'

  const destination = openFile(api, destinationPath, true, handles)
  const destinationInfo = information(api, destination)
  if (sourceInfo.identity.equals(destinationInfo.identity)) throw new FsError('snapshot destination refers to the source file', 'FS_SAME_TARGET')
  if (destinationInfo.size !== 0n) throw new FsError('snapshot destination must be empty', 'FS_ALREADY_EXISTS')
  if (destinationInfo.links !== 1) throw new FsError('snapshot destination must have exactly one file link', 'FS_IO_ERROR')
  if (!sourceInfo.identity.subarray(0, 8).equals(destinationInfo.identity.subarray(0, 8))) return 'unsupported'
  const destinationIntegrity = integrity(api, destination)
  if (destinationIntegrity === undefined || sourceIntegrity.readUInt16LE(0) !== destinationIntegrity.readUInt16LE(0)
    || sourceIntegrity.readUInt32LE(4) !== destinationIntegrity.readUInt32LE(4)
    || cluster !== destinationIntegrity.readUInt32LE(12)) return 'unsupported'

  checkAbort(signal)
  requireSuccess(api, api.pointer(destination, BigInt(expectedBytes), null, 0), 'SetFilePointerEx(destination size)')
  requireSuccess(api, api.endOfFile(destination), 'SetEndOfFile')
  const prefix = Math.floor(expectedBytes / cluster) * cluster
  const maximum = Math.floor(0xffffffff / cluster) * cluster
  for (let offset = 0; offset < prefix;) {
    checkAbort(signal)
    const length = Math.min(maximum, prefix - offset)
    const input = Buffer.alloc(32)
    input.writeBigUInt64LE(source, 0)
    input.writeBigInt64LE(BigInt(offset), 8)
    input.writeBigInt64LE(BigInt(offset), 16)
    input.writeBigInt64LE(BigInt(length), 24)
    requireSuccess(api, api.control(destination, FSCTL_DUPLICATE_EXTENTS_TO_FILE, input, input.length,
      null, 0, Buffer.alloc(4), null), 'FSCTL_DUPLICATE_EXTENTS_TO_FILE')
    offset += length
    await setImmediate()
  }
  if (prefix < expectedBytes) await copyTail(api, source, destination, prefix, expectedBytes - prefix, signal)
  checkAbort(signal)
  requireSuccess(api, api.flush(destination), 'FlushFileBuffers')
  return 'cloned'
}

/**
 * Create a lazy Windows backend owned by one local snapshot service.
 * @returns a backend that never imports Koffi until its first Windows clone request.
 */
export function createReFsCloneBackend(): ReFsCloneBackend {
  let pending: Promise<NativeApi> | undefined
  return {
    async clone(source, destination, expectedBytes, signal, expectedVersion) {
      checkAbort(signal)
      let api: NativeApi
      try { api = await (pending ??= loadApi()) } catch (error) {
        throw new FsError('cannot load the Windows snapshot backend', 'FS_IO_ERROR', { cause: error })
      }
      checkAbort(signal)
      const handles: Handle[] = []
      let outcome: { ok: true; value: 'cloned' | 'unsupported' } | { ok: false; error: unknown }
      try {
        outcome = { ok: true, value: await clone(api, source, destination, expectedBytes, signal, handles, expectedVersion) }
      } catch (error) {
        outcome = {
          ok: false,
          error: error instanceof FsError ? error : new FsError('snapshot native operation failed', 'FS_IO_ERROR', { cause: error }),
        }
      }
      const cleanup: FsError[] = []
      for (const handle of handles.reverse()) {
        try {
          if (api.close(handle) === 0) cleanup.push(nativeFailure('CloseHandle', api.lastError()))
        } catch (error) {
          cleanup.push(new FsError('snapshot handle close failed', 'FS_IO_ERROR', { cause: error }))
        }
      }
      if (cleanup.length > 0) throw new FsError('snapshot handles could not all be closed', 'FS_IO_ERROR', {
        cause: new AggregateError(outcome.ok ? cleanup : [outcome.error, ...cleanup]),
      })
      if (!outcome.ok) throw outcome.error
      return outcome.value
    },
  }
}
