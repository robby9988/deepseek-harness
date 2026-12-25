/**
 * Wire- and Client-safe device-control vocabulary: identifiers, targets, UI tree
 * snapshots, actions, risk, provider, request, and result types. This module has
 * no runtime code and never imports `@deepseek-ai/cordis`, so browser type chains
 * can consume it without loading the service's Context augmentation.
 * @module @deepseek-ai/dsh-device-control/types
 */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { Agent } from '@deepseek-ai/dsh-agent/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { ActionId, DeviceId, SegmentId, SnapshotId, TargetId } from './brand.ts'

export type { ActionId, DeviceId, SegmentId, SnapshotId, TargetId } from './brand.ts'

/** Monotonic per-Agent counter; an action captured under an older epoch is superseded and must not run. */
export type SteeringEpoch = number

/** Device families a provider can attach; mobile kinds are reserved for later phases. */
export type DeviceKind = 'windows-desktop' | 'android' | 'ios'

/** Optional behaviors a provider reports so consumers can degrade instead of guessing. */
export interface DeviceCapabilities {
  /** Background semantic reads and Tier 1 actions through an accessibility tree. */
  readonly supportsBackgroundSemantics: boolean
  /** Bounded window-message dispatch (`post_click`) for custom-drawn controls. */
  readonly supportsBoundedMessageFallback: boolean
  /** Tier 3 physical pointer and keyboard input in the foreground. */
  readonly supportsPointerFallback: boolean
  /** A physical double-Esc kill switch that cancels foreground input. */
  readonly supportsHardwareKillSwitch: boolean
  /** Redacted target crops for approval previews. */
  readonly supportsOverlayPreview: boolean
  /** Multi-frame burst capture with temporal keyframe deduplication. */
  readonly supportsMultiFrameBurst: boolean
  /** On-device OCR for text outside the accessibility tree. */
  readonly supportsLocalOcr: boolean
  /** Reserved: Android virtual display isolation. */
  readonly supportsVirtualDisplay: boolean
  /** Reserved: touch gesture injection on mobile devices. */
  readonly supportsTouchGestures: boolean
}

/** Windows-specific window metadata reported by the Win32 provider. */
export interface Win32WindowMetadata {
  /**
   * Top-level HWND as the native addon reports it: a nonzero decimal or `0x` hexadecimal string,
   * never a JS number, so 64-bit pointer values keep their precision.
   */
  readonly windowHandle: string
  /** Owning process id, re-verified by the provider before each action. */
  readonly processId: number
  /** Win32 window class name. */
  readonly windowClass: string
  /**
   * Integrity level of the owning process; `unknown` means the provider could not read it, such as
   * `ERROR_ACCESS_DENIED` from a higher-integrity process, and callers must treat it conservatively.
   */
  readonly integrityLevel: 'untrusted' | 'low' | 'medium' | 'high' | 'system' | 'unknown'
  /** Application User Model ID when the window declares one. */
  readonly aumid?: string
}

/** Reserved mobile application metadata for a foreground activity or virtual display. */
export interface MobileAppMetadata {
  /** Android or iOS bundle identifier of the foreground application. */
  readonly packageName: string
  /** Android activity name when known. */
  readonly activityName?: string
  /** Physical or virtual display id hosting the target. */
  readonly displayId: number
  /** True when the target renders on a provider-owned virtual display. */
  readonly isVirtualDisplay: boolean
  /** True when the device lock screen is showing. */
  readonly screenLocked: boolean
}

/** Axis-aligned rectangle in physical device pixels. */
export interface PhysicalRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** `[x, y, width, height]` in integer thousandths of the target, each `0..1000`. */
export type NormBox = readonly [number, number, number, number]

/** `[x, y]` in integer thousandths of the target, each `0..1000`. */
export type NormPoint = readonly [number, number]

/** One addressable surface on a device: a top-level window, a virtual display, or a foreground activity. */
export interface DeviceTarget {
  readonly deviceId: DeviceId
  readonly targetId: TargetId
  readonly kind: DeviceKind
  /** Window or activity title as shown to the user. */
  readonly title: string
  /** Stable application identifier: an executable name on Windows or a package name on mobile. */
  readonly appIdentifier: string
  /** Human-friendly application name for prompts and XML. */
  readonly displayAppName: string
  /** Target bounds in physical device pixels; `mask` and `norm1000` coordinates resolve against it. */
  readonly bounds: PhysicalRect
  /** Display scale factor used to convert between logical and physical pixels. */
  readonly dpiScale: number
  /** True when the target is the foreground window or activity. */
  readonly foreground: boolean
  readonly win32?: Win32WindowMetadata
  readonly mobile?: MobileAppMetadata
}

/** Accessibility role of one UI node. */
export type SemanticRole =
  | 'window'
  | 'dialog'
  | 'pane'
  | 'toolbar'
  | 'menu'
  | 'menuitem'
  | 'button'
  | 'input'
  | 'checkbox'
  | 'radio'
  | 'switch'
  | 'combobox'
  | 'list'
  | 'listitem'
  | 'tab'
  | 'tabitem'
  | 'tree'
  | 'treeitem'
  | 'table'
  | 'cell'
  | 'text'
  | 'image'
  | 'link'
  | 'slider'
  | 'spinner'
  | 'progress'
  | 'custom'

/** Interaction patterns a UI node supports. */
export type SemanticPattern =
  | 'invoke'
  | 'value'
  | 'toggle'
  | 'selection'
  | 'expand_collapse'
  | 'scroll'
  | 'window'
  | 'text'
  | 'range_value'

/** Where a node's identity and geometry came from. */
export type UiNodeSource = 'uia' | 'ax' | 'ocr' | 'visual'

/** One node of a UI tree snapshot. */
export interface UiNode {
  /** Snapshot-unique short identifier the model uses to address this node. */
  readonly shortId: string
  /** `shortId` of the container node; absent on roots. */
  readonly parentShortId?: string
  readonly role: SemanticRole
  /** Accessible name, already redacted for password and sensitive nodes. */
  readonly name: string
  /** Provider automation identifier; empty when the platform exposes none. */
  readonly automationId: string
  readonly enabled: boolean
  readonly offscreen: boolean
  /** True for password fields; the name never carries the typed value. */
  readonly password: boolean
  /** True for controls the provider marks as private, such as credential or payment fields. */
  readonly sensitive: boolean
  readonly normBox: NormBox
  readonly physicalBox: PhysicalRect
  readonly patterns: readonly SemanticPattern[]
  /** Platform state text such as `checked`, `unchecked`, `pressed`, or an empty string. */
  readonly state: string
  readonly source: UiNodeSource
}

/** Whether consecutive snapshots of one target line up without external interference. */
export type SeamContinuity = 'initial' | 'aligned' | 'external_drift_detected'

/** One immutable accessibility tree snapshot of a target. */
export interface UiTreeSnapshot {
  readonly snapshotId: SnapshotId
  readonly target: DeviceTarget
  /** Time the provider captured the tree, in milliseconds since the Unix epoch. */
  readonly capturedAtMs: number
  readonly seamContinuity: SeamContinuity
  readonly nodes: readonly UiNode[]
  /** True when the provider dropped nodes beyond its output budget. */
  readonly truncated: boolean
}

/** Kind of a control-level difference between two snapshots. */
export type TreeDiffChangeKind = 'added' | 'removed' | 'state' | 'name' | 'enabled'

/** One control-level difference between two snapshots. */
export interface TreeDiffChange {
  readonly kind: TreeDiffChangeKind
  readonly shortId: string
  readonly role: SemanticRole
  /** Name in the current snapshot; the previous name for a removed control. */
  readonly name: string
  readonly physicalBox: PhysicalRect
}

/** Deterministic difference between a baseline and a current snapshot. */
export interface TreeDiff {
  readonly changes: readonly TreeDiffChange[]
  /** Union of every changed control's physical box; absent when nothing changed. */
  readonly unionBox: PhysicalRect | undefined
}

/** Visual change class of one burst segment. */
export type VisualLayout =
  | 'static'
  | 'roi_strip_only'
  | 'anchor_with_roi_strip'
  | 'anchor_with_transition_strip'
  | 'full_clean'

/** One contiguous visual segment observed during a burst. */
export interface VisualSegment {
  readonly segmentId: SegmentId
  readonly layout: VisualLayout
  /** Percentage of target pixels that differ from the previous segment, `0..100`. */
  readonly dirtyPct: number
  /** Bounding boxes of changed regions in physical pixels. */
  readonly dirtyBoxes: readonly PhysicalRect[]
  /** Redacted image of the segment; absent for a static segment that reuses the previous frame. */
  readonly attachment?: ImageAttachmentRef
}

/** Result of a provider's multi-frame burst observation after an action. */
export interface VisualObservation {
  readonly segments: readonly VisualSegment[]
  /** True when the burst reached a quiet frame before the observe deadline. */
  readonly quiet: boolean
  /** Wall-clock milliseconds the burst observed. */
  readonly observedMs: number
}

/** Volume of post-action feedback the gateway returns to the model. */
export type FeedbackTier = 'L0' | 'L1' | 'L2' | 'L3'

/** Snapshot-addressed semantic action through an accessibility pattern. */
export interface InvokeAction {
  readonly type: 'invoke'
  readonly shortId: string
}

/** Replaces an input value through the value pattern. */
export interface SetValueAction {
  readonly type: 'set_value'
  readonly shortId: string
  readonly value: string
}

/** Toggles a checkbox, radio, or switch through the toggle pattern. */
export interface ToggleAction {
  readonly type: 'toggle'
  readonly shortId: string
}

/** Selects a list item or tab. */
export interface SelectAction {
  readonly type: 'select'
  readonly shortId: string
  /** Item to select inside a list or tab control; omit to select the addressed node itself. */
  readonly itemShortId?: string
}

/** Expands or collapses a node through the expand/collapse pattern. */
export interface ExpandCollapseAction {
  readonly type: 'expand_collapse'
  readonly shortId: string
}

/** Scrolls a scrollable container through the scroll pattern. */
export interface ScrollAction {
  readonly type: 'scroll'
  readonly shortId: string
  readonly direction: 'up' | 'down' | 'left' | 'right'
  /** Number of platform scroll units. */
  readonly amount: number
}

/** Window-level operation on the request target. */
export interface WindowOpAction {
  readonly type: 'window_op'
  readonly op: 'focus' | 'minimize' | 'maximize' | 'restore' | 'close'
}

/** Tier 2: sends a bounded window message such as `BM_CLICK` to a custom-drawn control. */
export interface PostClickAction {
  readonly type: 'post_click'
  readonly shortId: string
}

/** Pointer button for Tier 3 foreground input. */
export type PointerButton = 'left' | 'right' | 'middle'

/** Tier 3: clicks at a normalized point with the physical pointer. */
export interface PointerClickAction {
  readonly type: 'pointer_click'
  readonly point: NormPoint
  readonly button: PointerButton
}

/** Tier 3: drags between two normalized points with the physical pointer. */
export interface PointerDragAction {
  readonly type: 'pointer_drag'
  readonly from: NormPoint
  readonly to: NormPoint
  readonly button: PointerButton
}

/** Tier 3: scrolls the physical wheel at a normalized point. */
export interface PointerScrollAction {
  readonly type: 'pointer_scroll'
  readonly point: NormPoint
  readonly direction: 'up' | 'down' | 'left' | 'right'
  readonly amount: number
}

/** Tier 3: presses a chord of virtual-key names such as `['ctrl', 's']`. */
export interface KeyComboAction {
  readonly type: 'key_combo'
  readonly keys: readonly string[]
}

/** Tier 3: types text through the physical keyboard into the foreground target. */
export interface TypeTextAction {
  readonly type: 'type_text'
  readonly text: string
}

/** Reserved: taps at a normalized point on a mobile target. */
export interface TouchTapAction {
  readonly type: 'touch_tap'
  readonly point: NormPoint
}

/** Reserved: swipes between two normalized points on a mobile target. */
export interface TouchSwipeAction {
  readonly type: 'touch_swipe'
  readonly from: NormPoint
  readonly to: NormPoint
  readonly durationMs: number
}

/** Reserved: long-presses at a normalized point on a mobile target. */
export interface TouchLongPressAction {
  readonly type: 'touch_long_press'
  readonly point: NormPoint
}

/** Reserved: presses a platform key such as `back` or `home`. */
export interface DeviceKeyAction {
  readonly type: 'device_key'
  readonly key: string
}

/** Reserved: launches an application by package name. */
export interface LaunchAppAction {
  readonly type: 'launch_app'
  readonly packageName: string
}

/** Closed action union; the gateway's risk rules switch on `type`. */
export type DeviceAction =
  | InvokeAction
  | SetValueAction
  | ToggleAction
  | SelectAction
  | ExpandCollapseAction
  | ScrollAction
  | WindowOpAction
  | PostClickAction
  | PointerClickAction
  | PointerDragAction
  | PointerScrollAction
  | KeyComboAction
  | TypeTextAction
  | TouchTapAction
  | TouchSwipeAction
  | TouchLongPressAction
  | DeviceKeyAction
  | LaunchAppAction

/** Risk class of one action: read-only, auto-approved, or requiring a human decision. */
export type RiskLevel = 'L0-read' | 'L1-low-risk' | 'L2-high-risk'

/** How the action reaches the device. */
export type ControlMode =
  | 'background-semantic'
  | 'background-message'
  | 'foreground-input'
  | 'mobile-virtual'
  | 'mobile-primary'

/** Localized text pair; `en` and `zh` are always present and other locales may be added. */
export interface BilingualText {
  readonly en: string
  readonly zh: string
  readonly [locale: string]: string
}

/** Four-part approval copy: target app and window, exact action, triggered rule and consequence, and control mode. */
export interface HumanReadableApprovalCopy {
  readonly appSummary: BilingualText
  readonly actionSummary: BilingualText
  readonly reasonSummary: BilingualText
  readonly controlModeSummary: BilingualText
  /** The four parts joined in reading order for the approval prompt. */
  readonly displayReason: BilingualText
}

/** Deterministic risk verdict for one action against one snapshot. */
export interface RiskEvaluation {
  readonly level: RiskLevel
  /** Identifier of the rule that set the level, recorded in the audit trail. */
  readonly ruleId: string
  readonly controlMode: ControlMode
  readonly copy: HumanReadableApprovalCopy
}

/** Decision recorded for one dispatched action. */
export type AuditDecision = 'auto-low-risk' | 'human-approved'

/** Durable audit facts for one dispatched device action. */
export interface DeviceActionAuditRecord {
  readonly actionId: ActionId
  readonly deviceId: DeviceId
  readonly targetId: TargetId
  readonly appIdentifier: string
  readonly actionType: DeviceAction['type']
  readonly riskLevel: RiskLevel
  /** Identifier of the risk rule that set the level. */
  readonly riskRuleId: string
  readonly decision: AuditDecision
  readonly controlMode: ControlMode
  readonly steeringEpoch: SteeringEpoch
  readonly timestampMs: number
}

/** Context registered while a high-risk action waits for a human decision; Clients read it by `callId`. */
export interface PendingApprovalContext {
  readonly callId: ToolCallId
  readonly target: DeviceTarget
  readonly action: DeviceAction
  readonly risk: RiskEvaluation
  /** Redacted crop of the target for the approval card. */
  readonly previewAttachment?: ImageAttachmentRef
}

/** Caller identity and cancellation of one device-control operation. */
export interface DeviceExecContext {
  /** Agent that owns the operation; its steering epoch gates approval and dispatch. */
  readonly agent: Agent
  /** Tool call that requested the operation and under which a pending approval is registered. */
  readonly callId: ToolCallId
  /** Tool name reported to the approval service. */
  readonly toolName: string
  /** Caller cancellation. */
  readonly signal: AbortSignal
}

/** Request for a UI tree snapshot of one target. */
export interface DeviceInspectRequest {
  readonly deviceId: DeviceId
  readonly targetId: TargetId
}

/** UI tree snapshot plus the model-visible XML the gateway rendered from it. */
export interface DeviceInspectResult {
  readonly snapshot: UiTreeSnapshot
  readonly xml: string
  /** Physical rectangles the provider must mask before returning any image of this target. */
  readonly sensitiveMaskRects: readonly PhysicalRect[]
}

/** Request for one redacted image of a target. */
export interface DeviceCaptureRequest {
  readonly deviceId: DeviceId
  readonly targetId: TargetId
}

/** One redacted, persisted image of a target. */
export interface DeviceCaptureResult {
  readonly target: DeviceTarget
  readonly attachment: ImageAttachmentRef
  readonly capturedAtMs: number
  readonly width: number
  readonly height: number
  /** Rectangles the provider masked in physical pixels. */
  readonly maskedRects: readonly PhysicalRect[]
}

/** Read-only shadow observation of a target for later duplex scheduling. */
export interface DeviceShadowRequest {
  readonly deviceId: DeviceId
  readonly targetId: TargetId
}

/** Summary of a target's current state without model-visible output. */
export interface ShadowObservation {
  readonly target: DeviceTarget
  readonly observedAtMs: number
  readonly seamContinuity: SeamContinuity
  /** Percentage of target pixels that changed since the previous observation, `0..100`. */
  readonly dirtyPct: number
  readonly summary: string
}

/** Provider-level action request after the gateway approved it. */
export interface DeviceProviderActRequest {
  readonly target: DeviceTarget
  readonly action: DeviceAction
  /** Snapshot the action's `shortId` values were resolved against; a provider that cannot honor it throws `DEVICE_STALE_SNAPSHOT`. */
  readonly snapshotId: SnapshotId
}

/** Raw provider outcome of one dispatched action. */
export interface DeviceProviderActOutcome {
  /** Human-readable result such as `Invoked "Save"`. */
  readonly detail: string
  readonly postSnapshot: UiTreeSnapshot
  readonly visual: VisualObservation
}

/** Request to perform one action through the gateway. */
export interface DeviceActRequest {
  readonly deviceId: DeviceId
  readonly target: DeviceTarget
  readonly snapshotId: SnapshotId
  readonly action: DeviceAction
  /** Pre-action snapshot the feedback diff uses as its baseline; omit to compare against nothing. */
  readonly baseline?: UiTreeSnapshot
  /**
   * Steering epoch the action was planned under. The gateway rejects a superseded epoch before
   * prompting and again before dispatch; omit to use the Agent's current epoch at dispatch.
   */
  readonly steeringEpoch?: SteeringEpoch
  /** Redacted target crop shown on the approval card while a high-risk action waits; never a raw screenshot. */
  readonly previewAttachment?: ImageAttachmentRef
  /** `full` forces the L3 full refresh; the default `auto` plans by observed change. */
  readonly explicitVisual?: 'auto' | 'full'
  /** `false` forces the L3 full refresh by disabling the sparse set-of-mark summary. */
  readonly explicitSom?: boolean
}

/** Canonical result of one action performed through the gateway. */
export interface DeviceActResult {
  readonly actionId: ActionId
  readonly audit: DeviceActionAuditRecord
  readonly tier: FeedbackTier
  /** Model-visible `<action_feedback>` XML. */
  readonly xml: string
  readonly detail: string
  readonly postSnapshot: UiTreeSnapshot
  readonly treeDiff: TreeDiff
  readonly visual: VisualObservation
  /** Redacted segment images in tier order; empty for L0. */
  readonly attachments: readonly ImageAttachmentRef[]
}

/** One attached device family implementation registered with the gateway. */
export interface DeviceProvider {
  readonly deviceId: DeviceId
  readonly displayName: string
  readonly capabilities: DeviceCapabilities
  /**
   * Lists addressable targets.
   * @param signal - caller cancellation.
   * @returns targets currently addressable on this device.
   */
  listTargets(signal: AbortSignal): Promise<readonly DeviceTarget[]>
  /**
   * Captures one UI tree snapshot.
   * @param request - target to inspect.
   * @param signal - caller cancellation.
   * @returns the snapshot; `seamContinuity` reports external drift since the previous snapshot.
   */
  inspectTree(request: DeviceInspectRequest, signal: AbortSignal): Promise<UiTreeSnapshot>
  /**
   * Captures one redacted image; the provider masks `sensitiveMaskRects` before persisting.
   * @param request - target to capture.
   * @param signal - caller cancellation.
   * @returns the persisted, redacted image.
   */
  capture(request: DeviceCaptureRequest, signal: AbortSignal): Promise<DeviceCaptureResult>
  /**
   * Performs an approved action and observes its result.
   * @param request - approved action and target.
   * @param signal - cancellation that stops foreground input immediately.
   * @returns the post-action snapshot and burst observation.
   */
  act(request: DeviceProviderActRequest, signal: AbortSignal): Promise<DeviceProviderActOutcome>
  /**
   * Observes a target without model-visible output.
   * @param request - target to observe.
   * @param signal - caller cancellation.
   * @returns the shadow observation.
   */
  observeShadow(request: DeviceShadowRequest, signal: AbortSignal): Promise<ShadowObservation>
  /**
   * Stops in-flight work for a superseded steering epoch, such as releasing physical input.
   * @param reason - human-readable interruption reason.
   */
  interrupt?(reason: string): void
}
