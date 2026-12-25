/** Windows 11 `DeviceProvider` implementation orchestrating isolated UIA, WGC/OCR, input, and overlay workers. */
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import {
  DeviceControlError,
  extractSensitiveMaskRects,
  SegmentId,
  type DeviceAction,
  type DeviceCapabilities,
  type DeviceCaptureRequest,
  type DeviceCaptureResult,
  type DeviceControlConfig,
  type DeviceId,
  type DeviceInspectRequest,
  type DeviceProvider,
  type DeviceProviderActOutcome,
  type DeviceProviderActRequest,
  type DeviceShadowRequest,
  type DeviceTarget,
  type PhysicalRect,
  type SeamContinuity,
  type ShadowObservation,
  type SnapshotId,
  type TargetId,
  type UiNode,
  type UiTreeSnapshot,
  type VisualLayout,
  type VisualObservation,
  type VisualSegment,
} from '@deepseek-ai/dsh-device-control'
import { assertNever, isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { UiaElementId, UiaSnapshotId } from '@deepseek-ai/node-addon-system/uia'
import type { DeviceWin32Config } from './config.ts'
import {
  buildSomBadges,
  computeSnapshotHash,
  isValidPngHeader,
  mapMaskRectsToNative,
  mapNormPointToPhysical,
  mapOcrWordsToNodes,
  mapTargetRecord,
  mapUiaSnapshot,
  parseOcrResult,
  parseUiaSnapshot,
  WIN32_DEVICE_ID,
} from './mapping.ts'
import type { Win32WorkerKind, Win32WorkerPort } from './worker-client.ts'

/** Dependency surface injected into {@link Win32DeviceProvider}. */
export interface Win32DeviceProviderDeps {
  /** Resolved provider configuration. */
  readonly config: DeviceWin32Config
  /** Reads the live gateway configuration so burst and feedback budgets stay single-sourced. */
  readonly getGatewayConfig: () => DeviceControlConfig
  /** Reads the optional attachment store used to persist redacted screenshots and burst composites. */
  readonly getAttachments: () => Pick<AttachmentStore, 'saveImage'> | undefined
  /** Creates an isolated worker port for each worker role. */
  readonly createWorker: (kind: Win32WorkerKind) => Win32WorkerPort
  /** Wall-clock millisecond source. */
  readonly now?: () => number
}

interface TargetState {
  target: DeviceTarget
  snapshotId: SnapshotId | undefined
  nativeSnapshotId: UiaSnapshotId | undefined
  elementIds: Map<string, UiaElementId>
  lastSnapshot: UiTreeSnapshot | undefined
  lastHash: string | undefined
  prevEndHash: string | undefined
  hasPreviousAnchor: boolean
  expiresAtMs: number
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asVisualLayout(value: unknown): VisualLayout {
  switch (value) {
    case 'static':
    case 'roi_strip_only':
    case 'anchor_with_roi_strip':
    case 'anchor_with_transition_strip':
      return value
    default:
      throw new DeviceControlError('Invalid burst layout returned by capture worker.', 'DEVICE_PROTOCOL_ERROR')
  }
}

function asSeamContinuity(value: unknown): SeamContinuity {
  switch (value) {
    case 'initial':
    case 'aligned':
    case 'external_drift_detected':
      return value
    default:
      throw new DeviceControlError('Invalid seam continuity returned by capture worker.', 'DEVICE_PROTOCOL_ERROR')
  }
}

function parseDirtyBoxes(value: unknown): PhysicalRect[] {
  if (!Array.isArray(value)) {
    throw new DeviceControlError('Invalid burst dirtyBoxes returned by capture worker.', 'DEVICE_PROTOCOL_ERROR')
  }
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.left !== 'number' || typeof entry.top !== 'number'
      || typeof entry.width !== 'number' || typeof entry.height !== 'number') {
      throw new DeviceControlError('Invalid dirty box returned by capture worker.', 'DEVICE_PROTOCOL_ERROR')
    }
    return { x: entry.left, y: entry.top, width: entry.width, height: entry.height }
  })
}

function hasNamedNonRootNode(nodes: readonly UiNode[]): boolean {
  return nodes.some(node => node.parentShortId !== undefined && node.name.trim().length > 0)
}

/**
 * Windows 11 `DeviceProvider` registering `win32:local` with isolated UIA, WGC/OCR, input/overlay,
 * and window-enumeration workers.
 */
export class Win32DeviceProvider implements DeviceProvider {
  readonly deviceId: DeviceId = WIN32_DEVICE_ID
  readonly displayName = 'Windows 11 desktop'
  readonly capabilities: DeviceCapabilities

  private readonly workers = new Map<Win32WorkerKind, Win32WorkerPort>()
  private readonly states = new Map<TargetId, TargetState>()
  private readonly targets = new Map<TargetId, DeviceTarget>()
  private readonly lifecycle = new AbortController()
  private readonly now: () => number
  private readonly activeInputAborts = new Set<AbortController>()
  private segmentSeq = 0

  constructor(private readonly deps: Win32DeviceProviderDeps) {
    this.now = deps.now ?? (() => Date.now())
    const { config } = deps
    this.capabilities = {
      supportsBackgroundSemantics: true,
      supportsBoundedMessageFallback: config.input.allowTier2PostClick,
      supportsPointerFallback: config.input.allowTier3SendInput,
      supportsHardwareKillSwitch: config.input.allowTier3SendInput,
      supportsOverlayPreview: config.overlay.enabled,
      supportsMultiFrameBurst: config.capture.enabled,
      supportsLocalOcr: config.ocr.enabled,
      supportsVirtualDisplay: false,
      supportsTouchGestures: false,
    }
  }

  private worker(kind: Win32WorkerKind): Win32WorkerPort {
    let instance = this.workers.get(kind)
    if (instance === undefined) {
      instance = this.deps.createWorker(kind)
      this.workers.set(kind, instance)
    }
    return instance
  }

  /**
   * Verify required native worker capabilities during plugin startup.
   * @param signal - startup cancellation signal.
   */
  async probe(signal: AbortSignal): Promise<void> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const uia = await this.worker('uia').request('uia_capabilities', {}, combined)
    if (uia.uia !== true) {
      throw new DeviceControlError('Invalid UIA capability response from win32 worker.', 'DEVICE_PROTOCOL_ERROR')
    }
    if (this.deps.config.capture.enabled) {
      const cap = await this.worker('capture').request('capture_capabilities', {}, combined)
      if (cap.capture !== true) {
        throw new DeviceControlError('Window capture is unavailable in this Windows session.', 'DEVICE_UNAVAILABLE')
      }
    }
    if (this.deps.config.ocr.enabled) {
      const ocr = await this.worker('capture').request('ocr_capabilities', {}, combined)
      if (ocr.ocr !== true) {
        throw new DeviceControlError('Local OCR requires package identity and an installed Windows OCR language.', 'DEVICE_UNAVAILABLE')
      }
    }
  }

  /** @inheritdoc */
  async listTargets(signal: AbortSignal): Promise<readonly DeviceTarget[]> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const response = await this.worker('windows').request('list_windows', {}, combined)
    if (!Array.isArray(response.windows)) {
      throw new DeviceControlError('Invalid window list returned by Windows enumeration helper.', 'DEVICE_PROTOCOL_ERROR')
    }
    const list: DeviceTarget[] = []
    this.targets.clear()
    for (const entry of response.windows) {
      if (!isRecord(entry)) {
        throw new DeviceControlError('Invalid window entry returned by Windows enumeration helper.', 'DEVICE_PROTOCOL_ERROR')
      }
      const target = mapTargetRecord(entry, this.deviceId)
      list.push(target)
      this.targets.set(target.targetId, target)
    }
    return list
  }

  private requireTarget(targetId: TargetId): DeviceTarget {
    const target = this.targets.get(targetId) ?? this.states.get(targetId)?.target
    if (target === undefined) {
      throw new DeviceControlError(`Win32 target "${targetId}" is not available. List targets first.`, 'DEVICE_TARGET_UNAVAILABLE')
    }
    return target
  }

  private requireWin32Meta(target: DeviceTarget): NonNullable<DeviceTarget['win32']> {
    if (target.win32 === undefined) {
      throw new DeviceControlError(`Target "${target.targetId}" has no Win32 window metadata.`, 'DEVICE_INVALID_ARGS')
    }
    return target.win32
  }

  private async captureUiaSnapshot(
    target: DeviceTarget,
    signal: AbortSignal,
    priorHash: string | undefined,
  ) {
    const meta = this.requireWin32Meta(target)
    const raw = await this.worker('uia').request('uia_snapshot', { windowHandle: meta.windowHandle }, signal)
    const uiaSnapshot = parseUiaSnapshot(raw)
    let ocrNodes: UiNode[] = []
    if (this.deps.config.ocr.enabled && this.deps.config.ocr.fallbackForEmptyTree) {
      const prelim = mapUiaSnapshot(uiaSnapshot, target, 'initial', this.now())
      if (!hasNamedNonRootNode(prelim.snapshot.nodes)) {
        const ocrRaw = await this.worker('capture').request('ocr_window', {
          windowHandle: meta.windowHandle,
          processId: meta.processId,
        }, signal)
        ocrNodes = mapOcrWordsToNodes(parseOcrResult(ocrRaw), target.bounds, prelim.snapshot.nodes.length + 1)
      }
    }
    const base = mapUiaSnapshot(uiaSnapshot, target, 'initial', this.now(), ocrNodes)
    const hash = computeSnapshotHash(base.snapshot)
    const seamContinuity: SeamContinuity = priorHash === undefined
      ? 'initial'
      : hash === priorHash
        ? 'aligned'
        : 'external_drift_detected'
    return {
      snapshot: { ...base.snapshot, seamContinuity },
      nativeSnapshotId: uiaSnapshot.snapshotId,
      elementIds: base.elementIds,
      hash,
    }
  }

  /** @inheritdoc */
  async inspectTree(request: DeviceInspectRequest, signal: AbortSignal): Promise<UiTreeSnapshot> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const target = this.requireTarget(request.targetId)
    const previous = this.states.get(target.targetId)
    const captured = await this.captureUiaSnapshot(target, combined, previous?.lastHash)
    this.states.set(target.targetId, {
      target,
      snapshotId: captured.snapshot.snapshotId,
      nativeSnapshotId: captured.nativeSnapshotId,
      elementIds: captured.elementIds,
      lastSnapshot: captured.snapshot,
      lastHash: captured.hash,
      prevEndHash: previous?.prevEndHash,
      hasPreviousAnchor: previous?.hasPreviousAnchor ?? false,
      expiresAtMs: this.now() + this.deps.config.uia.snapshotTtlMs,
    })
    return captured.snapshot
  }

  /** @inheritdoc */
  async capture(request: DeviceCaptureRequest, signal: AbortSignal): Promise<DeviceCaptureResult> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    if (!this.deps.config.capture.enabled) {
      throw new DeviceControlError('Window capture is disabled by device-win32 configuration.', 'DEVICE_UNSUPPORTED_ACTION')
    }
    const attachments = this.deps.getAttachments()
    if (attachments === undefined) {
      throw new DeviceControlError('Window capture requires the attachment service.', 'DEVICE_UNAVAILABLE')
    }
    const target = this.requireTarget(request.targetId)
    const meta = this.requireWin32Meta(target)
    const gatewayConfig = this.deps.getGatewayConfig()
    let state = this.states.get(target.targetId)
    if (state?.lastSnapshot === undefined || this.now() >= state.expiresAtMs) {
      await this.inspectTree({ deviceId: request.deviceId, targetId: target.targetId }, combined)
      state = this.states.get(target.targetId)
    }
    /* v8 ignore next -- inspectTree above populates lastSnapshot before capture continues. */
    const maskedRects = state?.lastSnapshot === undefined
      ? []
      : extractSensitiveMaskRects(state.lastSnapshot, gatewayConfig)
    const nativeMasks = mapMaskRectsToNative(maskedRects, target.bounds)
    const raw = await this.worker('capture').request('capture_window', {
      windowHandle: meta.windowHandle,
      processId: meta.processId,
      ...(nativeMasks.length === 0 ? {} : { maskRects: nativeMasks.map(rect => ({ ...rect })) }),
    }, combined)
    if (typeof raw.pngBase64 !== 'string' || typeof raw.sourceWidth !== 'number' || typeof raw.sourceHeight !== 'number') {
      throw new DeviceControlError('Capture worker returned an invalid screenshot payload.', 'DEVICE_PROTOCOL_ERROR')
    }
    const data = Buffer.from(raw.pngBase64, 'base64')
    if (data.byteLength > this.deps.config.capture.maxImageBytes || !isValidPngHeader(data)) {
      throw new DeviceControlError('Captured screenshot failed PNG header or size validation.', 'DEVICE_PROTOCOL_ERROR')
    }
    const attachment = await attachments.saveImage({ data, mediaType: 'image/png', name: 'device-capture.png' })
    return {
      target,
      attachment,
      capturedAtMs: this.now(),
      width: raw.sourceWidth,
      height: raw.sourceHeight,
      maskedRects,
    }
  }

  private overlayPayload(target: DeviceTarget, label: string, point?: { x: number; y: number }): Record<string, JsonValue> | undefined {
    if (!this.deps.config.overlay.enabled) return undefined
    return {
      left: target.bounds.x,
      top: target.bounds.y,
      width: target.bounds.width,
      height: target.bounds.height,
      theme: this.deps.config.overlay.theme,
      label: label.slice(0, 120),
      ...(point === undefined ? {} : { crosshairX: target.bounds.x + point.x, crosshairY: target.bounds.y + point.y }),
    }
  }

  private async dispatchAction(
    state: TargetState,
    action: DeviceAction,
    nativeSnapshotId: UiaSnapshotId,
    elementIds: Map<string, UiaElementId>,
    lastSnapshot: UiTreeSnapshot | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    const target = state.target
    const meta = this.requireWin32Meta(target)
    const resolveElement = (shortId: string): UiaElementId => {
      const id = elementIds.get(shortId)
      if (id === undefined) {
        throw new DeviceControlError(`Control "${shortId}" is absent from the active snapshot.`, 'DEVICE_STALE_SNAPSHOT')
      }
      return id
    }
    const runTier3 = async (operation: string, args: Record<string, JsonValue>, label: string, point?: { x: number; y: number }) => {
      if (!this.deps.config.input.allowTier3SendInput) {
        throw new DeviceControlError('Tier-3 SendInput actions are disabled by device-win32 configuration.', 'DEVICE_UNSUPPORTED_ACTION')
      }
      const controller = new AbortController()
      this.activeInputAborts.add(controller)
      const inputSignal = AbortSignal.any([signal, controller.signal])
      const overlay = this.overlayPayload(target, label, point)
      try {
        await this.worker('input').request(operation, {
          windowHandle: meta.windowHandle,
          processId: meta.processId,
          ...args,
          ...(overlay === undefined ? {} : { overlay }),
        }, inputSignal)
      } finally {
        this.activeInputAborts.delete(controller)
      }
    }
    switch (action.type) {
      case 'invoke': {
        await this.worker('uia').request('uia_invoke', { snapshotId: nativeSnapshotId, elementId: resolveElement(action.shortId) }, signal)
        return `Invoked control ${action.shortId}`
      }
      case 'set_value': {
        await this.worker('uia').request('uia_set_value', {
          snapshotId: nativeSnapshotId,
          elementId: resolveElement(action.shortId),
          value: action.value,
        }, signal)
        return `Set value of control ${action.shortId}`
      }
      case 'toggle': {
        await this.worker('uia').request('uia_toggle', { snapshotId: nativeSnapshotId, elementId: resolveElement(action.shortId) }, signal)
        return `Toggled control ${action.shortId}`
      }
      case 'select': {
        const chosen = action.itemShortId ?? action.shortId
        await this.worker('uia').request('uia_select', { snapshotId: nativeSnapshotId, elementId: resolveElement(chosen) }, signal)
        return `Selected control ${chosen}`
      }
      case 'expand_collapse': {
        const node = lastSnapshot?.nodes.find(entry => entry.shortId === action.shortId)
        /* v8 ignore next -- inspectTree populates lastSnapshot before act can succeed. */
        const expand = !(node?.state.split(',').includes('expanded') ?? false)
        await this.worker('uia').request('uia_expand_collapse', {
          snapshotId: nativeSnapshotId,
          elementId: resolveElement(action.shortId),
          expand,
        }, signal)
        return `${expand ? 'Expanded' : 'Collapsed'} control ${action.shortId}`
      }
      case 'scroll': {
        const amount = action.amount >= 5 ? 'large' : 'small'
        await this.worker('uia').request('uia_scroll', {
          snapshotId: nativeSnapshotId,
          elementId: resolveElement(action.shortId),
          direction: action.direction,
          amount,
        }, signal)
        return `Scrolled control ${action.shortId} ${action.direction}`
      }
      case 'window_op': {
        await this.worker('uia').request('uia_window_op', { snapshotId: nativeSnapshotId, op: action.op }, signal)
        return `Applied window operation ${action.op}`
      }
      case 'post_click': {
        if (!this.deps.config.input.allowTier2PostClick) {
          throw new DeviceControlError('Tier-2 post_click is disabled by device-win32 configuration.', 'DEVICE_UNSUPPORTED_ACTION')
        }
        const node = lastSnapshot?.nodes.find(entry => entry.shortId === action.shortId)
        if (node === undefined) {
          throw new DeviceControlError(`Control "${action.shortId}" is absent from the active snapshot.`, 'DEVICE_STALE_SNAPSHOT')
        }
        const centerX = Math.max(0, Math.round(node.physicalBox.x - target.bounds.x + node.physicalBox.width / 2))
        const centerY = Math.max(0, Math.round(node.physicalBox.y - target.bounds.y + node.physicalBox.height / 2))
        await this.worker('input').request('post_click', {
          windowHandle: meta.windowHandle,
          processId: meta.processId,
          x: centerX,
          y: centerY,
          button: 'left',
        }, signal)
        return `Posted click to control ${action.shortId}`
      }
      case 'pointer_click': {
        const pt = mapNormPointToPhysical(action.point, target.bounds)
        await runTier3('pointer_click', { x: pt.x, y: pt.y, button: action.button }, `Click ${action.button}`, pt)
        return `Clicked (${action.point[0]}, ${action.point[1]}) with ${action.button} button`
      }
      case 'pointer_drag': {
        const from = mapNormPointToPhysical(action.from, target.bounds)
        const to = mapNormPointToPhysical(action.to, target.bounds)
        await runTier3('pointer_drag', { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, button: action.button }, `Drag ${action.button}`, to)
        return `Dragged (${action.from[0]}, ${action.from[1]}) to (${action.to[0]}, ${action.to[1]})`
      }
      case 'pointer_scroll': {
        const pt = mapNormPointToPhysical(action.point, target.bounds)
        await runTier3('pointer_scroll', { x: pt.x, y: pt.y, direction: action.direction, amount: action.amount }, `Scroll ${action.direction}`, pt)
        return `Scrolled ${action.direction} by ${action.amount} at (${action.point[0]}, ${action.point[1]})`
      }
      case 'key_combo': {
        await runTier3('key_combo', { keys: [...action.keys] }, `Keys ${action.keys.join('+')}`)
        return `Pressed key combo ${action.keys.join('+')}`
      }
      case 'type_text': {
        await runTier3('type_text', { text: action.text }, 'Type text')
        return 'Typed text'
      }
      case 'touch_tap':
      case 'touch_swipe':
      case 'touch_long_press':
      case 'device_key':
      case 'launch_app':
        throw new DeviceControlError(`Action "${action.type}" is not supported on Windows 11 desktop targets.`, 'DEVICE_UNSUPPORTED_ACTION')
      /* v8 ignore next -- DeviceAction is a closed union handled exhaustively above. */
      default:
        assertNever(action, 'DeviceAction')
    }
  }

  private async runPostBurst(
    state: TargetState,
    postSnapshot: UiTreeSnapshot,
    signal: AbortSignal,
  ): Promise<{ visual: VisualObservation; seamContinuity: SeamContinuity | undefined }> {
    if (!this.deps.config.capture.enabled) {
      return {
        visual: { segments: [], quiet: true, observedMs: 0 },
        seamContinuity: undefined,
      }
    }
    const meta = this.requireWin32Meta(state.target)
    const gatewayConfig = this.deps.getGatewayConfig()
    const maskedRects = extractSensitiveMaskRects(postSnapshot, gatewayConfig)
    const nativeMasks = mapMaskRectsToNative(maskedRects, state.target.bounds)
    const somMaxBadges = gatewayConfig.feedback.somMaxBadges
    const somBadges = buildSomBadges(postSnapshot.nodes, state.target.bounds, somMaxBadges)
    const raw = await this.worker('capture').request('capture_burst', {
      windowHandle: meta.windowHandle,
      processId: meta.processId,
      maxObserveMs: gatewayConfig.burst.maxObserveMs,
      quietMs: gatewayConfig.burst.quietMs,
      minKeyframeGapMs: gatewayConfig.burst.minKeyframeGapMs,
      maxKeyframes: gatewayConfig.burst.maxKeyframes,
      minDirtyRatio: gatewayConfig.burst.minDirtyRatio,
      maxAlignedHamming: gatewayConfig.burst.maxAlignedHamming,
      hasPreviousAnchor: state.hasPreviousAnchor,
      ...(state.prevEndHash === undefined ? {} : { prevEndHash: state.prevEndHash }),
      ...(nativeMasks.length === 0 ? {} : { maskRects: nativeMasks.map(rect => ({ ...rect })) }),
      ...(somBadges.length === 0 ? {} : {
        somBadges: somBadges.map(badge => ({ ...badge })),
        somTheme: this.deps.config.overlay.theme,
        somMaxBadges,
      }),
    }, signal)
    const layout = asVisualLayout(raw.layout)
    const seamContinuity = asSeamContinuity(raw.seamContinuity)
    const dirtyPct = typeof raw.dirtyPct === 'number' && Number.isFinite(raw.dirtyPct) ? raw.dirtyPct : 0
    const dirtyBoxes = parseDirtyBoxes(raw.dirtyBoxes)
    const quiet = raw.quiet === true
    const observedMs = typeof raw.observedMs === 'number' && Number.isFinite(raw.observedMs) ? raw.observedMs : 0
    if (typeof raw.endHash === 'string' && /^[0-9a-f]{16}$/u.test(raw.endHash)) {
      state.prevEndHash = raw.endHash
    }
    const segments: VisualSegment[] = []
    if (layout !== 'static') {
      if (typeof raw.pngBase64 !== 'string') {
        throw new DeviceControlError('Burst capture omitted PNG bytes for a non-static layout.', 'DEVICE_PROTOCOL_ERROR')
      }
      const data = Buffer.from(raw.pngBase64, 'base64')
      if (data.byteLength > this.deps.config.capture.maxImageBytes || !isValidPngHeader(data)) {
        throw new DeviceControlError('Burst composite failed PNG header or size validation.', 'DEVICE_PROTOCOL_ERROR')
      }
      const attachments = this.deps.getAttachments()
      if (attachments === undefined) {
        throw new DeviceControlError('Burst image persistence requires the attachment service.', 'DEVICE_UNAVAILABLE')
      }
      const attachment = await attachments.saveImage({ data, mediaType: 'image/png', name: 'device-burst.png' })
      state.hasPreviousAnchor = true
      segments.push({
        segmentId: SegmentId(`seg-${++this.segmentSeq}`),
        layout,
        dirtyPct,
        dirtyBoxes,
        attachment,
      })
    } else {
      segments.push({
        segmentId: SegmentId(`seg-${++this.segmentSeq}`),
        layout: 'static',
        dirtyPct: 0,
        dirtyBoxes: [],
      })
    }
    return { visual: { segments, quiet, observedMs }, seamContinuity }
  }

  /** @inheritdoc */
  async act(request: DeviceProviderActRequest, signal: AbortSignal): Promise<DeviceProviderActOutcome> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const requestMeta = this.requireWin32Meta(request.target)
    const state = this.states.get(request.target.targetId)
    if (state === undefined
      || state.snapshotId !== request.snapshotId
      || state.nativeSnapshotId === undefined
      || this.now() >= state.expiresAtMs) {
      throw new DeviceControlError('The planned snapshot is stale or expired. Inspect the target again before acting.', 'DEVICE_STALE_SNAPSHOT')
    }
    const tracked = state.target
    const trackedMeta = this.requireWin32Meta(tracked)
    if (requestMeta.windowHandle !== trackedMeta.windowHandle
      || requestMeta.processId !== trackedMeta.processId
      || requestMeta.windowClass !== trackedMeta.windowClass
      || request.target.appIdentifier !== tracked.appIdentifier) {
      throw new DeviceControlError('The supplied target does not match the inspected target.', 'DEVICE_INVALID_ARGS')
    }
    const nativeSnapshotId = state.nativeSnapshotId
    const elementIds = state.elementIds
    const lastSnapshot = state.lastSnapshot
    const priorHash = state.lastHash
    // Consume the snapshot before dispatch so retries or concurrent actions cannot reuse it.
    state.snapshotId = undefined
    state.nativeSnapshotId = undefined
    state.elementIds = new Map()

    const detail = await this.dispatchAction(state, request.action, nativeSnapshotId, elementIds, lastSnapshot, combined)
    const refreshed = await this.captureUiaSnapshot(tracked, combined, priorHash)
    const burst = await this.runPostBurst(state, refreshed.snapshot, combined)
    const postSnapshot: UiTreeSnapshot = {
      ...refreshed.snapshot,
      seamContinuity: burst.seamContinuity ?? refreshed.snapshot.seamContinuity,
    }
    state.snapshotId = postSnapshot.snapshotId
    state.nativeSnapshotId = refreshed.nativeSnapshotId
    state.elementIds = refreshed.elementIds
    state.lastSnapshot = postSnapshot
    state.lastHash = refreshed.hash
    state.expiresAtMs = this.now() + this.deps.config.uia.snapshotTtlMs
    return { detail, postSnapshot, visual: burst.visual }
  }

  /** @inheritdoc */
  async observeShadow(request: DeviceShadowRequest, signal: AbortSignal): Promise<ShadowObservation> {
    const combined = AbortSignal.any([signal, this.lifecycle.signal])
    const target = this.requireTarget(request.targetId)
    let state = this.states.get(target.targetId)
    if (this.deps.config.capture.enabled) {
      if (state?.lastSnapshot === undefined || this.now() >= state.expiresAtMs) {
        await this.inspectTree({ deviceId: request.deviceId, targetId: target.targetId }, combined)
        state = this.states.get(target.targetId)
      }
      const meta = this.requireWin32Meta(target)
      const gatewayConfig = this.deps.getGatewayConfig()
      /* v8 ignore next -- inspectTree above populates lastSnapshot before shadow capture continues. */
      const maskedRects = state?.lastSnapshot === undefined
        ? []
        : extractSensitiveMaskRects(state.lastSnapshot, gatewayConfig)
      const nativeMasks = mapMaskRectsToNative(maskedRects, target.bounds)
      const raw = await this.worker('capture').request('capture_burst', {
        windowHandle: meta.windowHandle,
        processId: meta.processId,
        maxObserveMs: gatewayConfig.burst.maxObserveMs,
        quietMs: gatewayConfig.burst.quietMs,
        /* v8 ignore next -- inspectTree above initializes state before shadow capture continues. */
        hasPreviousAnchor: state?.hasPreviousAnchor ?? false,
        ...(state?.prevEndHash === undefined ? {} : { prevEndHash: state.prevEndHash }),
        ...(nativeMasks.length === 0 ? {} : { maskRects: nativeMasks.map(rect => ({ ...rect })) }),
      }, combined)
      const seamContinuity = asSeamContinuity(raw.seamContinuity)
      const dirtyPct = typeof raw.dirtyPct === 'number' && Number.isFinite(raw.dirtyPct) ? raw.dirtyPct : 0
      if (state !== undefined && typeof raw.endHash === 'string' && /^[0-9a-f]{16}$/u.test(raw.endHash)) {
        state.prevEndHash = raw.endHash
      }
      return {
        target,
        observedAtMs: this.now(),
        seamContinuity,
        dirtyPct,
        summary: `Shadow burst observed ${dirtyPct}% changed pixels (${seamContinuity}).`,
      }
    }
    const raw = await this.worker('uia').request('uia_snapshot', { windowHandle: this.requireWin32Meta(target).windowHandle }, combined)
    const mapped = mapUiaSnapshot(parseUiaSnapshot(raw), target, 'initial', this.now())
    const hash = computeSnapshotHash(mapped.snapshot)
    const seamContinuity: SeamContinuity = state?.lastHash === undefined
      ? 'initial'
      : hash === state.lastHash
        ? 'aligned'
        : 'external_drift_detected'
    if (state !== undefined) {
      state.lastHash = hash
      state.lastSnapshot = { ...mapped.snapshot, seamContinuity }
    }
    return {
      target,
      observedAtMs: this.now(),
      seamContinuity,
      dirtyPct: seamContinuity === 'aligned' ? 0 : 100,
      summary: `Shadow UIA check (${seamContinuity}).`,
    }
  }

  /** @inheritdoc */
  interrupt(reason: string): void {
    const error = new DeviceControlError(reason || 'Interrupted by steering epoch change.', 'DEVICE_INTERRUPTED_BY_USER')
    for (const controller of this.activeInputAborts) {
      controller.abort(error)
    }
  }

  /** Dispose all owned worker processes and clear retained target snapshots. */
  async dispose(): Promise<void> {
    this.lifecycle.abort(new DeviceControlError('The Win32 device provider was disposed.', 'DEVICE_DISPOSED'))
    this.interrupt('The Win32 device provider was disposed.')
    this.states.clear()
    this.targets.clear()
    const owned = [...this.workers.values()]
    this.workers.clear()
    const results = await Promise.allSettled(owned.map(worker => worker.dispose()))
    const failures = results
      .filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
      .map((entry): Error => entry.reason instanceof Error ? entry.reason : new Error(String(entry.reason)))
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Win32 device provider workers did not all exit cleanly')
    }
  }
}
