/** First-human-message model provider for `ctx.sessionTitle`. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title/types'
import type {} from '@deepseek-ai/dsh-session-title'
import {
  buildSessionTitleSystemPrompt,
  executeSessionTitleLlm,
  extractSessionTitleFromResponse,
  frameSessionTitleMessages,
  resolveSessionTitleTargetConfig,
  selectLowestReasoningEffort,
  SessionTitleLlmConfigFields,
  SessionTitleTargetConfigFields,
  type SessionTitleTargetConfig,
} from '@deepseek-ai/dsh-session-title-llm'

export const name = 'session-title-first-prompt-llm'
export const inject = ['sessionTitle', 'llm', 'sessions']

/** Required execution controls plus this provider's title-length targets; no defaults. */
export interface Config extends SessionTitleTargetConfig {
  /** Target word count for non-CJK titles. */
  readonly targetWords: number
  /** Target character count for Chinese, Japanese, or Korean titles. */
  readonly targetCjkCharacters: number
}

/** Loader schema for this provider's required execution controls and title-length targets. */
export const Config: z<Config> = z.object({
  ...SessionTitleTargetConfigFields,
  ...SessionTitleLlmConfigFields,
})

/**
 * Register the first-prompt model provider.
 * @param ctx - context exposing session-title, LLM, and session services.
 * @param config - required route, target, byte, token, and timeout policy.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveSessionTitleTargetConfig(name, config)
  const titleProvider = brandString<SessionTitleProviderId>(name)
  ctx.sessionTitle.register({
    id: titleProvider,
    automatic: 'first-prompt',
    async generate(request) {
      const first = request.messages[0]
      if (first === undefined) throw new Error('first-prompt title provider requires one human message')
      const response = await executeSessionTitleLlm(ctx, resolved, request, titleProvider, {
        system: buildSessionTitleSystemPrompt(resolved),
        input: frameSessionTitleMessages([first]),
        messageSeqs: [first.seq],
        selectReasoningEffort: selectLowestReasoningEffort,
      })
      return {
        title: extractSessionTitleFromResponse(response),
        messageSeqs: [first.seq],
        model: response.model,
      }
    },
  })
}
