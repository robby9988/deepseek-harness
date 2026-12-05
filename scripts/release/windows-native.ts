/** Verify the Windows Job owner bytes carried by the npm tarball on any release host. */

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { capture } from './process.ts'

const targets = [
  { arch: 'x64', target: 'x86_64-pc-windows-msvc' },
  { arch: 'arm64', target: 'aarch64-pc-windows-msvc' },
] as const

/** Both supported architectures and their integrity inventories must ship together. */
export const WINDOWS_PROCESS_NATIVE_FILES: readonly string[] = targets.flatMap(({ arch }) => ['node', 'json']
  .map(extension => `package/native/prebuilds/win32-${arch}/dsh_windows_job.${extension}`))

/**
 * Check the archived PE architecture, Node-API export, and SHA-256 inventory with the package's native verifier.
 * @param tarball - Absolute npm tarball path whose required native files have been checked.
 * @throws If extraction or either architecture's verification fails.
 */
export function verifyWindowsProcessTarball(tarball: string): void {
  const root = mkdtempSync(join(tmpdir(), 'dsh-release-windows-native-'))
  try {
    capture('tar', ['-xzf', basename(tarball), '-C', root, ...WINDOWS_PROCESS_NATIVE_FILES], { cwd: dirname(tarball) })
    const extracted = join(root, 'package')
    const source = resolve(import.meta.dirname, '../../packages/subprocess/win32-process')
    mkdirSync(join(extracted, 'scripts'), { recursive: true })
    // The verifier resolves native files beside itself; only the archived bytes are tested.
    copyFileSync(join(source, 'scripts/build-native.mjs'), join(extracted, 'scripts/build-native.mjs'))
    copyFileSync(join(source, 'native/rust-toolchain.toml'), join(extracted, 'native/rust-toolchain.toml'))
    for (const { arch, target } of targets) {
      capture(process.execPath, [join(extracted, 'scripts/build-native.mjs'), '--check', '--arch', arch, '--target', target])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
