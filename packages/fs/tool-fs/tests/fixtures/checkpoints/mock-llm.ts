import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'

const calls = [
  { name: 'read', arguments: { file_path: 'tracked.txt' } },
  { name: 'read', arguments: { file_path: 'removed.txt' } },
  { name: 'apply_patch', arguments: { input: [
    '*** Begin Patch',
    '*** Update File: tracked.txt',
    '@@',
    '-original content',
    '+changed content',
    '*** Delete File: removed.txt',
    '*** Add File: created.txt',
    '+new content',
    '*** End Patch',
  ].join('\n') } },
  { name: 'file_history', arguments: { action: 'list' } },
  { name: 'file_history', arguments: { action: 'restore', checkpoint_id: '00000000-0000-4000-8000-000000000001' } },
  { name: 'read', arguments: { file_path: 'tracked.txt' } },
] as const

class CheckpointFixtureAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 }, defaultMaxTokens: 256_000 }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const results = options.messages.filter(message => message.role === 'tool')
    const previous = results.at(-1)
    if (previous?.isError) throw new Error(`Checkpoint fixture tool failed: ${JSON.stringify(previous.content)}`)
    const call = calls[results.length]
    if (call !== undefined) {
      const id = brandString<ToolCallId>(`checkpoint-call-${results.length + 1}`)
      const args = JSON.stringify(call.arguments)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = 'Checkpoint rollback completed; original files restored and the created file removed.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'checkpoint-fixture-model'
export const inject = ['llm']

/** Script model decisions only; the shipped profile executes and persists every real tool call. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['checkpoint-fixture'], new CheckpointFixtureAdapter())
}
