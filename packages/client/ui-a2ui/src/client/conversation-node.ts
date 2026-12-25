/**
 * Chat business Definition folding the durable `a2ui/*` event family and the
 * steered `a2ui-action` user message into one keyed interactive-surface Node.
 * The fold is deterministic by logical log `seq`, so a replayed window rebuilds
 * the same surface the live one drew.
 */
import type {
  ConversationMatch, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type { A2UIActionRecord, A2UISurfaceStatus } from '@deepseek-ai/dsh-api-remotes/client'
import {
  applyA2UISurfaceUpdate, type A2UICompiledSurface, type A2UIComponentId, type A2UIFlatComponent,
  type A2UIPlacement, type A2UISurfaceId, type A2UISurfaceUpdateInput,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** One agent-authored interactive surface as Chat renders it. */
    'a2ui-surface': A2UIChatNodeData
  }
}

/** Final keyed Chat payload for one rendered surface. */
export interface A2UIChatNodeData {
  /** Session-unique surface id. */
  readonly surfaceId: A2UISurfaceId
  /** Catalog the component types were compiled against. */
  readonly catalogId: string
  /** Human-facing surface title. */
  readonly title: string
  /** Where the surface renders. */
  readonly placement: A2UIPlacement
  /** Id of the root component. */
  readonly root: A2UIComponentId
  /** Every component of the surface. */
  readonly components: readonly A2UIFlatComponent[]
  /** Reactive data model every JSON Pointer binding reads. */
  readonly dataModel: Readonly<Record<string, JsonValue>>
  /** Lifecycle status of the surface. */
  readonly status: A2UISurfaceStatus
  /** Number of committed writes folded into this Node. */
  readonly revision: number
  /** Most recent user action the surface dispatched, or null before the first one. */
  readonly lastAction: A2UIActionRecord | null
}

/** Whether one unknown value is a record of lossless JSON. */
function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && isJsonValue(value)
}

/** The `source` of a steered A2UI action message, when the event carries one. */
interface A2UIActionSource {
  readonly surfaceId: string
  readonly actionName: string
  readonly sourceComponentId: string
}

/**
 * Read the A2UI action identity a steered user message carries.
 * @param event - event the Definition is matching.
 * @returns the action identity, or null when the event is not an A2UI action.
 */
function actionSourceOf(event: SessionEventLike): A2UIActionSource | null {
  if (event.type !== 'user/message') return null
  const source: unknown = event.data.source
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return null
  const kind: unknown = Reflect.get(source, 'kind')
  if (kind !== 'a2ui-action') return null
  const surfaceId: unknown = Reflect.get(source, 'surfaceId')
  const actionName: unknown = Reflect.get(source, 'actionName')
  const sourceComponentId: unknown = Reflect.get(source, 'sourceComponentId')
  if (typeof surfaceId !== 'string' || surfaceId === ''
    || typeof actionName !== 'string' || typeof sourceComponentId !== 'string') return null
  return { surfaceId, actionName, sourceComponentId }
}

/**
 * Read the evaluated context out of a steered action message.
 * @param content - content blocks of the recorded message.
 * @returns the dispatched context, or null when the text carries none this reader can use.
 */
function actionContextOf(content: unknown): Record<string, JsonValue> | null {
  if (!Array.isArray(content)) return null
  const blocks: readonly unknown[] = content
  const text = blocks.find(block => typeof block === 'object' && block !== null && Reflect.get(block, 'type') === 'text')
  if (typeof text !== 'object' || text === null) return null
  const body: unknown = Reflect.get(text, 'text')
  if (typeof body !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    // A steered message that is not action JSON carries no action context.
    void error
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  if (Reflect.get(parsed, 'kind') !== 'a2ui_user_action') return null
  const context: unknown = Reflect.get(parsed, 'context')
  if (context === undefined) return {}
  return isJsonRecord(context) ? context : null
}

/** The compiled surface the protocol reducer accepts, read out of the folded Node. */
function compiledOf(data: A2UIChatNodeData): A2UICompiledSurface {
  return {
    surfaceId: data.surfaceId,
    catalogId: data.catalogId,
    title: data.title,
    placement: data.placement,
    root: data.root,
    components: data.components,
    dataModel: data.dataModel,
  }
}

/** Build the first revision of a surface from its `a2ui/create` payload. */
function createdSurface(match: ConversationMatch): A2UIChatNodeData {
  const event = match.event
  if (event.type !== 'a2ui/create') throw new Error('a2ui-surface start requires a2ui/create')
  return {
    surfaceId: event.data.surfaceId,
    catalogId: event.data.catalogId,
    title: event.data.title,
    placement: event.data.placement,
    root: event.data.root,
    components: event.data.components,
    dataModel: event.data.dataModel,
    status: event.data.waitForAction === true ? 'awaiting_action' : 'active',
    revision: 1,
    lastAction: null,
  }
}

/** Fold one `a2ui/update` event; a rejected change leaves the folded surface untouched. */
function updatedSurface(state: A2UIChatNodeData, match: ConversationMatch): A2UIChatNodeData {
  const event = match.event
  /* v8 ignore next -- update() folds only the events this branch names; the guard narrows the event type. */
  if (event.type !== 'a2ui/update') return state
  const update: A2UISurfaceUpdateInput = {
    ...event.data.title === undefined ? {} : { title: event.data.title },
    ...event.data.placement === undefined ? {} : { placement: event.data.placement },
    ...event.data.root === undefined ? {} : { root: event.data.root },
    ...event.data.components === undefined ? {} : { components: event.data.components },
    ...event.data.replaceComponents === undefined ? {} : { replaceComponents: event.data.replaceComponents },
    ...event.data.dataPatches === undefined ? {} : { dataPatches: event.data.dataPatches },
    ...event.data.replaceDataModel === undefined ? {} : { replaceDataModel: event.data.replaceDataModel },
  }
  const updated = applyA2UISurfaceUpdate(compiledOf(state), update)
  if (!updated.ok) return state
  return {
    ...state,
    title: updated.surface.title,
    placement: updated.surface.placement,
    root: updated.surface.root,
    components: updated.surface.components,
    dataModel: updated.surface.dataModel,
    revision: state.revision + 1,
  }
}

/** Fold one steered A2UI action back onto its surface. */
function actedSurface(state: A2UIChatNodeData, match: ConversationMatch, source: A2UIActionSource): A2UIChatNodeData {
  const event = match.event
  /* v8 ignore next -- actionSourceOf admits only a user message; the guard narrows the event type. */
  if (event.type !== 'user/message') return state
  const context = actionContextOf(event.data.content)
  if (context === null) return state
  return {
    ...state,
    status: state.status === 'awaiting_action' ? 'active' : state.status,
    lastAction: {
      actionName: source.actionName,
      sourceComponentId: source.sourceComponentId,
      context,
      time: event.time,
    },
  }
}

/** Durable A2UI surface lifecycle folded into one keyed Chat Node. */
export const a2uiSurfaceDefinition: ConversationNodeDefinition<A2UIChatNodeData> = {
  kind: 'a2ui-surface',
  target: 'chat',
  match: (event) => {
    if (event.type === 'a2ui/create') return { id: String(event.data.surfaceId), role: 'start' }
    if (event.type === 'a2ui/update' || event.type === 'a2ui/delete') {
      return { id: String(event.data.surfaceId), role: 'update' }
    }
    const source = actionSourceOf(event)
    return source === null ? null : { id: source.surfaceId, role: 'update', exclusive: true }
  },
  start: (_context, match) => createdSurface(match),
  update: (context, match) => {
    const event = match.event
    if (event.type === 'a2ui/create') return createdSurface(match)
    if (event.type === 'a2ui/update') return updatedSurface(context.state, match)
    if (event.type === 'a2ui/delete') {
      return { ...context.state, status: 'closed', revision: context.state.revision + 1 }
    }
    const source = actionSourceOf(event)
    return source === null ? context.state : actedSurface(context.state, match, source)
  },
  buildViewNode: (context): ChatConversationViewNode | null => {
    const state = context.state
    if (state === undefined) return null
    const anchor = context.start ?? context.matches[0]
    if (anchor === undefined) return null
    return {
      key: context.key,
      kind: 'a2ui-surface',
      id: context.id,
      target: 'chat',
      anchorSeq: anchor.event.seq,
      location: anchor.location,
      visibility: 'visible',
      groupTree: 'turn',
      data: state,
    }
  },
}
