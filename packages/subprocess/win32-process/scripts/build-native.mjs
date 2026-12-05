/** Build and verify the Windows Node-API owner; consumers never compile on install. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const native = join(root, 'native')
const archIndex = process.argv.indexOf('--arch')
const arch = archIndex < 0 ? process.arch : process.argv[archIndex + 1]
if (!['x64', 'arm64'].includes(arch)) throw new Error(`unsupported Windows native architecture: ${arch}`)
const targetIndex = process.argv.indexOf('--target')
const expectedTarget = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`
const target = targetIndex < 0 ? expectedTarget : process.argv[targetIndex + 1]
if (target !== expectedTarget) throw new Error(`unsupported native Windows target: ${target}`)
if (process.platform !== 'win32' && targetIndex < 0) {
  console.log('Windows Job native owner: no Windows artifact requested on this host')
  process.exit(0)
}
const toolchain = /channel\s*=\s*"([^"]+)"/u.exec(readFileSync(join(native, 'rust-toolchain.toml'), 'utf8'))?.[1]
if (toolchain === undefined) throw new Error('Windows native toolchain pin is missing')
const output = join(native, 'prebuilds', `win32-${arch}`)
const binary = join(output, 'dsh_windows_job.node')
const inventoryPath = join(output, 'dsh_windows_job.json')
const check = process.argv.includes('--check')
if (!check) {
  // The standalone desktop installer must not depend on a separately installed VC runtime.
  // Apply this to the final cdylib without replacing caller-supplied cross-linker flags.
  // Packaging builds after copying this package into its final runtime tree. Cargo
  // intermediates must stay outside that tree so only the declared payload is sealed.
  const temporary = process.env.CARGO_TARGET_DIR === undefined
  const targetRoot = temporary ? mkdtempSync(join(tmpdir(), 'dsh-windows-job-')) : resolve(native, process.env.CARGO_TARGET_DIR)
  const withinPackage = relative(root, targetRoot)
  try {
    if (!isAbsolute(withinPackage) && withinPackage !== '..' && !withinPackage.startsWith(`..${sep}`)) {
      throw new Error('CARGO_TARGET_DIR must be outside the Windows process package')
    }
    const built = spawnSync('cargo', [`+${toolchain}`, 'rustc', '--locked', '--release', '--manifest-path', join(native, 'Cargo.toml'), '--target', target, '--', '-C', 'target-feature=+crt-static'], {
      cwd: native, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: targetRoot },
    })
    if (built.error) throw built.error
    if (built.status !== 0) throw new Error(`Windows native build failed with ${built.status ?? built.signal}`)
    mkdirSync(output, { recursive: true })
    copyFileSync(join(targetRoot, target, 'release', 'dsh_windows_job.dll'), binary)
  } finally {
    if (temporary) rmSync(targetRoot, { recursive: true, force: true })
  }
}
const bytes = readFileSync(binary)
if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('native Windows owner is not a PE image')
const pe = bytes.readUInt32LE(0x3c)
if (pe + 264 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== (arch === 'arm64' ? 0xaa64 : 0x8664) || bytes.readUInt16LE(pe + 24) !== 0x20b || (bytes.readUInt16LE(pe + 22) & 0x2000) === 0) throw new Error('native Windows owner must be a matching 64-bit PE32+ DLL')
const sectionCount = bytes.readUInt16LE(pe + 6)
const sections = pe + 24 + bytes.readUInt16LE(pe + 20)
function offset(rva) {
  for (let index = 0; index < sectionCount; index++) {
    const section = sections + index * 40
    const start = bytes.readUInt32LE(section + 12)
    const size = bytes.readUInt32LE(section + 16)
    if (rva >= start && rva < start + size) return bytes.readUInt32LE(section + 20) + rva - start
  }
  throw new Error('native Windows owner has an invalid export address')
}
const exports = offset(bytes.readUInt32LE(pe + 24 + 112))
const count = bytes.readUInt32LE(exports + 24)
const names = offset(bytes.readUInt32LE(exports + 32))
let nodeApi = false
for (let index = 0; index < count; index++) {
  const start = offset(bytes.readUInt32LE(names + index * 4))
  const end = bytes.indexOf(0, start)
  if (end < start) throw new Error('native Windows owner has an invalid export name')
  if (bytes.toString('ascii', start, end) === 'napi_register_module_v1') nodeApi = true
}
if (!nodeApi) throw new Error('native Windows owner does not export Node-API registration')
const inventory = { platform: `win32-${arch}`, nodeApi: 8, file: 'dsh_windows_job.node', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
if (check) {
  const recorded = JSON.parse(readFileSync(inventoryPath, 'utf8'))
  if (JSON.stringify(recorded) !== JSON.stringify(inventory)) throw new Error('native Windows owner integrity inventory does not match its bytes')
} else {
  writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`)
}
console.log(`Verified Windows ${arch} Node-API owner (${bytes.length} bytes, SHA-256 ${inventory.sha256})`)
