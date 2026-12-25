/**
 * Browser-safe wire vocabulary of the `insights` Remote namespace: the failure
 * codes its owner raises and the session-insights DTOs its methods carry.
 * Client code imports only this file; the Host owner lives at the package root.
 *
 * @module @deepseek-ai/dsh-api-insights-controller/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * No `sessionInsights` service is active: the plugin is absent from the composition or waits for its
     * `sessions`, `sessionProjections`, or `sessionQuery` dependency.
     */
    'insights/unavailable': {}
    /** The named Session is not in the logical corpus. */
    'insights/session-not-found': { readonly sessionId: SessionId }
    /** The derived index is disabled: the `session-insights` entry sets `openAt: 'never'`. */
    'insights/sqlite-disabled': {}
    /**
     * The request failed wire validation or named a malformed window or day; `issues` carries the validator output
     * when one produced it.
     */
    'insights/invalid-request': { readonly issues?: readonly object[] }
    /** The derived SQLite index failed to open or to answer. */
    'insights/database-failed': {}
  }
}

/** Every failure code of the `insights` namespace. */
export type InsightsRemoteErrorCode =
  | 'insights/unavailable'
  | 'insights/session-not-found'
  | 'insights/sqlite-disabled'
  | 'insights/invalid-request'
  | 'insights/database-failed'

export type {
  ContextInspectionResult,
  FleetLineageResult,
  InsightsDaySessionsRequest,
  InsightsDaySessionsResult,
  InsightsOverviewRequest,
  InsightsOverviewResult,
  InspectContextOptions,
  ModelPricingEntry,
  PricingCatalogListingOptions,
  PricingFreshness,
  PricingSourceKind,
  UserPricingOverride,
} from '@deepseek-ai/dsh-session-insights/client'
