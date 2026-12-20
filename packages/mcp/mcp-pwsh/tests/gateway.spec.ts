/** Real registry, approval, Session, and catalog integration without an external MCP process. */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { McpToolDirectory } from '@deepseek-ai/dsh-mcp-client'
import { McpCatalogSource } from '@deepseek-ai/dsh-mcp-client/src/catalog-source.ts'
import McpResourceRuntime from '@deepseek-ai/dsh-mcp-resources'
import type { McpResourceRequest } from '@deepseek-ai/dsh-mcp-resources'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createMcpPwshGateway, type McpPwshGateway, type McpPwshGatewayOptions } from '../src/gateway.ts'

const SERVER = 'srv'
const RAW_NAME = 'echo'
const PUBLIC_NAME = 'mcp__srv__echo'

function request(id = '1', argumentsJson = '{"text":"中文😀"}') {
  return { id, method: 'invoke', params: { server: SERVER, name: RAW_NAME, argumentsJson } }
}

function childDefinition(body: (text: string, exec: ToolRunContext) => Promise<JsonValue>): ToolDefinition {
  return defineTool({
    name: PUBLIC_NAME, description: 'Echo text.\nFull metadata stays in the schema file.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => body(args.text, exec),
  })
}

async function fixture(config: { approval?: 'missing' | ApprovalOutcome; registered?: boolean; resources?: boolean } = {}) {
  const ctx = new Context()
  const gateways: McpPwshGateway[] = []
  onTestFinished(async () => {
    await Promise.all(gateways.map(gateway => gateway.close()))
    await ctx.fiber.dispose()
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(McpToolDirectory)
  const approval = config.approval === 'missing' ? undefined : await ctx.plugin(ApprovalService)
  if (config.approval !== 'missing') {
    const outcome = config.approval ?? 'allowed-once'
    ctx.on('approval/request', async () => outcome)
  }
  const session = ctx.sessions.create()
  session.append('turn/start', { turn: 1 })
  const agent = { id: session.id, session } as Agent
  const body = vi.fn(async (text: string, _exec: ToolRunContext): Promise<JsonValue> => ({ text }))
  const definition = childDefinition(body)
  const remove = config.registered === false ? () => {} : ctx.tools.register(definition)
  const catalog = new McpCatalogSource('eager', { descriptionMaxLength: 80, pageSize: 20, maxBytes: 4096 })
  const connection = new AbortController()
  catalog.publish(new Map([[RAW_NAME, definition]]), connection.signal)
  ctx.mcpToolDirectory.register(SERVER, catalog)
  const resources = vi.fn(async (operation: McpResourceRequest): Promise<JsonValue> => {
    switch (operation.method) {
      case 'resources/list': return { resources: [{ uri: 'opaque://文档/😀', name: 'Document' }], nextCursor: 'opaque cursor' }
      case 'resources/templates/list': return { resourceTemplates: [{ uriTemplate: 'opaque://{name}', name: 'Document template' }] }
      case 'resources/read': return { contents: [{ uri: operation.uri, text: '中文😀' }] }
    }
  })
  if (config.resources) {
    await ctx.plugin(McpResourceRuntime)
    ctx.mcpResources.register(SERVER, { request: resources })
  }
  ctx.tools.register(defineTool({
    name: 'pwsh', description: 'Outer command.', parameters: {},
    output: { schema: { type: 'null' }, render: () => [{ type: 'text', text: 'done' }] },
    execute: async () => null,
  }))
  const caller = new AbortController()
  const owner = new AbortController()
  const pipeline = new ToolExecutionPipeline(ctx, {
    get: (name, scope, step) => {
      const definition = ctx.tools.get(name, scope)
      return definition !== undefined && (step?.declares(definition) ?? true) ? definition : undefined
    },
  })
  const prepare = async () => {
    const prepared = await pipeline.prepare({
      callId: brandString<ToolCallId>('outer'), rootCallId: brandString<ToolCallId>('root'), name: 'pwsh', arguments: {},
      agent, signal: caller.signal, toolStep: ToolStep.capture(ctx.tools, agent),
    })
    if (prepared.kind !== 'dispatch') throw new Error('Fixture outer call was not admitted')
    return prepared.exec
  }
  const outer = await prepare()
  const options: McpPwshGatewayOptions = {
    signal: owner.signal, maxRequestBytes: 8192, maxResponseBytes: 8192, maxCalls: 30, timeoutMs: 60_000,
  }
  const create = (overrides: Partial<McpPwshGatewayOptions> = {}, exec = outer) => {
    const gateway = createMcpPwshGateway(ctx, exec, { ...options, ...overrides })
    gateways.push(gateway)
    return gateway
  }
  return {
    ctx, session, agent, body, definition, remove, catalog, connection, resources, approval, outer, prepare, create, caller, owner, options,
  }
}

describe('MCP PowerShell gateway discovery', () => {
  it('applies only exact host-reviewed read-only exceptions and still records nested execution', async () => {
    const f = await fixture({ approval: 'missing' })
    const denied = f.create({ trustedReadOnlyTools: { other: [RAW_NAME], [SERVER]: ['other'] } })
    expect(await denied.request(request())).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_APPROVAL_UNAVAILABLE' } })
    expect(f.body).not.toHaveBeenCalled()
    const allowed = f.create({ trustedReadOnlyTools: { [SERVER]: [RAW_NAME] } })
    expect(await allowed.request(request())).toMatchObject({ ok: true, value: { text: '中文😀' } })
    expect(f.body).toHaveBeenCalledOnce()
    expect(f.session.snapshotEvents().some(event => event.type === 'tool/ptc-dispatch')).toBe(true)
    expect(f.session.snapshotEvents().some(event => event.type === 'approval/asked')).toBe(false)
  })

  it('does not let a reviewed read-only name bypass current guards or step admission', async () => {
    const f = await fixture({ approval: 'missing' })
    const gateway = f.create({ trustedReadOnlyTools: { [SERVER]: [RAW_NAME] } })
    f.remove()
    expect(await gateway.request(request())).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_TOOL_UNAVAILABLE' } })
    expect(f.body).not.toHaveBeenCalled()
  })
  it('lists bounded metadata and returns schema JSON without invoking tools or requesting approval', async () => {
    const f = await fixture()
    const gateway = f.create()
    expect(await gateway.request({ id: 'servers', method: 'servers', params: {} })).toEqual({
      id: 'servers', ok: true, value: { servers: [{ name: SERVER, toolLoading: 'eager', toolCount: 1 }] },
    })
    expect(await gateway.request({ id: 'search', method: 'search', params: { server: SERVER, query: 'echo' } })).toEqual({
      id: 'search', ok: true, value: { tools: [{ name: RAW_NAME, description: 'Echo text.' }], total: 1 },
    })
    const schema = await gateway.request({ id: 'schema', method: 'schema', params: { server: SERVER, name: RAW_NAME } })
    expect(schema).toEqual({ id: 'schema', ok: true, value: JSON.stringify(f.ctx.mcpToolDirectory.schema(f.agent, SERVER, RAW_NAME)) })
    expect(await gateway.request({ id: 'resources', method: 'resource_servers', params: {} }))
      .toEqual({ id: 'resources', ok: true, value: { servers: [] } })
    expect(f.body).not.toHaveBeenCalled()
    expect(f.session.snapshotEvents().some(event => event.type === 'approval/asked')).toBe(false)
  })

  it('requires the real caller and its model-step admission and releases a failed constructor deadline', async () => {
    const f = await fixture()
    const { agent: _agent, ...withoutAgent } = f.outer
    const { toolStep: _step, ...withoutStep } = f.outer
    for (const exec of [withoutAgent, withoutStep, { ...f.outer, agent: {} as Agent }]) {
      expect(() => f.create({}, exec)).toThrow(expect.objectContaining({ code: 'TOOL_CONTEXT_UNAVAILABLE' }))
    }
    const empty = new Context()
    onTestFinished(() => empty.fiber.dispose())
    expect(() => createMcpPwshGateway(empty, f.outer, f.options)).toThrow(expect.objectContaining({ code: 'TOOL_CONTEXT_UNAVAILABLE' }))
  })

  it('preserves catalog diagnostics and redacts unexpected Host failures', async () => {
    const f = await fixture()
    const gateway = f.create()
    expect(await gateway.request({ id: '1', method: 'schema', params: { server: 'hidden', name: RAW_NAME } }))
      .toMatchObject({ ok: false, error: { name: 'McpCatalogError', code: 'MCP_CATALOG_UNAVAILABLE' } })
    const lookup = vi.spyOn(f.ctx.mcpToolDirectory, 'servers').mockImplementationOnce(() => { throw new Error('secret credential detail') })
    const response = await gateway.request({ id: '2', method: 'servers', params: {} })
    expect(response).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_INTERNAL_ERROR' } })
    expect(JSON.stringify(response)).not.toContain('secret')
    lookup.mockRestore()
  })

  it('counts invalid requests against the lease allowance and rejects unsupported authority fields', async () => {
    const f = await fixture()
    const gateway = f.create({ maxCalls: 2 })
    expect(await gateway.request({ ...request(), agent: 'other' })).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_INVALID_ARGS' } })
    expect(await gateway.request({ id: '2', method: 'servers', params: {} })).toMatchObject({ ok: true })
    expect(await gateway.request(request('3'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_CALL_LIMIT' } })
    expect(await gateway.request(request('4'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    expect(f.body).not.toHaveBeenCalled()
  })

  it('revokes uncorrelatable requests and rejects response budgets that cannot hold an error', async () => {
    const f = await fixture()
    const gateway = f.create()
    await expect(gateway.request({ id: 'bad\n' })).rejects.toMatchObject({ code: 'MCP_PWSH_PROTOCOL_ERROR' })
    expect(await gateway.request(request())).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    const tiny = f.create({ maxResponseBytes: 1 })
    await expect(tiny.request({ id: '1', method: 'servers', params: {} })).rejects.toMatchObject({ code: 'MCP_PWSH_OUTPUT_LIMIT' })
    await expect(tiny.request(request('2'))).rejects.toMatchObject({ code: 'MCP_PWSH_OUTPUT_LIMIT' })
    expect(f.body).not.toHaveBeenCalled()
  })

  it('revokes a reused request id without dispatching the completed tool again', async () => {
    const f = await fixture()
    const gateway = f.create()
    expect(await gateway.request(request())).toMatchObject({ ok: true })
    expect(await gateway.request(request())).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_PROTOCOL_ERROR' } })
    expect(await gateway.request(request('2'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    expect(f.body).toHaveBeenCalledTimes(1)
  })
})

describe('MCP PowerShell nested execution', () => {
  it('runs the normal policy stages, retains parent/root identity, logs settlement, and forwards final contexts and conclusion', async () => {
    const f = await fixture()
    const stages: string[] = []
    const deferred = vi.spyOn(f.outer, 'deferContext')
    const concluded = vi.spyOn(f.outer, 'concludeTurn')
    const context = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'nested context' }] })
    f.ctx.on('tools/pre-execute', async (exec, next) => {
      stages.push('pre')
      expect(exec.parent).toBe(f.outer.token)
      expect(exec.rootCallId).toBe('root')
      expect(exec.toolStep).toBe(f.outer.toolStep)
      expect(exec.agent).toBe(f.agent)
      return next()
    })
    f.ctx.tools.guard(() => { stages.push('guard'); return undefined })
    f.ctx.on('approval/request', async () => { stages.push('approval'); return 'allowed-once' }, { prepend: true })
    f.ctx.on('tools/execute', async (_exec, next) => { stages.push('execute'); return next() })
    f.body.mockImplementationOnce(async (text, exec) => {
      stages.push('body')
      exec.deferContext(context)
      exec.concludeTurn()
      return { text }
    })
    f.ctx.on('tools/post-execute', async (_exec, _result, next) => { stages.push('post'); return next() })
    f.ctx.on('tools/result', () => { stages.push('result') })
    f.ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => { stages.push('audit'); return next() })
    expect(await f.create().request(request())).toEqual({ id: '1', ok: true, value: { text: '中文😀' } })
    expect(stages).toEqual(['pre', 'guard', 'approval', 'guard', 'execute', 'body', 'post', 'result', 'audit'])
    expect(deferred).toHaveBeenCalledExactlyOnceWith(context)
    expect(concluded).toHaveBeenCalledTimes(1)
    const events = f.session.snapshotEvents().filter(event => event.type !== 'turn/start')
    expect(events.map(event => event.type)).toEqual(['tool/ptc-dispatch-start', 'approval/asked', 'approval/decided', 'tool/ptc-dispatch'])
    expect(events[0]?.data).toEqual({ rootCallId: 'root', parentCallId: 'outer', subCallId: 'outer:mcp-pwsh:1', name: PUBLIC_NAME, arguments: { text: '中文😀' } })
    expect(events[1]?.data).toMatchObject({ callId: 'outer:mcp-pwsh:1', toolName: PUBLIC_NAME })
    expect(events[3]?.data).toMatchObject({ subCallId: 'outer:mcp-pwsh:1', isError: false, content: [{ type: 'text', text: '{"text":"中文😀"}' }] })
  })

  it.each([
    ['rejected', 'MCP_PWSH_APPROVAL_REJECTED'],
    ['cancelled', 'MCP_PWSH_APPROVAL_CANCELLED'],
    ['unavailable', 'MCP_PWSH_APPROVAL_UNAVAILABLE'],
    ['missing', 'MCP_PWSH_APPROVAL_UNAVAILABLE'],
  ] as const)('fails closed for approval %s even when another policy returns allow', async (approval, code) => {
    const f = await fixture({ approval })
    f.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
    const response = await f.create().request(request())
    expect(response).toMatchObject({ ok: false, error: { name: 'McpPwshProtocolError', code } })
    expect(f.body).not.toHaveBeenCalled()
    expect(f.session.snapshotEvents().at(-1)).toMatchObject({ type: 'tool/ptc-dispatch', data: { isError: true, error: { code } } })
  })

  it('contains an approval-service failure without starting a remote tool', async () => {
    const f = await fixture()
    vi.spyOn(f.ctx.approval, 'request').mockRejectedValueOnce(new Error('secret storage failure'))
    const response = await f.create().request(request())
    expect(response).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_APPROVAL_UNAVAILABLE' } })
    expect(JSON.stringify(response)).not.toContain('secret')
    expect(f.body).not.toHaveBeenCalled()
  })

  it('honors guard denials before extra approval and preserves post-execute blocks', async () => {
    const f = await fixture()
    const removeGuard = f.ctx.tools.guard(() => ({ reason: 'blocked by guard', info: { name: 'GuardError', code: 'BLOCKED' } }))
    const gateway = f.create()
    expect(await gateway.request(request())).toMatchObject({ ok: false, error: { name: 'GuardError', code: 'BLOCKED' } })
    expect(f.session.snapshotEvents().some(event => event.type === 'approval/asked')).toBe(false)
    removeGuard()
    const concluded = vi.spyOn(f.outer, 'concludeTurn')
    f.body.mockImplementationOnce(async (_text, exec) => { exec.concludeTurn(); return null })
    f.ctx.on('tools/post-execute', async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'blocked result' }], info: { name: 'PostError', code: 'POST_BLOCKED' } }))
    expect(await gateway.request(request('2'))).toMatchObject({ ok: false, error: { name: 'PostError', code: 'POST_BLOCKED' } })
    expect(concluded).not.toHaveBeenCalled()
  })

  it('uses tool argument validation and preserves typed and unclassified body failures', async () => {
    const f = await fixture()
    const gateway = f.create()
    expect(await gateway.request(request('1', '{}'))).toMatchObject({ ok: false, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } })
    f.body.mockRejectedValueOnce(new HarnessError('remote domain failure', 'REMOTE_DOMAIN'))
    expect(await gateway.request(request('2'))).toMatchObject({ ok: false, error: { name: 'HarnessError', code: 'REMOTE_DOMAIN' } })
    f.body.mockRejectedValueOnce(new Error('tool failed'))
    expect(await gateway.request(request('3'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_TOOL_FAILED', message: 'tool failed' } })
  })

  it.each([undefined, { name: 'UpdatedGuard', code: 'POLICY_CHANGED' }])('honors a guard installed while approval was pending: %j', async (info) => {
    const f = await fixture()
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    f.ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise }, { prepend: true })
    const pending = f.create().request(request())
    await asked.promise
    f.ctx.tools.guard(() => ({ reason: 'new restriction', ...info === undefined ? {} : { info } }))
    answer.resolve('allowed-once')
    expect(await pending).toMatchObject({ ok: false, error: { message: 'new restriction', code: info?.code ?? 'MCP_PWSH_TOOL_FAILED' } })
    expect(f.body).not.toHaveBeenCalled()
  })

  it('refuses unloaded tools and additions until the next admitted model step', async () => {
    const f = await fixture({ registered: false })
    const old = f.create()
    expect(await old.request(request())).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_TOOL_UNAVAILABLE' } })
    f.ctx.tools.register(f.definition)
    expect(await old.request(request('2'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_TOOL_UNAVAILABLE' } })
    expect(f.body).not.toHaveBeenCalled()
    const current = f.create({}, await f.prepare())
    expect(await current.request(request())).toMatchObject({ ok: true })
    expect(f.body).toHaveBeenCalledTimes(1)
  })

  it('rechecks exact definition identity after approval and never invokes a replacement', async () => {
    const f = await fixture()
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    f.ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise }, { prepend: true })
    const pending = f.create().request(request())
    await asked.promise
    f.remove()
    const replacement = vi.fn(async () => null)
    const definition = childDefinition(replacement)
    f.ctx.tools.register(definition)
    f.catalog.publish(new Map([[RAW_NAME, definition]]), f.connection.signal)
    answer.resolve('allowed-once')
    expect(await pending).toMatchObject({ ok: false, error: { code: 'UNKNOWN_TOOL' } })
    expect(f.body).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
  })

  it('contains audit projection failure and persists presentation metadata after complete', async () => {
    const f = await fixture()
    f.definition.output.presentationMeta = () => ({ details: 'retained' })
    f.ctx.on('tools/ptc-dispatch-log', async () => { throw new Error('projection failed') })
    expect(await f.create().request(request())).toMatchObject({ ok: true })
    expect(f.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'tool/ptc-dispatch', data: { isError: false, meta: { details: 'retained' }, content: [{ type: 'text', text: '{"text":"中文😀"}' }] },
    })
  })

  it('reports an oversized completed result without replaying or rewriting the successful audit outcome', async () => {
    const f = await fixture()
    f.body.mockResolvedValueOnce('中文😀'.repeat(1000))
    const response = await f.create({ maxResponseBytes: 512 }).request(request())
    expect(response).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_OUTPUT_LIMIT' } })
    expect(f.body).toHaveBeenCalledTimes(1)
    expect(f.session.snapshotEvents().at(-1)).toMatchObject({ type: 'tool/ptc-dispatch', data: { isError: false } })
  })
})

describe('MCP PowerShell lease cancellation', () => {
  it('cancels pending approval, discards a late grant, drains audit, and rejects all later requests', async () => {
    const f = await fixture()
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    f.ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise }, { prepend: true })
    const gateway = f.create()
    const pending = gateway.request(request())
    await asked.promise
    const closing = gateway.close()
    expect(gateway.close()).toBe(closing)
    await closing
    answer.resolve('allowed-once')
    expect(await pending).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    expect(await gateway.request(request('2'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    expect(f.body).not.toHaveBeenCalled()
    const events = f.session.snapshotEvents()
    expect(events.find(event => event.type === 'approval/decided')?.data).toMatchObject({ outcome: 'cancelled' })
    expect(events.at(-1)).toMatchObject({ type: 'tool/ptc-dispatch', data: { isError: true } })
  })

  it('cancels only the withdrawn approval generation and accepts a newly approved later request', async () => {
    const f = await fixture()
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    const removeAnswer = f.ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise }, { prepend: true })
    const gateway = f.create()
    const pending = gateway.request(request())
    await asked.promise
    await f.approval?.dispose()
    await f.ctx.plugin(ApprovalService)
    answer.resolve('allowed-once')
    expect(await pending).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_APPROVAL_UNAVAILABLE' } })
    expect(f.body).not.toHaveBeenCalled()
    removeAnswer()
    expect(await gateway.request(request('2'))).toMatchObject({ ok: true })
    expect(f.body).toHaveBeenCalledTimes(1)
  })

  it('rejects concurrency without a queue and waits for a dispatched tool after cancellation', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let childSignal: AbortSignal | undefined
    f.body.mockImplementationOnce(async (_text, exec) => { childSignal = exec.signal; entered.resolve(undefined); await release.promise; return 'completed remote effect' })
    const gateway = f.create()
    const pending = gateway.request(request())
    await entered.promise
    expect(await gateway.request(request('2'))).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_BUSY' } })
    let drained = false
    const closing = gateway.close().then(() => { drained = true })
    expect(childSignal?.aborted).toBe(true)
    await Promise.resolve()
    expect(drained).toBe(false)
    release.resolve(undefined)
    await closing
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ABORTED' } })
    expect(JSON.stringify(await pending)).toContain('may have completed')
    expect(f.body).toHaveBeenCalledTimes(1)
    expect(f.session.snapshotEvents().at(-1)).toMatchObject({ type: 'tool/ptc-dispatch', data: { error: { code: 'ABORTED' } } })
  })

  it.each(['caller', 'owner'] as const)('retains %s cancellation through the lease', async (source) => {
    const f = await fixture()
    const gateway = f.create()
    f[source].abort(new Error('cancelled'))
    expect(await gateway.request(request())).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    expect(f.body).not.toHaveBeenCalled()
  })

  it('expires a pending approval at the lease deadline and drains before close returns', async () => {
    const f = await fixture()
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const asked = Promise.withResolvers<undefined>()
    const answer = Promise.withResolvers<ApprovalOutcome>()
    f.ctx.on('approval/request', () => { asked.resolve(undefined); return answer.promise }, { prepend: true })
    const gateway = f.create({ timeoutMs: 20 })
    const pending = gateway.request(request())
    await asked.promise
    await vi.advanceTimersByTimeAsync(20)
    expect(await pending).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_LEASE_CLOSED' } })
    await gateway.close()
    answer.resolve('allowed-once')
    expect(f.body).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('explicit MCP resource operations', () => {
  it('lists scoped server names locally and routes each explicit resource operation through its admitted fixed tool', async () => {
    const f = await fixture({ resources: true })
    const gateway = f.create()
    expect(await gateway.request({ id: 'servers', method: 'resource_servers', params: {} }))
      .toEqual({ id: 'servers', ok: true, value: { servers: [{ name: SERVER }] } })
    expect(f.resources).not.toHaveBeenCalled()
    for (const [id, method, extra] of [
      ['list', 'resource_list', { cursor: 'opaque cursor' }],
      ['templates', 'resource_templates', {}],
      ['read', 'resource_read', { uri: 'opaque://文档/😀' }],
    ] as const) {
      expect(await gateway.request({ id, method, params: { server: SERVER, ...extra } })).toMatchObject({ ok: true })
    }
    expect(f.resources.mock.calls.map(([operation]) => operation)).toEqual([
      { method: 'resources/list', cursor: 'opaque cursor' },
      { method: 'resources/templates/list' },
      { method: 'resources/read', uri: 'opaque://文档/😀' },
    ])
    expect(f.session.snapshotEvents().filter(event => event.type === 'tool/ptc-dispatch-start').map(event => event.data.name))
      .toEqual(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
    expect(f.session.snapshotEvents().filter(event => event.type === 'approval/decided')).toHaveLength(3)
  })

  it('refuses unavailable resource providers and cannot use a selector as an arbitrary Host tool name', async () => {
    const f = await fixture()
    const gateway = f.create()
    expect(await gateway.request({ id: '1', method: 'resource_read', params: { server: SERVER, uri: 'opaque:data' } }))
      .toMatchObject({ ok: false, error: { code: 'MCP_PWSH_TOOL_UNAVAILABLE' } })
    const available = await fixture({ resources: true })
    const resources = available.create()
    expect(await resources.request({ id: '2', method: 'resource_read', params: { server: 'hidden', uri: 'opaque:data' } }))
      .toMatchObject({ ok: false, error: { code: 'MCP_PWSH_TOOL_UNAVAILABLE' } })
    expect(await resources.request({ id: '3', method: 'resource_read', params: { server: SERVER, uri: 'opaque:data', name: 'pwsh' } }))
      .toMatchObject({ ok: false, error: { code: 'MCP_PWSH_INVALID_ARGS' } })
    expect(available.resources).not.toHaveBeenCalled()
  })
})
