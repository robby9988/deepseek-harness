import { spawnSync } from 'node:child_process'
import type { SpawnSyncReturns } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize, resolve } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parseDevCheckArguments } from './dev-check.ts'
import type { DevCheckReport } from './dev-check.ts'
import { removeFixtureSafely } from './test-fixture-cleanup.ts'

const launcher = resolve(import.meta.dirname, 'dev-check.ts')
const esmHook = import.meta.resolve('tsx/esm')

function git(root: string, args: string[]): string {
  const result = spawnSync('git', [
    '-C', root, '-c', 'core.hooksPath=.git/hooks', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { encoding: 'utf8' })
  expect(result.error, result.stderr).toBeUndefined()
  expect(result.signal, result.stderr).toBeNull()
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

function workspace(exitCode = 0): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dev-check-'))
  onTestFinished(() => { removeFixtureSafely(root) })
  mkdirSync(join(root, 'packages/example'), { recursive: true })
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'fixture-root', private: true, type: 'module',
    scripts: { 'doc-sync': 'node check.cjs' },
  }))
  writeFileSync(join(root, 'packages/example/package.json'), JSON.stringify({ name: 'fixture-example', private: true }))
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  writeFileSync(join(root, 'docs/example.md'), '# Example\n')
  writeFileSync(join(root, 'check.cjs'), [
    "const { writeFileSync } = require('node:fs')",
    "writeFileSync('checked.txt', process.cwd())",
    "process.stdout.write('fixture stdout\\n')",
    "process.stderr.write('fixture stderr\\n')",
    `process.exitCode = ${exitCode}`,
    '',
  ].join('\n'))
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'initial']]) git(root, args)
  return root
}

function run(root: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', esmHook, launcher, ...args], {
    cwd: root,
    env: { ...process.env, DSH_GATE_CONCURRENCY: '2', DSH_GATE_FAIL_FAST: '' },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

describe('development check command', () => {
  it('runs the current worktree plan and reserves JSON stdout for the evidence report', () => {
    const root = workspace()
    writeFileSync(join(root, 'docs/example.md'), '# Updated example\n')

    const result = run(root, ['--base', 'HEAD', '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const report = JSON.parse(result.stdout) as DevCheckReport
    expect(report.formatVersion).toBe(1)
    expect(normalize(report.plan.scope.repositoryRoot)).toBe(root)
    expect(report.plan.scope.paths.unstaged).toEqual(['docs/example.md'])
    expect(report.automaticStatus).toBe('passed')
    expect(report.execution.gates).toHaveLength(1)
    expect(report.execution.gates[0]?.status).toBe('passed')
    expect(readFileSync(join(root, 'checked.txt'), 'utf8')).toBe(root)
  })

  it('retains a failing child exit and its output without reporting automatic success', () => {
    const root = workspace(7)
    writeFileSync(join(root, 'docs/example.md'), '# Updated example\n')

    const result = run(root, ['--base', 'HEAD', '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    const report = JSON.parse(result.stdout) as DevCheckReport
    expect(report.automaticStatus).toBe('failed')
    expect(report.execution.success).toBe(false)
    expect(report.execution.gates[0]?.exitCode).toBe(7)
    expect(report.execution.gates[0]?.output.map(chunk => chunk.text).join('')).toContain('fixture stdout')
    expect(report.execution.gates[0]?.output.map(chunk => chunk.text).join('')).toContain('fixture stderr')
  })

  it('does not start selected unit tests when Windows addon preparation fails', () => {
    const root = workspace()
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'fixture-root', private: true, type: 'module',
      scripts: {
        typecheck: 'node check.cjs',
        'build:native-system': 'node check.cjs',
        'build:native-windows': 'node failed-native.cjs',
      },
    }))
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: false\npackages:\n  - packages/*\n  - packages/*/*\n')
    writeFileSync(join(root, 'failed-native.cjs'), "console.error('Windows addon fixture failed'); process.exitCode = 9\n")
    const member = join(root, 'packages/subprocess/subprocess-local')
    mkdirSync(join(member, 'src'), { recursive: true })
    mkdirSync(join(member, 'tests'))
    writeFileSync(join(member, 'package.json'), JSON.stringify({ name: 'fixture-subprocess', private: true }))
    writeFileSync(join(member, 'src/index.ts'), 'export const value = 1\n')
    writeFileSync(join(member, 'tests/native-windows.spec.ts'), "throw new Error('unit tests must not start')\n")
    git(root, ['add', '.'])
    git(root, ['commit', '-qm', 'native preparation fixture'])
    writeFileSync(join(member, 'src/index.ts'), 'export const value = 2\n')

    const result = run(root, ['--base', 'HEAD', '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    const report = JSON.parse(result.stdout) as DevCheckReport
    expect(report.automaticStatus).toBe('failed')
    expect(report.execution.gates.find(gate => gate.id === 'native')).toMatchObject({ status: 'passed' })
    expect(report.execution.gates.find(gate => gate.id === 'native-windows')).toMatchObject({ status: 'failed', exitCode: 9 })
    expect(report.execution.gates.find(gate => gate.id === 'unit')).toMatchObject({
      status: 'skipped',
      command: process.execPath,
      args: [expect.stringMatching(/[\\/]vitest\.mjs$/u), 'run', './packages/subprocess/subprocess-local/tests/native-windows.spec.ts'],
    })
  })

  it('rejects a head from another commit before running checks in the current checkout', () => {
    const root = workspace()
    const base = git(root, ['rev-parse', 'HEAD'])
    writeFileSync(join(root, 'docs/example.md'), '# Requested revision\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-qm', 'requested revision'])
    const requested = git(root, ['rev-parse', 'HEAD'])
    git(root, ['branch', 'requested'])
    writeFileSync(join(root, 'docs/example.md'), '# Current revision\n')
    git(root, ['add', '.'])
    git(root, ['commit', '-qm', 'current revision'])
    const checkout = git(root, ['rev-parse', 'HEAD'])

    const result = run(root, ['--base', base, '--head', 'refs/heads/requested', '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      formatVersion: 1, automaticStatus: 'not-run', execution: null, exitCode: 1,
    })
    expect(result.stdout).toContain(`cannot execute checks for head ${requested}`)
    expect(result.stdout).toContain(`current checkout is ${checkout}`)
    expect(existsSync(join(root, 'checked.txt'))).toBe(false)
  })

  it('accepts an explicit checkout SHA and still checks its unstaged changes', () => {
    const root = workspace()
    const checkout = git(root, ['rev-parse', 'HEAD'])
    writeFileSync(join(root, 'docs/example.md'), '# Worktree revision\n')

    const result = run(root, ['--base', checkout, '--head', checkout, '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const report = JSON.parse(result.stdout) as DevCheckReport
    expect(report.plan.scope.resolved.headSha).toBe(checkout)
    expect(report.plan.scope.paths.unstaged).toEqual(['docs/example.md'])
    expect(report.automaticStatus).toBe('passed')
    expect(readFileSync(join(root, 'checked.txt'), 'utf8')).toBe(root)
  })

  it('reports a clean worktree as not run instead of manufacturing test evidence', () => {
    const root = workspace()

    const result = run(root, ['--base', 'HEAD', '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    const report = JSON.parse(result.stdout) as DevCheckReport
    expect(report.automaticStatus).toBe('not-run')
    expect(report.execution.gates).toEqual([])
    expect(existsSync(join(root, 'checked.txt'))).toBe(false)
  })

  it('rejects invalid Git input before executing any command and emits structured setup failure', () => {
    const root = workspace()

    const result = run(root, ['--base', 'missing-base', '--json'])

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      formatVersion: 1, automaticStatus: 'not-run', execution: null, exitCode: 1,
    })
    expect(result.stdout).toContain('does not resolve to a commit')
    expect(existsSync(join(root, 'checked.txt'))).toBe(false)
  })

  it('requires an explicit base and refuses saved plans or arbitrary command options', () => {
    expect(() => parseDevCheckArguments([])).toThrow('missing required --base')
    expect(() => parseDevCheckArguments(['--base', 'HEAD', '--plan', 'commands.json'])).toThrow('Unknown option')
    expect(() => parseDevCheckArguments(['--base', 'HEAD', '--command', 'echo unsafe'])).toThrow('Unknown option')
    expect(parseDevCheckArguments(['--base', 'refs/heads/master', '--head', 'HEAD', '--json'])).toEqual({
      scopeArgs: ['--base', 'refs/heads/master', '--head', 'HEAD'], format: 'json',
    })
  })
})
