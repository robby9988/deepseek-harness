/** Keyless model boundary that consumes the actual desktop tool result. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'

class DesktopModelFixture extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!options.tools?.some(tool => tool.name === 'windows_desktop_query')) {
      throw new Error('Desktop tool schema is absent from the model request')
    }
    if (options.tools.some(tool => tool.name === 'windows_excel_write')) {
      throw new Error('Desktop mutations were exposed without explicit opt-in')
    }
    const result = options.messages.findLast(message => message.role === 'tool')
    if (result === undefined) {
      const id = brandString<ToolCallId>('desktop-processes')
      const args = JSON.stringify({ query: 'processes' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'windows_desktop_query', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'windows_desktop_query', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (result.isError) throw new Error('Desktop query returned an error to the model')
    const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
    const reply = `Observed desktop processes: ${text}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'windows-desktop-model-fixture'
export const inject = ['llm']

/** Register the external inference fixture in the real Loader tree. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['desktop-fixture'], new DesktopModelFixture())
}
