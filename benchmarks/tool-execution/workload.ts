/** Fixed synthetic inputs and sampling boundaries for tool execution measurements. @module */

/** Fresh child processes sampled for each scenario; nearest-rank P95 uses sample 19. */
export const SAMPLES = 20
/** Calls per no-op sample, amortizing timer resolution without excluding pipeline work. */
export const NOOP_CALLS = 100
/** Repeated full-file reads of the same small UTF-8 fixture per sample. */
export const READ_CALLS = 10
/** Deterministic small file with 256 lines and 16 KiB of UTF-8 text. */
export const FILE_TEXT = `${'x'.repeat(63)}\n`.repeat(256)
/** Whole stdout stream emitted by the owned subprocess fixture. */
export const STDOUT_BYTES = 10 * 1024 * 1024
/** Collector tail cap, smaller than the whole stdout stream. */
export const RETAINED_BYTES = 64 * 1024
/** One fixture write; the emitter observes writable backpressure. */
export const STDOUT_CHUNK_BYTES = 16 * 1024
/** Fixed scenarios whose measured paths have different production owners. */
export const SCENARIOS = ['noop-off', 'noop-on', 'read-ten', 'mixed-seven', 'pwsh-cold', 'stdout-spill'] as const
/** Scenario selector crossing the compiled worker's argv boundary. */
export type ToolExecutionScenario = typeof SCENARIOS[number]
