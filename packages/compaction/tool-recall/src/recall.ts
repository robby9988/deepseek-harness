/**
 * Asynchronous log-backed `history_read` and `history_search` execution helpers.
 *
 * @module @deepseek-ai/dsh-tool-recall/recall
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { renderTranscriptEvents } from '@deepseek-ai/dsh-compaction'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ResolvedToolRecallConfig } from './config.ts'
import { RecallError } from './errors.ts'

/** One paginated transcript slice returned by `history_read`. */
export interface HistoryReadValue {
  checkpoint: string
  range: { start: number; end: number }
  totalChars: number
  offset: number
  nextOffset: number | null
  truncated: boolean
  transcript: string
}

/** One literal match returned by `history_search`. */
export interface HistorySearchHit {
  checkpoint: string
  seq: number
  role: 'user' | 'assistant' | 'tool'
  snippet: string
}

/** Coverage-annotated search response returned by `history_search`. */
export interface HistorySearchValue {
  query: string
  scannedCheckpoints: number
  scannedEvents: number
  matched: number
  truncated: boolean
  hits: HistorySearchHit[]
  hint?: string
}

/** Arguments accepted by `history_read`. */
export interface HistoryReadArgs {
  checkpoint: string | number
  offset?: number
  limitChars?: number
}

/** Arguments accepted by `history_search`. */
export interface HistorySearchArgs {
  query: string
  checkpoint?: string | number
  limit?: number
}

const CHECKPOINT_ID_PATTERN = /^c?(\d+)$/

/**
 * Parse a checkpoint reference (`c<seq>`, integer string, or integer number)
 * into a branded `SessionSeq`.
 * @param raw - raw checkpoint argument from the caller.
 * @returns parsed non-negative safe `SessionSeq`.
 */
export function parseCheckpointSeq(raw: string | number): SessionSeq {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0 || Object.is(raw, -0)) {
      throw new RecallError(`invalid checkpoint id: ${String(raw)}`, 'RECALL_INVALID_CHECKPOINT')
    }
    return SessionSeq(raw)
  }
  const match = CHECKPOINT_ID_PATTERN.exec(raw.trim())
  if (match === null) {
    throw new RecallError(`invalid checkpoint id: ${JSON.stringify(raw)}`, 'RECALL_INVALID_CHECKPOINT')
  }
  const parsed = Number(match[1])
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new RecallError(`invalid checkpoint id: ${JSON.stringify(raw)}`, 'RECALL_INVALID_CHECKPOINT')
  }
  return SessionSeq(parsed)
}

/**
 * Resolve one committed `compaction/summary` event by sequence number.
 * Rejects missing seqs, non-summary events, and orphaned `compaction/start` seqs.
 */
function requireSummaryEvent(
  eventsBySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  seq: SessionSeq,
): SessionEvent<'compaction/summary'> {
  const event = eventsBySeq.get(seq)
  if (event === undefined || event.type !== 'compaction/summary') {
    throw new RecallError(
      `checkpoint c${seq} does not reference a committed compaction/summary event`,
      'RECALL_CHECKPOINT_NOT_FOUND',
    )
  }
  return event
}

/** Require an active agent context so reads stay scoped to the caller's session. */
function requireAgentSessionId(exec: ToolRunContext, toolName: string): NonNullable<ToolRunContext['agent']>['session']['id'] {
  if (exec.agent === undefined) {
    throw new RecallError(`${toolName} requires an agent context`, 'RECALL_AGENT_REQUIRED')
  }
  return exec.agent.session.id
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Slice `[offset, offset + limit)` without splitting a UTF-16 surrogate pair. */
function sliceSurrogateSafe(text: string, offset: number, limit: number): {
  slice: string
  end: number
} {
  let start = offset
  if (start > 0 && start < text.length
    && isLowSurrogate(text.charCodeAt(start))
    && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1
  }
  let end = Math.min(text.length, start + limit)
  if (end < text.length && end > start
    && isHighSurrogate(text.charCodeAt(end - 1))
    && isLowSurrogate(text.charCodeAt(end))) {
    if (end - 1 > start) end -= 1
    else end += 1
  }
  return { slice: text.slice(start, end), end }
}

/**
 * Execute `history_read` against the caller's session via `ctx.sessionQuery`.
 * @param ctx - context carrying `sessionQuery`.
 * @param config - validated recall configuration.
 * @param args - parsed tool arguments.
 * @param exec - invocation context carrying the owning agent.
 * @returns paginated rendered transcript for the requested checkpoint.
 */
export async function executeHistoryRead(
  ctx: Context & { sessionQuery: SessionQueryEngine },
  config: ResolvedToolRecallConfig,
  args: HistoryReadArgs,
  exec: ToolRunContext,
): Promise<HistoryReadValue> {
  const sessionId = requireAgentSessionId(exec, 'history_read')
  const seq = parseCheckpointSeq(args.checkpoint)
  const offset = args.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RecallError(`offset (${String(offset)}) must be a non-negative safe integer`, 'RECALL_INVALID_ARGS')
  }
  const rawLimit = args.limitChars ?? config.maxReadChars
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new RecallError(`limitChars (${String(rawLimit)}) must be a positive safe integer`, 'RECALL_INVALID_ARGS')
  }
  const effectiveLimit = Math.min(rawLimit, config.maxReadChars)

  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  const eventsBySeq = new Map<SessionSeq, SessionEvent>(snapshot.events.map(event => [event.seq, event]))
  const summaryEvent = requireSummaryEvent(eventsBySeq, seq)
  const shadowedEvents: SessionEvent[] = []
  for (const shadowedSeq of summaryEvent.data.shadowedSeqs) {
    const event = eventsBySeq.get(shadowedSeq)
    if (event !== undefined) shadowedEvents.push(event)
  }

  const transcript = renderTranscriptEvents(shadowedEvents, { labelStateCheckpoints: true })
  const totalChars = transcript.length
  if (offset > totalChars) {
    throw new RecallError(
      `offset (${offset}) exceeds rendered transcript length (${totalChars})`,
      'RECALL_INVALID_ARGS',
    )
  }
  const { slice, end } = sliceSurrogateSafe(transcript, offset, effectiveLimit)
  const truncated = end < totalChars
  return {
    checkpoint: `c${seq}`,
    range: {
      start: summaryEvent.data.shadowedRange.start,
      end: summaryEvent.data.shadowedRange.end,
    },
    totalChars,
    offset,
    nextOffset: truncated ? end : null,
    truncated,
    transcript: slice,
  }
}

/** Extract searchable plain text and role from a conversation surface event. */
function extractConversationEntry(event: SessionEvent): { role: 'user' | 'assistant' | 'tool'; text: string } | null {
  switch (event.type) {
    case 'user/message': {
      const text = blocksToSearchText(event.data.content)
      return text.length > 0 ? { role: 'user', text } : null
    }
    case 'assistant/message': {
      const text = blocksToSearchText(event.data.message.content)
      return text.length > 0 ? { role: 'assistant', text } : null
    }
    case 'tool/result': {
      const text = blocksToSearchText(event.data.message.content)
      return text.length > 0 ? { role: 'tool', text } : null
    }
    default:
      return null
  }
}

function blocksToSearchText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) parts.push(block.text)
        break
      case 'tool-call':
        parts.push(`[tool call ${block.name}: ${block.arguments}]`)
        break
      // ContentBlockMap is merge-extensible; omit reasoning, image, and unknown blocks.
      default:
        break
    }
  }
  return parts.join('\n')
}

/** Build a bounded surrogate-safe snippet centered on the first match offset. */
function buildSnippet(text: string, matchIndex: number, matchLength: number, maxChars: number): string {
  if (text.length <= maxChars) return text
  const padding = Math.max(0, Math.floor((maxChars - matchLength) / 2))
  let start = Math.max(0, matchIndex - padding)
  let end = Math.min(text.length, start + maxChars)
  if (end - start < maxChars) start = Math.max(0, end - maxChars)
  if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1
  }
  if (end < text.length && end > start
    && isHighSurrogate(text.charCodeAt(end - 1))
    && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  const prefix = start > 0 ? '...' : ''
  const suffix = end < text.length ? '...' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}

/**
 * Execute `history_search` across every committed checkpoint's shadowed span
 * (or one specified checkpoint), preserving two-hop reachability through
 * superseded state checkpoints.
 * @param ctx - context carrying `sessionQuery`.
 * @param config - validated recall configuration.
 * @param args - parsed tool arguments.
 * @param exec - invocation context carrying the owning agent.
 * @returns coverage metadata, literal match snippets, and a zero-match hint when empty.
 */
export async function executeHistorySearch(
  ctx: Context & { sessionQuery: SessionQueryEngine },
  config: ResolvedToolRecallConfig,
  args: HistorySearchArgs,
  exec: ToolRunContext,
): Promise<HistorySearchValue> {
  const sessionId = requireAgentSessionId(exec, 'history_search')
  if (args.query.trim().length === 0) {
    throw new RecallError('query must be a non-empty string', 'RECALL_INVALID_ARGS')
  }
  const rawLimit = args.limit ?? config.defaultSearchLimit
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new RecallError(`limit (${String(rawLimit)}) must be a positive safe integer`, 'RECALL_INVALID_ARGS')
  }
  const effectiveLimit = Math.min(rawLimit, config.maxSearchLimit)
  const targetSeq = args.checkpoint === undefined ? undefined : parseCheckpointSeq(args.checkpoint)

  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  const eventsBySeq = new Map<SessionSeq, SessionEvent>(snapshot.events.map(event => [event.seq, event]))
  const allCheckpoints = snapshot.events.filter(
    (event): event is SessionEvent<'compaction/summary'> => event.type === 'compaction/summary',
  )
  const checkpoints = targetSeq === undefined
    ? allCheckpoints
    : [requireSummaryEvent(eventsBySeq, targetSeq)]

  const needle = args.query.toLowerCase()
  const hits: HistorySearchHit[] = []
  const seenEventSeqs = new Set<SessionSeq>()
  let scannedEvents = 0
  let matched = 0
  let truncated = false

  for (const cp of checkpoints) {
    for (const shadowedSeq of cp.data.shadowedSeqs) {
      if (seenEventSeqs.has(shadowedSeq)) continue
      seenEventSeqs.add(shadowedSeq)
      scannedEvents += 1
      const event = eventsBySeq.get(shadowedSeq)
      if (event === undefined) continue
      const entry = extractConversationEntry(event)
      if (entry === null) continue
      const matchIndex = entry.text.toLowerCase().indexOf(needle)
      if (matchIndex === -1) continue
      matched += 1
      if (hits.length < effectiveLimit) {
        hits.push({
          checkpoint: `c${cp.seq}`,
          seq: event.seq,
          role: entry.role,
          snippet: buildSnippet(entry.text, matchIndex, args.query.length, config.snippetContextChars),
        })
      } else {
        truncated = true
      }
    }
  }

  if (matched === 0) {
    const available = allCheckpoints.length === 0
      ? 'none'
      : allCheckpoints.map(cp => `c${cp.seq}`).join(', ')
    return {
      query: args.query,
      scannedCheckpoints: checkpoints.length,
      scannedEvents,
      matched: 0,
      truncated: false,
      hits: [],
      hint: 'No literal case-insensitive matches found. history_search scans literal text only; '
        + `use history_read on a plausible checkpoint directly (available: ${available}).`,
    }
  }

  return {
    query: args.query,
    scannedCheckpoints: checkpoints.length,
    scannedEvents,
    matched,
    truncated,
    hits,
  }
}
