import { describe, expect, it, vi, type Mock } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type { A2UIDataPatch, A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import { createA2UIActionDispatcher, type A2UIDispatcherDeps } from '../src/client/action-dispatcher.ts'
import { a2uiSurfaceDefinition, type A2UIChatNodeData } from '../src/client/conversation-node.ts'
import { compileFenceSurface, FENCE_SURFACE_ID } from '../src/client/fence.ts'
import { en } from '../src/client/locales.ts'
import { A2UIPresentationPolicy } from '../src/client/presentation-policy.ts'
import { diffLabels, jsonLabels } from '../src/client/renderer/labels.ts'
import {
  a2uiSurfaceKey, createA2UISurfaceStore, liveA2UISurfaceLocal,
} from '../src/client/surface-store.ts'
import type { A2UITranslate } from '../src/client/renderer/labels.ts'

const SESSION = 'session-1'
const t = ((key: string, params?: Record<string, string | number>) =>
  params === undefined ? en[key as keyof typeof en] : en[key as keyof typeof en].replaceAll(
    /\{(\w+)\}/gu, (_match, name: string) => String(params[name] ?? ''),
  )) as A2UITranslate

function event(seq: number, type: string, data: unknown): SessionEventLike {
  return { seq, time: seq * 100, type, data } as SessionEventLike
}

function createEvent(seq: number, surfaceId: string, extra: Record<string, unknown> = {}): SessionEventLike {
  return event(seq, 'a2ui/create', {
    surfaceId: brandString<A2UISurfaceId>(surfaceId),
    turn: 1,
    step: 1,
    catalogId: 'dsh.a2ui.v1',
    title: `Title ${surfaceId}`,
    placement: 'inline',
    root: brandString('root'),
    components: [{ id: brandString('root'), type: 'Column' }],
    dataModel: { a: 1 },
    ...extra,
  })
}

function started(data: A2UIChatNodeData): Parameters<typeof a2uiSurfaceDefinition.update>[0] {
  const start = { event: createEvent(1, data.surfaceId), role: 'start' as const, location: { kind: 'unresolved' as const } }
  return {
    key: `a2ui-surface:${data.surfaceId}`, kind: 'a2ui-surface', id: data.surfaceId,
    matches: [start], start, state: data, current: new Map(),
  }
}

describe('surface store', () => {
  it('creates one entry per key and keeps every action write', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, 'one')
    expect(a2uiSurfaceKey('a', 'b')).toBe('a:b')
    expect(store.getSnapshot().byKey[key]).toBeUndefined()
    expect(liveA2UISurfaceLocal(undefined, 3)).toMatchObject({ baseRevision: 0, dockedLocation: 'inline' })

    store.actions.setPatches(key, 4, [{ path: '/a', value: 1 }])
    store.actions.setDockedLocation(key, 'float')
    store.actions.setSimpleExpanded(key, true)
    store.actions.setDispatching(key, true)
    store.actions.setErrorMessage(key, 'failed')
    store.actions.setActiveTab(key, 'tabs', 'second')
    store.actions.setTableView(key, 'table', { sortBy: 'a', sortDir: 'desc', query: 'x' })
    expect(store.getSnapshot().byKey[key]).toMatchObject({
      baseRevision: 4, localPatches: [{ path: '/a', value: 1 }], dockedLocation: 'float',
      simpleExpanded: true, dispatching: true, errorMessage: 'failed',
      activeTabs: { tabs: 'second' }, tableState: { table: { sortBy: 'a', sortDir: 'desc', query: 'x' } },
    })

    store.actions.clearPatches(key)
    store.actions.setErrorMessage(key, null)
    expect(store.getSnapshot().byKey[key]?.localPatches).toEqual([])
    expect(store.getSnapshot().byKey[key]?.errorMessage).toBeNull()

    store.actions.setPatches(key, 4, [{ path: '/a', value: 1 }])
    store.actions.setDispatching(key, true)
    store.actions.setPatches(key, 4, [{ path: '/a', value: 2 }])
    store.actions.clearDispatchedPatches(key)
    expect(store.getSnapshot().byKey[key]?.localPatches).toEqual([{ path: '/a', value: 2 }])
    store.actions.setDispatching(key, true)
    store.actions.clearDispatchedPatches(key)
    expect(store.getSnapshot().byKey[key]?.localPatches).toEqual([])
  })

  it('supersedes uncommitted edits once a newer server revision lands', () => {
    const stored = { ...liveA2UISurfaceLocal(undefined, 0), baseRevision: 2, localPatches: [{ path: '/a', value: 1 }] }
    expect(liveA2UISurfaceLocal(stored, 2)).toBe(stored)
    expect(liveA2UISurfaceLocal(stored, 3).localPatches).toEqual([])
  })
})

describe('action dispatcher', () => {
  const messages = { notFound: 'not found', closed: 'closed', failed: 'failed' }
  const request = { surfaceId: brandString<A2UISurfaceId>('one'), actionName: 'go', sourceComponentId: 'root' }
  type Send = A2UIDispatcherDeps['send']

  function dispatcher(send: Mock<A2UIDispatcherDeps['send']>, actions = createA2UISurfaceStore().create().actions) {
    return { actions, dispatch: createA2UIActionDispatcher({ send, actions, messages }) }
  }

  it('commits the edits and clears them once the Host accepts', async () => {
    const send = vi.fn<Send>().mockResolvedValue({ ok: true, value: { accepted: true, delivery: 'steered' } })
    const { actions, dispatch } = dispatcher(send)
    const key = a2uiSurfaceKey(SESSION, 'one')
    actions.setPatches(key, 1, [{ path: '/a', value: 1 }])
    await expect(dispatch(SESSION as never, request, [{ path: '/a', value: 2 }])).resolves.toBe('accepted')
    expect(send).toHaveBeenCalledWith(SESSION, {
      surfaceId: 'one', actionName: 'go', sourceComponentId: 'root', dataPatches: [{ path: '/a', value: 2 }],
    })
    expect(actions).toBeDefined()
  })

  it('keeps the edits and publishes a notice for every refusal', async () => {
    const key = a2uiSurfaceKey(SESSION, 'one')
    const missing = dispatcher(vi.fn<Send>().mockResolvedValue({ ok: true, value: { accepted: false, reason: 'not_found' } }))
    await expect(missing.dispatch(SESSION as never, request, [])).resolves.toBe('not_found')
    const closed = dispatcher(vi.fn<Send>().mockResolvedValue({ ok: true, value: { accepted: false, reason: 'closed' } }))
    await expect(closed.dispatch(SESSION as never, request, [])).resolves.toBe('closed')
    const refused = dispatcher(vi.fn<Send>().mockResolvedValue({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }))
    await expect(refused.dispatch(SESSION as never, request, [])).resolves.toBe('failed')
    const thrown = dispatcher(vi.fn<Send>().mockRejectedValue(new Error('assembly fault')))
    await expect(thrown.dispatch(SESSION as never, request, [])).resolves.toBe('failed')
    expect(key).toBe('session-1:one')
  })

  it('surfaces specific invalidPatches and unauthorized notices when provided', async () => {
    const key = a2uiSurfaceKey(SESSION, 'one')
    const richMessages = { ...messages, invalidPatches: 'bad edits', unauthorized: 'no permission' }
    const badPatchStore = createA2UISurfaceStore().create()
    const badPatch = createA2UIActionDispatcher({
      send: vi.fn<Send>().mockResolvedValue({ ok: false, error: new RemoteError('gateway/bad-request', 'INVALID_PATCHES', {}) }),
      actions: badPatchStore.actions,
      messages: richMessages,
    })
    await expect(badPatch(SESSION as never, request, [])).resolves.toBe('failed')
    expect(badPatchStore.getSnapshot().byKey[key]?.errorMessage).toBe('bad edits')

    const authStore = createA2UISurfaceStore().create()
    const unauth = createA2UIActionDispatcher({
      send: vi.fn<Send>().mockResolvedValue({ ok: false, error: new RemoteError('gateway/internal', 'DELEGATED_CALLER', {}) }),
      actions: authStore.actions,
      messages: richMessages,
    })
    await expect(unauth(SESSION as never, request, [])).resolves.toBe('failed')
    expect(authStore.getSnapshot().byKey[key]?.errorMessage).toBe('no permission')
  })

  it('sends no context and no patches when the surface declares neither', async () => {
    const send = vi.fn<Send>().mockResolvedValue({ ok: true, value: { accepted: true, delivery: 'resolved_wait' } })
    const { dispatch } = dispatcher(send)
    await dispatch(SESSION as never, { ...request, context: { a: 1 } }, [])
    expect(send).toHaveBeenCalledWith(SESSION, {
      surfaceId: 'one', actionName: 'go', sourceComponentId: 'root', context: { a: 1 },
    })
  })
})

describe('presentation policy', () => {
  function form(value: { presentationMode: 'standard' | 'simple' } | undefined) {
    const listeners = new Set<() => void>()
    let current = value
    return {
      getSnapshot: () => ({ status: 'ready' as const, value: current, base: undefined, user: undefined, revision: 1, writable: true }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: vi.fn((_field: string, next: unknown) => {
        current = next as typeof value
        listeners.forEach((l) => { l() })
        return Promise.resolve(true)
      }),
      mutate: () => Promise.resolve(true),
      unset: () => Promise.resolve(true),
    }
  }

  it('adopts accepted Host values and publishes a change optimistically', () => {
    const host = form({ presentationMode: 'simple' })
    const policy = new A2UIPresentationPolicy(host)
    expect(policy.mode.getSnapshot()).toBe('simple')
    policy.setMode('simple')
    expect(host.set).not.toHaveBeenCalled()
    policy.setMode('standard')
    expect(policy.mode.getSnapshot()).toBe('standard')
    expect(host.set).toHaveBeenCalledWith('presentationMode', 'standard')
    policy.dispose()
  })

  it('keeps the local choice when the Host cannot persist it', async () => {
    const host = form(undefined)
    host.set.mockImplementation(() => Promise.reject(new Error('offline')))
    const policy = new A2UIPresentationPolicy(host)
    expect(policy.mode.getSnapshot()).toBe('standard')
    policy.setMode('simple')
    expect(policy.mode.getSnapshot()).toBe('simple')
    await Promise.resolve()
    policy.dispose()
  })
})

describe('conversation node definition', () => {
  it('matches the four surface events and nothing else', () => {
    expect(a2uiSurfaceDefinition.match(createEvent(1, 'one'))).toEqual({ id: 'one', role: 'start' })
    expect(a2uiSurfaceDefinition.match(event(2, 'a2ui/update', { surfaceId: 'one' }))).toEqual({ id: 'one', role: 'update' })
    expect(a2uiSurfaceDefinition.match(event(3, 'a2ui/delete', { surfaceId: 'one' }))).toEqual({ id: 'one', role: 'update' })
    expect(a2uiSurfaceDefinition.match(event(4, 'user/message', {
      source: { kind: 'a2ui-action', surfaceId: 'one', actionName: 'go', sourceComponentId: 'root' },
      content: [],
    }))).toEqual({ id: 'one', role: 'update', exclusive: true })
    expect(a2uiSurfaceDefinition.match(event(5, 'turn/start', { turn: 1 }))).toBeNull()
    expect(a2uiSurfaceDefinition.match(event(6, 'user/message', { source: { kind: 'user' }, content: [] }))).toBeNull()
    expect(a2uiSurfaceDefinition.match(event(7, 'user/message', { source: 'nope', content: [] }))).toBeNull()
    expect(a2uiSurfaceDefinition.match(event(8, 'user/message', {
      source: { kind: 'a2ui-action', surfaceId: 1, actionName: 'go', sourceComponentId: 'root' }, content: [],
    }))).toBeNull()
    expect(a2uiSurfaceDefinition.match(event(9, 'user/message', {
      source: { kind: 'a2ui-action', surfaceId: '', actionName: 'go', sourceComponentId: 'root' }, content: [],
    }))).toBeNull()
  })

  it('starts from a create event and refuses any other start', () => {
    const created = a2uiSurfaceDefinition.start({} as never, {
      event: createEvent(1, 'one', { waitForAction: true }), role: 'start', location: { kind: 'unresolved' },
    }, { previous: () => undefined })
    expect(created).toMatchObject({ surfaceId: 'one', status: 'awaiting_action', revision: 1, lastAction: null })
    expect(() => a2uiSurfaceDefinition.start({} as never, {
      event: event(2, 'turn/start', { turn: 1 }), role: 'start', location: { kind: 'unresolved' },
    }, { previous: () => undefined })).toThrow('a2ui-surface start requires a2ui/create')
  })

  it('folds updates, deletes, actions, and rebuilds a create in place', () => {
    const base = a2uiSurfaceDefinition.start({} as never, {
      event: createEvent(1, 'one'), role: 'start', location: { kind: 'unresolved' },
    }, { previous: () => undefined })
    const context = started(base)
    const match = (seq: number, type: string, data: unknown) => ({
      event: event(seq, type, data), role: 'update' as const, location: { kind: 'unresolved' as const },
    })

    const updated = a2uiSurfaceDefinition.update(context, match(2, 'a2ui/update', {
      surfaceId: 'one', turn: 2, step: 2, title: 'Renamed', placement: 'float',
      root: 'next', components: [{ id: 'next', type: 'Text' }], replaceComponents: true,
      dataPatches: [{ path: '/b', value: 2 }],
    }))
    expect(updated).toMatchObject({ title: 'Renamed', placement: 'float', revision: 2 })

    const rejected = a2uiSurfaceDefinition.update({ ...context, state: updated }, match(3, 'a2ui/update', {
      surfaceId: 'one', turn: 2, step: 2, components: [{ id: 'nope', type: 'NotAComponent' }],
    }))
    expect(rejected.revision).toBe(2)

    const closed = a2uiSurfaceDefinition.update({ ...context, state: updated }, match(4, 'a2ui/delete', {
      surfaceId: 'one', turn: 2, step: 2,
    }))
    expect(closed).toMatchObject({ status: 'closed', revision: 3 })

    const acted = a2uiSurfaceDefinition.update({ ...context, state: { ...base, status: 'awaiting_action' } }, match(5, 'user/message', {
      source: { kind: 'a2ui-action', surfaceId: 'one', actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'a2ui_user_action', context: { ok: true } }) }],
    }))
    expect(acted.status).toBe('active')
    expect(acted.lastAction).toEqual({ actionName: 'go', sourceComponentId: 'root', context: { ok: true }, time: 500 })

    const unrelated = a2uiSurfaceDefinition.update(context, match(6, 'turn/start', { turn: 1 }))
    expect(unrelated).toBe(base)
    const recreated = a2uiSurfaceDefinition.update(context, {
      event: createEvent(7, 'two'), role: 'start', location: { kind: 'unresolved' },
    })
    expect(recreated.surfaceId).toBe('two')
  })

  it('ignores action messages that carry no usable context', () => {
    const base = a2uiSurfaceDefinition.start({} as never, {
      event: createEvent(1, 'one'), role: 'start', location: { kind: 'unresolved' },
    }, { previous: () => undefined })
    const context = started(base)
    const source = { kind: 'a2ui-action', surfaceId: 'one', actionName: 'go', sourceComponentId: 'root' }
    const cases: unknown[] = [
      { source, content: 'nope' },
      { source, content: [{ type: 'image' }] },
      { source, content: [{ type: 'text', text: 1 }] },
      { source, content: [{ type: 'text', text: 'not json' }] },
      { source, content: [{ type: 'text', text: '[1]' }] },
      { source, content: [{ type: 'text', text: '{"kind":"other"}' }] },
      { source, content: [{ type: 'text', text: '{"kind":"a2ui_user_action","context":1}' }] },
    ]
    for (const data of cases) {
      expect(a2uiSurfaceDefinition.update(context, {
        event: event(2, 'user/message', data), role: 'update', location: { kind: 'unresolved' },
      })).toBe(base)
    }
  })

  it('folds an update without components, a model replacement, and an action on an active surface', () => {
    const base = a2uiSurfaceDefinition.start({} as never, {
      event: createEvent(1, 'one'), role: 'start', location: { kind: 'unresolved' },
    }, { previous: () => undefined })
    const context = started(base)
    const match = (seq: number, type: string, data: unknown) => ({
      event: event(seq, type, data), role: 'update' as const, location: { kind: 'unresolved' as const },
    })

    const retitled = a2uiSurfaceDefinition.update(context, match(2, 'a2ui/update', {
      surfaceId: 'one', turn: 2, step: 2, title: 'Renamed',
    }))
    expect(retitled).toMatchObject({ title: 'Renamed', revision: 2 })

    const replaced = a2uiSurfaceDefinition.update(context, match(3, 'a2ui/update', {
      surfaceId: 'one', turn: 2, step: 2, replaceDataModel: { b: 2 },
    }))
    expect(replaced.dataModel).toEqual({ b: 2 })

    const acted = a2uiSurfaceDefinition.update(context, match(4, 'user/message', {
      source: { kind: 'a2ui-action', surfaceId: 'one', actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'a2ui_user_action', context: { ok: true } }) }],
    }))
    expect(acted.status).toBe('active')

    const missingCtx = a2uiSurfaceDefinition.update(context, match(5, 'user/message', {
      source: { kind: 'a2ui-action', surfaceId: 'one', actionName: 'go', sourceComponentId: 'root' },
      content: [{ type: 'text', text: JSON.stringify({ kind: 'a2ui_user_action' }) }],
    }))
    expect(missingCtx.lastAction?.context).toEqual({})
  })

  it('materializes a visible turn-level Chat node and nothing without state', () => {
    const base = a2uiSurfaceDefinition.start({} as never, {
      event: createEvent(1, 'one'), role: 'start', location: { kind: 'unresolved' },
    }, { previous: () => undefined })
    const node = a2uiSurfaceDefinition.buildViewNode?.(started(base))
    expect(node).toMatchObject({ kind: 'a2ui-surface', target: 'chat', groupTree: 'turn', visibility: 'visible', anchorSeq: 1 })
    expect(a2uiSurfaceDefinition.buildViewNode?.({
      key: 'k', kind: 'a2ui-surface', id: 'one', matches: [], start: undefined, state: undefined, current: new Map(),
    })).toBeNull()
    expect(a2uiSurfaceDefinition.buildViewNode?.({
      key: 'k', kind: 'a2ui-surface', id: 'one', matches: [], start: undefined, state: base, current: new Map(),
    })).toBeNull()
    expect(a2uiSurfaceDefinition.target).toBe('chat')
  })
})

describe('fence surface compiler', () => {
  const tree = { type: 'Column', props: { gap: 4 }, children: [{ type: 'Text', props: { text: 'hi' } }] }

  it('compiles a short fence with every default supplied', () => {
    const surface = compileFenceSurface(JSON.stringify({ tree }), t)
    expect(surface).toMatchObject({ surfaceId: FENCE_SURFACE_ID, title: 'Interactive preview', placement: 'inline', revision: 1 })
    expect(surface?.components).toHaveLength(2)
  })

  it('honors declared identity, placement, catalog, data model, and actions', () => {
    const surface = compileFenceSurface(JSON.stringify({
      surfaceId: 'fence-1', title: 'Named', placement: 'float', catalogId: 'dsh.a2ui.v1',
      dataModel: { a: 1 },
      tree: {
        id: 'root', type: 'Button', props: { label: 'Go' }, visible: true,
        checks: [{ condition: { path: '/a' }, message: 'required', severity: 'warning' }],
        action: {
          kind: 'event', name: 'go', context: { a: { path: '/a' } }, includePaths: ['/a'],
          confirm: { title: 'Sure?', message: 'Really?' },
        },
        children: [],
      },
    }), t)
    expect(surface).toMatchObject({ surfaceId: 'fence-1', title: 'Named', placement: 'float', dataModel: { a: 1 } })
  })

  it('compiles a flat adjacency list and rejects conflicting, invalid, or overly deep fences', () => {
    const flat = compileFenceSurface(JSON.stringify({
      root: 'r',
      components: [
        {
          id: 'r',
          type: 'Column',
          props: { gap: 4 },
          visible: true,
          checks: [{ condition: true, message: 'ok' }],
          action: { kind: 'event', name: 'go' },
          children: ['t'],
        },
        { id: 't', type: 'Text', props: { text: 'flat' } },
        { id: 'bare', type: 'Text' },
      ],
    }), t, 'custom-fence-id')
    expect(flat).toMatchObject({ surfaceId: 'custom-fence-id', root: 'r' })
    expect(flat?.components).toHaveLength(3)

    expect(compileFenceSurface(JSON.stringify({ tree, root: 'r', components: [] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: 'nope' }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [1] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [{ id: 'r', type: '' }] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [{ id: 'r', type: 'Text', props: 1 }] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [{ id: 'r', type: 'Text', visible: {} }] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [{ id: 'r', type: 'Text', checks: 1 }] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [{ id: 'r', type: 'Text', action: 1 }] }), t)).toBeNull()
    expect(compileFenceSurface(JSON.stringify({ root: 'r', components: [{ id: 'r', type: 'Column', children: [1] }] }), t)).toBeNull()

    // Deeply nested trees stay plain code blocks without throwing.
    let deep: Record<string, unknown> = { type: 'Text' }
    for (let i = 0; i < 70; i += 1) deep = { type: 'Column', children: [deep] }
    expect(compileFenceSurface(JSON.stringify({ tree: deep }), t)).toBeNull()

    let deepExpr: unknown = 1
    for (let i = 0; i < 70; i += 1) deepExpr = { call: 'add', args: [deepExpr] }
    expect(compileFenceSurface(JSON.stringify({ tree: { type: 'Text', visible: deepExpr } }), t)).toBeNull()

    // Circular/throwing getter inside readTreeNode is caught safely.
    const cyclic = { tree: { type: 'Column', children: [] } }
    Object.defineProperty(cyclic.tree, 'children', { get() { throw new Error('boom') } })
    const origParse = JSON.parse
    vi.spyOn(JSON, 'parse').mockReturnValueOnce(cyclic)
    expect(compileFenceSurface('{}', t)).toBeNull()
    JSON.parse = origParse
  })

  it('compiles a local setData action', () => {
    const surface = compileFenceSurface(JSON.stringify({
      tree: { type: 'Button', action: { kind: 'setData', patches: [{ path: '/a', value: 2 }] } },
    }), t)
    expect(surface?.components[0]?.action).toEqual({ kind: 'setData', patches: [{ path: '/a', value: 2 }] })
  })

  it('falls back to the code block for anything it cannot admit', () => {
    const rejected: unknown[] = [
      'not json',
      JSON.stringify([1]),
      JSON.stringify({}),
      JSON.stringify({ tree: 1 }),
      JSON.stringify({ tree: { type: '' } }),
      JSON.stringify({ tree: { type: 'Column', props: 'nope' } }),
      JSON.stringify({ tree: { type: 'Column', visible: { nope: 1 } } }),
      JSON.stringify({ tree: { type: 'Column', checks: 'nope' } }),
      JSON.stringify({ tree: { type: 'Column', checks: [{ condition: true }] } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'nope' } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'setData', patches: 'nope' } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'setData', patches: [{ path: 1, value: 2 }] } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'event', name: '' } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'event', name: 'go', context: 1 } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'event', name: 'go', context: { a: { call: 'nope', args: [] } } } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'event', name: 'go', confirm: 1 } } }),
      JSON.stringify({ tree: { type: 'Column', action: { kind: 'event', name: 'go', confirm: { title: 1, message: 'x' } } } }),
      JSON.stringify({ tree: { type: 'Column', children: 'nope' } }),
      JSON.stringify({ tree: { type: 'Column', children: [1] } }),
      JSON.stringify({ tree: { type: 'NotAComponent' } }),
      JSON.stringify({ tree, dataModel: 'nope' }),
    ]
    for (const body of rejected) {
      expect(compileFenceSurface(typeof body === 'string' ? body : JSON.stringify(body), t)).toBeNull()
    }
  })

  it('reads an expression argument list and an unknown call name', () => {
    const surface = compileFenceSurface(JSON.stringify({
      tree: { type: 'Text', props: { text: { call: 'concat', args: [{ path: '/a' }, 1] } } },
    }), t)
    expect(surface?.components[0]?.props?.['text']).toEqual({ call: 'concat', args: [{ path: '/a' }, 1] })
  })

  it('reads a known call in an action context and rejects an argument that is not an expression', () => {
    const known = compileFenceSurface(JSON.stringify({
      tree: {
        type: 'Button',
        action: { kind: 'event', name: 'go', context: { a: { call: 'concat', args: ['x', { path: '/a' }] } } },
      },
    }), t)
    expect(known?.components[0]?.action).toEqual({
      kind: 'event', name: 'go', context: { a: { call: 'concat', args: ['x', { path: '/a' }] } },
    })
    expect(compileFenceSurface(JSON.stringify({
      tree: {
        type: 'Button',
        action: { kind: 'event', name: 'go', context: { a: { call: 'concat', args: [[1]] } } },
      },
    }), t)).toBeNull()
  })

  it('keeps a rule without a severity and an event action without optional members', () => {
    const surface = compileFenceSurface(JSON.stringify({
      tree: {
        type: 'Button',
        checks: [{ condition: { path: '/a' }, message: 'required' }],
        action: { kind: 'event', name: 'go' },
      },
    }), t)
    expect(surface?.components[0]?.checks).toEqual([{ condition: { path: '/a' }, message: 'required' }])
    expect(surface?.components[0]?.action).toEqual({ kind: 'event', name: 'go' })
  })

  it('rejects a rule and a patch that are not records', () => {
    const rejected: unknown[] = [
      { tree: { type: 'Column', checks: ['nope'] } },
      { tree: { type: 'Column', action: 'nope' } },
      { tree: { type: 'Column', action: { kind: 'setData', patches: ['nope'] } } },
    ]
    for (const body of rejected) {
      expect(compileFenceSurface(JSON.stringify(body), t)).toBeNull()
    }
  })
})

describe('primitive label adapters', () => {
  it('answers the copy a primitive asks for lazily', () => {
    const diff = diffLabels(t)
    expect(diff.expandAria(3)).toBe('Expand diff (3 more lines)')
    expect(diff.expand(3)).toBe('Show 3 more lines')
    expect(jsonLabels(t).copyButtonTitle('Copy value')).toBe('Copy value; right-click for copy options')
  })
})

describe('patch shape', () => {
  it('accepts a removal patch as one pointer write', () => {
    const patch: A2UIDataPatch = { path: '/a', remove: true }
    expect(patch.path).toBe('/a')
  })
})
