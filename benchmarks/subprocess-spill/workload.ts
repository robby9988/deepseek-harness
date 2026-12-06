/** Fixed output bytes, collection bounds, and deadlines for local spill comparisons. @module */

/** Fresh-process pairs; each mode runs once in every pair. */
export const ROUNDS = 5
/** Same-build configurations, with the provider's asyncSpill flag as the only difference. */
export const MODES = ['off', 'on'] as const
/** Async spill configuration selector accepted by the compiled worker. */
export type SpillMode = typeof MODES[number]
/** Full stdout payload, independent of pipe chunk boundaries chosen by the operating system. */
export const STDOUT_BYTES = 20 * 1024 * 1024
/** Application writes from the fixture; each write has a unique decimal prefix. */
export const PRODUCER_CHUNK_BYTES = 16 * 1024
/** Production collect-mode tail retained in memory. */
export const RETAINED_BYTES = 64 * 1024
/** Full-spill cap exceeds the fixed payload so successful runs retain every byte. */
export const SPILL_MAX_BYTES = 2 * STDOUT_BYTES
/** Async provider read/write bound, held fixed across comparisons. */
export const ASYNC_BUFFER_BYTES = 64 * 1024
/** Event-loop histogram resolution in milliseconds; this is not a strict blocking bound. */
export const EVENT_LOOP_RESOLUTION_MS = 1
/** Allocation observation cadence; delays can hide transient peaks. */
export const MEMORY_SAMPLE_MS = 5
/** Worker-owned abort leaves time for managed child cleanup before the parent's deadline. */
export const RUN_TIMEOUT_MS = 30_000
/** Parent deadline includes plugin setup, output verification, and child disposal. */
export const WORKER_TIMEOUT_MS = 60_000

/**
 * Create one fixed synthetic chunk without allocating the whole output.
 * @param index - Zero-based application-write sequence number.
 * @returns A sixteen-KiB ASCII buffer whose prefix identifies its exact position.
 */
export function outputChunk(index: number): Buffer {
  const chunk = Buffer.alloc(PRODUCER_CHUNK_BYTES, 65 + index % 26)
  chunk.write(index.toString(10).padStart(8, '0'), 0, 'ascii')
  return chunk
}
