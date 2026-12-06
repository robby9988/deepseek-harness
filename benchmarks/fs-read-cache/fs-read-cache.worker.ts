/** Built production readText and read-tool comparisons with explicit cache warmth. @module */

import { rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService from '@deepseek-ai/dsh-tools'
import type { ToolExecutionMetrics, ToolResult } from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { ioEnvironment, ioMemoryDelta, ioTimer, retainedIoMemory } from '../support/io-measurement.ts'
import { CACHE_LIMITS, fileText, MODES, RUN_TIMEOUT_MS, SCENARIOS, WARM_READS } from './workload.ts'
import type { ReadCacheMode, ReadCacheScenario } from './workload.ts'
import type { ReadCacheCall, ReadCacheMeasurement } from './types.ts'

function verifyRead(value: string | ToolResult, expected: string): void {
  if (typeof value === 'string') {
    if (value !== expected) throw new Error('Filesystem provider returned different fixture bytes')
    return
  }
  const meta = value.meta
  if (value.isError || meta === undefined || meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('Read tool returned an error or omitted structured file content')
  }
  const lines = meta['lines']
  if (!Array.isArray(lines) || meta['offset'] !== 1 || meta['totalLines'] !== expected.length / 64) {
    throw new Error('Read tool returned an incomplete file window')
  }
  const text = lines.map((line, index) => {
    if (line === null || typeof line !== 'object' || Array.isArray(line)
      || line['number'] !== index + 1 || typeof line['text'] !== 'string') {
      throw new Error('Read tool returned invalid line metadata')
    }
    return line['text']
  }).join('\n') + '\n'
  if (text !== expected) throw new Error('Read tool returned different fixture text')
}

async function measure(scenario: ReadCacheScenario, mode: ReadCacheMode, root: string): Promise<ReadCacheMeasurement> {
  const environment = ioEnvironment()
  const workload = SCENARIOS[scenario]
  const path = join(root, 'fixture.txt')
  const expected = fileText(workload.bytes, 'x')
  await writeFile(path, expected)
  const ctx = new Context()
  const signal = AbortSignal.timeout(RUN_TIMEOUT_MS)
  const metrics: ToolExecutionMetrics[] = []
  let callIndex = 0
  let lastResult: string | ToolResult | undefined
  try {
    await ctx.plugin(LocalFileSystem, { cwd: root, readCache: mode === 'on', ...CACHE_LIMITS })
    if ((ctx.fs as LocalFileSystem).config.readCache !== (mode === 'on')) {
      throw new Error('Built filesystem provider did not apply the requested readCache configuration')
    }
    let read: () => Promise<string | ToolResult>
    if (workload.caller === 'provider') {
      const target = await ctx.fs.resolve(path, { signal })
      read = () => ctx.fs.readText(target, signal)
    } else {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolsService, { executionMetrics: true })
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
      await ctx.plugin(ToolFs, { readImage: false, edit: false, applyPatch: false })
      ctx.on('tools/metrics', (metric) => { metrics.push(metric); return undefined })
      read = async () => {
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call', id: brandString<ToolCallId>(`read-cache-${callIndex++}`),
            name: 'read', arguments: JSON.stringify({ file_path: 'fixture.txt' }),
          }], signal,
        })
        const result = batch.results[0]?.result
        if (batch.results.length !== 1 || result === undefined) throw new Error('Read tool returned no single result')
        return result
      }
    }
    const timedRead = async (): Promise<ReadCacheCall> => {
      const before = metrics.length
      const timer = ioTimer()
      lastResult = await read()
      const interval = timer.finish()
      verifyRead(lastResult, expected)
      if (metrics.length !== before + (workload.caller === 'tool' ? 1 : 0)) {
        throw new Error('Read tool metrics count differs from completed calls')
      }
      return { ...interval, metrics: metrics[before] ?? null }
    }
    const memoryBefore = await retainedIoMemory()
    const cold = await timedRead()
    const warm: ReadCacheCall[] = []
    for (let index = 0; index < WARM_READS; index++) warm.push(await timedRead())
    const memoryAfter = await retainedIoMemory()
    const peakRssMiB = process.resourceUsage().maxRSS / 1024
    // Keep the final consumer result reachable across GC without retaining ten decoded copies.
    if (lastResult === undefined) throw new Error('Read cache benchmark produced no final result')
    verifyRead(lastResult, expected)
    const replacement = fileText(workload.bytes, 'y')
    const replacementPath = join(root, 'replacement.txt')
    await writeFile(replacementPath, replacement)
    await rename(replacementPath, path)
    verifyRead(await read(), replacement)
    signal.throwIfAborted()
    return {
      mode, scenario, environment, cacheLimits: CACHE_LIMITS, inputBytes: workload.bytes, cold, warm,
      warmCallSum: warm.reduce((sum, row) => ({ wallMs: sum.wallMs + row.wallMs, cpuMs: sum.cpuMs + row.cpuMs }), { wallMs: 0, cpuMs: 0 }),
      memoryBefore, memoryAfter, retainedDelta: ioMemoryDelta(memoryBefore, memoryAfter), peakRssMiB,
      verification: { reads: 1 + WARM_READS, identical: true, replacementObserved: true },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-tools': import.meta.resolve('@deepseek-ai/dsh-tools'),
  '@deepseek-ai/dsh-tool-fs': import.meta.resolve('@deepseek-ai/dsh-tool-fs'),
  '@deepseek-ai/dsh-fs-local': import.meta.resolve('@deepseek-ai/dsh-fs-local'),
})
const scenario = process.argv[2]
const mode = process.argv[3]
const root = process.argv[4]
if (scenario === undefined || !Object.hasOwn(SCENARIOS, scenario)
  || mode === undefined || !MODES.some(candidate => candidate === mode)
  || root === undefined || !isAbsolute(root)) {
  throw new Error('usage: fs-read-cache.worker.js <scenario> <off|on> <absolute-private-root>')
}
console.log(JSON.stringify(await measure(scenario as ReadCacheScenario, mode as ReadCacheMode, root)))
