/** Fresh-worker ownership and append-only raw reports for the I/O comparison suites. @module */

import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBuiltBenchmarkWorker } from './built-worker.ts'

/** A single bounded I/O worker and its raw report destination. */
export interface IoWorkerSample {
  readonly worker: string
  readonly args: readonly string[]
  readonly timeoutMs: number
  readonly report: string
  readonly round: number
  readonly scenario: string
  readonly mode: 'off' | 'on'
}

/**
 * Run a worker with a parent-owned private root and preserve its report before aggregation.
 * @param options - Compiled worker, fixed workload selectors, and append-only report destination.
 * @returns The successful worker's parsed JSON report.
 */
export async function sampleIoWorker<Report>(options: IoWorkerSample): Promise<Report> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-io-bench-'))
  try {
    const outcome = await runBuiltBenchmarkWorker<Report>({
      worker: options.worker, args: [...options.args, root], timeoutMs: options.timeoutMs, exposeGc: true,
    })
    const failed = outcome.timedOut || outcome.signal !== null || outcome.exitCode !== 0 || outcome.report === undefined
    await appendFile(options.report, `${JSON.stringify({
      kind: failed ? 'failed-worker' : 'sample', round: options.round, scenario: options.scenario, mode: options.mode,
      ...failed ? { outcome } : { measurement: outcome.report },
    })}\n`)
    if (failed || outcome.report === undefined) {
      throw new Error(`I/O benchmark worker failed: ${JSON.stringify(outcome)}`)
    }
    return outcome.report
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
