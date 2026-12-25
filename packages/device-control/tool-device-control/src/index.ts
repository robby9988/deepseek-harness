/**
 * Model-facing tool consumer (`@deepseek-ai/dsh-tool-device-control`) registering four compact,
 * prefix-stable tools (`device_list`, `device_inspect`, `device_capture`, `device_act`) over
 * `ctx.deviceControl`.
 * @module @deepseek-ai/dsh-tool-device-control
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  DeviceControlError,
  DeviceId,
  SnapshotId,
  TargetId,
  type DeviceAction,
  type DeviceActionAuditRecord,
  type DeviceSummary,
  type DeviceTarget,
  type NormPoint,
  type PointerButton,
  type UiTreeSnapshot,
} from '@deepseek-ai/dsh-device-control'
import type {} from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Loader name for the device-control tool plugin. */
export const name = 'tool-device-control'
/** Required services: tool registry and device-control gateway. */
export const inject = ['tools', 'deviceControl']

interface BaselineEntry {
  readonly snapshotId: SnapshotId
  readonly target: DeviceTarget
  readonly snapshot: UiTreeSnapshot
}

const IMAGE_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
} as const

const NORM_POINT_SCHEMA = {
  type: 'array',
  items: { type: 'integer' },
} as const

const ACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: {
      type: 'string',
      required: true,
      enum: [
        'invoke', 'set_value', 'toggle', 'select', 'expand_collapse', 'scroll', 'window_op',
        'post_click', 'pointer_click', 'pointer_drag', 'pointer_scroll', 'key_combo', 'type_text',
        'touch_tap', 'touch_swipe', 'touch_long_press', 'device_key', 'launch_app',
      ],
    },
    shortId: { type: 'string' },
    itemShortId: { type: 'string' },
    value: { type: 'string' },
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
    amount: { type: 'integer' },
    op: { type: 'string', enum: ['focus', 'minimize', 'maximize', 'restore', 'close'] },
    point: NORM_POINT_SCHEMA,
    from: NORM_POINT_SCHEMA,
    to: NORM_POINT_SCHEMA,
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    keys: { type: 'array', items: { type: 'string' } },
    text: { type: 'string' },
    durationMs: { type: 'integer' },
    key: { type: 'string' },
    packageName: { type: 'string' },
  },
} as const

const BUTTONS: ReadonlySet<string> = new Set(['left', 'right', 'middle'])
const DIRECTIONS: ReadonlySet<string> = new Set(['up', 'down', 'left', 'right'])
const WINDOW_OPS: ReadonlySet<string> = new Set(['focus', 'minimize', 'maximize', 'restore', 'close'])

function invalid(message: string): never {
  throw new ToolArgsError([message])
}

function requireAgent(exec: ToolRunContext): Agent {
  exec.signal.throwIfAborted()
  if (exec.agent === undefined) {
    throw new ToolContextUnavailableError(`${exec.name} requires a calling agent`)
  }
  return exec.agent
}

function requireNonEmptyString(raw: Record<string, JsonValue>, key: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    invalid(`action.${key} must be a non-empty string without NUL`)
  }
  return value
}

function requireString(raw: Record<string, JsonValue>, key: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.includes('\0')) {
    invalid(`action.${key} must be a string without NUL`)
  }
  return value
}

function requirePositiveInt(raw: Record<string, JsonValue>, key: string): number {
  const value = raw[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid(`action.${key} must be a positive integer`)
  }
  return value
}

function requireNormPoint(raw: Record<string, JsonValue>, key: string): NormPoint {
  const value = raw[key]
  if (!Array.isArray(value) || value.length !== 2) {
    invalid(`action.${key} must be a [x, y] pair in 0..1000`)
  }
  const [x, y] = value
  if (typeof x !== 'number' || typeof y !== 'number'
    || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)
    || x < 0 || x > 1000 || y < 0 || y > 1000) {
    invalid(`action.${key} coordinates must be integers in 0..1000`)
  }
  return [x, y]
}

function requireButton(raw: Record<string, JsonValue>): PointerButton {
  const value = raw.button
  if (typeof value !== 'string' || !BUTTONS.has(value)) {
    invalid('action.button must be left, right, or middle')
  }
  return value as PointerButton
}

function requireDirection(raw: Record<string, JsonValue>): 'up' | 'down' | 'left' | 'right' {
  const value = raw.direction
  if (typeof value !== 'string' || !DIRECTIONS.has(value)) {
    invalid('action.direction must be up, down, left, or right')
  }
  return value as 'up' | 'down' | 'left' | 'right'
}

/**
 * Validate and normalize a model-supplied JSON action object into a closed {@link DeviceAction}.
 * Model-supplied `approved` or target metadata fields are always rejected.
 * @param raw - decoded JSON object from `device_act`.
 * @returns typed `DeviceAction`.
 */
export function parseDeviceAction(raw: Readonly<Record<string, JsonValue>>): DeviceAction {
  const type = raw.type
  if (typeof type !== 'string') invalid('action.type must be a string')
  switch (type) {
    case 'invoke':
      return { type, shortId: requireNonEmptyString(raw, 'shortId') }
    case 'set_value':
      return { type, shortId: requireNonEmptyString(raw, 'shortId'), value: requireString(raw, 'value') }
    case 'toggle':
      return { type, shortId: requireNonEmptyString(raw, 'shortId') }
    case 'select': {
      const shortId = requireNonEmptyString(raw, 'shortId')
      return raw.itemShortId === undefined
        ? { type, shortId }
        : { type, shortId, itemShortId: requireNonEmptyString(raw, 'itemShortId') }
    }
    case 'expand_collapse':
      return { type, shortId: requireNonEmptyString(raw, 'shortId') }
    case 'scroll':
      return { type, shortId: requireNonEmptyString(raw, 'shortId'), direction: requireDirection(raw), amount: requirePositiveInt(raw, 'amount') }
    case 'window_op': {
      const op = raw.op
      if (typeof op !== 'string' || !WINDOW_OPS.has(op)) {
        invalid('action.op must be focus, minimize, maximize, restore, or close')
      }
      return { type, op: op as 'focus' | 'minimize' | 'maximize' | 'restore' | 'close' }
    }
    case 'post_click':
      return { type, shortId: requireNonEmptyString(raw, 'shortId') }
    case 'pointer_click':
      return { type, point: requireNormPoint(raw, 'point'), button: requireButton(raw) }
    case 'pointer_drag':
      return { type, from: requireNormPoint(raw, 'from'), to: requireNormPoint(raw, 'to'), button: requireButton(raw) }
    case 'pointer_scroll':
      return { type, point: requireNormPoint(raw, 'point'), direction: requireDirection(raw), amount: requirePositiveInt(raw, 'amount') }
    case 'key_combo': {
      if (!Array.isArray(raw.keys) || raw.keys.length === 0 || raw.keys.some(k => typeof k !== 'string' || k.trim().length === 0 || k.includes('\0'))) {
        invalid('action.keys must be a non-empty array of key names')
      }
      return { type, keys: raw.keys as string[] }
    }
    case 'type_text':
      return { type, text: requireString(raw, 'text') }
    case 'touch_tap':
      return { type, point: requireNormPoint(raw, 'point') }
    case 'touch_swipe':
      return { type, from: requireNormPoint(raw, 'from'), to: requireNormPoint(raw, 'to'), durationMs: requirePositiveInt(raw, 'durationMs') }
    case 'touch_long_press':
      return { type, point: requireNormPoint(raw, 'point') }
    case 'device_key':
      return { type, key: requireNonEmptyString(raw, 'key') }
    case 'launch_app':
      return { type, packageName: requireNonEmptyString(raw, 'packageName') }
    default:
      invalid(`Unsupported action.type "${type}"`)
  }
}

function baselineKey(deviceId: DeviceId, targetId: TargetId): string {
  return `${deviceId}\0${targetId}`
}

function serializeAttachment(ref: ImageAttachmentRef) {
  return {
    attachmentId: String(ref.attachmentId),
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...(ref.name === undefined ? {} : { name: ref.name }),
    ...(ref.originalDimensions === undefined ? {} : { originalDimensions: ref.originalDimensions }),
  }
}

function hydrateAttachment(ref: ReturnType<typeof serializeAttachment>): ImageAttachmentRef {
  return {
    ...ref,
    attachmentId: brandString<AttachmentId>(ref.attachmentId),
  }
}

function serializeSummary(summary: DeviceSummary): Record<string, JsonValue> {
  return {
    deviceId: String(summary.deviceId),
    displayName: summary.displayName,
    capabilities: { ...summary.capabilities },
  }
}

function serializeTarget(target: DeviceTarget): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {
    deviceId: String(target.deviceId),
    targetId: String(target.targetId),
    kind: target.kind,
    title: target.title,
    appIdentifier: target.appIdentifier,
    displayAppName: target.displayAppName,
    bounds: { ...target.bounds },
    dpiScale: target.dpiScale,
    foreground: target.foreground,
  }
  if (target.win32 !== undefined) {
    result.win32 = {
      windowHandle: target.win32.windowHandle,
      processId: target.win32.processId,
      windowClass: target.win32.windowClass,
      integrityLevel: target.win32.integrityLevel,
      ...(target.win32.aumid === undefined ? {} : { aumid: target.win32.aumid }),
    }
  }
  if (target.mobile !== undefined) {
    result.mobile = {
      packageName: target.mobile.packageName,
      displayId: target.mobile.displayId,
      isVirtualDisplay: target.mobile.isVirtualDisplay,
      screenLocked: target.mobile.screenLocked,
      ...(target.mobile.activityName === undefined ? {} : { activityName: target.mobile.activityName }),
    }
  }
  return result
}

function serializeAudit(audit: DeviceActionAuditRecord): Record<string, JsonValue> {
  return {
    actionId: String(audit.actionId),
    deviceId: String(audit.deviceId),
    targetId: String(audit.targetId),
    appIdentifier: audit.appIdentifier,
    actionType: audit.actionType,
    riskLevel: audit.riskLevel,
    riskRuleId: audit.riskRuleId,
    decision: audit.decision,
    controlMode: audit.controlMode,
    steeringEpoch: audit.steeringEpoch,
    timestampMs: audit.timestampMs,
  }
}

async function supportsImageInput(ctx: Context, owner: Agent, signal: AbortSignal): Promise<boolean> {
  const llm = ctx.get('llm')
  if (llm === undefined) return false
  const header = owner.session.requestHeader()?.config
  const provider = header?.provider ?? owner.options.provider
  const model = header?.model ?? owner.options.model
  if (provider === undefined || model === undefined) return false
  const info = await llm.resolveModelInfo(provider, model, signal)
  signal.throwIfAborted()
  return info.inputModalities?.includes('image') === true
}

async function assertImageModel(ctx: Context, owner: Agent, signal: AbortSignal): Promise<void> {
  const llm = ctx.get('llm')
  if (llm === undefined) {
    throw new DeviceControlError('device_capture requires the model service to verify image input support.', 'DEVICE_UNSUPPORTED_ACTION')
  }
  const header = owner.session.requestHeader()?.config
  const provider = header?.provider ?? owner.options.provider
  const model = header?.model ?? owner.options.model
  if (provider === undefined || model === undefined) {
    throw new ToolContextUnavailableError('The current model route could not be resolved')
  }
  const info = await llm.resolveModelInfo(provider, model, signal)
  signal.throwIfAborted()
  if (info.inputModalities?.includes('image') !== true) {
    throw new DeviceControlError(`device_capture requires image input; model "${model}" does not declare it.`, 'DEVICE_UNSUPPORTED_ACTION')
  }
}

/**
 * Register the four gateway tools on `ctx.tools` with per-Agent baseline tracking.
 * @param ctx - plugin context carrying `tools` and `deviceControl`.
 */
export function apply(ctx: Context): void {
  const baselines = new WeakMap<Agent, Map<string, BaselineEntry>>()
  const setBaseline = (agent: Agent, deviceId: DeviceId, targetId: TargetId, snapshot: UiTreeSnapshot): void => {
    let map = baselines.get(agent)
    if (map === undefined) {
      map = new Map()
      baselines.set(agent, map)
    }
    map.set(baselineKey(deviceId, targetId), { snapshotId: snapshot.snapshotId, target: snapshot.target, snapshot })
  }
  const getBaseline = (agent: Agent, deviceId: DeviceId, targetId: TargetId): BaselineEntry | undefined => {
    return baselines.get(agent)?.get(baselineKey(deviceId, targetId))
  }

  ctx.tools.register(defineTool({
    name: 'device_list',
    description: 'List registered devices and their capabilities, or list privacy-filtered targets for a specific deviceId.',
    parameters: {
      deviceId: { type: 'string', description: 'Optional registered deviceId to enumerate targets for.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      if (args.deviceId === undefined) {
        return { devices: ctx.deviceControl.listDevices().map(serializeSummary) }
      }
      if (args.deviceId.trim().length === 0 || args.deviceId.includes('\0')) {
        invalid('deviceId must be a non-empty string without NUL')
      }
      const targets = await ctx.deviceControl.listTargets(DeviceId(args.deviceId), exec.signal)
      return { deviceId: args.deviceId, targets: targets.map(serializeTarget) }
    },
    presentCall: args => ({ card: 'generic', title: 'List devices', kind: 'read', rawInput: args }),
  }))

  ctx.tools.register(defineTool({
    name: 'device_inspect',
    description: 'Inspect the accessibility tree of one target window or surface and return compact norm1000 semantic XML. Call before device_act.',
    parameters: {
      deviceId: { type: 'string', required: true, description: 'Registered device identity.' },
      targetId: { type: 'string', required: true, description: 'Target identity returned by device_list.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deviceId: { type: 'string', required: true },
          targetId: { type: 'string', required: true },
          snapshotId: { type: 'string', required: true },
          target: { type: 'object', additionalProperties: true, required: true },
          seamContinuity: { type: 'string', enum: ['initial', 'aligned', 'external_drift_detected'], required: true },
          truncated: { type: 'boolean', required: true },
          nodeCount: { type: 'integer', required: true },
          xml: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.xml }],
      presentationMeta: (_args, value) => ({
        deviceId: value.deviceId,
        targetId: value.targetId,
        snapshotId: value.snapshotId,
        displayAppName: typeof value.target.displayAppName === 'string' ? value.target.displayAppName : '',
        title: typeof value.target.title === 'string' ? value.target.title : '',
        seamContinuity: value.seamContinuity,
        nodeCount: value.nodeCount,
        truncated: value.truncated,
      }),
    },
    execute: async (args, exec) => {
      const owner = requireAgent(exec)
      const deviceId = DeviceId(args.deviceId)
      const targetId = TargetId(args.targetId)
      const result = await ctx.deviceControl.inspect({ deviceId, targetId }, exec.signal)
      setBaseline(owner, deviceId, targetId, result.snapshot)
      return {
        deviceId: args.deviceId,
        targetId: args.targetId,
        snapshotId: String(result.snapshot.snapshotId),
        target: serializeTarget(result.snapshot.target),
        seamContinuity: result.snapshot.seamContinuity,
        truncated: result.snapshot.truncated,
        nodeCount: result.snapshot.nodes.length,
        xml: result.xml,
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Inspect device target', kind: 'read', rawInput: args }),
  }))

  ctx.tools.register(defineTool({
    name: 'device_capture',
    description: 'Capture one redacted screenshot of an addressable target. Requires an image-capable model route.',
    parameters: {
      deviceId: { type: 'string', required: true, description: 'Registered device identity.' },
      targetId: { type: 'string', required: true, description: 'Target identity returned by device_list.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deviceId: { type: 'string', required: true },
          targetId: { type: 'string', required: true },
          capturedAtMs: { type: 'integer', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          maskedCount: { type: 'integer', required: true },
          image: { ...IMAGE_REF_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value) },
        { type: 'image', attachment: hydrateAttachment(value.image) },
      ],
      presentationMeta: (_args, value) => ({
        deviceId: value.deviceId,
        targetId: value.targetId,
        width: value.width,
        height: value.height,
        maskedCount: value.maskedCount,
      }),
    },
    execute: async (args, exec) => {
      const owner = requireAgent(exec)
      await assertImageModel(ctx, owner, exec.signal)
      const captured = await ctx.deviceControl.capture({
        deviceId: DeviceId(args.deviceId),
        targetId: TargetId(args.targetId),
      }, exec.signal)
      return {
        deviceId: args.deviceId,
        targetId: args.targetId,
        capturedAtMs: captured.capturedAtMs,
        width: captured.width,
        height: captured.height,
        maskedCount: captured.maskedRects.length,
        image: serializeAttachment(captured.attachment),
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Capture device target', kind: 'read', rawInput: args }),
  }))

  ctx.tools.register(defineTool({
    name: 'device_act',
    description: 'Execute one privacy-screened, risk-gated action against a previously inspected snapshotId. High-risk actions wait for host approval; returns <action_feedback> XML and L0-L3 visual segments.',
    parameters: {
      deviceId: { type: 'string', required: true, description: 'Registered device identity.' },
      targetId: { type: 'string', required: true, description: 'Target identity returned by device_list.' },
      snapshotId: { type: 'string', required: true, description: 'Snapshot id returned by the latest device_inspect or device_act.' },
      action: { ...ACTION_SCHEMA, required: true, description: 'Structured DeviceAction payload.' },
      steeringEpoch: { type: 'integer', description: 'Optional planned steering epoch for concurrency protection.' },
      visual: { type: 'string', enum: ['auto', 'full'], description: 'Use full to force an L3 anchor refresh.' },
      som: { type: 'boolean', description: 'Set false to disable sparse Set-of-Mark badges and force L3 refresh.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          actionId: { type: 'string', required: true },
          deviceId: { type: 'string', required: true },
          targetId: { type: 'string', required: true },
          snapshotId: { type: 'string', required: true },
          tier: { type: 'string', enum: ['L0', 'L1', 'L2', 'L3'], required: true },
          detail: { type: 'string', required: true },
          xml: { type: 'string', required: true },
          changedCount: { type: 'integer', required: true },
          attachments: { type: 'array', items: IMAGE_REF_SCHEMA, required: true },
          audit: { type: 'object', additionalProperties: true, required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: value.xml },
        ...(value.tier === 'L0'
          ? []
          : value.attachments.map(ref => ({ type: 'image' as const, attachment: hydrateAttachment(ref) }))),
      ],
      presentationMeta: (_args, value) => ({
        actionId: value.actionId,
        deviceId: value.deviceId,
        targetId: value.targetId,
        snapshotId: value.snapshotId,
        tier: value.tier,
        detail: value.detail,
        changedCount: value.changedCount,
        imageCount: value.tier === 'L0' ? 0 : value.attachments.length,
        audit: value.audit,
      }),
    },
    execute: async (args, exec) => {
      const owner = requireAgent(exec)
      const deviceId = DeviceId(args.deviceId)
      const targetId = TargetId(args.targetId)
      const action = parseDeviceAction(args.action)
      const baseline = getBaseline(owner, deviceId, targetId)
      if (baseline === undefined || String(baseline.snapshotId) !== args.snapshotId) {
        throw new DeviceControlError('The snapshotId is missing or stale. Call device_inspect before acting.', 'DEVICE_STALE_SNAPSHOT')
      }
      const result = await ctx.deviceControl.act({
        deviceId,
        target: baseline.target,
        snapshotId: SnapshotId(args.snapshotId),
        action,
        baseline: baseline.snapshot,
        ...(args.steeringEpoch === undefined ? {} : { steeringEpoch: args.steeringEpoch }),
        ...(args.visual === undefined ? {} : { explicitVisual: args.visual }),
        ...(args.som === undefined ? {} : { explicitSom: args.som }),
      }, {
        agent: owner,
        callId: exec.callId,
        toolName: exec.name,
        signal: exec.signal,
      })
      setBaseline(owner, deviceId, targetId, result.postSnapshot)
      const imageSupported = await supportsImageInput(ctx, owner, exec.signal)
      const attachments = imageSupported ? result.attachments.map(serializeAttachment) : []
      return {
        actionId: String(result.actionId),
        deviceId: args.deviceId,
        targetId: args.targetId,
        snapshotId: String(result.postSnapshot.snapshotId),
        tier: result.tier,
        detail: result.detail,
        xml: result.xml,
        changedCount: result.treeDiff.changes.length,
        attachments,
        audit: serializeAudit(result.audit),
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Operate device target', rawInput: args }),
  }))
}
