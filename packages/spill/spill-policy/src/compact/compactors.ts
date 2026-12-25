/** Deterministic, zero-LLM structure-aware output compactors. @module @deepseek-ai/dsh-spill-policy/compact/compactors */
import type { ResolvedCompactionConfig } from './config.ts'

/** Identifiers for the built-in structure-aware compaction strategies. */
export type CompactionStrategy = 'git-diff' | 'test-output' | 'json' | 'duplicate-lines'

/** Matched structural compaction output paired with its strategy name. */
export interface CompactionMatch {
  /** Strategy that produced the compacted text. */
  readonly strategy: CompactionStrategy
  /** Compacted UTF-8 text strictly shorter than its input. */
  readonly text: string
}

const FOLDABLE_DIFF_FILENAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'composer.lock',
  'go.sum',
  'gemfile.lock',
])

const FOLDABLE_DIFF_SUFFIXES = ['.min.js', '.min.css', '.map', '.snap'] as const

const PASSING_TEST_PATTERNS = [
  /^\s*(?:✓|✔)\s+\S/,
  /^\s*PASS\s+\S/,
  /^--- PASS:\s+\S/,
  /^ok\s+\S+\s+(?:\d+(?:\.\d+)?m?s|\(cached\))/,
  /^test\s+\S+\s+\.\.\.\s+ok$/,
  /^\S+::\S+\s+PASSED(?:\s+\[[^\]]+\])?$/,
] as const

const FAILURE_INDICATORS = [
  'FAIL',
  'FAILED',
  'AssertionError',
  'Expected',
  'Received',
  'panicked at',
  '× ',
  '✗ ',
  '--- FAIL:',
  'Error:',
] as const

const MIN_FOLDED_PASSING_TESTS = 4
const MAX_DUPLICATE_BLOCK_LINES = 8
const MAX_JSON_DEPTH = 64

/** Extract the target path from a `diff --git a/... b/...` header line. */
function diffSectionPath(headerLine: string): string {
  const split = headerLine.lastIndexOf(' b/')
  const rawPath = split >= 0 ? headerLine.slice(split + 3) : headerLine.slice('diff --git '.length)
  return rawPath.replaceAll('"', '').trim()
}

/** Whether a diff path refers to a lockfile or generated bundle that should be folded whole. */
function isFoldableDiffPath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').toLowerCase()
  const slash = normalized.lastIndexOf('/')
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized
  if (FOLDABLE_DIFF_FILENAMES.has(base)) return true
  return FOLDABLE_DIFF_SUFFIXES.some(suffix => base.endsWith(suffix))
}

/** Count added and deleted diff body lines inside hunk content (after `@@` headers). */
function countDiffDelta(lines: readonly string[]): { added: number; deleted: number } {
  let added = 0
  let deleted = 0
  for (const line of lines) {
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) deleted += 1
  }
  return { added, deleted }
}

/** Fold one hunk when its body exceeds `maxHunkLines`, preserving head and tail context. */
function foldOversizedHunk(hunkLines: readonly string[], maxHunkLines: number): { lines: string[]; folded: boolean } {
  const header = hunkLines[0] as string
  const body = hunkLines.slice(1)
  if (body.length <= maxHunkLines) return { lines: [...hunkLines], folded: false }
  const headCount = Math.ceil(maxHunkLines / 2)
  const tailCount = Math.floor(maxHunkLines / 2)
  const middle = body.slice(headCount, body.length - tailCount)
  const { added, deleted } = countDiffDelta(middle)
  return {
    folded: true,
    lines: [
      header,
      ...body.slice(0, headCount),
      `[... ${middle.length} diff lines folded (+${added} / -${deleted}) ...]`,
      ...body.slice(body.length - tailCount),
    ],
  }
}

/**
 * Compact unified git diff output by folding lockfiles, generated files, and oversized hunks.
 * Normal source diffs below `maxHunkLines` stay verbatim.
 * @param text - cleaned tool output text.
 * @param maxHunkLines - maximum body lines retained inside one hunk before folding its middle.
 * @returns compacted diff text, or `null` when input is not a diff or nothing folded.
 */
export function compactGitDiff(text: string, maxHunkLines: number): string | null {
  if (!text.includes('diff --git ')) return null
  const lines = text.split('\n')
  const sectionStarts: number[] = []
  let hasDiffMarker = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string
    if (line.startsWith('diff --git ')) sectionStarts.push(index)
    if (line.startsWith('@@ ') || line.startsWith('+++ ') || line.startsWith('Binary files ')) hasDiffMarker = true
  }
  if (sectionStarts.length === 0 || !hasDiffMarker) return null

  const out: string[] = lines.slice(0, sectionStarts[0])
  let changed = false

  for (let sectionIndex = 0; sectionIndex < sectionStarts.length; sectionIndex += 1) {
    const start = sectionStarts[sectionIndex] as number
    const end = sectionIndex + 1 < sectionStarts.length ? (sectionStarts[sectionIndex + 1] as number) : lines.length
    const section = lines.slice(start, end)
    const filePath = diffSectionPath(section[0] as string)
    const firstHunk = section.findIndex((line, offset) => offset > 0 && line.startsWith('@@ '))

    if (isFoldableDiffPath(filePath) && firstHunk > 0) {
      const header = section.slice(0, firstHunk)
      const body = section.slice(firstHunk)
      const { added, deleted } = countDiffDelta(body)
      out.push(...header, `[... generated/lockfile diff folded (+${added} / -${deleted} lines) ...]`)
      changed = true
      continue
    }

    if (firstHunk < 0) {
      out.push(...section)
      continue
    }

    out.push(...section.slice(0, firstHunk))
    let hunkStart = firstHunk
    for (let cursor = firstHunk + 1; cursor <= section.length; cursor += 1) {
      if (cursor < section.length && !(section[cursor] as string).startsWith('@@ ')) continue
      const hunk = foldOversizedHunk(section.slice(hunkStart, cursor), maxHunkLines)
      out.push(...hunk.lines)
      if (hunk.folded) changed = true
      hunkStart = cursor
    }
  }

  return changed ? out.join('\n') : null
}

/** Whether a line signals failure/diagnostic details that must never be folded. */
function isFailureLine(line: string): boolean {
  return FAILURE_INDICATORS.some(marker => line.includes(marker))
}

/** Whether a line matches an unambiguous passing test-runner entry. */
function isPassingTestLine(line: string): boolean {
  if (isFailureLine(line)) return false
  return PASSING_TEST_PATTERNS.some(pattern => pattern.test(line))
}

/**
 * Compact test-runner logs by folding contiguous runs of passing test lines while
 * preserving every failing test, stack trace, assertion diff, and summary line.
 * @param text - cleaned tool output text.
 * @returns compacted test output, or `null` when fewer than four passing lines fold.
 */
export function compactTestOutput(text: string): string | null {
  const lines = text.split('\n')
  const out: string[] = []
  let foldedTotal = 0
  let index = 0

  while (index < lines.length) {
    if (!isPassingTestLine(lines[index] as string)) {
      out.push(lines[index] as string)
      index += 1
      continue
    }
    let end = index + 1
    while (end < lines.length && isPassingTestLine(lines[end] as string)) end += 1
    const runLength = end - index
    if (runLength >= 2) {
      out.push(`[... ${runLength} passing tests folded ...]`)
      foldedTotal += runLength
    } else {
      out.push(lines[index] as string)
    }
    index = end
  }

  return foldedTotal >= MIN_FOLDED_PASSING_TESTS ? out.join('\n') : null
}

/** Slice a string to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
function safePrefix(value: string, maxChars: number): string {
  let cut = maxChars
  const prev = value.charCodeAt(cut - 1)
  const curr = value.charCodeAt(cut)
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) cut -= 1
  return value.slice(0, cut)
}

/** Recursively truncate oversized JSON arrays and strings while preserving structure. */
function compactJsonValue(
  value: unknown,
  maxArrayItems: number,
  maxStringChars: number,
  state: { changed: boolean },
  depth: number,
): unknown {
  if (typeof value === 'string') {
    if (value.length <= maxStringChars) return value
    const head = safePrefix(value, maxStringChars)
    const truncated = `${head}... (${value.length - head.length} more chars truncated)`
    if (Buffer.byteLength(truncated, 'utf8') >= Buffer.byteLength(value, 'utf8')) return value
    state.changed = true
    return truncated
  }
  if (depth >= MAX_JSON_DEPTH) return value
  if (Array.isArray(value)) {
    if (value.length <= maxArrayItems) {
      return value.map(item => compactJsonValue(item, maxArrayItems, maxStringChars, state, depth + 1))
    }
    state.changed = true
    const headCount = Math.ceil(maxArrayItems / 2)
    const tailCount = Math.floor(maxArrayItems / 2)
    const omitted = value.length - headCount - tailCount
    return [
      ...value.slice(0, headCount).map(item => compactJsonValue(item, maxArrayItems, maxStringChars, state, depth + 1)),
      `... (${omitted} more items omitted; total ${value.length})`,
      ...value.slice(value.length - tailCount).map(item => compactJsonValue(item, maxArrayItems, maxStringChars, state, depth + 1)),
    ]
  }
  if (value !== null && typeof value === 'object') {
    const out = Object.create(null) as Record<string, unknown>
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(out, key, {
        enumerable: true,
        configurable: true,
        writable: true,
        value: compactJsonValue(entry, maxArrayItems, maxStringChars, state, depth + 1),
      })
    }
    return out
  }
  return value
}

/**
 * Compact JSON output by removing redundant whitespace and bounding oversized arrays and strings.
 * @param text - cleaned tool output text.
 * @param maxArrayItems - maximum array items retained before inserting an omission marker.
 * @param maxStringChars - maximum string length retained before truncating its tail.
 * @returns compact valid JSON text, or `null` when input is not JSON or did not shrink.
 */
export function compactJson(text: string, maxArrayItems: number, maxStringChars: number): string | null {
  const trimmed = text.trim()
  const looksObject = trimmed.startsWith('{') && trimmed.endsWith('}')
  const looksArray = trimmed.startsWith('[') && trimmed.endsWith(']')
  if (!looksObject && !looksArray) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (parseError) {
    // Non-JSON tool output with matching outer braces falls through to later strategies.
    void parseError
    return null
  }

  const state = { changed: false }
  const compacted = compactJsonValue(parsed, maxArrayItems, maxStringChars, state, 0)
  const serialized = JSON.stringify(compacted)
  if (!state.changed && Buffer.byteLength(serialized, 'utf8') >= Buffer.byteLength(text, 'utf8')) {
    return null
  }
  return serialized
}

/** Normalize volatile timestamps and hex pointers while preserving line numbers for repeat detection. */
function normalizeLineKey(line: string): string {
  const trimmed = line.trim()
  if (trimmed.length === 0) return ''
  return trimmed
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
    .replace(/\b0x[0-9a-fA-F]{4,}\b/g, '<hex>')
}

/** Compare two equal-length normalized key slices for equality. */
function sameKeyBlock(keys: readonly string[], leftStart: number, rightStart: number, size: number): boolean {
  for (let offset = 0; offset < size; offset += 1) {
    if (keys[leftStart + offset] !== keys[rightStart + offset]) return false
  }
  return true
}

/** Find the smallest consecutive repeated block (2..8 lines) at `index` meeting `minRepeat`. */
function findRepeatedBlock(
  keys: readonly string[],
  index: number,
  minRepeat: number,
): { size: number; repeats: number } | null {
  const maxBlock = Math.min(MAX_DUPLICATE_BLOCK_LINES, Math.floor((keys.length - index) / minRepeat))
  for (let size = 2; size <= maxBlock; size += 1) {
    const hasContent = keys.slice(index, index + size).some(key => key.length > 0)
    if (!hasContent) continue
    let repeats = 1
    while (
      index + (repeats + 1) * size <= keys.length
      && sameKeyBlock(keys, index, index + repeats * size, size)
    ) {
      repeats += 1
    }
    if (repeats >= minRepeat) return { size, repeats }
  }
  return null
}

/**
 * Collapse consecutive repeated lines and consecutive repeated multiline blocks.
 * @param text - cleaned tool output text.
 * @param minRepeat - minimum consecutive repetition count required to collapse.
 * @returns compacted text, or `null` when no repetition met `minRepeat`.
 */
export function compactDuplicateLines(text: string, minRepeat: number): string | null {
  const lines = text.split('\n')
  const keys = lines.map(normalizeLineKey)
  const singlePassLines: string[] = []
  const singlePassKeys: string[] = []
  let changed = false

  let index = 0
  while (index < lines.length) {
    const key = keys[index] as string
    if (key.length === 0) {
      singlePassLines.push(lines[index] as string)
      singlePassKeys.push(key)
      index += 1
      continue
    }
    let end = index + 1
    while (end < lines.length && keys[end] === key) end += 1
    const count = end - index
    if (count >= minRepeat) {
      singlePassLines.push(lines[index] as string, `[... repeated ${count - 1} more times ...]`)
      singlePassKeys.push(key, '')
      changed = true
    } else {
      for (let cursor = index; cursor < end; cursor += 1) {
        singlePassLines.push(lines[cursor] as string)
        singlePassKeys.push(keys[cursor] as string)
      }
    }
    index = end
  }

  const out: string[] = []
  index = 0
  while (index < singlePassLines.length) {
    const repeated = findRepeatedBlock(singlePassKeys, index, minRepeat)
    if (repeated !== null) {
      out.push(
        ...singlePassLines.slice(index, index + repeated.size),
        `[... block of ${repeated.size} lines repeated ${repeated.repeats - 1} more times ...]`,
      )
      index += repeated.repeats * repeated.size
      changed = true
    } else {
      out.push(singlePassLines[index] as string)
      index += 1
    }
  }

  return changed ? out.join('\n') : null
}

/**
 * Run enabled structure-aware compactors in deterministic priority order and return
 * the first match that strictly reduces UTF-8 byte length.
 * @param text - cleaned text block candidate.
 * @param config - resolved compaction configuration.
 * @returns matched strategy and compacted text, or `null` when nothing shrank the block.
 */
export function compactText(text: string, config: ResolvedCompactionConfig): CompactionMatch | null {
  const inputBytes = Buffer.byteLength(text, 'utf8')
  const tryMatch = (strategy: CompactionStrategy, candidate: string | null): CompactionMatch | null => {
    if (candidate === null) return null
    return Buffer.byteLength(candidate, 'utf8') < inputBytes ? { strategy, text: candidate } : null
  }

  if (config.strategies.gitDiff) {
    const match = tryMatch('git-diff', compactGitDiff(text, config.diffMaxHunkLines))
    if (match !== null) return match
  }
  if (config.strategies.testOutput) {
    const match = tryMatch('test-output', compactTestOutput(text))
    if (match !== null) return match
  }
  if (config.strategies.json) {
    const match = tryMatch('json', compactJson(text, config.jsonMaxArrayItems, config.jsonMaxStringChars))
    if (match !== null) return match
  }
  if (config.strategies.duplicateLines) {
    const match = tryMatch('duplicate-lines', compactDuplicateLines(text, config.duplicateMinRepeat))
    if (match !== null) return match
  }
  return null
}
