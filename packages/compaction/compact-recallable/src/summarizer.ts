/**
 * Layered cacheable summarization calls and deterministic checkpoint assembly
 * for `@deepseek-ai/dsh-compact-recallable`.
 *
 * @module @deepseek-ai/dsh-compact-recallable/summarizer
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  formatCheckpointFooter,
  renderTranscriptEvents,
} from '@deepseek-ai/dsh-compaction'
import {
  BlockAssembler,
  contentHasImage,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  FinishReason,
  GenerateOptions,
  RequestMessage,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Exact provider/model pair that receives one summarization request. */
export type SummaryRoute = Pick<GenerateOptions, 'provider' | 'model'>

/** Safe text-only summary content plus the exact auxiliary call envelope. */
export type SummaryResult = {
  readonly summary: ContentBlock[]
  readonly provider: string
  readonly model: string
  readonly maxTokens?: number
  readonly usage?: TokenUsage
} & (
  | {
    readonly rawOutput: ContentBlock[]
    readonly llmStreamCall: true
  }
  | {
    readonly rawOutput?: ContentBlock[]
    readonly llmStreamCall?: never
  }
)

/** Parameters for one frozen-index-stub LLM call. */
export interface StubSummarizationInput {
  readonly passStartStateText: string | null
  readonly priorKeywordLines: readonly string[]
  readonly recentStubs: readonly string[]
  readonly chunkEvents: readonly SessionEvent[]
}

/** Parameters for the single mutable state-checkpoint LLM call. */
export interface StateSummarizationInput {
  readonly priorStateText: string | null
  readonly staledEvents: readonly SessionEvent[]
}

/** Configuration subset consumed by the LLM summarization helpers. */
export interface RecallSummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly stubTokens: number
  readonly stateMaxTokens: number
}

/** Fixed instruction preamble shared across every stub call in a pass. */
export const STUB_PREAMBLE = [
  'Write a terse chronological index entry for ONLY the conversation chunk in the final user message.',
  'Include 2-3 concise lines describing what happened, followed by one line starting with `Keywords:` '
  + 'listing low-frequency literal anchors (exact error strings, config keys, file paths, numeric values).',
  'Do not summarize the background state checkpoint. Do not repeat keywords already listed under '
  + 'previously indexed keywords unless newly changed. Do not write any checkpoint footer or pointer.',
  'Return only the index entry text. Do not call tools or mention compaction.',
].join('\n')

/** Fixed instruction preamble for the single mutable state checkpoint rewrite. */
export const STATE_PREAMBLE = [
  'Produce the updated working-memory state checkpoint merging still-current facts from the prior '
  + 'state checkpoint (when provided) with the newly staled conversation below.',
  'Merge instead of restating: keep active goals, decisions and rationale, constraints, exact paths, '
  + 'commands, error strings, values, current state, open questions, and next steps. Drop stale facts.',
  'Do not write any checkpoint footer or pointer. Return only the checkpoint text. '
  + 'Do not call tools or mention compaction.',
].join('\n')

/**
 * Build the layered cacheable message list for one stub summarization call:
 * fixed preamble, byte-identical pass-start state background, prior stub
 * keyword lines, recent committed stubs, and the chunk transcript.
 * @param input - stub prompt layers.
 * @returns frozen request messages with shared prefix placed first.
 */
export function buildStubMessages(input: StubSummarizationInput): RequestMessage[] {
  const messages: RequestMessage[] = [
    deepFreeze({ role: 'user', content: [{ type: 'text', text: STUB_PREAMBLE }] }),
  ]
  if (input.passStartStateText !== null && input.passStartStateText.length > 0) {
    messages.push(deepFreeze({
      role: 'user',
      content: [{
        type: 'text',
        text: `[Background state checkpoint — do NOT summarize this into the index entry; use it only for context]\n${input.passStartStateText}`,
      }],
    }))
  }
  if (input.priorKeywordLines.length > 0) {
    messages.push(deepFreeze({
      role: 'user',
      content: [{
        type: 'text',
        text: `Previously indexed keywords (do not repeat unless newly changed):\n${input.priorKeywordLines.join('\n')}`,
      }],
    }))
  }
  if (input.recentStubs.length > 0) {
    messages.push(deepFreeze({
      role: 'user',
      content: [{
        type: 'text',
        text: `Most recent committed index entries (for chronological continuity):\n\n${input.recentStubs.join('\n\n')}`,
      }],
    }))
  }
  const transcript = renderTranscriptEvents(input.chunkEvents)
  messages.push(deepFreeze({
    role: 'user',
    content: [{ type: 'text', text: `Chunk to index:\n\n${transcript}` }],
  }))
  return messages
}

/**
 * Build the message list for the mutable state-checkpoint rewrite.
 * @param input - prior state checkpoint text and newly staled events.
 * @returns frozen request messages.
 */
export function buildStateMessages(input: StateSummarizationInput): RequestMessage[] {
  const messages: RequestMessage[] = [
    deepFreeze({ role: 'user', content: [{ type: 'text', text: STATE_PREAMBLE }] }),
  ]
  if (input.priorStateText !== null && input.priorStateText.length > 0) {
    messages.push(deepFreeze({
      role: 'user',
      content: [{ type: 'text', text: `Prior state checkpoint:\n\n${input.priorStateText}` }],
    }))
  }
  const transcript = renderTranscriptEvents(input.staledEvents)
  messages.push(deepFreeze({
    role: 'user',
    content: [{ type: 'text', text: `Newly staled conversation:\n\n${transcript}` }],
  }))
  return messages
}

/**
 * Build the body (without footer) for a deterministic code-only pointer stub.
 * @param reason - why no LLM call was issued for this chunk.
 * @param range - inclusive shadowed surface span.
 * @returns single-line pointer text suitable for both logging and framing.
 */
export function buildCodeOnlyStubBody(
  reason: 'recall-only' | 'fallback' | 'state-only',
  range: { start: SessionSeq; end: SessionSeq },
): string {
  switch (reason) {
    case 'recall-only':
      return `Prior history recall (#${range.start}\u2013#${range.end}); originals omitted from index.`
    case 'state-only':
      return `Prior working-memory state folded (#${range.start}\u2013#${range.end}); use history_read to inspect.`
    case 'fallback':
      return `Conversation span #${range.start}\u2013#${range.end} (index summary unavailable; use history_read to inspect).`
  }
}

/**
 * Attach the deterministic trailing footer to a stub or state body.
 * @param kind - checkpoint class (`'stub'` or `'state'`).
 * @param body - summary text without a footer.
 * @param summarySeq - owning `compaction/summary` seq.
 * @param range - inclusive shadowed surface span.
 * @returns complete checkpoint text ending with the exact footer line.
 */
export function attachCheckpointFooter(
  kind: 'stub' | 'state',
  body: string,
  summarySeq: SessionSeq,
  range: { start: SessionSeq; end: SessionSeq },
): string {
  const trimmed = body.trimEnd()
  const footer = formatCheckpointFooter(kind, summarySeq, range)
  return trimmed.length === 0 ? footer : `${trimmed}\n${footer}`
}

/**
 * Flatten text blocks from a summary result.
 * @param blocks - content blocks returned by a summarizer call.
 * @returns newline-joined text from all text blocks, omitting reasoning and other non-text blocks.
 */
export function summaryBlocksToText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * Run one direct `ctx.llm.stream()` call with `purpose: 'compaction'`.
 * @param ctx - context exposing `ctx.llm`.
 * @param config - resolved provider/model override.
 * @param messages - assembled request messages.
 * @param maxTokens - output token cap for this call.
 * @param agent - owner agent providing session id.
 * @param conversation - fallback conversation route when no explicit summary route is set.
 * @param signal - optional cancellation signal.
 * @returns safe text summary blocks plus exact call envelope.
 */
export async function runSummaryCall(
  ctx: Context,
  config: Pick<RecallSummaryConfig, 'summarizationProvider' | 'summarizationModel'>,
  messages: readonly RequestMessage[],
  maxTokens: number,
  agent: Agent,
  conversation: SummaryRoute | undefined,
  signal?: AbortSignal,
): Promise<SummaryResult> {
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const target = configured ?? conversation
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: set both RecallableCompactionConfig '
      + 'summarization fields, route one request, or set both AgentOptions fields',
    )
  }

  const assembler = new BlockAssembler()
  const options: GenerateOptions = {
    provider: target.provider,
    model: target.model,
    messages: [...messages],
    maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error

  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens,
    ...assembler.usage === undefined ? {} : { usage: assembler.usage },
  }
}

function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted':
      return LlmError.fromFailure(finish.failure)
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)') as Error & { code?: string }
      error.code = 'MAX_TOKENS'
      return error
    }
    default:
      return undefined
  }
}

function summaryText(
  blocks: readonly ContentBlock[],
): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
}
