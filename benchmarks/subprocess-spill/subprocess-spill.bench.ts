/** Observational same-build comparisons of synchronous and asynchronous local output spill. @module */

import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { it } from 'vitest'
import { ioDistribution } from '../support/io-measurement.ts'
import { sampleIoWorker } from '../support/io-report.ts'
import { recordPeakMemory, recordTimings, REPORT_DIRECTORY } from '../support/scaling-report.ts'
import type { BenchmarkCase, Timing } from '../support/scaling-report.ts'
import type { SpillMeasurement } from './types.ts'
import { MODES, ROUNDS, WORKER_TIMEOUT_MS } from './workload.ts'
import type { SpillMode } from './workload.ts'

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'subprocess-spill', 'subprocess-spill.worker.js')
const RAW_REPORT = join(REPORT_DIRECTORY, 'subprocess-spill.jsonl')

async function summarize(mode: SpillMode, rows: readonly SpillMeasurement[]) {
  if (rows.length !== ROUNDS || rows.some(row => row.output.sha256 !== rows[0]!.output.sha256)) {
    throw new Error('Subprocess spill series has incomplete samples or different output')
  }
  const startup = ioDistribution(rows.map(row => row.startup), row => row.wallMs)
  const transfer = ioDistribution(rows.map(row => row.transfer), row => row.wallMs)
  const memory = (field: 'retainedDelta' | 'observedPeak') => Object.fromEntries(
    (['heapUsed', 'external', 'arrayBuffers'] as const).map(key => [key, ioDistribution(rows.map(row => row[field][key]), value => value)]),
  )
  const eventLoop = (field: 'maxMs' | 'p95Ms') => {
    const values = rows.flatMap(row => row.eventLoop[field] === null ? [] : [row.eventLoop[field]])
    return values.length === 0 ? null : ioDistribution(values, value => value)
  }
  const summary = {
    kind: 'summary', mode, workers: rows.length, environment: rows[0]!.environment, output: rows[0]!.output,
    startup, transfer, transferCpuMs: ioDistribution(rows.map(row => row.transfer.cpuMs), value => value),
    eventLoop: {
      resolutionMs: rows[0]!.eventLoop.resolutionMs,
      counts: rows.map(row => row.eventLoop.count), maxMs: eventLoop('maxMs'), p95Ms: eventLoop('p95Ms'),
    },
    peakRssMiB: Math.max(...rows.map(row => row.peakRssMiB)),
    retainedDelta: memory('retainedDelta'), observedPeak: memory('observedPeak'),
    memorySamples: rows.map(row => row.memorySamples),
  }
  const benchmark: BenchmarkCase = {
    id: `subprocess-spill/${mode}`,
    measures: 'One real Node child emitting twenty MiB into local collect-mode spill, across five fresh workers.',
    affects: 'Time and worker resources from requesting stdout emission through complete output collection and spill close.',
  }
  const timings: Record<string, Timing> = {}
  for (const [name, values] of Object.entries({ startup, transfer })) {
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

it('compares twenty MiB of real subprocess stdout with async spill off and on', async () => {
  await mkdir(REPORT_DIRECTORY, { recursive: true })
  const samples: Record<SpillMode, SpillMeasurement[]> = { off: [], on: [] }
  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 === 0 ? MODES : [...MODES].reverse()
    for (const mode of order) {
      const row = await sampleIoWorker<SpillMeasurement>({
        worker: WORKER, args: [mode], timeoutMs: WORKER_TIMEOUT_MS, report: RAW_REPORT,
        round, scenario: 'stdout-20m', mode,
      })
      if (row.mode !== mode) throw new Error('Subprocess spill worker returned a different configuration')
      samples[mode].push(row)
    }
  }
  const off = await summarize('off', samples.off)
  const on = await summarize('on', samples.on)
  if (off.output.sha256 !== on.output.sha256) throw new Error('Subprocess spill configurations retained different bytes')
  const comparison = {
    kind: 'comparison', transferP50Ratio: on.transfer.p50.wallMs / off.transfer.p50.wallMs,
    transferP95Ratio: on.transfer.p95.wallMs / off.transfer.p95.wallMs,
    transferCpuP50Ratio: on.transferCpuMs.p50 / off.transferCpuMs.p50,
  }
  await appendFile(RAW_REPORT, `${JSON.stringify(comparison)}\n`)
  console.log(JSON.stringify(comparison))
}, ROUNDS * MODES.length * WORKER_TIMEOUT_MS + 30_000)
