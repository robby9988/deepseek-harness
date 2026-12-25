/** Typed `skill_market` tool failures converted from the market service's Remote failures. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { RemoteErrorCode } from '@deepseek-ai/dsh-typert-protocol'

/**
 * Every {@link SkillMarketError} code:
 * - `SKILL_MARKET_SOURCE_NOT_FOUND`: no configured source carries the requested id; call `list_sources`.
 * - `SKILL_MARKET_INVALID_SOURCE`: a configured source is unusable; only the user can fix the source.
 * - `SKILL_MARKET_FETCH_FAILED`: the source could not be read (network, timeout, redirect, status, or size).
 * - `SKILL_MARKET_INVALID_INDEX`: the fetched index document is invalid.
 * - `SKILL_MARKET_ENTRY_NOT_FOUND`: the source lists no entry with the requested id.
 * - `SKILL_MARKET_FAILED`: any other market failure; `cause` is the original error.
 */
export const SKILL_MARKET_ERROR_CODES = [
  'SKILL_MARKET_SOURCE_NOT_FOUND',
  'SKILL_MARKET_INVALID_SOURCE',
  'SKILL_MARKET_FETCH_FAILED',
  'SKILL_MARKET_INVALID_INDEX',
  'SKILL_MARKET_ENTRY_NOT_FOUND',
  'SKILL_MARKET_FAILED',
] as const

/** One {@link SkillMarketError} code. */
export type SkillMarketErrorCode = typeof SKILL_MARKET_ERROR_CODES[number]

/** Typed `skill_market` failure; `code` is one of {@link SKILL_MARKET_ERROR_CODES}. */
export class SkillMarketError extends HarnessError {
  override readonly code: SkillMarketErrorCode

  constructor(message: string, code: SkillMarketErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'SkillMarketError'
    this.code = code
  }
}

/**
 * Remote failure codes the tool's market reads can reject with; the tool already
 * validated the page bounds, so `invalid-request` cannot occur.
 */
type ToolRemoteCode = Extract<RemoteErrorCode,
  | 'skill-market/unknown-source'
  | 'skill-market/invalid-source'
  | 'skill-market/fetch-failed'
  | 'skill-market/invalid-index'
  | 'skill-market/unknown-entry'>

/** Tool code for each Remote failure code the tool's market reads can reject with. */
const REMOTE_CODES: Readonly<Record<ToolRemoteCode, SkillMarketErrorCode>> = {
  'skill-market/unknown-source': 'SKILL_MARKET_SOURCE_NOT_FOUND',
  'skill-market/invalid-source': 'SKILL_MARKET_INVALID_SOURCE',
  'skill-market/fetch-failed': 'SKILL_MARKET_FETCH_FAILED',
  'skill-market/invalid-index': 'SKILL_MARKET_INVALID_INDEX',
  'skill-market/unknown-entry': 'SKILL_MARKET_ENTRY_NOT_FOUND',
}

/**
 * Convert a market failure for the tool registry. A market `RemoteError` with
 * one of the codes the tool's reads reject with keeps its message and becomes
 * the matching code with the Remote failure as `cause`; any other
 * `HarnessError` keeps its identity; anything else is `SKILL_MARKET_FAILED`.
 * @param error - the rejection of a market service call.
 * @returns the failure to throw from the tool body.
 */
export function skillMarketToolError(error: unknown): HarnessError {
  if (error instanceof HarnessError) {
    if (!Object.hasOwn(REMOTE_CODES, error.code)) return error
    return new SkillMarketError(error.message, REMOTE_CODES[error.code as ToolRemoteCode], { cause: error })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new SkillMarketError(message, 'SKILL_MARKET_FAILED', { cause: error })
}
