/** External inference fixture verifies foreground query and source-tagged notice replay. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'

class NativeReadsModel extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, inputModalities: ['text'] }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const results = options.messages.filter(message => message.role === 'tool')
    if (results.length === 0) {
      const id = brandString<ToolCallId>('query-step-1')
      const argumentsText = JSON.stringify({ query: 'foreground' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'windows_desktop_query', argumentsDelta: argumentsText }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'windows_desktop_query', arguments: argumentsText } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const queried = results[0]
    if (results.length !== 1 || queried?.isError || queried?.content.some(block => block.type !== 'text')
      || !queried?.content.some(block => block.type === 'text' && block.text.includes('Review required'))) {
      throw new Error('Foreground query did not produce the expected text-only result')
    }
    const notified = options.messages.some(message => message.role === 'user' && message.source?.kind === 'windows-notification')
    const text = notified
      ? 'The window says “Review required”. The notification requests a review draft; nothing was sent.'
      : 'The window says “Review required”.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'windows-native-reads-model-fixture'
export const inject = ['llm']

/** Register deterministic inference at the external model boundary. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['native-reads-fixture', 'deepseek-official'], new NativeReadsModel())
}
