/** Configuration types, resolution, and explicit validation for output compaction. @module @deepseek-ai/dsh-spill-policy/compact/config */

/** Optional per-strategy compaction switches; omitted strategies are enabled. */
export interface CompactionStrategiesConfig {
  /** Fold git diff lockfile/generated sections and oversized hunks. */
  gitDiff?: boolean
  /** Fold contiguous passing test-run lines. */
  testOutput?: boolean
  /** Compact JSON and truncate oversized arrays and strings. */
  json?: boolean
  /** Collapse repeated lines and repeated multiline blocks. */
  duplicateLines?: boolean
}

/** Opt-in lossless terminal cleanup and structure-aware output compaction settings. */
export interface OutputCompactionConfig {
  /** Enable structural lossy compaction strategies. */
  enabled?: boolean
  /** Remove terminal control sequences, backspaces, and carriage-return frames. */
  stripTerminalControl?: boolean
  /** Minimum cleaned UTF-8 text bytes before structural compaction runs. */
  minBytes?: number
  /** Minimum byte savings ratio in the exclusive range (0, 1) required to accept compaction. */
  minSavingsRatio?: number
  /** Maximum JSON array item count retained before head/tail truncation. */
  jsonMaxArrayItems?: number
  /** Maximum JSON string character count retained before suffix truncation. */
  jsonMaxStringChars?: number
  /** Maximum diff hunk body line count retained before head/tail folding. */
  diffMaxHunkLines?: number
  /** Minimum consecutive duplicate count required to collapse lines or blocks. */
  duplicateMinRepeat?: number
  /** Optional per-strategy switches; omitted strategies run. */
  strategies?: CompactionStrategiesConfig
}

/** Resolved per-strategy switches with every strategy explicitly enabled or disabled. */
export interface ResolvedCompactionStrategies {
  /** Whether git diff compaction runs. */
  gitDiff: boolean
  /** Whether passing test-output compaction runs. */
  testOutput: boolean
  /** Whether JSON compaction runs. */
  json: boolean
  /** Whether duplicate-line compaction runs. */
  duplicateLines: boolean
}

/** Validated compaction settings with every limit and strategy switch explicit. */
export interface ResolvedCompactionConfig {
  /** Whether structural lossy compaction strategies run. */
  enabled: boolean
  /** Whether lossless terminal-control cleanup runs. */
  stripTerminalControl: boolean
  /** Minimum cleaned UTF-8 text bytes before structural compaction runs. */
  minBytes: number
  /** Minimum byte savings ratio in the exclusive range (0, 1) required to accept compaction. */
  minSavingsRatio: number
  /** Maximum JSON array item count retained before head/tail truncation. */
  jsonMaxArrayItems: number
  /** Maximum JSON string character count retained before suffix truncation. */
  jsonMaxStringChars: number
  /** Maximum diff hunk body line count retained before head/tail folding. */
  diffMaxHunkLines: number
  /** Minimum consecutive duplicate count required to collapse lines or blocks. */
  duplicateMinRepeat: number
  /** Resolved per-strategy switches. */
  strategies: ResolvedCompactionStrategies
}

/** Reject a non-safe-integer or out-of-range compaction bound at plugin load. */
function requireInteger(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`spill-policy: compaction.${name} must be a safe integer >= ${min} (got ${String(value)})`)
  }
  return value
}

/** Reject a non-finite or out-of-range savings ratio at plugin load. */
function requireRatio(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error(`spill-policy: compaction.${name} must be a finite number between 0 and 1 exclusive (got ${String(value)})`)
  }
  return value
}

/**
 * Validate compaction configuration and resolve omitted fields explicitly.
 * @param config - load-time compaction configuration from the plugin config.
 * @returns validated settings with every limit and strategy switch explicit.
 */
export function resolveCompactionConfig(config: OutputCompactionConfig = {}): ResolvedCompactionConfig {
  return {
    enabled: config.enabled ?? false,
    stripTerminalControl: config.stripTerminalControl ?? false,
    minBytes: requireInteger('minBytes', config.minBytes ?? 4096, 0),
    minSavingsRatio: requireRatio('minSavingsRatio', config.minSavingsRatio ?? 0.3),
    jsonMaxArrayItems: requireInteger('jsonMaxArrayItems', config.jsonMaxArrayItems ?? 6, 2),
    jsonMaxStringChars: requireInteger('jsonMaxStringChars', config.jsonMaxStringChars ?? 512, 32),
    diffMaxHunkLines: requireInteger('diffMaxHunkLines', config.diffMaxHunkLines ?? 120, 10),
    duplicateMinRepeat: requireInteger('duplicateMinRepeat', config.duplicateMinRepeat ?? 3, 2),
    strategies: {
      gitDiff: config.strategies?.gitDiff ?? true,
      testOutput: config.strategies?.testOutput ?? true,
      json: config.strategies?.json ?? true,
      duplicateLines: config.strategies?.duplicateLines ?? true,
    },
  }
}
