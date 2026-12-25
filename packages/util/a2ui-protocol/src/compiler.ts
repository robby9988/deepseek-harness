/**
 * Dual-syntax A2UI surface compiler and surface patch reducer. One compile
 * accepts either a nested authoring tree or the standard A2UI v1.0 flat
 * adjacency list, checks the result against the active catalogs and the
 * caller's limits, and returns a renderable surface or one issue per rejected
 * property. The reducer applies one partial update and re-runs the same
 * checks, so a surface can never leave the compiler in a state the compiler
 * would have rejected.
 *
 * @module @deepseek-ai/dsh-util-a2ui-protocol/compiler
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { BUILTIN_A2UI_FUNCTIONS } from './evaluator.ts'
import { applyA2UIDataPatches, parseJsonPointer, resolveScopedPointer } from './pointer.ts'
import {
  DEFAULT_A2UI_CATALOG_ID,
  DEFAULT_A2UI_LIMITS,
  DEFAULT_MAX_SURFACE_BYTES,
  type A2UICatalogDescriptor,
  type A2UICatalogId,
  type A2UICompileLimits,
  type A2UICompiledSurface,
  type A2UIComponentId,
  type A2UIComponentType,
  type A2UIDataPatch,
  type A2UIFlatComponent,
  type A2UIFlatComponentInput,
  type A2UIFunctionName,
  type A2UIPlacement,
  type A2UISurfaceId,
  type A2UITreeComponentInput,
  type A2UIValidationIssue,
} from './types.ts'

/** Every component type the built-in catalog renders. */
export const BUILTIN_A2UI_COMPONENTS: readonly A2UIComponentType[] = [
  'Column', 'Row', 'Grid', 'Card', 'Section', 'Divider', 'Tabs', 'Modal', 'List',
  'Text', 'Markdown', 'Badge', 'Metric', 'Progress', 'Status', 'Table', 'Chart', 'Code', 'Diff', 'Json', 'Callout',
  'Button', 'TextField', 'NumberField', 'Slider', 'CheckBox', 'Switch', 'ChoicePicker', 'DateTimeInput',
]

/** The catalog every surface uses unless its author names another registered catalog. */
export const BUILTIN_A2UI_CATALOG: A2UICatalogDescriptor = {
  id: DEFAULT_A2UI_CATALOG_ID,
  components: BUILTIN_A2UI_COMPONENTS,
  description: 'DeepSeek Harness workbench components: layout, display, and interactive inputs.',
}

/** Accepted surface id text. */
const SURFACE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/u

/** Accepted placements. */
const PLACEMENTS: ReadonlySet<string> = new Set(['inline', 'sidebar', 'float'])

/** Scope a relative pointer is checked against while compiling; only its shape matters. */
const LIST_ITEM_SCOPE = '/0'

/** One surface before validation. */
interface Candidate {
  readonly surfaceId: string
  readonly catalogId: A2UICatalogId
  readonly title: string
  readonly placement: A2UIPlacement
  readonly root: string
  readonly components: readonly A2UIFlatComponentInput[]
  readonly dataModel: Readonly<Record<string, JsonValue>>
}

/** Bounds and catalogs one compile validates against. */
export interface A2UICompileOptions {
  /** Bounds the surface must respect; omitted means the default limits. */
  readonly limits?: A2UICompileLimits
  /** Catalogs a surface may name; omitted means the built-in catalog only. */
  readonly catalogs?: readonly A2UICatalogDescriptor[]
}

/** One surface as an author submits it, in either supported syntax. */
export interface A2UISurfaceCompileInput {
  /** Session-unique surface id. */
  readonly surfaceId: string
  /** Catalog the component types are checked against; omitted means the built-in catalog. */
  readonly catalogId?: A2UICatalogId
  /** Human-facing surface title. */
  readonly title: string
  /** Where the surface renders. */
  readonly placement: A2UIPlacement
  /** Reactive data model every JSON Pointer binding reads. */
  readonly dataModel?: Readonly<Record<string, JsonValue>>
  /** Nested authoring tree; mutually exclusive with `root` and `components`. */
  readonly tree?: A2UITreeComponentInput
  /** Root id of the flat adjacency list. */
  readonly root?: string
  /** Flat adjacency list; requires `root`. */
  readonly components?: readonly A2UIFlatComponentInput[]
}

/** One partial surface change. */
export interface A2UISurfaceUpdateInput {
  /** Replacement title. */
  readonly title?: string
  /** Replacement placement. */
  readonly placement?: A2UIPlacement
  /** Replacement component structure as a nested authoring tree. */
  readonly tree?: A2UITreeComponentInput
  /** Replacement root id of the flat component list. */
  readonly root?: string
  /** Components upserted by id, or the whole replacement list with `replaceComponents`. */
  readonly components?: readonly A2UIFlatComponentInput[]
  /** Whether `components` replaces the whole list instead of upserting by id. */
  readonly replaceComponents?: boolean
  /** Pointer patches applied after any replacement data model. */
  readonly dataPatches?: readonly A2UIDataPatch[]
  /** Replacement data model. */
  readonly replaceDataModel?: Readonly<Record<string, JsonValue>>
}

/** One compile or update outcome. */
export type A2UICompileResult =
  | { readonly ok: true; readonly surface: A2UICompiledSurface }
  | { readonly ok: false; readonly issues: readonly A2UIValidationIssue[] }

/**
 * Whether one surface id is admissible.
 * @param id - candidate surface id.
 * @returns true only for a 1–64 character id that starts with a letter or digit
 *   and continues with letters, digits, `.`, `_`, `:`, or `-`.
 */
export function isValidSurfaceId(id: string): boolean {
  return SURFACE_ID_PATTERN.test(id)
}

/** Whether one unknown value is a record of unknown members. */
function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether one unknown value is a record of lossless JSON. */
function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return isUnknownRecord(value) && isJsonValue(value)
}

/**
 * Ids of every component nested inside a `List`, whose relative pointers
 * address the item that component renders.
 * @param components - every component of the surface.
 * @returns the ids whose pointers may be relative.
 */
function listScopedIds(components: readonly A2UIFlatComponentInput[]): ReadonlySet<string> {
  const childrenOf = new Map(components.map(component => [component.id, component.children ?? []]))
  const scoped = new Set<string>()
  const visit = (id: string): void => {
    if (scoped.has(id)) return
    scoped.add(id)
    for (const child of childrenOf.get(id) ?? []) visit(child)
  }
  for (const component of components) {
    if (component.type !== 'List') continue
    for (const child of component.children ?? []) visit(child)
  }
  return scoped
}

/**
 * Validate one JSON Pointer that a dynamic value reads or writes.
 * @param pointer - candidate pointer text.
 * @param path - path of the property that carries the pointer.
 * @param listScoped - whether the owning component renders one item of a List.
 * @param issues - collector of rejected properties.
 */
function validatePointer(pointer: string, path: string, listScoped: boolean, issues: A2UIValidationIssue[]): void {
  if (parseJsonPointer(pointer) !== null) return
  if (listScoped && resolveScopedPointer(pointer, LIST_ITEM_SCOPE) !== null) return
  issues.push({
    path,
    code: 'INVALID_POINTER',
    message: `${JSON.stringify(pointer)} is not an admissible JSON Pointer`,
  })
}

/**
 * Validate one `{ call, args }` expression at a call depth.
 * @param name - called function name.
 * @param args - argument expressions.
 * @param path - path of the property that carries the call.
 * @param maxDepth - maximum call nesting.
 * @param depth - nesting of this call.
 * @param listScoped - whether the owning component renders one item of a List.
 * @param issues - collector of rejected properties.
 */
function validateCall(
  name: string,
  args: readonly unknown[],
  path: string,
  maxDepth: number,
  depth: number,
  listScoped: boolean,
  issues: A2UIValidationIssue[],
): void {
  if (!BUILTIN_A2UI_FUNCTIONS.has(name as A2UIFunctionName)) {
    issues.push({
      path: `${path}.call`,
      code: 'UNKNOWN_FUNCTION',
      message: `${JSON.stringify(name)} is not a built-in A2UI function`,
    })
    return
  }
  if (depth > maxDepth) {
    issues.push({
      path,
      code: 'MAX_EXPRESSION_DEPTH_EXCEEDED',
      message: `an expression may nest at most ${String(maxDepth)} calls`,
    })
    return
  }
  args.forEach((argument, index) => {
    validateExpression(argument, `${path}.args[${String(index)}]`, maxDepth, depth + 1, listScoped, issues)
  })
}

/**
 * Validate one expression in a position that requires one.
 * @param value - candidate expression.
 * @param path - path of the property that carries the expression.
 * @param maxDepth - maximum call nesting.
 * @param depth - nesting of this expression.
 * @param listScoped - whether the owning component renders one item of a List.
 * @param issues - collector of rejected properties.
 */
function validateExpression(
  value: unknown,
  path: string,
  maxDepth: number,
  depth: number,
  listScoped: boolean,
  issues: A2UIValidationIssue[],
): void {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return
  if (!isUnknownRecord(value)) {
    issues.push({
      path,
      code: 'INVALID_EXPRESSION',
      message: 'expected a JSON literal, a { path } binding, or a { call, args } expression',
    })
    return
  }
  const keys = Object.keys(value)
  const boundPath = value['path']
  if (keys.length === 1 && keys[0] === 'path' && typeof boundPath === 'string') {
    validatePointer(boundPath, `${path}.path`, listScoped, issues)
    return
  }
  const name = value['call']
  const args = value['args']
  if (keys.every(key => key === 'call' || key === 'args') && typeof name === 'string' && Array.isArray(args)) {
    validateCall(name, args, path, maxDepth, depth, listScoped, issues)
    return
  }
  issues.push({
    path,
    code: 'INVALID_EXPRESSION',
    message: 'expected a JSON literal, a { path } binding, or a { call, args } expression',
  })
}

/**
 * Validate one component prop value, following every dynamic value it holds.
 * @param value - candidate prop value.
 * @param path - path of the prop inside its component.
 * @param maxDepth - maximum call nesting.
 * @param listScoped - whether the owning component renders one item of a List.
 * @param issues - collector of rejected properties.
 */
function validatePropsValue(
  value: JsonValue,
  path: string,
  maxDepth: number,
  listScoped: boolean,
  issues: A2UIValidationIssue[],
): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      validatePropsValue(entry, `${path}[${String(index)}]`, maxDepth, listScoped, issues)
    })
    return
  }
  if (typeof value !== 'object' || value === null) return
  const keys = Object.keys(value)
  const boundPath = value['path']
  if (keys.length === 1 && keys[0] === 'path' && typeof boundPath === 'string') {
    validatePointer(boundPath, `${path}.path`, listScoped, issues)
    return
  }
  const name = value['call']
  const args = value['args']
  if (keys.every(key => key === 'call' || key === 'args') && typeof name === 'string' && Array.isArray(args)) {
    validateCall(name, args, path, maxDepth, 0, listScoped, issues)
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    validatePropsValue(entry, `${path}.${key}`, maxDepth, listScoped, issues)
  }
}

/**
 * Validate every dynamic value one component declares.
 * @param component - component to check.
 * @param path - path of the component inside the surface.
 * @param maxDepth - maximum call nesting.
 * @param listScoped - whether the component renders one item of a List.
 * @param issues - collector of rejected properties.
 */
function validateComponentExpressions(
  component: A2UIFlatComponentInput,
  path: string,
  maxDepth: number,
  listScoped: boolean,
  issues: A2UIValidationIssue[],
): void {
  if (component.visible !== undefined) {
    validateExpression(component.visible, `${path}.visible`, maxDepth, 0, listScoped, issues)
  }
  ;(component.checks ?? []).forEach((check, index) => {
    validateExpression(check.condition, `${path}.checks[${String(index)}].condition`, maxDepth, 0, listScoped, issues)
  })
  const action = component.action
  if (action !== undefined) {
    if (action.kind === 'setData') {
      action.patches.forEach((patch, index) => {
        const patchPath = `${path}.action.patches[${String(index)}]`
        if (patch.path === '' || patch.path === '/') {
          issues.push({
            path: `${patchPath}.path`,
            code: 'INVALID_POINTER',
            message: `${JSON.stringify(patch.path)} addresses the whole document and cannot be patched`,
          })
        } else {
          validatePointer(patch.path, `${patchPath}.path`, listScoped, issues)
        }
        validateExpression(patch.value, `${patchPath}.value`, maxDepth, 0, listScoped, issues)
      })
    } else {
      for (const [key, expression] of Object.entries(action.context ?? {})) {
        validateExpression(expression, `${path}.action.context.${key}`, maxDepth, 0, listScoped, issues)
      }
      ;(action.includePaths ?? []).forEach((includePath, index) => {
        validatePointer(includePath, `${path}.action.includePaths[${String(index)}]`, listScoped, issues)
      })
    }
  }
  for (const [key, propValue] of Object.entries(component.props ?? {})) {
    validatePropsValue(propValue, `${path}.props.${key}`, maxDepth, listScoped, issues)
  }
}

/**
 * Flatten one nested authoring tree into the standard adjacency list.
 *
 * Omitted ids receive `n0`, `n1`, … in pre-order, skipping every id the tree
 * already names, so one tree always compiles to the same surface.
 * @param tree - root node of the authoring tree.
 * @param issues - collector of rejected properties.
 * @returns the flattened components in pre-order and the root id.
 */
function flattenTree(
  tree: A2UITreeComponentInput,
  issues: A2UIValidationIssue[],
): { readonly components: readonly A2UIFlatComponentInput[]; readonly root: string } {
  const named = new Set<string>()
  const collect = (node: A2UITreeComponentInput): void => {
    if (node.id !== undefined) named.add(node.id)
    for (const child of node.children ?? []) collect(child)
  }
  collect(tree)
  const used = new Set(named)
  let counter = 0
  const nextId = (): string => {
    for (;;) {
      const candidate = `n${counter}`
      counter += 1
      if (used.has(candidate)) continue
      used.add(candidate)
      return candidate
    }
  }
  const components: A2UIFlatComponentInput[] = []
  const visit = (node: A2UITreeComponentInput): string => {
    const id = node.id ?? nextId()
    const childIds: string[] = []
    const props = node.props
    if (props !== undefined && !isJsonRecord(props)) {
      issues.push({
        path: `components[${String(components.length)}].props`,
        code: 'INVALID_PROPS',
        message: 'component props must be lossless JSON',
      })
    }
    components.push({
      id,
      type: node.type,
      ...(props !== undefined && isJsonRecord(props) ? { props } : {}),
      ...(node.visible === undefined ? {} : { visible: node.visible }),
      ...(node.checks === undefined ? {} : { checks: node.checks }),
      ...(node.action === undefined ? {} : { action: node.action }),
      children: childIds,
    })
    for (const child of node.children ?? []) childIds.push(visit(child))
    return id
  }
  const root = visit(tree)
  return { components, root }
}

/**
 * Validate one candidate surface and build its compiled record.
 * @param candidate - surface to validate.
 * @param options - bounds and catalogs the surface must satisfy.
 * @returns the compiled surface, or every issue that rejects it.
 */
function validateCandidate(candidate: Candidate, options: A2UICompileOptions): A2UICompileResult {
  const issues: A2UIValidationIssue[] = []
  const limits = options.limits ?? DEFAULT_A2UI_LIMITS
  const catalogs = options.catalogs ?? [BUILTIN_A2UI_CATALOG]
  const catalog = catalogs.find(entry => entry.id === candidate.catalogId)
  if (!isValidSurfaceId(candidate.surfaceId)) {
    issues.push({
      path: 'surfaceId',
      code: 'INVALID_SURFACE_ID',
      message: 'surfaceId must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$',
    })
  }
  if (candidate.title.trim() === '') {
    issues.push({ path: 'title', code: 'EMPTY_TITLE', message: 'title must not be empty' })
  }
  if (!PLACEMENTS.has(candidate.placement)) {
    issues.push({ path: 'placement', code: 'INVALID_PLACEMENT', message: 'placement must be inline, sidebar, or float' })
  }
  if (catalog === undefined) {
    issues.push({
      path: 'catalogId',
      code: 'UNKNOWN_CATALOG',
      message: `${JSON.stringify(candidate.catalogId)} is not a registered catalog`,
    })
  }
  if (!isJsonRecord(candidate.dataModel)) {
    issues.push({ path: 'dataModel', code: 'INVALID_DATA_MODEL', message: 'dataModel must be a lossless JSON object' })
  } else {
    const bytes = new TextEncoder().encode(JSON.stringify(candidate.dataModel)).length
    if (bytes > limits.maxDataBytes) {
      issues.push({
        path: 'dataModel',
        code: 'MAX_DATA_BYTES_EXCEEDED',
        message: `the data model serializes to ${String(bytes)} bytes, above the ${String(limits.maxDataBytes)} byte limit`,
      })
    }
  }
  if (candidate.components.length > limits.maxComponents) {
    issues.push({
      path: 'components',
      code: 'MAX_COMPONENTS_EXCEEDED',
      message: `a surface may hold at most ${String(limits.maxComponents)} components`,
    })
  }
  const maxSurfaceBytes = limits.maxSurfaceBytes ?? DEFAULT_MAX_SURFACE_BYTES
  const surfaceBytes = new TextEncoder().encode(JSON.stringify(candidate.components)).length
  if (surfaceBytes > maxSurfaceBytes) {
    issues.push({
      path: 'components',
      code: 'MAX_SURFACE_BYTES_EXCEEDED',
      message: `the component tree serializes to ${String(surfaceBytes)} bytes, above the ${String(maxSurfaceBytes)} byte limit`,
    })
  }

  const byId = new Map<string, A2UIFlatComponentInput>()
  const declared = new Set(candidate.components.map(component => component.id))
  const listScoped = listScopedIds(candidate.components)
  candidate.components.forEach((component, index) => {
    const path = `components[${String(index)}]`
    if (byId.has(component.id)) {
      issues.push({
        path: `${path}.id`,
        code: 'DUPLICATE_COMPONENT_ID',
        message: `${JSON.stringify(component.id)} is declared twice`,
      })
      return
    }
    byId.set(component.id, component)
    if (catalog !== undefined && !catalog.components.includes(component.type)) {
      issues.push({
        path: `${path}.type`,
        code: 'UNKNOWN_COMPONENT_TYPE',
        message: `${JSON.stringify(component.type)} is not a component of catalog ${JSON.stringify(candidate.catalogId)}`,
      })
    }
    for (const child of component.children ?? []) {
      if (!declared.has(child)) {
        issues.push({
          path: `${path}.children`,
          code: 'UNKNOWN_CHILD',
          message: `${JSON.stringify(child)} names no component of this surface`,
        })
      }
    }
    validateComponentExpressions(component, path, limits.maxExpressionDepth, listScoped.has(component.id), issues)
  })

  if (!byId.has(candidate.root)) {
    issues.push({
      path: 'root',
      code: 'INVALID_ROOT',
      message: `${JSON.stringify(candidate.root)} names no component of this surface`,
    })
  }

  const state = new Map<string, 1 | 2>()
  const cyclic = (id: string): boolean => {
    const color = state.get(id)
    if (color === 1) return true
    if (color === 2) return false
    state.set(id, 1)
    for (const child of byId.get(id)?.children ?? []) {
      if (cyclic(child)) return true
    }
    state.set(id, 2)
    return false
  }
  if (candidate.components.some(component => cyclic(component.id))) {
    issues.push({ path: 'components', code: 'COMPONENT_CYCLE', message: 'the component graph must be acyclic' })
  } else {
    const depths = new Map<string, number>()
    const depthOf = (id: string): number => {
      const cached = depths.get(id)
      if (cached !== undefined) return cached
      let deepest = 1
      for (const child of byId.get(id)?.children ?? []) deepest = Math.max(deepest, 1 + depthOf(child))
      depths.set(id, deepest)
      return deepest
    }
    let deepest = 0
    for (const component of candidate.components) deepest = Math.max(deepest, depthOf(component.id))
    if (deepest > limits.maxDepth) {
      issues.push({
        path: 'components',
        code: 'MAX_DEPTH_EXCEEDED',
        message: `the component graph nests ${String(deepest)} levels, above the ${String(limits.maxDepth)} level limit`,
      })
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    surface: {
      surfaceId: brandString<A2UISurfaceId>(candidate.surfaceId),
      catalogId: candidate.catalogId,
      title: candidate.title,
      placement: candidate.placement,
      root: brandString<A2UIComponentId>(candidate.root),
      components: candidate.components.map((component): A2UIFlatComponent => ({
        id: brandString<A2UIComponentId>(component.id),
        type: component.type,
        ...(component.props === undefined ? {} : { props: component.props }),
        ...(component.visible === undefined ? {} : { visible: component.visible }),
        ...(component.checks === undefined ? {} : { checks: component.checks }),
        ...(component.action === undefined ? {} : { action: component.action }),
        ...(component.children === undefined
          ? {}
          : { children: component.children.map(child => brandString<A2UIComponentId>(child)) }),
      })),
      dataModel: candidate.dataModel,
    },
  }
}

/**
 * Compile one surface from either supported authoring syntax.
 * @param input - surface as an author submits it.
 * @param options - bounds and catalogs the surface must satisfy.
 * @returns the compiled surface, or one issue per rejected property.
 */
export function compileA2UISurface(input: A2UISurfaceCompileInput, options: A2UICompileOptions = {}): A2UICompileResult {
  const issues: A2UIValidationIssue[] = []
  const tree = input.tree
  const flatRoot = input.root
  const flatComponents = input.components
  const hasFlat = flatRoot !== undefined || flatComponents !== undefined
  if (tree !== undefined && hasFlat) {
    return {
      ok: false,
      issues: [{
        path: 'tree',
        code: 'CONFLICTING_STRUCTURE',
        message: 'a surface declares either a nested tree or a flat component list, never both',
      }],
    }
  }
  if (tree === undefined && !hasFlat) {
    return {
      ok: false,
      issues: [{
        path: 'tree',
        code: 'MISSING_STRUCTURE',
        message: 'a surface declares either a nested tree or a flat component list',
      }],
    }
  }
  let components: readonly A2UIFlatComponentInput[]
  let root: string
  if (tree !== undefined) {
    const flattened = flattenTree(tree, issues)
    components = flattened.components
    root = flattened.root
  } else if (flatRoot !== undefined && flatComponents !== undefined) {
    components = flatComponents
    root = flatRoot
  } else {
    return {
      ok: false,
      issues: [{
        path: 'components',
        code: 'INCOMPLETE_FLAT_STRUCTURE',
        message: 'a flat surface declares both a root id and its component list',
      }],
    }
  }
  const result = validateCandidate({
    surfaceId: input.surfaceId,
    catalogId: input.catalogId ?? DEFAULT_A2UI_CATALOG_ID,
    title: input.title,
    placement: input.placement,
    root,
    components,
    dataModel: input.dataModel ?? {},
  }, options)
  if (!result.ok) return { ok: false, issues: [...issues, ...result.issues] }
  return issues.length > 0 ? { ok: false, issues } : result
}

/**
 * Apply one partial surface change and re-validate the result.
 * @param current - surface the change applies to.
 * @param update - partial change.
 * @param options - bounds and catalogs the result must satisfy.
 * @returns the updated surface, or one issue per rejected property; a rejected
 *   change never alters the caller's surface.
 */
export function applyA2UISurfaceUpdate(
  current: A2UICompiledSurface,
  update: A2UISurfaceUpdateInput,
  options: A2UICompileOptions = {},
): A2UICompileResult {
  const issues: A2UIValidationIssue[] = []
  const tree = update.tree
  const updateComponents = update.components
  const updateRoot = update.root
  if (tree !== undefined && (updateComponents !== undefined || updateRoot !== undefined)) {
    return {
      ok: false,
      issues: [{
        path: 'tree',
        code: 'CONFLICTING_STRUCTURE',
        message: 'an update declares either a replacement tree or a flat component list/root, never both',
      }],
    }
  }
  let components: readonly A2UIFlatComponentInput[] = current.components
  let root: string = current.root
  if (tree !== undefined) {
    const flattened = flattenTree(tree, issues)
    components = flattened.components
    root = flattened.root
  } else if (updateComponents !== undefined) {
    if (update.replaceComponents === true) {
      components = updateComponents
    } else {
      const seenBatch = new Set<string>()
      const merged: A2UIFlatComponentInput[] = [...current.components]
      for (const [batchIndex, component] of updateComponents.entries()) {
        if (seenBatch.has(component.id)) {
          return {
            ok: false,
            issues: [{
              path: `components[${String(batchIndex)}].id`,
              code: 'DUPLICATE_COMPONENT_ID',
              message: `${JSON.stringify(component.id)} is declared twice`,
            }],
          }
        }
        seenBatch.add(component.id)
        const index = merged.findIndex(entry => entry.id === component.id)
        if (index === -1) merged.push(component)
        else merged[index] = component
      }
      components = merged
    }
    if (updateRoot !== undefined) root = updateRoot
  } else if (updateRoot !== undefined) {
    root = updateRoot
  }

  let dataModel: Readonly<Record<string, JsonValue>> = update.replaceDataModel ?? current.dataModel
  const patches = update.dataPatches
  if (patches !== undefined) {
    const patched = applyA2UIDataPatches(dataModel, patches)
    if (!patched.ok) return { ok: false, issues: [...issues, ...patched.issues] }
    dataModel = patched.dataModel
  }

  const result = validateCandidate({
    surfaceId: current.surfaceId,
    catalogId: current.catalogId,
    title: update.title ?? current.title,
    placement: update.placement ?? current.placement,
    root,
    components,
    dataModel,
  }, options)
  if (!result.ok) return { ok: false, issues: [...issues, ...result.issues] }
  return issues.length > 0 ? { ok: false, issues } : result
}
