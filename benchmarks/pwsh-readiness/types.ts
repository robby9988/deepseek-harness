/** JSON results produced by the persistent PowerShell readiness worker. @module */

import type { TerminalWaitReason } from '@deepseek-ai/dsh-terminal'
import type { ToolExecutionMetrics } from '@deepseek-ai/dsh-tools'
import type { ReadinessMode, TERMINAL_CONFIG } from './workload.ts'

/** Worker wall time and process CPU over the same interval; child CPU is excluded. */
export interface MeasuredInterval {
  readonly wallMs: number
  readonly cpuMs: number
}

/** Runtime facts needed to compare samples on the same execution host. */
export interface ReadinessEnvironment {
  readonly platform: NodeJS.Platform
  readonly architecture: string
  readonly release: string
  readonly node: string
  readonly v8: string
  readonly cpuModel: string
  readonly parallelism: number
  readonly terminal: typeof TERMINAL_CONFIG
  readonly transport: 'conpty-bundled-openconsole' | 'posix-pty'
}

/** Observed intervals for one real tool call; absent output evidence remains null. */
export interface ReadinessCall extends MeasuredInterval {
  readonly callId: string
  readonly endToTerminal: MeasuredInterval | null
  readonly promptToTerminal: MeasuredInterval | null
  readonly terminalToTool: MeasuredInterval | null
  readonly sends: number
  readonly foregroundInspections: number
  readonly waitReasons: readonly TerminalWaitReason[]
  readonly metrics: ToolExecutionMetrics
}

/** PowerShell-produced facts read outside the timed cold and warm intervals. */
export interface ShellFacts {
  readonly version: string
  readonly psReadLine: string
  readonly pid: number
  readonly cwd: string
  readonly keep: string
  readonly count: number
}

/** Successful fresh-worker run, with one cold call and twenty calls in the same warm shell. */
export interface ReadinessMeasurement {
  readonly status: 'measured'
  readonly mode: ReadinessMode
  readonly environment: ReadinessEnvironment
  readonly executable: string
  readonly shell: ShellFacts
  readonly terminalPid: number | null
  readonly cold: ReadinessCall
  readonly warm: readonly ReadinessCall[]
  readonly warmTotal: MeasuredInterval
  /** Worker peak RSS through post-verification GC, before provider disposal and JSON reporting. */
  readonly peakRssMiB: number
  /** Post-GC difference with live composition, session, metrics, and measurement records still referenced. */
  readonly retainedHeapBytes: number
}

/** Missing optional executable; an invalid or failing executable is a benchmark failure. */
export interface ReadinessSkipped {
  readonly status: 'skipped'
  readonly mode: ReadinessMode
  readonly environment: ReadinessEnvironment
  readonly reason: string
}

/** Report crossing the compiled worker's stdout boundary. */
export type ReadinessReport = ReadinessMeasurement | ReadinessSkipped
