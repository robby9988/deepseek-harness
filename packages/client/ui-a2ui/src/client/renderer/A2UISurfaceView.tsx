/**
 * Top-level shell of one rendered A2UI surface: title, lifecycle badge, host
 * chrome, the Simple presentation, the read-only Closed presentation, the
 * dismissible action notice, and the component tree itself.
 */
import { useMemo, useRef } from 'react'
import { Button, StateDot, Tag, useFocusFlowBorder, type StateDotState, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  applyA2UIDataPatches, evaluateChecks, evaluateDynamicValue, resolveScopedPointer,
  type A2UIDataPatch, type A2UIFlatComponent,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { A2UIPresentationMode } from '../../a2ui-settings.ts'
import type { A2UIDispatchRequest } from '../action-dispatcher.ts'
import type { A2UIChatNodeData } from '../conversation-node.ts'
import type { A2UISurfaceLocal, A2UITableView } from '../surface-store.ts'
import { A2UIComponentNode } from './ComponentRenderer.tsx'
import { isTruthy, propNumber, propText, type A2UIComponentIndex, type A2UIRenderContext } from './context.ts'
import css from './A2UISurfaceView.module.css'

/** Which presentation of the surface this shell is drawing. */
export type A2UISurfaceHost = 'chat' | 'workbench' | 'fence'

/** Everything the shell reads and writes. */
export interface A2UISurfaceViewProps {
  /** The folded surface this shell draws. */
  readonly data: A2UIChatNodeData
  /** The surface's shared local state. */
  readonly local: A2UISurfaceLocal
  /** Which presentation of the surface this shell is drawing. */
  readonly host: A2UISurfaceHost
  /** Global presentation preference. */
  readonly presentationMode: A2UIPresentationMode
  /** Dictionary seat of the `a2ui` namespace. */
  readonly t: TranslateNS<'a2ui'>
  /** Replace the surface's uncommitted edits. */
  readonly onPatches: (next: readonly A2UIDataPatch[]) => void
  /** Dispatch one named event action into the owning Session. */
  readonly onDispatch: (request: A2UIDispatchRequest) => void
  /** Pop the surface out into the Right Workbench or a floating panel. */
  readonly onDock: (destination: 'sidebar' | 'float') => void
  /** Bring a popped-out surface back to the Chat card. */
  readonly onReturnToChat: () => void
  /** Clear the actionable notice of the last failed dispatch. */
  readonly onDismissError: () => void
  /** Expand or collapse the Simple presentation for this surface. */
  readonly onSimpleExpanded: (expanded: boolean) => void
  /** Select one tab of one Tabs component. */
  readonly onActiveTab: (componentId: string, tabKey: string) => void
  /** Replace one Table component's local view state. */
  readonly onTableView: (componentId: string, view: A2UITableView) => void
}

/** Most key/value pairs the Simple presentation shows. */
const SUMMARY_LIMIT = 6

/** Dot state of one surface lifecycle status. */
function dotOf(status: A2UIChatNodeData['status']): StateDotState {
  switch (status) {
    case 'awaiting_action': return 'warning'
    case 'closed': return 'idle'
    default: return 'done'
  }
}

/** Badge tone of one surface lifecycle status. */
function toneOf(status: A2UIChatNodeData['status']): TagTone {
  switch (status) {
    case 'awaiting_action': return 'warning'
    case 'closed': return 'quiet'
    default: return 'info'
  }
}

/** Dictionary key of one surface lifecycle status. */
function statusKey(status: A2UIChatNodeData['status']): 'status.active' | 'status.awaiting' | 'status.closed' {
  switch (status) {
    case 'awaiting_action': return 'status.awaiting'
    case 'closed': return 'status.closed'
    default: return 'status.active'
  }
}

/** Scalar summary entries of the data model (flattening nested plain objects up to two levels). */
function summaryPairs(dataModel: Readonly<Record<string, JsonValue>>): readonly (readonly [string, string])[] {
  const pairs: (readonly [string, string])[] = []
  const collect = (record: Readonly<Record<string, JsonValue>>, prefix: string, depth: number): void => {
    for (const [key, value] of Object.entries(record)) {
      if (pairs.length >= SUMMARY_LIMIT) break
      const label = prefix === '' ? key : `${prefix}.${key}`
      if (value === null || typeof value !== 'object') {
        pairs.push([label, value === null ? '' : String(value)])
      } else if (!Array.isArray(value) && depth < 2) {
        collect(value, label, depth + 1)
      }
    }
  }
  collect(dataModel, '', 0)
  return pairs
}

/**
 * Check whether any component in the visible rendered tree fails an error-severity
 * check, evaluating `List` descendants against each visible item's scope prefix.
 * @param rootId - surface root component id.
 * @param byId - component lookup table.
 * @param dataModel - effective data model.
 * @returns true when at least one visible component has a failing error check.
 */
function hasVisibleError(
  rootId: string,
  byId: A2UIComponentIndex,
  dataModel: Readonly<Record<string, JsonValue>>,
  ctxTemplate: Pick<A2UIRenderContext, 'surfaceId' | 'disabled' | 'surfaceBlocked' | 'blocked' | 'patches' | 'activeTabs' | 'tableViews' | 't' | 'onPatches' | 'onDispatch' | 'onActiveTab' | 'onTableView'>,
): boolean {
  const active = new Set<string>()
  const visit = (id: string, scopePrefix: string | undefined): boolean => {
    const visitKey = `${scopePrefix ?? ''}:${id}`
    if (active.has(visitKey)) return false
    const component = byId.get(id)
    if (component === undefined) return false
    const options = scopePrefix === undefined ? {} : { scopePrefix }
    if (component.visible !== undefined
      && !isTruthy(evaluateDynamicValue(component.visible, dataModel, options))) {
      return false
    }
    if (evaluateChecks(component.checks, dataModel, options).some(failure => failure.severity === 'error')) {
      return true
    }
    active.add(visitKey)
    try {
      if (component.type === 'List') {
        const scopedCtx: A2UIRenderContext = { ...ctxTemplate, byId, dataModel, scopePrefix }
        const itemsPath = propText(component, 'itemsPath', scopedCtx)
        const pointer = itemsPath === undefined ? null : resolveScopedPointer(itemsPath, scopePrefix)
        const items = pointer === null ? undefined : evaluateDynamicValue({ path: pointer }, dataModel)
        const declared = propNumber(component, 'maxItems', scopedCtx) ?? 200
        const maxItems = Math.min(200, Math.max(1, Math.trunc(declared)))
        const list = Array.isArray(items) ? items.slice(0, maxItems) : []
        for (let index = 0; index < list.length; index += 1) {
          const itemScope = `${String(pointer)}/${String(index)}`
          for (const childId of component.children ?? []) {
            if (visit(childId, itemScope)) return true
          }
        }
        return false
      }
      for (const childId of component.children ?? []) {
        if (visit(childId, scopePrefix)) return true
      }
      return false
    } finally {
      active.delete(visitKey)
    }
  }
  return visit(rootId, undefined)
}

/**
 * Render one A2UI surface.
 * @param props - folded surface, shared local state, host chrome, and callbacks.
 * @returns the surface shell.
 */
export function A2UISurfaceView(props: A2UISurfaceViewProps) {
  const { data, local, host, presentationMode, t } = props
  const frame = useRef<HTMLElement>(null)
  useFocusFlowBorder(frame)

  const byId: A2UIComponentIndex = useMemo(
    () => new Map(data.components.map((component): [string, A2UIFlatComponent] => [component.id, component])),
    [data.components],
  )
  const dataModel = useMemo(() => {
    if (local.localPatches.length === 0) return data.dataModel
    const patched = applyA2UIDataPatches(data.dataModel, local.localPatches)
    return patched.ok ? patched.dataModel : data.dataModel
  }, [data.dataModel, local.localPatches])
  const closed = data.status === 'closed'
  const surfaceBlocked = useMemo(() => hasVisibleError(data.root, byId, dataModel, {
    surfaceId: data.surfaceId,
    disabled: closed,
    surfaceBlocked: false,
    blocked: false,
    patches: local.localPatches,
    activeTabs: local.activeTabs,
    tableViews: local.tableState,
    t,
    onPatches: props.onPatches,
    onDispatch: props.onDispatch,
    onActiveTab: props.onActiveTab,
    onTableView: props.onTableView,
  }), [
    data.root, byId, dataModel, data.surfaceId, closed, local.localPatches, local.activeTabs,
    local.tableState, t, props.onPatches, props.onDispatch, props.onActiveTab, props.onTableView,
  ])

  const simple = presentationMode === 'simple' && !local.simpleExpanded && data.status !== 'awaiting_action'
  const ctx: A2UIRenderContext = {
    byId,
    surfaceId: data.surfaceId,
    dataModel,
    scopePrefix: undefined,
    disabled: closed,
    dispatching: local.dispatching,
    surfaceBlocked,
    blocked: false,
    patches: local.localPatches,
    activeTabs: local.activeTabs,
    tableViews: local.tableState,
    t,
    onPatches: props.onPatches,
    onDispatch: props.onDispatch,
    onActiveTab: props.onActiveTab,
    onTableView: props.onTableView,
  }
  const pairs = simple ? summaryPairs(dataModel) : []

  return (
    <section
      ref={frame}
      className={css.root}
      data-a2ui-surface
      data-status={data.status}
      data-host={host}
    >
      <header className={css.header}>
        <span className={css.titleRow}>
          <StateDot state={dotOf(data.status)} />
          <span className={css.title} role="heading" aria-level={3}>{data.title}</span>
          <Tag tone={toneOf(data.status)}>{t(statusKey(data.status))}</Tag>
        </span>
        <span className={css.actions}>
          {local.dispatching && <span className={css.sending}>{t('action.sending')}</span>}
          {host === 'chat' && !closed && (
            <>
              <Button size="sm" variant="ghost" onClick={() => { props.onDock('sidebar') }}>
                {t('action.openSidebar')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { props.onDock('float') }}>
                {t('action.openFloat')}
              </Button>
            </>
          )}
          {host === 'workbench' && (
            <Button size="sm" variant="ghost" onClick={() => { props.onReturnToChat() }}>
              {t('action.returnToChat')}
            </Button>
          )}
          {simple && (
            <Button size="sm" variant="outline" onClick={() => { props.onSimpleExpanded(true) }}>
              {t('action.expand')}
            </Button>
          )}
          {presentationMode === 'simple' && local.simpleExpanded && data.status !== 'awaiting_action' && (
            <Button size="sm" variant="ghost" onClick={() => { props.onSimpleExpanded(false) }}>
              {t('action.collapse')}
            </Button>
          )}
        </span>
      </header>
      {local.errorMessage !== null && (
        <p className={css.notice} role="status">
          <span>{local.errorMessage}</span>
          <Button size="sm" variant="ghost" onClick={() => { props.onDismissError() }}>
            {t('action.dismiss')}
          </Button>
        </p>
      )}
      {simple
        ? (
          <dl className={css.summary}>
            {pairs.map(([key, value]) => (
              <div key={key} className={css.summaryRow}>
                <dt className={css.summaryKey}>{key}</dt>
                <dd className={css.summaryValue}>{value}</dd>
              </div>
            ))}
          </dl>
        )
        : (
          <div className={css.body}>
            <A2UIComponentNode id={data.root} ctx={ctx} />
          </div>
        )}
    </section>
  )
}
