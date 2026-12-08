/** Windows ProjectedFSLib adapter. Registered callbacks outlive every native request. */
import { randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { toNamespacedPath, win32 } from 'node:path'
import { ProjfsError } from './error.ts'
import { PROJFS_RESULT } from './projection.ts'
import type { ProjectedEntry, ProjectionCallbacks, ProjectionNames } from './projection.ts'

/** One active native mount, stopped before callback slots or directory pins are released. */
export interface ProjectionMount {
  /** Stop native callbacks and release resources; cached placeholders are retained on disk. */
  dispose(): Promise<void>
}

/** Native boundary substituted by cross-platform lifecycle tests. */
export interface ProjfsNative {
  /** Native Windows collation and wildcard functions. */
  names: ProjectionNames
  /** Create a fresh mount directory, pin its ancestors, and start a virtualization instance. */
  start(root: string, callbacks: ProjectionCallbacks): Promise<ProjectionMount>
}

interface CallbackData {
  Size: number
  Flags: number
  NamespaceVirtualizationContext: bigint
  CommandId: number
  FileId: Uint8Array
  DataStreamId: Uint8Array
  FilePathName: string
  VersionInfo: bigint | null
}

function checkResult(result: number, operation: string): void {
  if (result >= 0) return
  throw new ProjfsError(`${operation} failed (HRESULT 0x${(result >>> 0).toString(16)})`, 'PROJFS_NATIVE_FAILURE')
}

/**
 * Load the optional Windows component without installing or enabling it.
 * @param platform - native-boundary test override; production callers omit it.
 * @returns an instance-owned native adapter, or a typed unavailable error before any mount mutation.
 */
export async function loadProjfsNative(platform: NodeJS.Platform = process.platform): Promise<ProjfsNative> {
  if (platform !== 'win32') throw new ProjfsError('ProjFS requires Windows with the Projected File System optional feature enabled', 'PROJFS_UNAVAILABLE')
  let koffi: typeof import('koffi').default
  let library: import('koffi').LibraryHandle
  let kernel: import('koffi').LibraryHandle
  try {
    koffi = (await import('koffi')).default
    if (koffi.sizeof('void *') !== 8) throw new Error('ProjFS adapter supports x64 and arm64 Windows only')
    kernel = koffi.load('kernel32.dll')
    const getSystemDirectory = kernel.func('uint32_t __stdcall GetSystemDirectoryW(void *buffer, uint32_t size)')
    const directory = Buffer.alloc(32768 * 2)
    const length = getSystemDirectory(directory, 32768) as number
    if (length === 0 || length >= 32768) throw new Error('Cannot resolve the Windows system directory')
    library = koffi.load(win32.join(directory.subarray(0, length * 2).toString('utf16le'), 'ProjectedFSLib.dll'))
  } catch (cause) {
    throw new ProjfsError('ProjFS is unavailable; enable Windows Projected File System explicitly before enabling this plugin', 'PROJFS_UNAVAILABLE', { cause })
  }
  const basic = koffi.struct({ IsDirectory: 'uint8_t', FileSize: 'int64_t', CreationTime: 'int64_t',
    LastAccessTime: 'int64_t', LastWriteTime: 'int64_t', ChangeTime: 'int64_t', FileAttributes: 'uint32_t' })
  const sizes = koffi.struct({ Size: 'uint32_t', Offset: 'uint32_t' })
  const version = koffi.struct({ ProviderID: koffi.array('uint8_t', 128), ContentID: koffi.array('uint8_t', 128) })
  const placeholder = koffi.struct({ FileBasicInfo: basic, EaInformation: sizes, SecurityInformation: sizes,
    StreamsInformation: sizes, VersionInfo: version, VariableData: koffi.array('uint8_t', 1) })
  const callbackData = koffi.struct({ Size: 'uint32_t', Flags: 'uint32_t', NamespaceVirtualizationContext: 'void *', CommandId: 'int32_t',
    FileId: koffi.array('uint8_t', 16), DataStreamId: koffi.array('uint8_t', 16), FilePathName: 'str16', VersionInfo: 'void *',
    TriggeringProcessId: 'uint32_t', TriggeringProcessImageFileName: 'void *', InstanceContext: 'void *' })
  const table = koffi.struct({ StartDirectoryEnumerationCallback: 'void *', EndDirectoryEnumerationCallback: 'void *',
    GetDirectoryEnumerationCallback: 'void *', GetPlaceholderInfoCallback: 'void *', GetFileDataCallback: 'void *',
    QueryFileNameCallback: 'void *', NotificationCallback: 'void *', CancelCommandCallback: 'void *' })
  const mapping = koffi.struct({ NotificationBitMask: 'uint32_t', NotificationRoot: 'str16' })
  const options = koffi.struct({ Flags: 'uint32_t', PoolThreadCount: 'uint32_t', ConcurrentThreadCount: 'uint32_t',
    NotificationMappings: koffi.pointer(mapping), NotificationMappingsCount: 'uint32_t' })
  const compare = library.func('int __stdcall PrjFileNameCompare(const char16_t *left, const char16_t *right)')
  const match = library.func('uint8_t __stdcall PrjFileNameMatch(const char16_t *name, const char16_t *pattern)')
  const mark = library.func('int32_t __stdcall PrjMarkDirectoryAsPlaceholder(const char16_t *root, const char16_t *target, void *version, void *instanceId)')
  const start = library.func('__stdcall', 'PrjStartVirtualizing', 'int32_t', ['str16', koffi.pointer(table), 'void *', koffi.pointer(options), 'void *'])
  const stop = library.func('void __stdcall PrjStopVirtualizing(void *context)')
  const fill = library.func('__stdcall', 'PrjFillDirEntryBuffer', 'int32_t', ['str16', koffi.pointer(basic), 'void *'])
  const publish = library.func('__stdcall', 'PrjWritePlaceholderInfo', 'int32_t', ['void *', 'str16', koffi.pointer(placeholder), 'uint32_t'])
  const allocate = library.func('void * __stdcall PrjAllocateAlignedBuffer(void *context, size_t size)')
  const free = library.func('void __stdcall PrjFreeAlignedBuffer(void *buffer)')
  const write = library.func('int32_t __stdcall PrjWriteFileData(void *context, void *streamId, void *buffer, uint64_t offset, uint32_t length)')
  const createFile = kernel.func('void * __stdcall CreateFileW(const char16_t *path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)')
  const info = kernel.func('int __stdcall GetFileInformationByHandleEx(void *handle, int kind, void *output, uint32_t size)')
  const volume = kernel.func('int __stdcall GetVolumeInformationByHandleW(void *handle, void *name, uint32_t nameLength, void *serial, void *maxComponent, void *flags, void *fsName, uint32_t fsNameLength)')
  const mkdir = kernel.func('int __stdcall CreateDirectoryW(const char16_t *path, void *security)')
  const rmdir = kernel.func('int __stdcall RemoveDirectoryW(const char16_t *path)')
  const close = kernel.func('int __stdcall CloseHandle(void *handle)')
  const lastError = kernel.func('uint32_t __stdcall GetLastError()')
  const requireWin32 = (result: number, operation: string): void => {
    if (result === 0) throw new ProjfsError(`${operation} failed (Win32 ${String(lastError())})`, 'PROJFS_NATIVE_FAILURE')
  }
  const decode = (pointer: bigint): CallbackData => {
    const size = koffi.decode(pointer, 'uint32_t') as number
    if (size < koffi.sizeof(callbackData)) throw new ProjfsError('ProjFS callback structure is too short', 'PROJFS_NATIVE_FAILURE')
    return koffi.decode(pointer, callbackData) as CallbackData
  }
  const basicInfo = (entry: ProjectedEntry) => ({ IsDirectory: entry.directory ? 1 : 0, FileSize: BigInt(entry.bytes?.length ?? 0),
    CreationTime: 0n, LastAccessTime: 0n, LastWriteTime: 0n, ChangeTime: 0n, FileAttributes: entry.directory ? 0x11 : 0x1 })
  return {
    names: { compare: (left, right) => compare(left, right) as number, matches: (name, pattern) => match(name, pattern) !== 0 },
    async start(root, callbacks) {
      const pins: bigint[] = []
      const registered: bigint[] = []
      let created = false
      let context: bigint | undefined
      const unregister = (): void => { for (const callback of registered.splice(0)) koffi.unregister(callback) }
      const releasePins = (): void => {
        const failures: unknown[] = []
        for (const handle of pins.splice(0).reverse()) {
          try { requireWin32(close(handle) as number, 'CloseHandle(ProjFS directory)') } catch (error) { failures.push(error) }
        }
        if (failures.length > 0) throw new ProjfsError('ProjFS directory handle cleanup failed', 'PROJFS_NATIVE_FAILURE', { cause: new AggregateError(failures) })
      }
      const pin = (path: string): bigint => {
        // Deny delete-sharing for every ancestor while the instance uses path-based ProjFS APIs.
        const handle = createFile(toNamespacedPath(path), 0x80, 3, null, 3, 0x02200000, null) as bigint | null
        if (handle === null || handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) {
          requireWin32(0, 'CreateFileW(ProjFS directory)')
          throw new ProjfsError('Invalid ProjFS directory handle', 'PROJFS_NATIVE_FAILURE')
        }
        pins.push(handle)
        const attributes = Buffer.alloc(8)
        requireWin32(info(handle, 9, attributes, attributes.length) as number, 'GetFileInformationByHandleEx(ProjFS directory)')
        const bits = attributes.readUInt32LE()
        if ((bits & 0x10) === 0 || (bits & 0x400) !== 0) throw new ProjfsError('ProjFS mount ancestors must be real directories without reparse points', 'PROJFS_CONFIGURATION')
        return handle
      }
      const register = (parameters: string[], callback: (...args: never[]) => number): bigint => {
        // Catch at the ABI boundary: Koffi otherwise turns a JS exception into S_OK (zero).
        const guarded = (...args: never[]): number => {
          try { return callback(...args) } catch { return PROJFS_RESULT.invalid }
        }
        const pointer = koffi.register(guarded, koffi.pointer(koffi.proto('__stdcall', 'int32_t', parameters)))
        registered.push(pointer)
        return pointer
      }
      const guid = (pointer: bigint): string => Buffer.from(koffi.view(pointer, 16)).toString('hex')
      const stopInstance = async (): Promise<void> => {
        if (context === undefined) return
        const current = context
        // Stop can wait for callbacks dispatched to JS: never block the event loop here.
        await new Promise<void>((resolve, reject) => {
          stop.async(current, (error: unknown) => {
            if (error) reject(new ProjfsError('PrjStopVirtualizing failed', 'PROJFS_NATIVE_FAILURE', { cause: error }))
            else resolve()
          })
        })
        context = undefined
      }
      try {
        const normalized = win32.normalize(root)
        if (!/^[A-Za-z]:\\/.test(normalized) || normalized.length <= 3 || normalized.length > 240
          || /[\u0000-\u001f<>"|?*]/.test(normalized) || normalized.slice(2).includes(':')
          || normalized.split('\\').slice(1).some(part => part === '' || /[. ]$/.test(part))) {
          throw new ProjfsError('ProjFS mountRoot must be a fresh absolute local directory path of at most 240 characters', 'PROJFS_CONFIGURATION')
        }
        const segments = normalized.slice(3).split('\\')
        let ancestor = normalized.slice(0, 3)
        pin(ancestor)
        for (const segment of segments.slice(0, -1)) { ancestor = win32.join(ancestor, segment); pin(ancestor) }
        requireWin32(mkdir(toNamespacedPath(normalized), null) as number, 'CreateDirectoryW(fresh ProjFS root)')
        created = true
        const rootHandle = pin(normalized)
        if ((await readdir(normalized)).length !== 0) throw new ProjfsError('The fresh ProjFS root was populated before mounting', 'PROJFS_CONFIGURATION')
        const fsName = Buffer.alloc(64)
        requireWin32(volume(rootHandle, null, 0, null, null, null, fsName, 32) as number, 'GetVolumeInformationByHandleW(ProjFS)')
        if (fsName.toString('utf16le').replace(/\0.*$/su, '') !== 'NTFS') throw new ProjfsError('ProjFS projection requires an NTFS mount volume', 'PROJFS_UNAVAILABLE')
        const callbackTable = {
          StartDirectoryEnumerationCallback: register(['void *', 'void *'], (data: bigint, id: bigint) => callbacks.start(decode(data).FilePathName, guid(id))),
          EndDirectoryEnumerationCallback: register(['void *', 'void *'], (_data: bigint, id: bigint) => callbacks.end(guid(id))),
          GetDirectoryEnumerationCallback: register(['void *', 'void *', 'str16', 'void *'], (data: bigint, id: bigint, expression: string | null, buffer: bigint) => {
            const request = decode(data)
            return callbacks.enumerate(request.FilePathName, guid(id), expression, request.Flags,
              entry => fill(entry.name, basicInfo(entry), buffer) as number)
          }),
          GetPlaceholderInfoCallback: register(['void *'], (data: bigint) => {
            const request = decode(data)
            return callbacks.placeholder(request.FilePathName, (entry) => {
              const content = Buffer.alloc(128)
              entry.digest.copy(content)
              const provider = Buffer.alloc(128)
              provider.write('deepseek-harness-projfs-v1', 'ascii')
              return publish(request.NamespaceVirtualizationContext, entry.path, {
                FileBasicInfo: basicInfo(entry), EaInformation: { Size: 0, Offset: 0 }, SecurityInformation: { Size: 0, Offset: 0 },
                StreamsInformation: { Size: 0, Offset: 0 }, VersionInfo: { ProviderID: provider, ContentID: content }, VariableData: [0],
              }, koffi.sizeof(placeholder)) as number
            })
          }),
          GetFileDataCallback: register(['void *', 'uint64_t', 'uint32_t'], (data: bigint, offset: bigint | number, length: number) => {
            const request = decode(data)
            const expected = request.VersionInfo === null ? undefined : Buffer.from(koffi.view(request.VersionInfo + 128n, 32))
            return callbacks.data(request.FilePathName, BigInt(offset), length, expected, (bytes) => {
              // Whole-file hydration starts at zero and ends at EOF, satisfying every sector alignment.
              const buffer = allocate(request.NamespaceVirtualizationContext, bytes.length) as bigint | null
              if (buffer === null || buffer === 0n) return PROJFS_RESULT.outOfMemory
              try {
                bytes.copy(Buffer.from(koffi.view(buffer, bytes.length)))
                return write(request.NamespaceVirtualizationContext, Buffer.from(request.DataStreamId), buffer, 0n, bytes.length) as number
              } finally { free(buffer) }
            })
          }),
          QueryFileNameCallback: register(['void *'], (data: bigint) => callbacks.query(decode(data).FilePathName)),
          NotificationCallback: register(['void *', 'uint8_t', 'uint32_t', 'str16', 'void *'], (_data: bigint, _directory: number, kind: number) => callbacks.notify(kind)),
          CancelCommandCallback: null,
        }
        checkResult(mark(normalized, null, null, randomBytes(16)) as number, 'PrjMarkDirectoryAsPlaceholder')
        const output = Buffer.alloc(8)
        const status = await new Promise<number>((resolve, reject) => {
          start.async(normalized, callbackTable, null, {
            Flags: 0, PoolThreadCount: 2, ConcurrentThreadCount: 1,
            NotificationMappings: [{ NotificationBitMask: 0x1070, NotificationRoot: '' }], NotificationMappingsCount: 1,
          }, output, (error: unknown, value: number) => {
            if (error) reject(new ProjfsError('PrjStartVirtualizing failed', 'PROJFS_NATIVE_FAILURE', { cause: error }))
            else resolve(value)
          })
        })
        checkResult(status, 'PrjStartVirtualizing')
        const allocated = output.readBigUInt64LE()
        if (allocated === 0n) throw new ProjfsError('ProjFS returned an invalid namespace handle', 'PROJFS_NATIVE_FAILURE')
        context = allocated
      } catch (error) {
        callbacks.close()
        const failures: unknown[] = [error]
        // A failed stop keeps callback slots and pins alive to avoid native use-after-free.
        try { await stopInstance() } catch (stopError) { throw new ProjfsError('ProjFS startup and native stop failed; resources remain pinned', 'PROJFS_NATIVE_FAILURE', { cause: new AggregateError([error, stopError]) }) }
        try { unregister() } catch (cleanup) { failures.push(cleanup) }
        try { releasePins() } catch (cleanup) { failures.push(cleanup) }
        if (created) {
          try { requireWin32(rmdir(toNamespacedPath(root)) as number, 'RemoveDirectoryW(failed ProjFS root)') } catch (cleanup) { failures.push(cleanup) }
        }
        if (failures.length === 1) throw error
        throw new ProjfsError('ProjFS startup or cleanup failed', 'PROJFS_NATIVE_FAILURE', { cause: new AggregateError(failures) })
      }
      let disposed: Promise<void> | undefined
      return { dispose() {
        return disposed ??= (async () => {
          callbacks.close()
          await stopInstance()
          const failures: unknown[] = []
          try { unregister() } catch (error) { failures.push(error) }
          try { releasePins() } catch (error) { failures.push(error) }
          if (failures.length > 0) throw new ProjfsError('ProjFS shutdown cleanup failed', 'PROJFS_NATIVE_FAILURE', { cause: new AggregateError(failures) })
        })()
      } }
    },
  }
}
