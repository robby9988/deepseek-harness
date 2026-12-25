/** Deterministic risk tiers, control modes, and bilingual approval copy for device actions. */
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { DeviceControlConfig } from './config.ts'
import { normalizeIdentifier } from './privacy.ts'
import type {
  BilingualText,
  ControlMode,
  DeviceAction,
  DeviceTarget,
  HumanReadableApprovalCopy,
  RiskEvaluation,
  RiskLevel,
  SemanticRole,
  SeamContinuity,
  UiNode,
  UiTreeSnapshot,
} from './types.ts'

/** Identifier of the rule that set an action's risk level; recorded in every audit record. */
export type RiskRuleId =
  | 'external-drift'
  | 'tier2-bounded-message'
  | 'tier3-foreground-input'
  | 'mobile-launch-app'
  | 'mobile-gesture-unverified'
  | 'mobile-device-key'
  | 'window-close'
  | 'unresolved-control'
  | 'sensitive-control'
  | 'high-risk-app'
  | 'high-risk-keyword'
  | 'manual-approval-policy'
  | 'semantic-safe'

/** Inputs of one risk evaluation; the gateway supplies them from the request and resolved settings. */
export interface EvaluateActionRiskInput {
  readonly target: DeviceTarget
  readonly action: DeviceAction
  /** Snapshot the action's `shortId` values were planned against; absent when the caller has no tree. */
  readonly snapshot: UiTreeSnapshot | undefined
  /** Continuity between the planned snapshot and the current screen. */
  readonly seamContinuity: SeamContinuity
  readonly config: DeviceControlConfig
}

const HIGH: RiskLevel = 'L2-high-risk'
const LOW: RiskLevel = 'L1-low-risk'

const CONTROL_MODE_COPY: Readonly<Record<ControlMode, BilingualText>> = {
  'background-semantic': {
    en: 'Background semantic control through the accessibility tree; no mouse or keyboard takeover.',
    zh: '通过辅助功能树进行后台语义控制；不接管鼠标或键盘。',
  },
  'background-message': {
    en: 'Background window-message dispatch; no mouse or keyboard takeover.',
    zh: '后台窗口消息派发；不接管鼠标或键盘。',
  },
  'foreground-input': {
    en: 'Foreground takeover with the physical mouse or keyboard; press Esc twice to stop (hardware kill switch).',
    zh: '前台接管物理鼠标或键盘；连按两次 Esc 紧急停止（硬件急停）。',
  },
  'mobile-virtual': {
    en: 'Mobile control on a provider-owned virtual display; the physical screen stays untouched.',
    zh: '在提供方拥有的虚拟显示屏上进行移动端控制；物理屏幕不受影响。',
  },
  'mobile-primary': {
    en: 'Mobile control on the primary physical display.',
    zh: '在主物理显示屏上进行移动端控制。',
  },
}

const RULE_COPY: Readonly<Record<RiskRuleId, BilingualText>> = {
  'external-drift': {
    en: 'The window changed outside this session since the planned snapshot (rule: external-drift). Acting now could hit a different control, so the action needs human confirmation.',
    zh: '自计划快照以来窗口在会话外发生了变化（规则：external-drift）。现在操作可能命中不同的控件，需要人工确认。',
  },
  'tier2-bounded-message': {
    en: 'The action sends a window message directly to a control that may be custom-drawn (rule: tier2-bounded-message). The control can react differently from a normal click.',
    zh: '该动作直接向可能为自绘的控件发送窗口消息（规则：tier2-bounded-message）。控件的反应可能与普通点击不同。',
  },
  'tier3-foreground-input': {
    en: 'The action takes over the physical mouse or keyboard in the foreground (rule: tier3-foreground-input). Input lands on whatever is on screen; press Esc twice to stop.',
    zh: '该动作会在前台接管物理鼠标或键盘（规则：tier3-foreground-input）。输入会作用于屏幕上的当前内容；连按两次 Esc 可中止。',
  },
  'mobile-launch-app': {
    en: 'The action launches an application on the mobile device (rule: mobile-launch-app). The launched app opens outside the planned snapshot.',
    zh: '该动作会在移动设备上启动应用（规则：mobile-launch-app）。启动的应用不在计划快照之内。',
  },
  'mobile-gesture-unverified': {
    en: 'The touch gesture cannot be verified against an accessibility tree (rule: mobile-gesture-unverified). It lands on whatever is at the coordinates.',
    zh: '触摸手势无法通过辅助功能树校验（规则：mobile-gesture-unverified）。手势会作用于坐标处的任何内容。',
  },
  'mobile-device-key': {
    en: 'The action presses a device navigation key (rule: mobile-device-key). It can leave the current app or screen.',
    zh: '该动作会按下设备导航键（规则：mobile-device-key）。这可能离开当前应用或屏幕。',
  },
  'window-close': {
    en: 'The action closes the window (rule: window-close). Unsaved work in the window may be lost.',
    zh: '该动作会关闭窗口（规则：window-close）。窗口中未保存的工作可能丢失。',
  },
  'unresolved-control': {
    en: 'The addressed control is not present in the planned snapshot (rule: unresolved-control). Its effect cannot be described, so a human must confirm it.',
    zh: '目标控件不在计划快照中（规则：unresolved-control）。无法描述其效果，需要人工确认。',
  },
  'sensitive-control': {
    en: 'The control is a password or otherwise sensitive field (rule: sensitive-control). Acting on it can reveal or overwrite a secret, so a human must confirm it; typed values are redacted from this prompt.',
    zh: '该控件是密码或其他敏感字段（规则：sensitive-control）。操作可能泄露或覆盖机密信息，需要人工确认；输入的内容已从此提示中脱敏。',
  },
  'high-risk-app': {
    en: 'The target application is classified as high-risk (rule: high-risk-app). Actions in it can send messages, change settings, or delete data.',
    zh: '目标应用被归类为高风险应用（规则：high-risk-app）。其中的操作可能发送消息、更改设置或删除数据。',
  },
  'high-risk-keyword': {
    en: 'The control, its containers, or the window title matches a high-risk keyword (rule: high-risk-keyword). The action may pay, delete, submit, publish, install, or change a permission.',
    zh: '控件、其容器或窗口标题命中高风险关键词（规则：high-risk-keyword）。该操作可能涉及支付、删除、提交、发布、安装或更改权限。',
  },
  'manual-approval-policy': {
    en: 'Automatic approval of low-risk actions is disabled by configuration (rule: manual-approval-policy).',
    zh: '配置已关闭低风险操作的自动批准（规则：manual-approval-policy）。',
  },
  'semantic-safe': {
    en: 'Low-risk semantic action through the accessibility tree (rule: semantic-safe). No approval is required.',
    zh: '通过辅助功能树执行的低风险语义操作（规则：semantic-safe）。无需审批。',
  },
}

const ROLE_EN: Readonly<Record<SemanticRole, string>> = {
  window: 'window', dialog: 'dialog', pane: 'pane', toolbar: 'toolbar', menu: 'menu', menuitem: 'menu item',
  button: 'button', input: 'input', checkbox: 'checkbox', radio: 'radio button', switch: 'switch', combobox: 'combo box',
  list: 'list', listitem: 'list item', tab: 'tab list', tabitem: 'tab', tree: 'tree', treeitem: 'tree item', table: 'table',
  cell: 'table cell', text: 'text', image: 'image', link: 'link', slider: 'slider', spinner: 'spinner', progress: 'progress bar', custom: 'control',
}

const ROLE_ZH: Readonly<Record<SemanticRole, string>> = {
  window: '窗口', dialog: '对话框', pane: '面板', toolbar: '工具栏', menu: '菜单', menuitem: '菜单项',
  button: '按钮', input: '输入框', checkbox: '复选框', radio: '单选按钮', switch: '开关', combobox: '下拉框',
  list: '列表', listitem: '列表项', tab: '标签列表', tabitem: '标签', tree: '树', treeitem: '树项', table: '表格',
  cell: '表格单元格', text: '文本', image: '图片', link: '链接', slider: '滑块', spinner: '数值框', progress: '进度条', custom: '控件',
}

const DIRECTION_ZH: Readonly<Record<'up' | 'down' | 'left' | 'right', string>> = { up: '上', down: '下', left: '左', right: '右' }
const BUTTON_EN: Readonly<Record<'left' | 'right' | 'middle', string>> = { left: 'left', right: 'right', middle: 'middle' }
const BUTTON_ZH: Readonly<Record<'left' | 'right' | 'middle', string>> = { left: '左', right: '右', middle: '中' }

function point(point: readonly [number, number]): string {
  return `${point[0]}, ${point[1]}`
}

/** A resolved control and the names from the control up to its root. */
export interface ResolvedControl {
  readonly node: UiNode
  readonly names: readonly string[]
}

/**
 * Resolve the control and its ancestor names for an addressed node; an ancestor chain that
 * refers to a missing node stops at the last present ancestor.
 * @param snapshot - planned snapshot.
 * @param shortId - addressed node.
 * @returns the control, or `undefined` when the node is absent.
 */
export function resolveControl(snapshot: UiTreeSnapshot | undefined, shortId: string | undefined): ResolvedControl | undefined {
  if (snapshot === undefined || shortId === undefined) return undefined
  const byId = new Map(snapshot.nodes.map(node => [node.shortId, node]))
  const node = byId.get(shortId)
  if (node === undefined) return undefined
  const names: string[] = [node.name]
  let parentId = node.parentShortId
  for (let guard = 0; parentId !== undefined && guard <= snapshot.nodes.length; guard++) {
    const parent = byId.get(parentId)
    if (parent === undefined) break
    names.push(parent.name)
    parentId = parent.parentShortId
  }
  return { node, names }
}

/**
 * Describe one addressed control in both languages; never a bare identifier.
 * @param node - the addressed node.
 * @returns a bilingual human label such as `button "Save"`.
 */
export function describeControl(node: UiNode): BilingualText {
  const role = ROLE_EN[node.role]
  const roleZh = ROLE_ZH[node.role]
  if (node.name.trim().length === 0 && node.automationId.trim().length === 0) {
    return { en: `unnamed ${role}`, zh: `未命名的${roleZh}` }
  }
  const detail = node.name.trim().length > 0 ? node.name : node.automationId
  return { en: `${role} "${detail}"`, zh: `${roleZh}“${detail}”` }
}

/**
 * Report whether a control is a password or otherwise sensitive field.
 * @param control - resolved control, or `undefined` when it was not found.
 * @returns true when the control's `password` or `sensitive` flag is set.
 */
function isSensitiveControl(control: ResolvedControl | undefined): boolean {
  return control !== undefined && (control.node.password || control.node.sensitive)
}

/** Redacted value text for `set_value` on a password or sensitive control; the prompt is persisted to the approval log. */
const REDACTED: BilingualText = { en: '[redacted secret]', zh: '【已脱敏内容】' }

/**
 * Render one action as a human sentence in both languages. A value typed into a password or
 * sensitive control never appears in the summary.
 * @param action - the action to perform.
 * @param target - the target the action addresses.
 * @param resolve - control resolver for snapshot-addressed actions.
 * @returns the bilingual action summary.
 */
export function describeAction(
  action: DeviceAction,
  target: DeviceTarget,
  resolve: (shortId: string | undefined) => ResolvedControl | undefined,
): BilingualText {
  const label = (shortId: string): BilingualText => {
    const control = resolve(shortId)
    return control === undefined ? { en: `control #${shortId}`, zh: `控件 #${shortId}` } : describeControl(control.node)
  }
  switch (action.type) {
    case 'invoke': {
      const l = label(action.shortId)
      return { en: `Activate the ${l.en}`, zh: `激活${l.zh}` }
    }
    case 'set_value': {
      const l = label(action.shortId)
      const value = isSensitiveControl(resolve(action.shortId)) ? REDACTED : { en: `"${action.value}"`, zh: `“${action.value}”` }
      return { en: `Enter ${value.en} into the ${l.en}`, zh: `在${l.zh}中输入${value.zh}` }
    }
    case 'toggle': {
      const l = label(action.shortId)
      return { en: `Toggle the ${l.en}`, zh: `切换${l.zh}` }
    }
    case 'select': {
      const l = label(action.shortId)
      const item = action.itemShortId === undefined ? undefined : label(action.itemShortId)
      return item === undefined
        ? { en: `Select the ${l.en}`, zh: `选择${l.zh}` }
        : { en: `Select the ${item.en} in the ${l.en}`, zh: `在${l.zh}中选择${item.zh}` }
    }
    case 'expand_collapse': {
      const l = label(action.shortId)
      return { en: `Expand or collapse the ${l.en}`, zh: `展开或折叠${l.zh}` }
    }
    case 'scroll': {
      const l = label(action.shortId)
      const dir = DIRECTION_ZH[action.direction]
      return { en: `Scroll the ${l.en} ${action.direction} by ${action.amount} units`, zh: `将${l.zh}向${dir}滚动 ${action.amount} 个单位` }
    }
    case 'window_op': {
      const verbs: Readonly<Record<typeof action.op, [string, string]>> = {
        focus: ['Bring to front', '将窗口置于前台'], minimize: ['Minimize', '最小化窗口'], maximize: ['Maximize', '最大化窗口'],
        restore: ['Restore', '还原窗口'], close: ['Close', '关闭窗口'],
      }
      const [verb, verbZh] = verbs[action.op]
      return { en: `${verb} the window "${target.title}"`, zh: `${verbZh}“${target.title}”` }
    }
    case 'post_click': {
      const l = label(action.shortId)
      return { en: `Send a click message to the ${l.en}`, zh: `向${l.zh}发送点击消息` }
    }
    case 'pointer_click':
      return { en: `Click at (${point(action.point)}) with the ${BUTTON_EN[action.button]} mouse button`, zh: `使用${BUTTON_ZH[action.button]}键鼠标在 (${point(action.point)}) 处点击` }
    case 'pointer_drag':
      return { en: `Drag with the ${BUTTON_EN[action.button]} mouse button from (${point(action.from)}) to (${point(action.to)})`, zh: `按住${BUTTON_ZH[action.button]}键鼠标从 (${point(action.from)}) 拖动到 (${point(action.to)})` }
    case 'pointer_scroll':
      return { en: `Scroll the mouse wheel ${action.direction} by ${action.amount} at (${point(action.point)})`, zh: `在 (${point(action.point)}) 处向${DIRECTION_ZH[action.direction]}滚动鼠标滚轮 ${action.amount} 格` }
    case 'key_combo':
      return { en: `Press ${action.keys.join('+')}`, zh: `按下 ${action.keys.join('+')}` }
    case 'type_text': {
      const length = [...action.text].length
      return { en: `Type ${length} characters with the keyboard`, zh: `使用键盘输入 ${length} 个字符` }
    }
    case 'touch_tap':
      return { en: `Tap at (${point(action.point)})`, zh: `在 (${point(action.point)}) 处轻点` }
    case 'touch_swipe':
      return { en: `Swipe from (${point(action.from)}) to (${point(action.to)}) over ${action.durationMs} ms`, zh: `在 ${action.durationMs} 毫秒内从 (${point(action.from)}) 滑动到 (${point(action.to)})` }
    case 'touch_long_press':
      return { en: `Long-press at (${point(action.point)})`, zh: `在 (${point(action.point)}) 处长按` }
    case 'device_key':
      return { en: `Press the device ${action.key} key`, zh: `按下设备 ${action.key} 键` }
    case 'launch_app':
      return { en: `Launch the app ${action.packageName}`, zh: `启动应用 ${action.packageName}` }
    /* v8 ignore next -- DeviceAction is a closed union; this arm only makes adding a type a compile error. */
    default:
      return assertNever(action, 'DeviceAction')
  }
}

/**
 * Map an action to the channel it reaches the device through.
 * @param action - the action to classify.
 * @param target - the addressed target; a virtual display selects the mobile-virtual mode.
 * @returns the control mode recorded in the approval copy and audit trail.
 */
export function controlModeOf(action: DeviceAction, target: DeviceTarget): ControlMode {
  switch (action.type) {
    case 'invoke':
    case 'set_value':
    case 'toggle':
    case 'select':
    case 'expand_collapse':
    case 'scroll':
    case 'window_op':
      return 'background-semantic'
    case 'post_click':
      return 'background-message'
    case 'pointer_click':
    case 'pointer_drag':
    case 'pointer_scroll':
    case 'key_combo':
    case 'type_text':
      return 'foreground-input'
    case 'touch_tap':
    case 'touch_swipe':
    case 'touch_long_press':
    case 'device_key':
    case 'launch_app':
      return target.mobile?.isVirtualDisplay === true ? 'mobile-virtual' : 'mobile-primary'
    /* v8 ignore next -- DeviceAction is a closed union; this arm only makes adding a type a compile error. */
    default:
      return assertNever(action, 'DeviceAction')
  }
}

/**
 * Report whether a normalized application identifier matches one `risk.highRiskApps` entry.
 * Entries longer than three characters match by substring. Short entries such as `wt`, `qq`, or
 * `cmd` match only a dot-delimited segment that equals or ends with them, so `wt` never matches
 * `newtool` while `qq` still matches `com.tencent.mobileqq`.
 * @param identifier - normalized executable name or package name.
 * @param entry - normalized list entry.
 * @returns true when the identifier matches the entry.
 */
function highRiskAppMatches(identifier: string, entry: string): boolean {
  if (entry.length > 3) return identifier.includes(entry)
  return identifier.split('.').some(segment => segment === entry || segment.endsWith(entry))
}

function highRiskApp(target: DeviceTarget, config: DeviceControlConfig): string | undefined {
  const identifiers = [normalizeIdentifier(target.appIdentifier)]
  if (target.mobile !== undefined) identifiers.push(normalizeIdentifier(target.mobile.packageName))
  for (const identifier of identifiers) {
    const hit = config.risk.highRiskApps.find(app => highRiskAppMatches(identifier, app))
    if (hit !== undefined) return identifier
  }
  return undefined
}

function keywordHit(texts: readonly string[], config: DeviceControlConfig): string | undefined {
  const normalized = texts.map(text => normalizeIdentifier(text))
  const keywords = [...config.risk.highRiskKeywordsEn, ...config.risk.highRiskKeywordsZh]
  for (const text of normalized) {
    const hit = keywords.find(keyword => text.includes(keyword))
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * Evaluate one action's risk level, control mode, and bilingual approval copy.
 *
 * Rule table, first match wins; every match below `semantic-safe` yields `L2-high-risk`:
 *
 * | Order | Condition | Rule |
 * |---|---|---|
 * | 1 | `seamContinuity` is `external_drift_detected` | `external-drift` |
 * | 2 | `post_click` | `tier2-bounded-message` |
 * | 3 | `pointer_click`, `pointer_drag`, `pointer_scroll`, `key_combo`, `type_text` | `tier3-foreground-input` |
 * | 4 | `launch_app` | `mobile-launch-app` |
 * | 5 | `touch_tap`, `touch_swipe`, `touch_long_press` | `mobile-gesture-unverified` |
 * | 6 | `device_key` | `mobile-device-key` |
 * | 7 | `window_op` with `op: 'close'` | `window-close` |
 * | 8 | `invoke`, `set_value`, `toggle`, or `select` addresses a node or item missing from the snapshot | `unresolved-control` |
 * | 9 | The same actions address a password or sensitive control or item; typed values are redacted | `sensitive-control` |
 * | 10 | The same actions target a `risk.highRiskApps` application | `high-risk-app` |
 * | 11 | The same actions match a keyword in the control, an ancestor, the window title, or the typed value | `high-risk-keyword` |
 * | 12 | `risk.autoApproveLowRisk` is `false` | `manual-approval-policy` |
 * | 13 | `scroll`, `expand_collapse`, `window_op` other than `close`, and unmatched semantic actions | `semantic-safe` |
 *
 * Host code runs this evaluation; callers never supply an approval flag.
 * @param input - target, action, planned snapshot, continuity, and resolved settings.
 * @returns the level, rule, control mode, and four-part bilingual copy.
 */
export function evaluateActionRisk(input: EvaluateActionRiskInput): RiskEvaluation {
  const { target, action, snapshot, seamContinuity, config } = input
  const controlMode = controlModeOf(action, target)
  const resolve = (shortId: string | undefined): ResolvedControl | undefined => resolveControl(snapshot, shortId)
  let rule: RiskRuleId = 'semantic-safe'
  let level: RiskLevel = LOW
  let keyword: string | undefined
  let app: string | undefined

  if (seamContinuity === 'external_drift_detected') {
    rule = 'external-drift'
  } else if (action.type === 'post_click') {
    rule = 'tier2-bounded-message'
  } else if (action.type === 'pointer_click' || action.type === 'pointer_drag' || action.type === 'pointer_scroll'
    || action.type === 'key_combo' || action.type === 'type_text') {
    rule = 'tier3-foreground-input'
  } else if (action.type === 'launch_app') {
    rule = 'mobile-launch-app'
  } else if (action.type === 'touch_tap' || action.type === 'touch_swipe' || action.type === 'touch_long_press') {
    rule = 'mobile-gesture-unverified'
  } else if (action.type === 'device_key') {
    rule = 'mobile-device-key'
  } else if (action.type === 'window_op' && action.op === 'close') {
    rule = 'window-close'
  } else if (action.type === 'invoke' || action.type === 'set_value' || action.type === 'toggle' || action.type === 'select') {
    const control = resolveControl(snapshot, action.shortId)
    const item = action.type === 'select' && action.itemShortId !== undefined ? resolveControl(snapshot, action.itemShortId) : undefined
    if (control === undefined || (action.type === 'select' && action.itemShortId !== undefined && item === undefined)) {
      rule = 'unresolved-control'
    } else if (isSensitiveControl(control) || isSensitiveControl(item)) {
      rule = 'sensitive-control'
    } else {
      app = highRiskApp(target, config)
      const texts = [target.title, ...control.names, ...(item?.names ?? [])]
      if (action.type === 'set_value') texts.push(action.value)
      keyword = keywordHit(texts, config)
      if (app !== undefined) rule = 'high-risk-app'
      else if (keyword !== undefined) rule = 'high-risk-keyword'
    }
  }

  if (rule !== 'semantic-safe') {
    level = HIGH
  } else if (!config.risk.autoApproveLowRisk) {
    rule = 'manual-approval-policy'
    level = HIGH
  }

  const actionSummary = describeAction(action, target, resolve)
  const reason = RULE_COPY[rule]
  const reasonSummary: BilingualText = rule === 'high-risk-keyword' && keyword !== undefined
    ? { en: `${reason.en} Matched keyword: "${keyword}".`, zh: `${reason.zh} 命中关键词：“${keyword}”。` }
    : rule === 'high-risk-app' && app !== undefined
      ? { en: `${reason.en} Application: "${app}".`, zh: `${reason.zh} 应用：“${app}”。` }
      : reason
  const appSummary: BilingualText = {
    en: `App: ${target.displayAppName} — window "${target.title}" (${target.appIdentifier})`,
    zh: `应用：${target.displayAppName} — 窗口“${target.title}”（${target.appIdentifier}）`,
  }
  const controlModeSummary = CONTROL_MODE_COPY[controlMode]
  const parts = [appSummary, actionSummary, reasonSummary, controlModeSummary]
  const copy: HumanReadableApprovalCopy = {
    appSummary,
    actionSummary,
    reasonSummary,
    controlModeSummary,
    displayReason: {
      en: parts.map((part, index) => `${index + 1}. ${part.en}`).join('\n'),
      zh: parts.map((part, index) => `${index + 1}. ${part.zh}`).join('\n'),
    },
  }
  return { level, ruleId: rule, controlMode, copy }
}
