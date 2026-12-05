/** Versioned gate reports derived from settled process outcomes without serializing their environment. */
import type { AggregateResult, GateResult } from './run-gates.ts'

/** Text is the default CLI presentation; JSON reserves stdout for one document. */
export type GateReportFormat = 'text' | 'json'

/** One gate's observed result; cancelled processes are distinct from gates that never started. */
export interface GateReportEntry {
  id: string
  label: string
  command: string
  args: string[]
  /** Null selects the repository containing the runner. */
  cwd: string | null
  displayCommand: string
  dependsOn: string[]
  after: string[]
  allowFailure: boolean
  status: 'passed' | 'failed' | 'skipped' | 'cancelled'
  durationMs: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  error: string | null
  skipReason: string | null
  /** Streamed logs are written to stderr instead of retained in this report. */
  outputMode: 'streamed' | 'captured'
  output: Array<{ stream: 'stdout' | 'stderr'; text: string }>
}

/** JSON presentation of one completed aggregate, including observational failures. */
export interface GateReport {
  formatVersion: 1
  name: string
  success: boolean
  exitCode: number
  durationMs: number
  concurrency: number
  concurrencySource: string
  failFast: boolean
  summary: {
    passed: number
    failed: number
    skipped: number
    cancelled: number
  }
  gates: GateReportEntry[]
}

/**
 * Keep an interrupted process distinct from both successful work and unstarted gates.
 * @param result - settled gate outcome, including its abort mark.
 * @returns the status shared by text and JSON reports.
 */
export function gateReportStatus(result: GateResult): GateReportEntry['status'] {
  return result.aborted === true ? 'cancelled' : result.status
}

/**
 * Project settled gate results into a report with explicit command and dependency fields.
 * Gate environments and inherited process variables are never copied into the report.
 * @param aggregate - execution outcomes returned by runAggregateResult.
 * @returns a versioned report whose success follows the aggregate's exit status.
 */
export function createGateReport(aggregate: AggregateResult): GateReport {
  const gates: GateReportEntry[] = aggregate.results.map(result => ({
    id: result.gate.id,
    label: result.gate.label,
    command: result.gate.command,
    args: [...result.gate.args],
    cwd: result.gate.cwd ?? null,
    displayCommand: result.gate.displayCommand,
    dependsOn: [...(result.gate.needs ?? [])],
    after: [...(result.gate.after ?? [])],
    allowFailure: result.gate.allowFailure === true,
    status: gateReportStatus(result),
    durationMs: result.durationMs,
    exitCode: result.exitCode,
    signalCode: result.signalCode,
    error: result.error ?? null,
    skipReason: result.status === 'skipped' ? (result.error ?? null) : null,
    outputMode: result.gate.streamOutput === true ? 'streamed' : 'captured',
    output: result.output.map(chunk => ({ stream: chunk.stream, text: chunk.text })),
  }))
  return {
    formatVersion: 1,
    name: aggregate.name,
    success: aggregate.exitCode === 0,
    exitCode: aggregate.exitCode,
    durationMs: aggregate.durationMs,
    concurrency: aggregate.concurrency,
    concurrencySource: aggregate.concurrencySource,
    failFast: aggregate.failFast,
    summary: {
      passed: gates.filter(gate => gate.status === 'passed').length,
      failed: gates.filter(gate => gate.status === 'failed').length,
      skipped: gates.filter(gate => gate.status === 'skipped').length,
      cancelled: gates.filter(gate => gate.status === 'cancelled').length,
    },
    gates,
  }
}
