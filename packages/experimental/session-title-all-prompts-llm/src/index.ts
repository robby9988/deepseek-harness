/** All-human-messages model provider for `ctx.sessionTitle`. */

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

export const name = 'session-title-all-prompts-llm'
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

const ANCHORED_TITLE_RULES = [
  'An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.',
  'Follow-up questions, additional details within the same topic, acknowledgements such as "thanks", and requests to continue do not by themselves justify a title change.',
  'Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.',
  'Change the title only when the messages materially change or expand the main topic or task so that the existing title is no longer accurate.',
] as const

/**
 * Register the all-prompts model provider.
 * @param ctx - context exposing session-title, LLM, and session services.
 * @param config - required route, target, byte, token, and timeout policy.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveSessionTitleTargetConfig(name, config)
  const titleProvider = brandString<SessionTitleProviderId>(name)
  ctx.sessionTitle.register({
    id: titleProvider,
    automatic: 'all-prompts',
    async generate(request) {
      const messageSeqs = request.messages.map(message => message.seq)
      const anchor = request.currentTitle?.source.kind === 'provider' ? request.currentTitle.title : undefined
      const response = await executeSessionTitleLlm(ctx, resolved, request, titleProvider, {
        system: buildSessionTitleSystemPrompt(resolved, anchor === undefined ? [] : ANCHORED_TITLE_RULES),
        input: frameSessionTitleMessages(request.messages, anchor),
        messageSeqs,
        selectReasoningEffort: selectLowestReasoningEffort,
      })
      return {
        title: extractSessionTitleFromResponse(response),
        messageSeqs,
        model: response.model,
      }
    },
  })
}
