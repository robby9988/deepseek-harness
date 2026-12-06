/** Observational same-build off/on comparisons for verified small-file reads. @module */

import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { it } from 'vitest'
import { ioDistribution } from '../support/io-measurement.ts'
import { sampleIoWorker } from '../support/io-report.ts'
import { recordPeakMemory, recordTimings, REPORT_DIRECTORY } from '../support/scaling-report.ts'
import type { BenchmarkCase, Timing } from '../support/scaling-report.ts'
import type { ReadCacheMeasurement } from './types.ts'
import { MODES, ROUNDS, SCENARIOS, WARM_READS, WORKER_TIMEOUT_MS } from './workload.ts'
import type { ReadCacheMode, ReadCacheScenario } from './workload.ts'

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'fs-read-cache', 'fs-read-cache.worker.js')
const RAW_REPORT = join(REPORT_DIRECTORY, 'fs-read-cache.jsonl')
const PHASES = ['prepare', 'policy', 'dispatch', 'finalize', 'settlementWait', 'total'] as const

async function summarize(scenario: ReadCacheScenario, mode: ReadCacheMode, rows: readonly ReadCacheMeasurement[]) {
  if (rows.length !== ROUNDS || rows.some(row => row.warm.length !== WARM_READS)) {
    throw new Error('Read cache series has an incomplete sample count')
  }
  const cold = ioDistribution(rows.map(row => row.cold), row => row.wallMs)
  const warm = ioDistribution(rows.flatMap(row => row.warm), row => row.wallMs)
  const warmCallSum = ioDistribution(rows.map(row => row.warmCallSum), row => row.wallMs)
  const metrics = rows.flatMap(row => row.warm.flatMap(call => call.metrics === null ? [] : [call.metrics]))
  const summary = {
    kind: 'summary', scenario, mode, workers: rows.length, warmReadsPerWorker: WARM_READS,
    environment: rows[0]!.environment, inputBytes: rows[0]!.inputBytes, cacheLimits: rows[0]!.cacheLimits,
    cold, warm, warmCallSum,
    phasesMs: metrics.length === 0 ? null : Object.fromEntries(PHASES.map(phase => [phase, ioDistribution(metrics.map(row => row.phasesMs[phase]), value => value)])),
    peakRssMiB: Math.max(...rows.map(row => row.peakRssMiB)),
    retainedDelta: Object.fromEntries(['heapUsed', 'external', 'arrayBuffers'].map(key => [
      key, ioDistribution(rows.map(row => row.retainedDelta[key as keyof typeof row.retainedDelta]), value => value),
    ])),
  }
  const benchmark: BenchmarkCase = {
    id: `fs-read-cache/${scenario}/${mode}`,
    measures: 'One cache-cold read and ten verified warm reads per worker, across five fresh workers.',
    affects: SCENARIOS[scenario].caller === 'provider'
      ? 'Local readText completion, including the selected provider version and permission checks.'
      : 'Real read-tool completion, including target resolution, provider reads, and output rendering.',
  }
  const timings: Record<string, Timing> = {}
  for (const [name, values] of Object.entries({ cold, warm, warmCallSum })) {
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

it('compares fixed provider and real-tool reads with the local read cache off and on', async () => {
  await mkdir(REPORT_DIRECTORY, { recursive: true })
  for (const scenario of Object.keys(SCENARIOS) as ReadCacheScenario[]) {
    const samples: Record<ReadCacheMode, ReadCacheMeasurement[]> = { off: [], on: [] }
    for (let round = 0; round < ROUNDS; round++) {
      const order = round % 2 === 0 ? MODES : [...MODES].reverse()
      for (const mode of order) {
        const row = await sampleIoWorker<ReadCacheMeasurement>({
          worker: WORKER, args: [scenario, mode], timeoutMs: WORKER_TIMEOUT_MS, report: RAW_REPORT,
          round, scenario, mode,
        })
        if (row.mode !== mode || row.scenario !== scenario) throw new Error('Read cache worker returned a different workload')
        samples[mode].push(row)
      }
    }
    const off = await summarize(scenario, 'off', samples.off)
    const on = await summarize(scenario, 'on', samples.on)
    const comparison = {
      kind: 'comparison', scenario, warmP50Ratio: on.warm.p50.wallMs / off.warm.p50.wallMs,
      warmP95Ratio: on.warm.p95.wallMs / off.warm.p95.wallMs,
      warmCallSumP50Ratio: on.warmCallSum.p50.wallMs / off.warmCallSum.p50.wallMs,
      coldP50Ratio: on.cold.p50.wallMs / off.cold.p50.wallMs,
    }
    await appendFile(RAW_REPORT, `${JSON.stringify(comparison)}\n`)
    console.log(JSON.stringify(comparison))
  }
}, Object.keys(SCENARIOS).length * ROUNDS * MODES.length * WORKER_TIMEOUT_MS + 30_000)
