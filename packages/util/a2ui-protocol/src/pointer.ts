/**
 * RFC 6901 JSON Pointer reads and immutable writes over one surface data model.
 * Absolute pointers resolve directly; relative `./field` pointers resolve
 * against a caller's scope prefix. Forbidden prototype segments are rejected
 * before any traversal, so a pointer can never reach an inherited member.
 *
 * @module @deepseek-ai/dsh-util-a2ui-protocol/pointer
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { A2UIDataPatch, A2UIValidationIssue } from './types.ts'

/** Segment names whose traversal would reach an object prototype member. */
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Whether one pointer segment addresses an array position rather than an object key. */
function isCanonicalIndex(segment: string): boolean {
  return /^(?:0|[1-9]\d*)$/u.test(segment)
}

/** Whether one JSON value is a plain record rather than an array or a scalar. */
function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One own member of a record, or `undefined` when the record does not declare it. */
function ownValue(record: Readonly<Record<string, JsonValue>>, key: string): JsonValue | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

/**
 * Decode one pointer segment, rejecting a `~` that escapes neither `0` nor `1`.
 * @param raw - one raw segment between two `/` separators.
 * @returns the decoded segment, or null when its escape sequence is malformed.
 */
function unescapeSegment(raw: string): string | null {
  if (!raw.includes('~')) return raw
  let decoded = ''
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw.charAt(index)
    if (character !== '~') {
      decoded += character
      continue
    }
    const escape = raw.charAt(index + 1)
    if (escape === '0') decoded += '~'
    else if (escape === '1') decoded += '/'
    else return null
    index += 1
  }
  return decoded
}

/**
 * Parse one absolute RFC 6901 JSON Pointer into its decoded segments.
 *
 * `''` and `'/'` both address the document root. A pointer that is not
 * absolute, carries a malformed `~` escape, or names a forbidden prototype
 * segment is rejected, because such a pointer could resolve or write an
 * inherited member.
 * @param pointer - candidate pointer text.
 * @returns the decoded segments, or null when the pointer is not admissible.
 */
export function parseJsonPointer(pointer: string): readonly string[] | null {
  if (pointer === '' || pointer === '/') return []
  if (!pointer.startsWith('/')) return null
  const segments: string[] = []
  for (const raw of pointer.slice(1).split('/')) {
    const segment = unescapeSegment(raw)
    if (segment === null || FORBIDDEN_SEGMENTS.has(segment)) return null
    segments.push(segment)
  }
  return segments
}

/**
 * Resolve one pointer against a caller's scope: absolute pointers pass
 * through, `./field` and `.` resolve against `scopePrefix`.
 * @param pointer - candidate pointer text, absolute or scoped.
 * @param scopePrefix - absolute pointer of the scope a relative pointer reads from.
 * @returns the resolved absolute pointer, or null when it is not admissible.
 */
export function resolveScopedPointer(pointer: string, scopePrefix?: string): string | null {
  if (pointer === '' || pointer.startsWith('/')) return parseJsonPointer(pointer) === null ? null : pointer
  if (scopePrefix === undefined) return null
  if (parseJsonPointer(scopePrefix) === null) return null
  const prefix = scopePrefix === '/' ? '' : scopePrefix
  if (pointer === '.') return prefix
  if (!pointer.startsWith('./')) return null
  const rest = pointer.slice(2)
  if (rest === '') return null
  const resolved = `${prefix}/${rest}`
  return parseJsonPointer(resolved) === null ? null : resolved
}

/**
 * Read one pointer out of a JSON value.
 * @param root - value the pointer is resolved against.
 * @param pointer - candidate pointer text, absolute or scoped.
 * @param scopePrefix - absolute pointer of the scope a relative pointer reads from.
 * @returns the addressed value, or `undefined` when the pointer is inadmissible
 *   or addresses nothing.
 */
export function getJsonPointer(root: JsonValue, pointer: string, scopePrefix?: string): JsonValue | undefined {
  const resolved = resolveScopedPointer(pointer, scopePrefix)
  const segments = resolved === null ? null : parseJsonPointer(resolved)
  if (segments === null) return undefined
  let current: JsonValue = root
  for (const segment of segments) {
    const next = Array.isArray(current)
      ? (isCanonicalIndex(segment) ? current[Number(segment)] : undefined)
      : (isRecord(current) ? ownValue(current, segment) : undefined)
    if (next === undefined) return undefined
    current = next
  }
  return current
}

/**
 * Create the empty container one intermediate pointer segment needs, choosing
 * an array when the next segment addresses an array position.
 * @param nextSegment - the segment read after the created container.
 * @returns an empty array or record.
 */
function emptyContainer(nextSegment: string): JsonValue {
  return isCanonicalIndex(nextSegment) ? [] : {}
}

/**
 * Write one value at one segment of a container, copying every container on
 * the path.
 * @param container - container the segment is resolved in.
 * @param segment - segment resolved in this container.
 * @param rest - segments resolved after this one.
 * @param value - value written at the pointer's end.
 * @returns the copied container holding the write, or null when the segment
 *   addresses no array position, exceeds an array's length, or the path
 *   crosses a value that holds no member.
 */
function writeAt(
  container: JsonValue,
  segment: string,
  rest: readonly string[],
  value: JsonValue,
): JsonValue | null {
  const next = rest[0]
  if (Array.isArray(container)) {
    if (!isCanonicalIndex(segment)) return null
    const position = Number(segment)
    if (position > container.length) return null
    const copy = container.slice()
    if (next === undefined) {
      copy[position] = value
      return copy
    }
    const existing = copy[position]
    const written = writeAt(existing === undefined ? emptyContainer(next) : existing, next, rest.slice(1), value)
    if (written === null) return null
    copy[position] = written
    return copy
  }
  if (!isRecord(container)) return null
  if (next === undefined) return { ...container, [segment]: value }
  const existing = ownValue(container, segment)
  const written = writeAt(existing === undefined ? emptyContainer(next) : existing, next, rest.slice(1), value)
  return written === null ? null : { ...container, [segment]: written }
}

/**
 * Write one value into a data-model root.
 * @param root - data model the write enters.
 * @param segments - decoded pointer segments.
 * @param value - value written at the pointer's end.
 * @returns the copied model holding the write, or null when the pointer
 *   addresses the whole document or crosses a value that holds no member.
 */
function writeIntoRoot(
  root: Readonly<Record<string, JsonValue>>,
  segments: readonly string[],
  value: JsonValue,
): Record<string, JsonValue> | null {
  const segment = segments[0]
  if (segment === undefined) return null
  const next = segments[1]
  if (next === undefined) return { ...root, [segment]: value }
  const existing = ownValue(root, segment)
  const written = writeAt(existing === undefined ? emptyContainer(next) : existing, next, segments.slice(2), value)
  return written === null ? null : { ...root, [segment]: written }
}

/**
 * Remove one segment of a container, copying every container on the path.
 * @param container - container the segment is resolved in.
 * @param segment - segment resolved in this container.
 * @param rest - segments resolved after this one.
 * @returns the copied container after the removal, the same container when
 *   the path addresses nothing, or null when the path crosses a value that
 *   holds no member.
 */
function removeAt(
  container: JsonValue,
  segment: string,
  rest: readonly string[],
): JsonValue | null {
  const next = rest[0]
  if (Array.isArray(container)) {
    if (!isCanonicalIndex(segment)) return null
    const position = Number(segment)
    const existing = container[position]
    if (existing === undefined) return container
    if (next === undefined) {
      const copy = container.slice()
      copy.splice(position, 1)
      return copy
    }
    const updated = removeAt(existing, next, rest.slice(1))
    if (updated === null) return null
    if (updated === existing) return container
    const copy = container.slice()
    copy[position] = updated
    return copy
  }
  if (!isRecord(container)) return null
  const existing = ownValue(container, segment)
  if (existing === undefined) return container
  if (next === undefined) {
    return Object.fromEntries(Object.entries(container).filter(([key]) => key !== segment))
  }
  const updated = removeAt(existing, next, rest.slice(1))
  if (updated === null) return null
  if (updated === existing) return container
  return { ...container, [segment]: updated }
}

/**
 * Remove one segment from a data-model root.
 * @param root - data model the removal enters.
 * @param segments - decoded pointer segments.
 * @returns the copied model without the member, the same model when the
 *   pointer addresses nothing, or null when the pointer addresses the whole
 *   document or crosses a value that holds no member.
 */
function removeFromRoot(
  root: Readonly<Record<string, JsonValue>>,
  segments: readonly string[],
): Record<string, JsonValue> | null {
  const segment = segments[0]
  if (segment === undefined) return null
  const next = segments[1]
  const existing = ownValue(root, segment)
  if (existing === undefined) return root
  if (next === undefined) {
    return Object.fromEntries(Object.entries(root).filter(([key]) => key !== segment))
  }
  const updated = removeAt(existing, next, segments.slice(2))
  if (updated === null) return null
  if (updated === existing) return root
  return { ...root, [segment]: updated }
}

/**
 * Write one value into a data model without mutating the caller's value.
 * @param root - data model the write enters.
 * @param pointer - absolute pointer the value is written at.
 * @param value - value written at the pointer's end.
 * @returns a new data model holding the write; the input model is unchanged.
 * @throws {TypeError} when the pointer is not admissible, addresses the whole
 *   document, or crosses a value that holds no member.
 */
export function setJsonPointer(
  root: Readonly<Record<string, JsonValue>>,
  pointer: string,
  value: JsonValue,
): Record<string, JsonValue> {
  const segments = parseJsonPointer(pointer)
  if (segments === null) {
    throw new TypeError(`setJsonPointer requires an admissible absolute pointer, received ${JSON.stringify(pointer)}`)
  }
  const written = writeIntoRoot(root, segments, value)
  if (written === null) {
    throw new TypeError(`setJsonPointer cannot write ${JSON.stringify(pointer)}: the pointer addresses no member of the model`)
  }
  return written
}

/**
 * Remove one address from a data model without mutating the caller's value.
 * @param root - data model the removal enters.
 * @param pointer - absolute pointer of the removed member.
 * @returns a new data model without the member, or the same model when the
 *   pointer addresses nothing.
 * @throws {TypeError} when the pointer is not admissible, addresses the whole
 *   document, or crosses a value that holds no member.
 */
export function deleteJsonPointer(
  root: Readonly<Record<string, JsonValue>>,
  pointer: string,
): Record<string, JsonValue> {
  const segments = parseJsonPointer(pointer)
  if (segments === null) {
    throw new TypeError(`deleteJsonPointer requires an admissible absolute pointer, received ${JSON.stringify(pointer)}`)
  }
  const removed = removeFromRoot(root, segments)
  if (removed === null) {
    throw new TypeError(`deleteJsonPointer cannot remove ${JSON.stringify(pointer)}: the pointer addresses no member of the model`)
  }
  return removed
}

/**
 * Apply durable data patches in order, validating every pointer before any
 * model is written. A rejected batch leaves the caller's model untouched.
 * @param dataModel - model the patches are applied to.
 * @param patches - pointer writes and removals, applied in order.
 * @returns the patched model, or one issue per patch the model cannot accept.
 */
export function applyA2UIDataPatches(
  dataModel: Readonly<Record<string, JsonValue>>,
  patches: readonly A2UIDataPatch[],
): { ok: true; dataModel: Record<string, JsonValue> } | { ok: false; issues: readonly A2UIValidationIssue[] } {
  const issues: A2UIValidationIssue[] = []
  let model: Readonly<Record<string, JsonValue>> = dataModel
  for (const patch of patches) {
    const segments = parseJsonPointer(patch.path)
    if (segments === null || segments.length === 0) {
      issues.push({
        path: patch.path,
        code: 'INVALID_POINTER',
        message: `${JSON.stringify(patch.path)} is not an absolute JSON Pointer that addresses one member`,
      })
      continue
    }
    const updated = 'remove' in patch
      ? removeFromRoot(model, segments)
      : writeIntoRoot(model, segments, patch.value)
    if (updated === null) {
      issues.push({
        path: patch.path,
        code: 'INVALID_PATCH_TARGET',
        message: `${JSON.stringify(patch.path)} crosses a value that holds no member`,
      })
      continue
    }
    model = updated
  }
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, dataModel: { ...model } }
}
