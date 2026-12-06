/** Isolated off/on observations with an optional separately built parent baseline. @module */
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { ioDistribution } from '../support/io-measurement.ts'
import { recordPeakMemory, recordTimings, REPORT_DIRECTORY } from '../support/scaling-report.ts'
import type { SchedulingMeasurement } from './types.ts'
import { ROUNDS, SCENARIOS, WORKER_TIMEOUT_MS } from './workload.ts'
import type { SchedulingMode, SchedulingScenario } from './workload.ts'

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'tool-scheduling', 'tool-scheduling.worker.js')
const RAW_REPORT = join(REPORT_DIRECTORY, 'tool-scheduling.jsonl')
// A parent is a separately built dependency graph, never an alternate source resolver in the timed process.
const parentWorker = process.env['DSH_TOOL_SCHEDULING_PARENT_WORKER']
if (parentWorker !== undefined && !isAbsolute(parentWorker)) throw new Error('Parent scheduling worker path must be absolute')

interface Arm {
  readonly id: 'parent-default' | 'candidate-default' | 'candidate-enabled'
  readonly worker: string
  readonly mode: SchedulingMode
}

const arms: readonly Arm[] = [
  ...parentWorker === undefined ? [] : [{ id: 'parent-default' as const, worker: parentWorker, mode: 'off' as const }],
  { id: 'candidate-default', worker: WORKER, mode: 'off' },
  { id: 'candidate-enabled', worker: WORKER, mode: 'on' },
]

async function sample(scenario: SchedulingScenario, arm: Arm, round: number): Promise<SchedulingMeasurement> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-scheduling-bench-'))
  try {
    const outcome = await runBuiltBenchmarkWorker<SchedulingMeasurement>({
      worker: arm.worker, args: [scenario, arm.mode, root], timeoutMs: WORKER_TIMEOUT_MS, exposeGc: true,
    })
    await appendFile(RAW_REPORT, `${JSON.stringify({ kind: 'sample', scenario, arm: arm.id, round, outcome })}\n`)
    if (outcome.timedOut || outcome.signal !== null || outcome.exitCode !== 0 || outcome.report === undefined) {
      throw new Error(`Scheduling worker failed: ${JSON.stringify(outcome)}`)
    }
    if (outcome.report.scenario !== scenario || outcome.report.mode !== arm.mode) throw new Error('Scheduling worker returned another workload')
    return outcome.report
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}

async function summarize(scenario: SchedulingScenario, arm: Arm, rows: readonly SchedulingMeasurement[]): Promise<void> {
  if (rows.length !== ROUNDS) throw new Error('Scheduling series has an incomplete sample count')
  const wall = ioDistribution(rows, row => row.wallMs)
  const summary = {
    kind: 'summary', scenario, arm: arm.id, samples: rows.length, calls: rows[0]!.calls,
    environment: rows[0]!.environment,
    wallMs: ioDistribution(rows.map(row => row.wallMs), value => value),
    cpuMs: ioDistribution(rows.map(row => row.cpuMs), value => value),
    peakRssMiB: Math.max(...rows.map(row => row.peakRssMiB)),
    retainedDelta: Object.fromEntries(['heapUsed', 'external', 'arrayBuffers', 'rss'].map(key => [
      key, ioDistribution(rows.map(row => row.retainedDelta[key as keyof SchedulingMeasurement['retainedDelta']]), value => value),
    ])),
    acquisitions: rows.map(row => row.acquisitions), preparations: rows.map(row => row.preparations),
    verificationCounts: rows.map(row => row.verificationCounts),
  }
  const benchmark = {
    id: `tool-scheduling/${scenario}/${arm.id}`,
    measures: 'Fresh-process native tool batches, with real file acquisition and no paced delays or timing observer.',
    affects: scenario === 'noop' ? 'Default pipeline overhead and opt-in bookkeeping.'
      : scenario === 'mixed-seven' ? 'Sibling tool dispatch for explicitly declared disjoint file resources.'
        : scenario === 'glob-duplicate' ? 'Shipped glob preparation, ripgrep acquisition, and independent per-call presentation.'
          : 'Concurrent identical acquisitions within one native batch.',
  }
  recordTimings(benchmark, {
    p50: { ms: wall.p50.wallMs, cpuMs: wall.p50.cpuMs },
    p95: { ms: wall.p95.wallMs, cpuMs: wall.p95.cpuMs },
  })
  recordPeakMemory(benchmark, { peakRssMiB: summary.peakRssMiB })
  await appendFile(RAW_REPORT, `${JSON.stringify(summary)}\n`)
  console.log(JSON.stringify({ ...summary, rawReport: RAW_REPORT }))
}

for (const scenario of SCENARIOS) {
  it(`measures native scheduling for ${scenario}`, async () => {
    await mkdir(REPORT_DIRECTORY, { recursive: true })
    if (parentWorker === undefined) {
      await appendFile(RAW_REPORT, `${JSON.stringify({ kind: 'parent-unavailable', scenario, reason: 'No separately built parent worker was supplied; this run cannot assess default-mode overhead against the parent.' })}\n`)
    }
    const samples = new Map(arms.map(arm => [arm.id, [] as SchedulingMeasurement[]]))
    for (let round = 0; round < ROUNDS; round++) {
      for (const arm of round % 2 === 0 ? arms : [...arms].reverse()) {
        samples.get(arm.id)!.push(await sample(scenario, arm, round))
      }
    }
    for (const arm of arms) await summarize(scenario, arm, samples.get(arm.id)!)
  }, ROUNDS * arms.length * WORKER_TIMEOUT_MS + 30_000)
}
