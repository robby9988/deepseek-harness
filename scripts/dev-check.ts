/** Execute a freshly computed development plan and report automatic evidence separately from manual review. */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createDevPlan } from './dev-plan.ts'
import type { DevCheck, DevPlanReport } from './dev-plan.ts'
import { createGateReport } from './gate-report.ts'
import type { GateReport, GateReportFormat } from './gate-report.ts'
import { pnpmCommand } from './release/process.ts'
import { runAggregateResult } from './run-gates.ts'
import type { Gate } from './run-gates.ts'

/** Automatic check evidence does not discharge the plan's manual or unresolved obligations. */
export interface DevCheckReport {
  formatVersion: 1
  plan: DevPlanReport
  execution: GateReport
  automaticStatus: 'passed' | 'failed' | 'not-run'
  reviewRequired: boolean
}

/** The explicit Git selection and presentation of a development check. */
export interface DevCheckArguments {
  scopeArgs: string[]
  format: GateReportFormat
}

/**
 * Parse a fresh-plan invocation; saved command reports are not executable inputs.
 * @param args - arguments after the script path.
 * @returns an explicit base, optional head, and reporting format.
 * @throws when the base is absent or an option is unsupported.
 */
export function parseDevCheckArguments(args: readonly string[]): DevCheckArguments {
  const { values } = parseArgs({
    args: [...args],
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    allowPositionals: false,
    strict: true,
  })
  if (values.base === undefined) throw new Error('missing required --base <ref>')
  return {
    scopeArgs: ['--base', values.base, ...values.head === undefined ? [] : ['--head', values.head]],
    format: values.json ? 'json' : 'text',
  }
}

function checkGate(check: DevCheck, root: string): Gate {
  const checkCommand = check.command
  // Pass Vitest's file list directly to Node to avoid the Windows command interpreter limit.
  const invocation = checkCommand.kind === 'pnpm-script'
    ? {
      prefix: pnpmCommand(),
      label: 'pnpm',
      args: ['--silent', 'run', checkCommand.script, ...checkCommand.args],
    }
    : {
      prefix: [process.execPath] as const,
      label: 'node',
      args: [fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json'))), ...checkCommand.args],
    }
  const [command, ...prefix] = invocation.prefix
  return {
    id: check.id,
    label: check.label,
    displayCommand: `${invocation.label} ${invocation.args.map(arg => /\s/u.test(arg) ? JSON.stringify(arg) : arg).join(' ')}`,
    command,
    args: [...prefix, ...invocation.args],
    cwd: root,
    needs: [...check.needs],
    after: [...(check.after ?? [])],
  }
}

function requireCheckedOutHead(plan: DevPlanReport): void {
  const checkout = spawnSync('git', [
    '-C', plan.scope.repositoryRoot,
    '-c', 'core.fsmonitor=false',
    'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}',
  ], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  if (checkout.error !== undefined || checkout.status !== 0) {
    const detail = checkout.error?.message ?? (checkout.stderr.trim() || `Git exited with status ${String(checkout.status)}`)
    throw new Error(`cannot verify the execution checkout: ${detail}`)
  }
  const checkoutSha = checkout.stdout.trim()
  if (plan.scope.resolved.headSha !== checkoutSha) {
    throw new Error(`cannot execute checks for head ${plan.scope.resolved.headSha}: the current checkout is ${checkoutSha}. Check out the requested head first; dev:plan can inspect another ref without executing checks.`)
  }
}

/**
 * Resolve the current Git scope, compute its checks, and execute them with the existing gate scheduler.
 * The requested head must resolve to the current checkout; staged, unstaged, and untracked changes remain included.
 * The exit status covers only selected automatic checks; the report retains every manual obligation.
 * @param args - explicit base/head selection and optional JSON presentation.
 * @param cwd - directory inside the worktree whose current files are inspected and checked.
 * @returns the plan and observed automatic outcomes; progress follows the selected presentation.
 * @throws when planning or execution setup fails, or the requested head differs from the checkout.
 */
export async function runDevCheck(args: readonly string[], cwd: string): Promise<DevCheckReport> {
  const options = parseDevCheckArguments(args)
  const plan = createDevPlan(options.scopeArgs, cwd)
  requireCheckedOutHead(plan)
  const aggregate = plan.checks.length === 0 ? {
    name: 'dev:check', results: [], durationMs: 0, concurrency: 0,
    concurrencySource: 'no checks selected', failFast: false, exitCode: 0,
  } : await runAggregateResult(
    'dev:check',
    plan.checks.map(check => checkGate(check, plan.scope.repositoryRoot)),
    { workers: 1, source: 'development checks' },
    { format: options.format },
  )
  const execution = createGateReport(aggregate)
  return {
    formatVersion: 1,
    plan,
    execution,
    automaticStatus: execution.gates.length === 0 ? 'not-run' : execution.success ? 'passed' : 'failed',
    reviewRequired: plan.manual.length > 0 || plan.analysis.escalations.length > 0,
  }
}

function printTextReport(report: DevCheckReport): void {
  const summary = report.execution.summary
  process.stdout.write(`dev:check: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped, ${summary.cancelled} cancelled.\n`)
  if (report.automaticStatus === 'not-run') process.stdout.write('dev:check: no automatic checks were selected.\n')
  const items = report.plan.manual
  if (items.length > 0) {
    process.stdout.write('dev:check: manual review is still required:\n')
    for (const item of items) process.stdout.write(`- ${item.code}: ${item.message}\n`)
  }
}

async function main(args: readonly string[]): Promise<number> {
  try {
    const report = await runDevCheck(args, process.cwd())
    if (args.includes('--json')) process.stdout.write(`${JSON.stringify(report)}\n`)
    else printTextReport(report)
    return report.execution.exitCode
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify({ formatVersion: 1, automaticStatus: 'not-run', execution: null, error: message, exitCode: 1 })}\n`)
    } else process.stderr.write(`dev:check: ${message}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
