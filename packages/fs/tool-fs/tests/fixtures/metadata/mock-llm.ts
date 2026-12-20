import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'

const calls = [
  { name: 'read', arguments: { file_path: 'report.txt' } },
  { name: 'file_metadata', arguments: { file_path: 'report.txt', action: 'read' } },
  { name: 'file_metadata', arguments: { file_path: 'report.txt', action: 'write', summary: 'Revenue report', index_id: 'report-17' } },
  { name: 'file_metadata', arguments: { file_path: 'report.txt', action: 'read' } },
  { name: 'file_metadata', arguments: { file_path: 'report.txt', action: 'clear' } },
  { name: 'file_metadata', arguments: { file_path: 'report.txt', action: 'read' } },
] as const

class MetadataFixtureAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 }, defaultMaxTokens: 256_000 }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const results = options.messages.filter(message => message.role === 'tool')
    if (results.at(-1)?.isError) throw new Error(`Metadata fixture tool failed: ${JSON.stringify(results.at(-1)?.content)}`)
    const call = calls[results.length]
    if (call !== undefined) {
      const id = brandString<ToolCallId>(`metadata-call-${results.length + 1}`)
      const args = JSON.stringify(call.arguments)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = 'Companion metadata written, read and cleared; primary file preserved.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'metadata-fixture-model'
export const inject = ['llm']

/** Supply keyless model decisions while the real profile executes and persists tool calls. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['metadata-fixture'], new MetadataFixtureAdapter())
}
