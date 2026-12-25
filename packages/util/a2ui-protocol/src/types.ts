/**
 * Client-safe A2UI protocol vocabulary shared by the Host surface seam, the
 * model-facing tools, and the browser renderer: branded ids, the built-in
 * function and component catalogs, dynamic-value expressions, compiled surface
 * records, and the default catalog id and compile limits. Every value here is
 * lossless JSON, so a surface crosses the Remote boundary unchanged.
 *
 * @module @deepseek-ai/dsh-util-a2ui-protocol/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Opaque id of one rendered A2UI surface inside a Session. */
export type A2UISurfaceId = Branded<'A2UISurfaceId'>

/** Opaque id of one component node inside a compiled A2UI surface. */
export type A2UIComponentId = Branded<'A2UIComponentId'>

/** Where a surface renders relative to the conversation it belongs to. */
export type A2UIPlacement = 'inline' | 'sidebar' | 'float'

/** Identity of the component vocabulary a surface is compiled against. */
export type A2UICatalogId = string

/** Catalog every surface uses unless its author names another registered catalog. */
export const DEFAULT_A2UI_CATALOG_ID: A2UICatalogId = 'dsh.a2ui.v1'

/** Name of one pure built-in function an expression may call. */
export type A2UIFunctionName =
  // Arithmetic.
  | 'add' | 'sub' | 'mul' | 'div' | 'mod' | 'pow' | 'min' | 'max' | 'abs' | 'round' | 'floor' | 'ceil' | 'clamp'
  // Comparison and logic.
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'and' | 'or' | 'not' | 'if' | 'coalesce'
  // String and format.
  | 'concat' | 'formatString' | 'formatNumber' | 'formatPercent' | 'upper' | 'lower' | 'trim' | 'contains' | 'length'
  // Collection.
  | 'count' | 'sum' | 'avg' | 'at' | 'filterEq' | 'filterContains'
  // Validation.
  | 'required' | 'regex' | 'email' | 'range' | 'minLength' | 'maxLength'

/**
 * One declarative expression: a JSON literal, a JSON Pointer read against the
 * surface data model, or a pure built-in function call over already evaluated
 * arguments. The evaluator never mutates the data model and never reaches
 * outside it.
 */
export type A2UIDynamicValue =
  | string
  | number
  | boolean
  | null
  | { readonly path: string }
  | { readonly call: A2UIFunctionName; readonly args: readonly A2UIDynamicValue[] }

/** One validation rule a component renders when its condition does not hold. */
export interface A2UICheckRule {
  /** Expression whose truthy result means the rule passes. */
  readonly condition: A2UIDynamicValue
  /** Message shown for a failing rule. */
  readonly message: string
  /** Presentation severity; absent means `error`. */
  readonly severity?: 'error' | 'warning'
}

/** One data-model write a `setData` action performs when the user commits it. */
export interface A2UILocalPatch {
  /** Absolute JSON Pointer the write targets. */
  readonly path: string
  /** Value written at that pointer. */
  readonly value: A2UIDynamicValue
}

/**
 * One declared component behavior: a local data-model write, or a named event
 * the surface dispatches back to the agent.
 */
export type A2UIAction =
  | {
    /** Writes evaluated values into the surface data model. */
    readonly kind: 'setData'
    /** Pointers written by this action, applied in order. */
    readonly patches: readonly A2UILocalPatch[]
  }
  | {
    /** Reports a user action to the agent that rendered the surface. */
    readonly kind: 'event'
    /** Stable action name the model reads back. */
    readonly name: string
    /** Expressions evaluated into the dispatched action context. */
    readonly context?: Readonly<Record<string, A2UIDynamicValue>>
    /** Absolute JSON Pointers snapshotted into the dispatched action context. */
    readonly includePaths?: readonly string[]
    /** Confirmation the renderer requires before dispatching. */
    readonly confirm?: { readonly title: string; readonly message: string }
  }

/** One component type the built-in catalog renders. */
export type A2UIComponentType =
  // Layout.
  | 'Column' | 'Row' | 'Grid' | 'Card' | 'Section' | 'Divider' | 'Tabs' | 'Modal' | 'List'
  // Display.
  | 'Text' | 'Markdown' | 'Badge' | 'Metric' | 'Progress' | 'Status' | 'Table' | 'Chart' | 'Code' | 'Diff' | 'Json' | 'Callout'
  // Interactive inputs.
  | 'Button' | 'TextField' | 'NumberField' | 'Slider' | 'CheckBox' | 'Switch' | 'ChoicePicker' | 'DateTimeInput'

/** One nested component node as an author writes it, before compilation. */
export interface A2UITreeComponentInput {
  /** Stable component id; omitted ids receive deterministic `n0`, `n1`, … ids in pre-order. */
  readonly id?: string
  /** Component type name, checked against the active catalog. */
  readonly type: string
  /** Component-specific props; dynamic values may appear at any depth. */
  readonly props?: Readonly<Record<string, unknown>>
  /** Expression deciding whether the component renders. */
  readonly visible?: A2UIDynamicValue
  /** Validation rules the component reports. */
  readonly checks?: readonly A2UICheckRule[]
  /** Declared behavior of the component. */
  readonly action?: A2UIAction
  /** Nested children, flattened in pre-order. */
  readonly children?: readonly A2UITreeComponentInput[]
}

/** One node of the standard A2UI v1.0 flat adjacency list, before compilation. */
export interface A2UIFlatComponentInput {
  /** Stable component id. */
  readonly id: string
  /** Component type name, checked against the active catalog. */
  readonly type: string
  /** Component-specific props; dynamic values may appear at any depth. */
  readonly props?: Readonly<Record<string, JsonValue>>
  /** Expression deciding whether the component renders. */
  readonly visible?: A2UIDynamicValue
  /** Validation rules the component reports. */
  readonly checks?: readonly A2UICheckRule[]
  /** Declared behavior of the component. */
  readonly action?: A2UIAction
  /** Ids of this node's children. */
  readonly children?: readonly string[]
}

/** One node of a compiled surface. */
export interface A2UIFlatComponent {
  /** Stable component id, unique inside the surface. */
  readonly id: A2UIComponentId
  /** Component type name, checked against the active catalog. */
  readonly type: string
  /** Component-specific props; dynamic values may appear at any depth. */
  readonly props?: Readonly<Record<string, JsonValue>>
  /** Expression deciding whether the component renders. */
  readonly visible?: A2UIDynamicValue
  /** Validation rules the component reports. */
  readonly checks?: readonly A2UICheckRule[]
  /** Declared behavior of the component. */
  readonly action?: A2UIAction
  /** Ids of this node's children. */
  readonly children?: readonly A2UIComponentId[]
}

/** One durable data-model patch: a pointer write, or a pointer removal. */
export type A2UIDataPatch =
  | { readonly path: string; readonly value: JsonValue }
  | { readonly path: string; readonly remove: true }

/** One validated, renderable A2UI surface. */
export interface A2UICompiledSurface {
  /** Session-unique surface id. */
  readonly surfaceId: A2UISurfaceId
  /** Catalog the component types were checked against. */
  readonly catalogId: A2UICatalogId
  /** Human-facing surface title. */
  readonly title: string
  /** Where the surface renders. */
  readonly placement: A2UIPlacement
  /** Id of the root component. */
  readonly root: A2UIComponentId
  /** Every component of the surface, root first in pre-order. */
  readonly components: readonly A2UIFlatComponent[]
  /** Reactive data model every JSON Pointer binding reads. */
  readonly dataModel: Readonly<Record<string, JsonValue>>
}

/** One registered component vocabulary a surface may be compiled against. */
export interface A2UICatalogDescriptor {
  /** Catalog identity a surface names. */
  readonly id: A2UICatalogId
  /** Component type names this catalog renders. */
  readonly components: readonly string[]
  /** Human-readable summary of the catalog. */
  readonly description?: string
}

/** Bounds a compiled surface must respect. */
export interface A2UICompileLimits {
  /** Maximum number of component nodes. */
  readonly maxComponents: number
  /** Maximum nesting depth of the component graph. */
  readonly maxDepth: number
  /** Maximum serialized byte size of the data model. */
  readonly maxDataBytes: number
  /** Maximum nesting depth of one dynamic expression. */
  readonly maxExpressionDepth: number
  /** Maximum serialized byte size of the compiled component list. */
  readonly maxSurfaceBytes?: number
}

/** Default maximum serialized byte size of a compiled component list. */
export const DEFAULT_MAX_SURFACE_BYTES = 262_144

/** Limits a caller gets when it supplies none. */
export const DEFAULT_A2UI_LIMITS: A2UICompileLimits = {
  maxComponents: 200,
  maxDepth: 16,
  maxDataBytes: 131_072,
  maxExpressionDepth: 12,
  maxSurfaceBytes: DEFAULT_MAX_SURFACE_BYTES,
}

/** One rejected property of a surface, a patch, or an expression. */
export interface A2UIValidationIssue {
  /** Path of the offending property inside the rejected input. */
  readonly path: string
  /** Stable machine-routable reason. */
  readonly code: string
  /** Human-readable explanation of the rejection. */
  readonly message: string
}
