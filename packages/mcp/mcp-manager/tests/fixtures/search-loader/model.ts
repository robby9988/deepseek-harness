/** Keyless inference boundary: every next call consumes a real preceding tool result. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'

function* call(id: string, name: string, args: object): Generator<StreamChunk> {
  const callId = brandString<ToolCallId>(id)
  const argumentsJson = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsJson }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: argumentsJson } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

class SearchModelFixture extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model }
  }

  async* stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const result = options.messages.findLast(message => message.role === 'tool')
    if (result === undefined) {
      if (options.tools?.some(tool => tool.name === 'mcp__demo__connect')) {
        yield* call('connect-demo', 'mcp__demo__connect', {})
        return
      }
      yield* call('search-employee', 'mcp__demo__search_tools', { query: 'employee' })
      return
    }
    if (result.toolCallId === 'connect-demo' && !result.isError) {
      if (!options.tools?.some(tool => tool.name === 'mcp__demo__search_tools')) {
        throw new Error('Connecting did not expose discovery to the next model step')
      }
      yield* call('search-employee', 'mcp__demo__search_tools', { query: 'employee' })
      return
    }
    if (result.isError) throw new Error(`MCP search fixture received a failed tool call: ${result.toolCallId}`)
    const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
    if (result.toolCallId === 'search-employee') {
      const value: unknown = JSON.parse(text)
      if (value === null || typeof value !== 'object' || !('tools' in value) || !Array.isArray(value.tools)) {
        throw new Error('Search did not return its actual tool metadata to the model')
      }
      const first: unknown = value.tools[0]
      if (first === null || typeof first !== 'object' || !('name' in first) || typeof first.name !== 'string') {
        throw new Error('Search returned no loadable tool name')
      }
      yield* call('load-employee', 'mcp__demo__load_tools', { tools: [first.name] })
      return
    }
    if (result.toolCallId === 'load-employee') {
      if (!options.tools?.some(tool => tool.name === 'mcp__demo__employee_lookup')) {
        throw new Error('Loaded tool was not exposed to the next model step')
      }
      yield* call('lookup-employee', 'mcp__demo__employee_lookup', { email: 'ada@example.test' })
      return
    }
    if (result.toolCallId !== 'lookup-employee') throw new Error('Unexpected tool result in search fixture')
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'mcp-search-model-fixture'
export const inject = ['llm']

/** Install a deterministic external model without replacing any product orchestration. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['search-fixture'], new SearchModelFixture())
}
