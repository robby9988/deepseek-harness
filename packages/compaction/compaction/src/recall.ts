/**
 * Pure recall-checkpoint footer formatting, parsing, keyword extraction, and
 * surface-event transcript rendering shared by recallable compaction backends
 * and history-recall tools.
 *
 * @module @deepseek-ai/dsh-compaction/recall
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionSeq as SessionSeqType } from '@deepseek-ai/dsh-session'
import { isCompactCheckpointSource } from './checkpoint.ts'

/** Checkpoint role encoded in a deterministic trailing footer line. */
export type CheckpointKind = 'stub' | 'state'

/** Parsed metadata extracted from a code-assembled checkpoint footer line. */
export interface ParsedCheckpointFooter {
  /** Whether the footer marks a frozen index stub or a mutable state checkpoint. */
  readonly kind: CheckpointKind
  /** Sequence number of the `compaction/summary` event owning this checkpoint. */
  readonly summarySeq: SessionSeqType
  /** Inclusive first surface-node seq shadowed by this checkpoint. */
  readonly startSeq: SessionSeqType
  /** Inclusive last surface-node seq shadowed by this checkpoint. */
  readonly endSeq: SessionSeqType
}

/** Options controlling transcript rendering for shadowed surface events. */
export interface RenderTranscriptOptions {
  /**
   * Prefix state-class and legacy compaction checkpoints with
   * `[prior state checkpoint]` while preserving their trailing footers verbatim.
   */
  readonly labelStateCheckpoints?: boolean
}

const FOOTER_PATTERN =
  /^\[(state )?checkpoint c(\d+): shadows conversation span #(\d+)\u2013#(\d+); originals retrievable via history_read\]$/

const KEYWORDS_PREFIX = 'Keywords:'

/**
 * Format the deterministic trailing footer attached to a recallable checkpoint.
 * @param kind - `'stub'` for a frozen index stub or `'state'` for a mutable state checkpoint.
 * @param summarySeq - sequence number of the owning `compaction/summary` event.
 * @param range - inclusive surface-position span shadowed by the checkpoint.
 * @returns exact single-line footer string with an en-dash range separator.
 */
export function formatCheckpointFooter(
  kind: CheckpointKind,
  summarySeq: SessionSeqType,
  range: { start: SessionSeqType; end: SessionSeqType },
): string {
  const prefix = kind === 'state' ? 'state checkpoint' : 'checkpoint'
  return `[${prefix} c${summarySeq}: shadows conversation span #${range.start}\u2013#${range.end}; originals retrievable via history_read]`
}

/**
 * Parse a trailing deterministic checkpoint footer from checkpoint text.
 * @param text - full text of a checkpoint message.
 * @returns parsed footer metadata, or `null` when no valid trailing footer is present.
 */
export function parseCheckpointFooter(text: string): ParsedCheckpointFooter | null {
  const trimmed = text.trimEnd()
  const lastBreak = trimmed.lastIndexOf('\n')
  const lastLine = lastBreak === -1 ? trimmed : trimmed.slice(lastBreak + 1)
  const match = FOOTER_PATTERN.exec(lastLine)
  if (match === null) return null
  const summaryNum = Number(match[2])
  const startNum = Number(match[3])
  const endNum = Number(match[4])
  if (!Number.isSafeInteger(summaryNum) || !Number.isSafeInteger(startNum) || !Number.isSafeInteger(endNum)) {
    return null
  }
  return {
    kind: match[1] === undefined ? 'stub' : 'state',
    summarySeq: SessionSeq(summaryNum),
    startSeq: SessionSeq(startNum),
    endSeq: SessionSeq(endNum),
  }
}

/**
 * Extract the `Keywords:` line from a frozen index stub for deduplication in
 * subsequent chunk-summarization prompts.
 * @param text - full stub text.
 * @returns trimmed `Keywords: ...` line when non-empty, otherwise `null`.
 */
export function extractKeywordLine(text: string): string | null {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith(KEYWORDS_PREFIX)) continue
    if (line.slice(KEYWORDS_PREFIX.length).trim().length === 0) return null
    return line
  }
  return null
}

/**
 * Render surface-type conversation message events into plain transcript blocks.
 * Skips `system/message`, `developer/message`, and all log-only events.
 * @param events - session events in the desired transcript order.
 * @param options - optional labeling for superseded state/legacy checkpoints.
 * @returns rendered `User:`, `Assistant:`, and `Tool result:` blocks separated by blank lines.
 */
export function renderTranscriptEvents(
  events: readonly SessionEvent[],
  options?: RenderTranscriptOptions,
): string {
  const labelState = options?.labelStateCheckpoints === true
  const sections: string[] = []
  for (const event of events) {
    switch (event.type) {
      case 'user/message': {
        const body = renderContentBlocks(event.data.content)
        if (body.length === 0) break
        if (labelState && isCompactCheckpointSource(event.data.source)) {
          const footer = parseCheckpointFooter(body)
          if (footer === null || footer.kind === 'state') {
            sections.push(`User:\n[prior state checkpoint]\n${body}`)
            break
          }
        }
        sections.push(`User:\n${body}`)
        break
      }
      case 'assistant/message': {
        const body = renderContentBlocks(event.data.message.content)
        if (body.length === 0) break
        sections.push(`Assistant:\n${body}`)
        break
      }
      case 'tool/result': {
        const body = renderContentBlocks(event.data.message.content)
        if (event.data.message.isError) {
          sections.push(body.length === 0 ? 'Tool result:\n[error]' : `Tool result:\n[error]\n${body}`)
        } else if (body.length > 0) {
          sections.push(`Tool result:\n${body}`)
        }
        break
      }
      default:
        break
    }
  }
  return sections.join('\n\n')
}

/** Project visible content blocks to plain transcript lines without reasoning noise. */
function renderContentBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) parts.push(block.text)
        break
      case 'tool-call':
        parts.push(`[tool call ${block.name}: ${block.arguments}]`)
        break
      case 'image':
        parts.push('[image]')
        break
      // ContentBlockMap is merge-extensible; omit reasoning and unknown blocks.
      default:
        break
    }
  }
  return parts.join('\n')
}
