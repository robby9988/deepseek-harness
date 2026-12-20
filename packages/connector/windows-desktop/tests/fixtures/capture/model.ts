/** Deterministic decisions at the model boundary; capture and attachment storage stay real. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'

class CaptureModelFixture extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider, id: model, name: model,
      inputModalities: process.env.DSH_CAPTURE_TEXT_ONLY === '1' ? ['text'] : ['text', 'image'],
    }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!options.tools?.some(tool => tool.name === 'windows_capture_window')) {
      throw new Error('The capture tool was not offered to the model')
    }
    const results = options.messages.filter(message => message.role === 'tool')
    const refused = process.env.DSH_CAPTURE_TEXT_ONLY === '1'
    if (refused && results.length > 0) {
      if (results.length !== 1 || !results[0]?.isError) throw new Error('A text-only model must receive one refusal')
    } else {
      for (const [index, result] of results.entries()) {
        if (result.isError) throw new Error('The capture failed before reaching the model')
        const image = result.content.find(block => block.type === 'image')
        const expected = index === 0 ? 3 : 1
        if (image?.type !== 'image' || image.attachment.width !== expected || image.attachment.height !== expected) {
          throw new Error('The model did not receive the expected durable full-window or cropped image')
        }
      }
    }
    if ((refused && results.length === 1) || results.length === 2) {
      const text = refused ? 'The model cannot accept window images.' : 'Captured the window and its center pixel.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (results.length > 2) throw new Error('Unexpected capture conversation length')
    const id = brandString<ToolCallId>(`capture-step-${results.length + 1}`)
    const args = {
      windowHandle: '0x65', processId: 42,
      ...results.length === 0 ? {} : { region: { left: 1, top: 1, width: 1, height: 1 } },
    }
    const argumentsText = JSON.stringify(args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name: 'windows_capture_window', argumentsDelta: argumentsText }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'windows_capture_window', arguments: argumentsText } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export const name = 'windows-capture-model-fixture'
export const inject = ['llm']

/** Register one image-aware inference adapter for the Loader and snapshot compositions. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['capture-fixture', 'deepseek-official'], new CaptureModelFixture())
}
