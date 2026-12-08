/** Keyless inference; subsequent calls consume real results and next-step schemas. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { COMMANDS, FINAL } from './scenario.ts'

function* call(id: string, name: string, args: object): Generator<StreamChunk> {
  const callId = brandString<ToolCallId>(id)
  const argumentsJson = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsJson }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: argumentsJson } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

class McpPwshModelFixture extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model }
  }

  async* stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const result = options.messages.findLast(message => message.role === 'tool')
    if (result === undefined) { yield* call('directory', 'pwsh', { command: COMMANDS.servers }); return }
    const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
    if (result.isError) throw new Error(`PowerShell MCP fixture received a failed tool call ${result.toolCallId}: ${text}`)
    const id = String(result.toolCallId)
    const shell = (next: string, command: string): Generator<StreamChunk> => call(next, 'pwsh', { command })
    if (id === 'directory') {
      if (text.includes('MCP filesystem discovery is unavailable')) {
        yield* call('fallback-search', 'mcp__demo__search_tools', { query: 'employee' })
      } else {
        if (!text.includes('"toolCount":50')) throw new Error('The directory did not expose its real catalog count')
        yield* shell('resource-directory', COMMANDS.resources)
      }
    } else if (id === 'resource-directory') {
      if (!text.includes('demo')) throw new Error('Resource server not discovered')
      yield* shell('search', COMMANDS.search)
    } else if (id === 'search') {
      if (!text.includes('employee_lookup') || text.includes('PRIVATE_SCHEMA')) throw new Error('Search did not return bounded metadata')
      yield* shell('schema', COMMANDS.schema)
    } else if (id === 'schema') {
      if (!text.includes('PRIVATE_SCHEMA_EMPLOYEE_EMAIL')) throw new Error('Schema read did not return the full selected schema')
      yield* shell('unloaded', COMMANDS.unloaded)
    } else if (id === 'unloaded' || id === 'fallback-search') {
      if (id === 'unloaded' && !text.includes('MCP_PWSH_TOOL_UNAVAILABLE')) throw new Error('An unloaded tool was callable')
      yield* call(id === 'unloaded' ? 'load' : 'fallback-load', 'mcp__demo__load_tools', { tools: ['employee_lookup'] })
    } else if (id === 'load' || id === 'fallback-load') {
      if (!options.tools?.some(tool => tool.name === 'mcp__demo__employee_lookup')) throw new Error('Loading did not admit the next model step')
      if (id === 'load') yield* shell('invoke', COMMANDS.invoke)
      else yield* call('fallback-invoke', 'mcp__demo__employee_lookup', { email: 'ada@example.test' })
    } else if (id === 'invoke') {
      if (!text.includes('Employee: Ada Lovelace')) throw new Error('The nested call did not return the real remote result')
      yield* shell('resource', COMMANDS.resource)
    } else if (id === 'resource' || id === 'fallback-invoke') {
      if (id === 'resource' && !text.includes('Handbook: Ask before sharing.')) throw new Error('The standard resource tool did not run')
      const output = id === 'resource' ? FINAL : text
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } else throw new Error(`Unexpected fixture result ${id}`)
  }
}

export const name = 'mcp-pwsh-model-fixture'
export const inject = ['llm']

export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['mcp-pwsh-fixture'], new McpPwshModelFixture())
}
