/** Real SDK cancellation and caller-owned connection budgets. */

import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Client, InMemoryTransport, type Transport } from '@modelcontextprotocol/client'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeDefinitionFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { startConnection, resolveReconnectPolicy } from '../src/connection.ts'
import { probeServer } from '../src/probe.ts'
import { McpGeneration } from '../src/generation.ts'
import { McpStatusCell } from '../src/status.ts'
import type { Config } from '../src/index.ts'

const { mockTransport } = vi.hoisted(() => ({ mockTransport: vi.fn<() => Transport>() }))
vi.mock('../src/transport.ts', () => ({ createTransport: mockTransport }))

const config: Config = {
  transport: 'stdio', serverName: 'fixture', command: 'fixture', args: [], env: {}, cwd: '',
  toolCallTimeoutMs: 60_000, startupTimeoutMs: 30, closeTimeoutMs: 5_000,
  expandTemplates: false, failOnStartupError: true, connectionMode: 'eager', toolLoading: 'eager', catalogDescriptionMaxLength: 160,
  toolSearchPageSize: 20, toolSearchMaxBytes: 16_384,
  toolMetadataCacheTtlMs: 0, toolMetadataCacheMaxBytes: 1_048_576,
}

async function toolContext() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  ctx.tools.setRoot(new NativeToolRegistry())
  return ctx
}

async function onDemandConnection() {
  const ctx = await toolContext()
  const server = new McpServer({ name: 'fixture', version: '1' })
  server.registerTool('ping', { inputSchema: z.object({}) }, async () => ({ content: [] }))
  server.registerTool('connect', { inputSchema: z.object({}) }, async () => ({ content: [] }))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  mockTransport.mockReturnValue(clientTransport)
  mockTransport.mockClear()
  const status = new McpStatusCell(() => {})
  const connection = startConnection(ctx, { ...config, connectionMode: 'on-demand', startupTimeoutMs: 30_000 },
    resolveReconnectPolicy({ enabled: false }, 'fixture'), status)
  onTestFinished(async () => {
    await connection.dispose()
    await serving.close()
  })
  await connection.ready
  return { ctx, status, connection, clientTransport }
}

it('defers transport startup until the explicit connect tool is called', async () => {
  const { ctx, status } = await onDemandConnection()
  expect(mockTransport).not.toHaveBeenCalled()
  expect(status.current()).toEqual({ state: 'idle' })
  const control = ctx.tools.get('mcp__fixture__connect')
  expect(control).toBeDefined()
  expect(ctx.tools.get('mcp__fixture__ping')).toBeUndefined()

  const result = await executeToolFixture(ctx, {
    name: 'mcp__fixture__connect', arguments: {}, callId: ToolCallId('connect'),
    signal: new AbortController().signal,
  })
  expect(result).toMatchObject({ isError: false })
  expect(mockTransport).toHaveBeenCalledOnce()
  expect(status.current()).toMatchObject({ state: 'connected', toolCount: 1 })
  expect(ctx.tools.get('mcp__fixture__connect')).toBe(control)
  expect(ctx.tools.get('mcp__fixture__ping')).toBeDefined()
})

it('cancels one connect caller while another waits for the shared connection', async () => {
  const { ctx, status, clientTransport } = await onDemandConnection()
  const entered: PromiseWithResolvers<void> = Promise.withResolvers()
  const release: PromiseWithResolvers<void> = Promise.withResolvers()
  onTestFinished(() => { release.resolve() })
  const send = clientTransport.send.bind(clientTransport)
  clientTransport.send = async (...args) => {
    entered.resolve()
    await release.promise
    return send(...args)
  }
  const caller = new AbortController()
  const first = executeToolFixture(ctx, {
    name: 'mcp__fixture__connect', arguments: {}, callId: ToolCallId('cancelled-connect'), signal: caller.signal,
  })
  await entered.promise
  const second = executeToolFixture(ctx, {
    name: 'mcp__fixture__connect', arguments: {}, callId: ToolCallId('shared-connect'), signal: new AbortController().signal,
  })
  caller.abort()
  const cancelled = await first
  expect(cancelled).toMatchObject({ isError: true, error: { info: { code: 'ABORTED' } } })
  expect(status.current()).toMatchObject({ state: 'connecting' })
  expect(mockTransport).toHaveBeenCalledOnce()
  release.resolve()
  await expect(second).resolves.toMatchObject({ isError: false })
  expect(status.current()).toMatchObject({ state: 'connected' })
  expect(mockTransport).toHaveBeenCalledOnce()
})

it('removes an idle connect control on supervisor disposal without starting a transport', async () => {
  const { ctx, status, connection } = await onDemandConnection()
  const control = ctx.tools.get('mcp__fixture__connect')!
  expect(status.registers(control)).toBe(true)
  await connection.dispose()
  expect(ctx.tools.getAll()).toEqual([])
  expect(status.registers(control)).toBe(false)
  expect(status.current()).toEqual({ state: 'closed', result: { closeConfirmed: true } })
  expect(mockTransport).not.toHaveBeenCalled()
})

it('reports closure to a captured connect control when disposal wins before idle publication', async () => {
  const ctx = await toolContext()
  const status = new McpStatusCell(() => {})
  const onStatus = vi.fn()
  status.onChange(onStatus)
  mockTransport.mockClear()
  const connection = startConnection(ctx, { ...config, connectionMode: 'on-demand' },
    resolveReconnectPolicy({ enabled: false }, 'fixture'), status)
  onTestFinished(() => connection.dispose())
  const control = ctx.tools.get('mcp__fixture__connect')!

  await connection.dispose()
  await expect(connection.ready).resolves.toMatchObject({ error: { message: 'MCP client disposed' } })
  expect(onStatus.mock.calls).toEqual([[{ state: 'closed', result: { closeConfirmed: true } }]])
  const result = await executeDefinitionFixture(ctx, control, {
    name: control.name, arguments: {}, callId: ToolCallId('closed-connect'), signal: new AbortController().signal,
  })
  expect(result).toMatchObject({
    isError: true,
    error: { info: { code: 'MCP_SERVER_UNAVAILABLE' } },
    content: [{ type: 'text', text: 'Error: MCP server fixture is not connected: closed' }],
  })
  expect(mockTransport).not.toHaveBeenCalled()
})

it('keeps the configured retry policy after a first-use failure', async () => {
  const { ctx, status } = await onDemandConnection()
  mockTransport.mockImplementation(() => { throw new Error('server unavailable') })
  for (const id of ['first-connect', 'retry-connect']) {
    const result = await executeToolFixture(ctx, {
      name: 'mcp__fixture__connect', arguments: {}, callId: ToolCallId(id), signal: new AbortController().signal,
    })
    expect(result).toMatchObject({ isError: true, error: { info: { code: 'MCP_SERVER_UNAVAILABLE' } } })
  }
  expect(status.current()).toMatchObject({ state: 'failed', reason: 'reconnect-disabled' })
  expect(mockTransport).toHaveBeenCalledOnce()
})

it('unregisters tools when disposal interrupts the registration result', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  ctx.tools.setRoot(new NativeToolRegistry())
  const server = new McpServer({ name: 'fixture', version: '1' })
  server.registerTool('ping', { inputSchema: z.object({}) }, async () => ({ content: [] }))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  mockTransport.mockReturnValue(clientTransport)
  const disposed: PromiseWithResolvers<void> = Promise.withResolvers()
  const register = ctx.tools.register.bind(ctx.tools)
  const spy = vi.spyOn(ctx.tools, 'register').mockImplementation((definition) => {
    const unregister = register(definition)
    queueMicrotask(() => { void connection.dispose().then(disposed.resolve, disposed.reject) })
    return unregister
  })
  const status = new McpStatusCell(() => {})
  const connection = startConnection(ctx, { ...config, startupTimeoutMs: 30_000 },
    resolveReconnectPolicy({ enabled: false }, 'fixture'), status)
  onTestFinished(async () => {
    await connection.dispose()
    await serving.close()
    spy.mockRestore()
  })
  await disposed.promise
  expect(spy).toHaveBeenCalledOnce()
  expect(status.closure()).toEqual({ closeConfirmed: true })
  expect(ctx.tools.getAll()).toEqual([])
})

it.each([false, true])('uses the probe budget independently of startupTimeoutMs (expires: %s)', async (expires) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const ctx = new Context()
  const server = new McpServer({ name: 'fixture', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  mockTransport.mockReturnValue(clientTransport)
  const sending: PromiseWithResolvers<void> = Promise.withResolvers()
  const release: PromiseWithResolvers<void> = Promise.withResolvers()
  const send = clientTransport.send.bind(clientTransport)
  clientTransport.send = async (...args) => {
    sending.resolve()
    await release.promise
    return send(...args)
  }
  const probe = probeServer(ctx, config, { timeoutMs: 2_000 })
  onTestFinished(async () => {
    release.resolve()
    await probe
    await serving.close()
    await ctx.fiber.dispose()
  })
  await sending.promise
  await vi.advanceTimersByTimeAsync(expires ? 2_001 : 31)
  release.resolve()
  const result = await probe
  expect(result.closeConfirmed).toBe(true)
  if (expires) {
    expect(result).toMatchObject({ ok: false, stage: 'connect' })
    if (!result.ok) expect(result.message).toMatch(/timed out/i)
  } else {
    expect(result).toMatchObject({ ok: true, serverInfo: { name: 'fixture', version: '1' }, toolNames: [] })
  }
})

it('reports confirmed transport closure when local work outlives cleanup', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const server = new McpServer({ name: 'fixture', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  mockTransport.mockReturnValue(clientTransport)
  const client = new Client({ name: 'fixture', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  const generation = new McpGeneration(client, 100, String)
  const entered: PromiseWithResolvers<void> = Promise.withResolvers()
  const release: PromiseWithResolvers<void> = Promise.withResolvers()
  onTestFinished(async () => {
    release.resolve()
    await pending
    await generation.close()
    await serving.close()
  })
  await generation.connect(config, 1_000)
  const observedClose: PromiseWithResolvers<void> = Promise.withResolvers()
  const onclose = clientTransport.onclose
  clientTransport.onclose = () => { onclose?.(); observedClose.resolve() }
  const pending = generation.run(async () => { entered.resolve(); await release.promise }).catch((error: unknown) => error)
  await entered.promise
  const closing = generation.close()
  await observedClose.promise
  await vi.advanceTimersByTimeAsync(101)
  expect(await closing).toEqual({
    closeConfirmed: true, cleanupError: 'McpLocalError: MCP cleanup did not settle',
  })
})

it.each([false, true])('distinguishes local work from unfinished negotiation (transport created: %s)', async (created) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const entered: PromiseWithResolvers<void> = Promise.withResolvers()
  const release: PromiseWithResolvers<void> = Promise.withResolvers()
  const work = async (): Promise<void> => { entered.resolve(); await release.promise }
  const client = new Client({ name: 'fixture', version: '1' })
  // SDK stdio negotiation owns a sibling before starting or attaching the session transport.
  const connect = vi.spyOn(client, 'connect').mockImplementation(work)
  mockTransport.mockReturnValue({ start: async () => {}, close: async () => {}, send: async () => {} })
  const generation = new McpGeneration(client, 100, String)
  const pending = (created ? generation.connect(config, undefined) : generation.run(work)).catch((error: unknown) => error)
  onTestFinished(async () => {
    release.resolve()
    await pending
    await generation.close()
    connect.mockRestore()
  })
  await entered.promise
  const closing = generation.close()
  await vi.advanceTimersByTimeAsync(101)
  expect(await closing).toEqual({ closeConfirmed: !created, cleanupError: 'McpLocalError: MCP cleanup did not settle' })
})
