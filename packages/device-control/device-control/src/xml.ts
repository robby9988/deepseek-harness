/** Compact semantic XML for model-visible device state and action feedback. */
import type { DeviceControlConfig } from './config.ts'
import type {
  DeviceAction,
  FeedbackTier,
  PhysicalRect,
  SemanticRole,
  TreeDiff,
  UiNode,
  UiTreeSnapshot,
  VisualObservation,
} from './types.ts'

/** XML tag of each semantic role; password nodes render as `pwd` regardless of role. */
const TAG: Readonly<Record<SemanticRole, string>> = {
  window: 'grp', dialog: 'grp', pane: 'grp', toolbar: 'grp', menu: 'grp', list: 'grp', tab: 'grp', tree: 'grp', table: 'grp', custom: 'grp',
  menuitem: 'btn', button: 'btn',
  input: 'input', combobox: 'input', spinner: 'input',
  checkbox: 'chk', radio: 'chk', switch: 'chk',
  link: 'link', image: 'img', slider: 'slider', progress: 'progress',
  text: 'txt', cell: 'txt', treeitem: 'txt', listitem: 'txt', tabitem: 'txt',
}

/** Truncate by UTF-16 code units without splitting a surrogate pair. */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = text.slice(0, Math.max(0, maxChars))
  const last = head.charCodeAt(head.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head
}

function escapeCommon(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Escape text for an XML text node: removes NUL, normalizes line breaks to `\n`, truncates
 * surrogate-safely, then escapes `&`, `<`, and `>`.
 * @param text - raw screen or control text.
 * @param maxChars - maximum UTF-16 code units before escaping.
 * @returns escaped text safe between tags.
 */
export function escapeXmlText(text: string, maxChars: number): string {
  const sanitized = text.replaceAll('\0', '').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  return escapeCommon(truncate(sanitized, maxChars))
}

/**
 * Escape text for a double-quoted XML attribute: removes NUL, replaces line breaks with spaces,
 * truncates surrogate-safely, then escapes `&`, `<`, `>`, `"`, and `'`.
 * @param text - raw attribute text.
 * @param maxChars - maximum UTF-16 code units before escaping.
 * @returns escaped text safe inside double quotes.
 */
export function escapeXmlAttr(text: string, maxChars: number): string {
  const sanitized = text.replaceAll('\0', '').replaceAll('\r\n', ' ').replaceAll('\r', ' ').replaceAll('\n', ' ')
  return escapeCommon(truncate(sanitized, maxChars)).replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

function isLayoutWrapper(node: UiNode): boolean {
  return node.role === 'custom' && node.name.length === 0 && node.patterns.length === 0 && !node.password && !node.sensitive
}

function withParent(node: UiNode, parent: string | undefined): UiNode {
  const base = {
    shortId: node.shortId,
    role: node.role,
    name: node.name,
    automationId: node.automationId,
    enabled: node.enabled,
    offscreen: node.offscreen,
    password: node.password,
    sensitive: node.sensitive,
    normBox: node.normBox,
    physicalBox: node.physicalBox,
    patterns: node.patterns,
    state: node.state,
    source: node.source,
  }
  return parent === undefined ? base : { ...base, parentShortId: parent }
}

/**
 * Collapse nameless, pattern-less, non-sensitive `custom` wrapper nodes and re-parent their kept
 * descendants to the nearest kept ancestor; roots that lose their wrapper become roots.
 * @param nodes - snapshot nodes in provider order.
 * @returns kept nodes in original order with corrected `parentShortId` values.
 */
export function pruneUiNodes(nodes: readonly UiNode[]): UiNode[] {
  const kept = nodes.filter(node => !isLayoutWrapper(node))
  const keptIds = new Set(kept.map(node => node.shortId))
  const parentOf = new Map(nodes.map(node => [node.shortId, node.parentShortId]))
  const nearestKept = (start: string | undefined): string | undefined => {
    let current = start
    for (let guard = 0; current !== undefined && guard <= nodes.length; guard++) {
      if (keptIds.has(current)) return current
      current = parentOf.get(current)
    }
    return undefined
  }
  return kept.map((node) => {
    const parent = nearestKept(node.parentShortId)
    return parent === node.parentShortId ? node : withParent(node, parent)
  })
}

function box([x, y, width, height]: readonly [number, number, number, number]): string {
  return `${x},${y},${width},${height}`
}

function rect({ x, y, width, height }: PhysicalRect): string {
  return `${x},${y},${width},${height}`
}

/** Inputs of the device state renderer. */
export interface DeviceStateXmlInput {
  readonly snapshot: UiTreeSnapshot
  readonly config: DeviceControlConfig
}

/** Inputs of the action feedback renderer. */
export interface ActionFeedbackXmlInput {
  readonly action: DeviceAction
  readonly detail: string
  readonly tier: FeedbackTier
  readonly treeDiff: TreeDiff
  readonly visual: VisualObservation
  readonly config: DeviceControlConfig
}

/**
 * Render one snapshot as `<device_state>` XML with `coord="norm1000"` coordinates, one line per
 * control, and `untrusted_screen_text="escaped"` marking every name as untrusted screen text.
 * @param input - snapshot and resolved settings carrying `feedback.maxTextChars`.
 * @returns compact ASCII XML; the string is empty of vendor-specific tokens.
 */
export function renderDeviceStateXml(input: DeviceStateXmlInput): string {
  const { snapshot, config } = input
  const max = config.feedback.maxTextChars
  const { target } = snapshot
  const lines = [
    `<device_state coord="norm1000" untrusted_screen_text="escaped" kind="${target.kind}" app="${escapeXmlAttr(target.displayAppName, max)}" `
    + `window="${escapeXmlAttr(target.title, max)}" seam="${snapshot.seamContinuity}" snapshot="${escapeXmlAttr(snapshot.snapshotId, max)}" nodes="${snapshot.nodes.length}">`,
    '<ui_tree>',
  ]
  for (const node of pruneUiNodes(snapshot.nodes)) {
    const tag = node.password ? 'pwd' : TAG[node.role]
    const attrs = [`id="${escapeXmlAttr(node.shortId, max)}"`]
    if (node.name.length > 0) attrs.push(`name="${escapeXmlAttr(node.name, max)}"`)
    if (node.password) attrs.push('masked="true"')
    else if (node.name.length === 0 && node.automationId.length > 0) attrs.push(`aid="${escapeXmlAttr(node.automationId, max)}"`)
    attrs.push(`box="${box(node.normBox)}"`)
    // A password node never exposes provider state text, which can echo the typed secret.
    if (node.state.length > 0 && !node.password) attrs.push(`state="${escapeXmlAttr(node.state, max)}"`)
    if (!node.enabled) attrs.push('enabled="false"')
    if (node.offscreen) attrs.push('offscreen="true"')
    if (node.sensitive) attrs.push('sensitive="true"')
    if (node.parentShortId !== undefined) attrs.push(`parent="${escapeXmlAttr(node.parentShortId, max)}"`)
    lines.push(`<${tag} ${attrs.join(' ')}/>`)
  }
  lines.push('</ui_tree>', '</device_state>')
  return lines.join('\n')
}

/**
 * Render one action's outcome as `<action_feedback>` XML: the result, the `<tree_diff>`, and the
 * `<visual>` segments. L0 feedback omits segment image references.
 * @param input - action, outcome, tier, diff, burst observation, and resolved settings.
 * @returns compact ASCII XML for the model.
 */
export function renderActionFeedbackXml(input: ActionFeedbackXmlInput): string {
  const { action, detail, tier, treeDiff, visual, config } = input
  const max = config.feedback.maxTextChars
  const dirty = Math.max(0, ...visual.segments.map(segment => segment.dirtyPct))
  const lines = [
    `<action_feedback tier="${tier}" action="${action.type}" result="${escapeXmlAttr(detail, max)}">`,
    `<tree_diff changed="${treeDiff.changes.length}"${treeDiff.unionBox === undefined ? '' : ` union="${rect(treeDiff.unionBox)}"`}>`,
  ]
  for (const change of treeDiff.changes) {
    lines.push(`<change kind="${change.kind}" id="${escapeXmlAttr(change.shortId, max)}" role="${change.role}" `
      + `name="${escapeXmlAttr(change.name, max)}" box="${rect(change.physicalBox)}"/>`)
  }
  lines.push('</tree_diff>', `<visual segments="${visual.segments.length}" quiet="${visual.quiet}" dirty="${dirty}" observed_ms="${visual.observedMs}">`)
  for (const segment of visual.segments) {
    const image = tier === 'L0' || segment.attachment === undefined ? '' : ` image="${escapeXmlAttr(segment.attachment.attachmentId, max)}"`
    const boxes = segment.dirtyBoxes.map(rect).join(';')
    lines.push(`<segment id="${escapeXmlAttr(segment.segmentId, max)}" layout="${segment.layout}" dirty="${segment.dirtyPct}" `
      + `boxes="${escapeXmlAttr(boxes, max)}"${image}/>`)
  }
  lines.push('</visual>', '</action_feedback>')
  return lines.join('\n')
}
