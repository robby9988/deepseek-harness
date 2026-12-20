/** Directory reads use real scoped tool registries; only the external MCP endpoint is substituted. */
import assert from 'node:assert/strict'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope, type Scope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as McpClient from '../src/index.ts'
import { McpToolDirectory, type McpCatalogConfig } from '../src/catalog.ts'
import { McpCatalogSource } from '../src/catalog-source.ts'
import { McpStatusCell } from '../src/status.ts'
import { McpToolLoader } from '../src/tool-loading.ts'
import { publicToolName, syncTools, type ToolDisposers } from '../src/tools.ts'
import { startHttpMcpFixture } from './http-fixture.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })

async function host(config?: Partial<McpCatalogConfig>) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(NativeToolRegistry)
  const directory = await ctx.plugin(McpToolDirectory, config ?? {})
  return { ctx, directory }
}

async function caller(ctx: Context) {
  const agent = {} as Agent
  let scope!: Scope
  await ctx.plugin({ inject: ['tools', 'systemPrompt'], apply(inner: Context) {
    scope = createScope(inner, agent)
  } })
  return { agent, scope }
}

interface ListedTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

const input = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }

async function server(
  ctx: Context, toolLoading: 'eager' | 'on-demand' | 'search' = 'search',
  options: { name?: string; agent?: Agent; maxBytes?: number; pageSize?: number } = {},
) {
  const name = options.name ?? 'srv'
  const budget = { descriptionMaxLength: 24, pageSize: options.pageSize ?? 2, maxBytes: options.maxBytes ?? 512 }
  const source = new McpCatalogSource(toolLoading, budget)
  const lifetime = new AbortController()
  const status = new McpStatusCell(() => {})
  let context!: Context
  let registered: ToolDisposers = new Map()
  const fiber = await ctx.plugin({ inject: ['tools', 'mcpToolDirectory'], apply(inner: Context) {
    context = options.agent === undefined ? inner : createScope(inner, options.agent).ctx
    context.mcpToolDirectory.register(name, source)
    inner.effect(() => () => {
      source.clear()
      lifetime.abort()
      for (const dispose of registered.values()) dispose()
    })
  } })
  const loader = toolLoading === 'eager' ? undefined : new McpToolLoader(context, name, budget.descriptionMaxLength, status,
    toolLoading === 'search' ? budget : undefined)
  let listing: ListedTool[] = []
  const client = {
    getServerCapabilities: () => ({ tools: {} }),
    listTools: vi.fn(async () => ({ tools: listing })),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'called' }] })),
  }
  return {
    fiber, source, context, lifetime, client,
    async publish(tools: ListedTool[], eligible = true) {
      listing = tools
      registered = await syncTools(client as never, context, {
        serverName: name, toolCallTimeoutMs: 1_000, signal: lifetime.signal, registrar: status, catalog: source,
        ...loader === undefined ? {} : { loader },
      }, registered, () => eligible)
    },
  }
}

function load(ctx: Context, agent: Agent, names: string[], server = 'srv') {
  return executeToolFixture(ctx, {
    name: publicToolName(server, 'load_tools'), arguments: { tools: names }, agent,
    callId: ToolCallId('catalog-load'), signal: new AbortController().signal,
  })
}

it('reads bounded metadata without loading or executing tools and resolves only the caller\'s loaded definition', async () => {
  const { ctx } = await host()
  const owner = await caller(ctx)
  const peer = await caller(ctx)
  const endpoint = await server(ctx)
  await endpoint.publish([
    { name: 'alpha', description: 'Read a value.\nDetails stay out of the summary.', inputSchema: input },
    { name: 'beta', inputSchema: input },
    { name: 'gamma', inputSchema: input },
  ])
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([{ name: 'srv', toolLoading: 'search', toolCount: 3 }])
  const page = ctx.mcpToolDirectory.search(owner.agent, 'srv')
  const cursor = page.nextCursor
  assert.ok(cursor, 'The bounded catalog page must provide a continuation cursor')
  expect(page).toMatchObject({ tools: [{ name: 'alpha', description: 'Read a value.' }, { name: 'beta', description: '' }], total: 3 })
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512)
  expect(ctx.mcpToolDirectory.search(owner.agent, 'srv', { cursor })).toEqual({ tools: [{ name: 'gamma', description: '' }], total: 3 })
  expect(() => ctx.mcpToolDirectory.search(peer.agent, 'srv', { cursor })).toThrow(expect.objectContaining({ code: 'MCP_TOOL_SEARCH_CURSOR_INVALID' }))
  const metadata = ctx.mcpToolDirectory.schema(owner.agent, 'srv', 'alpha')
  expect(metadata).toMatchInlineSnapshot(`
    {
      "description": "Read a value.
    Details stay out of the summary.",
      "inputSchema": {
        "properties": {
          "value": {
            "type": "string",
          },
        },
        "required": [
          "value",
        ],
        "type": "object",
      },
      "name": "alpha",
      "outputSchema": {
        "additionalProperties": false,
        "properties": {
          "content": {
            "description": "MCP content blocks in order. An image block is an Image when the program can read it; otherwise it is the raw MCP block.",
            "items": {},
            "type": "array",
          },
          "structuredContent": {},
        },
        "required": [
          "content",
        ],
        "type": "object",
      },
      "publicName": "mcp__srv__alpha",
    }
  `)
  expect(metadata).toMatchObject({ name: 'alpha', publicName: 'mcp__srv__alpha', inputSchema: input })
  expect(Object.keys(metadata).sort()).toEqual(['description', 'inputSchema', 'name', 'outputSchema', 'publicName'])
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'alpha')).toBeUndefined()
  expect(endpoint.client.listTools).toHaveBeenCalledTimes(1)
  expect(endpoint.client.callTool).not.toHaveBeenCalled()
  expect(ctx.tools.getAll(owner.agent).map(tool => tool.name).sort()).toEqual(['mcp__srv__load_tools', 'mcp__srv__search_tools'])
  expect((await load(ctx, owner.agent, ['alpha'])).isError).toBe(false)
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'alpha')).toBe('mcp__srv__alpha')
  expect(ctx.mcpToolDirectory.loadedToolName(peer.agent, 'srv', 'alpha')).toBeUndefined()
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'missing')).toBeUndefined()
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'missing', 'alpha')).toBeUndefined()
  const detached = metadata.inputSchema as { properties: { value: { type: string } } }
  detached.properties.value.type = 'number'
  metadata.inputSchema = { changed: true }
  metadata.description = 'Changed by a consumer.'
  expect(ctx.mcpToolDirectory.schema(owner.agent, 'srv', 'alpha').inputSchema).toEqual(input)
  expect(ctx.mcpToolDirectory.schema(owner.agent, 'srv', 'alpha').description).toBe('Read a value.\nDetails stay out of the summary.')
})

it('orders visible servers and retains an empty deferred catalog without exposing an empty eager source', async () => {
  const { ctx } = await host()
  const { agent } = await caller(ctx)
  const zeta = await server(ctx, 'search', { name: 'zeta' })
  const alpha = await server(ctx, 'on-demand', { name: 'alpha' })
  const middle = await server(ctx, 'eager', { name: 'middle' })
  await zeta.publish([])
  await alpha.publish([{ name: 'one', inputSchema: input }])
  await middle.publish([{ name: 'two', inputSchema: input }])
  expect(ctx.mcpToolDirectory.servers(agent).map(entry => entry.name)).toEqual(['alpha', 'middle', 'zeta'])
  expect(ctx.mcpToolDirectory.search(agent, 'zeta')).toEqual({ tools: [], total: 0 })
  await middle.publish([])
  expect(ctx.mcpToolDirectory.servers(agent).map(entry => entry.name)).toEqual(['alpha', 'zeta'])
})

it.each(['on-demand', 'search'] as const)('follows the exact %s discovery entry and hides another Agent\'s provider', async (mode) => {
  const { ctx } = await host()
  const owner = await caller(ctx)
  const peer = await caller(ctx)
  const parent = {} as Agent
  bindScopeParent(owner.agent, parent)
  const endpoint = await server(ctx, mode, { agent: parent })
  await endpoint.publish([{ name: 'private', inputSchema: input }])
  expect(ctx.mcpToolDirectory.servers(peer.agent)).toEqual([])
  expect(() => ctx.mcpToolDirectory.search(peer.agent, 'srv')).toThrow(expect.objectContaining({ code: 'MCP_CATALOG_UNAVAILABLE' }))
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([{ name: 'srv', toolLoading: mode, toolCount: 1 }])
  const discovery = publicToolName('srv', mode === 'search' ? 'search_tools' : 'load_tools')
  const shadow = owner.scope.ctx.tools.register(defineTool({
    name: discovery, description: 'An unrelated entry.', parameters: {}, output: { schema: { type: 'null' }, render: () => [] },
    execute: async () => null,
  }))
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([])
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'private')).toBeUndefined()
  shadow()
  expect(ctx.mcpToolDirectory.schema(owner.agent, 'srv', 'private').name).toBe('private')
  await endpoint.fiber.dispose()
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([])
})

it('applies inherited discovery restrictions and does not fall through a shadowed provider', async () => {
  const { ctx } = await host()
  const owner = await caller(ctx)
  const peer = await caller(ctx)
  const inherited = await server(ctx)
  await inherited.publish([{ name: 'inherited', inputSchema: input }])
  const restriction = owner.scope.ctx.tools.restrict({ deny: ['mcp__srv__search_tools'] })
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([])
  expect(ctx.mcpToolDirectory.servers(peer.agent)).toHaveLength(1)
  restriction()
  const shadow = await server(ctx, 'search', { agent: owner.agent })
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([])
  await shadow.publish([{ name: 'own', inputSchema: input }])
  expect(ctx.mcpToolDirectory.search(owner.agent, 'srv').tools.map(tool => tool.name)).toEqual(['own'])
  expect(ctx.mcpToolDirectory.search(peer.agent, 'srv').tools.map(tool => tool.name)).toEqual(['inherited'])
  await shadow.fiber.dispose()
  expect(ctx.mcpToolDirectory.search(owner.agent, 'srv').tools.map(tool => tool.name)).toEqual(['inherited'])
})

it('filters eager tools by identity and invalidates cursors when visible membership changes', async () => {
  const { ctx } = await host()
  const owner = await caller(ctx)
  const endpoint = await server(ctx, 'eager', { pageSize: 1 })
  await endpoint.publish([{ name: 'alpha', inputSchema: input }, { name: 'beta', inputSchema: input }])
  const first = ctx.mcpToolDirectory.search(owner.agent, 'srv')
  const cursor = first.nextCursor
  assert.ok(cursor, 'The eager catalog page must provide a continuation cursor')
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'alpha')).toBe('mcp__srv__alpha')
  const alpha = owner.scope.ctx.tools.restrict({ deny: ['mcp__srv__alpha'] })
  expect(ctx.mcpToolDirectory.servers(owner.agent)[0]?.toolCount).toBe(1)
  expect(() => ctx.mcpToolDirectory.search(owner.agent, 'srv', { cursor })).toThrow(expect.objectContaining({ code: 'MCP_TOOL_SEARCH_CURSOR_INVALID' }))
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'alpha')).toBeUndefined()
  expect(() => ctx.mcpToolDirectory.schema(owner.agent, 'srv', 'alpha')).toThrow(expect.objectContaining({ code: 'MCP_CATALOG_TOOL_UNAVAILABLE' }))
  const beta = owner.scope.ctx.tools.restrict({ deny: ['mcp__srv__beta'] })
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([])
  alpha()
  expect(ctx.mcpToolDirectory.search(owner.agent, 'srv').tools.map(tool => tool.name)).toEqual(['alpha'])
  beta()
  const replacement = owner.scope.ctx.tools.register(defineTool({
    name: 'mcp__srv__alpha', description: 'Foreign tool.', parameters: {},
    output: { schema: { type: 'null' }, render: () => [] }, execute: async () => null,
  }))
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'alpha')).toBeUndefined()
  expect(ctx.mcpToolDirectory.search(owner.agent, 'srv').tools.map(tool => tool.name)).toEqual(['beta'])
  replacement()
})

it('withdraws old cursors on generation replacement and metadata on connection cancellation', async () => {
  const { ctx } = await host()
  const { agent } = await caller(ctx)
  const endpoint = await server(ctx, 'search', { pageSize: 1 })
  await endpoint.publish([{ name: 'alpha', inputSchema: input }, { name: 'beta', inputSchema: input }])
  const page = ctx.mcpToolDirectory.search(agent, 'srv')
  const cursor = page.nextCursor
  assert.ok(cursor, 'The initial generation must provide a continuation cursor')
  await endpoint.publish([{ name: 'alpha', description: 'Updated.', inputSchema: input }, { name: 'gamma', inputSchema: input }])
  expect(() => ctx.mcpToolDirectory.search(agent, 'srv', { cursor })).toThrow(expect.objectContaining({ code: 'MCP_TOOL_SEARCH_CURSOR_INVALID' }))
  expect(ctx.mcpToolDirectory.schema(agent, 'srv', 'alpha').description).toBe('Updated.')
  endpoint.lifetime.abort()
  expect(ctx.mcpToolDirectory.servers(agent)).toEqual([])
  expect(() => ctx.mcpToolDirectory.schema(agent, 'srv', 'alpha')).toThrow(expect.objectContaining({ code: 'MCP_CATALOG_UNAVAILABLE' }))
})

it('keeps the published generation when a fetch fails or becomes ineligible', async () => {
  const { ctx } = await host()
  const { agent } = await caller(ctx)
  const endpoint = await server(ctx)
  await endpoint.publish([{ name: 'current', inputSchema: input }])
  endpoint.client.listTools.mockRejectedValueOnce(new Error('fixture disconnected'))
  await expect(endpoint.publish([{ name: 'failed', inputSchema: input }])).rejects.toThrow('fixture disconnected')
  await endpoint.publish([{ name: 'abandoned', inputSchema: input }], false)
  expect(ctx.mcpToolDirectory.search(agent, 'srv').tools.map(tool => tool.name)).toEqual(['current'])
})

it('publishes no catalog after tool registration fails and removes metadata on HMR', async () => {
  const { ctx } = await host()
  const { agent } = await caller(ctx)
  const endpoint = await server(ctx, 'eager')
  await endpoint.publish([{ name: 'alpha', inputSchema: input }])
  const foreign = ctx.tools.register(defineTool({
    name: 'mcp__srv__beta', description: 'Foreign.', parameters: {},
    output: { schema: { type: 'null' }, render: () => [] }, execute: async () => null,
  }))
  await expect(endpoint.publish([{ name: 'alpha', inputSchema: input }, { name: 'beta', inputSchema: input }]))
    .rejects.toMatchObject({ code: 'MCP_TOOL_REGISTRATION_FAILED' })
  expect(ctx.mcpToolDirectory.servers(agent)).toEqual([])
  foreign()
  await endpoint.publish([{ name: 'new', inputSchema: input }])
  expect(ctx.mcpToolDirectory.loadedToolName(agent, 'srv', 'new')).toBe('mcp__srv__new')
  await endpoint.fiber.dispose()
  expect(ctx.mcpToolDirectory.servers(agent)).toEqual([])
})

it('uses the canonical public-name mapping and bounds the complete UTF-8 schema response', async () => {
  const rawName = '名前/with spaces'
  const description = '雪'.repeat(200)
  const { ctx } = await host()
  const { agent } = await caller(ctx)
  const endpoint = await server(ctx)
  await endpoint.publish([{ name: rawName, description, inputSchema: input }])
  const metadata = ctx.mcpToolDirectory.schema(agent, 'srv', rawName)
  expect(metadata.publicName).toBe(publicToolName('srv', rawName))
  expect(metadata.publicName).not.toBe(`mcp__srv__${rawName}`)
  const bytes = Buffer.byteLength(JSON.stringify(metadata))
  expect(bytes).toBeGreaterThan(JSON.stringify(metadata).length)
  const exact = await host({ maxSchemaBytes: bytes })
  const exactOwner = await caller(exact.ctx)
  const exactServer = await server(exact.ctx)
  await exactServer.publish([{ name: rawName, description, inputSchema: input }])
  expect(exact.ctx.mcpToolDirectory.schema(exactOwner.agent, 'srv', rawName)).toEqual(metadata)
  const limited = await host({ maxSchemaBytes: bytes - 1 })
  const limitedOwner = await caller(limited.ctx)
  const limitedServer = await server(limited.ctx)
  await limitedServer.publish([{ name: rawName, description, inputSchema: input }])
  expect(() => limited.ctx.mcpToolDirectory.schema(limitedOwner.agent, 'srv', rawName))
    .toThrow(expect.objectContaining({ code: 'MCP_CATALOG_SCHEMA_TOO_LARGE' }))
})

it('rejects stale service handles and duplicate registrations without exposing source state', async () => {
  const { ctx, directory } = await host()
  const { agent } = await caller(ctx)
  const endpoint = await server(ctx)
  const retained = ctx.mcpToolDirectory
  expect(() => endpoint.context.mcpToolDirectory.register('srv', endpoint.source)).toThrow('already registered')
  expect(() => retained.search(agent, 'absent')).toThrow(expect.objectContaining({ code: 'MCP_CATALOG_UNAVAILABLE' }))
  await directory.dispose()
  expect(() => retained.servers(agent)).toThrow(expect.objectContaining({ code: 'MCP_CATALOG_UNAVAILABLE' }))
  expect(() => retained.register('new', endpoint.source)).toThrow(expect.objectContaining({ code: 'MCP_CATALOG_UNAVAILABLE' }))
})

it('reveals no underlying MCP bindings through an Agent-selected PTC root', async () => {
  const { ctx } = await host()
  const owner = await caller(ctx)
  const endpoint = await server(ctx)
  await endpoint.publish([{ name: 'private', inputSchema: input }])
  new PtcToolRegistry(owner.scope.ctx, { name: 'run_code' }).mountRoot()
  expect(ctx.tools.getAll(owner.agent).map(tool => tool.name)).toEqual(['run_code'])
  expect(ctx.mcpToolDirectory.servers(owner.agent)).toEqual([])
  expect(ctx.mcpToolDirectory.loadedToolName(owner.agent, 'srv', 'private')).toBeUndefined()
})

it('attaches after a real client connects, keeps configured credentials out of metadata, and detaches on unload', async () => {
  const { ctx, directory } = await host()
  await directory.dispose()
  const { agent } = await caller(ctx)
  const endpoint = await startHttpMcpFixture()
  onTestFinished(() => endpoint.close())
  const sentinel = 'DIRECTORY_PRIVATE_CREDENTIAL_4e82'
  const plugin = await ctx.plugin(McpClient, {
    transport: 'streamable-http', serverName: 'real', url: endpoint.url, headers: { Authorization: `Bearer ${sentinel}` },
    toolLoading: 'search', failOnStartupError: true, reconnect: { enabled: false },
  })
  const replacement = await ctx.plugin(McpToolDirectory, {})
  await vi.waitFor(() => { expect(ctx.mcpToolDirectory.servers(agent)).toHaveLength(1) })
  const reads = [ctx.mcpToolDirectory.servers(agent), ctx.mcpToolDirectory.search(agent, 'real'), ctx.mcpToolDirectory.schema(agent, 'real', 'ping')]
  expect(endpoint.authorization).toContain(`Bearer ${sentinel}`)
  expect(JSON.stringify(reads)).not.toContain(sentinel)
  expect(JSON.stringify(reads)).not.toContain(endpoint.url)
  expect(endpoint.calls).toEqual([])
  expect((await load(ctx, agent, ['ping'], 'real')).isError).toBe(false)
  expect(ctx.mcpToolDirectory.loadedToolName(agent, 'real', 'ping')).toBe('mcp__real__ping')
  await replacement.dispose()
  const again = await ctx.plugin(McpToolDirectory, {})
  await vi.waitFor(() => { expect(ctx.mcpToolDirectory.servers(agent)).toHaveLength(1) })
  await plugin.dispose()
  expect(ctx.mcpToolDirectory.servers(agent)).toEqual([])
  await again.dispose()
})
