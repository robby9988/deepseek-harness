import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { writeWorkspaceArtifacts } from '../packages/typert/generator/src/artifact-files.ts'
import { main as verify } from './verify-typert-artifacts.ts'
import { main as consumeCommand } from './with-typert-artifacts.ts'

function consume(args: readonly string[], root: string): Promise<number> {
  return consumeCommand(args[0] === '--' && args.length > 1 ? ['--', process.execPath, ...args.slice(1)] : args, root)
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'typert-consumer-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, 'packages'))
  writeFileSync(join(root, 'tsconfig.host.json'), '{}\n')
  writeWorkspaceArtifacts(root, [{
    package: '@fixture/probe', packageRoot: 'packages/probe', face: 'host', exports: [],
    js: 'export const value = 1\n', dts: 'export declare const value: 1\n',
  }])
  return root
}

function reports(): { log: () => string; error: () => string } {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => { log.mockRestore(); error.mockRestore() })
  return {
    log: () => log.mock.calls.map(call => call.join(' ')).join('\n'),
    error: () => error.mock.calls.map(call => call.join(' ')).join('\n'),
  }
}

describe('Typert artifact consumers', () => {
  it('uses the caller workspace when the real wrapper CLI lives in another checkout', () => {
    const root = workspace()
    const marker = join(root, 'cli-cwd.txt')
    const result = spawnSync(process.execPath, [
      '--import', import.meta.resolve('tsx/esm'),
      fileURLToPath(new URL('./with-typert-artifacts.ts', import.meta.url)),
      '--', process.execPath, '--input-type=module', '-e',
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[1], process.cwd())", marker,
    ], { cwd: root, encoding: 'utf8' })

    expect(result.error).toBeUndefined()
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(readFileSync(marker, 'utf8')).toBe(root)
  })

  it('runs real Node consumers with literal arguments and checks their completed generation', async () => {
    const root = workspace()
    const marker = join(root, 'consumed.json')
    const argument = 'literal $(printf unsafe); `text` with spaces'

    expect(await consume(['--', '--input-type=module', '-e',
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))", marker, argument], root)).toBe(0)

    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual([argument])
    const output = reports()
    expect(verify([], root)).toBe(0)
    expect(output.log()).toContain('matches its output files')
    expect(output.error()).toBe('')
  })

  it('rejects a damaged generation before starting the child', async () => {
    const root = workspace()
    const marker = join(root, 'started')
    writeFileSync(join(root, 'packages/probe/lib/typert.host.js'), 'stale\n')
    const output = reports()

    expect(await consume(['--', '--input-type=module', '-e',
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[1], 'started')", marker], root)).toBe(1)

    expect(existsSync(marker)).toBe(false)
    expect(output.error()).toContain('artifact differs from its completed generation')
    expect(verify([], root)).toBe(1)
  })

  it('rejects a child that exits successfully after the artifact bytes change', async () => {
    const root = workspace()
    const output = reports()

    expect(await consume(['--', '--input-type=module', '-e',
      "import { writeFileSync } from 'node:fs'; writeFileSync('packages/probe/lib/typert.host.js', 'new generation')"], root)).toBe(1)

    expect(output.error()).toContain('artifact differs from its completed generation')
  })

  it('rejects identical output bytes from a generation committed while the child runs', async () => {
    const root = workspace()
    const output = reports()
    const writer = new URL('../packages/typert/generator/src/artifact-files.ts', import.meta.url).href
    const program = `
      import { writeWorkspaceArtifacts } from ${JSON.stringify(writer)}
      writeWorkspaceArtifacts(process.cwd(), [{
        package: '@fixture/probe', packageRoot: 'packages/probe', face: 'host', exports: [],
        js: 'export const value = 1\\n', dts: 'export declare const value: 1\\n',
      }])
    `

    expect(await consume(['--', '--import', import.meta.resolve('tsx/esm'), '--input-type=module', '-e', program], root)).toBe(1)

    expect(readFileSync(join(root, 'packages/probe/lib/typert.host.js'), 'utf8')).toBe('export const value = 1\n')
    expect(output.error()).toContain('generation changed while artifacts were being consumed')
  })

  it('preserves a failing child exit status', async () => {
    const output = reports()
    expect(await consume(['--', '-e', 'process.exitCode = 7'], workspace())).toBe(7)
    expect(output.error()).toContain('consumer exited with code 7')
  })

  it('reports a child failure as well as a changed generation', async () => {
    const root = workspace()
    const output = reports()
    expect(await consume(['--', '--input-type=module', '-e',
      "import { writeFileSync } from 'node:fs'; writeFileSync('packages/probe/lib/typert.host.js', 'changed'); process.exitCode = 7"], root)).toBe(1)
    expect(output.error()).toContain('consumer exited with code 7')
    expect(output.error()).toContain('artifact differs from its completed generation')
  })

  it('allows concurrent readers of one completed generation', async () => {
    const root = workspace()
    expect(await Promise.all([
      consume(['--', '-e', 'void 0'], root),
      consume(['--', '-e', 'void 0'], root),
    ])).toEqual([0, 0])
  })

  it('rejects invalid command arguments before inspecting build output', async () => {
    const root = workspace()
    const output = reports()
    expect(await consume([], root)).toBe(2)
    expect(await consume(['--'], root)).toBe(2)
    expect(await consume(['-e', 'void 0'], root)).toBe(2)
    expect(verify(['unexpected'], root)).toBe(2)
    expect(output.error()).toContain('expected -- followed by an executable and its arguments')
    expect(output.error()).toContain('expected no arguments')
  })
})
