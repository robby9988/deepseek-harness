/** Built local subprocess collection with real pipe output, bounded spill, and passive observations. @module */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { ioEnvironment, ioMemory, ioMemoryDelta, ioTimer, retainedIoMemory } from '../support/io-measurement.ts'
import type { IoMemoryBytes } from '../support/io-measurement.ts'
import {
  ASYNC_BUFFER_BYTES, EVENT_LOOP_RESOLUTION_MS, MEMORY_SAMPLE_MS, MODES, outputChunk,
  PRODUCER_CHUNK_BYTES, RETAINED_BYTES, RUN_TIMEOUT_MS, SPILL_MAX_BYTES, STDOUT_BYTES,
} from './workload.ts'
import type { SpillMode } from './workload.ts'
import type { SpillMeasurement } from './types.ts'

function waitReady(stream: Readable, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let text = ''
    const finish = (error?: Error): void => {
      stream.off('data', data)
      stream.off('end', ended)
      stream.off('error', failed)
      signal.removeEventListener('abort', aborted)
      if (error === undefined) resolve()
      else reject(error)
    }
    const data = (chunk: Buffer): void => {
      text += chunk.toString('utf8')
      if (text === 'READY\n') finish()
      else if (text.length > 6 || !'READY\n'.startsWith(text)) finish(new Error('Output fixture returned an invalid ready message'))
    }
    const ended = (): void => finish(new Error('Output fixture closed stderr before readiness'))
    const failed = (error: Error): void => finish(error)
    const aborted = (): void => finish(new Error('Output fixture readiness was cancelled'))
    stream.on('data', data).once('end', ended).once('error', failed)
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}

async function verifyOutput(path: string, text: string, nextOffset: number): Promise<SpillMeasurement['output']> {
  const spilledBytes = (await stat(path)).size
  if (spilledBytes !== STDOUT_BYTES || nextOffset !== STDOUT_BYTES || Buffer.byteLength(text) !== RETAINED_BYTES) {
    throw new Error('Subprocess did not retain the bounded tail and complete spill file')
  }
  const expected = createHash('sha256')
  const tail: Buffer[] = []
  for (let index = 0; index < STDOUT_BYTES / PRODUCER_CHUNK_BYTES; index++) {
    const chunk = outputChunk(index)
    expected.update(chunk)
    if (index >= (STDOUT_BYTES - RETAINED_BYTES) / PRODUCER_CHUNK_BYTES) tail.push(chunk)
  }
  if (text !== Buffer.concat(tail).toString('utf8')) throw new Error('Subprocess retained a different stdout tail')
  const actual = createHash('sha256')
  for await (const chunk of createReadStream(path, { highWaterMark: ASYNC_BUFFER_BYTES })) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Spill verification received non-buffer file data')
    actual.update(chunk)
  }
  const sha256 = actual.digest('hex')
  if (sha256 !== expected.digest('hex')) throw new Error('Subprocess full-spill content differs from emitted bytes')
  return {
    emittedBytes: nextOffset, retainedBytes: Buffer.byteLength(text), spilledBytes, sha256,
    producerChunkBytes: PRODUCER_CHUNK_BYTES, asyncBufferBytes: ASYNC_BUFFER_BYTES, spillMaxBytes: SPILL_MAX_BYTES,
  }
}

async function measure(mode: SpillMode, root: string): Promise<SpillMeasurement> {
  const environment = ioEnvironment()
  const ctx = new Context()
  const signal = AbortSignal.timeout(RUN_TIMEOUT_MS)
  let running: SubprocessHandle | undefined
  const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS })
  let memoryTimer: ReturnType<typeof setInterval> | undefined
  try {
    const spillRoot = join(root, 'spill')
    await mkdir(spillRoot, { mode: 0o700 })
    await ctx.plugin(LocalSubprocessRuntime, { asyncSpill: mode === 'on', asyncSpillBufferBytes: ASYNC_BUFFER_BYTES })
    const subprocess = ctx.subprocess as LocalSubprocessRuntime
    if (subprocess.config.asyncSpill !== (mode === 'on') || subprocess.config.asyncSpillBufferBytes !== ASYNC_BUFFER_BYTES) {
      throw new Error('Built subprocess provider did not apply the requested async spill configuration')
    }
    subprocess.internals.spillDir = spillRoot
    const memoryBefore = await retainedIoMemory()
    const startupTimer = ioTimer()
    running = ctx.subprocess.spawn({
      argv: [process.execPath, join(import.meta.dirname, 'stdout-fixture.js')], cwd: root, signal,
      stdio: { stdin: 'pipe', stdout: { maxBytes: RETAINED_BYTES, spill: { maxBytes: SPILL_MAX_BYTES } }, stderr: 'pipe' },
      graceMs: 1000,
    })
    const stderr = running.stderr
    const stdin = running.stdin
    if (stderr === undefined || stdin === undefined) throw new Error('Subprocess omitted requested handshake pipes')
    const pipeErrors: Error[] = []
    stderr.on('error', error => pipeErrors.push(error))
    const inputFailure = new Promise<never>((_resolve, reject) => { stdin.on('error', reject) })
    await Promise.race([
      waitReady(stderr, signal),
      running.done.then(() => { throw new Error('Output fixture exited before its start request') }),
      inputFailure,
    ])
    const startup = startupTimer.finish()
    histogram.enable()
    // Timer arming and the final queued-timer drain are outside production-operation timing.
    await delay(2 * EVENT_LOOP_RESOLUTION_MS, undefined, { signal })
    histogram.reset()
    let memorySamples = 0
    const observedPeak: IoMemoryBytes = { ...ioMemory() }
    const sampleMemory = (): void => {
      const value = ioMemory()
      Object.assign(observedPeak, {
        heapUsed: Math.max(observedPeak.heapUsed, value.heapUsed),
        external: Math.max(observedPeak.external, value.external),
        arrayBuffers: Math.max(observedPeak.arrayBuffers, value.arrayBuffers),
      })
      memorySamples++
    }
    sampleMemory()
    memoryTimer = setInterval(sampleMemory, MEMORY_SAMPLE_MS)
    const utilizationBefore = performance.eventLoopUtilization()
    const timer = ioTimer()
    stdin.end('GO\n')
    const outcome = await Promise.race([running.done, inputFailure])
    const collected = running.collected.stdout?.readFrom(0)
    const transfer = timer.finish()
    const utilization = performance.eventLoopUtilization(utilizationBefore)
    clearInterval(memoryTimer)
    memoryTimer = undefined
    sampleMemory()
    await delay(2 * EVENT_LOOP_RESOLUTION_MS, undefined, { signal })
    histogram.disable()
    const count = histogram.count
    const eventLoop = {
      resolutionMs: EVENT_LOOP_RESOLUTION_MS, count, utilization,
      p50Ms: count === 0 ? null : histogram.percentile(50) / 1e6,
      p95Ms: count === 0 ? null : histogram.percentile(95) / 1e6,
      maxMs: count === 0 ? null : histogram.max / 1e6,
    }
    const memoryAfter = await retainedIoMemory()
    const peakRssMiB = process.resourceUsage().maxRSS / 1024
    signal.throwIfAborted()
    if (outcome.exitCode !== 0 || outcome.signal !== null || pipeErrors.length > 0
      || collected?.spillPath === undefined || !collected.lossy) {
      throw new Error(`Subprocess spill sample failed: ${JSON.stringify({ outcome, pipeErrors, spillPath: collected?.spillPath })}`)
    }
    const output = await verifyOutput(collected.spillPath, collected.text, collected.nextOffset)
    signal.throwIfAborted()
    return {
      mode, environment, startup, transfer, eventLoop, memoryBefore, memoryAfter,
      retainedDelta: ioMemoryDelta(memoryBefore, memoryAfter), observedPeak, memorySamples, peakRssMiB, output,
    }
  } finally {
    if (memoryTimer !== undefined) clearInterval(memoryTimer)
    histogram.disable()
    try {
      if (running !== undefined) {
        running.terminate()
        if (!await running.waitForExit(AbortSignal.timeout(5000))) throw new Error('Subprocess spill worker did not observe managed child exit')
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-subprocess-local': import.meta.resolve('@deepseek-ai/dsh-subprocess-local'),
})
const mode = process.argv[2]
const root = process.argv[3]
if (mode === undefined || !MODES.some(candidate => candidate === mode) || root === undefined || !isAbsolute(root)) {
  throw new Error('usage: subprocess-spill.worker.js <off|on> <absolute-private-root>')
}
console.log(JSON.stringify(await measure(mode as SpillMode, root)))
