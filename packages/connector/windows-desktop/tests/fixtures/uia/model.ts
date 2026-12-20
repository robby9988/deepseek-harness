/** Keyless model decisions consume the actual tool results and refreshed snapshot ids. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'

function record(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function target(value: unknown, automationId: string): { snapshotId: string; elementId: string } {
  if (!record(value) || typeof value.snapshotId !== 'string' || !Array.isArray(value.nodes)) {
    throw new Error('UIA snapshot did not provide an opaque snapshot id and node array')
  }
  const node = value.nodes.find(entry => record(entry) && entry.automationId === automationId)
  if (!record(node) || typeof node.id !== 'string') throw new Error(`Missing UIA target: ${automationId}`)
  return { snapshotId: value.snapshotId, elementId: node.id }
}

class UiaModelFixture extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const names = new Set(options.tools?.map(tool => tool.name))
    for (const required of ['windows_uia_snapshot', 'windows_uia_set_value', 'windows_uia_invoke']) {
      if (!names.has(required)) throw new Error(`Missing UIA tool schema: ${required}`)
    }
    const results = options.messages.filter(message => message.role === 'tool')
    if (results.some(message => message.isError)) throw new Error('UIA operation returned an error to the model')
    const values = results.map((message) => {
      const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      const value: unknown = JSON.parse(text)
      return value
    })
    if (results.length === 4) {
      const text = 'Updated the report status and invoked Apply status after separate approvals.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    let name: string
    let args: Record<string, JsonValue>
    switch (results.length) {
      case 0:
      case 2:
        name = 'windows_uia_snapshot'
        args = { windowHandle: '101' }
        break
      case 1:
        name = 'windows_uia_set_value'
        args = { ...target(values[0], 'report-value'), value: '已审核 🌏' }
        break
      case 3:
        name = 'windows_uia_invoke'
        args = target(values[2], 'apply-status')
        break
      default:
        throw new Error('Unexpected UIA fixture conversation length')
    }
    const id = brandString<ToolCallId>(`uia-step-${results.length + 1}`)
    const argumentsText = JSON.stringify(args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: argumentsText }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: argumentsText } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export const name = 'windows-uia-model-fixture'
export const inject = ['llm']

/** Register deterministic decisions at the external inference adapter. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['uia-fixture', 'deepseek-official'], new UiaModelFixture())
}
