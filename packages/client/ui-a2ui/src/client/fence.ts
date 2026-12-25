/**
 * Compile one Markdown ` ```a2ui ` fence body into a renderable surface. The
 * fence body is model-authored text, so every field is narrowed structurally
 * before it reaches the protocol compiler; anything this reader cannot admit
 * leaves the fence a plain code block.
 */
import {
  compileA2UISurface,
  type A2UIAction, type A2UICheckRule, type A2UIDynamicValue, type A2UIFlatComponentInput,
  type A2UILocalPatch, type A2UIPlacement, type A2UISurfaceCompileInput, type A2UITreeComponentInput,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { A2UIChatNodeData } from './conversation-node.ts'
import { readDynamicValue } from './renderer/context.ts'
import type { A2UITranslate } from './renderer/labels.ts'

/** Surface identity a fence gets when its payload names none. */
export const FENCE_SURFACE_ID = 'fence-preview'

/** Deepest tree nesting the fence reader walks before rejecting the block. */
const MAX_READ_DEPTH = 64

/** Whether one unknown value is a record of unknown members. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether one unknown value is a record of lossless JSON. */
function isJsonRecord(value: unknown): value is Record<string, JsonValue> {
  return isRecord(value) && isJsonValue(value)
}

/**
 * Read one component's validation rules.
 * @param value - raw `checks` member.
 * @returns the rules, or undefined when the member is not a usable rule list.
 */
function readChecks(value: unknown): readonly A2UICheckRule[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const rules: A2UICheckRule[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return undefined
    const condition = readDynamicValue(entry['condition'])
    const message = entry['message']
    if (condition === undefined || typeof message !== 'string') return undefined
    rules.push(entry['severity'] === 'warning'
      ? { condition, message, severity: 'warning' }
      : { condition, message })
  }
  return rules
}

/**
 * Read one component's declared action.
 * @param value - raw `action` member.
 * @returns the action, or undefined when the member is not a usable action.
 */
function readAction(value: unknown): A2UIAction | undefined {
  if (!isRecord(value)) return undefined
  const kind = value['kind']
  if (kind === 'setData') {
    const declared = value['patches']
    if (!Array.isArray(declared)) return undefined
    const patches: A2UILocalPatch[] = []
    for (const entry of declared) {
      if (!isRecord(entry)) return undefined
      const path = entry['path']
      const patchValue = readDynamicValue(entry['value'])
      if (typeof path !== 'string' || patchValue === undefined) return undefined
      patches.push({ path, value: patchValue })
    }
    return { kind: 'setData', patches }
  }
  if (kind !== 'event') return undefined
  const name = value['name']
  if (typeof name !== 'string' || name === '') return undefined
  const declaredContext = value['context']
  let context: Record<string, A2UIDynamicValue> | undefined
  if (declaredContext !== undefined) {
    if (!isRecord(declaredContext)) return undefined
    context = {}
    for (const [key, entry] of Object.entries(declaredContext)) {
      const expression = readDynamicValue(entry)
      if (expression === undefined) return undefined
      context[key] = expression
    }
  }
  const declaredPaths = value['includePaths']
  const includePaths = Array.isArray(declaredPaths)
    && declaredPaths.every((entry): entry is string => typeof entry === 'string')
    ? declaredPaths
    : undefined
  const declaredConfirm = value['confirm']
  let confirm: { readonly title: string; readonly message: string } | undefined
  if (declaredConfirm !== undefined) {
    if (!isRecord(declaredConfirm)) return undefined
    const title = declaredConfirm['title']
    const message = declaredConfirm['message']
    if (typeof title !== 'string' || typeof message !== 'string') return undefined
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
 * Read one node of the nested authoring tree.
 * @param value - raw tree node.
 * @param depth - nesting depth reached so far.
 * @returns the node, or undefined when it is not a usable component node or exceeds the depth limit.
 */
function readTreeNode(value: unknown, depth: number): A2UITreeComponentInput | undefined {
  if (depth > MAX_READ_DEPTH) return undefined
  if (!isRecord(value)) return undefined
  const type = value['type']
  if (typeof type !== 'string' || type === '') return undefined
  const id = value['id']
  const props = value['props']
  if (props !== undefined && !isJsonRecord(props)) return undefined
  const declaredVisible = value['visible']
  const visible = declaredVisible === undefined ? undefined : readDynamicValue(declaredVisible)
  if (declaredVisible !== undefined && visible === undefined) return undefined
  const checks = readChecks(value['checks'])
  if (checks === undefined) return undefined
  const declaredAction = value['action']
  const action = declaredAction === undefined ? undefined : readAction(declaredAction)
  if (declaredAction !== undefined && action === undefined) return undefined
  const declaredChildren = value['children']
  const children: A2UITreeComponentInput[] = []
  if (declaredChildren !== undefined) {
    if (!Array.isArray(declaredChildren)) return undefined
    for (const entry of declaredChildren) {
      const child = readTreeNode(entry, depth + 1)
      if (child === undefined) return undefined
      children.push(child)
    }
  }
  return {
    type,
    ...typeof id === 'string' ? { id } : {},
    ...props === undefined ? {} : { props },
    ...visible === undefined ? {} : { visible },
    ...checks.length === 0 ? {} : { checks },
    ...action === undefined ? {} : { action },
    ...children.length === 0 ? {} : { children },
  }
}

/**
 * Read one flat adjacency component list.
 * @param value - raw `components` member.
 * @returns the component inputs, or undefined when any entry is invalid.
 */
function readFlatComponents(value: unknown): readonly A2UIFlatComponentInput[] | undefined {
  if (!Array.isArray(value)) return undefined
  const components: A2UIFlatComponentInput[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return undefined
    const id = entry['id']
    const type = entry['type']
    if (typeof id !== 'string' || typeof type !== 'string' || type === '') return undefined
    const props = entry['props']
    if (props !== undefined && !isJsonRecord(props)) return undefined
    const declaredVisible = entry['visible']
    const visible = declaredVisible === undefined ? undefined : readDynamicValue(declaredVisible)
    if (declaredVisible !== undefined && visible === undefined) return undefined
    const checks = readChecks(entry['checks'])
    if (checks === undefined) return undefined
    const declaredAction = entry['action']
    const action = declaredAction === undefined ? undefined : readAction(declaredAction)
    if (declaredAction !== undefined && action === undefined) return undefined
    const declaredChildren = entry['children']
    if (declaredChildren !== undefined
      && (!Array.isArray(declaredChildren) || !declaredChildren.every((item): item is string => typeof item === 'string'))) {
      return undefined
    }
    components.push({
      id,
      type,
      ...props === undefined ? {} : { props },
      ...visible === undefined ? {} : { visible },
      ...checks.length === 0 ? {} : { checks },
      ...action === undefined ? {} : { action },
      ...declaredChildren === undefined ? {} : { children: declaredChildren },
    })
  }
  return components
}

/**
 * Compile one fence body into a renderable surface.
 * @param code - fence body as the model wrote it.
 * @param t - dictionary seat, supplying the default preview title.
 * @param fallbackSurfaceId - unique surface id used when the fence body names none.
 * @returns the surface, or null when the body is not a valid surface.
 */
export function compileFenceSurface(
  code: string,
  t: A2UITranslate,
  fallbackSurfaceId: string = FENCE_SURFACE_ID,
): A2UIChatNodeData | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(code)
  } catch (error) {
    // A fence that is not JSON stays a plain code block.
    void error
    return null
  }
  if (!isRecord(parsed)) return null
  const hasTree = parsed['tree'] !== undefined
  const hasFlat = parsed['root'] !== undefined || parsed['components'] !== undefined
  if (hasTree && hasFlat) return null
  let tree: A2UITreeComponentInput | undefined
  let root: string | undefined
  let components: readonly A2UIFlatComponentInput[] | undefined
  try {
    if (hasTree) {
      tree = readTreeNode(parsed['tree'], 0)
      if (tree === undefined) return null
    } else if (typeof parsed['root'] === 'string' && parsed['components'] !== undefined) {
      root = parsed['root']
      components = readFlatComponents(parsed['components'])
      if (components === undefined) return null
    } else {
      return null
    }
  } catch (error) {
    // Deeply nested untrusted payloads stay plain code blocks instead of crashing the transcript.
    void error
    return null
  }
  const declaredId = parsed['surfaceId']
  const declaredTitle = parsed['title']
  const declaredPlacement = parsed['placement']
  const declaredCatalog = parsed['catalogId']
  const declaredModel = parsed['dataModel']
  if (declaredModel !== undefined && !isJsonRecord(declaredModel)) return null
  const placement: A2UIPlacement = declaredPlacement === 'sidebar' || declaredPlacement === 'float'
    ? declaredPlacement
    : 'inline'
  const input: A2UISurfaceCompileInput = {
    surfaceId: typeof declaredId === 'string' && declaredId !== '' ? declaredId : fallbackSurfaceId,
    title: typeof declaredTitle === 'string' && declaredTitle !== '' ? declaredTitle : t('fence.title'),
    placement,
    ...tree === undefined ? {} : { tree },
    ...root === undefined ? {} : { root },
    ...components === undefined ? {} : { components },
    ...typeof declaredCatalog === 'string' ? { catalogId: declaredCatalog } : {},
    ...declaredModel === undefined ? {} : { dataModel: declaredModel },
  }
  const compiled = compileA2UISurface(input)
  if (!compiled.ok) return null
  return {
    surfaceId: compiled.surface.surfaceId,
    catalogId: compiled.surface.catalogId,
    title: compiled.surface.title,
    placement: compiled.surface.placement,
    root: compiled.surface.root,
    components: compiled.surface.components,
    dataModel: compiled.surface.dataModel,
    status: 'active',
    revision: 1,
    lastAction: null,
  }
}
