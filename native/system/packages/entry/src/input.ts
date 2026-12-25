/** Lazy Windows controlled input with UIPI pre-checks, Tier-2 message posting, and kill-switch-coupled SendInput. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Mandatory integrity tier mapped from a process token SID RID. */
export type IntegrityLevel = 'untrusted' | 'low' | 'medium' | 'high' | 'system' | 'unknown'

/** Physical takeover thresholds enforced by the Tier-3 low-level hook thread. */
export interface KillSwitchOptions {
  /** Physical cursor displacement in pixels before aborting, 4–256; defaults to 24. */
  mouseDeadbandPx?: number
  /** Maximum interval in milliseconds between two physical Esc key-downs to abort, 100–2000; defaults to 450. */
  escWindowMs?: number
}

/** Target and window-relative physical pixel coordinates for a Tier-2 Win32 click. */
export interface PostClickOptions {
  windowHandle: string
  processId: number
  x: number
  y: number
  button: 'left' | 'right'
  /** Optional case-insensitive Win32 window-class allowlist enforced before posting. */
  allowedWindowClasses?: string[]
}

/** Outcome of a completed Tier-2 Win32 posted click. */
export interface PostClickResult {
  completed: true
  deliveryGuarantee: 'best_effort_win32_message'
}

/** Target and parameters for a foreground Tier-3 mouse click. */
export interface PointerClickOptions {
  windowHandle: string
  processId: number
  x: number
  y: number
  button: 'left' | 'right' | 'middle'
  /** Click repetitions, 1 or 2; defaults to 1. */
  clickCount?: 1 | 2
  killSwitch?: KillSwitchOptions
}

/** Target and endpoints for a foreground Tier-3 mouse drag. */
export interface PointerDragOptions {
  windowHandle: string
  processId: number
  fromX: number
  fromY: number
  toX: number
  toY: number
  button: 'left' | 'right' | 'middle'
  /** Linear interpolation steps, 1–200; defaults to 10. */
  steps?: number
  killSwitch?: KillSwitchOptions
}

/** Target and wheel direction for a foreground Tier-3 scroll. */
export interface PointerScrollOptions {
  windowHandle: string
  processId: number
  x: number
  y: number
  direction: 'up' | 'down' | 'left' | 'right'
  /** Wheel notch count, 1–100. */
  amount: number
  killSwitch?: KillSwitchOptions
}

/** Target and closed-vocabulary key sequence for a foreground Tier-3 shortcut. */
export interface KeyComboOptions {
  windowHandle: string
  processId: number
  /** 1–8 key names from the closed virtual-key table. */
  keys: string[]
  killSwitch?: KillSwitchOptions
}

/** Target and Unicode text for a foreground Tier-3 `KEYEVENTF_UNICODE` sequence. */
export interface TypeTextOptions {
  windowHandle: string
  processId: number
  text: string
  /** Optional delay in milliseconds between UTF-16 code units, 0–1000; defaults to 0. */
  stepDelayMs?: number
  killSwitch?: KillSwitchOptions
}

/** Completion confirmation of one Tier-3 foreground input operation. */
export interface InputResult {
  completed: true
}

/** Expected failures from validation, UIPI gating, target checks, kill-switch abort, or native loading. */
export type InputErrorCode =
  | 'INPUT_INVALID_ARGUMENT'
  | 'INPUT_UIPI_BLOCKED'
  | 'INPUT_UNSUPPORTED_TARGET'
  | 'INPUT_WINDOW_UNAVAILABLE'
  | 'INPUT_INTERRUPTED_BY_USER'
  | 'INPUT_UNAVAILABLE'
  | 'INPUT_OPERATION_FAILED'
  | 'INPUT_WORKER_FAILED'
  | 'INPUT_PROTOCOL_ERROR'
  | 'INPUT_UNSUPPORTED_PLATFORM'

/** Standalone native-package error thrown by controlled input helpers. */
export class InputError extends Error {
  override readonly name = 'InputError'
  constructor(readonly code: InputErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativeInput {
  queryIntegrityLevel(processId: number): unknown
  interruptInput(): unknown
  postClick(options: PostClickOptions): unknown
  pointerClick(options: PointerClickOptions): unknown
  pointerDrag(options: PointerDragOptions): unknown
  pointerScroll(options: PointerScrollOptions): unknown
  keyCombo(options: KeyComboOptions): unknown
  typeText(options: TypeTextOptions): unknown
}

const LEVELS: ReadonlySet<string> = new Set(['untrusted', 'low', 'medium', 'high', 'system', 'unknown'])
const NATIVE_CODES: ReadonlySet<string> = new Set([
  'INPUT_INVALID_ARGUMENT', 'INPUT_UIPI_BLOCKED', 'INPUT_UNSUPPORTED_TARGET',
  'INPUT_WINDOW_UNAVAILABLE', 'INPUT_INTERRUPTED_BY_USER', 'INPUT_UNAVAILABLE',
  'INPUT_OPERATION_FAILED', 'INPUT_WORKER_FAILED', 'INPUT_UNSUPPORTED_PLATFORM',
])
const DIRECTIONS: ReadonlySet<string> = new Set(['up', 'down', 'left', 'right'])
const KEYS: ReadonlySet<string> = new Set([
  'ctrl', 'alt', 'shift', 'win', 'enter', 'tab', 'esc', 'backspace', 'delete', 'space',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
  ...'abcdefghijklmnopqrstuvwxyz0123456789',
])

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nativeModule(value: unknown): value is NativeInput {
  return object(value)
    && typeof value.queryIntegrityLevel === 'function'
    && typeof value.interruptInput === 'function'
    && typeof value.postClick === 'function'
    && typeof value.pointerClick === 'function'
    && typeof value.pointerDrag === 'function'
    && typeof value.pointerScroll === 'function'
    && typeof value.keyCombo === 'function'
    && typeof value.typeText === 'function'
}

function integer(value: unknown, maximum: number, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

function windowHandle(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(value)) return false
  const handle = BigInt(value)
  return handle > 0n && handle <= 0xffffffffffffffffn
}

function supportedPlatform(): boolean {
  return process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')
}

function invalid(message: string): never { throw new InputError('INPUT_INVALID_ARGUMENT', message) }
function protocol(message: string): never { throw new InputError('INPUT_PROTOCOL_ERROR', message) }

function loadBinding(): NativeInput {
  if (!supportedPlatform()) {
    throw new InputError('INPUT_UNSUPPORTED_PLATFORM', 'Controlled Windows input requires Windows x64 or arm64.')
  }
  let binding: unknown
  try {
    const require = createRequire(import.meta.url)
    const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
    binding = require(join(dirname(manifest), 'bin', 'uia.node'))
  } catch (cause) {
    throw new InputError('INPUT_UNAVAILABLE', 'The prebuilt Windows input addon could not be loaded.', { cause })
  }
  if (!nativeModule(binding)) {
    protocol('The Windows addon has no compatible controlled-input interface.')
  }
  return binding
}

function callNative(operation: () => unknown): unknown {
  try {
    return operation()
  } catch (cause) {
    throw new InputError('INPUT_WORKER_FAILED', 'The input addon failed outside its response protocol.', { cause })
  }
}

function validateKillSwitch(value: unknown): KillSwitchOptions | undefined {
  if (value === undefined) return undefined
  if (!object(value)
    || (value.mouseDeadbandPx !== undefined && !integer(value.mouseDeadbandPx, 256, 4))
    || (value.escWindowMs !== undefined && !integer(value.escWindowMs, 2_000, 100))) {
    invalid('Invalid kill-switch configuration.')
  }
  return {
    ...(value.mouseDeadbandPx === undefined ? {} : { mouseDeadbandPx: value.mouseDeadbandPx }),
    ...(value.escWindowMs === undefined ? {} : { escWindowMs: value.escWindowMs }),
  }
}

function handleReply(response: unknown): void {
  if (!object(response) || typeof response.completed !== 'boolean') {
    protocol('The input addon returned an invalid response envelope.')
  }
  if (response.error !== undefined) {
    if (response.completed || !object(response.error)
      || typeof response.error.code !== 'string' || !NATIVE_CODES.has(response.error.code)
      || typeof response.error.message !== 'string' || response.error.message.length > 32_768) {
      protocol('The input addon returned an invalid error.')
    }
    throw new InputError(response.error.code as InputErrorCode, response.error.message)
  }
  if (!response.completed) protocol('The input addon reported an incomplete result without an error.')
}

/**
 * Inspect a process's mandatory integrity level using `PROCESS_QUERY_LIMITED_INFORMATION`.
 * @param processId - target Windows process identifier.
 * @returns the named integrity tier, or `'unknown'` off Windows or when access is denied.
 * @throws InputError when `processId` is invalid or the native addon fails to load or obey its protocol.
 */
export function queryIntegrityLevel(processId: number): IntegrityLevel {
  if (!integer(processId, 0xffffffff, 1)) invalid('processId must be an integer between 1 and 4294967295.')
  if (!supportedPlatform()) return 'unknown'
  const value = callNative(() => loadBinding().queryIntegrityLevel(processId))
  if (typeof value !== 'string' || !LEVELS.has(value)) {
    protocol('The input addon returned an invalid integrity level.')
  }
  return value as IntegrityLevel
}

/**
 * Signal every active Tier-3 `SendInput` call in this process to release held state and abort immediately.
 * @returns nothing; safe to call when no input operation is in flight or off Windows.
 */
export function interruptInput(): void {
  if (!supportedPlatform()) return
  callNative(() => loadBinding().interruptInput())
}

/**
 * Post a bounded Tier-2 Win32 mouse click without calling `SetForegroundWindow`.
 * @param options - target HWND/PID, window-relative physical coordinates, button, and optional class allowlist.
 * @returns completion confirmation carrying `'best_effort_win32_message'`.
 * @throws InputError on invalid arguments, UIPI refusal, class mismatch, unavailable window, or native failure.
 */
export function postClick(options: PostClickOptions): PostClickResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff, 1)
    || !integer(options.x, 0x7fffffff) || !integer(options.y, 0x7fffffff)
    || (options.button !== 'left' && options.button !== 'right')
    || (options.allowedWindowClasses !== undefined && (!Array.isArray(options.allowedWindowClasses)
      || options.allowedWindowClasses.length > 64
      || !options.allowedWindowClasses.every(entry => typeof entry === 'string' && entry.length > 0 && entry.length <= 256 && !entry.includes('\0'))))) {
    invalid('Invalid postClick target, coordinates, button, or class allowlist.')
  }
  const request: PostClickOptions = {
    windowHandle: options.windowHandle,
    processId: options.processId,
    x: options.x,
    y: options.y,
    button: options.button,
    ...(options.allowedWindowClasses === undefined ? {} : { allowedWindowClasses: [...options.allowedWindowClasses] }),
  }
  const response = callNative(() => loadBinding().postClick(request))
  handleReply(response)
  if (!object(response) || response.deliveryGuarantee !== 'best_effort_win32_message') {
    protocol('The input addon returned an unexpected postClick delivery guarantee.')
  }
  return { completed: true, deliveryGuarantee: 'best_effort_win32_message' }
}

/**
 * Dispatch a foreground Tier-3 `SendInput` click guarded by physical kill-switch hooks.
 * @param options - target HWND/PID, window-relative physical coordinates, button, click count, and kill-switch tuning.
 * @returns completion confirmation when the click finishes uninterrupted.
 * @throws InputError on invalid input, UIPI refusal, user interruption, or native failure.
 */
export function pointerClick(options: PointerClickOptions): InputResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff, 1)
    || !integer(options.x, 0x7fffffff) || !integer(options.y, 0x7fffffff)
    || (options.button !== 'left' && options.button !== 'right' && options.button !== 'middle')
    || (options.clickCount !== undefined && options.clickCount !== 1 && options.clickCount !== 2)) {
    invalid('Invalid pointerClick target, coordinates, button, or clickCount.')
  }
  const killSwitch = validateKillSwitch(options.killSwitch)
  const request: PointerClickOptions = {
    windowHandle: options.windowHandle,
    processId: options.processId,
    x: options.x,
    y: options.y,
    button: options.button,
    ...(options.clickCount === undefined ? {} : { clickCount: options.clickCount }),
    ...(killSwitch === undefined ? {} : { killSwitch }),
  }
  handleReply(callNative(() => loadBinding().pointerClick(request)))
  return { completed: true }
}

/**
 * Dispatch a foreground Tier-3 `SendInput` drag guarded by physical kill-switch hooks.
 * @param options - target HWND/PID, start/end window-relative physical coordinates, button, step count, and kill-switch tuning.
 * @returns completion confirmation when the drag finishes uninterrupted.
 * @throws InputError on invalid input, UIPI refusal, user interruption, or native failure.
 */
export function pointerDrag(options: PointerDragOptions): InputResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff, 1)
    || !integer(options.fromX, 0x7fffffff) || !integer(options.fromY, 0x7fffffff)
    || !integer(options.toX, 0x7fffffff) || !integer(options.toY, 0x7fffffff)
    || (options.button !== 'left' && options.button !== 'right' && options.button !== 'middle')
    || (options.steps !== undefined && !integer(options.steps, 200, 1))) {
    invalid('Invalid pointerDrag target, coordinates, button, or steps.')
  }
  const killSwitch = validateKillSwitch(options.killSwitch)
  const request: PointerDragOptions = {
    windowHandle: options.windowHandle,
    processId: options.processId,
    fromX: options.fromX,
    fromY: options.fromY,
    toX: options.toX,
    toY: options.toY,
    button: options.button,
    ...(options.steps === undefined ? {} : { steps: options.steps }),
    ...(killSwitch === undefined ? {} : { killSwitch }),
  }
  handleReply(callNative(() => loadBinding().pointerDrag(request)))
  return { completed: true }
}

/**
 * Dispatch a foreground Tier-3 `SendInput` mouse-wheel scroll guarded by physical kill-switch hooks.
 * @param options - target HWND/PID, window-relative physical coordinates, direction, notch count, and kill-switch tuning.
 * @returns completion confirmation when the scroll finishes uninterrupted.
 * @throws InputError on invalid input, UIPI refusal, user interruption, or native failure.
 */
export function pointerScroll(options: PointerScrollOptions): InputResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff, 1)
    || !integer(options.x, 0x7fffffff) || !integer(options.y, 0x7fffffff)
    || typeof options.direction !== 'string' || !DIRECTIONS.has(options.direction)
    || !integer(options.amount, 100, 1)) {
    invalid('Invalid pointerScroll target, coordinates, direction, or amount.')
  }
  const killSwitch = validateKillSwitch(options.killSwitch)
  const request: PointerScrollOptions = {
    windowHandle: options.windowHandle,
    processId: options.processId,
    x: options.x,
    y: options.y,
    direction: options.direction,
    amount: options.amount,
    ...(killSwitch === undefined ? {} : { killSwitch }),
  }
  handleReply(callNative(() => loadBinding().pointerScroll(request)))
  return { completed: true }
}

/**
 * Dispatch a foreground Tier-3 `SendInput` key chord guarded by physical kill-switch hooks.
 * @param options - target HWND/PID, 1–8 closed-table key names, and kill-switch tuning.
 * @returns completion confirmation when all keys press and release uninterrupted.
 * @throws InputError on invalid input, UIPI refusal, user interruption, or native failure.
 */
export function keyCombo(options: KeyComboOptions): InputResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff, 1)
    || !Array.isArray(options.keys) || options.keys.length === 0 || options.keys.length > 8
    || !options.keys.every(key => typeof key === 'string' && KEYS.has(key.toLowerCase()))) {
    invalid('Invalid keyCombo target or key names.')
  }
  const killSwitch = validateKillSwitch(options.killSwitch)
  const request: KeyComboOptions = {
    windowHandle: options.windowHandle,
    processId: options.processId,
    keys: [...options.keys],
    ...(killSwitch === undefined ? {} : { killSwitch }),
  }
  handleReply(callNative(() => loadBinding().keyCombo(request)))
  return { completed: true }
}

/**
 * Type Unicode text via `KEYEVENTF_UNICODE` while checking the physical kill-switch between characters.
 * @param options - target HWND/PID, text without NUL up to 32768 characters, optional delay, and kill-switch tuning.
 * @returns completion confirmation when all UTF-16 code units are dispatched uninterrupted.
 * @throws InputError on invalid input, UIPI refusal, user interruption, or native failure.
 */
export function typeText(options: TypeTextOptions): InputResult {
  if (!object(options) || !windowHandle(options.windowHandle) || !integer(options.processId, 0xffffffff, 1)
    || typeof options.text !== 'string' || options.text.includes('\0') || [...options.text].length > 32_768
    || (options.stepDelayMs !== undefined && !integer(options.stepDelayMs, 1_000))) {
    invalid('Invalid typeText target, text, or stepDelayMs.')
  }
  const killSwitch = validateKillSwitch(options.killSwitch)
  const request: TypeTextOptions = {
    windowHandle: options.windowHandle,
    processId: options.processId,
    text: options.text,
    ...(options.stepDelayMs === undefined ? {} : { stepDelayMs: options.stepDelayMs }),
    ...(killSwitch === undefined ? {} : { killSwitch }),
  }
  handleReply(callNative(() => loadBinding().typeText(request)))
  return { completed: true }
}
