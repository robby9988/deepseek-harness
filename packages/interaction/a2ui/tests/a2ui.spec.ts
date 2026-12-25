import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import A2UIService, { A2UIError, type Config } from '../src/index.ts'
import type { A2UISurfaceId } from '../src/types.ts'

const tree = {
  type: 'Column',
  children: [
    { type: 'Button', action: { kind: 'event', name: 'submit' } },
    { type: 'Button', action: { kind: 'event', name: 'go' } },
  ],
} as const

/** One stub agent and the spy that records what it steered. */
interface StubAgent {
  /** The agent the registry holds. */
  readonly agent: Agent
  /** Every message the service steered into the agent. */
  readonly steer: ReturnType<typeof vi.fn>
}

function stubAgent(id: string, origin?: 'subagent'): StubAgent {
  const agentId = brandString<SessionId>(id)
  const steer = vi.fn()
  const agent = {
    id: agentId,
    session: Session.create(agentId, undefined, {
      version: SESSION_FORMAT_VERSION, id: agentId, createdAt: 0, isSeeded: false,
      delegationDepth: 0, ...origin === undefined ? {} : { origin },
    }),
    steer: (message: UserMessage): void => { steer(message) },
  } as Agent
  return { agent, steer }
}

async function setup(config: Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(A2UIService, config)
  return ctx
}

function openTurn(agent: Agent): void {
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('step/start', { turn: 1, step: 2 })
}

function surfaceIdOf(id: string): A2UISurfaceId {
  return brandString<A2UISurfaceId>(id)
}

async function liveAgent(ctx: Context, id: string, origin?: 'subagent'): Promise<StubAgent> {
  const stub = stubAgent(id, origin)
  ctx.agents.enter(stub.agent)
  if (origin === undefined) openTurn(stub.agent)
  return stub
}

describe('catalog registry', () => {
  it('registers the built-in catalog and caller catalogs', async () => {
    const ctx = await setup()
    expect(ctx.a2ui.getCatalog('dsh.a2ui.v1')?.id).toBe('dsh.a2ui.v1')
    expect(ctx.a2ui.getCatalog('nope')).toBeUndefined()
    expect(ctx.a2ui.listCatalogs()).toHaveLength(1)
    const dispose = ctx.a2ui.registerCatalog({ id: 'custom', components: ['Widget'] })
    expect(ctx.a2ui.listCatalogs().map(catalog => catalog.id)).toEqual(['dsh.a2ui.v1', 'custom'])
    await dispose()
    expect(ctx.a2ui.getCatalog('custom')).toBeUndefined()
  })

  it('rejects a duplicate catalog id', async () => {
    const ctx = await setup()
    expect(() => ctx.a2ui.registerCatalog({ id: 'dsh.a2ui.v1', components: [] }))
      .toThrow(expect.objectContaining({ code: 'DUPLICATE_CATALOG' }))
  })

  it('resolves every bound from its default when a caller supplies none', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    const service = new A2UIService(ctx)
    expect(service.listCatalogs()).toHaveLength(1)
    expect(service.listSurfaces(stubAgent('direct').agent.session)).toEqual([])
  })

  it('loads without the projection registry', async () => {
    const ctx = new Context()
    await ctx.plugin(A2UIService)
    expect(ctx.a2ui.listCatalogs()).toHaveLength(1)
  })
})

describe('createSurface', () => {
  it('compiles, appends, and projects one surface', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    const surface = ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    expect(surface.root).toBe('n0')
    expect(ctx.a2ui.listSurfaces(agent.session)).toHaveLength(1)
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))?.status).toBe('active')
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('ghost'))).toBeUndefined()
  })

  it('rejects an invalid surface with one issue per property', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    let error: A2UIError | undefined
    try {
      ctx.a2ui.createSurface(agent, { surfaceId: 'bad id', title: '', placement: 'inline', tree })
    } catch (thrown) {
      error = thrown as A2UIError
    }
    expect(error).toBeInstanceOf(A2UIError)
    expect(error?.code).toBe('INVALID_SURFACE')
    expect(error?.issues.map(issue => issue.code)).toEqual(['INVALID_SURFACE_ID', 'EMPTY_TITLE'])
  })

  it('rejects a Session that already retains the configured maximum', async () => {
    const ctx = await setup({ maxSurfacesPerSession: 1 })
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree })
    expect(() => ctx.a2ui.createSurface(agent, { surfaceId: 'two', title: 'Two', placement: 'inline', tree }))
      .toThrow(expect.objectContaining({ code: 'SURFACE_LIMIT' }))
  })

  it('allows creating a new surface when the maximum is met only by closed surfaces', async () => {
    const ctx = await setup({ maxSurfacesPerSession: 1 })
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree })
    ctx.a2ui.deleteSurface(agent, surfaceIdOf('one'))
    ctx.a2ui.createSurface(agent, { surfaceId: 'two', title: 'Two', placement: 'inline', tree })
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('two'))?.status).toBe('active')
  })

  it('settles a stale foreground wait when createSurface replaces an existing surfaceId', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree })
    const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('one'), { signal: new AbortController().signal })
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'Replaced', placement: 'inline', tree })
    await expect(waiting).resolves.toEqual({ status: 'pending' })
  })

  it('replaces a surface the Session already retains at the configured maximum', async () => {
    const ctx = await setup({ maxSurfacesPerSession: 1 })
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree })
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'Again', placement: 'inline', tree })
    expect(ctx.a2ui.listSurfaces(agent.session)).toHaveLength(1)
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('one'))?.title).toBe('Again')
  })

  it('records a surface that waits for an action', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree }, {
      waitForAction: true,
    })
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))?.status).toBe('awaiting_action')
  })

  it('rejects delegated, unattested, and turn-less callers', async () => {
    const ctx = await setup()
    const delegated = await liveAgent(ctx, 'child', 'subagent')
    expect(() => ctx.a2ui.createSurface(delegated.agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree }))
      .toThrow(expect.objectContaining({ code: 'DELEGATED_CALLER' }))
    const unattested = stubAgent('unattested')
    expect(() => ctx.a2ui.createSurface(unattested.agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree }))
      .toThrow(expect.objectContaining({ code: 'CALLER_NOT_LIVE' }))
    const idle = await liveAgent(ctx, 'idle')
    idle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(() => ctx.a2ui.createSurface(idle.agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree }))
      .toThrow(expect.objectContaining({ code: 'TURN_REQUIRED' }))
  })

  it('records step zero for a turn that opened no step', async () => {
    const ctx = await setup()
    const stub = stubAgent('no-step')
    ctx.agents.enter(stub.agent)
    stub.agent.session.append('turn/start', { turn: 4 })
    ctx.a2ui.createSurface(stub.agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree })
    expect(ctx.a2ui.getSurface(stub.agent.session, surfaceIdOf('one'))).toMatchObject({ turn: 4, step: 0 })
  })

  it('refuses a write while the surface projection is unavailable', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const service = new A2UIService(ctx)
    const { agent } = await liveAgent(ctx, 'root')
    expect(() => service.createSurface(agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree }))
      .toThrow(expect.objectContaining({ code: 'PROJECTION_UNAVAILABLE' }))
  })
})

describe('updateSurface and deleteSurface', () => {
  it('applies a partial update and records it', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const updated = ctx.a2ui.updateSurface(agent, surfaceIdOf('panel'), { title: 'Renamed', placement: 'float' }, {
      callId: brandString<ToolCallId>('call_2'),
    })
    expect(updated.title).toBe('Renamed')
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))).toMatchObject({ revision: 2, callId: 'call_2' })
  })

  it('persists a root-only updateSurface change in the durable log', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const updated = ctx.a2ui.updateSurface(agent, surfaceIdOf('panel'), { root: 'n1' })
    expect(updated.root).toBe('n1')
    expect(updated.revision).toBe(2)
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))?.root).toBe('n1')
  })

  it('applies a replacement tree and data patches', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const updated = ctx.a2ui.updateSurface(agent, surfaceIdOf('panel'), {
      tree: { type: 'Card' },
      replaceDataModel: { a: 1 },
      dataPatches: [{ path: '/b', value: 2 }],
    })
    expect(updated.root).toBe('n0')
    expect(updated.dataModel).toEqual({ a: 1, b: 2 })
  })

  it('rejects an unknown surface, a closed surface, and an invalid update', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    expect(() => ctx.a2ui.updateSurface(agent, surfaceIdOf('ghost'), {}))
      .toThrow(expect.objectContaining({ code: 'SURFACE_NOT_FOUND' }))
    expect(() => { ctx.a2ui.deleteSurface(agent, surfaceIdOf('ghost')) })
      .toThrow(expect.objectContaining({ code: 'SURFACE_NOT_FOUND' }))
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    expect(() => ctx.a2ui.updateSurface(agent, surfaceIdOf('panel'), { tree: { type: 'Widget' } }))
      .toThrow(expect.objectContaining({ code: 'INVALID_SURFACE' }))
    ctx.a2ui.deleteSurface(agent, surfaceIdOf('panel'), { reason: 'done', callId: brandString<ToolCallId>('call_3') })
    expect(() => ctx.a2ui.updateSurface(agent, surfaceIdOf('panel'), {}))
      .toThrow(expect.objectContaining({ code: 'SURFACE_CLOSED' }))
    expect(() => { ctx.a2ui.deleteSurface(agent, surfaceIdOf('panel')) })
      .toThrow(expect.objectContaining({ code: 'SURFACE_CLOSED' }))
  })
})

describe('awaitAction', () => {
  it('resolves with the action a dispatch delivers', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: new AbortController().signal })
    const result = ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'submit', sourceComponentId: 'n1',
    })
    expect(result).toEqual({ accepted: true, delivery: 'resolved_wait' })
    await expect(waiting).resolves.toMatchObject({ status: 'resolved' })
  })

  it('returns pending when the window closes', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    await expect(ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { timeoutMs: 1, signal: new AbortController().signal }))
      .resolves.toEqual({ status: 'pending' })
  })

  it('uses the configured default window', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await setup({ defaultWaitTimeoutSeconds: 1 })
      const { agent } = await liveAgent(ctx, 'root')
      ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
      const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: new AbortController().signal })
      await vi.advanceTimersByTimeAsync(1000)
      await expect(waiting).resolves.toEqual({ status: 'pending' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('settles a wait this surface already holds before taking the next one', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const first = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: new AbortController().signal })
    const second = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: new AbortController().signal })
    await expect(first).resolves.toEqual({ status: 'pending' })
    expect(ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'submit', sourceComponentId: 'n1',
    })).toEqual({ accepted: true, delivery: 'resolved_wait' })
    await expect(second).resolves.toMatchObject({ status: 'resolved' })
  })

  it('keeps the other waits of an agent when one settles', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'one', title: 'One', placement: 'inline', tree })
    ctx.a2ui.createSurface(agent, { surfaceId: 'two', title: 'Two', placement: 'inline', tree })
    const first = ctx.a2ui.awaitAction(agent, surfaceIdOf('one'), { signal: new AbortController().signal })
    const second = ctx.a2ui.awaitAction(agent, surfaceIdOf('two'), { signal: new AbortController().signal })
    ctx.a2ui.dispatchAction(agent, { surfaceId: surfaceIdOf('one'), actionName: 'go', sourceComponentId: 'n2' })
    await expect(first).resolves.toMatchObject({ status: 'resolved' })
    ctx.a2ui.dispatchAction(agent, { surfaceId: surfaceIdOf('two'), actionName: 'go', sourceComponentId: 'n2' })
    await expect(second).resolves.toMatchObject({ status: 'resolved' })
  })

  it('rejects an aborted wait and an unknown surface', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const controller = new AbortController()
    const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: controller.signal })
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    const aborted = new AbortController()
    aborted.abort('stopped')
    await expect(ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: aborted.signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(() => ctx.a2ui.awaitAction(agent, surfaceIdOf('ghost'), { signal: new AbortController().signal }))
      .toThrow(expect.objectContaining({ code: 'SURFACE_NOT_FOUND' }))
  })

  it('releases a wait when its surface closes', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: new AbortController().signal })
    ctx.a2ui.deleteSurface(agent, surfaceIdOf('panel'))
    await expect(waiting).resolves.toEqual({ status: 'pending' })
  })

  it('settles every wait when the service is disposed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const fiber = await ctx.plugin(A2UIService)
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('panel'), { signal: new AbortController().signal })
    await fiber.dispose()
    await expect(waiting).resolves.toEqual({ status: 'pending' })
  })
})

describe('dispatchAction', () => {
  it('refuses an unknown and a closed surface', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    const input = { surfaceId: surfaceIdOf('ghost'), actionName: 'go', sourceComponentId: 'n2' }
    expect(ctx.a2ui.dispatchAction(agent, input)).toEqual({ accepted: false, reason: 'not_found' })
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    ctx.a2ui.deleteSurface(agent, surfaceIdOf('panel'))
    expect(ctx.a2ui.dispatchAction(agent, { ...input, surfaceId: surfaceIdOf('panel') }))
      .toEqual({ accepted: false, reason: 'closed' })
  })

  it('rejects edits that push the data model past its byte bound', async () => {
    const ctx = await setup({ maxDataBytes: 16 })
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    let error: A2UIError | undefined
    try {
      ctx.a2ui.dispatchAction(agent, {
        surfaceId: surfaceIdOf('panel'),
        actionName: 'go',
        sourceComponentId: 'n2',
        dataPatches: [{ path: '/draft', value: 'x'.repeat(64) }],
      })
    } catch (thrown) {
      error = thrown as A2UIError
    }
    expect(error?.code).toBe('INVALID_PATCHES')
    expect(error?.issues.map(issue => issue.code)).toEqual(['MAX_DATA_BYTES_EXCEEDED'])
  })

  it('steers the action and persists the edits the user made', async () => {
    const ctx = await setup()
    const { agent, steer } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree }, {
      callId: brandString<ToolCallId>('call_1'),
    })
    const result = ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'),
      actionName: 'submit',
      sourceComponentId: 'n1',
      context: { who: 'user' },
      dataPatches: [{ path: '/draft', value: 'text' }],
    })
    expect(result).toEqual({ accepted: true, delivery: 'steered' })
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('panel'))?.dataModel).toEqual({ draft: 'text' })
    const message = steer.mock.calls[0]?.[0] as { source: { kind: string }; content: [{ text: string }] }
    expect(message.source.kind).toBe('a2ui-action')
    expect(JSON.parse(message.content[0].text)).toMatchObject({
      kind: 'a2ui_user_action', actionName: 'submit', dataModel: { draft: 'text' },
    })
  })

  it('steers an action that declares no context', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    expect(ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'go', sourceComponentId: 'n2', dataPatches: [],
    })).toEqual({ accepted: true, delivery: 'steered' })
  })

  it('rejects edits the model cannot accept', async () => {
    const ctx = await setup()
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    expect(() => ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'go', sourceComponentId: 'n2',
      dataPatches: [{ path: 'bad', value: 1 }],
    })).toThrow(expect.objectContaining({ code: 'INVALID_PATCHES' }))
  })

  it('rejects undeclared actions and oversized contexts', async () => {
    const ctx = await setup({ maxDataBytes: 32 })
    const { agent } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree })
    expect(() => ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'nope', sourceComponentId: 'n1',
    })).toThrow(expect.objectContaining({ code: 'INVALID_ACTION' }))
    expect(() => ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('panel'), actionName: 'submit', sourceComponentId: 'n1',
      context: { big: 'x'.repeat(64) },
    })).toThrow(expect.objectContaining({ code: 'INVALID_ACTION' }))
  })

  it('records lastAction on resolved_wait and bounds steered dataModel payloads', async () => {
    const ctx = await setup()
    const { agent, steer } = await liveAgent(ctx, 'root')
    ctx.a2ui.createSurface(agent, {
      surfaceId: 'scoped',
      title: 'Scoped',
      placement: 'inline',
      dataModel: { wanted: 42, huge: 'x'.repeat(5000) },
      tree: {
        type: 'Column',
        children: [
          { type: 'Button', id: 'pick', action: { kind: 'event', name: 'pick', includePaths: ['/wanted', '/missing'] } },
          { type: 'Button', id: 'all', action: { kind: 'event', name: 'all' } },
        ],
      },
    })
    ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('scoped'),
      actionName: 'pick',
      sourceComponentId: 'pick',
      dataPatches: [{ path: '/gone', remove: true }],
    })
    const scopedMsg = steer.mock.calls[0]?.[0] as { content: [{ text: string }] }
    expect(JSON.parse(scopedMsg.content[0].text)).toMatchObject({
      includePaths: ['/wanted', '/missing'],
      includedData: { '/wanted': 42 },
      patches: [{ path: '/gone', remove: true }],
    })
    ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('scoped'),
      actionName: 'all',
      sourceComponentId: 'all',
    })
    const bigMsg = steer.mock.calls[1]?.[0] as { content: [{ text: string }] }
    expect(JSON.parse(bigMsg.content[0].text)).toMatchObject({
      dataModelTruncated: true,
    })

    const waiting = ctx.a2ui.awaitAction(agent, surfaceIdOf('scoped'), { signal: new AbortController().signal })
    ctx.a2ui.dispatchAction(agent, {
      surfaceId: surfaceIdOf('scoped'),
      actionName: 'pick',
      sourceComponentId: 'pick',
      context: { picked: true },
      dataPatches: [{ path: '/wanted', value: 99 }],
    })
    await expect(waiting).resolves.toMatchObject({ status: 'resolved' })
    expect(ctx.a2ui.getSurface(agent.session, surfaceIdOf('scoped'))?.lastAction).toMatchObject({
      actionName: 'pick',
      sourceComponentId: 'pick',
      context: { picked: true },
    })
  })
})
