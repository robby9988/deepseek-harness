/**
 * The disposable derived SQLite aggregator. One serialized reconciliation
 * brings the persisted read-model tables and the connection-local live
 * mirrors up to date with the persistence listing and `ctx.sessions`; every
 * overview and day listing reconciles first and then aggregates the rows of
 * its day range under the pricing in effect at read time.
 *
 * @module @deepseek-ai/dsh-session-insights/sqlite-store
 */

import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Session, SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import {
  buildDaySessions,
  buildOverview,
  isUtcDay,
  resolveRange,
  type IndexedBucket,
  type IndexedCompaction,
  type IndexedSession,
  type OverviewFilter,
  type PricingContext,
} from './aggregate.ts'
import { InsightsError } from './error.ts'
import { coldSessionFacts, liveSessionFacts, type SessionFacts, type SessionFactsSources } from './session-facts.ts'
import type { InsightsDaySessionsRequest, InsightsDaySessionsResult, InsightsOverviewRequest, InsightsOverviewResult } from './types.ts'

const count = z.number().int().nonnegative()
const nullableText = z.string().nullable()

/** Row readers validate SQLite's dynamic values at the durable boundary. */
const indexedRevisionRow = z.object({ id: z.string(), revision: z.string() }).strict()
const sessionRow = z.object({
  live: z.union([z.literal(0), z.literal(1)]),
  id: z.string(),
  created_at: z.number(),
  cwd: nullableText,
  title: nullableText,
  turns: count,
  steps: count,
  llm_ms: count,
  tool_ms: count,
  ttft_ms: count,
  ttft_steps: count,
  decode_ms: count,
  decode_tokens: count,
}).strict()
const bucketRow = z.object({
  session_id: z.string(),
  day: z.string(),
  provider: z.string(),
  model: z.string(),
  time_slot: z.enum(['peak', 'offpeak']),
  prompt_band: z.enum(['le100k', '100k_200k', '200k_272k', '272k_512k', 'gt512k']),
  uncached_input: count,
  output_tokens: count,
  cache_read: count,
  cache_write: count,
  cache_write_long: count,
  requests: count.positive(),
}).strict()
const compactionRow = z.object({
  session_id: z.string(),
  day: z.string(),
  compaction_count: count,
  prune_count: count,
  shadowed_tokens: count,
}).strict()

/** The sources the store reconciles and folds through. */
export type InsightsSources = SessionFactsSources & { sessions: SessionStore }

/** One session's complete set of rows, ready for either table family. */
interface SessionRows {
  id: string
  revision: string
  createdAt: number
  cwd: string | null
  parentSessionId: string | null
  facts: SessionFacts
}

interface IndexedSessionRows {
  snapshot: SessionPersistenceSnapshot
  facts: SessionFacts
}

/** Prepared insert statements of one table family, persisted or live. */
interface Inserts {
  session: ReturnType<DatabaseSync['prepare']>
  bucket: ReturnType<DatabaseSync['prepare']>
  compaction: ReturnType<DatabaseSync['prepare']>
}

/** Run one SQLite operation, reporting a failure as the database error code with the cause chained. */
function wrapDatabaseError<T>(operation: string, run: () => T): T {
  try {
    return run()
  } catch (error) {
    throw new InsightsError(
      `session-insights: ${operation} failed: ${String(error)}`,
      'INSIGHTS_DATABASE_FAILED',
      { cause: error },
    )
  }
}

/**
 * The derived index owner. Callers never touch SQLite directly: the store
 * reconciles through a promise queue so concurrent callers never interleave
 * on the TEMP mirrors or a transaction, then reads a consistent row set.
 */
export class InsightsSqliteStore {
  private readonly _inserts: Record<'persisted' | 'live', Inserts>
  private readonly _deletes: ReturnType<DatabaseSync['prepare']>[]
  private _tail: Promise<void> = Promise.resolve()
  private _closing: Promise<void> | undefined

  constructor(
    private readonly db: DatabaseSync,
    private readonly sources: InsightsSources,
  ) {
    this._inserts = {
      persisted: this._prepareInserts('persisted_'),
      live: this._prepareInserts('temp.live_'),
    }
    this._deletes = [
      this.db.prepare('DELETE FROM persisted_sessions WHERE id = ?'),
      this.db.prepare('DELETE FROM persisted_buckets WHERE session_id = ?'),
      this.db.prepare('DELETE FROM persisted_compactions WHERE session_id = ?'),
    ]
  }

  private _prepareInserts(prefix: string): Inserts {
    return {
      session: this.db.prepare(
        `INSERT INTO ${prefix}sessions (id, revision, created_at, cwd, parent_session, title, turns, steps, `
        + 'llm_ms, tool_ms, ttft_ms, ttft_steps, decode_ms, decode_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      bucket: this.db.prepare(
        `INSERT INTO ${prefix}buckets (session_id, day, provider, model, time_slot, prompt_band, `
        + 'uncached_input, output_tokens, cache_read, cache_write, cache_write_long, requests) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      compaction: this.db.prepare(
        `INSERT INTO ${prefix}compactions (session_id, day, compaction_count, prune_count, shadowed_tokens) VALUES (?, ?, ?, ?, ?)`,
      ),
    }
  }

  /**
   * Reconcile the index with the persistence listing and the live sessions.
   * Reconciliations are serialized; a failed run rejects its own caller only.
   * @returns when the index reflects the current corpus.
   */
  reconcile(): Promise<void> {
    if (this._closing !== undefined) {
      return Promise.reject(new InsightsError('session-insights: the derived index is closed', 'INSIGHTS_DATABASE_FAILED'))
    }
    const run = this._tail.then(() => this._reconcile())
    this._tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async _reconcile(): Promise<void> {
    const live = this.sources.sessions.list()
    const liveIds = new Set<SessionId>(live.map(session => session.id))
    const indexed = this._indexedRevisions()
    const kept = new Map<string, SessionPersistenceSnapshot>()
    for (const snapshot of this.sources.persistence === undefined ? [] : await this.sources.persistence.list()) {
      if (!liveIds.has(snapshot.header.id)) kept.set(snapshot.header.id, snapshot)
    }
    const removed = [...indexed.keys()].filter(id => !kept.has(id))
    const indexedRows: IndexedSessionRows[] = []
    for (const [id, snapshot] of kept) {
      if (indexed.get(id) !== snapshot.revision) {
        indexedRows.push({
          snapshot,
          facts: await coldSessionFacts(this.sources, snapshot.header, snapshot.eventCount),
        })
      }
    }
    const liveRows: Array<{ session: Session; facts: SessionFacts }> = []
    for (const session of live) {
      liveRows.push({ session, facts: await liveSessionFacts(this.sources, session) })
    }
    this._commit(removed, indexedRows, liveRows)
  }

  private _indexedRevisions(): Map<string, string> {
    return wrapDatabaseError('reading the indexed sessions', () => {
      const rows = this.db.prepare('SELECT id, revision FROM persisted_sessions').all()
      return new Map(rows.map((row) => {
        const { id, revision } = indexedRevisionRow.parse(row)
        return [id, revision]
      }))
    })
  }

  private _commit(
    removed: readonly string[],
    indexedRows: readonly IndexedSessionRows[],
    liveRows: ReadonlyArray<{ session: Session; facts: SessionFacts }>,
  ): void {
    wrapDatabaseError('reconciling the derived index', () => {
      this.db.exec('BEGIN')
      try {
        for (const id of removed) this._deleteSession(id)
        for (const { snapshot, facts } of indexedRows) {
          this._deleteSession(snapshot.header.id)
          this._insertSession('persisted', rowsOf(snapshot, facts))
        }
        this.db.exec('DELETE FROM temp.live_sessions')
        this.db.exec('DELETE FROM temp.live_buckets')
        this.db.exec('DELETE FROM temp.live_compactions')
        for (const { session, facts } of liveRows) {
          this._insertSession('live', {
            id: session.id,
            revision: '',
            createdAt: session.header.createdAt,
            cwd: session.header.cwd ?? null,
            parentSessionId: session.header.parentSession ?? null,
            facts,
          })
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    })
  }

  private _deleteSession(id: string): void {
    for (const statement of this._deletes) statement.run(id)
  }

  private _insertSession(family: 'persisted' | 'live', rows: SessionRows): void {
    const { stats } = rows.facts
    const inserts = this._inserts[family]
    inserts.session.run(
      rows.id,
      rows.revision,
      rows.createdAt,
      rows.cwd,
      rows.parentSessionId,
      rows.facts.title,
      stats.turns,
      stats.steps,
      stats.llmMs,
      stats.toolMs,
      stats.ttftMs,
      stats.ttftSteps,
      stats.decodeMs,
      stats.decodeTokens,
    )
    for (const bucket of rows.facts.ledger.buckets) {
      inserts.bucket.run(
        rows.id,
        bucket.day,
        bucket.provider,
        bucket.model,
        bucket.timeSlot,
        bucket.promptBand,
        bucket.uncachedInputTokens,
        bucket.outputTokens,
        bucket.cacheReadTokens,
        bucket.cacheWriteTokens,
        bucket.cacheWriteLongTokens ?? 0,
        bucket.requests,
      )
    }
    for (const compaction of rows.facts.ledger.compactions) {
      inserts.compaction.run(rows.id, compaction.day, compaction.compactionCount, compaction.pruneCount, compaction.shadowedTokens)
    }
  }

  /**
   * The overview of one reporting window over the reconciled index.
   * @param request - the range and the session and route filters.
   * @param pricing - the clock and the live pricing every cost is evaluated under.
   * @returns the overview without contributor sections.
   * @throws {InsightsError} `INSIGHTS_INVALID_REQUEST` for a malformed custom range; `INSIGHTS_DATABASE_FAILED` when SQLite fails.
   */
  async overview(request: InsightsOverviewRequestRows, pricing: PricingContext): Promise<InsightsOverviewResult> {
    const window = resolveRange(request.range, pricing.nowMs)
    await this.reconcile()
    const filter: OverviewFilter = { cwd: request.cwd, provider: request.provider, model: request.model }
    return buildOverview({
      window,
      filter,
      pricing,
      sessions: this._readSessions(),
      buckets: this._readBuckets(window.fromDay, window.toDay),
      compactions: this._readCompactions(window.fromDay, window.toDay),
    })
  }

  /**
   * The sessions with a request on one UTC day over the reconciled index.
   * @param request - the day and the session and route filters.
   * @param pricing - the clock and the live pricing every cost is evaluated under.
   * @returns the day listing.
   * @throws {InsightsError} `INSIGHTS_INVALID_REQUEST` for a malformed day; `INSIGHTS_DATABASE_FAILED` when SQLite fails.
   */
  async daySessions(request: DaySessionsRequestRows, pricing: PricingContext): Promise<InsightsDaySessionsResult> {
    if (!isUtcDay(request.day)) {
      throw new InsightsError(
        `session-insights: invalid day ${JSON.stringify(request.day)}; expected a YYYY-MM-DD UTC day`,
        'INSIGHTS_INVALID_REQUEST',
      )
    }
    await this.reconcile()
    const sessions = buildDaySessions({
      filter: { cwd: request.cwd, provider: request.provider, model: request.model },
      pricing,
      sessions: this._readSessions(),
      buckets: this._readBuckets(request.day, request.day),
    })
    return { day: request.day, sessions }
  }

  /**
   * Wait for queued reconciliations to finish and close the database handle;
   * subsequent calls return the same promise and the store is unusable afterwards.
   * @returns when the database handle is closed.
   */
  close(): Promise<void> {
    this._closing ??= this._tail.then(() => {
      this.db.close()
    })
    return this._closing
  }

  private _readSessions(): IndexedSession[] {
    return wrapDatabaseError('reading the indexed sessions', () => {
      const rows = this.db.prepare(
        'SELECT live, id, created_at, cwd, title, turns, steps, llm_ms, tool_ms, ttft_ms, ttft_steps, decode_ms, decode_tokens '
        + 'FROM all_sessions ORDER BY id',
      ).all().map(row => sessionRow.parse(row))
      return rows.map(row => ({
        id: row.id,
        createdAt: row.created_at,
        cwd: row.cwd,
        title: row.title,
        live: row.live === 1,
        stats: {
          turns: row.turns,
          steps: row.steps,
          llmMs: row.llm_ms,
          toolMs: row.tool_ms,
          ttftMs: row.ttft_ms,
          ttftSteps: row.ttft_steps,
          decodeMs: row.decode_ms,
          decodeTokens: row.decode_tokens,
        },
      }))
    })
  }

  /** Both day bounds are inclusive; `null` leaves a bound open. */
  private _dayFilter(fromDay: string | null, toDay: string | null): [string | null, string | null, string | null, string | null] {
    return [fromDay, fromDay, toDay, toDay]
  }

  private _readBuckets(fromDay: string | null, toDay: string | null): IndexedBucket[] {
    return wrapDatabaseError('reading the indexed buckets', () => {
      const rows = this.db.prepare(
        'SELECT session_id, day, provider, model, time_slot, prompt_band, uncached_input, output_tokens, cache_read, '
        + 'cache_write, cache_write_long, requests FROM all_buckets '
        + 'WHERE (? IS NULL OR day >= ?) AND (? IS NULL OR day <= ?) ORDER BY day, session_id, provider, model',
      ).all(...this._dayFilter(fromDay, toDay)).map(row => bucketRow.parse(row))
      return rows.map(row => ({
        sessionId: row.session_id,
        day: row.day,
        provider: row.provider,
        model: row.model,
        timeSlot: row.time_slot,
        promptBand: row.prompt_band,
        uncachedInputTokens: row.uncached_input,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read,
        cacheWriteTokens: row.cache_write,
        cacheWriteLongTokens: row.cache_write_long,
        requests: row.requests,
      }))
    })
  }

  private _readCompactions(fromDay: string | null, toDay: string | null): IndexedCompaction[] {
    return wrapDatabaseError('reading the indexed compactions', () => {
      const rows = this.db.prepare(
        'SELECT session_id, day, compaction_count, prune_count, shadowed_tokens FROM all_compactions '
        + 'WHERE (? IS NULL OR day >= ?) AND (? IS NULL OR day <= ?) ORDER BY day, session_id',
      ).all(...this._dayFilter(fromDay, toDay)).map(row => compactionRow.parse(row))
      return rows.map(row => ({
        sessionId: row.session_id,
        day: row.day,
        compactionCount: row.compaction_count,
        pruneCount: row.prune_count,
        shadowedTokens: row.shadowed_tokens,
      }))
    })
  }
}

/** The range and filter rows of an overview request, with the clock carried by the pricing context. */
export type InsightsOverviewRequestRows = Omit<InsightsOverviewRequest, 'nowMs'>

/** The day and filter rows of a day listing request, with the clock carried by the pricing context. */
export type DaySessionsRequestRows = Omit<InsightsDaySessionsRequest, 'nowMs'>

function rowsOf(snapshot: SessionPersistenceSnapshot, facts: SessionFacts): SessionRows {
  return {
    id: snapshot.header.id,
    revision: snapshot.revision,
    createdAt: snapshot.header.createdAt,
    cwd: snapshot.header.cwd ?? null,
    parentSessionId: snapshot.header.parentSession ?? null,
    facts,
  }
}
