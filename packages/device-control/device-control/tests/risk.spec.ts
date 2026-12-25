import { describe, expect, it } from 'vitest'
import { resolveDeviceControlConfig, type DeviceControlConfig } from '../src/config.ts'
import { controlModeOf, describeAction, describeControl, evaluateActionRisk, resolveControl } from '../src/risk.ts'
import type { DeviceAction, DeviceTarget, SeamContinuity, UiTreeSnapshot } from '../src/types.ts'
import { node, snapshot, target } from './fixtures.ts'

const config = resolveDeviceControlConfig({})
interface EvaluateOptions {
  target?: DeviceTarget | undefined
  snapshot?: UiTreeSnapshot | undefined
  seamContinuity?: SeamContinuity | undefined
  config?: DeviceControlConfig | undefined
}

const evaluate = (action: DeviceAction, options: EvaluateOptions = {}) =>
  evaluateActionRisk({
    target: options.target ?? target(),
    action,
    snapshot: 'snapshot' in options ? options.snapshot : snapshot({ nodes: [node({ shortId: 'b1', name: 'Save', parentShortId: 'root' }), node({ shortId: 'root', role: 'window', name: 'Untitled - Notepad' })] }),
    seamContinuity: options.seamContinuity ?? 'aligned',
    config: options.config ?? config,
  })

describe('mandatory high-risk rules', () => {
  it('raises every action on external drift (anti-clickjacking)', () => {
    const risk = evaluate({ type: 'scroll', shortId: 'b1', direction: 'down', amount: 1 }, { seamContinuity: 'external_drift_detected' })
    expect(risk.level).toBe('L2-high-risk')
    expect(risk.ruleId).toBe('external-drift')
    expect(risk.controlMode).toBe('background-semantic')
    expect(risk.copy.displayReason.en).toContain('(rule: external-drift)')
  })

  it('raises bounded messages and foreground input', () => {
    expect(evaluate({ type: 'post_click', shortId: 'b1' })).toMatchObject({ level: 'L2-high-risk', ruleId: 'tier2-bounded-message', controlMode: 'background-message' })
    for (const action of [
      { type: 'pointer_click', point: [500, 500], button: 'left' },
      { type: 'pointer_drag', from: [1, 1], to: [2, 2], button: 'right' },
      { type: 'pointer_scroll', point: [1, 1], direction: 'up', amount: 3 },
      { type: 'key_combo', keys: ['ctrl', 's'] },
      { type: 'type_text', text: 'hello' },
    ] as const) {
      expect(evaluate(action)).toMatchObject({ level: 'L2-high-risk', ruleId: 'tier3-foreground-input', controlMode: 'foreground-input' })
    }
  })

  it('raises reserved mobile actions and picks the mobile control mode', () => {
    const mobile = target({ kind: 'android', appIdentifier: 'launcher', mobile: { packageName: 'com.example.app', displayId: 2, isVirtualDisplay: true, screenLocked: false } })
    expect(evaluate({ type: 'launch_app', packageName: 'com.example.app' })).toMatchObject({ level: 'L2-high-risk', ruleId: 'mobile-launch-app', controlMode: 'mobile-primary' })
    for (const action of [
      { type: 'touch_tap', point: [1, 1] },
      { type: 'touch_swipe', from: [1, 1], to: [2, 2], durationMs: 200 },
      { type: 'touch_long_press', point: [1, 1] },
    ] as const) {
      expect(evaluate(action)).toMatchObject({ level: 'L2-high-risk', ruleId: 'mobile-gesture-unverified' })
    }
    expect(evaluate({ type: 'device_key', key: 'back' }, { target: mobile })).toMatchObject({ level: 'L2-high-risk', ruleId: 'mobile-device-key', controlMode: 'mobile-virtual' })
  })

  it('raises window close but not other window operations', () => {
    expect(evaluate({ type: 'window_op', op: 'close' })).toMatchObject({ level: 'L2-high-risk', ruleId: 'window-close' })
    for (const op of ['focus', 'minimize', 'maximize', 'restore'] as const) {
      expect(evaluate({ type: 'window_op', op })).toMatchObject({ level: 'L1-low-risk', ruleId: 'semantic-safe' })
    }
  })

  it('raises actions whose control or selected item is missing from the snapshot', () => {
    for (const action of [
      { type: 'invoke', shortId: 'missing' },
      { type: 'toggle', shortId: 'missing' },
      { type: 'set_value', shortId: 'missing', value: 'x' },
      { type: 'select', shortId: 'b1', itemShortId: 'missing' },
    ] as const) {
      expect(evaluate(action)).toMatchObject({ level: 'L2-high-risk', ruleId: 'unresolved-control' })
    }
    expect(evaluate({ type: 'invoke', shortId: 'b1' }, { snapshot: undefined })).toMatchObject({ ruleId: 'unresolved-control' })
    expect(evaluate({ type: 'select', shortId: 'b1' })).toMatchObject({ level: 'L1-low-risk' })
  })

  it('raises semantic actions on password or sensitive controls and redacts the typed value', () => {
    const vault = snapshot({
      nodes: [
        node({ shortId: 'pwd', role: 'input', name: 'Password', password: true }),
        node({ shortId: 'ssn', role: 'input', name: 'Social security number', sensitive: true }),
        node({ shortId: 'list', role: 'list', name: 'Accounts' }),
        node({ shortId: 'item', role: 'listitem', name: 'Checking 1234', sensitive: true, parentShortId: 'list' }),
      ],
    })
    const risk = evaluate({ type: 'set_value', shortId: 'pwd', value: 'hunter2' }, { snapshot: vault })
    expect(risk).toMatchObject({ level: 'L2-high-risk', ruleId: 'sensitive-control', controlMode: 'background-semantic' })
    expect(risk.copy.actionSummary).toEqual({ en: 'Enter [redacted secret] into the input "Password"', zh: '在输入框“Password”中输入【已脱敏内容】' })
    expect(risk.copy.displayReason.en).not.toContain('hunter2')
    expect(risk.copy.displayReason.zh).not.toContain('hunter2')
    expect(risk.copy.reasonSummary.en).toContain('(rule: sensitive-control)')
    expect(risk.copy.reasonSummary.zh).toContain('（规则：sensitive-control）')
    expect(evaluate({ type: 'invoke', shortId: 'ssn' }, { snapshot: vault }).ruleId).toBe('sensitive-control')
    expect(evaluate({ type: 'toggle', shortId: 'pwd' }, { snapshot: vault }).ruleId).toBe('sensitive-control')
    expect(evaluate({ type: 'select', shortId: 'list', itemShortId: 'item' }, { snapshot: vault }).ruleId).toBe('sensitive-control')
    expect(evaluate({ type: 'select', shortId: 'list' }, { snapshot: vault })).toMatchObject({ level: 'L1-low-risk', ruleId: 'semantic-safe' })
    // The sensitive-control rule wins over the application and keyword rules.
    const chrome = target({ appIdentifier: 'chrome.exe' })
    expect(evaluate({ type: 'invoke', shortId: 'pwd' }, { snapshot: vault, target: chrome }).ruleId).toBe('sensitive-control')
    expect(evaluate({ type: 'invoke', shortId: 'pwd' }, { snapshot: vault, target: target({ title: 'Checkout' }) }).ruleId).toBe('sensitive-control')
  })

  it('matches short high-risk app entries only as a whole identifier or dot segment', () => {
    const riskFor = (appIdentifier: string) => evaluate({ type: 'invoke', shortId: 'b1' }, { target: target({ appIdentifier }) })
    expect(riskFor('wt.exe')).toMatchObject({ ruleId: 'high-risk-app' })
    expect(riskFor('cmd.exe')).toMatchObject({ ruleId: 'high-risk-app' })
    expect(riskFor('WindowsTerminalPreview.exe')).toMatchObject({ ruleId: 'high-risk-app' })
    expect(riskFor('newtool.exe')).toMatchObject({ level: 'L1-low-risk', ruleId: 'semantic-safe' })
    expect(riskFor('cmdhelper.exe')).toMatchObject({ level: 'L1-low-risk', ruleId: 'semantic-safe' })
    const mobile = target({
      kind: 'android',
      appIdentifier: 'launcher',
      mobile: { packageName: 'com.tencent.mobileqq', displayId: 0, isVirtualDisplay: false, screenLocked: false },
    })
    expect(evaluate({ type: 'invoke', shortId: 'b1' }, { target: mobile })).toMatchObject({ ruleId: 'high-risk-app' })
  })

  it('raises semantic actions on high-risk applications before keyword matching', () => {
    const browser = target({ appIdentifier: 'chrome.exe', displayAppName: 'Chrome' })
    const risk = evaluate({ type: 'invoke', shortId: 'b1' }, { target: browser })
    expect(risk).toMatchObject({ level: 'L2-high-risk', ruleId: 'high-risk-app' })
    expect(risk.copy.reasonSummary.en).toContain('Application: "chrome".')
    expect(risk.copy.reasonSummary.zh).toContain('应用：“chrome”。')
    const mobile = target({ kind: 'ios', appIdentifier: 'springboard', mobile: { packageName: 'com.whatsapp', displayId: 0, isVirtualDisplay: false, screenLocked: false } })
    expect(evaluate({ type: 'set_value', shortId: 'b1', value: 'hi' }, { target: mobile })).toMatchObject({ ruleId: 'high-risk-app' })
  })

  it('raises semantic actions whose control, ancestor, title, or value matches a keyword', () => {
    const pay = snapshot({ nodes: [node({ shortId: 'b1', name: 'Confirm', parentShortId: 'dlg' }), node({ shortId: 'dlg', role: 'dialog', name: 'Pay now' })] })
    const risk = evaluate({ type: 'invoke', shortId: 'b1' }, { snapshot: pay })
    expect(risk).toMatchObject({ level: 'L2-high-risk', ruleId: 'high-risk-keyword' })
    expect(risk.copy.reasonSummary.en).toContain('Matched keyword: "pay".')
    expect(risk.copy.reasonSummary.zh).toContain('命中关键词：“pay”。')
    expect(evaluate({ type: 'toggle', shortId: 'b1' }, { snapshot: pay })).toMatchObject({ ruleId: 'high-risk-keyword' })
    expect(evaluate({ type: 'select', shortId: 'b1', itemShortId: 'dlg' }, { snapshot: pay })).toMatchObject({ ruleId: 'high-risk-keyword' })
    expect(evaluate({ type: 'set_value', shortId: 'b1', value: '删除全部' })).toMatchObject({ ruleId: 'high-risk-keyword' })
    expect(evaluate({ type: 'invoke', shortId: 'b1' }, { target: target({ title: 'Checkout - Shop' }) })).toMatchObject({ ruleId: 'high-risk-keyword' })
    expect(evaluate({ type: 'invoke', shortId: 'b1' })).toMatchObject({ level: 'L1-low-risk', ruleId: 'semantic-safe' })
  })

  it('raises every action when automatic approval is disabled', () => {
    const manual = resolveDeviceControlConfig({ risk: { autoApproveLowRisk: false } })
    expect(evaluate({ type: 'scroll', shortId: 'b1', direction: 'down', amount: 1 }, { config: manual })).toMatchObject({ level: 'L2-high-risk', ruleId: 'manual-approval-policy' })
    expect(evaluate({ type: 'expand_collapse', shortId: 'b1' })).toMatchObject({ level: 'L1-low-risk', ruleId: 'semantic-safe' })
  })
})

describe('human-readable copy', () => {
  it('states the target app and window, the action, the rule, and the control mode in both languages', () => {
    const risk = evaluate({ type: 'type_text', text: 'hello' })
    expect(risk.copy.appSummary).toEqual({ en: 'App: Notepad — window "Untitled - Notepad" (notepad.exe)', zh: '应用：Notepad — 窗口“Untitled - Notepad”（notepad.exe）' })
    expect(risk.copy.displayReason.en.split('\n')).toHaveLength(4)
    expect(risk.copy.displayReason.zh.split('\n')).toHaveLength(4)
    expect(risk.copy.displayReason.en).toContain('2. Type 5 characters with the keyboard')
    expect(risk.copy.displayReason.en).not.toContain('hello')
    expect(risk.copy.displayReason.zh).toContain('2. 使用键盘输入 5 个字符')
    expect(risk.copy.displayReason.zh).not.toContain('hello')
    expect(risk.copy.displayReason.en).toContain('4. Foreground takeover with the physical mouse or keyboard')
    expect(risk.copy.displayReason.zh).toContain('4. 前台接管物理鼠标或键盘')
    expect(risk.copy.controlModeSummary).toEqual({ en: 'Foreground takeover with the physical mouse or keyboard; press Esc twice to stop (hardware kill switch).', zh: '前台接管物理鼠标或键盘；连按两次 Esc 紧急停止（硬件急停）。' })
  })

  it('never describes a control by its identifier alone', () => {
    expect(describeControl(node({ shortId: 'x', name: 'Save' }))).toEqual({ en: 'button "Save"', zh: '按钮“Save”' })
    expect(describeControl(node({ shortId: 'x', role: 'input', name: '', automationId: 'filePicker' }))).toEqual({ en: 'input "filePicker"', zh: '输入框“filePicker”' })
    expect(describeControl(node({ shortId: 'x', role: 'checkbox', name: ' ', automationId: '' }))).toEqual({ en: 'unnamed checkbox', zh: '未命名的复选框' })
  })

  it('describes every action type', () => {
    const tree = snapshot({ nodes: [node({ shortId: 'b1', name: 'Save' }), node({ shortId: 'i1', role: 'input', name: 'Search' }), node({ shortId: 'l1', role: 'list', name: 'Files' }), node({ shortId: 'li1', role: 'listitem', name: 'a.txt', parentShortId: 'l1' }), node({ shortId: 'grp', role: 'custom', name: '' })] })
    const resolve = (shortId: string | undefined) => resolveControl(tree, shortId)
    const describe = (action: DeviceAction) => describeAction(action, target(), resolve)
    expect(describe({ type: 'invoke', shortId: 'b1' })).toEqual({ en: 'Activate the button "Save"', zh: '激活按钮“Save”' })
    expect(describe({ type: 'set_value', shortId: 'i1', value: 'x' }).en).toBe('Enter "x" into the input "Search"')
    expect(describe({ type: 'toggle', shortId: 'b1' }).zh).toBe('切换按钮“Save”')
    expect(describe({ type: 'select', shortId: 'l1' }).en).toBe('Select the list "Files"')
    expect(describe({ type: 'select', shortId: 'l1', itemShortId: 'li1' }).en).toBe('Select the list item "a.txt" in the list "Files"')
    expect(describe({ type: 'expand_collapse', shortId: 'l1' }).en).toBe('Expand or collapse the list "Files"')
    expect(describe({ type: 'scroll', shortId: 'l1', direction: 'left', amount: 3 })).toEqual({ en: 'Scroll the list "Files" left by 3 units', zh: '将列表“Files”向左滚动 3 个单位' })
    expect(describe({ type: 'window_op', op: 'minimize' })).toEqual({ en: 'Minimize the window "Untitled - Notepad"', zh: '最小化窗口“Untitled - Notepad”' })
    expect(describe({ type: 'window_op', op: 'maximize' }).en).toBe('Maximize the window "Untitled - Notepad"')
    expect(describe({ type: 'window_op', op: 'restore' }).en).toBe('Restore the window "Untitled - Notepad"')
    expect(describe({ type: 'window_op', op: 'focus' }).en).toBe('Bring to front the window "Untitled - Notepad"')
    expect(describe({ type: 'window_op', op: 'close' }).zh).toBe('关闭窗口“Untitled - Notepad”')
    expect(describe({ type: 'post_click', shortId: 'b1' }).en).toBe('Send a click message to the button "Save"')
    expect(describe({ type: 'pointer_click', point: [1, 2], button: 'left' }).en).toBe('Click at (1, 2) with the left mouse button')
    expect(describe({ type: 'pointer_drag', from: [1, 2], to: [3, 4], button: 'middle' }).zh).toBe('按住中键鼠标从 (1, 2) 拖动到 (3, 4)')
    expect(describe({ type: 'pointer_scroll', point: [1, 2], direction: 'down', amount: 2 }).en).toBe('Scroll the mouse wheel down by 2 at (1, 2)')
    expect(describe({ type: 'key_combo', keys: ['ctrl', 'shift', 'n'] }).en).toBe('Press ctrl+shift+n')
    expect(describe({ type: 'type_text', text: 'hi' }).zh).toBe('使用键盘输入 2 个字符')
    expect(describe({ type: 'touch_tap', point: [5, 6] }).en).toBe('Tap at (5, 6)')
    expect(describe({ type: 'touch_swipe', from: [5, 6], to: [7, 8], durationMs: 300 }).en).toBe('Swipe from (5, 6) to (7, 8) over 300 ms')
    expect(describe({ type: 'touch_long_press', point: [5, 6] }).en).toBe('Long-press at (5, 6)')
    expect(describe({ type: 'device_key', key: 'home' }).en).toBe('Press the device home key')
    expect(describe({ type: 'launch_app', packageName: 'com.example.app' }).zh).toBe('启动应用 com.example.app')
  })

  it('labels an unresolved control by a numbered placeholder in both languages', () => {
    const resolve = () => undefined
    expect(describeAction({ type: 'invoke', shortId: 'b9' }, target(), resolve)).toEqual({ en: 'Activate the control #b9', zh: '激活控件 #b9' })
    expect(describeAction({ type: 'select', shortId: 'l1', itemShortId: 'x' }, target(), resolve).en).toBe('Select the control #x in the control #l1')
  })
})

describe('resolveControl and controlModeOf', () => {
  it('walks ancestors to the root and stops at a missing or cyclic parent', () => {
    const tree = snapshot({ nodes: [node({ shortId: 'a', name: 'A', parentShortId: 'b' }), node({ shortId: 'b', name: 'B', parentShortId: 'missing' })] })
    expect(resolveControl(tree, 'a')).toEqual({ node: tree.nodes[0], names: ['A', 'B'] })
    expect(resolveControl(tree, 'missing')).toBeUndefined()
    expect(resolveControl(undefined, 'a')).toBeUndefined()
    const cycle = snapshot({ nodes: [node({ shortId: 'a', name: 'A', parentShortId: 'b' }), node({ shortId: 'b', name: 'B', parentShortId: 'a' })] })
    expect(resolveControl(cycle, 'a')?.names).toEqual(['A', 'B', 'A', 'B'])
  })

  it('maps every action family to its control mode', () => {
    for (const action of [{ type: 'invoke', shortId: 'x' }, { type: 'set_value', shortId: 'x', value: 'v' }, { type: 'toggle', shortId: 'x' }, { type: 'select', shortId: 'x' }, { type: 'expand_collapse', shortId: 'x' }, { type: 'scroll', shortId: 'x', direction: 'up', amount: 1 }, { type: 'window_op', op: 'close' }] as const) {
      expect(controlModeOf(action, target())).toBe('background-semantic')
    }
    expect(controlModeOf({ type: 'post_click', shortId: 'x' }, target())).toBe('background-message')
    expect(controlModeOf({ type: 'key_combo', keys: [] }, target())).toBe('foreground-input')
    expect(controlModeOf({ type: 'device_key', key: 'back' }, target())).toBe('mobile-primary')
  })
})
