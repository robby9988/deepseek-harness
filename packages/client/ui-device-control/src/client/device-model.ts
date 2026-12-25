/** Pure, defensive view-model derivation for device-control tool rows and approvals. */
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { MessageImageSource } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { StartedToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'

/** Supported wire names rendered by this plugin. */
export type DeviceToolName = 'device_list' | 'device_inspect' | 'device_capture' | 'device_act'

/** Lifecycle state derived strictly from the durable call/result slice. */
export type DeviceRowState = 'running' | 'ok' | 'error' | 'stopped'

/** Feedback tier reported by `device_act`. */
export type FeedbackTier = 'L0' | 'L1' | 'L2' | 'L3'

/** Seam continuity status reported by `device_inspect`. */
export type SeamContinuity = 'initial' | 'aligned' | 'external_drift_detected'

/** Control channel recorded in the action audit. */
export type ControlMode =
  | 'background-semantic'
  | 'background-message'
  | 'foreground-input'
  | 'mobile-virtual'
  | 'mobile-primary'

/** Structured four-part approval copy parsed from the host's numbered `displayReason`. */
export interface ParsedDeviceApprovalCopy {
  readonly appSummary: string
  readonly actionSummary: string
  readonly reasonSummary: string
  readonly controlModeSummary: string
}

/** Replay-stable presentation model for one device-control tool call. */
export interface DeviceRowModel {
  readonly toolName: DeviceToolName
  readonly state: DeviceRowState
  readonly summary: string | null
  readonly errorSummary: string | null
  readonly outputText: string | null
  readonly images: readonly MessageImageSource[]
  readonly displayAppName: string | null
  readonly windowTitle: string | null
  readonly tier: FeedbackTier | null
  readonly controlMode: ControlMode | null
  readonly riskLevel: 'L1-low-risk' | 'L2-high-risk' | null
  readonly riskRuleId: string | null
  readonly seamContinuity: SeamContinuity | null
  readonly nodeCount: number | null
  readonly truncated: boolean
  readonly changedCount: number | null
  readonly maskedCount: number | null
  readonly dimensions: { readonly width: number; readonly height: number } | null
}

const IMAGE_MEDIA_TYPES: ReadonlySet<ImageMediaType> = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
])

const FEEDBACK_TIERS: ReadonlySet<string> = new Set(['L0', 'L1', 'L2', 'L3'])
const SEAM_VALUES: ReadonlySet<string> = new Set(['initial', 'aligned', 'external_drift_detected'])
const CONTROL_MODES: ReadonlySet<string> = new Set([
  'background-semantic',
  'background-message',
  'foreground-input',
  'mobile-virtual',
  'mobile-primary',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

function firstLine(text: string): string {
  const index = text.indexOf('\n')
  return index === -1 ? text : text.slice(0, index)
}

function parseArgs(argsRaw: string): Record<string, unknown> | null {
  if (argsRaw.trim().length === 0) return null
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    return isRecord(parsed) ? parsed : null
  } catch (_truncatedArgs) {
    // Streaming calls may pass a partial JSON prefix before settlement.
    return null
  }
}

function parseImageAttachment(raw: unknown): ImageAttachmentRef | null {
  if (!isRecord(raw)) return null
  const attachmentId = nonEmptyString(raw.attachmentId)
  const mediaType = nonEmptyString(raw.mediaType)
  const bytes = positiveInt(raw.bytes)
  const width = positiveInt(raw.width)
  const height = positiveInt(raw.height)
  if (attachmentId === null || mediaType === null || !IMAGE_MEDIA_TYPES.has(mediaType as ImageMediaType)) {
    return null
  }
  if (bytes === null || width === null || height === null) return null
  const name = raw.name
  if (name !== undefined && typeof name !== 'string') return null
  let originalDimensions: ImageAttachmentRef['originalDimensions'] | undefined
  if (raw.originalDimensions !== undefined) {
    if (!isRecord(raw.originalDimensions)) return null
    const origW = positiveInt(raw.originalDimensions.width)
    const origH = positiveInt(raw.originalDimensions.height)
    if (origW === null || origH === null) return null
    originalDimensions = { width: origW, height: origH }
  }
  return {
    attachmentId: attachmentId as AttachmentId,
    mediaType: mediaType as ImageMediaType,
    bytes,
    width,
    height,
    ...(name === undefined ? {} : { name }),
    ...(originalDimensions === undefined ? {} : { originalDimensions }),
  }
}

function extractImages(block: StartedToolCallViewProps['block']): MessageImageSource[] {
  if (!('kind' in block)) return []
  const sources: MessageImageSource[] = []
  for (const item of block.content) {
    if (item.type !== 'image') continue
    const ref = parseImageAttachment(item.attachment)
    if (ref !== null) sources.push({ attachment: ref })
  }
  return sources
}

function extractOutputText(block: StartedToolCallViewProps['block']): string | null {
  if (!('kind' in block)) return null
  const parts: string[] = []
  for (const item of block.content) {
    if (item.type === 'text') {
      if (item.text.length > 0) parts.push(item.text)
    } else if (item.type !== 'image') {
      parts.push(JSON.stringify(item, null, 2))
    }
  }
  if (parts.length === 0 && block.error !== undefined) {
    parts.push(`${block.error.name}: ${block.error.code}`)
  }
  return parts.length > 0 ? parts.join('\n') : null
}

/**
 * Summarize a `device_act` action without ever echoing typed text or secret values.
 */
function summarizeActionArg(rawAction: unknown): string | null {
  if (!isRecord(rawAction)) return null
  const type = nonEmptyString(rawAction.type)
  if (type === null) return null
  const shortId = nonEmptyString(rawAction.shortId)
  if (shortId !== null) return `${type} #${shortId}`
  const op = nonEmptyString(rawAction.op)
  if (op !== null) return `${type}:${op}`
  if (Array.isArray(rawAction.keys)) {
    const keys = rawAction.keys.filter((key): key is string => typeof key === 'string' && key.length > 0)
    if (keys.length > 0) return `${type} ${keys.join('+')}`
  }
  if (Array.isArray(rawAction.point) && rawAction.point.length === 2) {
    const x: unknown = rawAction.point[0]
    const y: unknown = rawAction.point[1]
    if (typeof x === 'number' && typeof y === 'number') return `${type} (${x}, ${y})`
  }
  const packageName = nonEmptyString(rawAction.packageName)
  if (packageName !== null) return `${type} ${packageName}`
  const key = nonEmptyString(rawAction.key)
  if (key !== null) return `${type} ${key}`
  return type
}

function deriveSummary(
  toolName: DeviceToolName,
  args: Record<string, unknown> | null,
  displayAppName: string | null,
  windowTitle: string | null,
): string | null {
  const deviceId = args === null ? null : nonEmptyString(args.deviceId)
  const targetId = args === null ? null : nonEmptyString(args.targetId)
  const appAndTitle = displayAppName !== null && windowTitle !== null
    ? `${displayAppName} — ${windowTitle}`
    : displayAppName ?? windowTitle
  switch (toolName) {
    case 'device_list':
      return deviceId
    case 'device_inspect':
    case 'device_capture':
      return appAndTitle ?? targetId ?? deviceId
    case 'device_act': {
      const actionText = args === null ? null : summarizeActionArg(args.action)
      if (actionText !== null && appAndTitle !== null) return `${actionText} · ${appAndTitle}`
      return actionText ?? appAndTitle ?? targetId ?? deviceId
    }
  }
}

/**
 * Derive a pure, replay-stable view model from a durable device-control tool slice.
 * @param toolName - claimed wire tool name.
 * @param block - started or settled tool call slice.
 * @returns presentation model for `DeviceToolRow`.
 */
export function deviceToolModel(
  toolName: DeviceToolName,
  block: StartedToolCallViewProps['block'],
): DeviceRowModel {
  const settled = 'kind' in block
  const argsRaw = (settled ? block.call?.argsRaw : block.argsRaw) ?? ''
  const args = parseArgs(argsRaw)
  const state: DeviceRowState = !settled
    ? 'running'
    : block.error?.code === 'interrupted'
      ? 'stopped'
      : block.isError ? 'error' : 'ok'
  const meta = settled && isRecord(block.meta) ? block.meta : null
  const audit = meta !== null && isRecord(meta.audit) ? meta.audit : null
  const displayAppName = meta === null ? null : nonEmptyString(meta.displayAppName) ?? nonEmptyString(audit?.appIdentifier)
  const windowTitle = meta === null ? null : nonEmptyString(meta.title)
  const rawTier = meta === null ? null : nonEmptyString(meta.tier)
  const tier = rawTier !== null && FEEDBACK_TIERS.has(rawTier) ? rawTier as FeedbackTier : null
  const rawMode = nonEmptyString(audit?.controlMode)
  const controlMode = rawMode !== null && CONTROL_MODES.has(rawMode) ? rawMode as ControlMode : null
  const rawRisk = nonEmptyString(audit?.riskLevel)
  const riskLevel = rawRisk === 'L1-low-risk' || rawRisk === 'L2-high-risk' ? rawRisk : null
  const riskRuleId = nonEmptyString(audit?.riskRuleId)
  const rawSeam = meta === null ? null : nonEmptyString(meta.seamContinuity)
  const seamContinuity = rawSeam !== null && SEAM_VALUES.has(rawSeam) ? rawSeam as SeamContinuity : null
  const nodeCount = meta === null ? null : nonNegativeInt(meta.nodeCount)
  const truncated = meta?.truncated === true
  const changedCount = meta === null ? null : nonNegativeInt(meta.changedCount)
  const maskedCount = meta === null ? null : nonNegativeInt(meta.maskedCount)
  const width = meta === null ? null : positiveInt(meta.width)
  const height = meta === null ? null : positiveInt(meta.height)
  const dimensions = width !== null && height !== null ? { width, height } : null
  const outputText = extractOutputText(block)
  const images = extractImages(block)
  const summary = deriveSummary(toolName, args, displayAppName, windowTitle)
  return {
    toolName,
    state,
    summary,
    errorSummary: state === 'error' && outputText !== null ? firstLine(outputText) : null,
    outputText,
    images,
    displayAppName,
    windowTitle,
    tier,
    controlMode,
    riskLevel,
    riskRuleId,
    seamContinuity,
    nodeCount,
    truncated,
    changedCount,
    maskedCount,
    dimensions,
  }
}

/**
 * Parse the host gateway's four-part numbered `displayReason` into structured sections.
 * Returns `null` when the text does not match the four-line numbered format so callers
 * can fall back to rendering the plain localized text.
 * @param text - resolved display reason in the active UI language.
 * @returns parsed sections, or `null` for unstructured text.
 */
export function parseDeviceApprovalCopy(text: string): ParsedDeviceApprovalCopy | null {
  const [l1, l2, l3, l4] = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
  const strip = (line: string | undefined, prefix: string): string | null =>
    line !== undefined && line.startsWith(prefix) ? line.slice(prefix.length).trim() : null
  const appSummary = strip(l1, '1. ')
  const actionSummary = strip(l2, '2. ')
  const reasonSummary = strip(l3, '3. ')
  const controlModeSummary = strip(l4, '4. ')
  if (appSummary === null || actionSummary === null || reasonSummary === null || controlModeSummary === null) return null
  return { appSummary, actionSummary, reasonSummary, controlModeSummary }
}
