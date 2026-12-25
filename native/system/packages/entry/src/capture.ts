/** Lazy Windows window capture; synchronous calls belong in an isolated helper process. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Source-frame pixel rectangle with non-negative integer coordinates. */
export interface CaptureRegionInput {
  left: number
  top: number
  width: number
  height: number
}

/** Accent palette of Set-of-Mark badges: `day` is Klein Blue `#002FA7`, `night` is Mecha Red `#E62E2D`. */
export type SomTheme = 'day' | 'night'

/** One numbered badge drawn at the corners of its source-frame target rectangle. */
export interface SomBadge extends CaptureRegionInput {
  /** 1–4 ASCII letters, digits, or `+-.:%/` characters. */
  label: string
}

/** Explicit window identity and bounds for one unscaled PNG capture. */
export interface WindowCaptureOptions {
  windowHandle: string
  processId: number
  /** Source-frame pixels; absent selects the complete window frame. */
  region?: { left: number; top: number; width: number; height: number }
  /** Maximum pixels in the complete source frame, including pixels outside the requested region. */
  maxFramePixels: number
  /** Maximum pixels in the selected image. */
  maxImagePixels: number
  /** Maximum width or height of both the source frame and the selected image. */
  maxDimension: number
  maxImageBytes: number
  timeoutMs: number
  /** Source-frame rectangles painted `#0B0D11` before encoding; the window rectangle is pinned across acquisition. */
  maskRects?: CaptureRegionInput[]
  /** Numbered marks drawn after masking; at most 256 badges and at most `somMaxBadges` pills. */
  somBadges?: SomBadge[]
  /** Badge accent palette; `day` when absent. */
  somTheme?: SomTheme
  /** Most badge pills to draw, 0–256; 40 when absent. */
  somMaxBadges?: number
}

/** Observation window and fusion inputs of one multi-frame burst capture. */
export interface BurstCaptureOptions {
  windowHandle: string
  processId: number
  /** Longest observation including the first frame wait, 1–300000 ms; the caller owns the process-level timeout. */
  maxObserveMs: number
  /** Silence after the last meaningful change that ends the observation early; shorter than `maxObserveMs`. */
  quietMs: number
  /** Maximum pixels in one complete source frame. */
  maxFramePixels: number
  /** Maximum pixels in the composite image; the settled frame alone must fit. */
  maxImagePixels: number
  /** Maximum width or height of the source frame and the composite image. */
  maxDimension: number
  maxImageBytes: number
  /** `endHash` of the previous segment; an aligned first frame is then omitted from the ROI strip. */
  prevEndHash?: string
  /** Minimum gap between retained intermediate keyframes, 0–60000 ms. */
  minKeyframeGapMs?: number
  /** Maximum keyframes retained including endpoints, 1–32. */
  maxKeyframes?: number
  /** Minimum dirty tile fraction in `0..1`; scaled to percentage `0..100` in native fusion. */
  minDirtyRatio?: number
  /** Maximum dHash Hamming distance considered aligned with `prevEndHash`, 0–64. */
  maxAlignedHamming?: number
  /** Whether the caller still holds the previous segment's anchor image; defaults to `prevEndHash !== undefined`. */
  hasPreviousAnchor?: boolean
  /** Source-frame rectangles painted `#0B0D11` on every frame before diffing. */
  maskRects?: CaptureRegionInput[]
  /** Numbered marks drawn on the settled anchor frame. */
  somBadges?: SomBadge[]
  somTheme?: SomTheme
  somMaxBadges?: number
}

/** Composite layout chosen from the observed change. */
export type BurstLayout = 'static' | 'roi_strip_only' | 'anchor_with_roi_strip' | 'anchor_with_transition_strip'
/** How the first frame relates to the previous segment's final frame. */
export type SeamContinuity = 'initial' | 'aligned' | 'external_drift_detected'

/** Result of one burst observation; `png` is absent when nothing changed and the segment continues. */
export interface BurstCaptureResult {
  windowHandle: string
  processId: number
  sourceWidth: number
  sourceHeight: number
  layout: BurstLayout
  seamContinuity: SeamContinuity
  /** Percentage of 32px tiles that changed at any point of the burst, `0..100`. */
  dirtyPct: number
  /** Pixel rectangles covering every changed region of the source frame. */
  dirtyBoxes: { left: number; top: number; width: number; height: number }[]
  /** Frames the observation folded in, including dropped noise and coalesced jitter. */
  keyframesCaptured: number
  /** Frames dropped as noise, coalesced jitter, or beyond the keyframe cap. */
  keyframesDeduped: number
  /** True when `quietMs` elapsed after the last meaningful change; false when `maxObserveMs` ended the observation. */
  quiet: boolean
  observedMs: number
  /** 16 lowercase hex digits of the settled final frame's difference hash; pass it as the next `prevEndHash`. */
  endHash: string
  /** Native size of the settled final frame, which starts at `(0, 0)` of every non-strip composite. */
  anchorWidth: number
  anchorHeight: number
  /** Composite PNG; absent for `static` layouts. */
  png?: Uint8Array
}

/** Captured source identity and PNG bytes; consumers still perform bounded image decoding before use. */
export interface CapturedWindow {
  windowHandle: string
  processId: number
  sourceWidth: number
  sourceHeight: number
  region: { left: number; top: number; width: number; height: number }
  png: Uint8Array
}

/** Expected failures from validation, native loading, window capture, and the addon protocol. */
export type CaptureErrorCode =
  | 'CAPTURE_INVALID_ARGUMENT' | 'CAPTURE_UNAVAILABLE' | 'CAPTURE_WINDOW_UNAVAILABLE'
  | 'CAPTURE_ACCESS_DENIED' | 'CAPTURE_TIMEOUT' | 'CAPTURE_RESULT_LIMIT'
  | 'CAPTURE_OPERATION_FAILED' | 'CAPTURE_WORKER_FAILED'
  | 'CAPTURE_PROTOCOL_ERROR' | 'CAPTURE_UNSUPPORTED_PLATFORM'
  /** The window moved or resized while a masked frame was acquired; discard the pixels and capture again. */
  | 'CAPTURE_TOCTOU_RETRY_REQUIRED'

/** Standalone native-package error; Harness consumers translate it at their dependency boundary. */
export class CaptureError extends Error {
  override readonly name = 'CaptureError'
  constructor(readonly code: CaptureErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativeCapture {
  captureSupported(): unknown
  captureWindow(options: WindowCaptureOptions): unknown
  /** Multi-frame observation; absent from addons that predate it. */
  captureBurst?(options: BurstCaptureOptions): unknown
}

const NATIVE_CODES: ReadonlySet<string> = new Set([
  'CAPTURE_INVALID_ARGUMENT', 'CAPTURE_UNAVAILABLE', 'CAPTURE_WINDOW_UNAVAILABLE',
  'CAPTURE_ACCESS_DENIED', 'CAPTURE_TIMEOUT', 'CAPTURE_RESULT_LIMIT',
  'CAPTURE_OPERATION_FAILED', 'CAPTURE_WORKER_FAILED', 'CAPTURE_TOCTOU_RETRY_REQUIRED',
])
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_OVERLAYS = 256
const LAYOUTS: ReadonlySet<string> = new Set(['static', 'roi_strip_only', 'anchor_with_roi_strip', 'anchor_with_transition_strip'])
const SEAMS: ReadonlySet<string> = new Set(['initial', 'aligned', 'external_drift_detected'])
const DIVIDER_AND_HEADER = 16

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nativeModule(value: unknown): value is NativeCapture {
  return object(value) && typeof value.captureSupported === 'function' && typeof value.captureWindow === 'function'
}

function integer(value: unknown, maximum: number, minimum = 1): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

function windowHandle(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(value)) return false
  const handle = BigInt(value)
  return handle > 0n && handle <= 0xffffffffffffffffn
}

function region(value: unknown): value is CapturedWindow['region'] {
  return object(value) && integer(value.left, 0x7fffffff, 0) && integer(value.top, 0x7fffffff, 0)
    && integer(value.width, 0x7fffffff) && integer(value.height, 0x7fffffff)
}

function sourceRegion(value: unknown): value is CaptureRegionInput {
  return region(value)
}

function somBadge(value: unknown): value is SomBadge {
  return object(value) && typeof value.label === 'string' && /^[A-Za-z0-9+\-.:%/]{1,4}$/u.test(value.label) && sourceRegion(value)
}

function overlays(options: { maskRects?: unknown; somBadges?: unknown; somTheme?: unknown; somMaxBadges?: unknown }):
  Pick<WindowCaptureOptions, 'maskRects' | 'somBadges' | 'somTheme' | 'somMaxBadges'> {
  const { maskRects, somBadges, somTheme, somMaxBadges } = options
  if (maskRects !== undefined && (!Array.isArray(maskRects) || maskRects.length > MAX_OVERLAYS
    || !maskRects.every(sourceRegion))) invalid('Invalid capture mask rectangles.')
  if (somBadges !== undefined && (!Array.isArray(somBadges) || somBadges.length > MAX_OVERLAYS
    || !somBadges.every(somBadge))) {
    invalid('Invalid Set-of-Mark badges.')
  }
  if (somTheme !== undefined && somTheme !== 'day' && somTheme !== 'night') {
    invalid('Invalid Set-of-Mark theme.')
  }
  if (somMaxBadges !== undefined && !integer(somMaxBadges, 256, 0)) invalid('Invalid Set-of-Mark badge cap.')
  const copy = (value: CaptureRegionInput): CaptureRegionInput => ({ left: value.left, top: value.top, width: value.width, height: value.height })
  return {
    ...(maskRects === undefined ? {} : { maskRects: maskRects.map(copy) }),
    ...(somBadges === undefined ? {} : { somBadges: somBadges.map((badge: SomBadge) => ({ ...copy(badge), label: badge.label })) }),
    ...(somTheme === undefined ? {} : { somTheme }),
    ...(somMaxBadges === undefined ? {} : { somMaxBadges }),
  }
}

function supportedPlatform(): boolean {
  return process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')
}

function invalid(message: string): never { throw new CaptureError('CAPTURE_INVALID_ARGUMENT', message) }
function protocol(message: string): never { throw new CaptureError('CAPTURE_PROTOCOL_ERROR', message) }

function loadBinding(): NativeCapture {
  if (!supportedPlatform()) {
    throw new CaptureError('CAPTURE_UNSUPPORTED_PLATFORM', 'Window capture requires Windows x64 or arm64.')
  }
  let binding: unknown
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
    binding = require(join(dirname(manifest), 'bin', 'uia.node'))
  } catch (cause) {
    throw new CaptureError('CAPTURE_UNAVAILABLE', 'The prebuilt Windows capture addon could not be loaded.', { cause })
  }
  if (!nativeModule(binding)) {
    protocol('The Windows addon has no compatible window-capture interface.')
  }
  return binding
}

function callNative(operation: () => unknown): unknown {
  try {
    return operation()
  } catch (cause) {
    throw new CaptureError('CAPTURE_WORKER_FAILED', 'The capture addon failed outside its response protocol.', { cause })
  }
}

function nativeFailure(value: unknown): never {
  if (!object(value) || typeof value.code !== 'string' || !NATIVE_CODES.has(value.code)
    || typeof value.message !== 'string' || value.message.length > 32_768) {
    protocol('The capture addon returned an invalid error.')
  }
  throw new CaptureError(value.code as CaptureErrorCode, value.message)
}

function validateCapture(value: unknown, options: WindowCaptureOptions): CapturedWindow {
  if (!object(value) || !windowHandle(value.windowHandle) || BigInt(value.windowHandle) !== BigInt(options.windowHandle)
    || !integer(value.processId, 0xffffffff) || value.processId !== options.processId
    || !integer(value.sourceWidth, options.maxDimension) || !integer(value.sourceHeight, options.maxDimension)
    || value.sourceWidth * value.sourceHeight > options.maxFramePixels || !region(value.region)
    || value.region.left + value.region.width > value.sourceWidth
    || value.region.top + value.region.height > value.sourceHeight
    || value.region.width > options.maxDimension || value.region.height > options.maxDimension
    || value.region.width * value.region.height > options.maxImagePixels) {
    protocol('The capture addon returned an invalid window identity, frame, or region.')
  }
  const expected = options.region ?? { left: 0, top: 0, width: value.sourceWidth, height: value.sourceHeight }
  if (value.region.left !== expected.left || value.region.top !== expected.top
    || value.region.width !== expected.width || value.region.height !== expected.height) {
    protocol('The capture addon returned a different region from the requested window pixels.')
  }
  if (!Buffer.isBuffer(value.png) || value.png.length < 33 || value.png.length > options.maxImageBytes
    || !value.png.subarray(0, 8).equals(PNG_SIGNATURE)
    || value.png.readUInt32BE(8) !== 13 || value.png.readUInt32BE(12) !== 0x49484452
    || value.png.readUInt32BE(16) !== value.region.width || value.png.readUInt32BE(20) !== value.region.height) {
    protocol('The capture addon returned an invalid or oversized PNG header.')
  }
  return {
    windowHandle: value.windowHandle, processId: value.processId,
    sourceWidth: value.sourceWidth, sourceHeight: value.sourceHeight,
    region: { left: value.region.left, top: value.region.top, width: value.region.width, height: value.region.height },
    png: Uint8Array.from(value.png),
  }
}

/**
 * Query OS window-capture support without creating a UI Automation session.
 * @returns false on unsupported platforms or when Windows reports unavailable capture support.
 * @throws CaptureError when the Windows addon cannot load or violates its response protocol.
 */
export function captureSupported(): boolean {
  if (!supportedPlatform()) return false
  const binding = loadBinding()
  const value = callNative(() => binding.captureSupported())
  if (typeof value !== 'boolean') protocol('The capture addon returned an invalid support result.')
  return value
}

/**
 * Capture one explicitly identified window or its unscaled pixel region inside a disposable helper.
 * @param options - complete window identity and acquisition/image budgets; no desktop or foreground fallback.
 * @returns detached PNG bytes whose signature, IHDR dimensions, region, and budgets have been checked.
 * @throws CaptureError for invalid input, unavailable windows or capture, acquisition failures, or malformed native output.
 */
export function captureWindow(options: WindowCaptureOptions): CapturedWindow {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff)
    || (options.region !== undefined && !region(options.region))
    || !integer(options.maxFramePixels, 67_108_864) || !integer(options.maxImagePixels, 67_108_864)
    || !integer(options.maxDimension, 16_384) || !integer(options.maxImageBytes, 16_777_216)
    || !integer(options.timeoutMs, 300_000)) {
    invalid('Invalid capture window identity, region, or acquisition/image limit.')
  }
  const request: WindowCaptureOptions = {
    windowHandle: options.windowHandle, processId: options.processId,
    ...(options.region === undefined ? {} : { region: {
      left: options.region.left, top: options.region.top, width: options.region.width, height: options.region.height,
    } }),
    maxFramePixels: options.maxFramePixels, maxImagePixels: options.maxImagePixels,
    maxDimension: options.maxDimension, maxImageBytes: options.maxImageBytes, timeoutMs: options.timeoutMs,
    ...overlays(options),
  }
  const binding = loadBinding()
  const response = callNative(() => binding.captureWindow({
    ...request, ...(request.region === undefined ? {} : { region: { ...request.region } }),
  }))
  if (!object(response)) protocol('The capture addon returned an invalid capture envelope.')
  if (response.error !== undefined) {
    if (response.value !== undefined) protocol('The capture addon returned both a value and an error.')
    nativeFailure(response.error)
  }
  return validateCapture(response.value, request)
}

/** Validates the composite PNG header against the layout the native side reported. */
function compositePng(value: unknown, result: Omit<BurstCaptureResult, 'png'>, options: BurstCaptureOptions): Uint8Array {
  if (!Buffer.isBuffer(value) || value.length < 57 || value.length > options.maxImageBytes
    || !value.subarray(0, 8).equals(PNG_SIGNATURE)
    || value.readUInt32BE(8) !== 13 || value.readUInt32BE(12) !== 0x49484452 || value.readUInt32BE(24) !== 8 || value.readUInt32BE(25) !== 6) {
    protocol('The capture addon returned an invalid or oversized burst PNG.')
  }
  const width = value.readUInt32BE(16)
  const height = value.readUInt32BE(20)
  const anchorsFrame = result.layout === 'anchor_with_roi_strip' || result.layout === 'anchor_with_transition_strip'
  if (!integer(width, options.maxDimension) || !integer(height, options.maxDimension) || width * height > options.maxImagePixels
    || (anchorsFrame && (width < result.anchorWidth || height < result.anchorHeight + DIVIDER_AND_HEADER))
    || (result.layout === 'roi_strip_only' && height < 14)) {
    protocol('The burst PNG dimensions do not match the reported composite layout.')
  }
  return Uint8Array.from(value)
}

function validateBurst(value: unknown, options: BurstCaptureOptions): BurstCaptureResult {
  if (!object(value) || !windowHandle(value.windowHandle) || BigInt(value.windowHandle) !== BigInt(options.windowHandle)
    || !integer(value.processId, 0xffffffff) || value.processId !== options.processId
    || !integer(value.sourceWidth, options.maxDimension) || !integer(value.sourceHeight, options.maxDimension)
    || value.sourceWidth * value.sourceHeight > options.maxFramePixels
    || value.sourceWidth * value.sourceHeight > options.maxImagePixels
    || typeof value.layout !== 'string' || !LAYOUTS.has(value.layout)
    || typeof value.seamContinuity !== 'string' || !SEAMS.has(value.seamContinuity)
    || typeof value.dirtyPct !== 'number' || !Number.isFinite(value.dirtyPct) || value.dirtyPct < 0 || value.dirtyPct > 100
    || !integer(value.keyframesCaptured, 0xffffffff, 0) || !integer(value.keyframesDeduped, 0xffffffff, 0)
    || value.keyframesDeduped > value.keyframesCaptured
    || typeof value.quiet !== 'boolean' || !integer(value.observedMs, options.maxObserveMs, 0)
    || typeof value.endHash !== 'string' || !/^[0-9a-f]{16}$/u.test(value.endHash)
    || !integer(value.anchorWidth, options.maxDimension) || !integer(value.anchorHeight, options.maxDimension)
    || value.anchorWidth * value.anchorHeight > options.maxImagePixels
    || (value.layout === 'static' ? value.png !== undefined || value.dirtyPct !== 0
      : value.png === undefined || (value.dirtyPct === 0 && value.seamContinuity !== 'external_drift_detected'))) {
    protocol('The capture addon returned an invalid burst result.')
  }
  const { sourceWidth, sourceHeight, dirtyBoxes } = value
  if (!Array.isArray(dirtyBoxes) || !dirtyBoxes.every(box => region(box)
    && box.left + box.width <= sourceWidth && box.top + box.height <= sourceHeight)) {
    protocol('The capture addon returned burst dirty boxes outside the source frame.')
  }
  const result: Omit<BurstCaptureResult, 'png'> = {
    windowHandle: value.windowHandle, processId: value.processId, sourceWidth, sourceHeight,
    layout: value.layout as BurstLayout, seamContinuity: value.seamContinuity as SeamContinuity, dirtyPct: value.dirtyPct,
    dirtyBoxes: dirtyBoxes.map(box => ({ left: box.left, top: box.top, width: box.width, height: box.height })),
    keyframesCaptured: value.keyframesCaptured, keyframesDeduped: value.keyframesDeduped, quiet: value.quiet,
    observedMs: value.observedMs, endHash: value.endHash, anchorWidth: value.anchorWidth, anchorHeight: value.anchorHeight,
  }
  return value.png === undefined ? result : { ...result, png: compositePng(value.png, result, options) }
}

/**
 * Observe one explicitly identified window for up to `maxObserveMs` on a fresh MTA thread that owns a single
 * capture session, and fuse the frames into one composite PNG.
 * @param options - complete window identity, observation window, acquisition/image budgets, and optional overlays.
 * @returns the fused composite, or no PNG when the window stayed static and continued the previous segment.
 * @throws CaptureError for invalid input, unavailable windows or capture, acquisition failures, malformed native
 * output, or `CAPTURE_TOCTOU_RETRY_REQUIRED` when the window moved under `maskRects`.
 */
export function captureBurst(options: BurstCaptureOptions): BurstCaptureResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff)
    || !integer(options.maxObserveMs, 300_000) || !integer(options.quietMs, 300_000) || options.quietMs >= options.maxObserveMs
    || !integer(options.maxFramePixels, 67_108_864) || !integer(options.maxImagePixels, 67_108_864)
    || !integer(options.maxDimension, 16_384) || !integer(options.maxImageBytes, 16_777_216)
    || (options.prevEndHash !== undefined && (typeof options.prevEndHash !== 'string' || !/^[0-9a-f]{16}$/u.test(options.prevEndHash)))
    || (options.minKeyframeGapMs !== undefined && !integer(options.minKeyframeGapMs, 60_000, 0))
    || (options.maxKeyframes !== undefined && !integer(options.maxKeyframes, 32, 1))
    || (options.minDirtyRatio !== undefined && (typeof options.minDirtyRatio !== 'number'
      || !Number.isFinite(options.minDirtyRatio) || options.minDirtyRatio < 0 || options.minDirtyRatio > 1))
    || (options.maxAlignedHamming !== undefined && !integer(options.maxAlignedHamming, 64, 0))
    || (options.hasPreviousAnchor !== undefined && typeof options.hasPreviousAnchor !== 'boolean')) {
    invalid('Invalid burst window identity, observation window, or acquisition/image limit.')
  }
  const request: BurstCaptureOptions = {
    windowHandle: options.windowHandle, processId: options.processId,
    maxObserveMs: options.maxObserveMs, quietMs: options.quietMs,
    maxFramePixels: options.maxFramePixels, maxImagePixels: options.maxImagePixels,
    maxDimension: options.maxDimension, maxImageBytes: options.maxImageBytes,
    ...(options.prevEndHash === undefined ? {} : { prevEndHash: options.prevEndHash }),
    ...(options.minKeyframeGapMs === undefined ? {} : { minKeyframeGapMs: options.minKeyframeGapMs }),
    ...(options.maxKeyframes === undefined ? {} : { maxKeyframes: options.maxKeyframes }),
    ...(options.minDirtyRatio === undefined ? {} : { minDirtyRatio: options.minDirtyRatio }),
    ...(options.maxAlignedHamming === undefined ? {} : { maxAlignedHamming: options.maxAlignedHamming }),
    ...(options.hasPreviousAnchor === undefined ? {} : { hasPreviousAnchor: options.hasPreviousAnchor }),
    ...overlays(options),
  }
  const binding = loadBinding()
  const captureBurst = binding.captureBurst
  if (typeof captureBurst !== 'function') {
    throw new CaptureError('CAPTURE_UNAVAILABLE', 'The prebuilt Windows capture addon does not support burst capture.')
  }
  const response = callNative(() => captureBurst.call(binding, { ...request }))
  if (!object(response)) protocol('The capture addon returned an invalid burst envelope.')
  if (response.error !== undefined) {
    if (response.value !== undefined) protocol('The capture addon returned both a value and an error.')
    nativeFailure(response.error)
  }
  return validateBurst(response.value, request)
}
