/** Lazy Windows window capture; synchronous calls belong in an isolated helper process. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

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

/** Standalone native-package error; Harness consumers translate it at their dependency boundary. */
export class CaptureError extends Error {
  override readonly name = 'CaptureError'
  constructor(readonly code: CaptureErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativeCapture {
  captureSupported(): unknown
  captureWindow(options: WindowCaptureOptions): unknown
}

const NATIVE_CODES: ReadonlySet<string> = new Set([
  'CAPTURE_INVALID_ARGUMENT', 'CAPTURE_UNAVAILABLE', 'CAPTURE_WINDOW_UNAVAILABLE',
  'CAPTURE_ACCESS_DENIED', 'CAPTURE_TIMEOUT', 'CAPTURE_RESULT_LIMIT',
  'CAPTURE_OPERATION_FAILED', 'CAPTURE_WORKER_FAILED',
])
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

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
