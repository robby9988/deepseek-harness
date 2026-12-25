/**
 * Shared in-process composition for the session-insights specs: a real session
 * store and projection registry, an in-memory persistence backend, a
 * backend-free query engine, the stats and title units, and the insights
 * service over a `:memory:` derived index. Session logs come from one log
 * builder with explicit times, stored cold in the persistence backend or
 * replayed into a live session.
 */

import { Context, type Fiber } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type ContextFormed,
  type SystemMessage,
  type TokenUsage,
  type ToolCallId,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  canonicalHeader,
} from '@deepseek-ai/dsh-session'
import type { EpochHeader, Session, SessionEvent, SessionEventMap, SessionEventType, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import type {
  SessionEventSearchPage,
  SessionEventSearchRequest,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchPage,
} from '@deepseek-ai/dsh-session-query'
import SessionPersistence, {
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
  SessionPersistenceCreateOptions,
  SessionPersistenceOpenOptions,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import * as SessionStats from '@deepseek-ai/dsh-session-stats'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import SessionInsightsService from '@deepseek-ai/dsh-session-insights'
import type { InsightsServiceConfig, UserPricingOverride } from '@deepseek-ai/dsh-session-insights'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

export const ALPHA_CWD = 'C:\\ws\\alpha'
export const BETA_CWD = 'C:\\ws\\beta'

/** Monday 2026-01-05, inside the DeepSeek UTC peak window. */
export const MONDAY = Date.UTC(2026, 0, 5, 1, 0, 0)
/** Tuesday 2026-01-06. */
export const TUESDAY = Date.UTC(2026, 0, 6, 1, 0, 0)
/** Wednesday 2026-01-07. */
export const WEDNESDAY = Date.UTC(2026, 0, 7, 1, 0, 0)
/** The clock every overview in the specs reads against: Wednesday 2026-01-07 at noon. */
export const NOW = Date.UTC(2026, 0, 7, 12, 0, 0)

export function usage(inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number): TokenUsage {
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

/** A settled request with the DeepSeek official route that the verified catalog prices. */
export const DEEPSEEK = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

/** The assistant message source every builder helper stamps. */
const MODEL = { provider: DEEPSEEK.provider, model: DEEPSEEK.model }

/** A route no catalog tier knows, so its cost is unpriced. */
export const UNPRICED = { provider: 'mystery', model: 'unknown-model' } as const

/** One session log with explicit event times. */
export class LogBuilder {
  private _seq = 0
  private _headerSeq: SessionSeq | undefined
  readonly events: SessionEvent[] = []

  private push<K extends SessionEventType>(time: number, type: K, data: SessionEventMap[K], surface = false): SessionEvent<K> {
    const event = {
      type,
      seq: SessionSeq(this._seq++),
      time,
      data,
      ...(surface ? { surfaceOp: 'append' } : {}),
    } as SessionEvent<K>
    this.events.push(event as never)
    return event
  }

  header(time: number, route: { provider: string; model: string } = DEEPSEEK, tools?: readonly ToolSchema[]): this {
    const header: EpochHeader = canonicalHeader({
      config: { provider: route.provider, model: route.model },
      ...(tools === undefined ? {} : { tools: [...tools] }),
    })
    this._headerSeq = this.push(time, 'request/header', { header, reason: 'initial' }).seq
    return this
  }

  context(time: number, route: { provider: string; model: string } = DEEPSEEK, contextWindow?: number): this {
    const context = { ...route, ...(contextWindow === undefined ? {} : { contextWindow }) }
    this.push(time, 'request/context', context)
    return this
  }

  system(time: number, text: string, turn = 0, step = 0): this {
    this.push(time, 'system/message', { turn, step, message: createSystemMessage(text) }, true)
    return this
  }

  /** A system message whose sources name each active section, the way the system-prompt plugin admits them. */
  sectionedSystem(time: number, sections: readonly (readonly [name: string, text: string])[]): this {
    const message = createMessage({
      role: 'system',
      content: sections.map(([, text]) => ({ type: 'text', text })),
      source: {
        kind: 'system-prompt',
        sections: sections.map(([name], contentIndex) => ({ name, state: 'active' as const, order: contentIndex, contentIndex })),
      },
    })
    this.push(time, 'system/message', { turn: 0, step: 0, message }, true)
    return this
  }

  user(time: number, text: string, _turn: number): this {
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    this.push(time, 'user/message', message, true)
    return this
  }

  title(time: number, title: string): this {
    this.push(time, 'session/title', { title, messageSeqs: [], source: { kind: 'user' } })
    return this
  }

  /** One closed step whose assembled message settles `sample`. */
  step(
    time: number,
    turn: number,
    step: number,
    sample: TokenUsage,
    text = 'done',
    toolCall?: { callId: string; name: string; result: string },
  ): this {
    this.push(time, 'step/start', { turn, step })
    if (toolCall !== undefined) {
      const callId = brandString<ToolCallId>(toolCall.callId)
      this.push(time + 10, 'tool/call', { turn, step, callId, name: toolCall.name, arguments: '{}' })
      const message = createToolResultMessage({
        callId, content: [{ type: 'text', text: toolCall.result }], isError: false,
      })
      this.push(time + 20, 'tool/result', { turn, step, message }, true)
    }
    this.push(time + 100, 'assistant/message', {
      turn,
      step,
      message: createAssistantMessage({ content: [{ type: 'text', text }], source: MODEL }),
      stream: [],
      usage: sample,
    }, true)
    this.push(time + 110, 'step/end', { turn, step })
    return this
  }

  /** One turn with one settling step; the turn opens at `time`. */
  turn(time: number, turn: number, sample: TokenUsage, text = 'done'): this {
    this.push(time, 'turn/start', { turn })
    this.step(time + 1, turn, 1, sample, text)
    return this
  }

  summary(time: number, shadowedTokenCount: number, sample?: TokenUsage, text = 'summary'): this {
    this.push(time, 'compaction/summary', {
      compactionId: CompactionId(`summary-${this._seq}`),
      summary: [{ type: 'text', text }],
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(Math.max(0, this._seq - 1)) },
      shadowedSeqs: [],
      shadowedTokenCount,
      provider: DEEPSEEK.provider,
      model: DEEPSEEK.model,
      ...(sample === undefined ? {} : { usage: sample }),
    })
    return this
  }

  prune(time: number, shadowedTokenCount: number): this {
    this.push(time, 'compaction/prune', {
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(Math.max(0, this._seq - 1)) },
      shadowedSeqs: [],
      shadowedTokenCount,
    })
    return this
  }

  /** A tool-addition developer message bound to the most recent request header. */
  developerAddition(time: number, turn: number, step: number, toolName: string): this {
    if (this._headerSeq === undefined) throw new Error('developerAddition needs a request/header first')
    this.push(time, 'developer/message', {
      turn,
      step,
      headerSeq: this._headerSeq,
      message: createDeveloperMessage({ source: { kind: 'test' }, content: [{ type: 'tool-addition', toolName }] }),
    }, true)
    return this
  }

  /** An assistant message whose usage arrives only as the last stream chunk. */
  streamUsage(time: number, turn: number, step: number, sample: TokenUsage): this {
    this.push(time, 'assistant/message', {
      turn,
      step,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: MODEL }),
      stream: [{ type: 'chunk', time, chunk: { type: 'usage', usage: sample } }],
    }, true)
    return this
  }

  /** An assistant message carrying arbitrary content blocks, without usage. */
  richAssistant(time: number, turn: number, step: number, content: readonly ContentBlock[]): this {
    this.push(time, 'assistant/message', {
      turn,
      step,
      message: createAssistantMessage({
        content: [...content],
        source: { provider: DEEPSEEK.provider, model: DEEPSEEK.model },
      }),
      stream: [],
    }, true)
    return this
  }

  /** A tool result whose call id no `tool/call` names. */
  orphanToolResult(time: number, turn: number, step: number): this {
    this.push(time, 'tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>('orphan-call'), content: [{ type: 'text', text: 'orphan' }], isError: false,
      }),
    }, true)
    return this
  }

  /** A max-tokens style assistant message with no content, which sends nothing to the model. */
  emptyAssistant(time: number, turn: number, step: number): this {
    this.push(time, 'assistant/message', {
      turn,
      step,
      message: createAssistantMessage({ content: [], source: MODEL }),
      stream: [],
      usage: usage(5, 0),
    }, true)
    return this
  }

  /** An empty system node, which keeps its surface position without a message. */
  emptySystem(time: number): this {
    this.push(time, 'system/message', { turn: 0, step: 0, message: createSystemMessage('') }, true)
    return this
  }

  /** A caller-built system message, for source shapes the helpers above do not produce. */
  systemMessage(time: number, message: SystemMessage): this {
    this.push(time, 'system/message', { turn: 0, step: 0, message }, true)
    return this
  }
}

/** One stored session of the in-memory backend. */
export interface StoredSession {
  header: SessionHeader
  events: SessionEvent[]
  revision: string
  inheritedEventCount: SessionLogOffset
}

class MemoryHandle implements SessionHandle {
  readonly inheritedEventCount: SessionLogOffset

  constructor(
    readonly id: SessionId,
    readonly header: SessionHeader,
    readonly access: SessionAccess,
    private readonly _owner: MemoryPersistence,
    inheritedEventCount: SessionLogOffset,
  ) {
    this.inheritedEventCount = inheritedEventCount
  }

  read(offset = 0, length?: number, _options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    const entry = this._owner.entries.get(this.id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(this.id))
    const from = structuredClone(entry.events).filter(event => event.seq >= offset)
    return Promise.resolve({ eventState: 'detached', events: length === undefined ? from : from.slice(0, length) })
  }

  append(_events: readonly SessionEvent[], _options?: SessionHandleAppendOptions): Promise<void> {
    return Promise.reject(new SessionReadOnlyError(this.id, 'append'))
  }

  flush(_options?: SessionHandleFlushOptions): Promise<void> {
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}

/** Creation metadata and revision of a stored cold session. */
export interface StoreOptions {
  cwd?: string
  parentSession?: string
  createdAt?: number
  revision?: string
  inheritedEventCount?: number
  reportEventCount?: boolean
}

/** In-memory persistence: whole logs keyed by id with caller-set revisions. */
export class MemoryPersistence extends SessionPersistence {
  readonly entries = new Map<SessionId, StoredSession & { reportEventCount?: boolean }>()

  /** Store or replace one cold session. */
  store(id: string, log: LogBuilder | readonly SessionEvent[], options: StoreOptions = {}): StoredSession {
    const events = log instanceof LogBuilder ? [...log.events] : [...log]
    const inheritedEventCount = SessionLogOffset(options.inheritedEventCount ?? 0)
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: SessionId(id),
      createdAt: options.createdAt ?? MONDAY,
      isSeeded: inheritedEventCount > 0,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.parentSession === undefined ? {} : { parentSession: SessionId(options.parentSession) }),
    }
    const entry = {
      header,
      events,
      revision: options.revision ?? `r${events.length}`,
      inheritedEventCount,
      ...(options.reportEventCount === undefined ? {} : { reportEventCount: options.reportEventCount }),
    }
    this.entries.set(header.id, entry)
    return entry
  }

  override async create(_header: SessionHeader, _options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    throw new Error('MemoryPersistence.create is not used by these specs')
  }

  override async open(id: SessionId, access: SessionAccess, _options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    const entry = this.entries.get(id)
    if (entry === undefined) throw new SessionPersistenceNotFoundError(id)
    return new MemoryHandle(id, entry.header, access, this, entry.inheritedEventCount)
  }

  override async flush(): Promise<void> {}

  override async stat(id: SessionId): Promise<SessionPersistenceSnapshot | undefined> {
    const entry = this.entries.get(id)
    return entry === undefined ? undefined : this._snapshot(entry)
  }

  override async list(): Promise<readonly SessionPersistenceSnapshot[]> {
    return [...this.entries.values()].map(entry => this._snapshot(entry))
  }

  private _snapshot(entry: StoredSession & { reportEventCount?: boolean }): SessionPersistenceSnapshot {
    return {
      header: structuredClone(entry.header),
      revision: SessionPersistenceRevision(entry.revision),
      ...(entry.reportEventCount ? { eventCount: entry.events.length } : {}),
    }
  }
}

/** A backend-free query engine: exact reads and traces over the store and the persistence backend. */
export class TestSessionQueryEngine extends SessionQueryEngine {
  override searchSessions(_request: never, _exec?: SessionSearchExecContext): Promise<SessionSearchPage<SessionSearchHit>> {
    return Promise.resolve({ items: [] })
  }

  override async searchEvents(request: SessionEventSearchRequest, _exec?: SessionSearchExecContext): Promise<SessionEventSearchPage> {
    return { session: (await this.readSurface(request.sessionId)).session, items: [] }
  }
}

const titleUnit = {
  name: 'test-title-unit',
  inject: ['sessionProjections'],
  async apply(ctx: Context): Promise<void> {
    await ctx.sessionProjections.register(titleProjectionDefinition)
  },
}

/** Service configuration overrides accepted by {@link mount}. */
export interface MountConfig {
  path?: string
  openAt?: InsightsServiceConfig['openAt']
  journalMode?: InsightsServiceConfig['journalMode']
  staleAfterDays?: number
  pricingOverrides?: readonly UserPricingOverride[]
}

/** What a projection cache double returns for one session. */
export interface CacheHit {
  asOfSeq: number
  values: Record<string, unknown>
}

export interface MountOptions {
  /** Service configuration overrides; the index defaults to `:memory:` opened at startup. */
  config?: MountConfig
  /** Mount the token meter, which registers the `contextPressure` unit. Defaults to true. */
  tokenMeter?: boolean
  /** Mount the stats and title units. Defaults to true. */
  stats?: boolean
  /** Provide a projection cache double whose `cachedSnapshot` is this function. */
  cache?: (meta: SessionHeader, keys: unknown) => CacheHit | undefined
  /** Skip the insights service, for tests that mount it themselves. */
  service?: boolean
}

export interface Mounted {
  ctx: Context
  persistence: MemoryPersistence
  /** The insights service fiber, or `undefined` when `service: false`. */
  service: Fiber | undefined
}

/** Boot the composition and dispose it with `ctx.fiber.dispose()`. */
export async function mount(options: MountOptions = {}): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(MemoryPersistence)
  const persistence = ctx.get('sessionPersistence') as MemoryPersistence | undefined
  if (persistence === undefined) throw new Error('the in-memory persistence service did not mount')
  if (options.stats !== false) {
    await ctx.plugin(SessionStats)
    await ctx.plugin(titleUnit)
  }
  if (options.tokenMeter !== false) await ctx.plugin(TokenMeter)
  if (options.cache !== undefined) {
    ctx.provide('sessionProjectionCache', { cachedSnapshot: options.cache } as never)
  }
  let service: Fiber | undefined
  if (options.service !== false) {
    const cfg = options.config ?? {}
    service = await ctx.plugin(SessionInsightsService, {
      path: cfg.path ?? ':memory:',
      openAt: cfg.openAt ?? 'startup',
      journalMode: cfg.journalMode ?? 'wal',
      ...(cfg.staleAfterDays === undefined ? {} : { staleAfterDays: cfg.staleAfterDays }),
      ...(cfg.pricingOverrides === undefined ? {} : { pricingOverrides: [...cfg.pricingOverrides] }),
    })
  }
  return { ctx, persistence, service }
}

/** Creation metadata of a live session. */
export interface LiveMeta extends StoreOptions {
  revision?: never
}

/** A live session replaying `log` with the given creation metadata. */
export function liveSession(ctx: Context, id: string, log: LogBuilder | readonly SessionEvent[], meta: LiveMeta = {}): Session {
  return ctx.sessions.create(SessionId(id), {
    seed: log instanceof LogBuilder ? [...log.events] : [...log],
    meta: {
      createdAt: meta.createdAt ?? MONDAY,
      ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta.parentSession === undefined ? {} : { parentSession: SessionId(meta.parentSession) }),
    },
  })
}
