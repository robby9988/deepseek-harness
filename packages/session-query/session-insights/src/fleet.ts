/**
 * The fleet lineage of one session: the complete tree of the logical corpus
 * from its outermost known ancestor down through the target's descendants,
 * every node carrying its facts, occupancy, and whole-ledger cost under the
 * pricing in effect at read time.
 *
 * @module @deepseek-ai/dsh-session-insights/fleet
 */

import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLineageNode, SessionLineageTrace, SessionQueryEngine, SessionRecord } from '@deepseek-ai/dsh-session-query'
import { costSummaryOf, tokenTotalsOf, type IndexedBucket, type PricingContext, type TokenColumns } from './aggregate.ts'
import { InsightsError } from './error.ts'
import { loadColdNode, loadLiveNode, type SessionNodeLoad, type SessionFactsSources } from './session-facts.ts'
import type { FleetAgentNode, FleetLineageResult, InsightsTokenTotals } from './types.ts'

/** What the lineage reads through. */
export interface FleetDependencies {
  query: SessionQueryEngine
  sources: SessionFactsSources & { sessions: { get(id: SessionId): Session | undefined } }
  pricing: PricingContext
  /** Optional per-node authorization check; unauthorized nodes are skipped without reading their logs. */
  authorize?: (sessionId: SessionId) => boolean
}

/** One loaded node with its rolled token totals and loaded children. */
interface BuiltTree {
  node: Omit<FleetAgentNode, 'children'>
  tokens: InsightsTokenTotals
  children: BuiltTree[]
}

/** Running totals of one tree walk. */
interface Rollup {
  agentCount: number
  liveCount: number
  priced: number
  cost: number
  unpricedRequests: number
  turns: number
  steps: number
  tokens: {
    uncachedInputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    cacheWriteLongTokens: number
  }
}

function emptyRollup(): Rollup {
  return {
    agentCount: 0,
    liveCount: 0,
    priced: 0,
    cost: 0,
    unpricedRequests: 0,
    turns: 0,
    steps: 0,
    tokens: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0 },
  }
}

function accumulate(rollup: Rollup, tree: BuiltTree): void {
  const { node, tokens } = tree
  rollup.agentCount += 1
  if (node.live) rollup.liveCount += 1
  rollup.unpricedRequests += node.costSummary.unpricedRequests
  rollup.turns += node.stats.turns
  rollup.steps += node.stats.steps
  rollup.tokens.uncachedInputTokens += tokens.uncachedInputTokens
  rollup.tokens.outputTokens += tokens.outputTokens
  rollup.tokens.cacheReadTokens += tokens.cacheReadTokens
  rollup.tokens.cacheWriteTokens += tokens.cacheWriteTokens
  rollup.tokens.cacheWriteLongTokens += tokens.cacheWriteLongTokens
  for (const route of node.costSummary.byModel) {
    if (route.costUsd === null) continue
    rollup.priced += route.requests
    rollup.cost += route.costUsd
  }
  for (const child of tree.children) accumulate(rollup, child)
}

/**
 * Sum one node's ledger cells.
 * @param buckets - the node's ledger cells.
 * @returns the summed token columns.
 */
function sumOf(buckets: readonly IndexedBucket[]): TokenColumns {
  const sum = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0 }
  for (const bucket of buckets) {
    sum.uncachedInputTokens += bucket.uncachedInputTokens
    sum.outputTokens += bucket.outputTokens
    sum.cacheReadTokens += bucket.cacheReadTokens
    sum.cacheWriteTokens += bucket.cacheWriteTokens
    sum.cacheWriteLongTokens += bucket.cacheWriteLongTokens
  }
  return sum
}

function toBuiltTree(record: SessionRecord, load: SessionNodeLoad, pricing: PricingContext): BuiltTree {
  const buckets: IndexedBucket[] = load.facts.ledger.buckets.map(bucket => ({
    ...bucket,
    sessionId: record.header.id,
    cacheWriteLongTokens: bucket.cacheWriteLongTokens ?? 0,
  }))
  const tokens = tokenTotalsOf(sumOf(buckets))
  return {
    node: {
      sessionId: record.header.id,
      parentSessionId: record.header.parentSession ?? null,
      title: load.facts.title,
      createdAt: record.header.createdAt,
      cwd: record.header.cwd ?? null,
      live: record.live,
      isTarget: false,
      tokenUsage: {
        uncachedInputTokens: tokens.uncachedInputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadTokens: tokens.cacheReadTokens,
        cacheWriteTokens: tokens.cacheWriteTokens,
      },
      cacheHitRate: tokens.cacheHitRate,
      contextPressure: load.pressure,
      stats: {
        turns: load.facts.stats.turns,
        steps: load.facts.stats.steps,
        llmMs: load.facts.stats.llmMs,
        toolMs: load.facts.stats.toolMs,
      },
      costSummary: costSummaryOf(buckets, pricing),
    },
    tokens,
    children: [],
  }
}

async function loadNode(deps: FleetDependencies, record: SessionRecord): Promise<BuiltTree> {
  const live = deps.sources.sessions.get(record.header.id)
  const load = live === undefined
    ? await loadColdNode(deps.sources, record.header)
    : await loadLiveNode(deps.sources, live)
  return toBuiltTree(record, load, deps.pricing)
}

async function traceFleet(query: SessionQueryEngine, sessionId: SessionId): Promise<SessionLineageTrace> {
  try {
    return await query.traceSession(sessionId)
  } catch (error) {
    // Backend failures propagate unmapped; only a corpus miss becomes the insights not-found code.
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw new InsightsError(`session-insights: session "${sessionId}" was not found`, 'INSIGHTS_SESSION_NOT_FOUND', { cause: error })
    }
    throw error
  }
}

async function subtree(deps: FleetDependencies, node: SessionLineageNode): Promise<BuiltTree> {
  const built = await loadNode(deps, node.session)
  const { authorize } = deps
  const visible = authorize === undefined
    ? node.descendants
    : node.descendants.filter(child => authorize(child.session.header.id))
  built.children = await Promise.all(visible.map(child => subtree(deps, child)))
  return built
}

function toFleetNode(tree: BuiltTree, targetId: SessionId): FleetAgentNode {
  return { ...tree.node, isTarget: tree.node.sessionId === targetId, children: tree.children.map(child => toFleetNode(child, targetId)) }
}

/**
 * The fleet lineage of one session.
 * @param deps - the query engine, the fact sources, and the live pricing.
 * @param sessionId - the session the tree is rooted around.
 * @returns the tree from the outermost known ancestor and its rollup.
 * @throws {InsightsError} `INSIGHTS_SESSION_NOT_FOUND` when the session is not in the logical corpus.
 */
export async function getFleet(deps: FleetDependencies, sessionId: SessionId): Promise<FleetLineageResult> {
  const trace = await traceFleet(deps.query, sessionId)
  const target = await subtree(deps, { session: trace.target, descendants: trace.descendants })
  let root = target
  for (const ancestor of trace.ancestors) {
    if (deps.authorize !== undefined && !deps.authorize(ancestor.header.id)) {
      root.node.parentSessionId = null
      break
    }
    const wrapper = await loadNode(deps, ancestor)
    wrapper.children = [root]
    root = wrapper
  }
  const rollup = emptyRollup()
  accumulate(rollup, root)
  return {
    targetSessionId: sessionId,
    root: toFleetNode(root, sessionId),
    rollup: {
      agentCount: rollup.agentCount,
      liveCount: rollup.liveCount,
      tokens: tokenTotalsOf(rollup.tokens),
      estimatedCostUsd: rollup.priced === 0 ? null : rollup.cost,
      unpricedRequests: rollup.unpricedRequests,
      turns: rollup.turns,
      steps: rollup.steps,
    },
  }
}
