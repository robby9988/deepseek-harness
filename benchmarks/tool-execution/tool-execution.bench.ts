/** Observational baselines for production tool execution, before calibrated performance gates. @module */
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runBuiltBenchmarkWorker } from '../support/built-worker.ts'
import { recordPeakMemory, recordTimings, REPORT_DIRECTORY } from '../support/scaling-report.ts'
import type { BenchmarkCase } from '../support/scaling-report.ts'
import { SAMPLES, SCENARIOS } from './workload.ts'
import type { ToolExecutionScenario } from './workload.ts'
import type { ToolBenchmarkMeasurement, ToolBenchmarkReport } from './types.ts'

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'tool-execution', 'tool-execution.worker.js')
const RAW_REPORT = join(REPORT_DIRECTORY, 'tool-execution.jsonl')
const CASES: Record<ToolExecutionScenario, BenchmarkCase> = {
  'noop-off': {
    id: 'tool-execution/noop-off', measures: '100 sequential no-op calls through the native registry, execution metrics disabled.',
    affects: 'Tool pipeline overhead with the default configuration.',
  },
  'noop-on': {
    id: 'tool-execution/noop-on', measures: '100 sequential no-op calls through the native registry with one metrics observer.',
    affects: 'The incremental cost of collecting execution metrics.',
  },
  'read-ten': {
    id: 'tool-execution/read-ten', measures: 'Ten sequential read tool calls against the same synthetic 16 KiB UTF-8 file.',
    affects: 'Repeated small file inspection including schema validation and result projection.',
  },
  'mixed-seven': {
    id: 'tool-execution/mixed-seven', measures: 'One native-registry batch: five parallel read tools, then two exclusive write tools on distinct files.',
    affects: 'Mixed file tool rounds with the existing ordered policy and settlement behavior.',
  },
  'pwsh-cold': {
    id: 'tool-execution/pwsh-cold', measures: 'One empty command through PwshLocalExecutor and the local managed subprocess provider.',
    affects: 'Cold PowerShell command execution; excludes ACL sandboxing and persistent terminals.',
  },
  'stdout-spill': {
    id: 'tool-execution/stdout-spill', measures: 'A managed Node child emits ten MiB, retained as a 64 KiB tail plus a complete spill file.',
    affects: 'Large command stdout, including process start, collection, spill writes, and final read.',
  },
}

/** Nearest-rank quantile; samples are always nonempty at the caller. */
function quantile(values: readonly number[], percentile: number): number {
  return [...values].sort((left, right) => left - right)[Math.ceil(values.length * percentile) - 1] as number
}

async function sample(scenario: ToolExecutionScenario): Promise<ToolBenchmarkReport> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-execution-bench-'))
  try {
    const outcome = await runBuiltBenchmarkWorker<ToolBenchmarkReport>({
      worker: WORKER, args: [scenario, root], timeoutMs: 60_000, exposeGc: true,
    })
    if (outcome.timedOut || outcome.signal !== null || outcome.exitCode !== 0 || outcome.report === undefined) {
      throw new Error(`tool execution worker failed: ${JSON.stringify(outcome)}`)
    }
    return outcome.report
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function report(scenario: ToolExecutionScenario, samples: readonly ToolBenchmarkMeasurement[]): Promise<void> {
  const ordered = [...samples].sort((left, right) => left.wallMs - right.wallMs)
  const p50 = ordered[Math.ceil(ordered.length * 0.5) - 1] as ToolBenchmarkMeasurement
  const p95 = ordered[Math.ceil(ordered.length * 0.95) - 1] as ToolBenchmarkMeasurement
  const metrics = samples.flatMap(row => row.metrics)
  const phases = ['prepare', 'policy', 'dispatch', 'finalize', 'settlementWait', 'total'] as const
  const phasesMs = Object.fromEntries(phases.map(phase => [phase, metrics.length === 0 ? null : {
    samples: metrics.length,
    p50: quantile(metrics.map(row => row.phasesMs[phase]), 0.5),
    p95: quantile(metrics.map(row => row.phasesMs[phase]), 0.95),
  }]))
  const summary = {
    scenario, status: 'measured', samples: samples.length, callsPerSample: p50.calls,
    environment: p50.environment, wallMs: { p50: p50.wallMs, p95: p95.wallMs },
    perCallMeanMs: { p50: p50.wallMs / p50.calls, p95: p95.wallMs / p95.calls },
    peakRssMiB: Math.max(...samples.map(row => row.peakRssMiB)),
    retainedHeapBytes: { p50: quantile(samples.map(row => row.retainedHeapBytes), 0.5), p95: quantile(samples.map(row => row.retainedHeapBytes), 0.95) },
    phasesMs,
  }
  recordTimings(CASES[scenario], {
    p50WallMs: { ms: p50.wallMs, cpuMs: p50.cpuMs },
    p95WallMs: { ms: p95.wallMs, cpuMs: p95.cpuMs },
  })
  recordPeakMemory(CASES[scenario], { peakRssMiB: summary.peakRssMiB })
  await appendFile(RAW_REPORT, `${JSON.stringify({ ...summary, rawSamples: samples })}\n`)
  console.log(JSON.stringify({ ...summary, rawReport: RAW_REPORT }))
}

for (const scenario of SCENARIOS) {
  it(`records the ${scenario} execution baseline`, async (context) => {
    const samples: ToolBenchmarkMeasurement[] = []
    for (let attempt = 0; attempt < SAMPLES; attempt += 1) {
      const result = await sample(scenario)
      if (result.status === 'skipped') {
        await mkdir(REPORT_DIRECTORY, { recursive: true })
        await appendFile(RAW_REPORT, `${JSON.stringify(result)}\n`)
        console.log(JSON.stringify(result))
        context.skip(result.reason)
        return
      }
      samples.push(result)
    }
    await report(scenario, samples)
    // Endpoint existence is required; P0 records measurements without uncalibrated timing assertions.
    expect(samples).toHaveLength(SAMPLES)
    expect(samples.every(row => Number.isFinite(row.wallMs) && row.wallMs > 0)).toBe(true)
  })
}
