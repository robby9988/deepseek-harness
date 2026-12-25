/**
 * Host Remote owner of the `insights` namespace over the optional
 * `ctx.sessionInsights` provider: usage and cost overviews, day session
 * listings, single-session context inspection, fleet lineage, and the pricing
 * catalog under the live overrides.
 *
 * @module @deepseek-ai/dsh-api-insights-controller
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  InsightsError,
  type ContextInspectionResult,
  type FleetAgentNode,
  type FleetLineageResult,
  type InsightsDaySessionsRequest,
  type InsightsDaySessionsResult,
  type InsightsOverviewRequest,
  type InsightsOverviewResult,
  type InspectContextOptions,
  type ModelPricingEntry,
  type PricingCatalogListingOptions,
  type SessionInsightsService,
} from '@deepseek-ai/dsh-session-insights'
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { InsightsRemoteErrorCode } from './types.ts'

export type * from './types.ts'

const DAY = /^\d{4}-\d{2}-\d{2}$/u

const daySchema = z.string().regex(DAY, 'expected a YYYY-MM-DD UTC day')
const routeFilters = {
  cwd: z.string().nullable().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  nowMs: z.number().int().nonnegative().optional(),
}
const overviewRequestSchema = z.object({
  range: z.union([z.enum(['7d', '30d', '90d', '365d', 'all']), z.object({ fromDay: daySchema, toDay: daySchema })]).optional(),
  ...routeFilters,
}).optional()
const daySessionsRequestSchema = z.object({ day: daySchema, ...routeFilters })
const inspectOptionsSchema = z.object({ topItemsLimit: z.number().int().min(0) }).optional()
const sessionIdSchema = z.string().min(1)
const tokenRatesSchema = z.object({
  input: z.number().min(0),
  output: z.number().min(0),
  cacheRead: z.number().min(0),
  cacheWrite: z.number().min(0),
  cacheWriteLong: z.number().min(0).optional(),
})
const pricingOverrideSchema = z.object({
  key: z.string().min(1),
  rates: tokenRatesSchema,
  offPeakRates: tokenRatesSchema.optional(),
  knownFree: z.boolean().optional(),
  note: z.string().optional(),
  updatedAt: z.string().optional(),
})
const catalogOptionsSchema = z.object({
  overrides: z.array(pricingOverrideSchema).optional(),
  includeCatalogFallback: z.boolean().optional(),
}).optional()

/** Read abort state afresh after an awaited provider call; an absent signal never aborts. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function cancelled(method: string): RemoteError<'gateway/cancelled'> {
  return new RemoteError('gateway/cancelled', `insights.${method} was aborted`, {})
}

/**
 * Validate one wire value against its schema before the provider sees it.
 * @param method - endpoint method named in the diagnostic.
 * @param schema - the Zod schema of the value.
 * @param value - the value as the wire delivered it.
 * @throws RemoteError `insights/invalid-request` carrying the validator's issues.
 */
function validate(method: string, schema: z.ZodType, value: unknown): void {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new RemoteError('insights/invalid-request', `invalid payload for insights.${method}`, { issues: parsed.error.issues })
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Classify one provider failure for the wire. Every `InsightsError` keeps its
 * message under its matching `insights/*` code; a session-not-found failure of
 * a global read and every other failure is `gateway/internal`. The original
 * stays attached as the in-process `cause` and nothing else about it crosses.
 * @param method - endpoint method named in the diagnostic.
 * @param error - whatever the provider threw.
 * @param sessionId - the Session the read addressed, or `undefined` for a global read.
 * @returns the failure to raise.
 */
function failure(method: string, error: unknown, sessionId: SessionId | undefined): RemoteError<InsightsRemoteErrorCode | 'gateway/internal'> {
  if (error instanceof InsightsError) {
    switch (error.code) {
      case 'INSIGHTS_SESSION_NOT_FOUND':
        if (sessionId !== undefined) return new RemoteError('insights/session-not-found', error.message, { sessionId }, { cause: error })
        break
      case 'INSIGHTS_SQLITE_DISABLED':
        return new RemoteError('insights/sqlite-disabled', error.message, {}, { cause: error })
      case 'INSIGHTS_INVALID_REQUEST':
        return new RemoteError('insights/invalid-request', error.message, {}, { cause: error })
      case 'INSIGHTS_DATABASE_FAILED':
        return new RemoteError('insights/database-failed', 'insights derived index failed', {}, { cause: error })
      case 'INSIGHTS_DUPLICATE_CONTRIBUTOR':
        break
    }
  }
  return new RemoteError('gateway/internal', `insights.${method} failed: ${messageOf(error)}`, {}, { cause: error })
}

interface ScopedSubtree {
  readonly node: FleetAgentNode
  readonly dropped: boolean
}

interface TargetSearchResult extends ScopedSubtree {
  readonly parentBroken: boolean
}

function scopeAllowedNode(
  node: FleetAgentNode,
  allows: (sessionId: SessionId) => boolean,
): ScopedSubtree {
  let dropped = false
  const children: FleetAgentNode[] = []
  for (const child of node.children) {
    const kept = scopeSubtree(child, allows)
    if (kept === undefined) {
      dropped = true
      continue
    }
    if (kept.dropped) dropped = true
    children.push(kept.node)
  }
  return { node: { ...node, children }, dropped }
}

function scopeSubtree(
  node: FleetAgentNode,
  allows: (sessionId: SessionId) => boolean,
): ScopedSubtree | undefined {
  if (!allows(brandString<SessionId>(node.sessionId))) return undefined
  return scopeAllowedNode(node, allows)
}

function findAuthorizedTargetTree(
  node: FleetAgentNode,
  targetId: string,
  allows: (sessionId: SessionId) => boolean,
): TargetSearchResult | undefined {
  const allowed = allows(brandString<SessionId>(node.sessionId))
  if (node.sessionId === targetId) {
    if (!allowed) return undefined
    const scoped = scopeAllowedNode(node, allows)
    return { ...scoped, parentBroken: false }
  }
  for (const child of node.children) {
    const found = findAuthorizedTargetTree(child, targetId, allows)
    if (found === undefined) continue
    if (found.parentBroken) return found
    if (!allowed) {
      return {
        node: { ...found.node, parentSessionId: null },
        dropped: true,
        parentBroken: true,
      }
    }
    let dropped = found.dropped
    const children: FleetAgentNode[] = []
    for (const branch of node.children) {
      if (branch === child) {
        children.push(found.node)
        continue
      }
      const kept = scopeSubtree(branch, allows)
      if (kept === undefined) {
        dropped = true
        continue
      }
      if (kept.dropped) dropped = true
      children.push(kept.node)
    }
    return { node: { ...node, children }, dropped, parentBroken: false }
  }
  return undefined
}

function computeFleetRollup(root: FleetAgentNode): FleetLineageResult['rollup'] {
  let agentCount = 0
  let liveCount = 0
  let uncachedInputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let priced = 0
  let cost = 0
  let unpricedRequests = 0
  let turns = 0
  let steps = 0

  const walk = (node: FleetAgentNode): void => {
    agentCount += 1
    if (node.live) liveCount += 1
    uncachedInputTokens += node.tokenUsage.uncachedInputTokens
    outputTokens += node.tokenUsage.outputTokens
    cacheReadTokens += node.tokenUsage.cacheReadTokens
    cacheWriteTokens += node.tokenUsage.cacheWriteTokens
    unpricedRequests += node.costSummary.unpricedRequests
    turns += node.stats.turns
    steps += node.stats.steps
    for (const route of node.costSummary.byModel) {
      if (route.costUsd === null) continue
      priced += route.requests
      cost += route.costUsd
    }
    for (const child of node.children) walk(child)
  }

  walk(root)
  const totalPromptTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  return {
    agentCount,
    liveCount,
    tokens: {
      uncachedInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheWriteLongTokens: 0,
      totalPromptTokens,
      totalTokens: totalPromptTokens + outputTokens,
      cacheHitRate: totalPromptTokens > 0 ? cacheReadTokens / totalPromptTokens : null,
    },
    estimatedCostUsd: priced === 0 ? null : cost,
    unpricedRequests,
    turns,
    steps,
  }
}

function scopeFleetByAccess(
  fleet: FleetLineageResult,
  allows: (sessionId: SessionId) => boolean,
): FleetLineageResult {
  const scoped = findAuthorizedTargetTree(fleet.root, fleet.targetSessionId, allows)
  if (scoped === undefined) {
    throw new RemoteError('remote-access/denied', 'remote access: insights/getFleet: access denied (no-allow)', {
      action: 'insights/getFleet',
      reason: 'no-allow',
    })
  }
  if (!scoped.dropped) return fleet
  return {
    targetSessionId: fleet.targetSessionId,
    root: scoped.node,
    rollup: computeFleetRollup(scoped.node),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `insights` Remote namespace. */
    insightsController: InsightsController
  }
}

/**
 * Host service backing the generated `ctx.remote.insights` namespace. The
 * namespace stays registered while `ctx.sessionInsights` is absent, so a
 * profile without the session-insights plugin answers `insights/unavailable`
 * instead of an unknown endpoint. Every request is validated against its wire
 * schema before the provider runs, and an aborted call never reaches the
 * provider. The two Session-addressed reads declare the `session` resource so
 * `remoteAccess` decides them per Session; the other three touch `global`.
 */
export class InsightsController extends TypertRemoteService {
  /**
   * Register the namespace without injecting its provider.
   * @param ctx - Host context where `ctx.sessionInsights` may or may not become active.
   */
  constructor(ctx: Context) {
    super(ctx, 'insightsController', { namespace: 'insights' })
  }

  /**
   * The usage and cost overview of one reporting window over the derived index.
   * @param request - the window, the session and route filters, and the clock; omitted reports the trailing 30 days.
   * @param signal - caller lifetime; an aborted call returns no overview.
   * @returns the overview with every contributor's sections appended.
   * @throws RemoteError when the request is invalid, no provider is active, the index is disabled or fails, or the call aborts.
   */
  @Remote
  async getOverview(request?: InsightsOverviewRequest, signal?: AbortSignal): Promise<InsightsOverviewResult> {
    validate('getOverview', overviewRequestSchema, request)
    return this.read('getOverview', signal, undefined, async insights => insights.getOverview(request))
  }

  /**
   * The sessions with a request on one UTC day.
   * @param request - the day, the session and route filters, and the clock.
   * @param signal - caller lifetime; an aborted call returns no listing.
   * @returns the day listing.
   * @throws RemoteError when the day is malformed, no provider is active, the index is disabled or fails, or the call aborts.
   */
  @Remote
  async getDaySessions(request: InsightsDaySessionsRequest, signal?: AbortSignal): Promise<InsightsDaySessionsResult> {
    validate('getDaySessions', daySessionsRequestSchema, request)
    return this.read('getDaySessions', signal, undefined, async insights => insights.getDaySessions(request))
  }

  /**
   * Inspect the current context of one session.
   * @param sessionId - the live or persisted session to inspect.
   * @param options - the largest-items limit; omitted applies the service default.
   * @param signal - caller lifetime; an aborted call returns no inspection.
   * @returns the inspection with every contributor's sections appended.
   * @throws RemoteError when the id or options are invalid, the session is unknown, no provider is active, or the call aborts.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async inspectContext(sessionId: SessionId, options?: InspectContextOptions, signal?: AbortSignal): Promise<ContextInspectionResult> {
    validate('inspectContext', sessionIdSchema, sessionId)
    validate('inspectContext', inspectOptionsSchema, options)
    return this.read('inspectContext', signal, sessionId, async insights => insights.inspectContext(sessionId, options))
  }

  /**
   * The fleet lineage of one session: the tree from its outermost known ancestor and its rollup.
   * @param sessionId - the session the tree is rooted around.
   * @param signal - caller lifetime; an aborted call returns no lineage.
   * @returns the lineage tree and rollup.
   * @throws RemoteError when the id is invalid, the session is unknown, no provider is active, or the call aborts.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  async getFleet(sessionId: SessionId, signal?: AbortSignal): Promise<FleetLineageResult> {
    validate('getFleet', sessionIdSchema, sessionId)
    const fleet = await this.read('getFleet', signal, sessionId, async insights => insights.getFleet(sessionId))
    const principal = principalOf(this.ctx.invocation)
    if (principal === undefined) return fleet
    const access = this.ctx.get('remoteAccess')
    if (access === undefined) {
      return scopeFleetByAccess(fleet, id => id === sessionId)
    }
    return scopeFleetByAccess(fleet, id => access.allows({ kind: 'session', id }))
  }

  /**
   * The effective pricing catalog: the live user overrides first, then the verified rows, then optionally the catalog fallback rows.
   * @param options - extra overrides listed before the configured ones, and whether to append the catalog fallback rows.
   * @returns the merged rows in precedence order.
   * @throws RemoteError when the options are invalid or no provider is active.
   */
  @Remote
  listPricingCatalog(options?: PricingCatalogListingOptions): readonly ModelPricingEntry[] {
    validate('listPricingCatalog', catalogOptionsSchema, options)
    return this.provider().listPricingCatalog(options)
  }

  /** Resolve the optional provider or name what the profile composition lacks. */
  private provider(): SessionInsightsService {
    const insights = this.ctx.get('sessionInsights')
    if (insights === undefined) {
      throw new RemoteError(
        'insights/unavailable',
        'session insights service is absent: mount @deepseek-ai/dsh-session-insights beside @deepseek-ai/dsh-session, @deepseek-ai/dsh-session-projection, and @deepseek-ai/dsh-session-query in the profile composition',
        {},
      )
    }
    return insights
  }

  /**
   * Run one provider read under cancellation and failure mapping.
   * @param method - endpoint method named in diagnostics.
   * @param signal - caller lifetime.
   * @param sessionId - the Session the read addresses, or `undefined` for a global read.
   * @param run - the provider call.
   * @returns the provider's result.
   * @throws RemoteError when no provider is active, the read fails, or the call aborted before or during the read.
   */
  private async read<T>(
    method: string,
    signal: AbortSignal | undefined,
    sessionId: SessionId | undefined,
    run: (insights: SessionInsightsService) => Promise<T>,
  ): Promise<T> {
    const insights = this.provider()
    if (isAborted(signal)) throw cancelled(method)
    let result: T
    try {
      result = await run(insights)
    } catch (error: unknown) {
      throw failure(method, error, sessionId)
    }
    if (isAborted(signal)) throw cancelled(method)
    return result
  }
}

export default InsightsController
