/** Lazy Windows low-level physical Right Alt / Right Ctrl push-to-talk keyboard hook. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Supported physical trigger keys for push-to-talk. */
export type PttKey = 'right_alt' | 'right_ctrl'

/** Options for starting the global push-to-talk keyboard hook. */
export interface StartPttHookOptions {
  /** Physical right-side modifier key to monitor; defaults to `'right_alt'`. */
  readonly key?: PttKey
}

/** Reason a held push-to-talk sequence was cancelled before release. */
export type PttCancelReason = 'altgr' | 'combo'

/** Discrete physical key transition drained from the native push-to-talk queue. */
export type PttEvent =
  | { readonly kind: 'down'; readonly key: PttKey; readonly timestampMs: number }
  | { readonly kind: 'up'; readonly key: PttKey; readonly timestampMs: number; readonly durationMs: number }
  | { readonly kind: 'cancelled'; readonly key: PttKey; readonly timestampMs: number; readonly reason: PttCancelReason }

/** Expected failures from validation, unsupported hosts, addon loading, or native hook lifecycle. */
export type PttErrorCode =
  | 'PTT_INVALID_ARGUMENT'
  | 'PTT_UNSUPPORTED_PLATFORM'
  | 'PTT_UNAVAILABLE'
  | 'PTT_OPERATION_FAILED'
  | 'PTT_PROTOCOL_ERROR'

/** Standalone native-package error thrown by push-to-talk helpers. */
export class PttError extends Error {
  override readonly name = 'PttError'
  constructor(readonly code: PttErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativePtt {
  pttSupported(): unknown
  startPttHook(options: { key: PttKey }): unknown
  pollPttEvents(): unknown
  stopPttHook(): unknown
}

const PTT_KEYS: ReadonlySet<string> = new Set(['right_alt', 'right_ctrl'])
const CANCEL_REASONS: ReadonlySet<string> = new Set(['altgr', 'combo'])

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNativePtt(value: unknown): value is NativePtt {
  return isObject(value)
    && typeof value.pttSupported === 'function'
    && typeof value.startPttHook === 'function'
    && typeof value.pollPttEvents === 'function'
    && typeof value.stopPttHook === 'function'
}

function supportedPlatform(): boolean {
  return process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function loadBinding(): NativePtt {
  if (!supportedPlatform()) {
    throw new PttError('PTT_UNSUPPORTED_PLATFORM', 'Physical push-to-talk hooks require Windows x64 or arm64.')
  }
  let binding: unknown
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
    binding = require(join(dirname(manifest), 'bin', 'uia.node'))
  } catch (cause) {
    throw new PttError('PTT_UNAVAILABLE', 'The prebuilt Windows push-to-talk addon could not be loaded.', { cause })
  }
  if (!isNativePtt(binding)) {
    throw new PttError('PTT_PROTOCOL_ERROR', 'The Windows addon has no compatible push-to-talk interface.')
  }
  return binding
}

function parseEvent(raw: unknown): PttEvent {
  if (!isObject(raw) || typeof raw.key !== 'string' || !PTT_KEYS.has(raw.key) || !isNonNegativeFinite(raw.timestampMs)) {
    throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned an invalid event record.')
  }
  const key = raw.key as PttKey
  const timestampMs = raw.timestampMs
  switch (raw.kind) {
    case 'down':
      return { kind: 'down', key, timestampMs }
    case 'up':
      if (!isNonNegativeFinite(raw.durationMs)) {
        throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned an up event without durationMs.')
      }
      return { kind: 'up', key, timestampMs, durationMs: raw.durationMs }
    case 'cancelled':
      if (typeof raw.reason !== 'string' || !CANCEL_REASONS.has(raw.reason)) {
        throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned a cancelled event with an invalid reason.')
      }
      return { kind: 'cancelled', key, timestampMs, reason: raw.reason as PttCancelReason }
    default:
      throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned an event with an unexpected kind.')
  }
}

/**
 * Check whether the native physical push-to-talk keyboard hook is available on this host.
 * @returns true on Windows x64/arm64 when the prebuilt addon exposes the PTT exports and reports support.
 */
export function pttSupported(): boolean {
  if (!supportedPlatform()) return false
  let binding: NativePtt
  try {
    binding = loadBinding()
  } catch (error) {
    // Missing or incompatible prebuilt addon simply reports unsupported rather than crashing startup.
    if (error instanceof PttError) return false
    throw error
  }
  const supported = binding.pttSupported()
  if (typeof supported !== 'boolean') {
    throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned a non-boolean support verdict.')
  }
  return supported
}

/**
 * Start or replace the process-owned global physical push-to-talk keyboard hook.
 * @param options - trigger key selection; defaults to `'right_alt'`.
 * @throws PttError on invalid arguments, unsupported platforms, missing addons, or hook installation failure.
 */
export function startPttHook(options: StartPttHookOptions = {}): void {
  if (!isObject(options)) {
    throw new PttError('PTT_INVALID_ARGUMENT', 'startPttHook options must be an object.')
  }
  const key = options.key ?? 'right_alt'
  if (typeof key !== 'string' || !PTT_KEYS.has(key)) {
    throw new PttError('PTT_INVALID_ARGUMENT', "key must be 'right_alt' or 'right_ctrl'.")
  }
  const reply = loadBinding().startPttHook({ key: key as PttKey })
  if (!isObject(reply) || typeof reply.ok !== 'boolean') {
    throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned an invalid start reply.')
  }
  if (!reply.ok) {
    const message = typeof reply.error === 'string' && reply.error.length > 0
      ? reply.error
      : 'Failed to install the global push-to-talk keyboard hook.'
    throw new PttError('PTT_OPERATION_FAILED', message)
  }
}

/**
 * Drain queued physical push-to-talk transitions in FIFO order.
 * @returns all pending events since the previous poll; empty off Windows or when stopped.
 * @throws PttError when the loaded addon returns malformed event records.
 */
export function pollPttEvents(): PttEvent[] {
  if (!supportedPlatform()) return []
  const raw = loadBinding().pollPttEvents()
  if (!Array.isArray(raw)) {
    throw new PttError('PTT_PROTOCOL_ERROR', 'The push-to-talk addon returned a non-array event list.')
  }
  return raw.map(parseEvent)
}

/**
 * Stop the active global physical push-to-talk keyboard hook and discard queued events.
 * @returns nothing; safe to call repeatedly or off Windows.
 */
export function stopPttHook(): void {
  if (!supportedPlatform()) return
  loadBinding().stopPttHook()
}
