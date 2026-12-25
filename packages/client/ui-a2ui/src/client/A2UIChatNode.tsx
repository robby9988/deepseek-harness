/** Keyed Chat renderer for one agent-authored interactive surface. */
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { A2UIDataPatch, A2UISurfaceId } from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { A2UIPresentationMode } from '../a2ui-settings.ts'
import type { A2UIDispatchOutcome, A2UIDispatchRequest } from './action-dispatcher.ts'
import { A2UISurfaceView } from './renderer/A2UISurfaceView.tsx'
import { a2uiSurfaceKey, liveA2UISurfaceLocal, type A2UISurfaceStore } from './surface-store.ts'
import css from './A2UIChatNode.module.css'

/** Registration-side face of the Chat node: docking, returning, and dispatch. */
export interface A2UIChatNodeInjected {
  /** Live presentation preference shared with the General settings row. */
  readonly hooks: { readonly presentationMode: HostObservable<A2UIPresentationMode> }
  /** Pop the surface out into the Right Workbench or a floating panel. */
  readonly dock: (surfaceId: A2UISurfaceId, destination: 'sidebar' | 'float', title: string) => void
  /** Bring a popped-out surface back to the Chat card. */
  readonly returnToChat: (surfaceId: A2UISurfaceId) => void
  /** Dispatch one named event action with the surface's uncommitted edits. */
  readonly dispatch: (
    request: A2UIDispatchRequest,
    patches: readonly A2UIDataPatch[],
  ) => Promise<A2UIDispatchOutcome>
}

/** Full props of the keyed Chat renderer. */
export type A2UIChatNodeProps =
  PropsRuntime<'conversation.chat.node', 'a2ui-surface'>
  & PropsLocale<'a2ui'>
  & PropsStore<A2UISurfaceStore>
  & InjectFace<A2UIChatNodeInjected>

/**
 * Render one surface inside the Chat transcript, or the compact strip that
 * stands in for it while the surface is docked elsewhere.
 * @param props - composed Chat node props.
 * @returns the surface card, or the docked strip.
 */
export function A2UIChatNode({
  node, sessionId, useStore, actions, t, usePresentationMode, dock, returnToChat, dispatch,
}: A2UIChatNodeProps) {
  const key = a2uiSurfaceKey(String(sessionId), String(node.data.surfaceId))
  const stored = useStore(state => state.byKey[key])
  const local = liveA2UISurfaceLocal(stored, node.data.revision)
  const presentationMode = usePresentationMode(value => value)
  const open = (destination: 'sidebar' | 'float'): void => {
    dock(node.data.surfaceId, destination, node.data.title)
  }
  if (local.dockedLocation !== 'inline') {
    return (
      <div className={css.strip} data-a2ui-docked={local.dockedLocation}>
        <span className={css.stripTitle}>{node.data.title}</span>
        <span className={css.stripNote}>
          {t(local.dockedLocation === 'float' ? 'docked.float' : 'docked.sidebar')}
        </span>
        <Button size="sm" variant="ghost" onClick={() => { returnToChat(node.data.surfaceId) }}>
          {t('action.returnToChat')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => { open('sidebar') }}>
          {t('action.openSidebar')}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => { open('float') }}>
          {t('action.openFloat')}
        </Button>
      </div>
    )
  }
  return (
    <A2UISurfaceView
      data={node.data}
      local={local}
      host="chat"
      presentationMode={presentationMode}
      t={t}
      onPatches={(next) => { actions.setPatches(key, node.data.revision, next) }}
      onDispatch={(request) => { void dispatch(request, local.localPatches) }}
      onDock={open}
      /* v8 ignore next -- the Chat card renders no return-to-chat control; only a docked strip does. */
      onReturnToChat={() => { returnToChat(node.data.surfaceId) }}
      onDismissError={() => { actions.setErrorMessage(key, null) }}
      onSimpleExpanded={(expanded) => { actions.setSimpleExpanded(key, expanded) }}
      onActiveTab={(componentId, tabKey) => { actions.setActiveTab(key, componentId, tabKey) }}
      onTableView={(componentId, view) => { actions.setTableView(key, componentId, view) }}
    />
  )
}
