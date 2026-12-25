/**
 * Configuration validation and defaults for `@deepseek-ai/dsh-tool-recall`.
 *
 * @module @deepseek-ai/dsh-tool-recall/config
 */

import { RecallError } from './errors.ts'

/** Optional budgets governing `history_read` pagination and `history_search` snippets. */
export interface ToolRecallConfig {
  /** Maximum characters returned per `history_read` page. Safe integer `>= 256`; defaults to `8000`. */
  maxReadChars?: number
  /** Default hit limit for `history_search`. Safe integer `>= 1`; defaults to `10`. */
  defaultSearchLimit?: number
  /** Maximum hit limit accepted by `history_search`. Safe integer `>= defaultSearchLimit`; defaults to `50`. */
  maxSearchLimit?: number
  /** Target snippet window length around a `history_search` match. Safe integer `>= 20`; defaults to `160`. */
  snippetContextChars?: number
}

/** Validated immutable recall tool configuration. */
export interface ResolvedToolRecallConfig {
  readonly maxReadChars: number
  readonly defaultSearchLimit: number
  readonly maxSearchLimit: number
  readonly snippetContextChars: number
}

const DEFAULT_MAX_READ_CHARS = 8_000
const DEFAULT_SEARCH_LIMIT = 10
const DEFAULT_MAX_SEARCH_LIMIT = 50
const DEFAULT_SNIPPET_CONTEXT_CHARS = 160

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'maxReadChars',
  'defaultSearchLimit',
  'maxSearchLimit',
  'snippetContextChars',
])

/**
 * Validate and materialize recall tool configuration at plugin load time.
 * @param config - caller- or loader-supplied configuration object.
 * @returns frozen resolved configuration with explicit defaults applied.
 */
export function resolveToolRecallConfig(config: ToolRecallConfig = {}): ResolvedToolRecallConfig {
  for (const key of Object.keys(config)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new RecallError(`ToolRecallConfig: unknown key "${key}"`, 'RECALL_INVALID_ARGS')
    }
  }
  const maxReadChars = config.maxReadChars ?? DEFAULT_MAX_READ_CHARS
  const defaultSearchLimit = config.defaultSearchLimit ?? DEFAULT_SEARCH_LIMIT
  const maxSearchLimit = config.maxSearchLimit ?? DEFAULT_MAX_SEARCH_LIMIT
  const snippetContextChars = config.snippetContextChars ?? DEFAULT_SNIPPET_CONTEXT_CHARS

  assertSafeIntAtLeast('ToolRecallConfig.maxReadChars', maxReadChars, 256)
  assertSafeIntAtLeast('ToolRecallConfig.defaultSearchLimit', defaultSearchLimit, 1)
  assertSafeIntAtLeast('ToolRecallConfig.maxSearchLimit', maxSearchLimit, 1)
  assertSafeIntAtLeast('ToolRecallConfig.snippetContextChars', snippetContextChars, 20)
  if (maxSearchLimit < defaultSearchLimit) {
    throw new RecallError(
      `ToolRecallConfig.maxSearchLimit (${maxSearchLimit}) must be >= defaultSearchLimit (${defaultSearchLimit})`,
      'RECALL_INVALID_ARGS',
    )
  }

  return Object.freeze({
    maxReadChars,
    defaultSearchLimit,
    maxSearchLimit,
    snippetContextChars,
  })
}

function assertSafeIntAtLeast(name: string, value: unknown, min: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new RecallError(
      `${name} (${String(value)}) must be a safe integer >= ${min}`,
      'RECALL_INVALID_ARGS',
    )
  }
}
