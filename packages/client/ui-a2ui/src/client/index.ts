/**
 * A2UI surface plugin, browser half: the `a2ui-surface` Conversation Node and
 * its keyed Chat renderer, the Right Workbench tab type, the ` ```a2ui `
 * Markdown fence layer, and the General settings row. Every presentation of one
 * surface shares one declared store, so local edits and docking state agree
 * across the Chat card, the Workbench tab, and a floating panel.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the Session Controller service used for projected surface state.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the Chat node slot and its keyed data map.
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
// Type-only: pulls the Conversation service and its event registry.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the renderer-owned slots service.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the Session standard seats.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: pulls the settings configuration-form service.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls ctx.sidebarRight and ctx.sidebarRightTabs.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { A2UIDataPatch, A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import { A2UI_SETTINGS_NAMESPACE, type A2UISettings } from '../a2ui-settings.ts'
import { A2UIChatNode, type A2UIChatNodeInjected } from './A2UIChatNode.tsx'
import { A2UIFenceLayer, type A2UIFenceInjected } from './A2UIFenceLayer.tsx'
import { A2UIWorkbenchTab, A2UIWorkbenchTitle, type A2UITabInjected } from './A2UIWorkbenchTab.tsx'
import {
  createA2UIActionDispatcher, type A2UIDispatchOutcome, type A2UIDispatchRequest,
} from './action-dispatcher.ts'
import { a2uiSurfaceDefinition } from './conversation-node.ts'
import { en, ja, es, fr, de, ru, pt, zh, type A2UIKey } from './locales.ts'
import { PresentationModeRow, type PresentationModeRowInjected } from './PresentationModeRow.tsx'
import { A2UIPresentationPolicy } from './presentation-policy.ts'
import { a2uiSurfaceKey, createA2UISurfaceStore, type A2UISurfaceStore } from './surface-store.ts'

export { createA2UISurfaceStore } from './surface-store.ts'
export type {
  A2UIDockedLocation, A2UISurfaceLocal, A2UISurfaceStore, A2UITableView,
} from './surface-store.ts'
export type { A2UIChatNodeData } from './conversation-node.ts'
export type { A2UIChatNodeInjected, A2UIChatNodeProps } from './A2UIChatNode.tsx'
export type { A2UITabInjected, A2UIWorkbenchTabProps, A2UIWorkbenchTitleProps } from './A2UIWorkbenchTab.tsx'
export type { A2UIFenceInjected, A2UIFenceLayerProps } from './A2UIFenceLayer.tsx'
export type { PresentationModeRowInjected, PresentationModeRowProps } from './PresentationModeRow.tsx'
export type { A2UIDispatchOutcome, A2UIDispatchRequest } from './action-dispatcher.ts'
export type { A2UISurfaceHost, A2UISurfaceViewProps } from './renderer/A2UISurfaceView.tsx'
export type { A2UIKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Interactive surface chrome, component fallbacks, and settings copy. */
    a2ui: A2UIKey
  }
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** One docked interactive surface. */
    a2ui: { readonly surfaceId: A2UISurfaceId; readonly title?: string }
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'a2ui'

/** Implementation identity of the Right Workbench tab type. */
const TAB_ID = '@deepseek-ai/dsh-client-ui-a2ui'

/** Required services: slots, Sessions, the A2UI Remote, copy, conversation nodes, the sidebar, and settings forms. */
export const inject = [
  'slots', 'sessions', 'remote', 'remote.a2ui', 'locale', 'uiConversation', 'uiSession',
  'sidebarRight', 'sidebarRightTabs', 'configForms',
]

/**
 * Client plugin body: register the dictionaries, the surface Definition, the
 * four presentation seats, and the presentation preference.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-a2ui: dictionaries')
  ctx.uiConversation.events.register(a2uiSurfaceDefinition)
  const t = ctx.locale.bind(NS)
  const surfaceStore = createA2UISurfaceStore()
  const policy = new A2UIPresentationPolicy(ctx.configForms.get<A2UISettings>(A2UI_SETTINGS_NAMESPACE))
  ctx.effect(() => () => { policy.dispose() }, 'ui-a2ui: presentation policy')
  /** Baked actions of each Session's store instance, so the tab close handler can return a surface inline. */
  const sessionStores = new Map<SessionId, BoundActions<A2UISurfaceStore>>()
  ctx.effect(() => () => { sessionStores.clear() }, 'ui-a2ui: session store actions')
  ctx.effect(() => ctx.sessions.list.subscribe(() => {
    for (const id of [...sessionStores.keys()]) {
      if (ctx.sessions.retainInfo(id).getSnapshot().referenceCount === 0) {
        sessionStores.delete(id)
      }
    }
  }), 'ui-a2ui: prune session stores')

  const dispatchFor = (sessionId: SessionId, actions: BoundActions<A2UISurfaceStore>) => {
    const dispatch = createA2UIActionDispatcher({
      send: (target, input) => ctx.remote.a2ui.dispatchAction(target, input),
      actions,
      messages: {
        notFound: t('error.notFound'),
        closed: t('error.closed'),
        failed: t('error.failed'),
        invalidPatches: t('error.invalidPatches'),
        unauthorized: t('error.unauthorized'),
      },
    })
    return (
      request: A2UIDispatchRequest,
      patches: readonly A2UIDataPatch[],
    ): Promise<A2UIDispatchOutcome> => dispatch(sessionId, request, patches)
  }

  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'a2ui-surface',
    locale: NS,
    store: surfaceStore,
    inject: (sessionId: SessionId, actions: BoundActions<A2UISurfaceStore>): A2UIChatNodeInjected => {
      sessionStores.set(sessionId, actions)
      return {
        hooks: { presentationMode: policy.mode },
        dock: (surfaceId, destination, title) => {
          ctx.sidebarRight.openContent('a2ui', { surfaceId, title }, { key: String(surfaceId), destination })
          actions.setDockedLocation(a2uiSurfaceKey(String(sessionId), String(surfaceId)), destination)
        },
        returnToChat: (surfaceId) => {
          actions.setDockedLocation(a2uiSurfaceKey(String(sessionId), String(surfaceId)), 'inline')
        },
        dispatch: dispatchFor(sessionId, actions),
      }
    },
  }, A2UIChatNode))

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID, kind: 'a2ui', multiple: true, priority: 'builtin', title: () => t('tab.title'),
  }), 'ui-a2ui: sidebar type')

  ctx.effect(() => ctx.sidebarRight.registerCloseHandler('a2ui', (sessionId, tab) => {
    const params = ctx.sidebarRight.tabDomain.occurrence(sessionId, { id: tab.id }).navigation.getSnapshot().params
    if (params === undefined || !('surfaceId' in params)) return
    sessionStores.get(sessionId)
      ?.setDockedLocation(a2uiSurfaceKey(String(sessionId), String(params.surfaceId)), 'inline')
  }), 'ui-a2ui: sidebar close')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: TAB_ID,
    locale: NS,
    store: surfaceStore,
    inject: (sessionId: SessionId, actions: BoundActions<A2UISurfaceStore>): A2UITabInjected => {
      sessionStores.set(sessionId, actions)
      return {
        hooks: { presentationMode: policy.mode },
        returnToChat: (surfaceId) => {
          actions.setDockedLocation(a2uiSurfaceKey(String(sessionId), String(surfaceId)), 'inline')
        },
        dispatch: dispatchFor(sessionId, actions),
      }
    },
  }, A2UIWorkbenchTab)), 'ui-a2ui: sidebar body')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS },
    A2UIWorkbenchTitle,
  )), 'ui-a2ui: sidebar title')

  ctx.slots.inject('conversation.chat.markdown.fence', () => ctx.slots.register({
    name: 'conversation.chat.markdown.fence',
    key: 'a2ui',
    id: `${TAB_ID}/fence/a2ui`,
    locale: NS,
    store: surfaceStore,
    inject: (): A2UIFenceInjected => ({ hooks: { presentationMode: policy.mode } }),
  }, A2UIFenceLayer))

  ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
    name: 'settings.general.group.display.item',
    id: 'a2ui-presentation',
    order: 40,
    locale: NS,
    inject: (): PresentationModeRowInjected => ({
      hooks: { presentationMode: policy.mode },
      setPresentationMode: (mode) => { policy.setMode(mode) },
    }),
  }, PresentationModeRow))
}
