/** Observational comparison of persistent PowerShell calls with event readiness disabled and enabled. @module */

import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { recordPeakMemory, recordTimings, REPORT_DIRECTORY } from '../support/scaling-report.ts'
import type { BenchmarkCase, Timing } from '../support/scaling-report.ts'
import type { MeasuredInterval, ReadinessCall, ReadinessMeasurement, ReadinessReport } from './types.ts'
import { MODES, ROUNDS, WARM_CALLS, WORKER_TIMEOUT_MS } from './workload.ts'
import type { ReadinessMode } from './workload.ts'

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'pwsh-readiness', 'pwsh-readiness.worker.js')
const RAW_REPORT = join(REPORT_DIRECTORY, 'pwsh-readiness.jsonl')
const PHASES = ['prepare', 'policy', 'dispatch', 'finalize', 'settlementWait', 'total'] as const

/** Nearest-rank observations retain the CPU interval belonging to the selected wall-time sample. */
function distribution<T>(samples: readonly T[], value: (sample: T) => number): { samples: number; p50: T; p95: T } {
  if (samples.length === 0) throw new Error('PowerShell readiness distribution is empty')
  const ordered = [...samples].sort((left, right) => value(left) - value(right))
  return {
    samples: samples.length,
    p50: ordered[Math.ceil(ordered.length * 0.5) - 1] as T,
    p95: ordered[Math.ceil(ordered.length * 0.95) - 1] as T,
  }
}

function intervalDistribution(samples: readonly MeasuredInterval[]) {
  return distribution(samples.map(row => ({ wallMs: row.wallMs, cpuMs: row.cpuMs })), row => row.wallMs)
}

function callsSummary(calls: readonly ReadinessCall[]) {
  const diagnostics = (key: 'endToTerminal' | 'promptToTerminal' | 'terminalToTool') => {
    const observed = calls.flatMap(call => call[key] === null ? [] : [call[key]])
    return observed.length === 0 ? null : intervalDistribution(observed)
  }
  const reasons: Record<string, number> = {}
  for (const call of calls) for (const reason of call.waitReasons) reasons[reason] = (reasons[reason] ?? 0) + 1
  return {
    whole: intervalDistribution(calls),
    endToTerminal: diagnostics('endToTerminal'),
    promptToTerminal: diagnostics('promptToTerminal'),
    terminalToTool: diagnostics('terminalToTool'),
    phasesMs: Object.fromEntries(PHASES.map(phase => [phase, distribution(calls.map(call => call.metrics.phasesMs[phase]), value => value)])),
    sends: distribution(calls.map(call => call.sends), value => value),
    foregroundInspections: distribution(calls.map(call => call.foregroundInspections), value => value),
    waitReasons: reasons,
  }
}

async function sample(mode: ReadinessMode): Promise<ReadinessReport> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pwsh-readiness-bench-'))
  try {
    const outcome = await runBuiltBenchmarkWorker<ReadinessReport>({
      worker: WORKER, args: [mode, root], timeoutMs: WORKER_TIMEOUT_MS, exposeGc: true,
    })
    if (outcome.timedOut || outcome.signal !== null || outcome.exitCode !== 0 || outcome.report === undefined) {
      throw new Error(`PowerShell readiness worker failed: ${JSON.stringify(outcome)}`)
    }
    if (outcome.report.mode !== mode) throw new Error('PowerShell readiness worker returned a different configuration')
    return outcome.report
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function summarize(mode: ReadinessMode, samples: readonly ReadinessMeasurement[]) {
  if (samples.length !== ROUNDS || samples.some(row => row.warm.length !== WARM_CALLS)) {
    throw new Error('PowerShell readiness series has an incomplete sample count')
  }
  const cold = callsSummary(samples.map(row => row.cold))
  const warm = callsSummary(samples.flatMap(row => row.warm))
  const warmTotal = intervalDistribution(samples.map(row => row.warmTotal))
  const summary = {
    kind: 'summary', mode, sessions: samples.length, callsPerWarmSession: WARM_CALLS,
    environment: samples[0]!.environment, executable: samples[0]!.executable,
    shellVersion: samples[0]!.shell.version, psReadLine: samples[0]!.shell.psReadLine,
    cold, warm, warmTotal, peakRssMiB: Math.max(...samples.map(row => row.peakRssMiB)),
    retainedHeapBytes: distribution(samples.map(row => row.retainedHeapBytes), value => value),
  }
  const benchmark: BenchmarkCase = {
    id: `pwsh-readiness/${mode}`,
    measures: 'One cold persistent PowerShell tool call and twenty sequential calls in the same initialized shell, across five fresh Node workers.',
    affects: 'Latency from submitting a persistent PowerShell tool call through terminal readiness and tool settlement.',
  }
  const timings: Record<string, Timing> = {}
  const endpoints = {
    cold: cold.whole, warm: warm.whole, warmTwenty: warmTotal,
    endToTerminal: warm.endToTerminal, promptToTerminal: warm.promptToTerminal, terminalToTool: warm.terminalToTool,
  }
  for (const [name, values] of Object.entries(endpoints)) {
    if (values === null) continue
    for (const percentile of ['p50', 'p95'] as const) {
      const row = values[percentile]
      timings[`${name}_${percentile}`] = { ms: row.wallMs, cpuMs: row.cpuMs }
    }
  }
  recordTimings(benchmark, timings)
  recordPeakMemory(benchmark, { peakRssMiB: summary.peakRssMiB })
  await appendFile(RAW_REPORT, `${JSON.stringify(summary)}\n`)
  console.log(JSON.stringify({ ...summary, rawReport: RAW_REPORT }))
  return summary
}

it('compares twenty real persistent PowerShell calls with event readiness off and on', async (context) => {
  await mkdir(REPORT_DIRECTORY, { recursive: true })
  const samples: Record<ReadinessMode, ReadinessMeasurement[]> = { off: [], on: [] }
  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 === 0 ? MODES : [...MODES].reverse()
    for (const mode of order) {
      const measurement = await sample(mode)
      await appendFile(RAW_REPORT, `${JSON.stringify({ kind: 'sample', round, measurement })}\n`)
      if (measurement.status === 'skipped') {
        console.log(JSON.stringify({ scenario: 'pwsh-readiness', ...measurement, rawReport: RAW_REPORT }))
        context.skip()
        return
      }
      samples[mode].push(measurement)
    }
  }
  const off = await summarize('off', samples.off)
  const on = await summarize('on', samples.on)
  const comparison = {
    kind: 'comparison',
    warmP50Ratio: on.warm.whole.p50.wallMs / off.warm.whole.p50.wallMs,
    warmP95Ratio: on.warm.whole.p95.wallMs / off.warm.whole.p95.wallMs,
    warmTwentyP50Ratio: on.warmTotal.p50.wallMs / off.warmTotal.p50.wallMs,
    coldP50Ratio: on.cold.whole.p50.wallMs / off.cold.whole.p50.wallMs,
  }
  await appendFile(RAW_REPORT, `${JSON.stringify(comparison)}\n`)
  console.log(JSON.stringify(comparison))
}, ROUNDS * MODES.length * WORKER_TIMEOUT_MS + 30_000)
