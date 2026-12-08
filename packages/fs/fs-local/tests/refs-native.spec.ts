/** Opt-in real Windows/ReFS validation. Linux mocks do not validate these native contracts. */

import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FsVersion } from '@deepseek-ai/dsh-fs'
import { createReFsCloneBackend } from '../src/refs-clone.ts'
import { createReFsSecurityBackend } from '../src/refs-security.ts'
import { readFileDaclWin32 } from '../src/win32.ts'

async function daclString(path: string): Promise<string> {
  const descriptor = await readFileDaclWin32(path)
  const koffi = (await import('koffi')).default
  const security = koffi.load('advapi32.dll')
  const kernel = koffi.load('kernel32.dll')
  const convert = security.func('int __stdcall ConvertSecurityDescriptorToStringSecurityDescriptorW(const void *descriptor, uint32_t revision, uint32_t information, void *output, void *length)') as
    (descriptor: Buffer, revision: number, information: number, output: Buffer, length: null) => number
  const free = kernel.func('void * __stdcall LocalFree(void *pointer)') as (pointer: bigint) => bigint | null
  const error = kernel.func('uint32_t __stdcall GetLastError()') as () => number
  const address = Buffer.alloc(koffi.sizeof('void *'))
  const converted = convert(descriptor, 1, 4, address, null)
  if (converted === 0) throw new Error(`native descriptor conversion failed: ${error()}`)
  const pointer = address.length === 8 ? address.readBigUInt64LE() : BigInt(address.readUInt32LE())
  try {
    const sddl: unknown = koffi.decode(pointer, 'str16')
    if (typeof sddl !== 'string') throw new Error('native descriptor conversion did not return a string')
    return sddl
  } finally {
    const result = free(pointer)
    if (result !== null && result !== 0n) throw new Error(`native descriptor free failed: ${error()}`)
  }
}

function effectiveEntries(sddl: string): string[] {
  return [...sddl.matchAll(/\(([^)]+)\)/gu)].map((match) => {
    const fields = match[1]!.split(';')
    fields[1] = fields[1]!.replaceAll('ID', '')
    return fields.join(';')
  }).sort()
}

async function verifyClone(directory: string, required: boolean): Promise<void> {
  const source = join(directory, 'source.bin')
  const destination = join(directory, 'snapshot.bin')
  const bytes = Buffer.alloc(2 * 65536 + 19)
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251
  await writeFile(source, bytes)
  await writeFile(destination, Buffer.alloc(0), { flag: 'wx' })
  const original = await stat(source, { bigint: true })
  const version = brandString<FsVersion>(`${original.dev}:${original.ino}:${original.size}:${original.mtimeNs}:${original.ctimeNs}`)
  const result = await createReFsCloneBackend().clone(source, destination, bytes.length, undefined, version)
  if (required) expect(result).toBe('cloned')
  if (result === 'unsupported') {
    expect(await readFile(destination)).toEqual(Buffer.alloc(0))
    return
  }
  expect(await readFile(destination)).toEqual(bytes)
  const sourceHandle = await open(source, 'r+')
  try { await sourceHandle.write(Buffer.from([255]), 0, 1, 0) } finally { await sourceHandle.close() }
  expect(await readFile(destination)).toEqual(bytes)
  const snapshotHandle = await open(destination, 'r+')
  try { await snapshotHandle.write(Buffer.from([254]), 0, 1, 1) } finally { await snapshotHandle.close() }
  const modifiedSource = Buffer.from(bytes)
  modifiedSource[0] = 255
  expect(await readFile(source)).toEqual(modifiedSource)
  const modifiedSnapshot = Buffer.from(bytes)
  modifiedSnapshot[1] = 254
  expect(await readFile(destination)).toEqual(modifiedSnapshot)
}

describe.skipIf(process.platform !== 'win32')('Windows native snapshot contracts', () => {
  it('protects private children and restores the original effective DACL on staging', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-security-native-'))
    try {
      const security = createReFsSecurityBackend()
      await security.protectDirectory(directory)
      const directoryDacl = await daclString(directory)
      expect(directoryDacl).toMatch(/^D:P/u)
      const entries = effectiveEntries(directoryDacl)
      expect(entries).toHaveLength(2)
      expect(entries.some(entry => entry.endsWith(';;;SY') || entry.endsWith(';;;S-1-5-18'))).toBe(true)
      expect(entries.every(entry => /^A;OICI;FA;;;/u.test(entry))).toBe(true)
      const source = join(directory, 'source.bin')
      const restored = join(directory, 'restored.bin')
      await writeFile(source, 'source')
      await writeFile(restored, 'restored')
      const sourceInfo = await stat(source, { bigint: true })
      const sourceVersion = brandString<FsVersion>(`${sourceInfo.dev}:${sourceInfo.ino}:${sourceInfo.size}:${sourceInfo.mtimeNs}:${sourceInfo.ctimeNs}`)
      const original = await security.readDacl(source, sourceVersion)
      const originalDacl = await daclString(source)
      await security.restoreDacl(restored, original)
      const restoredDacl = await daclString(restored)
      expect(restoredDacl).toMatch(/^D:P/u)
      expect(effectiveEntries(restoredDacl)).toEqual(effectiveEntries(originalDacl))
      // A child keeps only the private parent's two ACEs, never a caller-supplied source ACL.
      expect(effectiveEntries(originalDacl)).toHaveLength(2)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('preserves bytes and releases handles on the default local volume', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-clone-native-'))
    try {
      await createReFsSecurityBackend().protectDirectory(directory)
      await verifyClone(directory, false)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  // Set this to an existing writable ReFS/Dev Drive directory to require the real clone path.
  // Once opted in, unsupported is a failure rather than an implicit skip.
  it.skipIf(!process.env.DSH_TEST_REFS_DIRECTORY)('clones ReFS extents and isolates later writes in both directions', async () => {
    const parent = process.env.DSH_TEST_REFS_DIRECTORY
    if (!parent) throw new Error('DSH_TEST_REFS_DIRECTORY must name an existing writable ReFS directory')
    const directory = await mkdtemp(join(parent, 'dsh-refs-native-'))
    try {
      await createReFsSecurityBackend().protectDirectory(directory)
      await verifyClone(directory, true)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
