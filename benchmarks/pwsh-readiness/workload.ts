/** Fixed workload and deadlines for persistent PowerShell readiness comparisons. @module */

/** Independent sessions per configuration; each session lives in a fresh Node worker. */
export const ROUNDS = 5
/** Sequential commands retained in one initialized PowerShell session. */
export const WARM_CALLS = 20
/** Tool command used to separate first-call shell creation from the warm series. */
export const COLD_COMMAND = "Write-Output 'ready'"
/** A persistent counter independently detects missing or repeated warm commands. */
export const WARM_COMMAND = "$global:DSH_BENCH_COUNT += 1; Write-Output 'ready'"
/** The compared deployment switch; no timing budgets vary through environment variables. */
export const MODES = ['off', 'on'] as const
/** Configuration selector accepted by the compiled worker. */
export type ReadinessMode = typeof MODES[number]
/** Worker-owned cancellation leaves time for process cleanup before the parent's deadline. */
export const RUN_TIMEOUT_MS = 330_000
/** Parent deadline including provider teardown and final JSON reporting. */
export const WORKER_TIMEOUT_MS = 360_000
/** Production readiness defaults, with a longer cold-start deadline and bounded cleanup grace. */
export const TERMINAL_CONFIG = {
  shellDialect: 'pwsh' as const,
  rows: 40,
  cols: 160,
  scrollbackLines: 10_000,
  scrollbackMaxBytes: 4 * 1024 * 1024,
  maxReadBytes: 256 * 1024,
  pollIntervalMs: 50,
  exactProbeAfterMs: 150,
  idleSilenceMs: 3_000,
  handoffGraceMs: 500,
  promptTailGraceMs: 0,
  timeoutMs: 300_000,
  disposeGraceMs: 1_000,
}
