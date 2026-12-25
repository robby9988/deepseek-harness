// @vitest-environment jsdom
/** Plugin assembly: dictionaries, the surface Definition, the four presentation seats, and the Host settings scope. */
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import { A2UIChatNode, type A2UIChatNodeInjected } from '../src/client/A2UIChatNode.tsx'
import { A2UIFenceLayer, type A2UIFenceInjected } from '../src/client/A2UIFenceLayer.tsx'
import { A2UIWorkbenchTab, A2UIWorkbenchTitle, type A2UITabInjected } from '../src/client/A2UIWorkbenchTab.tsx'
import { PresentationModeRow, type PresentationModeRowInjected } from '../src/client/PresentationModeRow.tsx'
import { a2uiSurfaceDefinition } from '../src/client/conversation-node.ts'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import { a2uiSurfaceKey, type A2UISurfaceStore } from '../src/client/surface-store.ts'
import { apply, inject } from '../src/client/index.ts'
import { apply as hostApply } from '../src/index.ts'

const SESSION = 'session-1' as SessionId
const OTHER_SESSION = 'session-2' as SessionId
const SURFACE = brandString<A2UISurfaceId>('surface-1')

/** One registration the fake slot registry keeps. */
interface SlotEntry {
  readonly name: string
  readonly key?: string
  readonly id?: string
  readonly locale?: string
  readonly store?: A2UISurfaceStore
  readonly inject?: (sessionId: SessionId, actions: BoundActions<A2UISurfaceStore>) => unknown
  readonly component?: unknown
}

/**
 * A slot registry that keeps every registration and binds each injection to the
 * calling fiber, exactly as the renderer-owned registry does.
 */
function slotsPlugin(entries: SlotEntry[]) {
  return class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'slots')
    }

    inject(key: string, callback: () => (() => void) | undefined): () => void {
      const dispose = this.ctx.effect(() => {
        const cleanup = callback()
        return () => { cleanup?.() }
      }, `fake slots.inject(${JSON.stringify(key)})`)
      return () => { void dispose() }
    }

    register(options: SlotEntry, component: unknown): () => void {
      const entry = { ...options, component }
      entries.push(entry)
      return () => { entries.splice(entries.indexOf(entry), 1) }
    }
  }
}

/** Mount the browser plugin over fakes of every service it injects. */
async function mount() {
  const ctx = new Context()
  const entries: SlotEntry[] = []
  const dictionaries = new Map<string, unknown>()
  const definitions: unknown[] = []
  const tabTypes: { id: string; kind: string; title: () => string }[] = []
  const closeHandlers: ((sessionId: SessionId, tab: { id: string }) => void)[] = []
  let params: unknown
  const openContent = vi.fn()
  const dispatchAction = vi.fn(() => Promise.resolve({ ok: true, value: { accepted: true, delivery: 'steered' } }))
  const unsubscribe = vi.fn()
  const form = {
    getSnapshot: () => ({ value: undefined }),
    subscribe: vi.fn(() => unsubscribe),
    set: vi.fn(() => Promise.resolve()),
  }
  const listListeners = new Set<() => void>()
  const retainCounts = new Map<SessionId, number>([[SESSION, 1], [OTHER_SESSION, 1]])
  await ctx.plugin(slotsPlugin(entries)).await()
  ctx.provide('sessions', {
    scopeOf: () => undefined,
    list: { subscribe: (listener: () => void) => { listListeners.add(listener); return () => { listListeners.delete(listener) } } },
    retainInfo: (id: SessionId) => ({ getSnapshot: () => ({ referenceCount: retainCounts.get(id) ?? 0 }) }),
  } as never)
  ctx.provide('remote', { a2ui: { dispatchAction } } as never)
  ctx.provide('remote.a2ui', { dispatchAction } as never)
  ctx.provide('locale', {
    bind: () => (key: string) => en[key as keyof typeof en] ?? key,
    register: (name: string, values: unknown) => {
      dictionaries.set(name, values)
      return () => { dictionaries.delete(name) }
    },
  } as never)
  // The Conversation registries bind a contribution to the caller's fiber through their tracker.
  const events = {
    register(this: { ctx: Context }, definition: unknown): () => void {
      const dispose = this.ctx.effect(() => {
        definitions.push(definition)
        return () => { definitions.pop() }
      }, 'fake uiConversation.events.register')
      return () => { void dispose() }
    },
  }
  const uiConversation = { events }
  Object.defineProperty(events, Service.tracker, { value: { property: 'ctx' } })
  Object.defineProperty(uiConversation, Service.tracker, { value: { property: 'ctx' } })
  ctx.provide('uiConversation', uiConversation as never)
  ctx.provide('uiSession', {} as never)
  ctx.provide('sidebarRight', {
    openContent,
    registerCloseHandler: (kind: string, handler: (sessionId: SessionId, tab: { id: string }) => void) => {
      expect(kind).toBe('a2ui')
      closeHandlers.push(handler)
      return () => { closeHandlers.pop() }
    },
    tabDomain: { occurrence: () => ({ navigation: { getSnapshot: () => ({ params }) } }) },
  } as never)
  ctx.provide('sidebarRightTabs', {
    register: (type: { id: string; kind: string; title: () => string }) => {
      tabTypes.push(type)
      return () => { tabTypes.pop() }
    },
  } as never)
  ctx.provide('configForms', { get: () => form } as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return {
    ctx,
    entries,
    dictionaries,
    definitions,
    tabTypes,
    closeHandlers,
    openContent,
    dispatchAction,
    form,
    unsubscribe,
    listListeners,
    retainCounts,
    setParams: (value: unknown): void => { params = value },
    fiber,
  }
}

describe('browser plugin', () => {
  it('registers the dictionaries, the surface Definition, and every presentation seat', async () => {
    const bench = await mount()
    expect(bench.dictionaries.get('a2ui')).toEqual({ zh, en, ja, es, fr, de, ru, pt })
    expect(bench.definitions).toEqual([a2uiSurfaceDefinition])
    expect(bench.entries.map(entry => [entry.name, entry.key, entry.id, entry.component])).toEqual([
      ['conversation.chat.node', 'a2ui-surface', undefined, A2UIChatNode],
      ['sidebar.right.pane.tab', '@deepseek-ai/dsh-client-ui-a2ui', undefined, A2UIWorkbenchTab],
      ['sidebar.right.pane.tab.title', '@deepseek-ai/dsh-client-ui-a2ui', undefined, A2UIWorkbenchTitle],
      ['conversation.chat.markdown.fence', 'a2ui', '@deepseek-ai/dsh-client-ui-a2ui/fence/a2ui', A2UIFenceLayer],
      ['settings.general.group.display.item', undefined, 'a2ui-presentation', PresentationModeRow],
    ])
    expect(bench.entries.every(entry => entry.locale === 'a2ui')).toBe(true)
    expect(bench.tabTypes).toHaveLength(1)
    expect(bench.tabTypes[0]).toMatchObject({ id: '@deepseek-ai/dsh-client-ui-a2ui', kind: 'a2ui' })
    expect(bench.tabTypes[0]?.title()).toBe('Interactive surface')
  })

  it('docks, returns, and dispatches through the Chat node face', async () => {
    const bench = await mount()
    const entry = bench.entries.find(one => one.name === 'conversation.chat.node')
    const store = entry?.store?.create()
    if (store === undefined || entry?.inject === undefined) throw new Error('the Chat node registration is missing')
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    const face = entry.inject(SESSION, store.actions) as A2UIChatNodeInjected

    face.dock(SURFACE, 'sidebar', 'Surface')
    expect(bench.openContent).toHaveBeenCalledWith('a2ui', { surfaceId: SURFACE, title: 'Surface' }, { key: 'surface-1', destination: 'sidebar' })
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('sidebar')
    face.returnToChat(SURFACE)
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('inline')

    store.actions.setPatches(key, 1, [{ path: '/a', value: 1 }])
    await expect(face.dispatch({ surfaceId: SURFACE, actionName: 'go', sourceComponentId: 'root' }, [{ path: '/a', value: 2 }]))
      .resolves.toBe('accepted')
    expect(bench.dispatchAction).toHaveBeenCalledWith(SESSION, {
      surfaceId: 'surface-1', actionName: 'go', sourceComponentId: 'root', dataPatches: [{ path: '/a', value: 2 }],
    })
    expect(store.getSnapshot().byKey[key]?.localPatches).toEqual([])
  })

  it('keeps inline docking when openContent throws and prunes disposed session stores', async () => {
    const bench = await mount()
    const entry = bench.entries.find(one => one.name === 'conversation.chat.node')
    const store = entry?.store?.create()
    if (store === undefined || entry?.inject === undefined) throw new Error('the Chat node registration is missing')
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    const face = entry.inject(SESSION, store.actions) as A2UIChatNodeInjected
    bench.openContent.mockImplementationOnce(() => { throw new Error('dock failed') })
    expect(() => { face.dock(SURFACE, 'sidebar', 'Surface') }).toThrow('dock failed')
    expect(store.getSnapshot().byKey[key]?.dockedLocation ?? 'inline').toBe('inline')

    // Prune closed session store references without touching live ones.
    const otherStore = entry?.store?.create()
    if (otherStore !== undefined) entry.inject(OTHER_SESSION, otherStore.actions)
    bench.retainCounts.set(SESSION, 0)
    bench.listListeners.forEach((listener) => { listener() })
    bench.setParams({ surfaceId: SURFACE })
    store.actions.setDockedLocation(key, 'sidebar')
    bench.closeHandlers[0]?.(SESSION, { id: 'tab-1' })
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('sidebar')
  })

  it('returns a surface to the chat through the Workbench face and the tab close handler', async () => {
    const bench = await mount()
    const entry = bench.entries.find(one => one.name === 'sidebar.right.pane.tab')
    const store = entry?.store?.create()
    if (store === undefined || entry?.inject === undefined) throw new Error('the Workbench tab registration is missing')
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    const face = entry.inject(SESSION, store.actions) as A2UITabInjected

    store.actions.setDockedLocation(key, 'sidebar')
    face.returnToChat(SURFACE)
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('inline')

    store.actions.setDockedLocation(key, 'sidebar')
    const close = bench.closeHandlers[0]
    if (close === undefined) throw new Error('the tab close handler was not registered')
    close(OTHER_SESSION, { id: 'tab-other' })
    bench.setParams({ surfaceId: SURFACE })
    close(OTHER_SESSION, { id: 'tab-other' })
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('sidebar')
    bench.setParams({ contentId: 'other' })
    close(SESSION, { id: 'tab-1' })
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('sidebar')
    bench.setParams(undefined)
    close(SESSION, { id: 'tab-1' })
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('sidebar')
    bench.setParams({ surfaceId: SURFACE })
    close(SESSION, { id: 'tab-1' })
    expect(store.getSnapshot().byKey[key]?.dockedLocation).toBe('inline')
  })

  it('shares the live presentation preference with the fence layer and the settings row', async () => {
    const bench = await mount()
    const fence = bench.entries.find(one => one.name === 'conversation.chat.markdown.fence')
    const row = bench.entries.find(one => one.name === 'settings.general.group.display.item')
    if (fence?.inject === undefined || row?.inject === undefined) throw new Error('a presentation seat is missing')
    const fenceFace = fence.inject(SESSION, {} as never) as A2UIFenceInjected
    const rowFace = row.inject(SESSION, {} as never) as PresentationModeRowInjected

    expect(fenceFace.hooks.presentationMode.getSnapshot()).toBe('standard')
    expect(rowFace.hooks.presentationMode).toBe(fenceFace.hooks.presentationMode)
    rowFace.setPresentationMode('simple')
    expect(rowFace.hooks.presentationMode.getSnapshot()).toBe('simple')
    expect(bench.form.set).toHaveBeenCalledWith('presentationMode', 'simple')
  })

  it('releases the policy, the close handler, and every registration with the plugin', async () => {
    const bench = await mount()
    await bench.fiber.dispose()
    expect(bench.unsubscribe).toHaveBeenCalledOnce()
    expect(bench.entries).toHaveLength(0)
    expect(bench.closeHandlers).toHaveLength(0)
    expect(bench.tabTypes).toHaveLength(0)
    expect(bench.dictionaries.size).toBe(0)
    expect(bench.definitions).toHaveLength(0)
  })
})

describe('host plugin', () => {
  it('configures the settings presentation only when the settings service is present', async () => {
    const withSettings = new Context()
    const configure = vi.fn(() => () => {})
    withSettings.provide('settings', { configure } as never)
    await withSettings.plugin({ apply: hostApply }).await()
    expect(configure).toHaveBeenCalledWith({ auto: false }, expect.anything())

    const withoutSettings = new Context()
    const fiber = withoutSettings.plugin({ apply: hostApply })
    await fiber.await()
    expect(withoutSettings.get('settings')).toBeUndefined()
    await fiber.dispose()
  })
})
