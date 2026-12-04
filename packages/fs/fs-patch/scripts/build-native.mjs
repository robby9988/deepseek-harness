import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const nativeDir = resolve(pkgDir, 'native')
const manifestPath = resolve(nativeDir, 'Cargo.toml')

execFileSync('cargo', ['build', '--release', '--manifest-path', manifestPath], {
  stdio: 'inherit',
  cwd: nativeDir,
})

const libName = process.platform === 'win32'
  ? 'dsh_fs_patch_native.dll'
  : process.platform === 'darwin'
    ? 'libdsh_fs_patch_native.dylib'
    : 'libdsh_fs_patch_native.so'

const builtPath = resolve(nativeDir, 'target', 'release', libName)
if (!existsSync(builtPath)) {
  throw new Error(`Expected built native library at ${builtPath}`)
}

const outPath = resolve(nativeDir, 'dsh_fs_patch_native.node')
copyFileSync(builtPath, outPath)
console.log(`Built native addon: ${outPath}`)
