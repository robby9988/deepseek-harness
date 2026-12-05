/**
 * Shared prompt, target-config, reasoning-selection, and response-parsing
 * helpers for model-backed session-title providers (`session-title-first-prompt-llm`,
 * `session-title-all-prompts-llm`).
 * @module @deepseek-ai/dsh-session-title-llm/provider
 */

import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { normalizeSessionTitle, type SessionTitleUserMessage } from '@deepseek-ai/dsh-session-title'
import {
  resolveSessionTitleLlmConfig,
  type ResolvedSessionTitleLlmConfig,
  type SessionTitleLlmConfig,
  type SessionTitleLlmResponse,
} from './index.ts'

/** Required execution controls plus title-length targets; no defaults. */
export interface SessionTitleTargetConfig extends SessionTitleLlmConfig {
  /** Target word count for non-CJK titles. */
  readonly targetWords: number
  /** Target character count for Chinese, Japanese, or Korean titles. */
  readonly targetCjkCharacters: number
}

/** Validated immutable provider policy with title-length targets. */
export interface ResolvedSessionTitleTargetConfig extends ResolvedSessionTitleLlmConfig {
  /** Target word count for non-CJK titles. */
  readonly targetWords: number
  /** Target character count for Chinese, Japanese, or Korean titles. */
  readonly targetCjkCharacters: number
}

/** Validate one positive title-length target. */
function assertTarget(providerName: string, field: 'targetWords' | 'targetCjkCharacters', value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${providerName}: ${field} must be a positive integer`)
  }
  return value
}

/**
 * Validate the shared execution controls and a provider's title-length targets.
 * @param providerName - plugin name used in validation error messages.
 * @param config - untrusted plugin configuration.
 * @returns immutable provider policy.
 */
export function resolveSessionTitleTargetConfig(
  providerName: string,
  config: SessionTitleTargetConfig,
): ResolvedSessionTitleTargetConfig {
  const { targetWords, targetCjkCharacters, ...execution } = config
  return {
    ...resolveSessionTitleLlmConfig(execution),
    targetWords: assertTarget(providerName, 'targetWords', targetWords),
    targetCjkCharacters: assertTarget(providerName, 'targetCjkCharacters', targetCjkCharacters),
  }
}

/**
 * Select the route's least supported reasoning effort for a title call.
 * @param model - detached, deeply frozen metadata from the captured adapter generation.
 * @returns the lowest supported effort id, or `undefined` when the model exposes none.
 */
export function selectLowestReasoningEffort(model: Readonly<LlmResolvedModelInfo>): ReasoningEffortId | undefined {
  return model.reasoning?.efforts[0]?.id
}

/**
 * Build the language-aware system instruction for a session-title request.
 * @param config - validated title-length targets.
 * @param extraLines - optional provider-specific instructions appended after the base rules.
 * @returns the complete system prompt text.
 */
export function buildSessionTitleSystemPrompt(
  config: Pick<ResolvedSessionTitleTargetConfig, 'targetWords' | 'targetCjkCharacters'>,
  extraLines: readonly string[] = [],
): string {
  return [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    'Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
    'Use the language of the messages.',
    `Aim for about ${config.targetWords} words in non-CJK languages or ${config.targetCjkCharacters} CJK characters.`,
    'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.',
    ...extraLines,
  ].join('\n')
}

/**
 * Frame selected human messages as JSON so user text cannot break structural delimiters.
 * @param messages - human messages included in this title request.
 * @param currentTitle - optional anchored provider title for update requests.
 * @returns the user prompt text.
 */
export function frameSessionTitleMessages(
  messages: readonly SessionTitleUserMessage[],
  currentTitle?: string,
): string {
  if (currentTitle !== undefined) {
    return `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle, messages })}`
  }
  return `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages)}`
}

/** Asterisk emphasis wrapping a whole line, such as `**Title**`. */
const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u

/**
 * Take the title from model output: the first non-empty line, without
 * asterisk emphasis that wraps that whole line.
 */
function titleFromOutput(text: string): string {
  const line = text.split(/\r?\n/u).map(item => item.trim()).find(item => item.length > 0) ?? ''
  const groups = EMPHASIS_WRAPPER.exec(line)?.groups
  const marker = groups?.['marker']
  const inner = groups?.['inner']
  return marker === undefined || inner === undefined || inner.includes(marker) ? line : inner
}

/**
 * Reject terminal tool-call or max-token outcomes and derive one non-empty
 * normalized title from the assembled response text blocks.
 * @param response - assembled auxiliary model response.
 * @returns non-empty normalized session title.
 * @throws {Error} when the model emitted tool calls, hit maxOutputTokens, or produced no text.
 */
export function extractSessionTitleFromResponse(response: SessionTitleLlmResponse): string {
  switch (response.finish.kind) {
    case 'stop':
      break
    case 'tool-calls':
      throw new Error('session-title-llm: title output must contain text only')
    case 'max-tokens':
      throw new Error('session-title-llm: title output reached maxOutputTokens')
    /* v8 ignore next -- closed SessionTitleLlmFinish union exhaustiveness guard */
    default: return assertNever(response.finish, 'SessionTitleLlmFinish')
  }
  if (response.blocks.some(block => block.type === 'tool-call')) {
    throw new Error('session-title-llm: title output must contain text only')
  }
  const text = extractTextContent(response.blocks, { separator: ' ' })
  const title = normalizeSessionTitle(titleFromOutput(text), Number.MAX_SAFE_INTEGER)
  if (title.length === 0) throw new Error('session-title-llm: title model produced no text')
  return title
}
