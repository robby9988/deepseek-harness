/**
 * Markdown frontmatter codec and deterministic `MEMORY.md` index renderer.
 *
 * @module @deepseek-ai/dsh-memory/codec
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryError } from './error.ts'
import {
  MemoryId,
  MemoryWorkspaceKey,
  type MemoryEntry,
  type MemoryKind,
  type MemoryOrigin,
  type MemoryScope,
  type MemoryState,
  type VerifiedPathDigest,
} from './types.ts'

const KIND_PRIORITY: Readonly<Record<MemoryKind, number>> = {
  feedback: 0,
  user: 1,
  project: 2,
  reference: 3,
}

const VALID_SCOPES: readonly MemoryScope[] = ['user', 'project']
const VALID_KINDS: readonly MemoryKind[] = ['user', 'feedback', 'project', 'reference']
const VALID_STATES: readonly MemoryState[] = ['active', 'candidate', 'stale', 'archived']
const VALID_ORIGINS: readonly MemoryOrigin[] = ['explicit', 'auto-high', 'auto-low', 'user']

/** Rendered index output with inclusion accounting and UTF-8 byte length. */
export interface RenderedMemoryIndex {
  /** Final Markdown text strictly bounded by `maxIndexBytes`. */
  readonly text: string
  /** Ids included in the hot index. */
  readonly includedIds: MemoryId[]
  /** Eligible entries omitted because of the byte cap. */
  readonly omittedCount: number
  /** UTF-8 byte length of {@link text}. */
  readonly totalBytes: number
}

/** Collapse newlines into spaces so rendered index lines stay single-line. */
function singleLine(value: string): string {
  return value.replaceAll(/[\r\n]+/g, ' ').trim()
}

/** Parse one YAML-like scalar written by JSON quoting or a plain human edit. */
function parseScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"')) {
    try {
      return JSON.parse(trimmed) as string
    } catch (error) {
      throw new MemoryError(`invalid quoted frontmatter string: ${trimmed}`, 'MEMORY_STORAGE_ERROR', { cause: error })
    }
  }
  return trimmed
}

/** Parse an optional finite non-negative integer from frontmatter text. */
function parseInteger(raw: string, field: string): number {
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MemoryError(`frontmatter field "${field}" must be a non-negative integer`, 'MEMORY_STORAGE_ERROR')
  }
  return value
}

/** Assert membership in a closed string enum union. */
function parseEnum<T extends string>(raw: string, allowed: readonly T[], field: string): T {
  const value = parseScalar(raw)
  if (!(allowed as readonly string[]).includes(value)) {
    throw new MemoryError(`invalid frontmatter ${field}: ${JSON.stringify(value)}`, 'MEMORY_STORAGE_ERROR')
  }
  return value as T
}

/**
 * Serialize a memory entry as deterministic YAML frontmatter followed by its Markdown body.
 * @param entry - memory entry to serialize.
 * @returns UTF-8 Markdown document with trailing newline.
 */
export function serializeMemoryEntry(entry: MemoryEntry): string {
  const lines: string[] = [
    '---',
    `id: ${JSON.stringify(entry.id)}`,
    `scope: ${entry.scope}`,
    ...(entry.workspaceKey === undefined ? [] : [`workspaceKey: ${JSON.stringify(entry.workspaceKey)}`]),
    `kind: ${entry.kind}`,
    `state: ${entry.state}`,
    `origin: ${entry.origin}`,
    `title: ${JSON.stringify(entry.title)}`,
    `summary: ${JSON.stringify(entry.summary)}`,
    `pinned: ${String(entry.pinned)}`,
    `hitCount: ${String(entry.hitCount)}`,
    ...(entry.lastHitAt === undefined ? [] : [`lastHitAt: ${String(entry.lastHitAt)}`]),
    `createdAt: ${String(entry.createdAt)}`,
    `updatedAt: ${String(entry.updatedAt)}`,
    ...(entry.sourceSessionId === undefined ? [] : [`sourceSessionId: ${JSON.stringify(entry.sourceSessionId)}`]),
    ...(entry.staleReason === undefined ? [] : [`staleReason: ${JSON.stringify(entry.staleReason)}`]),
  ]
  if (entry.verifiedPaths.length === 0) {
    lines.push('verifiedPaths: []')
  } else {
    lines.push('verifiedPaths:')
    for (const vp of entry.verifiedPaths) {
      lines.push(`  - path: ${JSON.stringify(vp.path)}`)
      lines.push(`    exists: ${String(vp.exists)}`)
      if (vp.size !== undefined) lines.push(`    size: ${String(vp.size)}`)
      if (vp.sha256 !== undefined) lines.push(`    sha256: ${JSON.stringify(vp.sha256)}`)
    }
  }
  lines.push('---', '', entry.content.trimEnd(), '')
  return lines.join('\n')
}

/**
 * Parse a Markdown file with YAML frontmatter back into a validated {@link MemoryEntry}.
 * @param raw - raw UTF-8 Markdown file text.
 * @returns parsed memory entry.
 * @throws {@link MemoryError} with `MEMORY_STORAGE_ERROR` when frontmatter is missing or malformed.
 */
export function parseMemoryEntry(raw: string): MemoryEntry {
  const normalized = raw.replaceAll('\r\n', '\n')
  if (!normalized.startsWith('---\n')) {
    throw new MemoryError('memory file is missing leading YAML frontmatter fence', 'MEMORY_STORAGE_ERROR')
  }
  const closingIndex = normalized.indexOf('\n---', 4)
  if (closingIndex < 0) {
    throw new MemoryError('memory file is missing closing YAML frontmatter fence', 'MEMORY_STORAGE_ERROR')
  }
  const header = normalized.slice(4, closingIndex)
  const afterFence = normalized.slice(closingIndex + 4)
  const content = afterFence.replace(/^\n+/, '').trimEnd()

  const fields = new Map<string, string>()
  const verifiedPaths: VerifiedPathDigest[] = []
  let inVerifiedPaths = false
  let currentPath: { path?: string; exists?: boolean; size?: number; sha256?: string } | undefined

  const flushPath = (): void => {
    if (currentPath === undefined) return
    if (currentPath.path === undefined || currentPath.exists === undefined) {
      throw new MemoryError('frontmatter verifiedPaths item requires path and exists', 'MEMORY_STORAGE_ERROR')
    }
    verifiedPaths.push({
      path: currentPath.path,
      exists: currentPath.exists,
      ...(currentPath.size === undefined ? {} : { size: currentPath.size }),
      ...(currentPath.sha256 === undefined ? {} : { sha256: currentPath.sha256 }),
    })
    currentPath = undefined
  }

  for (const line of header.split('\n')) {
    if (line.trim().length === 0) continue
    if (inVerifiedPaths) {
      if (line.startsWith('  - ')) {
        flushPath()
        currentPath = {}
        const sep = line.indexOf(':', 4)
        if (sep > 0) {
          const itemKey = line.slice(4, sep).trim()
          const itemVal = line.slice(sep + 1)
          applyPathField(currentPath, itemKey, itemVal)
        }
        continue
      }
      if (line.startsWith('    ') && currentPath !== undefined) {
        const sep = line.indexOf(':', 4)
        if (sep > 0) {
          const itemKey = line.slice(4, sep).trim()
          const itemVal = line.slice(sep + 1)
          applyPathField(currentPath, itemKey, itemVal)
        }
        continue
      }
      flushPath()
      inVerifiedPaths = false
    }
    const sep = line.indexOf(':')
    if (sep <= 0) {
      throw new MemoryError(`malformed frontmatter line: ${line}`, 'MEMORY_STORAGE_ERROR')
    }
    const key = line.slice(0, sep).trim()
    const value = line.slice(sep + 1)
    if (key === 'verifiedPaths') {
      if (value.trim() !== '[]') inVerifiedPaths = true
      continue
    }
    fields.set(key, value)
  }
  flushPath()

  const requiredField = (name: string): string => {
    const rawValue = fields.get(name)
    if (rawValue === undefined) {
      throw new MemoryError(`frontmatter is missing required field "${name}"`, 'MEMORY_STORAGE_ERROR')
    }
    return rawValue
  }

  const rawWorkspaceKey = fields.get('workspaceKey')
  const rawLastHitAt = fields.get('lastHitAt')
  const rawSessionId = fields.get('sourceSessionId')
  const rawStaleReason = fields.get('staleReason')
  const pinnedRaw = requiredField('pinned').trim()
  if (pinnedRaw !== 'true' && pinnedRaw !== 'false') {
    throw new MemoryError('frontmatter field "pinned" must be true or false', 'MEMORY_STORAGE_ERROR')
  }

  return {
    id: MemoryId(parseScalar(requiredField('id'))),
    scope: parseEnum(requiredField('scope'), VALID_SCOPES, 'scope'),
    ...(rawWorkspaceKey === undefined ? {} : { workspaceKey: MemoryWorkspaceKey(parseScalar(rawWorkspaceKey)) }),
    kind: parseEnum(requiredField('kind'), VALID_KINDS, 'kind'),
    state: parseEnum(requiredField('state'), VALID_STATES, 'state'),
    origin: parseEnum(requiredField('origin'), VALID_ORIGINS, 'origin'),
    title: parseScalar(requiredField('title')),
    summary: parseScalar(requiredField('summary')),
    content,
    pinned: pinnedRaw === 'true',
    hitCount: parseInteger(requiredField('hitCount'), 'hitCount'),
    ...(rawLastHitAt === undefined ? {} : { lastHitAt: parseInteger(rawLastHitAt, 'lastHitAt') }),
    createdAt: parseInteger(requiredField('createdAt'), 'createdAt'),
    updatedAt: parseInteger(requiredField('updatedAt'), 'updatedAt'),
    ...(rawSessionId === undefined ? {} : { sourceSessionId: brandString<SessionId>(parseScalar(rawSessionId)) }),
    verifiedPaths,
    ...(rawStaleReason === undefined ? {} : { staleReason: parseScalar(rawStaleReason) }),
  }
}

/** Populate one field on a `verifiedPaths` frontmatter item. */
function applyPathField(
  target: { path?: string; exists?: boolean; size?: number; sha256?: string },
  key: string,
  rawValue: string,
): void {
  if (key === 'path') {
    target.path = parseScalar(rawValue)
  } else if (key === 'exists') {
    const trimmed = rawValue.trim()
    if (trimmed !== 'true' && trimmed !== 'false') {
      throw new MemoryError('frontmatter verifiedPaths exists must be true or false', 'MEMORY_STORAGE_ERROR')
    }
    target.exists = trimmed === 'true'
  } else if (key === 'size') {
    target.size = parseInteger(rawValue, 'verifiedPaths.size')
  } else if (key === 'sha256') {
    target.sha256 = parseScalar(rawValue)
  }
}

/** Rank eligible entries deterministically for the hot `MEMORY.md` index. */
function compareIndexEntries(left: MemoryEntry, right: MemoryEntry): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
  const kindDelta = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind]
  if (kindDelta !== 0) return kindDelta
  if (left.hitCount !== right.hitCount) return right.hitCount - left.hitCount
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  return left.id < right.id ? -1 : 1
}

/** Format one entry bullet for `MEMORY.md`. */
function formatIndexLine(entry: MemoryEntry): string {
  const badges: string[] = []
  if (entry.pinned) badges.push('[pin]')
  if (entry.origin === 'auto-high') badges.push('[auto]')
  if (entry.state === 'stale') badges.push(`[stale: ${singleLine(entry.staleReason ?? 'unverified')}]`)
  const badgePrefix = badges.length === 0 ? '' : ` ${badges.join(' ')}`
  return `- [${entry.kind}]${badgePrefix} ${singleLine(entry.title)}: ${singleLine(entry.summary)} (id: ${entry.id})`
}

/**
 * Render the hot `MEMORY.md` index for one scope, fitting strictly within `maxIndexBytes`
 * in UTF-8 bytes and appending an overflow footer when eligible entries are omitted.
 * @param entries - entries belonging to one scope.
 * @param maxIndexBytes - strict UTF-8 byte budget for the rendered output.
 * @param headerTitle - H1 heading title (without `# `).
 * @returns bounded index text, included entry ids, omitted count, and UTF-8 byte length.
 */
export function renderMemoryIndex(
  entries: readonly MemoryEntry[],
  maxIndexBytes: number,
  headerTitle: string,
): RenderedMemoryIndex {
  const eligible = entries
    .filter(entry => entry.state === 'active' || entry.state === 'stale')
    .toSorted(compareIndexEntries)
  if (eligible.length === 0) {
    return { text: '', includedIds: [], omittedCount: 0, totalBytes: 0 }
  }

  const header = `# ${singleLine(headerTitle)}\n`
  const includedIds: MemoryId[] = []
  const includedLines: string[] = []

  for (let index = 0; index < eligible.length; index += 1) {
    const entry = eligible[index] as MemoryEntry
    const line = formatIndexLine(entry)
    const remainingAfter = eligible.length - (index + 1)
    const footer = remainingAfter > 0
      ? `\n_${String(remainingAfter)} additional memories searchable via memory_search_\n`
      : ''
    const candidate = `${header}${[...includedLines, line].join('\n')}\n${footer}`
    if (Buffer.byteLength(candidate, 'utf8') > maxIndexBytes) break
    includedLines.push(line)
    includedIds.push(entry.id)
  }

  const omittedCount = eligible.length - includedIds.length
  const footer = omittedCount > 0
    ? `${includedLines.length > 0 ? '\n' : ''}_${String(omittedCount)} additional memories searchable via memory_search_\n`
    : ''
  let text = includedLines.length > 0
    ? `${header}${includedLines.join('\n')}\n${footer}`
    : `${header}${footer}`
  if (Buffer.byteLength(text, 'utf8') > maxIndexBytes) {
    text = text.slice(0, maxIndexBytes)
    while (Buffer.byteLength(text, 'utf8') > maxIndexBytes) {
      text = text.slice(0, -1)
    }
  }
  return {
    text,
    includedIds,
    omittedCount,
    totalBytes: Buffer.byteLength(text, 'utf8'),
  }
}
