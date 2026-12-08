/** Model-facing prompt costs captured from real AgentLoop requests in a fresh plain-Node process. */

import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { estimateSystemMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { mountFixture } from './fixture.ts'
import { WORKLOAD } from './workload.ts'
import type { DiscoveryMode } from './workload.ts'

/** Exact serialization sizes and separately labeled token estimates of one assembled request. */
export interface PromptCost {
  readonly systemBytes: number
  readonly toolSchemaBytes: number
  readonly payloadBytes: number
  readonly estimatedTokens: number
  readonly toolNames: readonly string[]
}

/** Workload outcome from one isolated mode. */
export interface DiscoveryReport {
  readonly mode: DiscoveryMode
  readonly offeredTools: number
  readonly requests: number
  readonly calls: number
  readonly initial: PromptCost
  readonly selected: PromptCost
}

function cost(options: GenerateOptions): PromptCost {
  const messages = options.messages.filter(message => message.role === 'system')
  const system = messages.flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])).join('\n\n')
  const tools = options.tools ?? []
  return {
    systemBytes: Buffer.byteLength(system, 'utf8'),
    toolSchemaBytes: Buffer.byteLength(JSON.stringify(tools), 'utf8'),
    payloadBytes: Buffer.byteLength(JSON.stringify({ system, tools }), 'utf8'),
    estimatedTokens: messages.reduce((total, message) => total + estimateSystemMessage(message), 0)
      + estimateToolsTokens({ config: { provider: options.provider, model: options.model }, tools }),
    toolNames: tools.map(tool => tool.name),
  }
}

class DiscoveryAdapter extends LlmAdapter {
  readonly costs: PromptCost[] = []
  readonly selectedStep: number

  constructor(private readonly mode: DiscoveryMode) {
    super()
    this.selectedStep = mode === 'eager' ? 0 : mode === 'on-demand' ? 1 : 2
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.messages.some(message => message.role === 'tool' && message.isError)) {
      throw new Error('MCP discovery benchmark encountered a failed discovery, loading, or selected tool call')
    }
    const step = this.costs.length
    this.costs.push(cost(options))
    if (step > this.selectedStep) {
      const block = { type: 'text' as const, text: 'Synthetic report read.' }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: block.text }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const search = this.mode === 'search' && step === 0
    const load = step < this.selectedStep && !search
    const block: ToolCallBlock = {
      type: 'tool-call', id: ToolCallId(`discovery-${String(step)}`),
      name: search ? 'mcp__bench__search_tools' : load ? 'mcp__bench__load_tools' : WORKLOAD.selectedPublicName,
      arguments: JSON.stringify(search ? { query: WORKLOAD.selectedRawName }
        : load ? { tools: [WORKLOAD.selectedRawName] } : { project: 'synthetic' }),
    }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

async function measure(mode: DiscoveryMode): Promise<DiscoveryReport> {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    const adapter = new DiscoveryAdapter(mode)
    ctx.effect(() => ctx.llm.registerAdapter(['bench'], adapter))
    const calls = await mountFixture(ctx, mode)
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(brandString<SessionId>(`mcp-discovery-${mode}`), { provider: 'bench', model: 'bench' })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Read synthetic project report 07.' }], source: { kind: 'user' },
    }))
    await agent.whenIdle()
    const initial = adapter.costs[0]
    const selected = adapter.costs[adapter.selectedStep]
    if (initial === undefined || selected === undefined || calls() !== 1 || adapter.costs.length !== adapter.selectedStep + 2) {
      throw new Error('MCP discovery benchmark did not complete its selected tool call and final request')
    }
    return { mode, offeredTools: WORKLOAD.toolCount, requests: adapter.costs.length, calls: calls(), initial, selected }
  } finally {
    await ctx.fiber.dispose()
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, Object.fromEntries([
  '@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-token-meter/estimate',
].map(name => [name, import.meta.resolve(name)])))
const mode = process.argv[2]
if (mode !== 'eager' && mode !== 'on-demand' && mode !== 'search') {
  throw new Error('usage: prompt-cost.worker.js <eager|on-demand|search>')
}
process.stdout.write(JSON.stringify(await measure(mode)) + '\n')
