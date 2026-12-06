/** Plain-Node process reports for the local stdout spill comparison. @module */

import type { IoEnvironment, IoInterval, IoMemoryBytes } from '../support/io-measurement.ts'
import type { SpillMode } from './workload.ts'

/** Histogram observations include the final queued timer drain after collection resolves. */
export interface SpillEventLoop {
  readonly resolutionMs: number
  readonly count: number
  readonly p50Ms: number | null
  readonly p95Ms: number | null
  readonly maxMs: number | null
  /** Event-loop utilization covers only the timed transfer interval. */
  readonly utilization: { readonly active: number; readonly idle: number; readonly utilization: number }
}

/** One complete twenty-MiB real subprocess emission, collection, and full-spill close. */
export interface SpillMeasurement {
  readonly mode: SpillMode
  readonly environment: IoEnvironment
  readonly startup: IoInterval
  readonly transfer: IoInterval
  readonly eventLoop: SpillEventLoop
  readonly memoryBefore: IoMemoryBytes
  readonly memoryAfter: IoMemoryBytes
  readonly retainedDelta: IoMemoryBytes
  /** Sampled allocation maxima during transfer; blocking can hide higher transients. */
  readonly observedPeak: IoMemoryBytes
  readonly memorySamples: number
  /** Worker high-water RSS through post-transfer GC, before full-file hashing and disposal. */
  readonly peakRssMiB: number
  readonly output: {
    readonly emittedBytes: number
    readonly retainedBytes: number
    readonly spilledBytes: number
    readonly sha256: string
    readonly producerChunkBytes: number
    readonly asyncBufferBytes: number
    readonly spillMaxBytes: number
  }
}
