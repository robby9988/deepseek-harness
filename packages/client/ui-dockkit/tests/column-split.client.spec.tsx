// @vitest-environment jsdom
/**
 * The two-pane column split the grid layout draws: where its cells sit, how its
 * horizontal divider resizes, and what planning one asks of the engine.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { DockIntents } from '../src/client/contract/adapter.ts'
import type { LayoutState } from '../src/client/contract/types.ts'
import { DockLayout } from '../src/client/components/DockSurface.tsx'
import { applyOp } from '../src/client/engine/operations.ts'
import { planSplitPane, planFloatTab } from '../src/client/engine/planner.ts'
import { dockPaneIds, getNode, getPane } from '../src/client/engine/tree.ts'
import { seedTab, seededState, TEST_LABELS } from './fixtures.client.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

/** Every intent as a spy, so a spec can assert exactly which one fired. */
function spyIntents(): DockIntents & Record<keyof DockIntents, ReturnType<typeof vi.fn>> {
  return {
    focusTab: vi.fn(),
    focusPane: vi.fn(),
    splitPane: vi.fn(),
    addTab: vi.fn(),
    closeTab: vi.fn(),
    duplicateTab: vi.fn(),
    floatTab: vi.fn(),
    unfloatPane: vi.fn(),
    placeTab: vi.fn(),
    dropTab: vi.fn(),
    moveFloat: vi.fn(),
    resizeFloat: vi.fn(),
    resizeSplit: vi.fn(),
  } as DockIntents & Record<keyof DockIntents, ReturnType<typeof vi.fn>>
}

/** Apply a plan the way any embedder does, and return the resulting state. */
function applyAll(state: LayoutState, ops: ReturnType<typeof planSplitPane>): LayoutState {
  return ops.reduce((current, op) => applyOp(current, op).state, state)
}

/** An expanded surface whose single pane is split along the column axis. */
function columnState(): LayoutState {
  const { state, minter } = seededState()
  const expanded = applyOp(state, { type: 'setExpanded', expanded: true }).state
  return applyAll(expanded, planSplitPane(expanded, minter.next, undefined, seedTab, 'column'))
}

/** The same surface with one tab floated out of the upper pane. */
function columnStateWithFloat(): LayoutState {
  const { state, minter } = seededState()
  const expanded = applyOp(state, { type: 'setExpanded', expanded: true }).state
  const column = applyAll(expanded, planSplitPane(expanded, minter.next, undefined, seedTab, 'column'))
  const [first] = Object.values(column.tabs)
  if (first === undefined) throw new Error('expected a seeded tab')
  return applyAll(column, planFloatTab(column, minter.next, first.id).ops)
}

/** The pane cells the layout draws, in visual order. */
function cells(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-dockkit-host="dock"]')]
}

it('plans a row split by default and a column split when asked', () => {
  const { state, minter } = seededState()
  const row = planSplitPane(state, minter.next, undefined, seedTab)
  const column = planSplitPane(state, minter.next, undefined, seedTab, 'column')
  expect(row[0]).toMatchObject({ type: 'split', axis: 'row' })
  expect(column[0]).toMatchObject({ type: 'split', axis: 'column' })
})

it('stacks the two panes on one grid column and puts the divider between them', () => {
  const state = columnState()
  const root = getNode(state, state.rootId)
  if (root.kind !== 'split') throw new Error('expected a split')
  const { container } = render(
    <DockLayout state={state} canSplit={false} intents={spyIntents()} labels={TEST_LABELS} renderTab={() => null} />,
  )
  const layout = container.querySelector<HTMLElement>('[data-dockkit-axis="column"]')
  if (layout === null) throw new Error('expected a column layout')
  expect(layout.style.gridTemplateRows).toBe(`minmax(0, ${root.sizes[0]}fr) 0px minmax(0, ${root.sizes[1]}fr)`)
  expect(layout.style.gridTemplateColumns).toBe('minmax(0, 1fr)')
  expect(cells(container).map(cell => cell.style.gridRow)).toEqual(['1', '3'])
  expect(cells(container).map(cell => cell.style.gridColumn)).toEqual(['1', '1'])
  const divider = container.querySelector<HTMLElement>('[data-dockkit-divider]')
  if (divider === null) throw new Error('expected a divider')
  expect(divider.dataset.dockkitAxis).toBe('column')
  expect(divider.style.gridRow).toBe('2')
  expect(divider.style.gridColumn).toBe('1')
})

it('keeps a floating panel on the first track of a column split', () => {
  const state = columnStateWithFloat()
  const { container } = render(
    <DockLayout state={state} canSplit={false} intents={spyIntents()} labels={TEST_LABELS} renderTab={() => null} />,
  )
  const floating = container.querySelector<HTMLElement>('[data-dockkit-host="float"]')
  if (floating === null) throw new Error('expected a floating cell')
  expect(floating.style.gridRow).toBe('1')
  expect(floating.style.gridColumn).toBe('1')
})

it('resizes the column split along the vertical pointer axis', () => {
  const state = columnState()
  const root = getNode(state, state.rootId)
  if (root.kind !== 'split') throw new Error('expected a split')
  const intents = spyIntents()
  const { container } = render(
    <DockLayout state={state} canSplit={false} intents={intents} labels={TEST_LABELS} renderTab={() => null} />,
  )
  const divider = container.querySelector<HTMLElement>('[data-dockkit-divider]')
  const layout = divider?.parentElement ?? null
  if (divider === null || layout === null) throw new Error('expected a divider inside its layout')
  // The divider measures the box it splits, which is the layout grid it sits in.
  vi.spyOn(layout, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 420, 600))
  fireEvent.pointerDown(divider, { pointerId: 1, clientX: 100, clientY: 300, button: 0 })
  fireEvent.pointerMove(window, { pointerId: 1, clientX: 100, clientY: 360 })
  fireEvent.pointerUp(window, { pointerId: 1, clientX: 100, clientY: 360 })
  expect(intents.resizeSplit).toHaveBeenCalledWith(root.id, [0.6, 0.4])
})

it('folds the column split back into one pane when the lower pane merges away', () => {
  const state = columnState()
  const [upper, lower] = dockPaneIds(state)
  if (upper === undefined || lower === undefined) throw new Error('expected two docked panes')
  // Moving the lower pane's only tab up leaves it empty, which is what a merge
  // requires; the root then collapses to the surviving pane.
  const tabId = getPane(state, lower).tabs[0]
  if (tabId === undefined) throw new Error('expected a seeded tab')
  const moved = applyOp(state, { type: 'moveTab', tabId, toPaneId: upper, index: getPane(state, upper).tabs.length }).state
  const merged = applyOp(moved, { type: 'merge', paneId: lower }).state
  expect(getNode(merged, merged.rootId).kind).toBe('pane')
  expect(dockPaneIds(merged)).toHaveLength(1)
  expect(merged.tabs[tabId]).toBeDefined()
})
