/**
 * Preparation pipeline combining terminal cleanup and structure-aware compaction.
 * @module @deepseek-ai/dsh-spill-policy/compact/pipeline
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { RetainableBlock } from '../retention.ts'
import type { ResolvedCompactionConfig } from './config.ts'
import { compactText, type CompactionStrategy } from './compactors.ts'
import { stripTerminalControl } from './normalize.ts'

/** Outcome of running terminal cleanup and optional structural compaction before spill retention. */
export interface PreparedContent {
  /** Lossless terminal-cleaned content (or the original blocks when cleanup is disabled). */
  readonly cleaned: RetainableBlock[]
  /** Whether terminal cleanup modified any text block. */
  readonly cleanedChanged: boolean
  /** UTF-8 byte length across text blocks in the raw input. */
  readonly rawTextBytes: number
  /** UTF-8 byte length across text blocks after terminal cleanup. */
  readonly cleanedTextBytes: number
  /** Best content candidate for inline return or head/tail retention. */
  readonly candidate: RetainableBlock[]
  /** Whether lossy structural compaction was accepted under `minBytes` and `minSavingsRatio`. */
  readonly compacted: boolean
  /** UTF-8 byte length across text blocks in `candidate`. */
  readonly candidateTextBytes: number
  /** Deduplicated strategies applied when `compacted` is true, in encounter order. */
  readonly strategies: readonly CompactionStrategy[]
}

/**
 * Sum UTF-8 text byte lengths across ordered text and image blocks.
 * @param blocks - ordered retainable text/image blocks to measure.
 * @returns total UTF-8 byte length across all text blocks.
 */
export function countTextBytes(blocks: readonly RetainableBlock[]): number {
  return blocks.reduce((total, block) => total + (block.type === 'text' ? Buffer.byteLength(block.text, 'utf8') : 0), 0)
}

/**
 * Merge consecutive text blocks so framing and preview costs are paid once.
 * @param blocks - ordered content blocks whose adjacent text entries should coalesce.
 * @returns a new array with adjacent text blocks concatenated in place.
 */
export function mergeAdjacentText(blocks: readonly ContentBlock[]): ContentBlock[] {
  const merged: ContentBlock[] = []
  for (const block of blocks) {
    const previous = merged.at(-1)
    if (block.type === 'text' && previous?.type === 'text') previous.text += block.text
    else merged.push(block.type === 'text' ? { ...block } : block)
  }
  return merged
}

/**
 * Format the single-line summary banner naming accepted structural strategies and byte reduction.
 * @param strategies - deduplicated strategy identifiers applied to the tool output.
 * @param rawBytes - UTF-8 byte length of the raw text before cleanup and compaction.
 * @param compactedBytes - UTF-8 byte length of the structurally compacted text.
 * @returns formatted compaction summary line for model-facing output.
 */
export function formatCompactionBanner(
  strategies: readonly CompactionStrategy[],
  rawBytes: number,
  compactedBytes: number,
): string {
  return `[Compacted (${strategies.join(', ')}): ${rawBytes} -> ${compactedBytes} bytes]`
}

/**
 * Run optional terminal-control cleanup and structure-aware compaction across retainable blocks.
 * Images stay in their original relative positions and never enter text compactors.
 * @param raw - original ordered text/image blocks from the tool result.
 * @param config - resolved compaction settings, or undefined when compaction is unconfigured.
 * @returns prepared cleaned and structurally compacted candidates with byte accounting.
 */
export function prepareContent(
  raw: readonly RetainableBlock[],
  config: ResolvedCompactionConfig | undefined,
): PreparedContent {
  const rawTextBytes = countTextBytes(raw)
  if (config === undefined) {
    const blocks = [...raw]
    return {
      cleaned: blocks,
      cleanedChanged: false,
      rawTextBytes,
      cleanedTextBytes: rawTextBytes,
      candidate: blocks,
      compacted: false,
      candidateTextBytes: rawTextBytes,
      strategies: [],
    }
  }

  let cleanedChanged = false
  const cleaned: RetainableBlock[] = config.stripTerminalControl
    ? raw.map((block) => {
      if (block.type !== 'text') return block
      const next = stripTerminalControl(block.text)
      if (next !== block.text) cleanedChanged = true
      return next === block.text ? block : { type: 'text', text: next }
    })
    : [...raw]
  const cleanedTextBytes = cleanedChanged ? countTextBytes(cleaned) : rawTextBytes

  if (!config.enabled || cleanedTextBytes < config.minBytes || cleanedTextBytes === 0) {
    return {
      cleaned,
      cleanedChanged,
      rawTextBytes,
      cleanedTextBytes,
      candidate: cleaned,
      compacted: false,
      candidateTextBytes: cleanedTextBytes,
      strategies: [],
    }
  }

  const strategies: CompactionStrategy[] = []
  const seen = new Set<CompactionStrategy>()
  const compactedBlocks = cleaned.map((block): RetainableBlock => {
    if (block.type !== 'text') return block
    const match = compactText(block.text, config)
    if (match === null) return block
    if (!seen.has(match.strategy)) {
      seen.add(match.strategy)
      strategies.push(match.strategy)
    }
    return { type: 'text', text: match.text }
  })

  if (strategies.length === 0) {
    return {
      cleaned,
      cleanedChanged,
      rawTextBytes,
      cleanedTextBytes,
      candidate: cleaned,
      compacted: false,
      candidateTextBytes: cleanedTextBytes,
      strategies: [],
    }
  }

  const compactedTextBytes = countTextBytes(compactedBlocks)
  const savingsRatio = (cleanedTextBytes - compactedTextBytes) / cleanedTextBytes
  if (savingsRatio < config.minSavingsRatio) {
    return {
      cleaned,
      cleanedChanged,
      rawTextBytes,
      cleanedTextBytes,
      candidate: cleaned,
      compacted: false,
      candidateTextBytes: cleanedTextBytes,
      strategies: [],
    }
  }

  return {
    cleaned,
    cleanedChanged,
    rawTextBytes,
    cleanedTextBytes,
    candidate: compactedBlocks,
    compacted: true,
    candidateTextBytes: compactedTextBytes,
    strategies,
  }
}
