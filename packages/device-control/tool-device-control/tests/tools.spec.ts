import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import DeviceControlService, {
  DeviceId,
  SegmentId,
  SnapshotId,
  TargetId,
  type DeviceAction,
  type DeviceProvider,
  type DeviceTarget,
  type UiTreeSnapshot,
  type VisualObservation,
} from '@deepseek-ai/dsh-device-control'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, vi } from 'vitest'
import * as ToolDeviceControl from '../src/index.ts'
import { parseDeviceAction } from '../src/index.ts'

const DEVICE = DeviceId('win32:local')
const TARGET_ID = TargetId('101')
const BLOCKED_ID = TargetId('202')

const TARGET: DeviceTarget = {
  deviceId: DEVICE,
  targetId: TARGET_ID,
  kind: 'windows-desktop',
  title: 'Untitled - Notepad',
  appIdentifier: 'notepad.exe',
  displayAppName: 'Notepad',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  dpiScale: 1,
  foreground: true,
}

const WIN32_TARGET_ID = TargetId('102')
const WIN32_TARGET: DeviceTarget = {
  ...TARGET,
  targetId: WIN32_TARGET_ID,
  win32: { windowHandle: '102', processId: 42, windowClass: 'Notepad', integrityLevel: 'medium', aumid: 'Microsoft.WindowsNotepad' },
}
const WIN32_NO_AUMID: DeviceTarget = {
  ...TARGET,
  targetId: TargetId('103'),
  win32: { windowHandle: '103', processId: 43, windowClass: 'Calc', integrityLevel: 'medium' },
}
const MOBILE_TARGET: DeviceTarget = {
  ...TARGET,
  targetId: TargetId('104'),
  kind: 'android',
  mobile: { packageName: 'com.example.notes', activityName: 'MainActivity', displayId: 2, isVirtualDisplay: true, screenLocked: false },
}
const MOBILE_NO_ACT: DeviceTarget = {
  ...TARGET,
  targetId: TargetId('105'),
  kind: 'android',
  mobile: { packageName: 'com.example.reader', displayId: 0, isVirtualDisplay: false, screenLocked: false },
}

const BLOCKED_TARGET: DeviceTarget = {
  ...TARGET,
  targetId: BLOCKED_ID,
  appIdentifier: 'keepassxc.exe',
  displayAppName: 'KeePassXC',
  title: 'Vault',
}

function makeSnapshot(id: string, name = 'Save'): UiTreeSnapshot {
  return {
    snapshotId: SnapshotId(id),
    target: TARGET,
    capturedAtMs: 1,
    seamContinuity: 'aligned',
    truncated: false,
    nodes: [
      {
        shortId: '1', role: 'window', name: 'Root', automationId: '', enabled: true, offscreen: false,
        password: false, sensitive: false, normBox: [0, 0, 1000, 1000], physicalBox: { x: 0, y: 0, width: 800, height: 600 },
        patterns: ['window'], state: '', source: 'uia',
      },
      {
        shortId: '2', parentShortId: '1', role: 'button', name, automationId: 'save', enabled: true, offscreen: false,
        password: false, sensitive: false, normBox: [10, 10, 100, 40], physicalBox: { x: 8, y: 6, width: 80, height: 24 },
        patterns: ['invoke'], state: '', source: 'uia',
      },
    ],
  }
}

function makeAgent(provider?: string, model?: string): Agent {
  const stub = {
    id: brandString('agent-1'),
    options: { provider, model },
    session: {
      requestHeader: () => provider === undefined ? undefined : { config: { provider, model } },
    },
  }
  return stub as Agent
}

function execCtx(name: string, agent?: Agent): ToolRunContext {
  const callId = brandString<ToolCallId>('call-1')
  return {
    name,
    callId,
    rootCallId: callId,
    token: Symbol('tok-1') as ToolExecutionToken,
    arguments: {},
    signal: new AbortController().signal,
    deferContext: () => {},
    concludeTurn: () => {},
    ...(agent === undefined ? {} : { agent }),
  }
}

async function setup(options: {
  modalities?: string[]
  includeLlm?: boolean
  approvalOutcome?: 'allowed-once' | 'rejected'
  visual?: VisualObservation
  postName?: string
  enableMutations?: boolean
} = {}) {
  const ctx = new Context()
  const registered = new Map<string, ToolDefinition>()
  ctx.provide('tools')
  ctx.set('tools', {
    register: (tool: ToolDefinition) => {
      registered.set(tool.name, tool)
      return () => { registered.delete(tool.name) }
    },
    get: (name: string) => registered.get(name),
    getAll: () => [...registered.values()],
  } as never)
  await ctx.plugin(DeviceControlService, { enableMutations: options.enableMutations ?? true })
  if (options.approvalOutcome !== undefined) {
    const outcome = options.approvalOutcome
    ctx.provide('approval')
    ctx.set('approval', {
      request: vi.fn(async () => outcome),
    } as Partial<ApprovalService> as ApprovalService)
  }
  if (options.includeLlm !== false) {
    ctx.provide('llm')
    ctx.set('llm', {
      resolveModelInfo: vi.fn(async () => ({
        inputModalities: options.modalities ?? ['text', 'image'],
      })),
    } as never)
  }
  let snapSeq = 0
  const provider: DeviceProvider = {
    deviceId: DEVICE,
    displayName: 'Windows 11 desktop',
    capabilities: {
      supportsBackgroundSemantics: true,
      supportsBoundedMessageFallback: true,
      supportsPointerFallback: true,
      supportsHardwareKillSwitch: true,
      supportsOverlayPreview: false,
      supportsMultiFrameBurst: true,
      supportsLocalOcr: false,
      supportsVirtualDisplay: false,
      supportsTouchGestures: false,
    },
    listTargets: async () => [TARGET, WIN32_TARGET, WIN32_NO_AUMID, MOBILE_TARGET, MOBILE_NO_ACT, BLOCKED_TARGET],
    inspectTree: async () => makeSnapshot(`snap-${++snapSeq}`),
    capture: async () => ({
      target: TARGET,
      attachment: {
        attachmentId: brandString<AttachmentId>('img-cap'),
        mediaType: 'image/png',
        bytes: 42,
        width: 800,
        height: 600,
        name: 'device-capture.png',
        originalDimensions: { width: 800, height: 600 },
      },
      capturedAtMs: 123,
      width: 800,
      height: 600,
      maskedRects: [],
    }),
    act: async () => ({
      detail: 'Invoked Save',
      postSnapshot: makeSnapshot(`snap-${++snapSeq}`, options.postName ?? 'Saved'),
      visual: options.visual ?? {
        segments: [
          {
            segmentId: SegmentId('seg-1'),
            layout: 'anchor_with_roi_strip',
            dirtyPct: 30,
            dirtyBoxes: [{ x: 0, y: 0, width: 100, height: 100 }],
            attachment: {
              attachmentId: brandString<AttachmentId>('img-burst'),
              mediaType: 'image/png',
              bytes: 100,
              width: 800,
              height: 600,
            },
          },
        ],
        quiet: true,
        observedMs: 50,
      },
    }),
    observeShadow: async () => ({ target: TARGET, observedAtMs: 1, seamContinuity: 'aligned', dirtyPct: 0, summary: 'ok' }),
  }
  ctx.deviceControl.registerProvider(provider)
  await ctx.plugin(ToolDeviceControl)
  const getTool = (name: string) => {
    const tool = ctx.tools.get(name)
    if (tool === undefined) throw new Error(`Missing tool ${name}`)
    return tool
  }
  return { ctx, getTool }
}

describe('tool-device-control', () => {
  it('registers all 4 tools with generic presentCall cards and enforces privacy in device_list', async () => {
    const { getTool } = await setup()
    const listTool = getTool('device_list')
    expect(listTool.presentCall?.({})).toMatchObject({ card: 'generic', kind: 'read' })
    const devices = await listTool.execute({}, execCtx('device_list')) as Record<string, JsonValue>
    expect(devices).toMatchObject({ devices: [{ deviceId: DEVICE }] })
    expect(listTool.output?.render?.({}, devices)).toEqual([{ type: 'text', text: JSON.stringify(devices) }])

    const targets = await listTool.execute({ deviceId: DEVICE }, execCtx('device_list')) as { deviceId: string; targets: Record<string, JsonValue>[] }
    expect(targets).toMatchObject({ deviceId: DEVICE })
    expect(targets.targets).toHaveLength(5)
    expect(targets.targets[1]).toMatchObject({ targetId: WIN32_TARGET_ID, win32: { aumid: 'Microsoft.WindowsNotepad' } })
    expect(targets.targets[3]).toMatchObject({ mobile: { activityName: 'MainActivity' } })
    await expect(listTool.execute({ deviceId: '   ' }, execCtx('device_list'))).rejects.toThrow(/deviceId/)
  })

  it('inspects targets, renders XML, and gates device_capture on model image modality', async () => {
    const { getTool } = await setup()
    const agent = makeAgent('deepseek', 'vision')
    const inspectTool = getTool('device_inspect')
    expect(inspectTool.presentCall?.({ deviceId: DEVICE, targetId: TARGET_ID })).toMatchObject({ card: 'generic', kind: 'read' })
    const inspected = await inspectTool.execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', agent)) as Record<string, JsonValue>
    expect(inspectTool.output?.render?.({}, inspected)).toEqual([{ type: 'text', text: inspected.xml }])
    expect(inspectTool.output?.presentationMeta?.({}, inspected)).toMatchObject({
      deviceId: DEVICE, targetId: TARGET_ID, displayAppName: 'Notepad', title: 'Untitled - Notepad', seamContinuity: 'aligned', nodeCount: 2, truncated: false,
    })
    expect(inspectTool.output?.presentationMeta?.({}, { ...inspected, target: {} })).toMatchObject({
      displayAppName: '', title: '',
    })

    const captureTool = getTool('device_capture')
    expect(captureTool.presentCall?.({ deviceId: DEVICE, targetId: TARGET_ID })).toMatchObject({ card: 'generic', kind: 'read' })
    const captured = await captureTool.execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_capture', agent)) as Record<string, JsonValue>
    const rendered = captureTool.output?.render?.({}, captured)
    expect(rendered).toHaveLength(2)
    expect(rendered?.[1]).toMatchObject({ type: 'image' })
    expect(captureTool.output?.presentationMeta?.({}, captured)).toMatchObject({
      deviceId: DEVICE, targetId: TARGET_ID, width: 800, height: 600, maskedCount: 0,
    })

    const noRouteAgent = makeAgent(undefined, undefined)
    await expect(captureTool.execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_capture', noRouteAgent)))
      .rejects.toThrow(/model route/)
    await expect(inspectTool.execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', undefined)))
      .rejects.toThrow(/requires a calling agent/)

    const textOnly = await setup({ modalities: ['text'] })
    await expect(textOnly.getTool('device_capture').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_capture', agent)))
      .rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED_ACTION' })

    const noLlm = await setup({ includeLlm: false })
    await expect(noLlm.getTool('device_capture').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_capture', agent)))
      .rejects.toMatchObject({ code: 'DEVICE_UNSUPPORTED_ACTION' })

    await expect(getTool('device_capture').execute({ deviceId: DEVICE, targetId: BLOCKED_ID }, execCtx('device_capture', agent)))
      .rejects.toMatchObject({ code: 'DEVICE_PRIVACY_BLOCKED' })
  })

  it('executes device_act with L0 (0 images) and L1-L3 (with images), baseline checks, and approval gating', async () => {
    const l0 = await setup({
      visual: { segments: [], quiet: true, observedMs: 10 },
    })
    const agent = makeAgent('deepseek', 'vision')
    const actTool = l0.getTool('device_act')
    expect(actTool.presentCall?.({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: 'snap-1', action: { type: 'invoke', shortId: '2' },
    })).toMatchObject({ card: 'generic' })

    await expect(actTool.execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: 'snap-1', action: { type: 'invoke', shortId: '2' },
    }, execCtx('device_act', agent))).rejects.toMatchObject({ code: 'DEVICE_STALE_SNAPSHOT' })

    const inspected = await l0.getTool('device_inspect').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', agent)) as { snapshotId: string }
    const l0Res = await actTool.execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: inspected.snapshotId,
      action: { type: 'invoke', shortId: '2' }, steeringEpoch: 0, visual: 'auto', som: true,
    }, execCtx('device_act', agent)) as { tier: string; snapshotId: string }
    expect(l0Res.tier).toBe('L0')
    expect(actTool.output?.render?.({}, l0Res)).toHaveLength(1)
    expect(actTool.output?.presentationMeta?.({}, l0Res)).toMatchObject({ tier: 'L0', imageCount: 0 })

    const l3Res = await actTool.execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: l0Res.snapshotId,
      action: { type: 'invoke', shortId: '2' }, visual: 'full', som: false,
    }, execCtx('device_act', agent)) as { tier: string }
    expect(l3Res.tier).toBe('L3')

    const l1 = await setup({ approvalOutcome: 'rejected' })
    const ins1 = await l1.getTool('device_inspect').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', agent)) as { snapshotId: string }
    await expect(l1.getTool('device_act').execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: ins1.snapshotId,
      action: { type: 'pointer_click', point: [10, 20], button: 'left' },
    }, execCtx('device_act', agent))).rejects.toMatchObject({ code: 'DEVICE_APPROVAL_REJECTED' })

    const l1Ok = await setup({ approvalOutcome: 'allowed-once' })
    const insOk = await l1Ok.getTool('device_inspect').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', agent)) as { snapshotId: string }
    const resOk = await l1Ok.getTool('device_act').execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: insOk.snapshotId,
      action: { type: 'pointer_click', point: [10, 20], button: 'left' },
    }, execCtx('device_act', agent)) as { tier: string }
    expect(resOk.tier).toBe('L1')
    expect(l1Ok.getTool('device_act').output?.render?.({}, resOk)).toHaveLength(2)
    expect(l1Ok.getTool('device_act').output?.presentationMeta?.({}, resOk)).toMatchObject({ tier: 'L1', imageCount: 1 })

    const textOnlyAct = await setup({ modalities: ['text'], approvalOutcome: 'allowed-once' })
    const insText = await textOnlyAct.getTool('device_inspect').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', agent)) as { snapshotId: string }
    const resText = await textOnlyAct.getTool('device_act').execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: insText.snapshotId,
      action: { type: 'pointer_click', point: [10, 20], button: 'left' },
    }, execCtx('device_act', agent)) as { tier: string; attachments: unknown[] }
    expect(resText.tier).toBe('L1')
    expect(resText.attachments).toEqual([])
    expect(textOnlyAct.getTool('device_act').output?.render?.({}, resText)).toHaveLength(1)

    const noLlmAct = await setup({ includeLlm: false, approvalOutcome: 'allowed-once' })
    const insNoLlm = await noLlmAct.getTool('device_inspect').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', agent)) as { snapshotId: string }
    const resNoLlm = await noLlmAct.getTool('device_act').execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: insNoLlm.snapshotId,
      action: { type: 'pointer_click', point: [10, 20], button: 'left' },
    }, execCtx('device_act', agent)) as { attachments: unknown[] }
    expect(resNoLlm.attachments).toEqual([])

    const noRouteAct = await setup({ approvalOutcome: 'allowed-once' })
    const noRouteAgent = makeAgent(undefined, undefined)
    const insNoRoute = await noRouteAct.getTool('device_inspect').execute({ deviceId: DEVICE, targetId: TARGET_ID }, execCtx('device_inspect', noRouteAgent)) as { snapshotId: string }
    const resNoRoute = await noRouteAct.getTool('device_act').execute({
      deviceId: DEVICE, targetId: TARGET_ID, snapshotId: insNoRoute.snapshotId,
      action: { type: 'pointer_click', point: [10, 20], button: 'left' },
    }, execCtx('device_act', noRouteAgent)) as { attachments: unknown[] }
    expect(resNoRoute.attachments).toEqual([])
  })

  it('validates all 18 DeviceAction variants and rejects invalid payloads', () => {
    const valid: DeviceAction[] = [
      { type: 'invoke', shortId: '1' },
      { type: 'set_value', shortId: '1', value: 'hi' },
      { type: 'toggle', shortId: '1' },
      { type: 'select', shortId: '1' },
      { type: 'select', shortId: '1', itemShortId: '2' },
      { type: 'expand_collapse', shortId: '1' },
      { type: 'scroll', shortId: '1', direction: 'down', amount: 2 },
      { type: 'window_op', op: 'close' },
      { type: 'post_click', shortId: '1' },
      { type: 'pointer_click', point: [0, 1000], button: 'right' },
      { type: 'pointer_drag', from: [0, 0], to: [10, 10], button: 'middle' },
      { type: 'pointer_scroll', point: [50, 50], direction: 'left', amount: 1 },
      { type: 'key_combo', keys: ['ctrl', 'c'] },
      { type: 'type_text', text: 'abc' },
      { type: 'touch_tap', point: [1, 2] },
      { type: 'touch_swipe', from: [1, 2], to: [3, 4], durationMs: 200 },
      { type: 'touch_long_press', point: [1, 2] },
      { type: 'device_key', key: 'home' },
      { type: 'launch_app', packageName: 'com.example' },
    ]
    for (const action of valid) {
      const payload = Object.fromEntries(Object.entries(action)) as Readonly<Record<string, JsonValue>>
      expect(parseDeviceAction(payload)).toEqual(action)
    }

    expect(() => parseDeviceAction({})).toThrow(/action\.type/)
    expect(() => parseDeviceAction({ type: 'unknown' })).toThrow(/Unsupported/)
    expect(() => parseDeviceAction({ type: 'invoke', shortId: '  ' })).toThrow(/shortId/)
    expect(() => parseDeviceAction({ type: 'set_value', shortId: '1', value: 'a\0b' })).toThrow(/value/)
    expect(() => parseDeviceAction({ type: 'scroll', shortId: '1', direction: 'diag', amount: 1 })).toThrow(/direction/)
    expect(() => parseDeviceAction({ type: 'scroll', shortId: '1', direction: 'up', amount: 0 })).toThrow(/amount/)
    expect(() => parseDeviceAction({ type: 'window_op', op: 'spin' })).toThrow(/op/)
    expect(() => parseDeviceAction({ type: 'pointer_click', point: [10], button: 'left' })).toThrow(/point/)
    expect(() => parseDeviceAction({ type: 'pointer_click', point: [1001, 0], button: 'left' })).toThrow(/0\.\.1000/)
    expect(() => parseDeviceAction({ type: 'pointer_click', point: [0, 0], button: 'extra' })).toThrow(/button/)
    expect(() => parseDeviceAction({ type: 'key_combo', keys: [] })).toThrow(/keys/)
  })
})
