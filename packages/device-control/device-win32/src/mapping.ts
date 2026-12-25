/** Pure translations between native Win32/UIA/WGC/OCR payloads and gateway vocabulary. */
import { createHash } from 'node:crypto'
import {
  DeviceControlError,
  DeviceId,
  SnapshotId,
  TargetId,
  type DeviceControlErrorCode,
  type DeviceTarget,
  type NormBox,
  type NormPoint,
  type PhysicalRect,
  type SeamContinuity,
  type SemanticPattern,
  type SemanticRole,
  type UiNode,
  type UiTreeSnapshot,
  type Win32WindowMetadata,
} from '@deepseek-ai/dsh-device-control'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { CaptureRegionInput, SomBadge } from '@deepseek-ai/node-addon-system/capture'
import type { WindowOcrResult, WindowOcrWord } from '@deepseek-ai/node-addon-system/ocr'
import type { UiaBounds, UiaElementId, UiaPattern, UiaSnapshot, UiaSnapshotId } from '@deepseek-ai/node-addon-system/uia'

/** Fixed device identity registered by `@deepseek-ai/dsh-device-win32`. */
export const WIN32_DEVICE_ID: DeviceId = DeviceId('win32:local')

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const INTEGRITY_LEVELS: ReadonlySet<Win32WindowMetadata['integrityLevel']> = new Set([
  'untrusted', 'low', 'medium', 'high', 'system', 'unknown',
])

/** Mapping of Windows UIA control type IDs (50000–50040) to gateway semantic roles. */
const UIA_CONTROL_TYPE_ROLES: Readonly<Record<number, SemanticRole>> = {
  50000: 'button',
  50002: 'checkbox',
  50003: 'combobox',
  50004: 'input',
  50005: 'link',
  50006: 'image',
  50007: 'listitem',
  50008: 'list',
  50009: 'menu',
  50010: 'menu',
  50011: 'menuitem',
  50012: 'progress',
  50013: 'radio',
  50015: 'slider',
  50016: 'spinner',
  50018: 'tab',
  50019: 'tabitem',
  50020: 'text',
  50021: 'toolbar',
  50023: 'tree',
  50024: 'treeitem',
  50025: 'custom',
  50026: 'pane',
  50029: 'cell',
  50030: 'input',
  50032: 'window',
  50033: 'pane',
  50036: 'table',
}

/**
 * Translate a numeric Windows UIA control type ID into a gateway semantic role.
 * @param controlType - numeric UIA control type identifier (50000–50040).
 * @returns matching semantic role, or `'custom'` when unmapped.
 */
export function mapUiaControlType(controlType: number): SemanticRole {
  return UIA_CONTROL_TYPE_ROLES[controlType] ?? 'custom'
}

/**
 * Convert native `{ left, top, width, height }` bounds into gateway `PhysicalRect`.
 * @param bounds - native UIA rectangle in physical pixels.
 * @returns gateway physical rectangle.
 */
export function mapUiaBounds(bounds: UiaBounds): PhysicalRect {
  return { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Convert a physical rectangle into clamped integer thousandths (`0..1000`) relative to the window.
 * @param rect - control rectangle in physical screen coordinates.
 * @param windowBounds - owning window rectangle in physical screen coordinates.
 * @returns `[x, y, width, height]` within `0..1000`.
 */
export function computeNormBox(rect: PhysicalRect, windowBounds: PhysicalRect): NormBox {
  if (windowBounds.width <= 0 || windowBounds.height <= 0) return [0, 0, 0, 0]
  const nx = clamp(Math.round(((rect.x - windowBounds.x) / windowBounds.width) * 1000), 0, 1000)
  const ny = clamp(Math.round(((rect.y - windowBounds.y) / windowBounds.height) * 1000), 0, 1000)
  const nw = clamp(Math.round((rect.width / windowBounds.width) * 1000), 0, 1000 - nx)
  const nh = clamp(Math.round((rect.height / windowBounds.height) * 1000), 0, 1000 - ny)
  return [nx, ny, nw, nh]
}

/**
 * Convert a normalized point (`0..1000`) into window-relative physical pixel coordinates.
 * @param point - `[x, y]` in integer thousandths of the target window.
 * @param windowBounds - target window bounds in physical pixels.
 * @returns window-relative integer pixel offset.
 */
export function mapNormPointToPhysical(point: NormPoint, windowBounds: PhysicalRect): { x: number; y: number } {
  const maxX = Math.max(0, windowBounds.width - 1)
  const maxY = Math.max(0, windowBounds.height - 1)
  return {
    x: clamp(Math.round((point[0] / 1000) * Math.max(0, windowBounds.width)), 0, maxX),
    y: clamp(Math.round((point[1] / 1000) * Math.max(0, windowBounds.height)), 0, maxY),
  }
}

/**
 * Sanitize native UIA state text; password nodes never expose state strings.
 * @param state - optional comma-separated native UIA state tokens.
 * @param password - true when the control masks password input.
 * @returns empty string for password controls or absent state.
 */
export function mapUiaState(state: string | undefined, password: boolean): string {
  return password ? '' : (state ?? '')
}

/** Mapped snapshot plus the single-use `shortId -> UiaElementId` resolution table. */
export interface MappedUiaSnapshot {
  readonly snapshot: UiTreeSnapshot
  readonly elementIds: Map<string, UiaElementId>
  readonly sensitiveRects: UiaBounds[]
}

/**
 * Convert a raw native UIA snapshot into a gateway `UiTreeSnapshot` with compact numeric `shortId`s.
 * @param raw - validated native UIA snapshot.
 * @param target - owning `DeviceTarget`.
 * @param seamContinuity - continuity compared against the target's prior snapshot hash.
 * @param capturedAtMs - capture timestamp in epoch milliseconds.
 * @param ocrNodes - optional `source: 'ocr'` nodes appended on empty-tree fallback.
 * @returns mapped snapshot, internal element resolution map, and window-relative sensitive rectangles.
 */
export function mapUiaSnapshot(
  raw: UiaSnapshot,
  target: DeviceTarget,
  seamContinuity: SeamContinuity,
  capturedAtMs: number,
  ocrNodes: readonly UiNode[] = [],
): MappedUiaSnapshot {
  const windowBounds = raw.windowBounds === undefined ? target.bounds : mapUiaBounds(raw.windowBounds)
  const rawToShort = new Map<UiaElementId, string>()
  const elementIds = new Map<string, UiaElementId>()
  const nodes: UiNode[] = []
  raw.nodes.forEach((node, index) => {
    const shortId = String(index + 1)
    rawToShort.set(node.id, shortId)
    elementIds.set(shortId, node.id)
    const physicalBox = mapUiaBounds(node.bounds)
    const parentShortId = node.parentId === undefined ? undefined : rawToShort.get(node.parentId)
    nodes.push({
      shortId,
      ...(parentShortId === undefined ? {} : { parentShortId }),
      role: mapUiaControlType(node.controlType),
      name: node.password ? '' : node.name,
      automationId: node.automationId,
      enabled: node.enabled,
      offscreen: node.offscreen,
      password: node.password,
      sensitive: node.password,
      normBox: computeNormBox(physicalBox, windowBounds),
      physicalBox,
      patterns: [...node.patterns] as SemanticPattern[],
      state: mapUiaState(node.state, node.password),
      source: 'uia',
    })
  })
  for (const ocrNode of ocrNodes) nodes.push(ocrNode)
  const sensitiveRects = raw.sensitiveRects === undefined ? [] : raw.sensitiveRects.map(rect => ({ ...rect }))
  return {
    snapshot: {
      snapshotId: SnapshotId(raw.snapshotId),
      target,
      capturedAtMs,
      seamContinuity,
      nodes,
      truncated: raw.truncated,
    },
    elementIds,
    sensitiveRects,
  }
}

/**
 * Convert recognized `Windows.Media.Ocr` words into `source: 'ocr'` nodes.
 * @param ocr - bounded local OCR result whose coordinates are relative to `ocr.region`.
 * @param windowBounds - owning window bounds in physical screen pixels.
 * @param startIndex - first numeric `shortId` to allocate.
 * @returns non-interactive text nodes carrying word rectangles.
 */
export function mapOcrWordsToNodes(
  ocr: WindowOcrResult,
  windowBounds: PhysicalRect,
  startIndex: number,
): UiNode[] {
  return ocr.words.map((word, index) => {
    const physicalBox: PhysicalRect = {
      x: windowBounds.x + ocr.region.left + Math.round(word.left),
      y: windowBounds.y + ocr.region.top + Math.round(word.top),
      width: Math.max(0, Math.round(word.width)),
      height: Math.max(0, Math.round(word.height)),
    }
    return {
      shortId: String(startIndex + index),
      role: 'text',
      name: word.text,
      automationId: '',
      enabled: true,
      offscreen: false,
      password: false,
      sensitive: false,
      normBox: computeNormBox(physicalBox, windowBounds),
      physicalBox,
      patterns: [],
      state: '',
      source: 'ocr',
    }
  })
}

/**
 * Convert screen-absolute physical mask rectangles into clamped window-relative `CaptureRegionInput` entries.
 * @param rects - screen-absolute rectangles produced by `extractSensitiveMaskRects`.
 * @param windowBounds - target window bounds in physical screen pixels.
 * @returns valid positive window-relative rectangles capped to the native 256-entry limit.
 */
export function mapMaskRectsToNative(
  rects: readonly PhysicalRect[],
  windowBounds: PhysicalRect,
): CaptureRegionInput[] {
  const result: CaptureRegionInput[] = []
  if (windowBounds.width <= 0 || windowBounds.height <= 0) return result
  for (const rect of rects) {
    if (result.length >= 256) break
    const left = clamp(Math.floor(rect.x - windowBounds.x), 0, windowBounds.width)
    const top = clamp(Math.floor(rect.y - windowBounds.y), 0, windowBounds.height)
    const right = clamp(Math.ceil(rect.x - windowBounds.x + rect.width), 0, windowBounds.width)
    const bottom = clamp(Math.ceil(rect.y - windowBounds.y + rect.height), 0, windowBounds.height)
    if (right > left && bottom > top) {
      result.push({ left, top, width: right - left, height: bottom - top })
    }
  }
  return result
}

/**
 * Build sparse Set-of-Mark badges for visible non-sensitive interactive or named controls.
 * @param nodes - snapshot UI nodes.
 * @param windowBounds - target window bounds in physical pixels.
 * @param maxBadges - maximum badge pills requested by the gateway (`0..256`).
 * @returns native `SomBadge` list with 1–4 ASCII character labels inside the window bounds.
 */
export function buildSomBadges(
  nodes: readonly UiNode[],
  windowBounds: PhysicalRect,
  maxBadges: number,
): SomBadge[] {
  const cap = clamp(Math.floor(maxBadges), 0, 256)
  if (cap === 0 || windowBounds.width <= 0 || windowBounds.height <= 0) return []
  const badges: SomBadge[] = []
  for (const node of nodes) {
    if (badges.length >= cap) break
    if (node.password || node.sensitive || node.offscreen) continue
    if (node.patterns.length === 0 && node.name.trim().length === 0) continue
    if (!/^[A-Za-z0-9+\-.:%/]{1,4}$/u.test(node.shortId)) continue
    const left = clamp(Math.floor(node.physicalBox.x - windowBounds.x), 0, windowBounds.width - 1)
    const top = clamp(Math.floor(node.physicalBox.y - windowBounds.y), 0, windowBounds.height - 1)
    const right = clamp(Math.ceil(node.physicalBox.x - windowBounds.x + node.physicalBox.width), left, windowBounds.width)
    const bottom = clamp(Math.ceil(node.physicalBox.y - windowBounds.y + node.physicalBox.height), top, windowBounds.height)
    if (right <= left || bottom <= top) continue
    badges.push({ label: node.shortId, left, top, width: right - left, height: bottom - top })
  }
  return badges
}

/**
 * Compute a deterministic digest of control identities, text, state, and geometry for seam checks.
 * @param snapshot - mapped UI tree snapshot.
 * @returns 64-character lowercase hex SHA-256 digest.
 */
export function computeSnapshotHash(snapshot: UiTreeSnapshot): string {
  const canonical = snapshot.nodes.map(node => [
    node.shortId, node.role, node.name, node.state, node.enabled ? 1 : 0,
    node.physicalBox.x, node.physicalBox.y, node.physicalBox.width, node.physicalBox.height,
  ])
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/**
 * Check that raw bytes begin with a valid PNG signature and IHDR chunk matching optional dimensions.
 * @param data - decoded PNG byte buffer.
 * @param expectedWidth - optional required IHDR width.
 * @param expectedHeight - optional required IHDR height.
 * @returns true when the signature, IHDR length, chunk type, and dimensions match.
 */
export function isValidPngHeader(data: Uint8Array, expectedWidth?: number, expectedHeight?: number): boolean {
  if (data.byteLength < 24) return false
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false
  if (buf.readUInt32BE(8) !== 13 || buf.toString('ascii', 12, 16) !== 'IHDR') return false
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (width < 1 || height < 1) return false
  if (expectedWidth !== undefined && width !== expectedWidth) return false
  if (expectedHeight !== undefined && height !== expectedHeight) return false
  return true
}

const NATIVE_ERROR_MAP: Readonly<Record<string, DeviceControlErrorCode>> = {
  UIA_INVALID_ARGUMENT: 'DEVICE_INVALID_ARGS',
  UIA_STALE_SNAPSHOT: 'DEVICE_STALE_SNAPSHOT',
  UIA_ELEMENT_UNAVAILABLE: 'DEVICE_STALE_SNAPSHOT',
  UIA_NOT_ENABLED: 'DEVICE_UNSUPPORTED_ACTION',
  UIA_READ_ONLY: 'DEVICE_UNSUPPORTED_ACTION',
  UIA_PATTERN_UNSUPPORTED: 'DEVICE_UNSUPPORTED_ACTION',
  UIA_ACCESS_DENIED: 'DEVICE_UIPI_BLOCKED',
  UIA_TIMEOUT: 'DEVICE_TIMEOUT',
  UIA_RESULT_LIMIT: 'DEVICE_OUTPUT_LIMIT',
  UIA_UNAVAILABLE: 'DEVICE_UNAVAILABLE',
  UIA_UNSUPPORTED_PLATFORM: 'DEVICE_UNAVAILABLE',
  UIA_DISPOSED: 'DEVICE_DISPOSED',
  UIA_WORKER_FAILED: 'DEVICE_UNAVAILABLE',
  UIA_PROTOCOL_ERROR: 'DEVICE_PROTOCOL_ERROR',
  UIA_OPERATION_FAILED: 'DEVICE_OPERATION_FAILED',
  CAPTURE_INVALID_ARGUMENT: 'DEVICE_INVALID_ARGS',
  CAPTURE_WINDOW_UNAVAILABLE: 'DEVICE_TARGET_UNAVAILABLE',
  CAPTURE_ACCESS_DENIED: 'DEVICE_UIPI_BLOCKED',
  CAPTURE_TIMEOUT: 'DEVICE_TIMEOUT',
  CAPTURE_RESULT_LIMIT: 'DEVICE_OUTPUT_LIMIT',
  CAPTURE_TOCTOU_RETRY_REQUIRED: 'DEVICE_TOCTOU_RETRY_REQUIRED',
  CAPTURE_PROTOCOL_ERROR: 'DEVICE_PROTOCOL_ERROR',
  CAPTURE_UNAVAILABLE: 'DEVICE_UNAVAILABLE',
  CAPTURE_UNSUPPORTED_PLATFORM: 'DEVICE_UNAVAILABLE',
  CAPTURE_WORKER_FAILED: 'DEVICE_UNAVAILABLE',
  CAPTURE_OPERATION_FAILED: 'DEVICE_OPERATION_FAILED',
  OCR_INVALID_ARGUMENT: 'DEVICE_INVALID_ARGS',
  OCR_WINDOW_UNAVAILABLE: 'DEVICE_TARGET_UNAVAILABLE',
  OCR_ACCESS_DENIED: 'DEVICE_UIPI_BLOCKED',
  OCR_TIMEOUT: 'DEVICE_TIMEOUT',
  OCR_RESULT_LIMIT: 'DEVICE_OUTPUT_LIMIT',
  OCR_PROTOCOL_ERROR: 'DEVICE_PROTOCOL_ERROR',
  OCR_UNAVAILABLE: 'DEVICE_UNAVAILABLE',
  OCR_WORKER_FAILED: 'DEVICE_UNAVAILABLE',
  OCR_OPERATION_FAILED: 'DEVICE_OPERATION_FAILED',
  INPUT_INVALID_ARGUMENT: 'DEVICE_INVALID_ARGS',
  INPUT_UIPI_BLOCKED: 'DEVICE_UIPI_BLOCKED',
  INPUT_UNSUPPORTED_TARGET: 'DEVICE_UNSUPPORTED_ACTION',
  INPUT_WINDOW_UNAVAILABLE: 'DEVICE_TARGET_UNAVAILABLE',
  INPUT_INTERRUPTED_BY_USER: 'DEVICE_INTERRUPTED_BY_USER',
  INPUT_UNAVAILABLE: 'DEVICE_UNAVAILABLE',
  INPUT_UNSUPPORTED_PLATFORM: 'DEVICE_UNAVAILABLE',
  INPUT_WORKER_FAILED: 'DEVICE_UNAVAILABLE',
  INPUT_PROTOCOL_ERROR: 'DEVICE_PROTOCOL_ERROR',
  INPUT_OPERATION_FAILED: 'DEVICE_OPERATION_FAILED',
  OVERLAY_INVALID_ARGUMENT: 'DEVICE_INVALID_ARGS',
  OVERLAY_UNAVAILABLE: 'DEVICE_UNAVAILABLE',
  OVERLAY_DISPOSED: 'DEVICE_DISPOSED',
  OVERLAY_UNSUPPORTED_PLATFORM: 'DEVICE_UNAVAILABLE',
  OVERLAY_PROTOCOL_ERROR: 'DEVICE_PROTOCOL_ERROR',
  OVERLAY_OPERATION_FAILED: 'DEVICE_OPERATION_FAILED',
}

/**
 * Map a native addon error code onto the gateway's typed {@link DeviceControlErrorCode}.
 * @param code - native code such as `INPUT_UIPI_BLOCKED` or `CAPTURE_TOCTOU_RETRY_REQUIRED`.
 * @param message - human-readable diagnostic message.
 * @param cause - optional underlying error.
 * @returns typed gateway error.
 */
export function mapNativeError(code: string, message: string, cause?: unknown): DeviceControlError {
  const mapped = NATIVE_ERROR_MAP[code] ?? 'DEVICE_OPERATION_FAILED'
  return new DeviceControlError(message, mapped, cause === undefined ? undefined : { cause })
}

function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: JsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

const UIA_PATTERNS: ReadonlySet<UiaPattern> = new Set([
  'invoke', 'value', 'toggle', 'selection', 'expand_collapse', 'scroll', 'window',
])

function parseUiaBounds(value: JsonValue | undefined): UiaBounds | undefined {
  if (!isJsonRecord(value)
    || !isFiniteNumber(value.left) || !isFiniteNumber(value.top)
    || !isFiniteNumber(value.width) || !isFiniteNumber(value.height)
    || value.width < 0 || value.height < 0) {
    return undefined
  }
  return { left: value.left, top: value.top, width: value.width, height: value.height }
}

/**
 * Validate a raw UIA snapshot JSON object received across the worker wire boundary.
 * @param raw - decoded JSON object from the UIA helper.
 * @returns validated native `UiaSnapshot`.
 */
export function parseUiaSnapshot(raw: Record<string, JsonValue>): UiaSnapshot {
  if (typeof raw.snapshotId !== 'string' || typeof raw.windowHandle !== 'string'
    || typeof raw.processId !== 'number' || !Number.isSafeInteger(raw.processId)
    || !Array.isArray(raw.nodes) || typeof raw.truncated !== 'boolean'
    || !Array.isArray(raw.reasons) || raw.reasons.some(entry => typeof entry !== 'string')) {
    throw new DeviceControlError('Invalid snapshot returned by the UIA helper.', 'DEVICE_PROTOCOL_ERROR')
  }
  const windowBounds = raw.windowBounds === undefined ? undefined : parseUiaBounds(raw.windowBounds)
  if (raw.windowBounds !== undefined && windowBounds === undefined) {
    throw new DeviceControlError('Invalid windowBounds returned by the UIA helper.', 'DEVICE_PROTOCOL_ERROR')
  }
  let sensitiveRects: UiaBounds[] | undefined
  if (raw.sensitiveRects !== undefined) {
    if (!Array.isArray(raw.sensitiveRects)) {
      throw new DeviceControlError('Invalid sensitiveRects returned by the UIA helper.', 'DEVICE_PROTOCOL_ERROR')
    }
    sensitiveRects = raw.sensitiveRects.map((entry) => {
      const rect = parseUiaBounds(entry)
      if (rect === undefined) {
        throw new DeviceControlError('Invalid sensitive rectangle returned by the UIA helper.', 'DEVICE_PROTOCOL_ERROR')
      }
      return rect
    })
  }
  const nodes = raw.nodes.map((entry) => {
    if (!isJsonRecord(entry)
      || typeof entry.id !== 'string'
      || (entry.parentId !== undefined && typeof entry.parentId !== 'string')
      || typeof entry.name !== 'string'
      || typeof entry.automationId !== 'string'
      || typeof entry.className !== 'string'
      || typeof entry.controlType !== 'number' || !Number.isSafeInteger(entry.controlType)
      || typeof entry.enabled !== 'boolean'
      || typeof entry.offscreen !== 'boolean'
      || typeof entry.password !== 'boolean'
      || (entry.state !== undefined && typeof entry.state !== 'string')
      || !Array.isArray(entry.patterns)
      || entry.patterns.some(pat => typeof pat !== 'string' || !UIA_PATTERNS.has(pat as UiaPattern))) {
      throw new DeviceControlError('Invalid control node returned by the UIA helper.', 'DEVICE_PROTOCOL_ERROR')
    }
    const bounds = parseUiaBounds(entry.bounds)
    if (bounds === undefined) {
      throw new DeviceControlError('Invalid control bounds returned by the UIA helper.', 'DEVICE_PROTOCOL_ERROR')
    }
    return {
      id: entry.id as UiaElementId,
      ...(entry.parentId === undefined ? {} : { parentId: entry.parentId as UiaElementId }),
      name: entry.name,
      automationId: entry.automationId,
      className: entry.className,
      controlType: entry.controlType,
      enabled: entry.enabled,
      offscreen: entry.offscreen,
      password: entry.password,
      bounds,
      patterns: entry.patterns as UiaPattern[],
      ...(entry.state === undefined ? {} : { state: entry.state }),
    }
  })
  return {
    snapshotId: raw.snapshotId as UiaSnapshotId,
    windowHandle: raw.windowHandle,
    processId: raw.processId,
    nodes,
    truncated: raw.truncated,
    reasons: raw.reasons as string[],
    ...(windowBounds === undefined ? {} : { windowBounds }),
    ...(sensitiveRects === undefined ? {} : { sensitiveRects }),
  }
}

/**
 * Validate a raw OCR result JSON object received across the capture worker wire boundary.
 * @param raw - decoded JSON object from the capture/OCR helper.
 * @returns validated native `WindowOcrResult`.
 */
export function parseOcrResult(raw: Record<string, JsonValue>): WindowOcrResult {
  const region = parseUiaBounds(raw.region)
  if (typeof raw.windowHandle !== 'string'
    || typeof raw.processId !== 'number' || !Number.isSafeInteger(raw.processId)
    || typeof raw.sourceWidth !== 'number' || !Number.isSafeInteger(raw.sourceWidth)
    || typeof raw.sourceHeight !== 'number' || !Number.isSafeInteger(raw.sourceHeight)
    || region === undefined
    || typeof raw.language !== 'string'
    || typeof raw.text !== 'string'
    || typeof raw.truncated !== 'boolean'
    || !Array.isArray(raw.words)) {
    throw new DeviceControlError('Invalid OCR result returned by the capture helper.', 'DEVICE_PROTOCOL_ERROR')
  }
  const words: WindowOcrWord[] = raw.words.map((entry) => {
    if (!isJsonRecord(entry)
      || typeof entry.text !== 'string'
      || !isFiniteNumber(entry.left) || !isFiniteNumber(entry.top)
      || !isFiniteNumber(entry.width) || !isFiniteNumber(entry.height)) {
      throw new DeviceControlError('Invalid OCR word returned by the capture helper.', 'DEVICE_PROTOCOL_ERROR')
    }
    return { text: entry.text, left: entry.left, top: entry.top, width: entry.width, height: entry.height }
  })
  return {
    windowHandle: raw.windowHandle,
    processId: raw.processId,
    sourceWidth: raw.sourceWidth,
    sourceHeight: raw.sourceHeight,
    region,
    language: raw.language,
    text: raw.text,
    words,
    truncated: raw.truncated,
  }
}

/**
 * Validate and map one top-level window record returned by the Windows enumeration worker.
 * @param raw - decoded JSON object from the enumeration helper.
 * @param deviceId - owning device identity.
 * @returns validated `DeviceTarget`.
 */
export function mapTargetRecord(raw: Record<string, JsonValue>, deviceId: DeviceId): DeviceTarget {
  const {
    windowHandle,
    processId,
    windowClass,
    title,
    appIdentifier,
    displayAppName,
    bounds,
    dpiScale,
    foreground,
    integrityLevel,
    aumid,
  } = raw
  if (typeof windowHandle !== 'string' || !/^[1-9][0-9]{0,19}$/.test(windowHandle)
    || typeof processId !== 'number' || !Number.isSafeInteger(processId) || processId < 1 || processId > 0xffffffff
    || typeof windowClass !== 'string' || typeof title !== 'string'
    || typeof appIdentifier !== 'string' || typeof displayAppName !== 'string'
    || !isJsonRecord(bounds)
    || !isFiniteNumber(bounds.x) || !isFiniteNumber(bounds.y)
    || !isFiniteNumber(bounds.width) || !isFiniteNumber(bounds.height)
    || bounds.width < 0 || bounds.height < 0
    || !isFiniteNumber(dpiScale) || dpiScale <= 0
    || typeof foreground !== 'boolean'
    || typeof integrityLevel !== 'string' || !INTEGRITY_LEVELS.has(integrityLevel as Win32WindowMetadata['integrityLevel'])
    || (aumid !== undefined && typeof aumid !== 'string')) {
    throw new DeviceControlError('Invalid window record returned by the Windows enumeration helper.', 'DEVICE_PROTOCOL_ERROR')
  }
  const win32: Win32WindowMetadata = {
    windowHandle,
    processId,
    windowClass,
    integrityLevel: integrityLevel as Win32WindowMetadata['integrityLevel'],
    ...(aumid === undefined || aumid.length === 0 ? {} : { aumid }),
  }
  return {
    deviceId,
    targetId: TargetId(windowHandle),
    kind: 'windows-desktop',
    title,
    appIdentifier,
    displayAppName,
    bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    dpiScale,
    foreground,
    win32,
  }
}
