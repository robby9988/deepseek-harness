/**
 * The single-session context inspector. It reads the complete log and the
 * current surface on demand, itemizes the surface into system sections, tool
 * schemas, and the largest items sized under the heuristic estimator, lists
 * the compaction events, and reports the latest request's route and occupancy.
 *
 * @module @deepseek-ai/dsh-session-insights/context-inspector
 */

import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type { Session, SessionEvent, SessionId, SurfaceEvent } from '@deepseek-ai/dsh-session'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { estimateContent, estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import type { SessionLogSnapshot, SessionQueryEngine, SessionSurfaceSnapshot } from '@deepseek-ai/dsh-session-query'
import { InsightsError } from './error.ts'
import { foldContextPressure, toContextPressure } from './session-facts.ts'
import type {
  ContextCompactionItem,
  ContextInspectionResult,
  ContextPressure,
  ContextSurfaceItem,
  ContextSystemSectionItem,
  ContextToolSchemaItem,
  InspectContextOptions,
} from './types.ts'

/** Items `largestItems` returns when the caller sets no limit. */
export const DEFAULT_TOP_ITEMS_LIMIT = 10

/** Longest preview an item carries; longer text ends with an ellipsis. */
export const PREVIEW_MAX_CHARS = 120

/** What the inspector reads through; the registry and the token meter are optional. */
export interface InspectorDependencies {
  query: SessionQueryEngine
  projections: SessionProjectionRegistry | undefined
  tokenMeter: Pick<TokenMeter, 'estimateMessage'> | undefined
  sessions: { get(id: SessionId): Session | undefined }
}

/** One sized surface node before ranking. */
interface SizedItem {
  item: ContextSurfaceItem
  isSystem: boolean
}

function previewOf(text: string): string {
  return text.length <= PREVIEW_MAX_CHARS ? text : `${text.slice(0, PREVIEW_MAX_CHARS)}…`
}

function charsOf(blocks: readonly ContentBlock[]): number {
  return blocks.reduce((chars, block) =>
    chars + (block.type === 'text' || block.type === 'reasoning' ? block.text.length : JSON.stringify(block).length), 0)
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

/**
 * Translate a session-query miss into the insights not-found failure.
 * Backend failures propagate unmapped.
 * @param sessionId - the session that was read.
 * @param error - the failure the query engine raised.
 * @returns the error to propagate.
 */
function translateNotFound(sessionId: SessionId, error: unknown): unknown {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
    return new InsightsError(`session-insights: session "${sessionId}" was not found`, 'INSIGHTS_SESSION_NOT_FOUND', { cause: error })
  }
  return error
}

async function readAll(deps: InspectorDependencies, sessionId: SessionId): Promise<[SessionLogSnapshot, SessionSurfaceSnapshot]> {
  try {
    return [await deps.query.readSession(sessionId), await deps.query.readSurface(sessionId)]
  } catch (error) {
    throw translateNotFound(sessionId, error)
  }
}

function systemSectionsOf(events: readonly SurfaceEvent[], estimate: (message: Message) => number): ContextSystemSectionItem[] {
  const sections: ContextSystemSectionItem[] = []
  for (const event of events) {
    if (event.type !== 'system/message') continue
    const { message } = event.data
    if (message.content.length === 0) continue
    const active = message.source.sections?.filter(section => section.state === 'active') ?? []
    if (active.length === 0) {
      sections.push({
        seq: event.seq,
        source: null,
        chars: charsOf(message.content),
        estimatedTokens: estimate(message),
        preview: previewOf(textOf(message.content)),
      })
      continue
    }
    // A sectioned message's blocks are all text; blocks no active section cites are notices and still count as system tokens.
    for (const [index, block] of message.content.entries()) {
      const section = active.find(candidate => candidate.contentIndex === index)
      const text = textOf([block])
      sections.push({
        seq: event.seq,
        source: section?.name ?? null,
        chars: charsOf([block]),
        estimatedTokens: estimateContent([block]),
        preview: previewOf(text),
      })
    }
  }
  return sections
}

function kindOf(event: SurfaceEvent): ContextSurfaceItem['kind'] {
  switch (event.type) {
    case 'system/message': return 'system'
    case 'user/message': return 'user'
    case 'assistant/message': return 'assistant'
    case 'tool/result': return 'tool-result'
    default: return 'other'
  }
}

/**
 * Inspect the context of one session.
 * @param deps - the query engine, the optional registry and token meter, and the live session store.
 * @param sessionId - the live or persisted session to inspect.
 * @param options - the largest-items limit.
 * @returns the complete inspection without contributor sections.
 * @throws {InsightsError} `INSIGHTS_SESSION_NOT_FOUND` when the session is not in the logical corpus.
 */
export async function inspectContext(
  deps: InspectorDependencies,
  sessionId: SessionId,
  options: InspectContextOptions = {},
): Promise<ContextInspectionResult> {
  const [log, surface] = await readAll(deps, sessionId)
  const estimate = (message: Message): number => deps.tokenMeter?.estimateMessage(message) ?? estimateMessage(message)

  let header: SessionEvent<'request/header'> | undefined
  const toolNames = new Map<string, string>()
  const compactions: ContextCompactionItem[] = []
  for (const event of log.events) {
    switch (event.type) {
      case 'request/header':
        header = event
        break
      case 'tool/call':
        toolNames.set(event.data.callId, event.data.name)
        break
      case 'compaction/summary':
        compactions.push({
          seq: event.seq,
          time: event.time,
          kind: 'summary',
          shadowedTokens: event.data.shadowedTokenCount,
          summaryChars: charsOf(event.data.summary),
          provider: event.data.provider,
          model: event.data.model,
        })
        break
      case 'compaction/prune':
        compactions.push({
          seq: event.seq,
          time: event.time,
          kind: 'prune',
          shadowedTokens: event.data.shadowedTokenCount,
          summaryChars: null,
          provider: null,
          model: null,
        })
        break
      default:
        break
    }
  }

  const items: SizedItem[] = []
  for (const event of surface.events) {
    const message = deriveEventMessage(event)
    if (message === null) continue
    const data = event.data
    const callId = event.type === 'tool/result' ? event.data.message.toolCallId : null
    items.push({
      item: {
        seq: event.seq,
        turn: 'turn' in data ? data.turn : null,
        step: 'step' in data ? data.step : null,
        callId,
        kind: kindOf(event),
        role: message.role,
        label: callId === null ? null : toolNames.get(callId) ?? null,
        chars: charsOf(message.content),
        estimatedTokens: estimate(message),
        preview: previewOf(textOf(message.content)),
      },
      isSystem: event.type === 'system/message',
    })
  }
  const largestItems = items
    .toSorted((left, right) => right.item.estimatedTokens - left.item.estimatedTokens || left.item.seq - right.item.seq)
    .slice(0, options.topItemsLimit ?? DEFAULT_TOP_ITEMS_LIMIT)
    .map(entry => entry.item)

  const live = deps.sessions.get(sessionId)
  const livePressure = live === undefined ? undefined : deps.projections?.snapshot(live, ['contextPressure']).values.contextPressure
  const pressure: ContextPressure = livePressure === undefined ? foldContextPressure(log) : toContextPressure(livePressure)
  const tools: ContextToolSchemaItem[] = header === undefined ? [] : (header.data.header.tools ?? []).map(tool => ({
    name: tool.name,
    estimatedTokens: Math.ceil(JSON.stringify(tool).length / 4),
  }))
  const toolsTokens = header === undefined ? 0 : estimateToolsTokens(header.data.header)
  const systemSections = systemSectionsOf(surface.events, estimate)

  return {
    sessionId,
    provider: header?.data.header.config.provider ?? null,
    model: header?.data.header.config.model ?? null,
    pressure,
    breakdown: {
      systemTokens: systemSections.reduce((tokens, section) => tokens + section.estimatedTokens, 0),
      toolsTokens,
      messageTokens: items.filter(entry => !entry.isSystem).reduce((tokens, entry) => tokens + entry.item.estimatedTokens, 0),
      heuristic: true,
    },
    systemSections,
    tools,
    largestItems,
    compactions,
    extensions: [],
  }
}
