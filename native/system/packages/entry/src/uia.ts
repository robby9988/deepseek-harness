/** Lazy, instance-owned Windows UI Automation; synchronous calls belong in an isolated helper process. */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Opaque identity of one retained native snapshot; never reused across wrapper instances. */
export type UiaSnapshotId = string & { readonly __uiaSnapshotId: unique symbol }
/** Opaque identity of a retained element within its owning snapshot. */
export type UiaElementId = string & { readonly __uiaElementId: unique symbol }

/** UIA patterns a control supports; `selection` means SelectionItem, the actionable selection contract. */
export type UiaPattern =
  'invoke' | 'value' | 'toggle' | 'selection' | 'expand_collapse' | 'scroll' | 'window'
/** Scroll directions of the Scroll pattern. */
export type UiaScrollDirection = 'up' | 'down' | 'left' | 'right'
/** Scroll step sizes of the Scroll pattern. */
export type UiaScrollAmount = 'small' | 'large'
/** Explicit top-level window operations; `focus` is the only operation that changes the foreground window. */
export type UiaWindowOp = 'focus' | 'minimize' | 'maximize' | 'restore' | 'close'

/** Physical pixel rectangle; negative `left` or `top` places it on a monitor left of or above the primary one. */
export interface UiaBounds {
  left: number
  top: number
  width: number
  height: number
}

/** UIA waits and the lifetime of the single retained snapshot. */
export interface UiaSessionOptions {
  connectionTimeoutMs: number
  transactionTimeoutMs: number
  snapshotTtlMs: number
}

/** Explicit traversal and serialization limits; absent windowHandle selects the foreground window. */
export interface UiaSnapshotOptions {
  windowHandle?: string
  maxNodes: number
  maxScanNodes: number
  maxDepth: number
  maxTextChars: number
  maxResultBytes: number
}

/** One bounded control description; password values are never read. */
export interface UiaNode {
  id: UiaElementId
  parentId?: UiaElementId
  name: string
  automationId: string
  className: string
  controlType: number
  enabled: boolean
  offscreen: boolean
  password: boolean
  bounds: UiaBounds
  patterns: UiaPattern[]
  /** Comma-separated pattern state tokens such as `toggle=on,selected`; always empty for password controls. */
  state?: string
}

/** Current controls and explicit truncation facts for one selected window. */
export interface UiaSnapshot {
  snapshotId: UiaSnapshotId
  windowHandle: string
  processId: number
  nodes: UiaNode[]
  truncated: boolean
  reasons: string[]
  /** Physical rectangle of the top-level window element. */
  windowBounds?: UiaBounds
  /** Window-relative rectangles of every password control, clamped to the window; usable as capture masks. */
  sensitiveRects?: UiaBounds[]
}

/** Expected failures from validation, native loading, COM, and snapshot ownership. */
export type UiaErrorCode =
  | 'UIA_INVALID_ARGUMENT' | 'UIA_UNAVAILABLE' | 'UIA_DISPOSED' | 'UIA_STALE_SNAPSHOT'
  | 'UIA_ELEMENT_UNAVAILABLE' | 'UIA_NOT_ENABLED' | 'UIA_READ_ONLY' | 'UIA_PATTERN_UNSUPPORTED'
  | 'UIA_ACCESS_DENIED' | 'UIA_TIMEOUT' | 'UIA_RESULT_LIMIT' | 'UIA_OPERATION_FAILED'
  | 'UIA_WORKER_FAILED' | 'UIA_PROTOCOL_ERROR' | 'UIA_UNSUPPORTED_PLATFORM'

/** Standalone native-package error; Harness consumers translate it at their dependency boundary. */
export class UiaError extends Error {
  override readonly name = 'UiaError'
  constructor(readonly code: UiaErrorCode, message: string, options?: ErrorOptions) { super(message, options) }
}

interface NativeSession {
  snapshot(options: UiaSnapshotOptions): unknown
  invoke(snapshotId: string, elementId: string): unknown
  setValue(snapshotId: string, elementId: string, value: string): unknown
  close(): void
  /** Extended pattern and window actions; absent from addons that predate them. */
  toggle?(snapshotId: string, elementId: string): unknown
  select?(snapshotId: string, elementId: string): unknown
  expandCollapse?(snapshotId: string, elementId: string, expand: boolean): unknown
  scroll?(snapshotId: string, elementId: string, direction: string, amount: string): unknown
  windowOp?(snapshotId: string, op: string): unknown
}

type ExtendedMethod = 'toggle' | 'select' | 'expandCollapse' | 'scroll' | 'windowOp'

const SCROLL_DIRECTIONS: ReadonlySet<string> = new Set(['up', 'down', 'left', 'right'])
const SCROLL_AMOUNTS: ReadonlySet<string> = new Set(['small', 'large'])
const WINDOW_OPS: ReadonlySet<string> = new Set(['focus', 'minimize', 'maximize', 'restore', 'close'])
const PATTERNS: ReadonlySet<string> = new Set([
  'invoke', 'value', 'toggle', 'selection', 'expand_collapse', 'scroll', 'window',
])
const STATE_TOKENS: ReadonlySet<string> = new Set([
  'toggle=on', 'toggle=off', 'toggle=mixed', 'selected', 'expanded', 'collapsed', 'partially_expanded',
  'hscroll', 'vscroll', 'maximized', 'minimized', 'normal',
])

interface NativeModule {
  UiaSession: new (sessionId: string, options: UiaSessionOptions) => unknown
}

const NATIVE_CODES: ReadonlySet<string> = new Set([
  'UIA_INVALID_ARGUMENT', 'UIA_UNAVAILABLE', 'UIA_DISPOSED', 'UIA_STALE_SNAPSHOT',
  'UIA_ELEMENT_UNAVAILABLE', 'UIA_NOT_ENABLED', 'UIA_READ_ONLY', 'UIA_PATTERN_UNSUPPORTED',
  'UIA_ACCESS_DENIED', 'UIA_TIMEOUT', 'UIA_RESULT_LIMIT', 'UIA_OPERATION_FAILED', 'UIA_WORKER_FAILED',
])
const REASONS: ReadonlySet<string> = new Set([
  'max_nodes', 'max_scan_nodes', 'max_depth', 'max_text_chars', 'max_result_bytes',
])

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nativeModule(value: unknown): value is NativeModule {
  return object(value) && typeof value.UiaSession === 'function'
}

function nativeSession(value: unknown): value is NativeSession {
  return object(value) && ['snapshot', 'invoke', 'setValue', 'close'].every(method => typeof value[method] === 'function')
}

function callNative<T>(operation: () => T): T {
  try {
    return operation()
  } catch (cause) {
    throw new UiaError('UIA_WORKER_FAILED', 'The UIA addon failed outside its response protocol.', { cause })
  }
}

function integer(value: unknown, max: number, min = 1): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function token(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(value)
}

function windowHandle(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(value)) return false
  const handle = BigInt(value)
  return handle > 0n && handle <= 0xffffffffffffffffn
}

function invalid(message: string): never { throw new UiaError('UIA_INVALID_ARGUMENT', message) }
function protocol(message: string): never { throw new UiaError('UIA_PROTOCOL_ERROR', message) }

function nativeFailure(value: unknown): never {
  if (!object(value) || typeof value.code !== 'string' || !NATIVE_CODES.has(value.code)
    || typeof value.message !== 'string' || value.message.length > 32_768) {
    protocol('The UIA addon returned an invalid error.')
  }
  throw new UiaError(value.code as UiaErrorCode, value.message)
}

/** Validates the shared action envelope: either completion alone or a structured failure alone. */
function completed(response: unknown): { completed: true } {
  if (!object(response) || typeof response.completed !== 'boolean') protocol('The UIA addon returned an invalid action envelope.')
  if (response.error !== undefined) {
    if (response.completed) protocol('The UIA addon returned both completion and an error.')
    nativeFailure(response.error)
  }
  if (!response.completed) protocol('The UIA addon omitted its action failure.')
  return { completed: true }
}

function bounds(value: unknown): value is UiaBounds {
  return object(value) && ['left', 'top', 'width', 'height'].every(key =>
    typeof Reflect.get(value, key) === 'number' && Number.isFinite(Reflect.get(value, key)))
    && Number(value.width) >= 0 && Number(value.height) >= 0
}

/** Canonical comma-separated state: known tokens, no repeats, no empty or trailing entries. */
function stateTokens(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false
  const tokens = value.split(',')
  return (tokens.length === 1 && tokens[0] === '') || (tokens.every(token => STATE_TOKENS.has(token))
    && new Set(tokens).size === tokens.length)
}

/** Window-relative password rectangle: integer, non-empty, and inside the window bounds. */
function sensitiveRect(rect: unknown, window: UiaBounds): boolean {
  return object(rect) && integer(rect.left, 0x7fffffff, 0) && integer(rect.top, 0x7fffffff, 0)
    && integer(rect.width, 0x7fffffff) && integer(rect.height, 0x7fffffff)
    && rect.left + rect.width <= window.width && rect.top + rect.height <= window.height
}

function validateSnapshot(value: unknown, limits: UiaSnapshotOptions): UiaSnapshot {
  if (!object(value) || !token(value.snapshotId) || !windowHandle(value.windowHandle)
    || !integer(value.processId, 0xffffffff) || !Array.isArray(value.nodes) || value.nodes.length > limits.maxNodes
    || typeof value.truncated !== 'boolean' || !Array.isArray(value.reasons)
    || value.reasons.some(reason => typeof reason !== 'string' || !REASONS.has(reason))
    || new Set(value.reasons).size !== value.reasons.length || value.truncated !== (value.reasons.length > 0)
    || (value.windowBounds !== undefined && !bounds(value.windowBounds))) {
    protocol('The UIA addon returned an invalid snapshot.')
  }
  const windowBounds = value.windowBounds
  const sensitiveRects = value.sensitiveRects
  if (sensitiveRects !== undefined && (!Array.isArray(sensitiveRects) || sensitiveRects.length > limits.maxNodes
    || !bounds(windowBounds) || !sensitiveRects.every(rect => sensitiveRect(rect, windowBounds)))) {
    protocol('The UIA addon returned invalid sensitive rectangles.')
  }
  const seen = new Set<string>()
  const nodes: UiaNode[] = []
  for (const node of value.nodes) {
    if (!object(node) || !token(node.id) || seen.has(node.id)
      || (node.parentId !== undefined && (!token(node.parentId) || !seen.has(node.parentId)))
      || (nodes.length === 0 ? node.parentId !== undefined : node.parentId === undefined)
      || typeof node.name !== 'string' || node.name.length > limits.maxTextChars
      || typeof node.automationId !== 'string' || node.automationId.length > limits.maxTextChars
      || typeof node.className !== 'string' || node.className.length > limits.maxTextChars
      || !integer(node.controlType, 0x7fffffff, 0)
      || typeof node.enabled !== 'boolean' || typeof node.offscreen !== 'boolean' || typeof node.password !== 'boolean'
      || !bounds(node.bounds)
      || !Array.isArray(node.patterns) || node.patterns.length > 7
      || node.patterns.some(pattern => typeof pattern !== 'string' || !PATTERNS.has(pattern))
      || new Set(node.patterns).size !== node.patterns.length
      || (node.state !== undefined && (!stateTokens(node.state) || (node.password && node.state !== '')))) {
      protocol('The UIA addon returned an invalid control.')
    }
    seen.add(node.id)
    nodes.push({
      id: node.id as UiaElementId,
      ...(node.parentId === undefined ? {} : { parentId: node.parentId as UiaElementId }),
      name: node.name, automationId: node.automationId, className: node.className,
      controlType: node.controlType, enabled: node.enabled, offscreen: node.offscreen, password: node.password,
      bounds: {
        left: Number(node.bounds.left), top: Number(node.bounds.top),
        width: Number(node.bounds.width), height: Number(node.bounds.height),
      },
      patterns: node.patterns as UiaPattern[],
      ...(node.state === undefined ? {} : { state: node.state }),
    })
  }
  const result: UiaSnapshot = {
    snapshotId: value.snapshotId as UiaSnapshotId, windowHandle: value.windowHandle,
    processId: value.processId, nodes, truncated: value.truncated, reasons: value.reasons as string[],
  }
  if (windowBounds !== undefined) {
    result.windowBounds = {
      left: Number(windowBounds.left), top: Number(windowBounds.top),
      width: Number(windowBounds.width), height: Number(windowBounds.height),
    }
  }
  if (sensitiveRects !== undefined) {
    result.sensitiveRects = sensitiveRects.map((rect: UiaBounds) => ({
      left: rect.left, top: rect.top, width: rect.width, height: rect.height,
    }))
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > limits.maxResultBytes) {
    protocol('The UIA addon exceeded its snapshot byte budget.')
  }
  return result
}

/** Synchronous UIA owner. Call only inside a disposable helper; close joins its dedicated MTA thread. */
export class UiaSession {
  private readonly native: NativeSession
  private closed = false
  private closeFailure: UiaError | undefined

  /**
   * Load the Windows addon and create an independent MTA owner; importing this module does not load it.
   * @param label - caller name for initialization errors; retained identities use an independent random UUID.
   * @param options - explicit UIA waits and snapshot lifetime.
   */
  constructor(label: string, options: UiaSessionOptions) {
    if (!token(label) || label.length > 64) invalid('UIA session label must contain 1–64 printable identifier characters.')
    if (!object(options) || !integer(options.connectionTimeoutMs, 60_000) || !integer(options.transactionTimeoutMs, 60_000)
      || !integer(options.snapshotTtlMs, 600_000)) invalid('Invalid UIA session wait or lifetime.')
    if (process.platform !== 'win32' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
      throw new UiaError('UIA_UNSUPPORTED_PLATFORM', 'UI Automation requires Windows x64 or arm64.')
    }
    try {
      const require = createRequire(import.meta.url)
      const manifest = require.resolve(`@deepseek-ai/node-addon-system-win32-${process.arch}/package.json`)
      const binding: unknown = require(join(dirname(manifest), 'bin', 'uia.node'))
      if (!nativeModule(binding)) protocol('The UIA addon has no session constructor.')
      const native = new binding.UiaSession(randomUUID(), { ...options })
      if (!nativeSession(native)) {
        const incompatible = new UiaError('UIA_PROTOCOL_ERROR', 'The UIA addon has an incompatible session interface.')
        if (object(native) && typeof native.close === 'function') {
          try {
            native.close()
          } catch (cleanup) {
            throw new AggregateError([incompatible, cleanup], 'The incompatible UIA session could not be closed.')
          }
        }
        throw incompatible
      }
      this.native = native
    } catch (cause) {
      throw new UiaError('UIA_UNAVAILABLE', `The prebuilt Windows UIA addon for ${label} could not be loaded or initialized.`, { cause })
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new UiaError('UIA_DISPOSED', 'This UIA session is closed.')
  }

  /**
   * Replace the retained snapshot with bounded controls from a window or the foreground window.
   * @param options - explicit traversal/text/byte limits and optional HWND string.
   * @returns canonical control descriptions with instance-owned identities and truncation reasons.
   */
  snapshot(options: UiaSnapshotOptions): UiaSnapshot {
    this.assertOpen()
    if (!object(options) || (options.windowHandle !== undefined && !windowHandle(options.windowHandle))
      || !integer(options.maxNodes, 10_000) || !integer(options.maxScanNodes, 100_000)
      || options.maxScanNodes < options.maxNodes || !integer(options.maxDepth, 64)
      || !integer(options.maxTextChars, 1_000_000) || !integer(options.maxResultBytes, 16_777_216, 256)) {
      invalid('Invalid UIA window or traversal limit.')
    }
    const response = callNative(() => this.native.snapshot({ ...options }))
    if (!object(response)) protocol('The UIA addon returned an invalid snapshot envelope.')
    if (response.error !== undefined) {
      if (response.value !== undefined) protocol('The UIA addon returned both a snapshot and an error.')
      nativeFailure(response.error)
    }
    return validateSnapshot(response.value, options)
  }

  private action(snapshotId: UiaSnapshotId, elementId: UiaElementId, value?: string): { completed: true } {
    this.assertOpen()
    if (!token(snapshotId) || !token(elementId)) invalid('Invalid UIA snapshot or element identity.')
    const response = callNative(() => value === undefined
      ? this.native.invoke(snapshotId, elementId)
      : this.native.setValue(snapshotId, elementId, value))
    return completed(response)
  }

  /** Dispatch one extended action; an addon without that method fails loudly instead of simulating it. */
  private extended(method: ExtendedMethod, args: [UiaSnapshotId, ...unknown[]]): { completed: true } {
    this.assertOpen()
    if (!token(args[0])) invalid('Invalid UIA snapshot identity.')
    const native: unknown = Reflect.get(this.native, method)
    if (typeof native !== 'function') {
      throw new UiaError('UIA_UNAVAILABLE', `The loaded Windows UIA addon does not support ${method}.`)
    }
    return completed(callNative(() => Reflect.apply(native, this.native, args)))
  }

  /**
   * Toggle a retained control through its Toggle pattern; an attempted native action consumes the snapshot.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param elementId - control identity from that snapshot.
   * @returns confirmed completion; transport loss still leaves the caller's outcome unknown.
   */
  toggle(snapshotId: UiaSnapshotId, elementId: UiaElementId): { completed: true } {
    if (!token(elementId)) invalid('Invalid UIA element identity.')
    return this.extended('toggle', [snapshotId, elementId])
  }

  /**
   * Select a retained item through its SelectionItem pattern; an attempted native action consumes the snapshot.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param elementId - control identity from that snapshot.
   * @returns confirmed completion; transport loss still leaves the caller's outcome unknown.
   */
  select(snapshotId: UiaSnapshotId, elementId: UiaElementId): { completed: true } {
    if (!token(elementId)) invalid('Invalid UIA element identity.')
    return this.extended('select', [snapshotId, elementId])
  }

  /**
   * Expand or collapse a retained control through its ExpandCollapse pattern.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param elementId - control identity from that snapshot.
   * @param expand - true expands the control; false collapses it.
   * @returns confirmed completion; an attempted native action consumes the snapshot.
   */
  expandCollapse(snapshotId: UiaSnapshotId, elementId: UiaElementId, expand: boolean): { completed: true } {
    if (!token(elementId) || typeof expand !== 'boolean') invalid('Invalid UIA element identity or expand flag.')
    return this.extended('expandCollapse', [snapshotId, elementId, expand])
  }

  /**
   * Scroll a retained container one step through its Scroll pattern.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param elementId - control identity from that snapshot.
   * @param direction - axis and sign of the scroll step.
   * @param amount - `small` for one line or unit, `large` for one page.
   * @returns confirmed completion; an attempted native action consumes the snapshot.
   */
  scroll(snapshotId: UiaSnapshotId, elementId: UiaElementId, direction: UiaScrollDirection, amount: UiaScrollAmount): { completed: true } {
    if (!token(elementId) || typeof direction !== 'string' || !SCROLL_DIRECTIONS.has(direction)
      || typeof amount !== 'string' || !SCROLL_AMOUNTS.has(amount)) {
      invalid('Invalid UIA element identity, scroll direction, or scroll amount.')
    }
    return this.extended('scroll', [snapshotId, elementId, direction, amount])
  }

  /**
   * Apply one explicit operation to the snapshot's top-level window through its Window pattern; `focus` instead calls
   * SetForegroundWindow and reports failure when Windows refuses. The action consumes the snapshot.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param op - window operation; `close` destroys the window.
   * @returns confirmed completion; transport loss still leaves the caller's outcome unknown.
   */
  windowOp(snapshotId: UiaSnapshotId, op: UiaWindowOp): { completed: true } {
    if (typeof op !== 'string' || !WINDOW_OPS.has(op)) invalid('Invalid UIA window operation.')
    return this.extended('windowOp', [snapshotId, op])
  }

  /**
   * Invoke a retained control; an attempted native action consumes the snapshot.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param elementId - control identity from that snapshot.
   * @returns confirmed completion; transport loss still leaves the caller's outcome unknown.
   */
  invoke(snapshotId: UiaSnapshotId, elementId: UiaElementId): { completed: true } {
    return this.action(snapshotId, elementId)
  }

  /**
   * Replace a writable control's value; never falls back to mouse or keyboard input.
   * @param snapshotId - current snapshot identity returned by this instance.
   * @param elementId - control identity from that snapshot.
   * @param value - bounded text, including an empty string to clear a control.
   * @returns confirmed completion; an attempted native action consumes the snapshot.
   */
  setValue(snapshotId: UiaSnapshotId, elementId: UiaElementId, value: string): { completed: true } {
    this.assertOpen()
    if (typeof value !== 'string' || value.includes('\0') || value.length > 1_000_000) {
      invalid('UIA values must be bounded text without NUL.')
    }
    return this.action(snapshotId, elementId, value)
  }

  /** Release retained COM objects and join the MTA thread; repeat calls preserve the first close result. */
  close(): void {
    if (this.closeFailure !== undefined) throw this.closeFailure
    if (this.closed) return
    this.closed = true
    try {
      this.native.close()
    } catch (cause) {
      this.closeFailure = new UiaError('UIA_WORKER_FAILED', 'The UIA addon could not confirm session cleanup.', { cause })
      throw this.closeFailure
    }
  }
}
