/** Markdown fence layer rendering a settled ` ```a2ui ` block as a live preview. */
import { useId, useMemo } from 'react'
import type { ReactNode } from 'react'
import type {
  HocShare, HostObservable, InjectFace, PropsLocale, PropsRuntime, PropsStore, SlotMap,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { A2UIPresentationMode } from '../a2ui-settings.ts'
import { compileFenceSurface, FENCE_SURFACE_ID } from './fence.ts'
import { A2UISurfaceView } from './renderer/A2UISurfaceView.tsx'
import { a2uiSurfaceKey, liveA2UISurfaceLocal, type A2UISurfaceStore } from './surface-store.ts'

/** Registration-side face of the fence layer: the shared presentation preference. */
export interface A2UIFenceInjected {
  /** Live presentation preference shared with the General settings row. */
  readonly hooks: { readonly presentationMode: HostObservable<A2UIPresentationMode> }
}

/** Full props of the fence layer. */
export type A2UIFenceLayerProps =
  PropsRuntime<'conversation.chat.markdown.fence'>
  & HocShare<SlotMap['conversation.chat.markdown.fence']>
  & PropsLocale<'a2ui'>
  & PropsStore<A2UISurfaceStore>
  & InjectFace<A2UIFenceInjected>

/**
 * Render one `a2ui` fence. While the document streams, or when the body is not
 * a valid surface, the inner code block shows the source unchanged.
 * @param props - composed fence-layer props.
 * @returns the live preview, or the inner content.
 */
export function A2UIFenceLayer({
  code, streaming, children, sessionId, useStore, actions, t, usePresentationMode,
}: A2UIFenceLayerProps): ReactNode {
  const instance = useId()
  const surface = useMemo(
    () => streaming ? null : compileFenceSurface(code, t),
    [code, streaming, t],
  )
  const key = a2uiSurfaceKey(String(sessionId), `${FENCE_SURFACE_ID}${instance}`)
  const stored = useStore(state => state.byKey[key])
  const local = liveA2UISurfaceLocal(stored, surface?.revision ?? 0)
  const presentationMode = usePresentationMode(value => value)
  if (surface === null) return children
  return (
    <A2UISurfaceView
      data={surface}
      local={local}
      host="fence"
      presentationMode={presentationMode}
      t={t}
      onPatches={(next) => { actions.setPatches(key, surface.revision, next) }}
      onDispatch={() => { actions.setErrorMessage(key, t('error.fenceEvent')) }}
      /* v8 ignore next -- a fence preview renders no pop-out control. */
      onDock={() => {}}
      /* v8 ignore next -- a fence preview renders no return-to-chat control. */
      onReturnToChat={() => {}}
      onDismissError={() => { actions.setErrorMessage(key, null) }}
      onSimpleExpanded={(expanded) => { actions.setSimpleExpanded(key, expanded) }}
      onActiveTab={(componentId, tabKey) => { actions.setActiveTab(key, componentId, tabKey) }}
      onTableView={(componentId, view) => { actions.setTableView(key, componentId, view) }}
    />
  )
}
