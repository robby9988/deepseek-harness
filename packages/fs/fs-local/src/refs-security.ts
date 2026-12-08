/** Handle-bound Windows DACL protection for private snapshots and restored staging files. */

import { toNamespacedPath } from 'node:path'
import { FsError, type FsVersion } from '@deepseek-ai/dsh-fs'
import { assertWindowsSourceVersion } from './refs-version.ts'

type Pointer = bigint
type Descriptor = Buffer | Pointer
type CreateFile = (path: string, access: number, share: number, security: null,
  disposition: number, flags: number, template: null) => Pointer | null
type TokenInformation = (token: Pointer, kind: number, buffer: Buffer | null, length: number, needed: Buffer) => number
type DescriptorDacl = (descriptor: Descriptor, present: Buffer, dacl: Buffer, defaulted: Buffer) => number
type SetSecurity = (handle: Pointer, type: number, information: number, owner: null,
  group: null, dacl: Pointer | null, sacl: null) => number

interface NativeSecurity {
  pointerBytes: number
  currentProcess: () => Pointer
  openToken: (process: Pointer, access: number, output: Buffer) => number
  tokenInformation: TokenInformation
  sidString: (sid: Pointer, output: Buffer) => number
  decodeWide: (pointer: Pointer) => unknown
  descriptor: (sddl: string, revision: number, output: Buffer, length: null) => number
  dacl: DescriptorDacl
  createFile: CreateFile
  information: (handle: Pointer, kind: number, output: Buffer, length: number) => number
  legacyInformation: (handle: Pointer, output: Buffer) => number
  readSecurity: (handle: Pointer, type: number, information: number, owner: null,
    group: null, dacl: null, sacl: null, descriptor: Buffer) => number
  descriptorLength: (descriptor: Pointer) => number
  copyDescriptor: (descriptor: Pointer, length: number) => Buffer
  setSecurity: SetSecurity
  close: (handle: Pointer) => number
  free: (pointer: Pointer) => Pointer | null
  lastError: () => number
}

/** Operations used only by the local snapshot owner, never by a model-facing file path. */
export interface ReFsSecurityBackend {
  /**
   * Capture the admitted file's effective DACL through a version-checked source handle.
   * @param path - source path whose final component is a regular file.
   * @param expectedVersion - provider version used for the bytes captured alongside this DACL.
   * @returns owned self-relative descriptor bytes, retained only in checkpoint memory.
   */
  readDacl(path: string, expectedVersion: FsVersion): Promise<Uint8Array>
  /**
   * Restrict a newly created empty snapshot directory to the host token user and SYSTEM.
   * Its children inherit that DACL; do not install the source file's DACL on a backup.
   * @param path - newly created directory with no reparse point at its final component.
   */
  protectDirectory(path: string): Promise<void>
  /**
   * Install the captured effective DACL on a restored private staging file.
   * The DACL is protected from staging-parent inheritance; inheritance flags may differ.
   * @param path - existing staging file, closed by the snapshot copier.
   * @param descriptor - self-relative descriptor previously returned by readFileDaclWin32.
   */
  restoreDacl(path: string, descriptor: Uint8Array): Promise<void>
}

async function loadSecurity(): Promise<NativeSecurity> {
  const koffi = (await import('koffi')).default
  const kernel = koffi.load('kernel32.dll')
  const security = koffi.load('advapi32.dll')
  return {
    pointerBytes: koffi.sizeof('void *'),
    currentProcess: kernel.func('void * __stdcall GetCurrentProcess()') as NativeSecurity['currentProcess'],
    openToken: security.func('int __stdcall OpenProcessToken(void *process, uint32_t access, void *output)') as NativeSecurity['openToken'],
    tokenInformation: security.func('int __stdcall GetTokenInformation(void *token, int kind, void *buffer, uint32_t length, void *needed)') as TokenInformation,
    sidString: security.func('int __stdcall ConvertSidToStringSidW(void *sid, void *output)') as NativeSecurity['sidString'],
    decodeWide: pointer => koffi.decode.string16(pointer),
    descriptor: security.func('int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(const char16_t *sddl, uint32_t revision, void *output, void *length)') as NativeSecurity['descriptor'],
    dacl: security.func('int __stdcall GetSecurityDescriptorDacl(const void *descriptor, void *present, void *dacl, void *defaulted)') as DescriptorDacl,
    createFile: kernel.func('void * __stdcall CreateFileW(const char16_t *path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)') as CreateFile,
    information: kernel.func('int __stdcall GetFileInformationByHandleEx(void *handle, int kind, void *output, uint32_t length)') as NativeSecurity['information'],
    legacyInformation: kernel.func('int __stdcall GetFileInformationByHandle(void *handle, void *output)') as NativeSecurity['legacyInformation'],
    readSecurity: security.func('uint32_t __stdcall GetSecurityInfo(void *handle, int type, uint32_t information, void *owner, void *group, void *dacl, void *sacl, void *descriptor)') as NativeSecurity['readSecurity'],
    descriptorLength: security.func('uint32_t __stdcall GetSecurityDescriptorLength(const void *descriptor)') as NativeSecurity['descriptorLength'],
    copyDescriptor: (descriptor, length) => Buffer.from(new Uint8Array(koffi.view(descriptor, length))),
    setSecurity: security.func('uint32_t __stdcall SetSecurityInfo(void *handle, int type, uint32_t information, void *owner, void *group, void *dacl, void *sacl)') as SetSecurity,
    close: kernel.func('int __stdcall CloseHandle(void *handle)') as NativeSecurity['close'],
    free: kernel.func('void * __stdcall LocalFree(void *pointer)') as NativeSecurity['free'],
    lastError: kernel.func('uint32_t __stdcall GetLastError()') as NativeSecurity['lastError'],
  }
}

function securityFailure(operation: string, code: number): FsError {
  const cause = new Error(`${operation} failed with Win32 error ${code}`)
  return new FsError(`cannot secure snapshot: ${cause.message}`, code === 5 ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR', { cause })
}

function requireResult(api: NativeSecurity, result: number, operation: string): void {
  if (result === 0) throw securityFailure(operation, api.lastError())
}

function pointerAt(api: NativeSecurity, buffer: Buffer): Pointer {
  if (api.pointerBytes === 4) return BigInt(buffer.readUInt32LE())
  if (api.pointerBytes === 8) return buffer.readBigUInt64LE()
  throw new FsError('unsupported Windows pointer width', 'FS_IO_ERROR')
}

function closeOwned(api: NativeSecurity, handle: Pointer, cleanup: (() => void)[]): void {
  cleanup.push(() => { requireResult(api, api.close(handle), 'CloseHandle') })
}

function localAllocation(api: NativeSecurity, buffer: Buffer, cleanup: (() => void)[]): Pointer {
  const pointer = pointerAt(api, buffer)
  if (pointer === 0n) throw new FsError('Windows security API returned a null allocation', 'FS_IO_ERROR')
  cleanup.push(() => {
    const result = api.free(pointer)
    if (result !== null && result !== 0n) throw securityFailure('LocalFree', api.lastError())
  })
  return pointer
}

function privateDescriptor(api: NativeSecurity, cleanup: (() => void)[]): Pointer {
  const output = Buffer.alloc(api.pointerBytes)
  requireResult(api, api.openToken(api.currentProcess(), 8, output), 'OpenProcessToken')
  const token = pointerAt(api, output)
  if (token === 0n) throw new FsError('Windows security API returned a null token', 'FS_IO_ERROR')
  closeOwned(api, token, cleanup)
  const needed = Buffer.alloc(4)
  const probe = api.tokenInformation(token, 1, null, 0, needed)
  if (probe !== 0 || api.lastError() !== 122) throw securityFailure('GetTokenInformation(size)', api.lastError())
  const bytes = needed.readUInt32LE()
  // TOKEN_USER is a SID_AND_ATTRIBUTES and one SID; cap malformed native lengths.
  if (bytes < api.pointerBytes + 4 || bytes > 65536) throw new FsError('invalid Windows token-user information size', 'FS_IO_ERROR')
  const tokenUser = Buffer.alloc(bytes)
  requireResult(api, api.tokenInformation(token, 1, tokenUser, bytes, needed), 'GetTokenInformation(TokenUser)')
  requireResult(api, api.sidString(pointerAt(api, tokenUser), output), 'ConvertSidToStringSidW')
  const stringPointer = localAllocation(api, output, cleanup)
  const sid = api.decodeWide(stringPointer)
  if (typeof sid !== 'string' || !/^S-1-(?:\d+-)*\d+$/u.test(sid)) throw new FsError('invalid Windows token-user SID', 'FS_IO_ERROR')
  requireResult(api, api.descriptor(`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;${sid})`, 1, output, null), 'ConvertStringSecurityDescriptorToSecurityDescriptorW')
  return localAllocation(api, output, cleanup)
}

function openTarget(api: NativeSecurity, path: string, directory: boolean, write: boolean, cleanup: (() => void)[]): Pointer {
  // A non-delete-shared handle prevents replacement while the DACL is installed.
  const readAccess = 0x00020080 // READ_CONTROL | FILE_READ_ATTRIBUTES
  const access = write ? readAccess | 0x00040000 : readAccess // WRITE_DAC
  const handle = api.createFile(toNamespacedPath(path), access, write ? 3 : 1, null, 3, 0x02200000, null)
  if (handle === null || handle === 0n || handle === -1n || handle === 0xffffffffn || handle === 0xffffffffffffffffn) {
    throw securityFailure('CreateFileW', api.lastError())
  }
  closeOwned(api, handle, cleanup)
  const attributes = Buffer.alloc(8)
  requireResult(api, api.information(handle, 9, attributes, attributes.length), 'GetFileInformationByHandleEx(FileAttributeTagInfo)')
  const flags = attributes.readUInt32LE()
  if ((flags & 0x400) !== 0 || Boolean(flags & 0x10) !== directory) {
    throw new FsError('snapshot security target has an unexpected file type or reparse point', 'FS_NOT_REGULAR_FILE')
  }
  return handle
}

function applyDacl(api: NativeSecurity, path: string, descriptor: Descriptor, directory: boolean, cleanup: (() => void)[]): void {
  const handle = openTarget(api, path, directory, true, cleanup)
  const present = Buffer.alloc(4)
  const dacl = Buffer.alloc(api.pointerBytes)
  requireResult(api, api.dacl(descriptor, present, dacl, Buffer.alloc(4)), 'GetSecurityDescriptorDacl')
  const pointer = pointerAt(api, dacl)
  if (directory && (present.readUInt32LE() === 0 || pointer === 0n)) throw new FsError('private snapshot directory requires an explicit DACL', 'FS_IO_ERROR')
  const error = api.setSecurity(handle, 1, 0x80000004, null, null, pointer === 0n ? null : pointer, null)
  if (error !== 0) throw securityFailure('SetSecurityInfo', error)
}

function readDacl(api: NativeSecurity, path: string, expected: FsVersion, cleanup: (() => void)[]): Buffer {
  const handle = openTarget(api, path, false, false, cleanup)
  assertWindowsSourceVersion(api, handle, expected)
  const output = Buffer.alloc(api.pointerBytes)
  const error = api.readSecurity(handle, 1, 4, null, null, null, null, output)
  if (error !== 0) throw securityFailure('GetSecurityInfo', error)
  const descriptor = localAllocation(api, output, cleanup)
  const length = api.descriptorLength(descriptor)
  if (length < 20 || length > 1024 * 1024) throw new FsError('invalid Windows security descriptor length', 'FS_IO_ERROR')
  // GetSecurityInfo returns a self-relative descriptor. Copy before LocalFree;
  // no raw native pointer or original ACL is installed on the private backup.
  const bytes = api.copyDescriptor(descriptor, length)
  assertWindowsSourceVersion(api, handle, expected)
  return bytes
}

/**
 * Create instance-owned Windows security operations; no native library loads on other platforms.
 * @returns methods for private directory protection and effective DACL restoration.
 */
export function createReFsSecurityBackend(): ReFsSecurityBackend {
  let pending: Promise<NativeSecurity> | undefined
  async function execute<T>(operation: (api: NativeSecurity, cleanup: (() => void)[]) => T): Promise<T> {
    let api: NativeSecurity
    try { api = await (pending ??= loadSecurity()) } catch (error) {
      throw new FsError('cannot load the Windows snapshot security backend', 'FS_IO_ERROR', { cause: error })
    }
    const cleanup: (() => void)[] = []
    let outcome: { ok: true; value: T } | { ok: false; error: FsError }
    try { outcome = { ok: true, value: operation(api, cleanup) } } catch (error) {
      outcome = { ok: false, error: error instanceof FsError ? error : new FsError('snapshot security operation failed', 'FS_IO_ERROR', { cause: error }) }
    }
    const errors: FsError[] = []
    for (const release of cleanup.reverse()) {
      try { release() } catch (error) {
        errors.push(error instanceof FsError ? error : new FsError('snapshot security resource release failed', 'FS_IO_ERROR', { cause: error }))
      }
    }
    if (errors.length > 0) throw new FsError('snapshot security resources could not all be released', 'FS_IO_ERROR', {
      cause: new AggregateError(outcome.ok ? errors : [outcome.error, ...errors]),
    })
    if (!outcome.ok) throw outcome.error
    return outcome.value
  }
  return {
    readDacl: (path, expectedVersion) => execute((api, cleanup) => readDacl(api, path, expectedVersion, cleanup)),
    protectDirectory: path => execute((api, cleanup) => { applyDacl(api, path, privateDescriptor(api, cleanup), true, cleanup) }),
    restoreDacl: (path, descriptor) => execute((api, cleanup) => { applyDacl(api, path, Buffer.from(descriptor), false, cleanup) }),
  }
}
