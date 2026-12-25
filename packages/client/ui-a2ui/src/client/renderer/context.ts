/**
 * Shared render context and declarative-value helpers every A2UI component
 * renderer reads. Every helper is a pure function of the surface, the effective
 * data model, and the current scope, so one surface renders identically in the
 * Chat card, the Right Workbench tab, and a Markdown fence preview.
 */
import {
  BUILTIN_A2UI_FUNCTIONS, evaluateDynamicValue, resolveScopedPointer, type A2UIDataPatch,
  type A2UIDynamicValue, type A2UIEvaluateOptions, type A2UIFlatComponent, type A2UIFunctionName,
  type A2UISurfaceId,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { A2UIDispatchRequest } from '../action-dispatcher.ts'
import type { A2UITableView } from '../surface-store.ts'

/** Every component of one surface, addressed by id. */
export type A2UIComponentIndex = ReadonlyMap<string, A2UIFlatComponent>

/** Everything one component renderer reads and writes. */
export interface A2UIRenderContext {
  /** Every component of the surface, addressed by id. */
  readonly byId: A2UIComponentIndex
  /** Identity of the surface an event action dispatches into. */
  readonly surfaceId: A2UISurfaceId
  /** Effective data model: the committed model with the user's uncommitted edits applied. */
  readonly dataModel: Readonly<Record<string, JsonValue>>
  /** Absolute pointer relative `./field` expressions resolve against; absent at the surface root. */
  readonly scopePrefix: string | undefined
  /** Component ids currently being rendered on this branch, preventing cycles in raw graphs. */
  readonly ancestors?: ReadonlySet<string>
  /** Whether the surface refuses interaction (closed, or a fence preview without a Host surface). */
  readonly disabled: boolean
  /** Whether an event action dispatch is currently in flight. */
  readonly dispatching?: boolean
  /** Whether some component of the whole surface fails an error-severity check. */
  readonly surfaceBlocked: boolean
  /** Whether this component itself fails an error-severity check. */
  readonly blocked: boolean
  /** Uncommitted edits the context would extend. */
  readonly patches: readonly A2UIDataPatch[]
  /** Selected tab key per Tabs component id. */
  readonly activeTabs: Readonly<Record<string, string>>
  /** Local view state per Table component id. */
  readonly tableViews: Readonly<Record<string, A2UITableView>>
  /** Dictionary seat of the `a2ui` namespace. */
  readonly t: TranslateNS<'a2ui'>
  /** Replace the surface's uncommitted edits. */
  readonly onPatches: (next: readonly A2UIDataPatch[]) => void
  /** Dispatch one named event action into the owning Session. */
  readonly onDispatch: (request: A2UIDispatchRequest) => void
  /** Select one tab of one Tabs component. */
  readonly onActiveTab: (componentId: string, tabKey: string) => void
  /** Replace one Table component's local view state. */
  readonly onTableView: (componentId: string, view: A2UITableView) => void
}

/** Every built-in function name, keyed by its plain text, so an unknown call is rejected without a cast. */
const FUNCTION_NAMES: ReadonlyMap<string, A2UIFunctionName> = new Map(
  [...BUILTIN_A2UI_FUNCTIONS].map(name => [name, name]),
)

/**
 * JSON truthiness of one evaluated value, matching the protocol evaluator.
 * @param value - evaluated JSON value or undefined.
 * @returns whether the value is truthy under A2UI expression rules.
 */
export function isTruthy(value: JsonValue | undefined): boolean {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== ''
}

/**
 * Build the evaluator options of the current scope.
 * @param ctx - render context.
 * @returns the options an expression at this scope evaluates with.
 */
export function scopeOptions(ctx: A2UIRenderContext): A2UIEvaluateOptions {
  return ctx.scopePrefix === undefined ? {} : { scopePrefix: ctx.scopePrefix }
}

/**
 * Text form of one evaluated value; a missing value reads as empty text.
 * @param value - evaluated JSON value or undefined.
 * @returns display text representation of the value.
 */
export function textOf(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

/**
 * Read one prop value of a component, resolving the dynamic value it may hold.
 * @param component - component whose props are read.
 * @param key - prop name.
 * @param ctx - render context.
 * @returns the evaluated JSON value, or undefined when the prop is absent.
 */
export function prop(component: A2UIFlatComponent, key: string, ctx: A2UIRenderContext): JsonValue | undefined {
  return resolveValue(component.props?.[key], ctx)
}

/**
 * Read one prop as text.
 * @param component - component whose props are read.
 * @param key - prop name.
 * @param ctx - render context.
 * @returns evaluated prop text, or undefined when the prop is absent.
 */
export function propText(component: A2UIFlatComponent, key: string, ctx: A2UIRenderContext): string | undefined {
  const value = prop(component, key, ctx)
  return value === undefined ? undefined : textOf(value)
}

/**
 * Read one prop as a finite number.
 * @param component - component whose props are read.
 * @param key - prop name.
 * @param ctx - render context.
 * @returns finite numeric prop value, or undefined when absent or non-numeric.
 */
export function propNumber(component: A2UIFlatComponent, key: string, ctx: A2UIRenderContext): number | undefined {
  const value = prop(component, key, ctx)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Read one prop as a boolean.
 * @param component - component whose props are read.
 * @param key - prop name.
 * @param ctx - render context.
 * @returns boolean prop value, or undefined when absent or non-boolean.
 */
export function propBoolean(component: A2UIFlatComponent, key: string, ctx: A2UIRenderContext): boolean | undefined {
  const value = prop(component, key, ctx)
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Read one prop as an array of JSON values.
 * @param component - component whose props are read.
 * @param key - prop name.
 * @param ctx - render context.
 * @returns array prop value, or undefined when absent or not an array.
 */
export function propArray(component: A2UIFlatComponent, key: string, ctx: A2UIRenderContext): readonly JsonValue[] | undefined {
  const value = prop(component, key, ctx)
  return Array.isArray(value) ? value : undefined
}

/** Maximum expression nesting the browser reader walks before refusing untrusted input. */
const MAX_DYNAMIC_READ_DEPTH = 64

/**
 * Convert one raw value into the expression the evaluator accepts.
 * @param value - raw value, possibly untrusted.
 * @param depth - nesting depth reached so far.
 * @returns the expression, or undefined when the value is not one or exceeds the depth limit.
 */
export function readDynamicValue(value: unknown, depth = 0): A2UIDynamicValue | undefined {
  if (depth > MAX_DYNAMIC_READ_DEPTH) return undefined
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  const boundPath: unknown = Reflect.get(value, 'path')
  if (keys.length === 1 && keys[0] === 'path' && typeof boundPath === 'string') return { path: boundPath }
  const name: unknown = Reflect.get(value, 'call')
  const args: unknown = Reflect.get(value, 'args')
  if (keys.every(key => key === 'call' || key === 'args')
    && typeof name === 'string' && Array.isArray(args)) {
    const known = FUNCTION_NAMES.get(name)
    if (known === undefined) return undefined
    const converted: A2UIDynamicValue[] = []
    for (const argument of args) {
      const expression = readDynamicValue(argument, depth + 1)
      if (expression === undefined) return undefined
      converted.push(expression)
    }
    return { call: known, args: converted }
  }
  return undefined
}

/**
 * Resolve one raw prop value against the effective data model: a literal stays
 * as written, a `{ path }` or `{ call, args }` expression is evaluated, and a
 * plain record or array resolves its members.
 * @param value - raw JSON value, possibly absent.
 * @param ctx - render context.
 * @returns the resolved value, or undefined when the prop is absent or the
 *   expression addresses nothing.
 */
export function resolveValue(value: JsonValue | undefined, ctx: A2UIRenderContext): JsonValue | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(entry => resolveValue(entry, ctx) ?? null)
  }
  const expression = readDynamicValue(value)
  if (expression !== undefined) {
    return evaluateDynamicValue(expression, ctx.dataModel, scopeOptions(ctx))
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolveValue(entry, ctx) ?? null]))
}

/**
 * Resolve one binding pointer against the current scope.
 * @param pointer - absolute or `./field` pointer.
 * @param ctx - render context.
 * @returns the absolute pointer, or null when it is not admissible here.
 */
export function bindPointer(pointer: string | undefined, ctx: A2UIRenderContext): string | null {
  if (pointer === undefined) return null
  return resolveScopedPointer(pointer, ctx.scopePrefix)
}

/**
 * Merge new edits into the uncommitted list, replacing an earlier write to the
 * same pointer so a typing or dragging gesture keeps one entry per address.
 * @param current - uncommitted edits.
 * @param incoming - edits the gesture produced.
 * @returns the next uncommitted list.
 */
export function mergePatches(
  current: readonly A2UIDataPatch[],
  incoming: readonly A2UIDataPatch[],
): readonly A2UIDataPatch[] {
  const next = [...current]
  for (const patch of incoming) {
    const index = next.findIndex(entry => entry.path === patch.path)
    if (index === -1) next.push(patch)
    else next[index] = patch
  }
  return next
}

/**
 * Write one value at a component's `bind` pointer.
 * @param ctx - render context.
 * @param pointer - absolute pointer the write targets.
 * @param value - value written at that pointer.
 */
export function writeBound(ctx: A2UIRenderContext, pointer: string, value: JsonValue): void {
  ctx.onPatches(mergePatches(ctx.patches, [{ path: pointer, value }]))
}

/**
 * Read the value one absolute pointer currently holds.
 * @param ctx - render context.
 * @param pointer - absolute pointer the read targets.
 * @returns the bound value, or undefined when the pointer addresses nothing.
 */
export function readBound(ctx: A2UIRenderContext, pointer: string): JsonValue | undefined {
  return evaluateDynamicValue({ path: pointer }, ctx.dataModel)
}

/**
 * Read one value addressed by an absolute or scoped pointer.
 * @param pointer - absolute or `./field` pointer.
 * @param ctx - render context.
 * @returns the addressed value, or undefined when the pointer is not admissible here.
 */
export function readPointer(pointer: string, ctx: A2UIRenderContext): JsonValue | undefined {
  const resolved = bindPointer(pointer, ctx)
  return resolved === null ? undefined : readBound(ctx, resolved)
}
