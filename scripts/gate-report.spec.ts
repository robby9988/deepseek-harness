/** Exercise machine-readable gate output through real Node processes and their stdio pipes. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { GateReport } from './gate-report.ts'
import { parseGateArguments, type Gate } from './run-gates.ts'

const runnerUrl = new URL('./run-gates.ts', import.meta.url).href
const reportUrl = new URL('./gate-report.ts', import.meta.url).href

function gate(id: string, source: string, options: Partial<Gate> = {}): Gate {
  return {
    id,
    label: id,
    displayCommand: `node ${id}`,
    command: process.execPath,
    args: ['-e', source],
    ...options,
  }
}

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'gate-report-'))
  onTestFinished(() => { rmSync(path, { recursive: true, force: true }) })
  return path
}

function runFixture(gates: Gate[], body?: string, env: NodeJS.ProcessEnv = {}) {
  const source = [
    `import { runAggregate, runAggregateResult } from ${JSON.stringify(runnerUrl)}`,
    `import { createGateReport } from ${JSON.stringify(reportUrl)}`,
    `const gates = ${JSON.stringify(gates)}`,
    'const workers = { workers: 2, source: "fixture" }',
    body ?? 'process.exitCode = await runAggregate("fixture", gates, workers, { format: "json" })',
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DSH_GATE_CONCURRENCY: '2',
      DSH_GATE_FAIL_FAST: '',
      DSH_GATE_VERBOSE: '1',
      ...env,
    },
    timeout: 30_000,
  })
  expect(child.error, child.stderr).toBeUndefined()
  expect(child.signal, child.stderr).toBeNull()
  expect(child.stdout, child.stderr).not.toBe('')
  return child
}

describe('gate report arguments', () => {
  it('keeps existing mode selection and accepts JSON on either side', () => {
    expect(parseGateArguments(['doc-quick'])).toEqual({ mode: 'doc-quick', format: 'text' })
    expect(parseGateArguments(['doc-quick', '--json'])).toEqual({ mode: 'doc-quick', format: 'json' })
    expect(parseGateArguments(['--json', 'doc-quick'])).toEqual({ mode: 'doc-quick', format: 'json' })
  })

  it.each([
    ['doc-quick', '--typo'],
    ['doc-quick', 'hygiene'],
    ['--json', 'doc-quick', '--json'],
    ['--json'],
  ])('rejects unsupported arguments %j', (...args) => {
    expect(() => parseGateArguments(args)).toThrow('run-gates:')
  })

  it('reports a malformed JSON CLI invocation as one failed document', () => {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./run-gates.ts', import.meta.url)), '--json', '--typo'], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(child.error, child.stderr).toBeUndefined()
    expect(child.signal, child.stderr).toBeNull()
    expect(child.status, child.stderr).toBe(1)
    expect(JSON.parse(child.stdout)).toMatchObject({
      formatVersion: 1,
      success: false,
      exitCode: 1,
      error: 'run-gates: unexpected argument "--typo".',
    })
  })
})

describe('JSON gate reporting', () => {
  it('keeps streamed and buffered diagnostics out of stdout and reports failed dependencies', () => {
    const child = runFixture([
      gate('streamed', 'console.log("live stdout"); console.error("live stderr")', { streamOutput: true }),
      gate('failed', 'console.log("failure output"); process.exit(7)', {
        env: { FIXTURE_SECRET_TOKEN: 'secret-never-serialized' },
      }),
      gate('dependent', 'process.exit(0)', { needs: ['failed'], after: ['streamed'] }),
    ])
    const report = JSON.parse(child.stdout) as GateReport

    expect(child.status).toBe(1)
    expect(report).toMatchObject({
      formatVersion: 1,
      success: false,
      exitCode: 1,
      summary: { passed: 1, failed: 1, skipped: 1, cancelled: 0 },
    })
    expect(report.gates.find(item => item.id === 'failed')).toMatchObject({
      status: 'failed', exitCode: 7, signalCode: null, outputMode: 'captured',
    })
    expect(report.gates.find(item => item.id === 'dependent')).toMatchObject({
      status: 'skipped',
      dependsOn: ['failed'],
      after: ['streamed'],
      exitCode: null,
      skipReason: 'dependency failed or skipped: failed',
    })
    expect(child.stderr).toContain('live stdout')
    expect(child.stderr).toContain('live stderr')
    expect(child.stderr).toContain('failure output')
    expect(child.stdout).not.toContain('FIXTURE_SECRET_TOKEN')
    expect(child.stdout).not.toContain('secret-never-serialized')
  })

  it('lets a caller compose one report while preserving observational failures', () => {
    const child = runFixture([gate('observational', 'process.exit(3)', { allowFailure: true })], [
      'const aggregate = await runAggregateResult("fixture", gates, workers, { format: "json" })',
      'console.log(JSON.stringify({ caller: "dev-check", execution: createGateReport(aggregate) }))',
      'process.exitCode = aggregate.exitCode',
    ].join('\n'))
    const wrapper = JSON.parse(child.stdout) as { caller: string; execution: GateReport }

    expect(child.status).toBe(0)
    expect(wrapper.caller).toBe('dev-check')
    expect(wrapper.execution.success).toBe(true)
    expect(wrapper.execution.gates[0]).toMatchObject({ status: 'failed', allowFailure: true, exitCode: 3 })
  })

  it('runs each command in its selected working directory', () => {
    const cwd = directory()
    writeFileSync(join(cwd, 'input.txt'), 'worktree-owned')
    const child = runFixture([gate('cwd', [
      'const fs = require("node:fs")',
      'fs.writeFileSync("output.txt", fs.readFileSync("input.txt"))',
    ].join(';'), { cwd })])
    const report = JSON.parse(child.stdout) as GateReport

    expect(child.status, child.stderr).toBe(0)
    expect(readFileSync(join(cwd, 'output.txt'), 'utf8')).toBe('worktree-owned')
    expect(report.gates[0]).toMatchObject({ status: 'passed', cwd })
  })

  it('routes retries to stderr while retaining the final attempt outcome', () => {
    const marker = join(directory(), 'attempts')
    const child = runFixture([gate('retried', [
      'const fs = require("node:fs")',
      `const marker = ${JSON.stringify(marker)}`,
      'const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8")) + 1 : 1',
      'fs.writeFileSync(marker, String(count))',
      'console.log("attempt " + count)',
      'process.exit(count === 1 ? 1 : 0)',
    ].join(';'), { retries: 1, streamOutput: true })])
    const report = JSON.parse(child.stdout) as GateReport

    expect(child.status, child.stderr).toBe(0)
    expect(readFileSync(marker, 'utf8')).toBe('2')
    expect(child.stderr).toContain('retrying retried (attempt 2 of 2)')
    expect(child.stderr).toContain('attempt 1')
    expect(child.stderr).toContain('attempt 2')
    expect(report.gates[0]).toMatchObject({ status: 'passed', exitCode: 0 })
  })

  it.skipIf(process.platform === 'win32')('reports a zero-exit interrupted child as cancelled and fails an observational-only run', () => {
    const cwd = directory()
    const marker = join(cwd, 'ready')
    const child = runFixture([
      gate('interrupted', [
        'const fs = require("node:fs")',
        'process.on("SIGTERM", () => process.exit(0))',
        `fs.writeFileSync(${JSON.stringify(marker)}, "ready")`,
        'setInterval(() => {}, 1000)',
      ].join(';'), { allowFailure: true }),
      gate('pending', 'process.exit(0)', { needs: ['interrupted'], allowFailure: true }),
    ], [
      'const { watch, existsSync } = await import("node:fs")',
      'let interrupted = false',
      `const watcher = watch(${JSON.stringify(cwd)}, () => {`,
      `  if (interrupted || !existsSync(${JSON.stringify(marker)})) return`,
      '  interrupted = true',
      '  watcher.close()',
      '  process.emit("SIGTERM")',
      '})',
      'try {',
      '  process.exitCode = await runAggregate("fixture", gates, workers, { format: "json" })',
      '} finally { watcher.close() }',
    ].join('\n'), { DSH_GATE_FAIL_FAST: '1' })
    const report = JSON.parse(child.stdout) as GateReport

    expect(child.status, child.stderr).toBe(1)
    expect(report).toMatchObject({ success: false, summary: { passed: 0, failed: 0, skipped: 1, cancelled: 1 } })
    expect(report.gates[0]).toMatchObject({
      status: 'cancelled', exitCode: 0, signalCode: null, allowFailure: true,
      error: 'aborted by fail-fast: host interruption',
    })
    expect(report.gates[0]?.durationMs).toBeGreaterThan(0)
    expect(report.gates[1]).toMatchObject({ status: 'skipped', exitCode: null })
    expect(child.stderr).toContain('CANCELLED interrupted')
  })
})
