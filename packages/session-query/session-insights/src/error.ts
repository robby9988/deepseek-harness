/**
 * Typed failures of the session-insights service: one closed code taxonomy on
 * the harness error base, so callers route on `code` and never on `message`.
 *
 * @module @deepseek-ai/dsh-session-insights/error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Stable machine-routable failure taxonomy of the session-insights service. */
export type InsightsErrorCode =
  | 'INSIGHTS_SESSION_NOT_FOUND'
  | 'INSIGHTS_SQLITE_DISABLED'
  | 'INSIGHTS_INVALID_REQUEST'
  | 'INSIGHTS_DATABASE_FAILED'
  | 'INSIGHTS_DUPLICATE_CONTRIBUTOR'

/** Typed session-insights failure whose `code` is one closed taxonomy member. */
export class InsightsError extends HarnessError {
  declare readonly code: InsightsErrorCode

  // The base stores the value; this signature narrows its open string code.
  // oxlint-disable-next-line typescript/no-useless-constructor
  constructor(message: string, code: InsightsErrorCode, options?: ErrorOptions) {
    super(message, code, options)
  }
}
