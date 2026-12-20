/** Real Loader/AgentLoop search → load → invoke, including peer isolation and plugin unload. */
import { writeFile } from 'node:fs/promises'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-mcp-manager'

const configPath = process.argv[2]
if (configPath === undefined) throw new Error('MCP search Loader driver requires its Cordis config')
const ctx = await boot('mcp-search-loader', resolveConfigPath(configPath, undefined))
const transcript: { name: string; text: string; isError: boolean }[] = []
const requests: { step: number; names: string[]; header: string }[] = []
const calls = new Map<string, string>()
let currentHeader: { names: string[]; header: string } | undefined
let initialPrompt: string | undefined
const observe = (_sessionId: string, event: SessionEvent): void => {
  if (event.type === 'request/header') {
    currentHeader = {
      names: event.data.header.tools?.map(tool => tool.name).sort() ?? [],
      header: JSON.stringify(event.data.header),
    }
  } else if (event.type === 'system/message' && initialPrompt === undefined) {
    initialPrompt = JSON.stringify(event.data.message)
  } else if (event.type === 'assistant/message') {
    if (currentHeader === undefined) throw new Error('Model response has no assembled request header')
    requests.push({ step: event.data.step, ...currentHeader })
  } else if (event.type === 'tool/call') {
    calls.set(event.data.callId, event.data.name)
  } else if (event.type === 'tool/result') {
    const message = event.data.message
    const name = calls.get(message.toolCallId)
    if (name === undefined) throw new Error('MCP result has no preceding durable tool call')
    transcript.push({ name, text: message.content.filter(block => block.type === 'text').map(block => block.text).join(''), isError: message.isError ?? false })
  }
}
try {
  let ready = false
  for await (const servers of ctx.mcpManager.watch(AbortSignal.timeout(10_000))) {
    const state = servers.find(server => server.name === 'demo')?.status.state
    if (state === 'failed') throw new Error(`MCP search server failed to start: ${JSON.stringify(servers)}`)
    if (state === 'connected' || state === 'idle') {
      ready = true
      break
    }
  }
  if (!ready) throw new Error('MCP search server never became ready')
  const unsettled = await ctx.mcpManager.whenSettled(AbortSignal.timeout(10_000))
  if (unsettled.length > 0) throw new Error('MCP search server held startup waiting open')
  const status = ctx.mcpManager.list()
  const agent = await ctx.agentLoop.create(brandString<SessionId>('search-loader'), {
    provider: 'search-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  const output = (await runFixtureTurn(ctx, {
    task: 'Find the employee record for ada@example.test, then reply with only its result.', onEvent: observe,
  })).output
  const connectedStatus = ctx.mcpManager.list()
  const peer = await ctx.agentLoop.create(brandString<SessionId>('search-loader-peer'), {
    provider: 'search-fixture', model: 'fixture',
  }, { cwd: process.cwd() })
  const peerNames = ctx.tools.getAll(peer).map(tool => tool.name).sort()
  const denied = await executeToolFixture(ctx, {
    agent: peer,
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>('peer-denied'),
    name: 'mcp__demo__employee_lookup',
    arguments: { email: 'peer@example.test' },
  })
  const entry = [...ctx.loader.entries()].find(item => item.options.id === 'mcp-search-manager')
  if (entry?.fiber === undefined) throw new Error('Manager has no live Loader entry')
  // Disable through its owning Loader entry, which awaits the complete plugin teardown.
  await entry.update({ disabled: true })
  await writeFile('./search-loader-report.json', JSON.stringify({
    status, connectedStatus, requests, initialPrompt, transcript, output, peerNames,
    peerDenied: {
      isError: denied.isError,
      code: denied.error?.info?.code,
      text: denied.content.filter(block => block.type === 'text').map(block => block.text).join(''),
    },
    afterUnload: ctx.tools.getAll(agent).map(tool => tool.name),
    peerAfterUnload: ctx.tools.getAll(peer).map(tool => tool.name),
  }))
} finally {
  await ctx.fiber.dispose()
}
