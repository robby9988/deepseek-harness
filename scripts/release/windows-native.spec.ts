/** Exercise native payload verification against archived bytes without executing Windows code. */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { releaseFamily, type ReleaseMember } from './families.ts'
import { WINDOWS_PROCESS_NATIVE_FILES } from './windows-native.ts'

const roots: string[] = []
const member: ReleaseMember = {
  directory: 'packages/subprocess/win32-process',
  name: '@deepseek-ai/dsh-win32-process',
  version: '0.0.1',
  manifest: {},
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function peImage(arch: 'x64' | 'arm64', registration = 'napi_register_module_v1'): Buffer {
  const bytes = Buffer.alloc(1024)
  bytes.write('MZ')
  bytes.writeUInt32LE(64, 0x3c)
  bytes.writeUInt32LE(0x4550, 64)
  bytes.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 68)
  bytes.writeUInt16LE(1, 70)
  bytes.writeUInt16LE(240, 84)
  bytes.writeUInt16LE(0x2000, 86)
  bytes.writeUInt16LE(0x20b, 88)
  bytes.writeUInt32LE(0x1000, 200)
  // One export section maps RVA 0x1000 to file offset 512.
  bytes.writeUInt32LE(0x1000, 340)
  bytes.writeUInt32LE(512, 344)
  bytes.writeUInt32LE(512, 348)
  bytes.writeUInt32LE(1, 536)
  bytes.writeUInt32LE(0x1040, 544)
  bytes.writeUInt32LE(0x1050, 576)
  bytes.write(`${registration}\0`, 592)
  return bytes
}

function fixture(change?: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-native-tarball-test-'))
  roots.push(root)
  for (const arch of ['x64', 'arm64'] as const) {
    const binary = join(root, 'package/native/prebuilds', `win32-${arch}`, 'dsh_windows_job.node')
    const bytes = peImage(arch)
    mkdirSync(dirname(binary), { recursive: true })
    writeFileSync(binary, bytes)
    writeFileSync(binary.replace(/\.node$/u, '.json'), JSON.stringify({
      platform: `win32-${arch}`, nodeApi: 8, file: 'dsh_windows_job.node',
      sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
    }))
  }
  writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: member.name, version: member.version }))
  change?.(root)
  const tarball = join(root, 'native.tgz')
  execFileSync('tar', ['-czf', 'native.tgz', 'package'], { cwd: root })
  return tarball
}

it('accepts both archived Windows architectures and matching integrity inventories', () => {
  expect(() => { releaseFamily('dsh').validateTarball(member, fixture(), 'publication') }).not.toThrow()
})

it.each(WINDOWS_PROCESS_NATIVE_FILES)('rejects a tarball missing %s', (file) => {
  const tarball = fixture((root) => { rmSync(join(root, file)) })
  expect(() => { releaseFamily('dsh').validateTarball(member, tarball, 'publication') }).toThrow(`packed no required Windows native artifact: ${file}`)
})

it('rejects an archived binary whose machine differs from its declared target', () => {
  const tarball = fixture((root) => {
    writeFileSync(join(root, 'package/native/prebuilds/win32-x64/dsh_windows_job.node'), peImage('arm64'))
  })
  expect(() => { releaseFamily('dsh').validateTarball(member, tarball, 'publication') }).toThrow(/matching 64-bit PE32\+ DLL/u)
})

it('rejects an archived binary without Node-API registration', () => {
  const tarball = fixture((root) => {
    writeFileSync(join(root, 'package/native/prebuilds/win32-arm64/dsh_windows_job.node'), peImage('arm64', 'different_export'))
  })
  expect(() => { releaseFamily('dsh').validateTarball(member, tarball, 'publication') }).toThrow(/does not export Node-API registration/u)
})

it('rejects changed archived bytes even when the PE and Node-API export still match', () => {
  const tarball = fixture((root) => {
    const bytes = peImage('arm64')
    bytes[1000] = 1
    writeFileSync(join(root, 'package/native/prebuilds/win32-arm64/dsh_windows_job.node'), bytes)
  })
  expect(() => { releaseFamily('dsh').validateTarball(member, tarball, 'publication') }).toThrow(/integrity inventory does not match/u)
})
