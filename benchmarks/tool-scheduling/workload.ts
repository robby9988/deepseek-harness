/** Fixed inputs for native-batch scheduling and shared read acquisition. @module */

/** Independent workers per mode; five samples provide exploratory, uncalibrated quantiles. */
export const ROUNDS = 5
/** The candidate's flags are both absent, or both explicitly enabled. */
export const MODES = ['off', 'on'] as const
/** Config selection sent to one compiled worker. */
export type SchedulingMode = typeof MODES[number]
/** Distinct measured paths through the real tool service. */
export const SCENARIOS = ['noop', 'mixed-seven', 'duplicate-read', 'glob-duplicate'] as const
/** Fixed workload selector sent to one compiled worker. */
export type SchedulingScenario = typeof SCENARIOS[number]
/** Sequential calls amortize timer resolution while retaining pipeline costs. */
export const NOOP_CALLS = 100
/** Simultaneous same-argument reads in the acquisition-sharing scenario. */
export const DUPLICATE_CALLS = 10
/** Synthetic file content: 1,024 fixed 64-byte UTF-8 lines. */
export const FILE_TEXT = `${'x'.repeat(63)}\n`.repeat(1024)
/** Files beneath the synthetic tree searched by the shipped glob tool. */
export const GLOB_FILES = 100
/** A fresh worker owns setup, measurement, verification, and teardown within this deadline. */
export const WORKER_TIMEOUT_MS = 60_000
