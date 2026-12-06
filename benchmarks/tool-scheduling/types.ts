/** Complete JSON evidence returned by one isolated scheduling worker. @module */
import type { SchedulingMode, SchedulingScenario } from './workload.ts'

/** Memory at a named endpoint; external already includes ArrayBuffer backing stores. */
export interface SchedulingMemory {
  readonly heapUsed: number
  readonly external: number
  readonly arrayBuffers: number
  readonly rss: number
}

/** One real native-batch execution, excluding setup, independent verification, and disposal. */
export interface SchedulingMeasurement {
  readonly scenario: SchedulingScenario
  readonly mode: SchedulingMode
  readonly environment: {
    readonly platform: string
    readonly architecture: string
    readonly node: string
    readonly v8: string
    readonly cpuModel: string
    readonly parallelism: number
  }
  readonly wallMs: number
  readonly cpuMs: number
  readonly peakRssMiB: number
  readonly before: SchedulingMemory
  readonly retained: SchedulingMemory
  readonly retainedDelta: SchedulingMemory
  readonly calls: number
  /** Timed synthetic capability counters; null for the uninstrumented shipped glob path. */
  readonly acquisitions: number | null
  readonly preparations: number | null
  /** Separate untimed glob validation batch; these are not the timed batch's counts. */
  readonly verificationCounts: { readonly directoryChecks: number; readonly subprocessSpawns: number } | null
  readonly runtime: {
    readonly workerSha256: string
    readonly toolsLibSha256: Readonly<Record<string, string>>
    readonly searchLibSha256: Readonly<Record<string, string>>
    readonly entries: Readonly<Record<string, string>>
  }
}
