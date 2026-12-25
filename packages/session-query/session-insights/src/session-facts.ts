/**
 * Per-session facts the aggregator indexes — the usage ledger, the whole-log
 * stats, and the latest title — read from the cheapest source that has them:
 * a live projection snapshot, a persisted projection-cache checkpoint, or a
 * cold fold of the complete log. The same loaders serve the fleet lineage.
 *
 * @module @deepseek-ai/dsh-session-insights/session-facts
 */

import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-stats/types'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/types'
import { sessionStatsProjectionDefinition } from '@deepseek-ai/dsh-session-stats'
import type {} from '@deepseek-ai/dsh-session-title/types'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { ContextPressureProjection } from '@deepseek-ai/dsh-token-meter'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionProjectionRegistry, ProjectionHandle, ProjectionKeySelection, ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionProjectionCache } from '@deepseek-ai/dsh-session-projection-cache'
import type { SessionLogSnapshot, SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import { sessionUsageLedgerProjectionDefinition } from './ledger-projection.ts'
import type { ContextPressure, SessionUsageLedgerProjection } from './types.ts'

/** The facts one indexed session contributes to every aggregate. */
export interface SessionFacts {
  ledger: SessionUsageLedgerProjection
  stats: SessionStatsProjection
  /** Latest logged title text, or `null`. */
  title: string | null
}

/** The services the loaders read through; the persistence and cache are optional at runtime. */
export interface SessionFactsSources {
  query: SessionQueryEngine
  projections: SessionProjectionRegistry
  /** The service's own registration handle; its reader folds live sessions even if the key unregisters. */
  ledger: ProjectionHandle<LedgerState>
  persistence: SessionPersistence | undefined
  cache: Pick<SessionProjectionCache, 'cachedSnapshot'> | undefined
}

/** The ledger unit's fold state. */
export type LedgerState = Parameters<typeof sessionUsageLedgerProjectionDefinition.apply>[0]

/** The stats unit's fold state. */
type StatsState = Parameters<typeof sessionStatsProjectionDefinition.apply>[0]

/** Projection keys the cold aggregator reads from one cache checkpoint. */
export const FACT_KEYS: ProjectionKeySelection = ['sessionUsageLedger', 'sessionStats', 'title'] as const

/** Projection keys one cold fleet node reads from one cache checkpoint. */
export const NODE_KEYS: ProjectionKeySelection = ['sessionUsageLedger', 'sessionStats', 'title', 'contextPressure'] as const

/** Projection keys a live session reads from the registry beside the handle-served ledger. */
export const LIVE_KEYS: ProjectionKeySelection = ['sessionStats', 'title', 'contextPressure'] as const

function isSnapshotFresh(
  snapshot: ProjectionSnapshot | undefined,
  expectedEventCount: number | undefined,
): snapshot is ProjectionSnapshot {
  if (snapshot === undefined) return false
  if (expectedEventCount === undefined) return true
  return snapshot.asOfSeq >= expectedEventCount - 1
}

function factsOf(
  ledger: SessionUsageLedgerProjection,
  stats: SessionStatsProjection,
  title: string | null,
): SessionFacts {
  return { ledger, stats, title }
}

/**
 * Fold the facts of one complete log from scratch.
 * @param log - a validated detached observation of the whole log.
 * @returns the ledger, the stats, and the latest title folded over every event.
 */
export function foldSessionFacts(log: SessionLogSnapshot): SessionFacts {
  let ledger: LedgerState = sessionUsageLedgerProjectionDefinition.init(log.session, log.inheritedEventCount)
  let stats: StatsState = sessionStatsProjectionDefinition.init()
  for (const event of log.events) {
    ledger = sessionUsageLedgerProjectionDefinition.apply(ledger, event)
    stats = sessionStatsProjectionDefinition.apply(stats, event)
  }
  return {
    ledger: sessionUsageLedgerProjectionDefinition.wire.view(ledger),
    stats: sessionStatsProjectionDefinition.wire.view(stats),
    title: foldSessionTitle(log.events)?.title ?? null,
  }
}

function liveLedger(sources: SessionFactsSources, session: Session): SessionUsageLedgerProjection {
  return sessionUsageLedgerProjectionDefinition.wire.view(sources.ledger.stateOf(session))
}

/**
 * The facts of a live session: the handle-served ledger plus the registry
 * snapshot when the stats and title units are mounted, else a cold fold of
 * the complete log.
 * @param sources - the query engine, the ledger handle, and the projection registry.
 * @param session - the live session.
 * @returns the session's current facts.
 */
export async function liveSessionFacts(sources: SessionFactsSources, session: Session): Promise<SessionFacts> {
  const { sessionStats: stats, title } = sources.projections.snapshot(session, LIVE_KEYS).values
  if (stats !== undefined && title !== undefined) return factsOf(liveLedger(sources, session), stats, title)
  return foldSessionFacts(await sources.query.readSession(session.id))
}

/**
 * The facts of a cold session: its projection-cache checkpoint only when it
 * reaches `expectedEventCount` (if known) and carries every required unit
 * (`sessionUsageLedger`, `sessionStats`, `title`); otherwise a cold fold of
 * the complete log.
 * @param sources - the query engine and the optional projection cache.
 * @param header - the listed session's header.
 * @param expectedEventCount - logical event count reported by persistence metadata, when available.
 * @returns the session's cached or folded facts.
 */
export async function coldSessionFacts(
  sources: SessionFactsSources,
  header: SessionHeader,
  expectedEventCount?: number,
): Promise<SessionFacts> {
  const snapshot = sources.cache?.cachedSnapshot(header, FACT_KEYS)
  if (isSnapshotFresh(snapshot, expectedEventCount)) {
    const { sessionUsageLedger, sessionStats, title } = snapshot.values
    if (sessionUsageLedger !== undefined && sessionStats !== undefined && title !== undefined) {
      return factsOf(sessionUsageLedger, sessionStats, title)
    }
  }
  return foldSessionFacts(await sources.query.readSession(header.id))
}

/** Every occupancy figure absent. */
export const NULL_PRESSURE: ContextPressure = Object.freeze({
  pressureTokens: null,
  projectedTokens: null,
  contextWindow: null,
  occupancyPercent: null,
})

/** One fleet node's facts together with its latest request's occupancy. */
export interface SessionNodeLoad {
  facts: SessionFacts
  pressure: ContextPressure
}

/**
 * Load a live fleet node: the registry snapshot when every unit is mounted,
 * else the complete log, which also folds the occupancy a missing token
 * meter leaves unprojected.
 * @param sources - the query engine and projection registry.
 * @param session - the live session.
 * @returns the node's facts and occupancy.
 */
export async function loadLiveNode(sources: SessionFactsSources, session: Session): Promise<SessionNodeLoad> {
  const { sessionStats: stats, title, contextPressure } = sources.projections.snapshot(session, LIVE_KEYS).values
  const complete = stats !== undefined && title !== undefined
  if (complete && contextPressure !== undefined) {
    return { facts: factsOf(liveLedger(sources, session), stats, title), pressure: toContextPressure(contextPressure) }
  }
  const log = await sources.query.readSession(session.id)
  return {
    facts: complete ? factsOf(liveLedger(sources, session), stats, title) : foldSessionFacts(log),
    pressure: contextPressure === undefined ? foldContextPressure(log) : toContextPressure(contextPressure),
  }
}

/**
 * Load a cold fleet node: its projection-cache checkpoint only when it
 * reaches the persisted log head (when `persistence.stat` reports an event
 * count) and carries every required unit (`sessionUsageLedger`,
 * `sessionStats`, `title`, `contextPressure`); otherwise a cold fold of the
 * complete log.
 * @param sources - the query engine and the optional projection cache.
 * @param header - the listed session's header.
 * @returns the node's facts and occupancy.
 */
export async function loadColdNode(sources: SessionFactsSources, header: SessionHeader): Promise<SessionNodeLoad> {
  const snapshot = sources.cache?.cachedSnapshot(header, NODE_KEYS)
  if (snapshot !== undefined) {
    const { sessionUsageLedger, sessionStats, title, contextPressure } = snapshot.values
    if (sessionUsageLedger !== undefined && sessionStats !== undefined && title !== undefined && contextPressure !== undefined) {
      const expectedEventCount = (await sources.persistence?.stat(header.id))?.eventCount
      if (isSnapshotFresh(snapshot, expectedEventCount)) {
        return {
          facts: factsOf(sessionUsageLedger, sessionStats, title),
          pressure: toContextPressure(contextPressure),
        }
      }
    }
  }
  const log = await sources.query.readSession(header.id)
  return { facts: foldSessionFacts(log), pressure: foldContextPressure(log) }
}

function promptTokensOf(usage: TokenUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

/**
 * The occupancy facts of one recorded request sample.
 * @param sample - the fields a projection or a fold supplied; absent fields are `null`.
 * @returns the pressure with `occupancyPercent` derived from the two figures it needs.
 */
export function toContextPressure(sample: ContextPressureProjection): ContextPressure {
  const pressureTokens = sample.pressureTokens ?? null
  const projectedTokens = sample.projectedTokens ?? null
  const contextWindow = sample.contextWindow ?? null
  const occupancyPercent = pressureTokens !== null && contextWindow !== null && contextWindow > 0
    ? (pressureTokens / contextWindow) * 100
    : null
  return { pressureTokens, projectedTokens, contextWindow, occupancyPercent }
}

/**
 * Fold the latest request's occupancy from a complete log. The projection
 * needs a live token meter, so a folded sample never carries `projectedTokens`.
 * @param log - a validated detached observation of the whole log.
 * @returns the pressure of the latest settled request under the latest advertised capacity.
 */
export function foldContextPressure(log: SessionLogSnapshot): ContextPressure {
  let contextWindow: number | undefined
  let pressureTokens: number | undefined
  for (const event of log.events) {
    if (event.type === 'request/context') {
      contextWindow = event.data.contextWindow
    } else if (event.type === 'assistant/message') {
      const usage = event.data.usage ?? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
      if (usage !== undefined) pressureTokens = promptTokensOf(usage)
    }
  }
  return toContextPressure({
    ...contextWindow === undefined ? {} : { contextWindow },
    ...pressureTokens === undefined ? {} : { pressureTokens },
  })
}
