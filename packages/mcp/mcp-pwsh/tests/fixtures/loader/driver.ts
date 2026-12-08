/** Real Loader lifecycle plus real AgentLoop; no hand-authored tool or approval events. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { GatewayRequestId } from '../../../src/protocol.ts'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import WindowsPlatformFixture from './platform.ts'
import type {} from './endpoint.ts'
import { COMMANDS, TASK } from './scenario.ts'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('The MCP PowerShell driver requires its Cordis config')
const ctx = await boot('mcp-pwsh-loader', resolveConfigPath(configPath, undefined))
const platform = ctx.subprocess
if (!(platform instanceof WindowsPlatformFixture)) throw new Error('The Loader did not mount the external Windows fixture')
const endpoint = ctx.mcpPwshEndpointFixture
const constrained = platform.languageMode !== 'FullLanguage'
const transcript: { name: string; text: string; isError: boolean }[] = []
const headers: { names: string[]; header: string }[] = []
const nested: unknown[] = []
const approvals: { type: string; data: unknown }[] = []
const calls = new Map<string, string>()
let initialPrompt = ''
let callNumber = 0

function resultText(result: ToolExecutionResult): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

async function shell(owner: Agent, command: string): Promise<ToolExecutionResult> {
  return executeToolFixture(ctx, {
    agent: owner, signal: new AbortController().signal, callId: brandString<ToolCallId>(`outside-turn-${++callNumber}`),
    name: 'pwsh', arguments: { command }, toolStep: ToolStep.capture(ctx.tools, owner),
  })
}

function observe(_sessionId: string, event: SessionEvent): void {
  if (event.type === 'request/header') {
    headers.push({ names: event.data.header.tools?.map(tool => tool.name).sort() ?? [], header: JSON.stringify(event.data.header) })
  } else if (event.type === 'system/message' && initialPrompt === '') {
    initialPrompt = JSON.stringify(event.data.message)
  } else if (event.type === 'tool/call') {
    calls.set(event.data.callId, event.data.name)
  } else if (event.type === 'tool/result') {
    const message = event.data.message
    const name = calls.get(message.toolCallId)
    if (name === undefined) throw new Error('A result has no real preceding tool call')
    transcript.push({
      name, text: message.content.filter(block => block.type === 'text').map(block => block.text).join(''),
      isError: message.isError ?? false,
    })
  } else if (event.type === 'tool/ptc-dispatch') nested.push(event.data)
  else if (event.type === 'approval/asked' || event.type === 'approval/decided') approvals.push({ type: event.type, data: event.data })
}

try {
  const owner = await ctx.agentLoop.create(brandString<SessionId>('mcp-pwsh-loader'), {
    provider: 'mcp-pwsh-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  const bridge = [...ctx.loader.entries()].find(entry => entry.options.id === 'mcp-pwsh')
  const connection = [...ctx.loader.entries()].find(entry => entry.options.id === 'endpoint')
  if (bridge?.fiber === undefined || connection?.fiber === undefined) throw new Error('Missing live Loader entries')
  let warmup: string | undefined
  let restarted: string | undefined
  if (!constrained) {
    await bridge.update({ disabled: true })
    warmup = resultText(await shell(owner, COMMANDS.plain))
    await bridge.update({ disabled: false })
    restarted = resultText(await shell(owner, COMMANDS.servers))
  }
  const output = (await runFixtureTurn(ctx, { task: TASK, onEvent: observe })).output
  const loadedNames = ctx.tools.getAll(owner).map(tool => tool.name).sort()
  const peer = await ctx.agentLoop.create(brandString<SessionId>('mcp-pwsh-loader-peer'), {
    provider: 'mcp-pwsh-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  const peerNames = ctx.tools.getAll(peer).map(tool => tool.name).sort()
  let peerDenied: string | undefined
  let idleRejected = false
  let afterLeaseLoss: string | undefined
  let afterReset: string | undefined
  if (!constrained) {
    peerDenied = resultText(await shell(peer, COMMANDS.invoke))
    const first = platform.relays[0]
    if (first === undefined) throw new Error('No relay was initialized')
    try {
      await first.request({ id: brandString<GatewayRequestId>('outside-lease'), method: 'servers', params: {} })
    } catch {
      idleRejected = true
    }
    afterLeaseLoss = resultText(await shell(owner, COMMANDS.servers))
    afterReset = resultText(await shell(owner, COMMANDS.plain))
  } else {
    afterReset = resultText(await shell(owner, COMMANDS.plain))
  }
  await bridge.update({ disabled: true })
  const afterBridgeUnload = {
    ownerTerminals: ctx.terminals.list(owner).length,
    peerTerminals: ctx.terminals.list(peer).length,
    relayClosed: platform.relays.map(relay => relay.closed),
    directoryAvailable: ctx.get('mcpToolDirectory') !== undefined,
  }
  await connection.update({ disabled: true })
  await writeFile('./mcp-pwsh-loader-report.json', JSON.stringify({
    constrained, warmup, restarted, output, headers, initialPrompt, transcript, nested, approvals,
    loadedNames, peerNames, peerDenied, idleRejected, afterLeaseLoss, afterReset, afterBridgeUnload,
    afterUnload: ctx.tools.getAll(owner).map(tool => tool.name).sort(),
    peerAfterUnload: ctx.tools.getAll(peer).map(tool => tool.name).sort(),
    calls: endpoint.calls, resourceReads: endpoint.resourceReads, httpHeaders: endpoint.headers, answers: endpoint.answers,
    shellInput: platform.terminals.flatMap(terminal => terminal.commands),
    relayInput: platform.relays.flatMap(relay => relay.writes),
    responses: platform.relays.flatMap(relay => relay.responses),
    spawnEnvironments: platform.spawnSpecs.map(spec => spec.env ?? {}),
    terminalCount: platform.terminals.length,
  }))
} finally {
  await ctx.fiber.dispose()
}
