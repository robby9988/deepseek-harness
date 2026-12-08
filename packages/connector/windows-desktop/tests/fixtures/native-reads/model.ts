/** External inference fixture verifies text-only OCR and source-tagged notice replay. */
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
      const id = brandString<ToolCallId>('ocr-step-1')
      const argumentsText = JSON.stringify({ windowHandle: '0x65', processId: 42 })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'windows_ocr_window', argumentsDelta: argumentsText }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'windows_ocr_window', arguments: argumentsText } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const recognized = results[0]
    if (results.length !== 1 || recognized?.isError || recognized?.content.some(block => block.type !== 'text')
      || !recognized?.content.some(block => block.type === 'text' && block.text.includes('Review required'))) throw new Error('OCR did not produce the expected text-only result')
    const notified = options.messages.some(message => message.role === 'user' && message.source?.kind === 'windows-notification')
    const text = notified ? 'The window says “Review required”. The notification requests a review draft; nothing was sent.' : 'The window says “Review required”.'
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
