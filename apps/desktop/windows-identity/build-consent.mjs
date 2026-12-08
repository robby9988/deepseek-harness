/** Build the optional packaged CoreWindow permission application on a Windows build host. */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { scrubWindowsSigningEnvironment } from '../scripts/windows-sign.mjs'

const { values } = parseArgs({ options: { arch: { type: 'string' }, out: { type: 'string' } } })
if (process.platform !== 'win32') throw new Error('Notification consent builds require Windows with Rust and MSVC')
if (!['x64', 'arm64'].includes(values.arch) || values.out === undefined || !isAbsolute(values.out) || !values.out.toLowerCase().endsWith('.exe')) {
  throw new Error('Usage: node apps/desktop/windows-identity/build-consent.mjs --arch x64|arm64 --out <absolute.exe>')
}
const crate = fileURLToPath(new URL('../../../native/system/packages/entry/native/uia', import.meta.url))
const pin = /channel\s*=\s*"([^"]+)"/u.exec(readFileSync(join(crate, 'rust-toolchain.toml'), 'utf8'))?.[1]
if (pin === undefined) throw new Error('Pinned Rust toolchain is missing')
const target = `${values.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`
const build = mkdtempSync(join(tmpdir(), 'dsh-notification-consent-'))
try {
  const result = spawnSync('cargo', [`+${pin}`, 'rustc', '--locked', '--release', '--bin', 'dsh-notification-consent', '--manifest-path', join(crate, 'Cargo.toml'), '--target', target, '--', '-C', 'target-feature=+crt-static'], {
    cwd: crate, stdio: 'inherit', env: { ...scrubWindowsSigningEnvironment(process.env), CARGO_TARGET_DIR: build },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`Notification consent compilation failed (${result.status ?? result.signal})`)
  mkdirSync(dirname(values.out), { recursive: true })
  copyFileSync(join(build, target, 'release', 'dsh-notification-consent.exe'), values.out)
} finally { rmSync(build, { recursive: true, force: true }) }
