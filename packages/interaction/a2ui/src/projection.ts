/** Fold of the `a2ui/*` Session events into the renderable surface set, and its Session projection. */

import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionLogOffset as SessionLogOffsetType } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { applyA2UIDataPatches, BUILTIN_A2UI_FUNCTIONS } from '@deepseek-ai/dsh-util-a2ui-protocol'
import type {
  A2UIAction, A2UICheckRule, A2UIComponentId, A2UIDynamicValue, A2UIFlatComponent, A2UIFunctionName, A2UISurfaceId,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type {
  A2UIActionRecord, A2UIProjectedSurface, A2UISurfaceCreateEvent, A2UISurfaceDeleteEvent,
  A2UISurfaceProjectionView, A2UISurfaceUpdateEvent,
} from './types.ts'

/** Most surfaces one Session retains; the oldest closed ones leave first. */
export const MAX_A2UI_PROJECTED_SURFACES = 64

/** Lossless JSON value accepted by a restored checkpoint. */
const jsonSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number(), z.boolean(), z.null(), z.array(jsonSchema), z.record(z.string(), jsonSchema),
]))

/** One built-in function name accepted by a restored checkpoint. */
const functionNameSchema: z.ZodType<A2UIFunctionName> = z.string().refine(
  (name): name is A2UIFunctionName => BUILTIN_A2UI_FUNCTIONS.has(name as A2UIFunctionName),
  { message: 'expected a built-in A2UI function name' },
)

/** One declarative expression accepted by a restored checkpoint. */
const dynamicValueSchema: z.ZodType<A2UIDynamicValue> = z.lazy(() => z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.object({ path: z.string() }).strict(),
  z.object({ call: functionNameSchema, args: z.array(dynamicValueSchema) }).strict(),
]))

/** One validation rule of a restored component, narrowed to the protocol's rule type. */
const checkSchema: z.ZodType<A2UICheckRule> = z.object({
  condition: dynamicValueSchema,
  message: z.string(),
  severity: z.union([z.literal('error'), z.literal('warning')]).optional(),
}).strict().transform(check => ({
  condition: check.condition,
  message: check.message,
  ...check.severity === undefined ? {} : { severity: check.severity },
}))

/** One action accepted by a restored checkpoint. */
const actionSchema: z.ZodType<A2UIAction> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('setData'),
    patches: z.array(z.object({ path: z.string(), value: dynamicValueSchema }).strict()),
  }).strict(),
  z.object({
    kind: z.literal('event'),
    name: z.string().min(1),
    context: z.record(z.string(), dynamicValueSchema).optional(),
    includePaths: z.array(z.string()).optional(),
    confirm: z.object({ title: z.string(), message: z.string() }).strict().optional(),
  }).strict().transform(action => ({
    kind: action.kind,
    name: action.name,
    ...action.context === undefined ? {} : { context: action.context },
    ...action.includePaths === undefined ? {} : { includePaths: action.includePaths },
    ...action.confirm === undefined ? {} : { confirm: action.confirm },
  })),
])

/** One restored component, narrowed to the protocol's compiled component type. */
const componentSchema: z.ZodType<A2UIFlatComponent> = z.object({
  id: z.string().min(1),
  type: z.string(),
  props: z.record(z.string(), jsonSchema).optional(),
  visible: dynamicValueSchema.optional(),
  checks: z.array(checkSchema).optional(),
  action: actionSchema.optional(),
  children: z.array(z.string().min(1)).optional(),
}).strict().transform(component => ({
  id: brandString<A2UIComponentId>(component.id),
  type: component.type,
  ...component.props === undefined ? {} : { props: component.props },
  ...component.visible === undefined ? {} : { visible: component.visible },
  ...component.checks === undefined ? {} : { checks: component.checks },
  ...component.action === undefined ? {} : { action: component.action },
  ...component.children === undefined
    ? {}
    : { children: component.children.map(child => brandString<A2UIComponentId>(child)) },
}))

const projectedSurfaceSchema: z.ZodType<A2UIProjectedSurface> = z.object({
  surfaceId: z.string().min(1),
  catalogId: z.string(),
  title: z.string(),
  placement: z.union([z.literal('inline'), z.literal('sidebar'), z.literal('float')]),
  root: z.string().min(1),
  components: z.array(componentSchema),
  dataModel: z.record(z.string(), jsonSchema),
  status: z.union([z.literal('active'), z.literal('awaiting_action'), z.literal('closed')]),
  turn: z.number().int(),
  step: z.number().int(),
  callId: z.string().min(1).optional(),
  revision: z.number().int(),
  lastAction: z.object({
    actionName: z.string(),
    sourceComponentId: z.string(),
    context: z.record(z.string(), jsonSchema),
    time: z.number(),
  }).strict().optional(),
}).strict().transform(surface => ({
  surfaceId: brandString<A2UISurfaceId>(surface.surfaceId),
  catalogId: surface.catalogId,
  title: surface.title,
  placement: surface.placement,
  root: brandString<A2UIComponentId>(surface.root),
  components: surface.components,
  dataModel: surface.dataModel,
  status: surface.status,
  turn: surface.turn,
  step: surface.step,
  ...surface.callId === undefined ? {} : { callId: brandString<ToolCallId>(surface.callId) },
  revision: surface.revision,
  ...surface.lastAction === undefined ? {} : { lastAction: surface.lastAction },
}))

/** Every surface one Session retains, as every Client reads it. */
const projectionViewSchema: z.ZodType<A2UISurfaceProjectionView> = z.object({
  surfaces: z.array(projectedSurfaceSchema),
}).strict()

/** The context one steered action message carries. */
const actionPayloadSchema = z.object({
  kind: z.literal('a2ui_user_action'),
  context: z.record(z.string(), jsonSchema).optional(),
}).loose()

/** A Session with no surface yet, shared so the wire value stays referentially stable. */
const emptyView: A2UISurfaceProjectionView = { surfaces: [] }

/** The pure fold state. */
export interface A2UISurfaceFold {
  /** Every surface this Session still retains. */
  readonly surfaces: A2UISurfaceProjectionView
}

/** Host projection state. */
export interface A2UIProjectionState extends A2UISurfaceFold {
  /** Exact fork-inherited prefix length. */
  readonly inheritedEventCount: SessionLogOffsetType
  /** Turn the Session's latest `turn/start` opened, including a fork-inherited one. */
  readonly turn: number
  /** Step the Session's latest `step/start` opened, including a fork-inherited one. */
  readonly step: number
}

/**
 * Fold one Session event into the turn and step position every surface write
 * records. The fold covers the whole log, including a fork-inherited prefix, so
 * the position matches the agent turn-boundary projection.
 * @param state - state covering all prior events.
 * @param event - next Session event in append order.
 * @returns the next state, or undefined when the event opens no turn or step.
 */
function applyA2UIPositionEvent(state: A2UIProjectionState, event: SessionEvent): A2UIProjectionState | undefined {
  switch (event.type) {
    case 'turn/start':
      return { ...state, turn: event.data.turn }
    case 'step/start':
      return { ...state, step: event.data.step }
    default:
      return undefined
  }
}

/**
 * Drop the oldest closed surfaces until the retained set fits, then drop the
 * oldest remaining surfaces.
 * @param surfaces - surfaces in creation order.
 * @returns the same array when it already fits, otherwise the bounded one.
 */
function boundSurfaces(surfaces: readonly A2UIProjectedSurface[]): readonly A2UIProjectedSurface[] {
  if (surfaces.length <= MAX_A2UI_PROJECTED_SURFACES) return surfaces
  const kept = [...surfaces]
  let index = 0
  while (kept.length > MAX_A2UI_PROJECTED_SURFACES && index < kept.length) {
    if (kept[index]?.status === 'closed') kept.splice(index, 1)
    else index += 1
  }
  while (kept.length > MAX_A2UI_PROJECTED_SURFACES) kept.shift()
  return kept
}

/**
 * Insert one surface in creation order, replacing an entry that already holds
 * the same id.
 * @param surfaces - surfaces in creation order.
 * @param surface - surface to insert.
 * @returns the updated list.
 */
function upsertSurface(
  surfaces: readonly A2UIProjectedSurface[],
  surface: A2UIProjectedSurface,
): readonly A2UIProjectedSurface[] {
  const index = surfaces.findIndex(entry => entry.surfaceId === surface.surfaceId)
  if (index === -1) return [...surfaces, surface]
  return surfaces.map((entry, position) => (position === index ? surface : entry))
}

/**
 * Upsert one component list by id, keeping the existing order.
 * @param components - components of the surface being updated.
 * @param update - components the event wrote.
 * @returns the updated component list.
 */
function upsertComponents(
  components: readonly A2UIFlatComponent[],
  update: readonly A2UIFlatComponent[],
): readonly A2UIFlatComponent[] {
  const merged = [...components]
  for (const component of update) {
    const index = merged.findIndex(entry => entry.id === component.id)
    if (index === -1) merged.push(component)
    else merged[index] = component
  }
  return merged
}

/**
 * Read the action context out of one steered user message.
 * @param content - content blocks of the recorded message.
 * @returns the dispatched context, or null when the text carries none this reader can use.
 */
function actionContextOf(content: readonly ContentBlock[]): Readonly<Record<string, JsonValue>> | null {
  const text = content.find(block => block.type === 'text')
  if (text === undefined) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text.text)
  } catch (error) {
    // A steered message that is not an action JSON carries no action context.
    void error
    return null
  }
  const result = actionPayloadSchema.safeParse(parsed)
  return result.success ? (result.data.context ?? {}) : null
}

/**
 * Build the surface one `a2ui/create` event renders.
 * @param data - recorded create payload.
 * @returns the projected surface at its first revision.
 */
function createdSurface(data: A2UISurfaceCreateEvent): A2UIProjectedSurface {
  return {
    surfaceId: data.surfaceId,
    catalogId: data.catalogId,
    title: data.title,
    placement: data.placement,
    root: data.root,
    components: data.components,
    dataModel: data.dataModel,
    status: data.waitForAction === true ? 'awaiting_action' : 'active',
    turn: data.turn,
    step: data.step,
    ...(data.callId === undefined ? {} : { callId: data.callId }),
    revision: 1,
  }
}

/**
 * Apply one `a2ui/update` event to one surface.
 * @param current - surface the update applies to.
 * @param data - recorded update payload.
 * @returns the surface at its next revision.
 */
function updatedSurface(current: A2UIProjectedSurface, data: A2UISurfaceUpdateEvent): A2UIProjectedSurface {
  const components = data.components === undefined
    ? current.components
    : (data.replaceComponents === true ? data.components : upsertComponents(current.components, data.components))
  let dataModel = data.replaceDataModel ?? current.dataModel
  if (data.dataPatches !== undefined) {
    const patched = applyA2UIDataPatches(dataModel, data.dataPatches)
    if (patched.ok) dataModel = patched.dataModel
  }
  const callId = current.status === 'awaiting_action'
    ? (current.callId ?? data.callId)
    : (data.callId ?? current.callId)
  const lastAction = data.lastAction ?? current.lastAction
  return {
    surfaceId: current.surfaceId,
    catalogId: current.catalogId,
    title: data.title ?? current.title,
    placement: data.placement ?? current.placement,
    root: data.root ?? current.root,
    components,
    dataModel,
    status: current.status,
    turn: data.turn,
    step: data.step,
    ...(callId === undefined ? {} : { callId }),
    revision: current.revision + 1,
    ...(lastAction === undefined ? {} : { lastAction }),
  }
}

/**
 * Apply one `a2ui/delete` event to one surface.
 * @param current - surface being closed.
 * @param data - recorded delete payload.
 * @returns the closed surface at its next revision.
 */
function closedSurface(current: A2UIProjectedSurface, data: A2UISurfaceDeleteEvent): A2UIProjectedSurface {
  return { ...current, status: 'closed', turn: data.turn, step: data.step, revision: current.revision + 1 }
}

/**
 * Apply one Session event to this Session's surface fold.
 *
 * An event that names no retained surface, and every unrelated event, leaves
 * the view reference unchanged so a drive publishes nothing. The durable result
 * of the call that rendered a waiting surface releases it back to `active`.
 * @param view - current surface state.
 * @param event - next Session event in append order.
 * @returns the same view when the event is unrelated, otherwise the updated one.
 */
export function applyA2UISurfaceEvent(view: A2UISurfaceProjectionView, event: SessionEvent): A2UISurfaceProjectionView {
  const replace = (surface: A2UIProjectedSurface): A2UISurfaceProjectionView =>
    ({ surfaces: boundSurfaces(upsertSurface(view.surfaces, surface)) })
  switch (event.type) {
    case 'a2ui/create':
      return replace(createdSurface(event.data))
    case 'a2ui/update': {
      const current = view.surfaces.find(entry => entry.surfaceId === event.data.surfaceId)
      return current === undefined ? view : replace(updatedSurface(current, event.data))
    }
    case 'a2ui/delete': {
      const current = view.surfaces.find(entry => entry.surfaceId === event.data.surfaceId)
      return current === undefined ? view : replace(closedSurface(current, event.data))
    }
    case 'user/message': {
      const source = event.data.source
      if (source.kind !== 'a2ui-action') return view
      const current = view.surfaces.find(entry => entry.surfaceId === source.surfaceId)
      if (current === undefined) return view
      const context = actionContextOf(event.data.content)
      if (context === null) return view
      const lastAction: A2UIActionRecord = {
        actionName: source.actionName,
        sourceComponentId: source.sourceComponentId,
        context,
        time: event.time,
      }
      return replace({
        ...current,
        status: current.status === 'awaiting_action' ? 'active' : current.status,
        lastAction,
      })
    }
    case 'tool/result': {
      const callId = event.data.message.toolCallId
      const current = view.surfaces.find(entry => entry.status === 'awaiting_action' && entry.callId === callId)
      return current === undefined ? view : replace({ ...current, status: 'active' })
    }
    default:
      return view
  }
}

/**
 * Fold a whole Session log into its surface state.
 * @param events - Session events in append order.
 * @returns every retained surface in creation order.
 */
export function foldA2UISurfaces(events: readonly SessionEvent[]): A2UISurfaceProjectionView {
  return events.reduce(applyA2UISurfaceEvent, emptyView)
}

/** Session projection exposing every retained surface to every Client. */
export const a2uiSurfaceProjectionDefinition = {
  key: 'a2uiSurfaces',
  stateSchema: z.object({
    inheritedEventCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionLogOffset),
    surfaces: projectionViewSchema,
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
  }).strict(),
  init: (_header, inheritedEventCount) => ({ inheritedEventCount, surfaces: emptyView, turn: 0, step: 0 }),
  apply: (state, event) => {
    const positioned = applyA2UIPositionEvent(state, event) ?? state
    if (event.seq < state.inheritedEventCount) return positioned
    const surfaces = applyA2UISurfaceEvent(positioned.surfaces, event)
    return surfaces === positioned.surfaces ? positioned : { ...positioned, surfaces }
  },
  wire: { viewSchema: projectionViewSchema, view: state => state.surfaces },
  stateVersion: 2,
} satisfies ProjectionDefinition<'a2uiSurfaces', A2UIProjectionState>
