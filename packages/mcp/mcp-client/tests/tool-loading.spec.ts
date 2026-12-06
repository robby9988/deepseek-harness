import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as McpClient from '../src/index.ts'
import { connectionStatusIn, McpStatusCell } from '../src/status.ts'
import { McpToolLoader } from '../src/tool-loading.ts'
import { McpToolRegistrationError, syncTools, type McpToolMetadataCache, type ToolBridgeOptions, type ToolDisposers } from '../src/tools.ts'
import { startHttpMcpFixture } from './http-fixture.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })

async function host(): Promise<Context> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

/** An agent with its own scope, announced as disposed after the scope unwinds. */
async function createAgent(ctx: Context): Promise<{ agent: Agent; scope: Scope; dispose: () => Promise<void> }> {
  const agent = {} as Agent
  let scope!: Scope
  await ctx.plugin({ inject: ['tools'], apply(inner: Context) { scope = createScope(inner, agent) } })
  return { agent, scope, dispose: async () => {
    await scope.dispose()
    ctx.emit('agent/disposed', { agent })
  } }
}

interface MockTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

function createMockClient(tools: MockTool[]) {
  return {
    listTools: vi.fn(async () => ({ tools, nextCursor: undefined })),
    callTool: vi.fn(async (params: { name: string }) => ({ content: [{ type: 'text', text: `called ${params.name}` }] })),
    getServerCapabilities: (): object => ({ tools: {} }),
  }
}

const object = { type: 'object' }

/** One on-demand server in its own plugin context: a loader plus the generation each sync publishes to it. */
async function onDemand(ctx: Context, maxLength = 160, searchOptions?: { pageSize: number; maxBytes: number }) {
  let owner!: Context
  await ctx.plugin({ inject: ['tools'], apply(inner: Context) { owner = inner } })
  const status = new McpStatusCell(() => {})
  const loader = new McpToolLoader(owner, 'srv', maxLength, status, searchOptions)
  const opts: ToolBridgeOptions = { signal: new AbortController().signal, serverName: 'srv', toolCallTimeoutMs: 60_000, loader, registrar: status }
  let disposers: ToolDisposers = new Map()
  const clients: ReturnType<typeof createMockClient>[] = []
  return {
    owner,
    loader,
    status,
    clients,
    async sync(tools: MockTool[]): Promise<ToolDisposers> {
      const client = createMockClient(tools)
      clients.push(client)
      disposers = await syncTools(client as never, owner, opts, disposers)
      return disposers
    },
    clear(): void {
      for (const dispose of disposers.values()) dispose()
      disposers = new Map()
    },
  }
}

function load(ctx: Context, agent: Agent | undefined, tools: string[]) {
  return executeToolFixture(ctx, {
    name: 'mcp__srv__load_tools', arguments: { tools }, callId: ToolCallId('load'), signal: new AbortController().signal,
    ...agent === undefined ? {} : { agent },
  })
}

function search(ctx: Context, args: { query?: string; cursor?: string } = {}, agent?: Agent) {
  return executeToolFixture(ctx, {
    name: 'mcp__srv__search_tools', arguments: args, callId: ToolCallId('discover'), signal: new AbortController().signal,
    ...agent === undefined ? {} : { agent },
  })
}

function searchCursor(value: unknown): string {
  if (value === null || typeof value !== 'object' || !('nextCursor' in value) || typeof value.nextCursor !== 'string') {
    throw new Error('Expected a search page with a continuation')
  }
  return value.nextCursor
}

it('reuses a short-lived metadata snapshot on reconnect and refreshes it on list-changed', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  const cachedTools = [{ name: 'cached', description: 'Cached definition.', inputSchema: object }]
  const metadataCache: McpToolMetadataCache = {
    get: vi.fn(() => cachedTools),
    set: vi.fn(),
    clear: vi.fn(),
  }
  const options: ToolBridgeOptions = {
    serverName: 'srv',
    toolCallTimeoutMs: 60_000,
    signal: new AbortController().signal,
    metadataCache,
    registrar: server.status,
  }
  const reconnectClient = createMockClient([{ name: 'unexpected-network-tool', inputSchema: object }])
  let disposers: ToolDisposers = await syncTools(reconnectClient as never, server.owner, options, new Map())

  expect(reconnectClient.listTools).not.toHaveBeenCalled()
  expect(ctx.tools.get('mcp__srv__cached')).toBeDefined()
  expect(ctx.tools.get('mcp__srv__unexpected-network-tool')).toBeUndefined()
  expect(metadataCache.set).not.toHaveBeenCalled()

  const refreshedTools = [{ name: 'fresh', description: 'Fresh definition.', inputSchema: object }]
  const changedClient = createMockClient(refreshedTools)
  disposers = await syncTools(changedClient as never, server.owner, { ...options, refreshMetadata: true }, disposers)

  expect(changedClient.listTools).toHaveBeenCalledOnce()
  expect(metadataCache.set).toHaveBeenCalledWith(refreshedTools)
  expect(ctx.tools.get('mcp__srv__cached')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__fresh')).toBeDefined()
})

it('registers only the loader for an on-demand generation and lists its tools in the prompt catalog', async () => {
  const ctx = await host()
  const server = await onDemand(ctx, 24)
  const disposers = await server.sync([
    { name: 'search', description: '  Search   the workspace.\nLonger details stay out of the catalog.', inputSchema: object },
    { name: 'fetch', description: 'Fetch one page by its identifier from the workspace.', inputSchema: object },
    { name: 'ping', inputSchema: object },
  ])

  expect([...disposers.keys()]).toEqual(['mcp__srv__load_tools'])
  expect(server.loader.size).toBe(3)
  expect(ctx.tools.get('mcp__srv__search')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__load_tools')?.description)
    .toBe('Add tools from MCP server srv to your tool list. The system prompt lists them under "On-demand tools from MCP server srv".')
  expect(server.loader.catalog()).toBe([
    '### On-demand tools from MCP server srv',
    'These tools are not in your tool list. Before calling one, load it with mcp__srv__load_tools.',
    '- fetch: Fetch one page by its...\n- ping\n- search: Search the workspace.',
  ].join('\n\n'))
})

it('memoizes the rendered prompt catalog per generation and invalidates it on publish and withdrawal', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  const summary = vi.spyOn(server.loader as never, 'summary')
  await server.sync([
    { name: 'alpha', description: 'Alpha operation.', inputSchema: object },
    { name: 'beta', description: 'Beta operation.', inputSchema: object },
  ])

  const first = server.loader.catalog()
  expect(summary).toHaveBeenCalledTimes(2)
  expect(server.loader.catalog()).toBe(first)
  expect(summary).toHaveBeenCalledTimes(2)

  await server.sync([{ name: 'alpha', description: 'Updated alpha.', inputSchema: object }])
  expect(server.loader.catalog()).toContain('Updated alpha.')
  expect(summary).toHaveBeenCalledTimes(3)

  server.clear()
  expect(server.loader.catalog()).toBe('')
  await server.sync([{ name: 'gamma', description: 'Gamma operation.', inputSchema: object }])
  expect(server.loader.catalog()).toContain('gamma: Gamma operation.')
  expect(summary).toHaveBeenCalledTimes(4)
})

it('memoizes the prompt catalog per published generation', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([
    { name: 'alpha', description: 'Alpha operation.', inputSchema: object },
    { name: 'beta', description: 'Beta operation.', inputSchema: object },
  ])

  const first = server.loader.catalog()
  expect(server.loader.catalog()).toBe(first)
  await server.sync([{ name: 'alpha', description: 'Updated alpha.', inputSchema: object }])
  expect(server.loader.catalog()).toContain('Updated alpha.')

  server.clear()
  expect(server.loader.catalog()).toBe('')
  await server.sync([{ name: 'gamma', description: 'Gamma operation.', inputSchema: object }])
  expect(server.loader.catalog()).toContain('gamma: Gamma operation.')
})

it('omits the catalog while no generation is published', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  expect(server.loader.catalog()).toBe('')
  await server.sync([{ name: 'search', inputSchema: object }])
  expect(server.loader.catalog()).not.toBe('')
})

it('shows the catalog only where the loader is callable and retires it with the generation', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', inputSchema: object }])
  const catalog = server.loader.catalog()
  const restricted = await createAgent(ctx)
  const peer = await createAgent(ctx)
  restricted.scope.ctx.tools.restrict({ deny: ['mcp__srv__load_tools'] })
  const section = async (agent: Agent) => (await ctx.systemPrompt.assemble({ scope: agent })).sections
    .find(entry => entry.name === 'mcp:srv:tools')
  expect((await section(restricted.agent))?.text).toBe('')
  expect((await section(peer.agent))?.text).toBe(catalog)

  const session = Session.create(brandString<SessionId>('catalog-session'))
  const admit = async () => {
    const assembly = await ctx.systemPrompt.assemble({ session })
    for (const { message, intent } of assembly.systemUpdates(false)) session.append('system/message', { turn: 1, step: 1, message }, intent)
    return assembly.sections.find(entry => entry.name === 'mcp:srv:tools')
  }
  expect((await admit())?.text).toBe(catalog)
  server.clear()
  expect(await admit()).toMatchObject({ retire: true, text: 'The earlier instructions from mcp:srv:tools no longer apply.' })
  await server.sync([{ name: 'search', inputSchema: object }])
  expect(await admit()).toMatchObject({ text: catalog })
})

it('registers loaded tools in the calling agent\'s own scope', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', inputSchema: object }, { name: 'fetch', inputSchema: object }])
  const first = await createAgent(ctx)
  const second = await createAgent(ctx)

  expect(await load(ctx, first.agent, ['search', 'search'])).toMatchObject({ isError: false, value: 'Loaded: mcp__srv__search.' })
  expect(await load(ctx, first.agent, ['fetch', 'search']))
    .toMatchObject({ isError: false, value: 'Loaded: mcp__srv__fetch.\nAlready loaded: mcp__srv__search.' })
  expect(await load(ctx, first.agent, ['search'])).toMatchObject({ isError: false, value: 'Already loaded: mcp__srv__search.' })
  const search = ctx.tools.get('mcp__srv__search', first.agent)!
  expect(search).toBeDefined()
  expect(ctx.tools.get('mcp__srv__search')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__search', second.agent)).toBeUndefined()
  expect(server.status.registers(ctx.tools.get('mcp__srv__load_tools')!)).toBe(true)
  expect(server.status.registers(search)).toBe(true)
  expect(await executeToolFixture(ctx, {
    name: 'mcp__srv__search', arguments: {}, callId: ToolCallId('search'), signal: new AbortController().signal, agent: first.agent,
  })).toMatchObject({ isError: false, value: { content: [{ type: 'text', text: 'called search' }] } })
  // One definition loaded by two Agents stays recorded until both registrations end.
  await load(ctx, second.agent, ['search'])
  await first.dispose()
  await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__search', first.agent)).toBeUndefined() })
  expect(server.status.registers(search)).toBe(true)
  await second.dispose()
  await vi.waitFor(() => { expect(server.status.registers(search)).toBe(false) })
})

it('rejects a load that names no agent, no tool, or a tool the server does not offer', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', inputSchema: object }])
  const { agent } = await createAgent(ctx)

  expect(await load(ctx, undefined, ['search'])).toMatchObject({ isError: true, error: { message: 'mcp__srv__load_tools requires an agent' } })
  expect(await load(ctx, agent, [])).toMatchObject({ isError: true, error: { message: 'mcp__srv__load_tools requires at least one tool name' } })
  expect(await load(ctx, agent, ['search', 'mcp__srv__search', 'gone'])).toMatchObject({
    isError: true,
    error: { message: 'MCP server srv does not offer "mcp__srv__search", "gone"; use names from its on-demand tool list' },
  })
  expect(ctx.tools.get('mcp__srv__search', agent)).toBeUndefined()
})

it.each([
  { mode: 'on-demand', searchOptions: undefined },
  { mode: 'search', searchOptions: { pageSize: 10, maxBytes: 2048 } },
])('rolls back a failed $mode batch without changing earlier loads or peer agents', async ({ searchOptions }) => {
  const ctx = await host()
  const server = await onDemand(ctx, 160, searchOptions)
  const tools = ['existing', 'first', 'second', 'conflict'].map(name => ({ name, inputSchema: object }))
  await server.sync(tools)
  const caller = await createAgent(ctx)
  const peer = await createAgent(ctx)
  await load(ctx, caller.agent, ['existing'])
  await load(ctx, peer.agent, ['first', 'conflict'])
  const existing = ctx.tools.get('mcp__srv__existing', caller.agent)
  const peerFirst = ctx.tools.get('mcp__srv__first', peer.agent)
  const peerConflict = ctx.tools.get('mcp__srv__conflict', peer.agent)
  const foreign = defineTool({
    name: 'mcp__srv__conflict', description: 'Foreign registration.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'foreign',
  })
  const removeConflict = caller.scope.ctx.tools.include({
    get: name => name === foreign.name ? foreign : undefined,
    getAll: () => [foreign],
  })

  expect(await load(ctx, caller.agent, ['existing', 'first', 'second', 'first', 'conflict'])).toMatchObject({
    isError: true,
    error: { info: { name: 'ToolCompositionError', code: 'INVALID_TOOL_COMPOSITION' } },
  })
  expect(ctx.tools.get('mcp__srv__existing', caller.agent)).toBe(existing)
  expect(ctx.tools.get('mcp__srv__first', caller.agent)).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__second', caller.agent)).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__conflict', caller.agent)).toBe(foreign)
  expect(ctx.tools.get('mcp__srv__first', peer.agent)).toBe(peerFirst)
  expect(ctx.tools.get('mcp__srv__conflict', peer.agent)).toBe(peerConflict)

  await server.sync(tools)
  expect(ctx.tools.get('mcp__srv__existing', caller.agent)).toBeDefined()
  expect(ctx.tools.get('mcp__srv__first', caller.agent)).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__second', caller.agent)).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__conflict', caller.agent)).toBe(foreign)
  expect(ctx.tools.get('mcp__srv__first', peer.agent)).toBeDefined()
  expect(ctx.tools.get('mcp__srv__conflict', peer.agent)).toBeDefined()

  removeConflict()
  expect(await load(ctx, caller.agent, ['existing', 'first', 'second', 'first', 'conflict'])).toMatchObject({
    isError: false,
    value: 'Loaded: mcp__srv__first, mcp__srv__second, mcp__srv__conflict.\nAlready loaded: mcp__srv__existing.',
  })
  expect(await executeToolFixture(ctx, {
    name: 'mcp__srv__first', arguments: {}, callId: ToolCallId('first'), signal: new AbortController().signal, agent: caller.agent,
  })).toMatchObject({ isError: false, value: { content: [{ type: 'text', text: 'called first' }] } })
})

it('re-registers loaded tools from each new generation and drops the ones it no longer offers', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', description: 'Old.', inputSchema: object }, { name: 'fetch', inputSchema: object }])
  const { agent } = await createAgent(ctx)
  await load(ctx, agent, ['search', 'fetch'])

  await server.sync([{ name: 'search', description: 'New.', inputSchema: object }])
  expect(ctx.tools.get('mcp__srv__search', agent)?.description).toBe('New.')
  expect(ctx.tools.get('mcp__srv__fetch', agent)).toBeUndefined()

  await server.sync([{ name: 'search', inputSchema: object }, { name: 'fetch', inputSchema: object }])
  expect(ctx.tools.get('mcp__srv__fetch', agent)).toBeUndefined()
})

it('withdraws the loader and loaded tools with the generation and restores loaded tools from the next one', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', inputSchema: object }])
  const { agent } = await createAgent(ctx)
  await load(ctx, agent, ['search'])

  const loaderTool = ctx.tools.get('mcp__srv__load_tools')!
  const search = ctx.tools.get('mcp__srv__search', agent)!
  server.clear()
  expect(server.status.registers(loaderTool)).toBe(false)
  expect(server.status.registers(search)).toBe(false)
  expect(ctx.tools.get('mcp__srv__load_tools')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__search', agent)).toBeUndefined()
  expect(server.loader.size).toBe(0)

  await server.sync([{ name: 'search', inputSchema: object }])
  expect(ctx.tools.get('mcp__srv__search', agent)).toBeDefined()
})

it('releases an agent\'s loaded tools when the agent is disposed', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', inputSchema: object }])
  const subject = await createAgent(ctx)
  await load(ctx, subject.agent, ['search'])

  await subject.dispose()
  await vi.waitFor(() => { expect(ctx.tools.get('mcp__srv__search', subject.agent)).toBeUndefined() })
  await server.sync([{ name: 'search', inputSchema: object }])
  expect(ctx.tools.get('mcp__srv__search', subject.agent)).toBeUndefined()
})

it('keeps a failed restore to its own agent', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  await server.sync([{ name: 'search', inputSchema: object }])
  const blocked = await createAgent(ctx)
  const other = await createAgent(ctx)
  await load(ctx, blocked.agent, ['search'])
  await load(ctx, other.agent, ['search'])
  server.clear()
  const squatter = defineTool({
    name: 'mcp__srv__search', description: 'Squats.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'squat',
  })
  createScope(server.owner, blocked.agent).ctx.tools.register(squatter)
  const error = vi.spyOn(server.owner.logger, 'error')

  await server.sync([{ name: 'search', inputSchema: object }])
  expect(error).toHaveBeenCalledWith(expect.stringContaining('mcp-client(srv): could not restore loaded tool "search" for an agent'))
  expect(ctx.tools.get('mcp__srv__search', blocked.agent)).toBe(squatter)
  expect(ctx.tools.get('mcp__srv__search', other.agent)).toBeDefined()
  expect(ctx.tools.get('mcp__srv__load_tools')).toBeDefined()
})

it('leaves a server tool named like the loader out of the catalog', async () => {
  const ctx = await host()
  const server = await onDemand(ctx)
  const warn = vi.spyOn(server.owner.logger, 'warn')

  await server.sync([{ name: 'load_tools', inputSchema: object }, { name: 'search', inputSchema: object }])
  expect(server.loader.size).toBe(1)
  expect(warn).toHaveBeenCalledWith('mcp-client(srv): server tool "load_tools" is not offered because its name is the on-demand loader\'s')
})

it('fails the generation when another registration holds the loader name', async () => {
  const ctx = await host()
  ctx.tools.register(defineTool({
    name: 'mcp__srv__load_tools', description: 'Foreign.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'foreign',
  }))
  const server = await onDemand(ctx)
  const error = vi.spyOn(server.owner.logger, 'error').mockImplementation(() => {})

  await expect(server.sync([{ name: 'search', inputSchema: object }])).rejects.toBeInstanceOf(McpToolRegistrationError)
  expect(error).toHaveBeenCalledWith(expect.stringContaining('mcp-client(srv): tool registration failed, no tools registered'))
})

it('loads and calls an on-demand server\'s tool through the plugin and withdraws it on unload', async () => {
  const ctx = await host()
  const { agent } = await createAgent(ctx)
  const fixture = await startHttpMcpFixture()
  onTestFinished(fixture.close)
  const fiber = await ctx.plugin(McpClient, McpClient.Config({
    transport: 'streamable-http', serverName: 'demo', url: fixture.url,
    toolLoading: 'on-demand', failOnStartupError: true, reconnect: { enabled: false },
  }))

  expect(connectionStatusIn(fiber)!.current()).toMatchObject({ state: 'connected', toolCount: 1 })
  expect(ctx.tools.get('mcp__demo__ping', agent)).toBeUndefined()
  const prompt = await ctx.systemPrompt.assemble({ scope: agent })
  expect(prompt.sections.map(section => section.text)).toContain([
    '### On-demand tools from MCP server demo',
    'These tools are not in your tool list. Before calling one, load it with mcp__demo__load_tools.',
    '- ping: Replies pong.',
  ].join('\n\n'))
  expect(await executeToolFixture(ctx, {
    name: 'mcp__demo__load_tools', arguments: { tools: ['ping'] }, callId: ToolCallId('load'), signal: new AbortController().signal, agent,
  })).toMatchObject({ isError: false, value: 'Loaded: mcp__demo__ping.' })
  expect(await executeToolFixture(ctx, {
    name: 'mcp__demo__ping', arguments: {}, callId: ToolCallId('ping'), signal: new AbortController().signal, agent,
  })).toMatchObject({ isError: false })

  await fiber.dispose()
  expect(ctx.tools.get('mcp__demo__load_tools')).toBeUndefined()
  expect(ctx.tools.get('mcp__demo__ping', agent)).toBeUndefined()
})

it('offers two discovery controls with constant guidance and bounded pages for fifty tools', async () => {
  const ctx = await host()
  const server = await onDemand(ctx, 160, { pageSize: 2, maxBytes: 512 })
  const tools = Array.from({ length: 50 }, (_, index) => ({
    name: `operation_${String(index).padStart(2, '0')}`, description: `Workspace operation ${index}.`, inputSchema: object,
  }))
  await server.sync(tools)
  const initial = await ctx.systemPrompt.assemble({})
  expect(initial.tools.map(tool => tool.name).sort()).toEqual(['mcp__srv__load_tools', 'mcp__srv__search_tools'])
  const guidance = server.loader.catalog()
  expect(guidance).toBe([
    '### Discover tools from MCP server srv',
    'Use mcp__srv__search_tools to find tool names and summaries in bounded pages. An empty query lists tools.',
    'Load selected raw names with mcp__srv__load_tools. Their full definitions appear in your next tool list.',
  ].join('\n\n'))
  expect(guidance).not.toContain('operation_')

  const first = await search(ctx)
  expect(first).toMatchObject({ isError: false, value: {
    total: 50, tools: [{ name: 'operation_00' }, { name: 'operation_01' }],
  } })
  expect(first.content).toEqual([{ type: 'text', text: JSON.stringify(first.value) }])
  expect(Buffer.byteLength(JSON.stringify(first.value), 'utf8')).toBeLessThanOrEqual(512)
  const cursor = searchCursor(first.value)
  expect(await search(ctx, { cursor })).toMatchObject({ isError: false, value: {
    total: 50, tools: [{ name: 'operation_02' }, { name: 'operation_03' }],
  } })
  expect(await search(ctx, { query: 'OPERATION 49' })).toMatchObject({ isError: false, value: {
    total: 1, tools: [{ name: 'operation_49', description: 'Workspace operation 49.' }],
  } })
  const control = ctx.tools.get('mcp__srv__search_tools')!
  expect(server.status.registers(control)).toBe(true)
  expect(control.presentCall?.({})).toEqual({ card: 'generic', kind: 'search', title: 'Search srv tools', rawInput: '' })
  expect(control.presentCall?.({ query: 'operation' })).toMatchObject({ rawInput: 'operation' })
  await server.sync(tools.slice(0, 1))
  expect(server.loader.catalog()).toBe(guidance)
})

it('keeps searched tools agent-owned and enforces execution guards after loading', async () => {
  const ctx = await host()
  const server = await onDemand(ctx, 160, { pageSize: 20, maxBytes: 16_384 })
  await server.sync([{ name: 'write', description: 'Modify a workspace file.', inputSchema: object }])
  const caller = await createAgent(ctx)
  const peer = await createAgent(ctx)
  caller.scope.ctx.tools.guard(exec => exec.name === 'mcp__srv__write' ? 'Workspace writes require approval' : undefined)
  expect(await search(ctx, { query: 'workspace' }, caller.agent)).toMatchObject({ isError: false, value: { tools: [{ name: 'write' }] } })
  expect(await load(ctx, caller.agent, ['write'])).toMatchObject({ isError: false })
  expect(ctx.tools.get('mcp__srv__write', caller.agent)).toBeDefined()
  expect(ctx.tools.get('mcp__srv__write', peer.agent)).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__write')).toBeUndefined()
  expect(await executeToolFixture(ctx, {
    name: 'mcp__srv__write', arguments: {}, callId: ToolCallId('blocked-write'), signal: new AbortController().signal, agent: caller.agent,
  })).toMatchObject({ isError: true, error: { message: 'Workspace writes require approval' } })
  expect(server.clients.at(-1)!.callTool).not.toHaveBeenCalled()
  expect(await load(ctx, caller.agent, ['unknown'])).toMatchObject({ isError: true, error: {
    message: 'MCP server srv does not offer "unknown"; use names from mcp__srv__search_tools',
  } })
})

it('invalidates search cursors and withdraws both controls with their generation', async () => {
  const ctx = await host()
  const server = await onDemand(ctx, 160, { pageSize: 1, maxBytes: 512 })
  const tools = [{ name: 'alpha', inputSchema: object }, { name: 'beta', inputSchema: object }]
  await server.sync(tools)
  const { agent } = await createAgent(ctx)
  const first = await search(ctx)
  const cursor = searchCursor(first.value)
  await load(ctx, agent, ['alpha'])
  const searchTool = ctx.tools.get('mcp__srv__search_tools')!
  server.clear()
  expect(server.loader.catalog()).toBe('')
  expect(ctx.tools.get('mcp__srv__search_tools')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__load_tools')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__alpha', agent)).toBeUndefined()
  expect(server.status.registers(searchTool)).toBe(false)
  await server.sync(tools)
  expect(ctx.tools.get('mcp__srv__alpha', agent)).toBeDefined()
  expect(await search(ctx, { cursor })).toMatchObject({ isError: true, error: { info: { code: 'MCP_TOOL_SEARCH_CURSOR_INVALID' } } })
})

it('reserves search_tools only in search mode', async () => {
  const ctx = await host()
  const server = await onDemand(ctx, 160, { pageSize: 20, maxBytes: 16_384 })
  const warn = vi.spyOn(server.owner.logger, 'warn')
  await server.sync([{ name: 'search_tools', inputSchema: object }, { name: 'remote', inputSchema: object }])
  expect(server.loader.size).toBe(1)
  expect(warn).toHaveBeenCalledWith('mcp-client(srv): server tool "search_tools" is not offered because its name is the discovery tool\'s')
  expect(await search(ctx)).toMatchObject({ isError: false, value: { total: 1, tools: [{ name: 'remote' }] } })
  server.clear()
  const legacy = await onDemand(ctx)
  await legacy.sync([{ name: 'search_tools', inputSchema: object }])
  const { agent } = await createAgent(ctx)
  expect(await load(ctx, agent, ['search_tools'])).toMatchObject({ isError: false })
  expect(await search(ctx, {}, agent)).toMatchObject({ isError: false, value: { content: [{ type: 'text', text: 'called search_tools' }] } })
})

it('rolls back the loader registration when another tool owns the search control name', async () => {
  const ctx = await host()
  const foreign = defineTool({
    name: 'mcp__srv__search_tools', description: 'Foreign search.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'foreign',
  })
  ctx.tools.register(foreign)
  const server = await onDemand(ctx, 160, { pageSize: 20, maxBytes: 16_384 })
  vi.spyOn(server.owner.logger, 'error').mockImplementation(() => {})
  await expect(server.sync([{ name: 'remote', inputSchema: object }])).rejects.toBeInstanceOf(McpToolRegistrationError)
  expect(ctx.tools.get('mcp__srv__load_tools')).toBeUndefined()
  expect(ctx.tools.get('mcp__srv__search_tools')).toBe(foreign)
  expect(server.loader.size).toBe(0)
  expect(server.loader.catalog()).toBe('')
})
