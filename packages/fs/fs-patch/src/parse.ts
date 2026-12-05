/**
 * Batch parser following OpenAI Codex rust-v0.158.0 parser.rs and streaming_parser.rs.
 * Adapted into a pure TypeScript parser with original-input diagnostics and no environment routing.
 * Copyright 2025 OpenAI. Apache-2.0 portions and modification notice: ../LICENSE.
 */

import type { PatchHunk, PatchOperation } from './types.ts'

const BEGIN = '*** Begin Patch'
const END = '*** End Patch'
const EOF = '*** End of File'
const MOVE = '*** Move to: '
const ADD = '*** Add File: '
const DELETE = '*** Delete File: '
const UPDATE = '*** Update File: '

/** Rust uses Unicode White_Space (all in the BMP); JavaScript trim also removes BOM. */
const WHITE_SPACE = /\p{White_Space}/u

/** Syntax failure with a one-based line in the original input, including any wrapper. */
export class PatchParseError extends Error {
  constructor(readonly lineNumber: number, readonly reason: string) {
    super(`Invalid patch at line ${lineNumber}: ${reason}`)
    this.name = 'PatchParseError'
  }
}

/** Scan the ends to avoid regex backtracking over long interior whitespace. */
function trim(value: string): string {
  let start = 0
  while (start < value.length && WHITE_SPACE.test(value.charAt(start))) start++
  return trimEnd(value.slice(start))
}

function trimEnd(value: string): string {
  let end = value.length
  while (end > 0 && WHITE_SPACE.test(value.charAt(end - 1))) end--
  return value.slice(0, end)
}

interface InputLine {
  text: string
  number: number
}

function patchLines(patch: string): InputLine[] {
  let leadEnd = 0
  let offset = 0
  while (leadEnd < patch.length && WHITE_SPACE.test(patch.charAt(leadEnd))) {
    if (patch.charCodeAt(leadEnd) === 10) offset++
    leadEnd++
  }
  let trailEnd = patch.length
  while (trailEnd > leadEnd && WHITE_SPACE.test(patch.charAt(trailEnd - 1))) trailEnd--
  const trimmed = patch.slice(leadEnd, trailEnd)
  const rawLines = trimmed.split(/\r?\n/u)
  let startIdx = 0
  let endIdx = rawLines.length
  if (endIdx >= 4) {
    const firstText = rawLines[0] as string
    const lastText = rawLines[endIdx - 1] as string
    if ((firstText === '<<EOF' || firstText === "<<'EOF'" || firstText === '<<"EOF"') && lastText.endsWith('EOF')) {
      startIdx = 1
      endIdx -= 1
    }
  }
  const firstLineText = rawLines[startIdx] as string
  const lastLineText = rawLines[endIdx - 1] as string
  if (trim(firstLineText) !== BEGIN) {
    throw new PatchParseError(offset + startIdx + 1, `Expected '${BEGIN}'`)
  }
  if (trim(lastLineText) !== END) {
    throw new PatchParseError(offset + endIdx, `Expected '${END}'`)
  }
  // Codex joins Rust str::lines output, then its streaming parser strips CR before LF again.
  const count = endIdx - startIdx
  const lines = new Array<InputLine>(count)
  for (let i = 0; i < count; i++) {
    let text = rawLines[startIdx + i] as string
    if (i < count - 1 && text.length > 0 && text.charCodeAt(text.length - 1) === 13) {
      text = text.slice(0, -1)
    }
    lines[i] = { text, number: offset + startIdx + i + 1 }
  }
  return lines
}

function emptyHunk(hunk: PatchHunk): boolean {
  return hunk.oldLines.length === 0 && hunk.newLines.length === 0
}

function ensureUpdate(operation: PatchOperation | undefined, lineNumber: number): void {
  if (operation?.kind !== 'update') return
  const last = operation.hunks.at(-1)
  if (last === undefined) {
    throw new PatchParseError(operation.lineNumber, `Update for '${operation.path}' requires at least one hunk`)
  }
  if (emptyHunk(last)) {
    throw new PatchParseError(lineNumber, 'Update hunk must contain context, added, or removed lines')
  }
}

function newHunk(lineNumber: number): PatchHunk {
  return { lineNumber, oldLines: [], newLines: [], isEndOfFile: false }
}

function readUpdate(operation: Extract<PatchOperation, { kind: 'update' }>, line: InputLine): void {
  const text = trimEnd(line.text)
  const previous = operation.hunks.at(-1)
  const marker = text === '@@' || text.startsWith('@@ ')
  if (previous?.isEndOfFile) {
    if (text === '') return
    if (!marker) throw new PatchParseError(line.number, "Expected '@@' after '*** End of File'")
  }
  if (previous === undefined && operation.moveTo === undefined && text.startsWith(MOVE)) {
    operation.moveTo = text.slice(MOVE.length)
    return
  }
  if (marker) {
    if (previous !== undefined && emptyHunk(previous)) {
      throw new PatchParseError(line.number, 'Update hunk must contain context, added, or removed lines')
    }
    const hunk = newHunk(line.number)
    if (text.startsWith('@@ ')) hunk.context = text.slice(3)
    operation.hunks.push(hunk)
    return
  }
  if (text === EOF) {
    if (previous !== undefined) {
      if (emptyHunk(previous)) {
        throw new PatchParseError(line.number, 'Update hunk must contain context, added, or removed lines')
      }
      previous.isEndOfFile = true
    }
    return
  }
  const prefix = line.text[0]
  if (line.text !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') {
    throw new PatchParseError(line.number, "Expected a context (' '), added ('+'), removed ('-') line, or '@@'")
  }
  const hunk = previous ?? newHunk(line.number)
  if (previous === undefined) operation.hunks.push(hunk)
  const content = line.text.slice(1)
  if (prefix === '+') hunk.newLines.push(content)
  else if (prefix === '-') hunk.oldLines.push(content)
  else {
    hunk.oldLines.push(content)
    hunk.newLines.push(content)
  }
}

/**
 * Parse a complete Codex-style patch without reading or modifying files.
 * @param patch - patch text, optionally wrapped in a literal EOF heredoc.
 * @returns ordered, JSON-serializable operations; an empty patch returns an empty array.
 * @throws PatchParseError for malformed syntax or an unsupported Environment ID header.
 */
export function parsePatch(patch: string): PatchOperation[] {
  const lines = patchLines(patch)
  const operations: PatchOperation[] = []
  let ended = false
  let addLines: string[] | undefined
  const flushAdd = (operation: PatchOperation | undefined) => {
    if (operation?.kind === 'add' && addLines !== undefined) {
      operation.content = addLines.length === 0 ? '' : `${addLines.join('\n')}\n`
      addLines = undefined
    }
  }
  const lastLine = lines.at(-1)
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] as InputLine
    const operation = operations.at(-1)
    // The final marker is trimmed even in update mode by Codex's batch-parser finish step.
    const header = operation?.kind === 'update' && line !== lastLine ? trimEnd(line.text) : trim(line.text)
    if (ended && line !== lastLine) {
      if (trim(line.text) !== '') throw new PatchParseError(line.number, `Unexpected content after '${END}'`)
      continue
    }
    if (header === END) {
      flushAdd(operation)
      ensureUpdate(operation, line.number)
      ended = true
    } else if (header.startsWith(ADD)) {
      flushAdd(operation)
      ensureUpdate(operation, line.number)
      addLines = []
      operations.push({ kind: 'add', path: header.slice(ADD.length), lineNumber: line.number, content: '' })
    } else if (header.startsWith(DELETE)) {
      flushAdd(operation)
      ensureUpdate(operation, line.number)
      operations.push({ kind: 'delete', path: header.slice(DELETE.length), lineNumber: line.number })
    } else if (header.startsWith(UPDATE)) {
      flushAdd(operation)
      ensureUpdate(operation, line.number)
      operations.push({ kind: 'update', path: header.slice(UPDATE.length), lineNumber: line.number, hunks: [] })
    } else if (operations.length === 0 && header.startsWith('*** Environment ID:')) {
      throw new PatchParseError(line.number, 'Environment ID headers are unsupported; the caller selects the filesystem provider')
    } else if (operation?.kind === 'add' && line.text.startsWith('+')) {
      (addLines as string[]).push(line.text.slice(1))
    } else if (operation?.kind === 'update') {
      readUpdate(operation, line)
    } else {
      throw new PatchParseError(line.number, 'Expected an Add File, Delete File, or Update File header; added content must start with +')
    }
  }
  flushAdd(operations.at(-1))
  return operations
}
