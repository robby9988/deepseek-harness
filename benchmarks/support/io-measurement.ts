/** Shared clocks, memory endpoints, and descriptive statistics for built I/O workers. @module */

import { availableParallelism, cpus, release } from 'node:os'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'

/** Worker wall time and process CPU measured over the same interval; child CPU is excluded. */
export interface IoInterval {
  readonly wallMs: number
  readonly cpuMs: number
}

/** Node-managed allocations at one observation; external includes arrayBuffers. */
export interface IoMemoryBytes {
  readonly heapUsed: number
  readonly external: number
  readonly arrayBuffers: number
}

/** Facts required to compare workers on the same runtime and execution host. */
export interface IoEnvironment {
  readonly platform: NodeJS.Platform
  readonly architecture: string
  readonly release: string
  readonly node: string
  readonly v8: string
  readonly cpuModel: string
  readonly parallelism: number
}

/**
 * Capture the worker's platform and runtime without including discovery in a timed operation.
 * @returns Environment shared by every measurement in this worker.
 */
export function ioEnvironment(): IoEnvironment {
  return {
    platform: process.platform, architecture: process.arch, release: release(), node: process.versions.node,
    v8: process.versions.v8, cpuModel: cpus()[0]?.model ?? 'unknown', parallelism: availableParallelism(),
  }
}

/**
 * Start a production-operation timer after fixture setup.
 * @returns A finish operation capturing wall time and process CPU before validation.
 */
export function ioTimer(): { finish(): IoInterval } {
  const cpuStart = process.cpuUsage()
  const start = performance.now()
  return { finish() {
    const wallMs = performance.now() - start
    const cpu = process.cpuUsage(cpuStart)
    return { wallMs, cpuMs: (cpu.user + cpu.system) / 1000 }
  } }
}

/**
 * Observe Node allocations without forcing garbage collection.
 * @returns Byte counters; these are observations, not allocation high-water marks.
 */
export function ioMemory(): IoMemoryBytes {
  const { heapUsed, external, arrayBuffers } = process.memoryUsage()
  return { heapUsed, external, arrayBuffers }
}

/**
 * Observe retained allocations after two explicit collections, outside timed work.
 * @returns Memory while the caller keeps its intended production objects reachable.
 */
export async function retainedIoMemory(): Promise<IoMemoryBytes> {
  if (global.gc === undefined) throw new Error('I/O benchmark workers require --expose-gc')
  global.gc()
  await scheduler.yield()
  global.gc()
  return ioMemory()
}

/**
 * Subtract comparable memory observations; negative deltas remain visible.
 * @param before - Baseline allocation counters.
 * @param after - Post-operation allocation counters.
 * @returns Per-counter byte differences without combining overlapping counters.
 */
export function ioMemoryDelta(before: IoMemoryBytes, after: IoMemoryBytes): IoMemoryBytes {
  return {
    heapUsed: after.heapUsed - before.heapUsed,
    external: after.external - before.external,
    arrayBuffers: after.arrayBuffers - before.arrayBuffers,
  }
}

/**
 * Select nearest-rank quantiles, preserving associated CPU or diagnostic fields.
 * @param samples - Nonempty observations.
 * @param value - Numeric ordering value.
 * @returns Sample count and the original P50/P95 observations.
 */
export function ioDistribution<T>(samples: readonly T[], value: (sample: T) => number): { samples: number; p50: T; p95: T } {
  if (samples.length === 0) throw new Error('I/O benchmark distribution is empty')
  const ordered = [...samples].sort((left, right) => value(left) - value(right))
  return {
    samples: samples.length,
    p50: ordered[Math.ceil(ordered.length * 0.5) - 1]!,
    p95: ordered[Math.ceil(ordered.length * 0.95) - 1]!,
  }
}
