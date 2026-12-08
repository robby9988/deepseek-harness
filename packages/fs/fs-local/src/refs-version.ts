/** Match a held Windows file handle to the provider's Node bigint stat version. */

import { FsError, type FsVersion } from '@deepseek-ai/dsh-fs'

/** Narrow synchronous Win32 metadata boundary shared by clone and DACL capture. */
export interface WindowsVersionApi {
  information: (handle: bigint, kind: number, output: Buffer, length: number) => number
  legacyInformation: (handle: bigint, output: Buffer) => number
  lastError: () => number
}

/**
 * Reject an opened source whose identity or freshness differs from the admitted file.
 * @param api - bindings owned by the caller's backend instance.
 * @param source - held source handle, opened without write/delete sharing.
 * @param expected - provider stat version; undefined supports standalone backend callers.
 */
export function assertWindowsSourceVersion(api: WindowsVersionApi, source: bigint, expected: FsVersion | undefined): void {
  if (expected === undefined) return
  const requireSuccess = (result: number, operation: string) => {
    if (result !== 0) return
    const code = api.lastError()
    throw new FsError(`cannot verify snapshot source: ${operation} failed with Win32 error ${code}`,
      code === 5 ? 'FS_PERMISSION_DENIED' : 'FS_IO_ERROR')
  }
  const file = Buffer.alloc(52)
  const basic = Buffer.alloc(40)
  const standard = Buffer.alloc(24)
  requireSuccess(api.legacyInformation(source, file), 'GetFileInformationByHandle')
  requireSuccess(api.information(source, 0, basic, basic.length), 'GetFileInformationByHandleEx(FileBasicInfo)')
  requireSuccess(api.information(source, 1, standard, standard.length), 'GetFileInformationByHandleEx(FileStandardInfo)')
  // Node 24/26 libuv uses the low 32-bit volume serial, 64-bit file index,
  // LastWriteTime and ChangeTime. Clone separately checks 128-bit FileIdInfo:
  // this legacy index alone is not a unique ReFS identity.
  const index = (BigInt(file.readUInt32LE(44)) << 32n) | BigInt(file.readUInt32LE(48))
  const epoch = 116444736000000000n
  const modified = (basic.readBigInt64LE(16) - epoch) * 100n
  const changed = (basic.readBigInt64LE(24) - epoch) * 100n
  const actual = `${file.readUInt32LE(28)}:${index}:${standard.readBigInt64LE(8)}:${modified}:${changed}`
  if (actual !== expected) throw new FsError('source identity or version changed before snapshot capture', 'FS_STALE_VERSION')
}
