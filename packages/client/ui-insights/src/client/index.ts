/** Browser Session Insights: Context, Performance, Fleet, and local navigation shortcuts. */

import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionBinding, SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the 'conversation.view' SlotMap row and target registry types.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: ctx.slots on the client root context.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the standard Session props the slot component receives.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: optional Remote, access, command, layout, sidebar, and Workspace services.
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
import type { LoadOlderResult, StatsSnapshot } from './performance/stats-contract.ts'
import { registerStatsDefinitions } from './performance/stats-definition.ts'
import { createStatsPreferences } from './performance/stats-preferences.ts'
import { EMPTY_STATS_SNAPSHOT, registerStatsConversationView } from './performance/stats-snapshot-builder.ts'
import type { StatsViewInjected } from './performance/StatsView.tsx'
import { InsightsView, type InsightsViewInjected } from './InsightsView.tsx'
import { ContextAction, type ContextActionInjected } from './ContextAction.tsx'
import { InsightsPanelIcon } from './dashboard/InsightsPanelIcon.tsx'
import { UsageDashboardPage, type UsageDashboardInjected } from './dashboard/UsageDashboardPage.tsx'
import { serializeOverrides } from './dashboard/chart-math.ts'
import { unwrapRemoteResult } from './use-insights-resource.ts'

export type { StatsKey } from './locales.ts'
export type { StatsCall, StatsSnapshot, StatsStepMetrics, StatsTurnMetrics } from './performance/stats-contract.ts'

/** The id shared by the sidebar Usage Insights entry and the main panel it opens. */
export const PANEL_ID = 'insights' as MainPanelId

/** Required services: the conversation slot and view registries, Session paging, and the locale service. */
export const inject = ['slots', 'sessions', 'uiConversation', 'locale']


/** Resolve once the Session window has opened or failed, or the caller cancels. */
async function whenOpened(session: SessionFace, signal: AbortSignal): Promise<void> {
  const settled = (): boolean => {
    const state = session.getSnapshot().openState
    return state === 'open' || state === 'error'
  }
  if (settled() || signal.aborted) return
  await new Promise<void>((resolve) => {
    const subscription: { cleanup?: () => void } = {}
    const stop = (): void => {
      signal.removeEventListener('abort', stop)
      subscription.cleanup?.()
      resolve()
    }
    subscription.cleanup = session.subscribe(() => {
      if (settled()) stop()
    })
    signal.addEventListener('abort', stop, { once: true })
    if (settled() || signal.aborted) stop()
  })
}

/** Snapshot hook name; `InjectFace` turns it into the component's `useStats` prop. */
const HOOK = 'stats'
/** Preference hook name; the view's `usePreferences` prop. */
const PREFERENCES_HOOK = 'preferences'

/** Error raised when a lazily resolved Remote service is unavailable at invocation time. */
function unavailableRemoteError(service: string): Error {
  return Object.assign(new Error(`ui-insights: ${service} is unavailable`), { code: 'insights/unavailable' })
}

/**
 * Client plugin body: register the locale dictionaries, the event Definitions,
 * the view target, and the tab itself. Every registration rides the caller's
 * fiber effect, so unloading the plugin removes the tab with it.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  // Per-plugin-instance source cache; unloading the plugin drops the map with it.
  const sources = new WeakMap<SessionBinding, ObservableSnapshot<StatsSnapshot>>()
  // One page request per Session binding; Chat/Trajectory may still own the
  // Session's in-flight page, which loadOlder observes through loadingOlder.
  const pages = new WeakMap<SessionBinding, Promise<LoadOlderResult>>()
  // Browser-wide table preferences: one handle for every Session and every
  // remount of the tab, persisted under a storage key that outlives both.
  const preferences = createStatsPreferences()
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, de, es, fr, pt, ru }), 'ui-insights: dictionaries')
  // Registration-time text (the tab label) reads through the bound translate as
  // a thunk, so it follows the active locale without re-registration.
  const t = ctx.locale.bind(NS)
  registerStatsDefinitions(ctx)
  registerStatsConversationView(ctx)
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'insights',
    order: 40,
    locale: NS,
    label: () => t('view.insights'),
    inject: (sessionId: SessionId): StatsViewInjected & InsightsViewInjected => {
      const workspace = ctx.get('uiWorkspace')
      const binding = ctx.sessions.binding(sessionId)
      const session = binding?.session
      if (binding === undefined || session === undefined) {
        throw new Error(`ui-insights: session "${sessionId}" is unavailable`)
      }
      const target = ctx.uiConversation.binding(sessionId).target('insights')
      const lifecycle = new AbortController()
      let source = sources.get(binding)
      if (source === undefined) {
        source = {
          getSnapshot: () => target.getSnapshot() ?? EMPTY_STATS_SNAPSHOT,
          subscribe: listener => target.subscribe(listener),
        }
        sources.set(binding, source)
      }
      return {
        hooks: { [HOOK]: source, [PREFERENCES_HOOK]: preferences },
        setPreferences: (patch) => { preferences.update((draft) => { Object.assign(draft, patch) }) },
        cancel: () => { lifecycle.abort() },
        loadOlder: (): Promise<LoadOlderResult> => {
          const pending = pages.get(binding)
          if (pending !== undefined) return pending
          const task = (async (): Promise<LoadOlderResult> => {
            // A view can mount before the Session finishes opening; paging before
            // that is a no-op, so wait for open unless the view is gone.
            await whenOpened(session, lifecycle.signal)
            if (lifecycle.signal.aborted) return 'retry'
            // A page prepared for an earlier gesture and never published would
            // keep the Session busy forever: publish it first so this request
            // starts from a settled window.
            if (session.getSnapshot().historyLoadStatus === 'pendingConsumption') session.consumeOlder()
            if (session.getSnapshot().loadingOlder) return 'retry'
            // The page is prepared but stays unpublished until the view can place
            // it; publishing first would render rows above the reading line.
            await session.loadOlder({ deferConsumption: true })
            const after = session.getSnapshot()
            // Nothing was prepared (a busy or invalidated page): keep the gesture.
            if (after.historyLoadStatus !== 'pendingConsumption') return 'retry'
            // Exhaustion comes from the Session, not from this page's own growth.
            return after.hasMore ? 'prepared' : 'exhausted'
          })()
          const promise = task.finally(() => { pages.delete(binding) })
          pages.set(binding, promise)
          return promise
        },
        // Publish the prepared page in the commit that can keep the reading line.
        consumeOlder: () => session.consumeOlder(),
        // The shared Conversation cache reads the durable bytes once per Session
        // and owns the resulting browser URL until its binding is released.
        loadImage: (attachment: ImageAttachmentRef) => ctx.uiConversation.imageUrl(sessionId, attachment),
        loadContext: (target, signal) => {
          const insights = ctx.get('remote.insights') as Context['remote']['insights'] | undefined
          if (insights === undefined) return Promise.reject(unavailableRemoteError('remote.insights'))
          return unwrapRemoteResult(insights.inspectContext(target, undefined, signal))
        },
        loadFleet: (target, signal) => {
          const insights = ctx.get('remote.insights') as Context['remote']['insights'] | undefined
          if (insights === undefined) return Promise.reject(unavailableRemoteError('remote.insights'))
          return unwrapRemoteResult(insights.getFleet(target, signal))
        },
        openSession: workspace === undefined ? undefined : (target) => {
          ctx.get('uiWorkspace')?.openSession(target)
        },
      }
    },
  }, InsightsView))

  ctx.slots.inject('conversation.context.actions', () => ctx.slots.register({
    name: 'conversation.context.actions',
    id: 'open-context-insights',
    order: 0,
    locale: NS,
    inject: (sessionId: SessionId): ContextActionInjected => ({
      open: () => { ctx.uiConversation.openView(sessionId, 'insights', { kind: 'insights-tab', tab: 'context' }) },
    }),
  }, ContextAction))

  ctx.inject(['commandUi'], (scope) => {
    const translate = scope.locale.bind(NS)
    scope.effect(() => scope.commandUi.register({
      name: 'context',
      label: () => translate('command.context.label'),
      description: () => translate('command.context.description'),
      available: session => scope.sessions.binding(session.sessionId) !== undefined,
      ui: {
        kind: 'action',
        run: (session) => {
          scope.get('layout')?.selectPanel(null)
          scope.uiConversation.openView(session.sessionId, 'insights', { kind: 'insights-tab', tab: 'context' })
        },
      },
    }), 'ui-insights: /context command')
  })

  ctx.inject(['remote', 'remote.insights', 'remoteAccess', 'layout'], (scope) => {
    const translate = scope.locale.bind(NS)
    scope.remoteAccess.whenAccess('insights/getOverview', function* () {
      yield scope.slots.inject('main', () => scope.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: (): UsageDashboardInjected => {
          const hasSettings = scope.get('remote.settings') !== undefined
          const hasWorkspace = scope.get('uiWorkspace') !== undefined
          const requireInsights = (): Context['remote']['insights'] => {
            const insights = scope.get('remote.insights') as Context['remote']['insights'] | undefined
            if (insights === undefined) throw unavailableRemoteError('remote.insights')
            return insights
          }
          return {
            loadOverview: (request, signal) => {
              const insights = scope.get('remote.insights') as Context['remote']['insights'] | undefined
              if (insights === undefined) return Promise.reject(unavailableRemoteError('remote.insights'))
              return unwrapRemoteResult(insights.getOverview(request, signal))
            },
            loadDaySessions: (request, signal) => {
              const insights = scope.get('remote.insights') as Context['remote']['insights'] | undefined
              if (insights === undefined) return Promise.reject(unavailableRemoteError('remote.insights'))
              return unwrapRemoteResult(insights.getDaySessions(request, signal))
            },
            loadPricingCatalog: async options => unwrapRemoteResult(requireInsights().listPricingCatalog(options)),
            savePricingOverrides: !hasSettings ? undefined : async (overrides) => {
              const settings = scope.get('remote.settings') as Context['remote']['settings'] | undefined
              if (settings === undefined) throw unavailableRemoteError('remote.settings')
              await unwrapRemoteResult(
                settings.update('session-insights', { pricingOverrides: serializeOverrides(overrides) }, undefined),
              )
            },
            openSession: !hasWorkspace ? undefined : (target) => {
              const currentWorkspace = scope.get('uiWorkspace')
              if (currentWorkspace === undefined) return
              scope.layout.selectPanel(null)
              currentWorkspace.openSession(target)
              scope.uiConversation.openView(target, 'insights', { kind: 'insights-tab', tab: 'context' })
            },
          }
        },
      }, UsageDashboardPage))
      yield scope.slots.inject('sidebar.panellist', () => scope.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        label: () => translate('panel.usage'),
        locale: NS,
      }, InsightsPanelIcon))
    })
  })
}
