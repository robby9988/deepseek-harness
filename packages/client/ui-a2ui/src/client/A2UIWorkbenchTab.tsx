/** Right Workbench tab body and chip title for one docked interactive surface. */
import type { ReactNode } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { A2UIProjectedSurface } from '@deepseek-ai/dsh-api-remotes/client'
import type { SidebarRightNavigationParams } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { A2UIDataPatch, A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { A2UIPresentationMode } from '../a2ui-settings.ts'
import type { A2UIDispatchOutcome, A2UIDispatchRequest } from './action-dispatcher.ts'
import type { A2UIChatNodeData } from './conversation-node.ts'
import { A2UISurfaceView } from './renderer/A2UISurfaceView.tsx'
import { a2uiSurfaceKey, liveA2UISurfaceLocal, type A2UISurfaceStore } from './surface-store.ts'
import css from './A2UIWorkbenchTab.module.css'

/** Registration-side face of the Workbench tab: returning and dispatch. */
export interface A2UITabInjected {
  /** Live presentation preference shared with the General settings row. */
  readonly hooks: { readonly presentationMode: HostObservable<A2UIPresentationMode> }
  /** Bring a popped-out surface back to the Chat card. */
  readonly returnToChat: (surfaceId: A2UISurfaceId) => void
  /** Dispatch one named event action with the surface's uncommitted edits. */
  readonly dispatch: (
    request: A2UIDispatchRequest,
    patches: readonly A2UIDataPatch[],
  ) => Promise<A2UIDispatchOutcome>
}

/** Full props of the Workbench tab body. */
export type A2UIWorkbenchTabProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'a2ui'>
  & PropsStore<A2UISurfaceStore>
  & InjectFace<A2UITabInjected>

/** Full props of the Workbench tab title. */
export type A2UIWorkbenchTitleProps =
  PropsRuntime<'sidebar.right.pane.tab.title'>
  & PropsLocale<'a2ui'>

/** The surface identity one tab's navigation parameters carry. */
interface A2UITabParams {
  /** Surface the tab draws. */
  readonly surfaceId: A2UISurfaceId
  /** Optional title the opener captured. */
  readonly title?: string
}

/**
 * Narrow one tab's navigation parameters to this plugin's own.
 * @param params - parameters the opener delivered.
 * @returns the A2UI parameters, or undefined when the tab carries none.
 */
function a2uiParamsOf(params: SidebarRightNavigationParams): A2UITabParams | undefined {
  if (params === undefined || !('surfaceId' in params)) return undefined
  return params
}

/**
 * Project one retained surface onto the folded Chat payload.
 * @param surface - surface the Session projection retains.
 * @returns the payload the surface view renders.
 */
function nodeDataOf(surface: A2UIProjectedSurface): A2UIChatNodeData {
  return {
    surfaceId: surface.surfaceId,
    catalogId: surface.catalogId,
    title: surface.title,
    placement: surface.placement,
    root: surface.root,
    components: surface.components,
    dataModel: surface.dataModel,
    status: surface.status,
    revision: surface.revision,
    lastAction: surface.lastAction ?? null,
  }
}

/**
 * Render one docked surface in the Right Workbench.
 * @param props - composed tab props.
 * @returns the surface, or a notice when the Session no longer retains it.
 */
export function A2UIWorkbenchTab({
  sessionId, useTabInfo, useProjection, useStore, actions, t,
  usePresentationMode, returnToChat, dispatch,
}: A2UIWorkbenchTabProps) {
  const { tab } = useTabInfo()
  const params = a2uiParamsOf(tab.navigation.params)
  const projection = useProjection('a2uiSurfaces')
  const projected = params === undefined
    ? undefined
    : projection?.surfaces.find(surface => surface.surfaceId === params.surfaceId)
  const key = a2uiSurfaceKey(String(sessionId), String(params?.surfaceId))
  const stored = useStore(state => state.byKey[key])
  const local = liveA2UISurfaceLocal(stored, projected?.revision ?? 0)
  const presentationMode = usePresentationMode(value => value)
  if (params === undefined || projected === undefined) {
    return <p className={css.missing}>{t('error.notFound')}</p>
  }
  const data = nodeDataOf(projected)
  return (
    <A2UISurfaceView
      data={data}
      local={local}
      host="workbench"
      presentationMode={presentationMode}
      t={t}
      onPatches={(next) => { actions.setPatches(key, data.revision, next) }}
      onDispatch={(request) => { void dispatch(request, local.localPatches) }}
      /* v8 ignore next -- the Workbench tab renders no pop-out control; only the Chat card does. */
      onDock={() => {}}
      onReturnToChat={() => { returnToChat(params.surfaceId); tab.actions.close() }}
      onDismissError={() => { actions.setErrorMessage(key, null) }}
      onSimpleExpanded={(expanded) => { actions.setSimpleExpanded(key, expanded) }}
      onActiveTab={(componentId, tabKey) => { actions.setActiveTab(key, componentId, tabKey) }}
      onTableView={(componentId, view) => { actions.setTableView(key, componentId, view) }}
    />
  )
}

/**
 * Render the docked surface's chip title.
 * @param props - composed tab-title props.
 * @returns the title the opener captured, or the localized fallback.
 */
export function A2UIWorkbenchTitle({ useTabInfo, t }: A2UIWorkbenchTitleProps): ReactNode {
  const { tab } = useTabInfo()
  const params = a2uiParamsOf(tab.navigation.params)
  return <>{params?.title ?? t('tab.title')}</>
}
