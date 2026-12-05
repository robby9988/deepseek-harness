import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/build-native.mjs', import.meta.url))
const packageRoot = dirname(dirname(script))
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-native-build-test-'))
  roots.push(root)
  return root
}

function failedBuild(record: string, targetDirectory?: string): ReturnType<typeof spawnSync> {
  // Inject only the compiler launch; the real build script owns directories and failure cleanup.
  const preload = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'cargo') throw new Error('unexpected build command');
      const target = options.env.CARGO_TARGET_DIR;
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'compiler-intermediate'), 'partial build');
      writeFileSync(${JSON.stringify(record)}, target);
      return { error: new Error('injected compiler failure') };
    };
    syncBuiltinESMExports();
  `
  const env = { ...process.env }
  if (targetDirectory === undefined) delete env.CARGO_TARGET_DIR
  else env.CARGO_TARGET_DIR = targetDirectory
  return spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    script, '--arch', 'x64', '--target', 'x86_64-pc-windows-msvc',
  ], { env, encoding: 'utf8' })
}

it('removes temporary compiler artifacts after a failed native build', () => {
  const record = join(scratch(), 'target-path')
  const result = failedBuild(record)
  expect(result.status).not.toBe(0)
  expect(String(result.stderr)).toContain('injected compiler failure')
  expect(existsSync(readFileSync(record, 'utf8'))).toBe(false)
})

it('preserves an explicitly supplied external compiler cache', () => {
  const root = scratch()
  const cache = join(root, 'cache')
  const result = failedBuild(join(root, 'target-path'), cache)
  expect(result.status).not.toBe(0)
  expect(String(result.stderr)).toContain('injected compiler failure')
  expect(readFileSync(join(cache, 'compiler-intermediate'), 'utf8')).toBe('partial build')
})

it('rejects a package-local compiler cache before compiling into the runtime', () => {
  const record = join(scratch(), 'target-path')
  const result = failedBuild(record, join(packageRoot, 'native', 'target'))
  expect(result.status).not.toBe(0)
  expect(String(result.stderr)).toContain('CARGO_TARGET_DIR must be outside the Windows process package')
  expect(existsSync(record)).toBe(false)
})
