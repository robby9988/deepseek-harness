/**
 * Structural readers turning the model's surface JSON into the compile input
 * the A2UI seam accepts.
 *
 * The protocol compiler validates what a surface means — catalog types,
 * pointer syntax, expression depth, size limits. These readers establish only
 * the shape it assumes: string ids and types, array children, declared
 * expressions, and patch members. A malformed argument therefore becomes a
 * correctable tool error instead of a thrown `TypeError`.
 *
 * The browser fence keeps its own reader with the same rules and a different
 * failure mode — an unusable fence stays a plain code block, while an unusable
 * tool argument is reported back to the model — so the two boundaries do not
 * share one reader.
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import {
  BUILTIN_A2UI_FUNCTIONS,
  type A2UIAction, type A2UICheckRule, type A2UIDataPatch, type A2UIDynamicValue,
  type A2UIFlatComponentInput, type A2UIFunctionName, type A2UILocalPatch, type A2UITreeComponentInput,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'

/** Deepest authoring nesting these readers walk before rejecting the argument. */
const MAX_READ_DEPTH = 64

/** Every built-in function name, keyed by its plain text, so an unknown call is rejected without a cast. */
const FUNCTION_NAMES: ReadonlyMap<string, A2UIFunctionName> = new Map(
  [...BUILTIN_A2UI_FUNCTIONS].map(name => [name, name]),
)

/**
 * Reject one member of the submitted arguments.
 * @param path - member path inside the submitted arguments.
 * @param expectation - what the member has to be.
 * @throws {ToolArgsError} always.
 */
function reject(path: string, expectation: string): never {
  throw new ToolArgsError([`${path} ${expectation}`])
}

/**
 * Whether one unknown value is a record of unknown members.
 * @param value - value to narrow.
 * @returns whether the value is a plain object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether one unknown value is lossless JSON.
 * @param value - value to narrow.
 * @returns whether the value survives a JSON round trip unchanged.
 */
function isJson(value: unknown): value is JsonValue {
  return isJsonValue(value)
}

/**
 * Whether one unknown value is a record of lossless JSON.
 * @param value - value to narrow.
 * @returns whether the value is a JSON object.
 */
function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return isRecord(value) && isJsonValue(value)
}

/**
 * Read one expression of a submitted surface.
 * @param value - raw member value.
 * @param path - member path inside the submitted arguments.
 * @param depth - nesting depth reached so far.
 * @returns the expression the protocol evaluator accepts.
 * @throws {ToolArgsError} when the member is not an expression the evaluator accepts.
 */
function readDynamicValue(value: unknown, path: string, depth: number): A2UIDynamicValue {
  if (depth > MAX_READ_DEPTH) reject(path, 'is nested too deeply')
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (!isRecord(value)) reject(path, 'must be a dynamic value')
  const keys = Object.keys(value)
  const boundPath = value['path']
  if (keys.length === 1 && keys[0] === 'path' && typeof boundPath === 'string') return { path: boundPath }
  const name = value['call']
  const declaredArgs = value['args']
  if (!keys.every(key => key === 'call' || key === 'args') || typeof name !== 'string' || !Array.isArray(declaredArgs)) {
    reject(path, 'must be a dynamic value')
  }
  const known = FUNCTION_NAMES.get(name)
  if (known === undefined) reject(`${path}.call`, 'must name a built-in function')
  return {
    call: known,
    args: declaredArgs.map((argument, index) =>
      readDynamicValue(argument, `${path}.args[${String(index)}]`, depth + 1)),
  }
}

/**
 * Read one component's validation rules.
 * @param value - raw `checks` member.
 * @param path - member path inside the submitted arguments.
 * @returns the rules the surface declares, empty when it declares none.
 * @throws {ToolArgsError} when the member is not a usable rule list.
 */
function readChecks(value: unknown, path: string): readonly A2UICheckRule[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) reject(path, 'must be an array of check rules')
  return value.map((entry, index): A2UICheckRule => {
    const rulePath = `${path}[${String(index)}]`
    if (!isRecord(entry)) reject(rulePath, 'must be a check rule')
    const message = entry['message']
    if (typeof message !== 'string') reject(`${rulePath}.message`, 'must be a string')
    const condition = readDynamicValue(entry['condition'], `${rulePath}.condition`, 0)
    const severity = entry['severity']
    if (severity !== undefined && severity !== 'error' && severity !== 'warning') {
      reject(`${rulePath}.severity`, 'must be error or warning')
    }
    return severity === undefined ? { condition, message } : { condition, message, severity }
  })
}

/**
 * Read one component's declared action.
 * @param value - raw `action` member.
 * @param path - member path inside the submitted arguments.
 * @returns the declared action.
 * @throws {ToolArgsError} when the member is not a usable action.
 */
function readAction(value: unknown, path: string): A2UIAction {
  if (!isRecord(value)) reject(path, 'must be an action')
  const kind = value['kind']
  if (kind === 'setData') {
    const declared = value['patches']
    if (!Array.isArray(declared)) reject(`${path}.patches`, 'must be an array of patches')
    const patches = declared.map((entry, index): A2UILocalPatch => {
      const patchPath = `${path}.patches[${String(index)}]`
      if (!isRecord(entry)) reject(patchPath, 'must be a patch')
      const pointer = entry['path']
      if (typeof pointer !== 'string') reject(`${patchPath}.path`, 'must be a string')
      return { path: pointer, value: readDynamicValue(entry['value'], `${patchPath}.value`, 0) }
    })
    return { kind: 'setData', patches }
  }
  if (kind !== 'event') reject(`${path}.kind`, 'must be setData or event')
  const name = value['name']
  if (typeof name !== 'string' || name === '') reject(`${path}.name`, 'must be a non-empty string')
  const declaredContext = value['context']
  let context: Record<string, A2UIDynamicValue> | undefined
  if (declaredContext !== undefined) {
    if (!isRecord(declaredContext)) reject(`${path}.context`, 'must be an object of expressions')
    context = {}
    for (const [key, entry] of Object.entries(declaredContext)) {
      context[key] = readDynamicValue(entry, `${path}.context.${key}`, 0)
    }
  }
  const declaredPaths = value['includePaths']
  let includePaths: readonly string[] | undefined
  if (declaredPaths !== undefined) includePaths = readStringArray(declaredPaths, `${path}.includePaths`, 'JSON pointers')
  const declaredConfirm = value['confirm']
  let confirm: { readonly title: string; readonly message: string } | undefined
  if (declaredConfirm !== undefined) {
    if (!isRecord(declaredConfirm)) reject(`${path}.confirm`, 'must be an object')
    const title = declaredConfirm['title']
    const message = declaredConfirm['message']
    if (typeof title !== 'string' || typeof message !== 'string') reject(`${path}.confirm`, 'must carry string title and message')
    confirm = { title, message }
  }
  return {
    kind: 'event',
    name,
    ...context === undefined ? {} : { context },
    ...includePaths === undefined ? {} : { includePaths },
    ...confirm === undefined ? {} : { confirm },
  }
}

/**
 * Read one list of strings.
 * @param value - raw member value.
 * @param path - member path inside the submitted arguments.
 * @param kind - human label describing the expected items.
 * @returns the declared strings.
 * @throws {ToolArgsError} when the member is not a list of strings.
 */
function readStringArray(value: unknown, path: string, kind: string): readonly string[] {
  if (!Array.isArray(value)) reject(path, `must be an array of ${kind}`)
  return value.map((entry, index) => {
    if (typeof entry !== 'string') reject(`${path}[${String(index)}]`, 'must be a string')
    return entry
  })
}

/**
 * Read the members every authored component node shares.
 * @param value - raw node.
 * @param path - member path inside the submitted arguments.
 * @returns the node's type and its optional authored members.
 * @throws {ToolArgsError} when a member is not usable.
 */
function readNodeMembers(value: Record<string, unknown>, path: string): {
  readonly id: string | undefined
  readonly type: string
  readonly props: Record<string, JsonValue> | undefined
  readonly visible: A2UIDynamicValue | undefined
  readonly checks: readonly A2UICheckRule[]
  readonly action: A2UIAction | undefined
} {
  const type = value['type']
  if (typeof type !== 'string' || type === '') reject(`${path}.type`, 'must be a non-empty string')
  const id = value['id']
  if (id !== undefined && typeof id !== 'string') reject(`${path}.id`, 'must be a string')
  const props = value['props']
  if (props !== undefined && !isJsonRecord(props)) reject(`${path}.props`, 'must be an object')
  const declaredVisible = value['visible']
  const declaredAction = value['action']
  return {
    id,
    type,
    props,
    visible: declaredVisible === undefined
      ? undefined
      : readDynamicValue(declaredVisible, `${path}.visible`, 0),
    checks: readChecks(value['checks'], `${path}.checks`),
    action: declaredAction === undefined ? undefined : readAction(declaredAction, `${path}.action`),
  }
}

/**
 * Read one node of the nested authoring tree.
 * @param value - raw tree node.
 * @param path - member path inside the submitted arguments.
 * @param depth - nesting depth reached so far.
 * @returns the node the compiler flattens.
 * @throws {ToolArgsError} when the node is not a usable component node.
 */
function readTreeNode(value: unknown, path: string, depth: number): A2UITreeComponentInput {
  if (depth > MAX_READ_DEPTH) reject(path, 'is nested too deeply')
  if (!isRecord(value)) reject(path, 'must be a component node')
  const members = readNodeMembers(value, path)
  const declaredChildren = value['children']
  let children: readonly A2UITreeComponentInput[] | undefined
  if (declaredChildren !== undefined) {
    if (!Array.isArray(declaredChildren)) reject(`${path}.children`, 'must be an array of component nodes')
    children = declaredChildren.map((entry, index) =>
      readTreeNode(entry, `${path}.children[${String(index)}]`, depth + 1))
  }
  return {
    type: members.type,
    ...members.id === undefined ? {} : { id: members.id },
    ...members.props === undefined ? {} : { props: members.props },
    ...members.visible === undefined ? {} : { visible: members.visible },
    ...members.checks.length === 0 ? {} : { checks: members.checks },
    ...members.action === undefined ? {} : { action: members.action },
    ...children === undefined ? {} : { children },
  }
}

/**
 * Read the nested component tree one `render_ui` or `update_ui` call submitted.
 * @param value - raw `tree` member.
 * @param path - member path inside the submitted arguments.
 * @returns the authoring tree the compiler flattens.
 * @throws {ToolArgsError} when the member is not a usable component tree.
 */
export function readTree(value: unknown, path: string): A2UITreeComponentInput {
  return readTreeNode(value, path, 0)
}

/**
 * Read the flat adjacency list one `render_ui` or `update_ui` call submitted.
 * @param value - raw `components` member.
 * @param path - member path inside the submitted arguments.
 * @returns the components the compiler resolves by id.
 * @throws {ToolArgsError} when the member is not a usable component list.
 */
export function readComponents(value: unknown, path: string): readonly A2UIFlatComponentInput[] {
  if (!Array.isArray(value)) reject(path, 'must be an array of components')
  return value.map((entry, index): A2UIFlatComponentInput => {
    const itemPath = `${path}[${String(index)}]`
    if (!isRecord(entry)) reject(itemPath, 'must be a component')
    const members = readNodeMembers(entry, itemPath)
    if (members.id === undefined) reject(`${itemPath}.id`, 'must be a string')
    const declaredChildren = entry['children']
    return {
      id: members.id,
      type: members.type,
      ...members.props === undefined ? {} : { props: members.props },
      ...members.visible === undefined ? {} : { visible: members.visible },
      ...members.checks.length === 0 ? {} : { checks: members.checks },
      ...members.action === undefined ? {} : { action: members.action },
      ...declaredChildren === undefined ? {} : { children: readStringArray(declaredChildren, `${itemPath}.children`, 'component ids') },
    }
  })
}

/**
 * Read the data-model patches one `update_ui` call submitted.
 * @param value - raw `dataPatches` member.
 * @param path - member path inside the submitted arguments.
 * @returns the patches the update applies after any replacement.
 * @throws {ToolArgsError} when the member is not a usable patch list.
 */
export function readDataPatches(value: unknown, path: string): readonly A2UIDataPatch[] {
  if (!Array.isArray(value)) reject(path, 'must be an array of data patches')
  return value.map((entry, index): A2UIDataPatch => {
    const itemPath = `${path}[${String(index)}]`
    if (!isRecord(entry)) reject(itemPath, 'must be a data patch')
    const pointer = entry['path']
    if (typeof pointer !== 'string') reject(`${itemPath}.path`, 'must be a string')
    if (entry['remove'] === true) return { path: pointer, remove: true }
    const declaredValue = entry['value']
    if (!isJson(declaredValue)) reject(`${itemPath}.value`, 'must be lossless JSON')
    return { path: pointer, value: declaredValue }
  })
}
