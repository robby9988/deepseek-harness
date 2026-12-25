import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import A2UIService from '@deepseek-ai/dsh-a2ui'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import * as toolA2ui from '../src/index.ts'

const tree = { type: 'Column', children: [{ type: 'Button', action: { kind: 'event', name: 'submit' } }] }
const flat = { root: 'r0', components: [{ id: 'r0', type: 'Column' }] }

function surfaceIdOf(id: string): A2UISurfaceId {
  return brandString<A2UISurfaceId>(id)
}

async function setup(config: toolA2ui.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(A2UIService)
  await ctx.plugin(toolA2ui, config)
  return ctx
}

function stubAgent(id: string): Agent {
  const agentId = brandString<SessionId>(id)
  const agent: Agent = {
    id: agentId,
    options: {},
    session: Session.create(agentId, [], {
      version: SESSION_FORMAT_VERSION, id: agentId, createdAt: 0, isSeeded: false, delegationDepth: 0,
    }),
    model: unsupportedModel(),
    inbox: {
      nextTurn: [], nextStep: [], clear() {}, append() {}, prepend() {},
      replace: () => false, remove: () => false, splice: () => [],
    },
    status: 'idle',
    ctx: new Context(),
    send() {}, followup() {}, steer() {}, inject() {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  return agent
}

async function liveAgent(ctx: Context, id: string): Promise<Agent> {
  const agent = stubAgent(id)
  ctx.agents.enter(agent)
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('step/start', { turn: 1, step: 2 })
  return agent
}

function callId(id: string): ToolCallId {
  return brandString<ToolCallId>(id)
}

describe('plugin shape', () => {
  it('registers both model-facing tools with the configured defaults', async () => {
    const ctx = await setup()

    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['render_ui', 'update_ui'])
  })

  it('registers both tools when apply receives no configuration', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(A2UIService)

    toolA2ui.apply(ctx)

    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['render_ui', 'update_ui'])
  })
})

describe('render_ui', () => {
  it('renders a nested tree and reports the default placement', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-tree'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })

    expect(result).toMatchObject({
      isError: false,
      value: { status: 'rendered', surfaceId: 'panel', placement: 'inline', componentCount: 2 },
      content: [{ type: 'text', text: 'rendered panel' }],
    })
  })

  it('renders a flat component list with every optional field', async () => {
    const ctx = await setup({ defaultPlacement: 'sidebar' })
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-flat'),
      name: 'render_ui',
      arguments: {
        surfaceId: 'flat', title: 'Flat', placement: 'float', catalogId: 'dsh.a2ui.v1',
        root: flat.root, components: flat.components, dataModel: { draft: 'text' },
      },
      agent,
    })

    expect(result).toMatchObject({
      isError: false,
      value: { status: 'rendered', surfaceId: 'flat', placement: 'float', componentCount: 1 },
    })
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('flat'))?.dataModel).toEqual({ draft: 'text' })
  })

  it('reports a rejected surface as invalid arguments', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-invalid'),
      name: 'render_ui',
      arguments: { surfaceId: 'bad id', title: '', tree: { type: 'Nope' } },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain('surfaceId:')
  })

  it('requires a live agent', async () => {
    const ctx = await setup()

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-no-agent'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
  })

  it.each([0, 1.5, 301])('rejects the out-of-bounds timeout %s', async (timeoutSeconds) => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId(`call-timeout-${String(timeoutSeconds)}`),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree, waitForAction: true, timeoutSeconds },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  })

  it('registers the prompt section distinguishing render_ui from ask_user_question', async () => {
    const ctx = await setup()
    const assembled = await ctx.systemPrompt.assemble({})
    const sections = assembled.sections ?? []
    expect(sections.some(section => section.name === 'tool:a2ui' && section.text.includes('ask_user_question'))).toBe(true)
  })

  it('returns the dispatched action when the user acts inside the wait', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    const waiting = executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-action'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree, waitForAction: true, timeoutSeconds: 5 },
      agent,
    })

    await vi.waitFor(() => {
      expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))?.status).toBe('awaiting_action')
    })
    ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'submit', sourceComponentId: 'n1',
      context: { attempt: 1 }, dataPatches: [{ path: '/draft', value: 'typed' }],
    })

    const result = await waiting
    expect(result).toMatchObject({
      isError: false,
      value: {
        status: 'action', surfaceId: 'panel', placement: 'inline', componentCount: 2,
        action: {
          surfaceId: 'panel', actionName: 'submit', sourceComponentId: 'n1',
          context: { attempt: 1 }, dataPatches: [{ path: '/draft', value: 'typed' }],
        },
      },
    })
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain('"actionName":"submit"')
  })

  it('returns the dispatched action when the wait uses the service window', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    const waiting = executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-default-window'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree, waitForAction: true },
      agent,
    })

    await vi.waitFor(() => {
      expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))?.status).toBe('awaiting_action')
    })
    ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'submit', sourceComponentId: 'n1',
    })

    expect((await waiting)).toMatchObject({ isError: false, value: { status: 'action' } })
  })

  it('reports a pending surface when the wait closes', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-pending'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree, waitForAction: true, timeoutSeconds: 1 },
      agent,
    })

    expect(result).toMatchObject({ isError: false, value: { status: 'pending', surfaceId: 'panel' } })
  })

  it('fails when the wait is aborted', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    const controller = new AbortController()
    const waiting = executeToolFixture(ctx, {
      signal: controller.signal,
      callId: callId('call-abort'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree, waitForAction: true, timeoutSeconds: 300 },
      agent,
    })

    controller.abort()

    expect((await waiting).isError).toBe(true)
  })
})

describe('update_ui', () => {
  it('applies a replacement tree with its data changes and reports the latest revision', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-create'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-update'),
      name: 'update_ui',
      arguments: {
        surfaceId: 'panel',
        title: 'Renamed',
        placement: 'float',
        tree: { type: 'Card' },
        dataPatches: [{ path: '/draft', value: 'text' }],
        replaceDataModel: { draft: '' },
      },
      agent,
    })

    expect(result).toMatchObject({
      isError: false,
      value: { status: 'updated', surfaceId: 'panel', revision: 2, componentCount: 1 },
      content: [{ type: 'text', text: 'updated panel' }],
    })
  })

  it('upserts a flat component list and reports the latest revision', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-create-flat'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-update-flat'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', root: 'c0', components: [{ id: 'c0', type: 'Card' }] },
      agent,
    })

    expect(result).toMatchObject({
      isError: false,
      value: { status: 'updated', surfaceId: 'panel', revision: 2, componentCount: 3 },
    })
  })

  it('closes a surface with a reason', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-create-close'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-close'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', close: true, reason: 'done' },
      agent,
    })

    expect(result).toMatchObject({ isError: false, value: { status: 'closed', surfaceId: 'panel' } })
  })

  it('closes a surface without a reason', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-create-bare-close'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-bare-close'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', close: true },
      agent,
    })

    expect(result).toMatchObject({ isError: false, value: { status: 'closed', surfaceId: 'panel' } })
  })

  it('rejects closing together with other changes', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-conflict'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', close: true, title: 'Renamed' },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  })

  it('rejects an update that changes nothing', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-noop'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel' },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  })

  it('reports an unknown surface as a structured failure', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-ghost'),
      name: 'update_ui',
      arguments: { surfaceId: 'ghost', title: 'Renamed' },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'A2UIError', code: 'SURFACE_NOT_FOUND' })
  })

  it('reports a rejected update as invalid arguments', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-create-invalid'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-update-invalid'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', tree: { type: 'Nope' } },
      agent,
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
  })

  it('requires a live agent', async () => {
    const ctx = await setup()

    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-update-no-agent'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', title: 'Renamed' },
    })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
  })

  it('uses updateSurface return value directly without a second getSurface read', async () => {
    const ctx = await setup()
    const agent = await liveAgent(ctx, 'root')
    await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-create-direct'),
      name: 'render_ui',
      arguments: { surfaceId: 'panel', title: 'Panel', tree },
      agent,
    })
    const spy = vi.spyOn(ctx.a2ui, 'getSurface')
    const result = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: callId('call-update-direct'),
      name: 'update_ui',
      arguments: { surfaceId: 'panel', title: 'Renamed' },
      agent,
    })
    expect(result).toMatchObject({ isError: false, value: { status: 'updated', revision: 2, componentCount: 2 } })
    // Only the internal requireSurface() lookup runs; update_ui itself does not call getSurface() again.
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
