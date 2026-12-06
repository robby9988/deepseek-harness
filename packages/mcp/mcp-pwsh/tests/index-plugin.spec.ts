/** Adapter lifecycle through real Agents, tools, terminal service, and Host relay with only Windows processes substituted. */

import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { McpCatalogSource } from '@deepseek-ai/dsh-mcp-client/src/catalog-source.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import TerminalSessionService from '@deepseek-ai/dsh-terminal'
import * as ToolPwshPersistent from '@deepseek-ai/dsh-tool-pwsh-persistent'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { defineTool, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as McpPwsh from '../src/index.ts'
import type { GatewayRequestId } from '../src/protocol.ts'
import WindowsPlatformFixture from './fixtures/loader/platform.ts'

function content(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

async function fixture(config: McpPwsh.Config | false = {}) {
  const ctx = new Context()
  onTestFinished(async () => { vi.restoreAllMocks(); await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(TerminalSessionService)
  await ctx.plugin(WindowsPlatformFixture)
  const pwsh = await ctx.plugin(ToolPwshPersistent, { backendType: 'mcp-pwsh-fixture' })
  await ctx.plugin(ApprovalService)
  const loop = await mountAgentLoopTestHarness(ctx)
  let adapter: Fiber | undefined = config === false ? undefined : await ctx.plugin(McpPwsh, config)
  let sequence = 0
  const createAgent = async () => {
    const agent = await loop.create(brandString<SessionId>(`index-owner-${++sequence}`))
    agent.session.append('turn/start', { turn: 1 })
    return agent
  }
  const owner = await createAgent()
  const call = (command = 'Write-Output fixture-ok', agent: Agent = owner, signal = new AbortController().signal) => executeToolFixture(ctx, {
    name: 'pwsh', callId: brandString<ToolCallId>(`command-${++sequence}`), arguments: { command },
    agent, toolStep: ToolStep.capture(ctx.tools, agent), signal,
  })
  const mount = async (input: McpPwsh.Config = {}) => {
    adapter = await ctx.plugin(McpPwsh, input)
    return adapter
  }
  const platform = ctx.subprocess as WindowsPlatformFixture
  return { ctx, platform, owner, pwsh, call, createAgent, mount, get adapter() { return adapter } }
}

describe('PowerShell MCP adapter lifetime', () => {
  it('initializes a fresh shell once, reuses its relay, and isolates another Agent’s process ownership', async () => {
    const f = await fixture()
    expect(content(await f.call())).toContain('fixture-ok')
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.platform.relays).toHaveLength(1)
    expect(f.platform.terminals).toHaveLength(1)
    expect(f.platform.terminals[0]?.commands.filter(command => command.includes('__DSH_MCP_PROBE_'))).toHaveLength(1)
    const other = await f.createAgent()
    expect(content(await f.call('Write-Output fixture-ok', other))).toContain('fixture-ok')
    expect(f.platform.relays.map(relay => relay.clientPid)).toEqual([500, 501])
    await f.owner.ctx.fiber.dispose()
    expect(f.platform.relays[0]?.closed).toBe(true)
    expect(f.platform.terminals[0]?.status().kind).toBe('exited')
    expect(f.platform.relays[1]?.closed).toBe(false)
    expect(content(await f.call('Write-Output fixture-ok', other))).toContain('fixture-ok')
    expect(f.platform.relays).toHaveLength(2)
  })

  it('keeps legacy mode free of initialization and MCP directory contributions', async () => {
    const f = await fixture({ discoveryMode: 'legacy' })
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.ctx.get('mcpToolDirectory')).toBeUndefined()
    expect(f.platform.relays).toHaveLength(0)
    expect(f.platform.terminals[0]?.commands.some(command => command.includes('__DSH_MCP_PROBE_'))).toBe(false)
  })

  it('supplies safe defaults when composed directly without schema resolution', async () => {
    const f = await fixture(false)
    await f.ctx.plugin({
      inject: McpPwsh.inject,
      apply(scope: Context) { McpPwsh.apply(scope, {}) },
    })
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.platform.spawnSpecs[0]?.argv[0]).toBe('powershell.exe')
    const configuration = f.platform.relays[0]?.writes[1]
    expect(configuration).toBeDefined()
    expect(JSON.parse(configuration!)).toMatchObject({
      type: 'configure', clientPid: 500,
      maxRequestBytes: 65_536, maxResponseBytes: 262_144,
      connectTimeoutMs: 15_000, requestTimeoutMs: 60_000,
    })
  })

  it('only advertises filesystem discovery while the PowerShell tool is available to the prompt scope', async () => {
    const f = await fixture()
    const before = await f.ctx.systemPrompt.assemble({ scope: f.owner })
    expect(before.sections.find(section => section.name === 'mcp-pwsh-discovery')?.text).toContain('Find-McpTool')
    await f.pwsh.dispose()
    const after = await f.ctx.systemPrompt.assemble({ scope: f.owner })
    expect(after.sections.find(section => section.name === 'mcp-pwsh-discovery')?.text).toBe('')
    expect(f.ctx.get('mcpToolDirectory')).toBeDefined()
  })

  it('rejects a blank relay command during activation', async () => {
    const f = await fixture(false)
    await expect(f.mount({ relayCommand: '  ' })).rejects.toMatchObject({ code: 'MCP_PWSH_UNAVAILABLE' })
    expect(f.platform.relays).toHaveLength(0)
  })

  it('resets an existing used shell before bootstrapping, without executing the interrupted command twice', async () => {
    const f = await fixture(false)
    expect(content(await f.call())).toContain('fixture-ok')
    await f.mount()
    const restarted = await f.call()
    expect(content(restarted)).toContain('Retry the command in the new session')
    expect(f.platform.terminals[0]?.commands.filter(command => command.includes('Write-Output fixture-ok'))).toHaveLength(1)
    expect(f.platform.terminals[0]?.status().kind).toBe('exited')
    expect(f.platform.relays).toHaveLength(0)
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.platform.terminals).toHaveLength(2)
    expect(f.platform.relays[0]?.clientPid).toBe(501)
  })

  it('falls back once for a constrained shell and leaves later ordinary commands usable', async () => {
    const f = await fixture()
    f.platform.languageMode = 'ConstrainedLanguage'
    const first = content(await f.call())
    expect(first).toContain('MCP filesystem discovery is unavailable')
    expect(first).toContain('fixture-ok')
    expect(content(await f.call())).not.toContain('MCP filesystem discovery is unavailable')
    expect(f.platform.relays).toHaveLength(0)
    expect(f.platform.terminals[0]?.commands.filter(command => command.includes('__DSH_MCP_PROBE_'))).toHaveLength(1)
    expect(f.platform.terminals[0]?.commands.filter(command => command.includes('Write-Output fixture-ok'))).toHaveLength(2)
  })

  it('fails initialization closed for a malformed process probe while still delegating the ordinary command once', async () => {
    const f = await fixture()
    const command = f.platform.command.bind(f.platform)
    vi.spyOn(f.platform, 'command').mockImplementation((pid, wrapped) => wrapped.includes('__DSH_MCP_PROBE_')
      ? Promise.resolve('unexpected startup output') : command(pid, wrapped))
    expect(content(await f.call())).toContain('MCP filesystem discovery is unavailable')
    expect(f.platform.relays).toHaveLength(0)
    expect(f.platform.terminals[0]?.commands.filter(command => command.includes('Write-Output fixture-ok'))).toHaveLength(1)
  })

  it('closes a ready relay if Provider installation cannot report success and retains only ordinary shell execution', async () => {
    const f = await fixture()
    const command = f.platform.command.bind(f.platform)
    vi.spyOn(f.platform, 'command').mockImplementation((pid, wrapped) => wrapped.includes('__DSH_MCP_READY_')
      ? Promise.resolve('installation failed') : command(pid, wrapped))
    expect(content(await f.call())).toContain('MCP filesystem discovery is unavailable')
    expect(f.platform.relays[0]?.closed).toBe(true)
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.platform.relays).toHaveLength(1)
    expect(f.platform.terminals[0]?.status().kind).toBe('running')
  })

  it('does not execute the original command after initialization itself reset the shell', async () => {
    const f = await fixture()
    const command = f.platform.command.bind(f.platform)
    vi.spyOn(f.platform, 'command').mockImplementation((pid, wrapped) => wrapped.includes('$global:__dsh_mcp_source_')
      ? Promise.reject(new Error('external terminal input failed')) : command(pid, wrapped))
    const result = await f.call()
    expect(content(result)).toContain('PowerShell was reset during initialization')
    expect(f.platform.terminals[0]?.status().kind).toBe('exited')
    expect(f.platform.terminals[0]?.commands.some(command => command.includes('Write-Output fixture-ok'))).toBe(false)
    expect(f.platform.relays[0]?.closed).toBe(true)
  })

  it('resets a lost relay before accepting another command and recreates the endpoint only in a new shell', async () => {
    const f = await fixture()
    await f.call()
    f.platform.relays[0]?.terminate()
    await f.platform.relays[0]?.completed.promise
    const lost = await f.call()
    expect(lost).toMatchObject({ isError: true, error: { info: { code: 'MCP_PWSH_TRANSPORT_ERROR' } } })
    expect(content(lost)).toContain('Check tool results before retrying a write')
    expect(f.platform.terminals[0]?.status().kind).toBe('exited')
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.platform.relays).toHaveLength(2)
    expect(f.platform.relays[1]?.clientPid).toBe(501)
  })

  it('rejects an idle shell request after the outer tool call has released its execution lease', async () => {
    const f = await fixture()
    await f.call()
    const relay = f.platform.relays[0]
    expect(relay).toBeDefined()
    await expect(relay!.request({ id: brandString<GatewayRequestId>('idle-request'), method: 'servers', params: {} }))
      .rejects.toThrow('Relay terminated before a response')
    expect(relay!.closed).toBe(true)
    expect(relay!.responses).toHaveLength(0)
    expect(f.owner.session.snapshotEvents().some(event => event.type === 'tool/ptc-dispatch')).toBe(false)
    expect(await f.call()).toMatchObject({ isError: true, error: { info: { code: 'MCP_PWSH_TRANSPORT_ERROR' } } })
    expect(f.platform.terminals[0]?.status().kind).toBe('exited')
  })

  it('reports a failed shell cleanup during adapter unload after revoking the relay', async () => {
    const f = await fixture()
    await f.call()
    const terminal = f.platform.terminals[0]
    expect(terminal).toBeDefined()
    const failure = new Error('External Windows terminal cleanup failed')
    vi.spyOn(terminal!, 'close').mockRejectedValueOnce(failure)
    await f.adapter?.dispose()
    expect(f.platform.relays[0]?.closed).toBe(true)
    expect(f.ctx.logger.buffer.some(message => message.type === 'error' && message.args.includes(failure))).toBe(true)
  })

  it('unloads during pending approval, settles its audit before reset, and discards a late grant', async () => {
    const f = await fixture()
    const body = vi.fn(async () => ({ content: [{ type: 'text', text: 'remote effect' }] }))
    const definition = defineTool({
      name: 'mcp__demo__employee_lookup', description: 'Test remote operation.',
      parameters: { email: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: body,
    })
    f.ctx.tools.register(definition)
    const catalog = new McpCatalogSource('eager', { descriptionMaxLength: 80, maxBytes: 4096, pageSize: 20 })
    catalog.publish(new Map([['employee_lookup', definition]]), new AbortController().signal)
    f.ctx.mcpToolDirectory.register('demo', catalog)
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    f.ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise })
    const pending = f.call('Invoke-McpTool')
    await asked.promise
    await f.adapter?.dispose()
    answer.resolve('allowed-once')
    await pending
    expect(body).not.toHaveBeenCalled()
    expect(f.platform.relays[0]?.closed).toBe(true)
    expect(f.platform.terminals[0]?.status().kind).toBe('exited')
    const events = f.owner.session.snapshotEvents()
    expect(events.find(event => event.type === 'approval/decided')?.data).toMatchObject({ outcome: 'cancelled' })
    expect(events.find(event => event.type === 'tool/ptc-dispatch')?.data).toMatchObject({ isError: true })
    await f.mount()
    expect(content(await f.call())).toContain('fixture-ok')
    expect(f.platform.terminals).toHaveLength(2)
  })
})
