/**
 * Typed error class and stable error codes for in-session history recall tools.
 *
 * @module @deepseek-ai/dsh-tool-recall/errors
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Stable machine-routable error codes emitted by `history_read` and `history_search`. */
export type RecallErrorCode =
  | 'RECALL_AGENT_REQUIRED'
  | 'RECALL_INVALID_CHECKPOINT'
  | 'RECALL_CHECKPOINT_NOT_FOUND'
  | 'RECALL_INVALID_ARGS'

/** Expected failure thrown by `history_read` and `history_search`. */
export class RecallError extends HarnessError {
  override readonly code: RecallErrorCode

  /**
   * Create a typed recall error.
   * @param message - actionable diagnostic describing the failed precondition.
   * @param code - stable failure code.
   * @param options - optional underlying cause.
   */
  constructor(message: string, code: RecallErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}
