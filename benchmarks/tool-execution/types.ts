/** JSON reports returned by the isolated tool execution worker. @module */

import type { ToolExecutionMetrics } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionScenario } from './workload.ts'

/** Host facts needed to interpret or reproduce one sample. */
export interface ToolBenchmarkEnvironment {
  readonly platform: NodeJS.Platform
  readonly architecture: string
  readonly node: string
  readonly v8: string
  readonly cpuModel: string
  readonly parallelism: number
}

/** Successful sample; setup, independent file verification, and teardown are outside wallMs and cpuMs. */
export interface ToolBenchmarkMeasurement {
  readonly status: 'measured'
  readonly scenario: ToolExecutionScenario
  readonly environment: ToolBenchmarkEnvironment
  readonly wallMs: number
  /** Worker CPU over the same interval; spawned subprocess CPU is excluded. */
  readonly cpuMs: number
  /** Whole worker peak RSS, including module loading and setup, in MiB. */
  readonly peakRssMiB: number
  readonly retainedHeapBytes: number
  readonly calls: number
  readonly metrics: readonly ToolExecutionMetrics[]
  readonly output?: { readonly emittedBytes: number; readonly retainedBytes: number; readonly spilledBytes: number }
  readonly executable?: string
}

/** Missing optional executable; the benchmark runner reports this as skipped, never as a zero-time success. */
export interface ToolBenchmarkSkipped {
  readonly status: 'skipped'
  readonly scenario: ToolExecutionScenario
  readonly environment: ToolBenchmarkEnvironment
  readonly reason: string
}

/** Complete worker wire report. */
export type ToolBenchmarkReport = ToolBenchmarkMeasurement | ToolBenchmarkSkipped
