/** Raw filesystem cache comparison reports crossing the worker stdout boundary. @module */

import type { ToolExecutionMetrics } from '@deepseek-ai/dsh-tools'
import type { IoEnvironment, IoInterval, IoMemoryBytes } from '../support/io-measurement.ts'
import type { CACHE_LIMITS, ReadCacheMode, ReadCacheScenario } from './workload.ts'

/** One measured read and, for real tools, its pipeline's independently observed phases. */
export interface ReadCacheCall extends IoInterval {
  readonly metrics: ToolExecutionMetrics | null
}

/** A completed isolated caller with one cache-cold read and ten warm reads. */
export interface ReadCacheMeasurement {
  readonly mode: ReadCacheMode
  readonly scenario: ReadCacheScenario
  readonly environment: IoEnvironment
  readonly cacheLimits: typeof CACHE_LIMITS
  readonly inputBytes: number
  readonly cold: ReadCacheCall
  readonly warm: readonly ReadCacheCall[]
  /** Sum of timed warm calls, excluding the equality checks between them. */
  readonly warmCallSum: IoInterval
  readonly memoryBefore: IoMemoryBytes
  readonly memoryAfter: IoMemoryBytes
  readonly retainedDelta: IoMemoryBytes
  /** Worker high-water RSS through warm-read GC, before mutation checks and disposal. */
  readonly peakRssMiB: number
  readonly verification: {
    readonly reads: number
    readonly identical: true
    readonly replacementObserved: true
  }
}
