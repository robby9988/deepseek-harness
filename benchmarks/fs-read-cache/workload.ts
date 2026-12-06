/** Fixed filesystem workloads and deadlines for same-build cache comparisons. @module */

/** Independent fresh workers per configuration and workload. */
export const ROUNDS = 5
/** Reads after the first cache-cold read in each worker. */
export const WARM_READS = 10
/** Same-build disabled and enabled configurations, ordered alternately by the parent. */
export const MODES = ['off', 'on'] as const
/** Cache configuration selector accepted by the compiled worker. */
export type ReadCacheMode = typeof MODES[number]
/** Fixed caller paths and payload sizes; provider cases exclude target resolution. */
export const SCENARIOS = {
  'provider-4k': { caller: 'provider', bytes: 4 * 1024 },
  'provider-64k': { caller: 'provider', bytes: 64 * 1024 },
  'provider-1m': { caller: 'provider', bytes: 1024 * 1024 },
  'tool-16k': { caller: 'tool', bytes: 16 * 1024 },
} as const
/** Workload selector accepted by the compiled worker. */
export type ReadCacheScenario = keyof typeof SCENARIOS
/** Explicit production defaults, identical in both configurations. */
export const CACHE_LIMITS = {
  readCacheMaxBytes: 64 * 1024 * 1024,
  readCacheMaxFileBytes: 2 * 1024 * 1024,
  readCacheMaxEntries: 1024,
}
/** Worker cancellation bounds filesystem and tool work before parent cleanup. */
export const RUN_TIMEOUT_MS = 30_000
/** Parent deadline includes setup, validation, plugin disposal, and JSON output. */
export const WORKER_TIMEOUT_MS = 60_000

/**
 * Create an exact-byte ASCII text fixture with sixty-three characters per line.
 * @param bytes - Payload size divisible by sixty-four.
 * @param character - Single ASCII character used for a stable or replacement generation.
 * @returns Newline-terminated fixed-width text.
 */
export function fileText(bytes: number, character: 'x' | 'y'): string {
  return `${character.repeat(63)}\n`.repeat(bytes / 64)
}
