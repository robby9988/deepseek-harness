/** Lazy capture-excluded click-through Windows HUD overlay; mandatory verified `WDA_EXCLUDEFROMCAPTURE`. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Accent palette for the HUD overlay: `day` is Klein Blue `#002FA7`, `night` is Mecha Red `#E62E2D`. */
export type OverlayTheme = 'day' | 'night'

/** Physical screen bounds, theme, optional pill text, and optional crosshair coordinates for one overlay update. */
export interface OverlayTargetOptions {
  left: number
  top: number
  width: number
  height: number
  theme: OverlayTheme
  /** Status pill text, at most 120 characters and without NUL bytes. */
  label?: string
  /** Optional physical screen X coordinate of the crosshair line. */
  crosshairX?: number
  /** Optional physical screen Y coordinate of the crosshair line. */
  crosshairY?: number
}

/** Expected failures from validation, unavailable capture exclusion, disposed state, or native loading. */
export type OverlayErrorCode =
  | 'OVERLAY_INVALID_ARGUMENT'
  | 'OVERLAY_UNAVAILABLE'
  | 'OVERLAY_DISPOSED'
  | 'OVERLAY_OPERATION_FAILED'
  | 'OVERLAY_PROTOCOL_ERROR'
  | 'OVERLAY_UNSUPPORTED_PLATFORM'

/** Standalone native-package error thrown by HUD overlay helpers. */
export class OverlayError extends Error {
  override readonly name = 'OverlayError'
  constructor(readonly code: OverlayErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativeOverlaySession {
  showTarget(options: OverlayTargetOptions): unknown
  hide(): unknown
  close(): unknown
}

interface NativeOverlayModule {
  overlaySupported(): unknown
  OverlaySession: new (label: string) => NativeOverlaySession
}

const ERROR_CODES: ReadonlySet<string> = new Set([
  'OVERLAY_INVALID_ARGUMENT', 'OVERLAY_UNAVAILABLE', 'OVERLAY_DISPOSED', 'OVERLAY_OPERATION_FAILED',
])

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nativeModule(value: unknown): value is NativeOverlayModule {
  return object(value)
    && typeof value.overlaySupported === 'function'
    && typeof value.OverlaySession === 'function'
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function validLabel(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && [...value].length <= 120
}

function supportedPlatform(): boolean {
  return process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')
}

function loadBinding(): NativeOverlayModule {
  if (!supportedPlatform()) {
    throw new OverlayError('OVERLAY_UNSUPPORTED_PLATFORM', 'Capture-excluded HUD overlays require Windows x64 or arm64.')
  }
  let binding: unknown
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
    binding = require(join(dirname(manifest), 'bin', 'uia.node'))
  } catch (cause) {
    throw new OverlayError('OVERLAY_UNAVAILABLE', 'The prebuilt Windows overlay addon could not be loaded.', { cause })
  }
  if (!nativeModule(binding)) {
    throw new OverlayError('OVERLAY_PROTOCOL_ERROR', 'The Windows addon has no compatible overlay interface.')
  }
  return binding
}

function translateNativeError(cause: unknown, fallback: OverlayErrorCode): OverlayError {
  if (cause instanceof Error) {
    const match = /^(OVERLAY_[A-Z_]+):\s*(.*)$/s.exec(cause.message)
    if (match && ERROR_CODES.has(match[1])) {
      return new OverlayError(match[1] as OverlayErrorCode, match[2], { cause })
    }
    return new OverlayError(fallback, cause.message, { cause })
  }
  return new OverlayError(fallback, String(cause))
}

/**
 * Probe whether Windows permits creating a layered overlay excluded via `WDA_EXCLUDEFROMCAPTURE`.
 * @returns false off Windows or when display affinity exclusion is rejected.
 * @throws OverlayError when the Windows addon fails to load or violates its protocol.
 */
export function overlaySupported(): boolean {
  if (!supportedPlatform()) return false
  const value = loadBinding().overlaySupported()
  if (typeof value !== 'boolean') {
    throw new OverlayError('OVERLAY_PROTOCOL_ERROR', 'The overlay addon returned an invalid support result.')
  }
  return value
}

/** Owns one capture-excluded click-through HUD window backed by a dedicated Win32 UI thread. */
export class OverlaySession {
  private readonly native: NativeOverlaySession
  private closed = false

  /**
   * Create the hidden capture-excluded overlay window; fails closed if `WDA_EXCLUDEFROMCAPTURE` is rejected.
   * @param label - default status pill label (max 120 characters, no NUL).
   * @throws OverlayError when the label is invalid or capture exclusion is unavailable.
   */
  constructor(label: string) {
    if (!validLabel(label)) {
      throw new OverlayError('OVERLAY_INVALID_ARGUMENT', 'label must be a string up to 120 characters without NUL bytes.')
    }
    const binding = loadBinding()
    try {
      this.native = new binding.OverlaySession(label)
    } catch (cause) {
      throw translateNativeError(cause, 'OVERLAY_UNAVAILABLE')
    }
  }

  /**
   * Render and show the overlay frame, optional crosshair, and status pill at physical screen coordinates.
   * @param options - target screen rectangle, theme, optional pill label override, and optional crosshair point.
   * @throws OverlayError on invalid arguments, disposed session, or Win32 presentation failure.
   */
  showTarget(options: OverlayTargetOptions): void {
    if (this.closed) {
      throw new OverlayError('OVERLAY_DISPOSED', 'Overlay session is closed.')
    }
    if (!object(options)
      || !integer(options.left, -32_768, 32_768)
      || !integer(options.top, -32_768, 32_768)
      || !integer(options.width, 1, 16_384)
      || !integer(options.height, 1, 16_384)
      || (options.theme !== 'day' && options.theme !== 'night')
      || (options.label !== undefined && !validLabel(options.label))
      || (options.crosshairX !== undefined && !integer(options.crosshairX, -32_768, 32_768))
      || (options.crosshairY !== undefined && !integer(options.crosshairY, -32_768, 32_768))) {
      throw new OverlayError('OVERLAY_INVALID_ARGUMENT', 'Invalid overlay target bounds, theme, label, or crosshair coordinates.')
    }
    const request: OverlayTargetOptions = {
      left: options.left,
      top: options.top,
      width: options.width,
      height: options.height,
      theme: options.theme,
      ...(options.label === undefined ? {} : { label: options.label }),
      ...(options.crosshairX === undefined ? {} : { crosshairX: options.crosshairX }),
      ...(options.crosshairY === undefined ? {} : { crosshairY: options.crosshairY }),
    }
    try {
      this.native.showTarget(request)
    } catch (cause) {
      throw translateNativeError(cause, 'OVERLAY_OPERATION_FAILED')
    }
  }

  /**
   * Hide the overlay window without destroying its UI thread.
   * @throws OverlayError when the session is already closed or the Win32 thread fails.
   */
  hide(): void {
    if (this.closed) {
      throw new OverlayError('OVERLAY_DISPOSED', 'Overlay session is closed.')
    }
    try {
      this.native.hide()
    } catch (cause) {
      throw translateNativeError(cause, 'OVERLAY_OPERATION_FAILED')
    }
  }

  /** Destroy the overlay window, unregister its class, and join its UI thread; idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.native.close()
  }
}
