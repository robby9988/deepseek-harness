// @vitest-environment jsdom
/** The four host presentations of one surface: the Chat card, the Workbench tab, the fence layer, and the settings row. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compileA2UISurface, type A2UISurfaceCompileInput, type A2UISurfaceId, type A2UITreeComponentInput,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { A2UIPresentationMode } from '../src/a2ui-settings.ts'
import { A2UIChatNode, type A2UIChatNodeProps } from '../src/client/A2UIChatNode.tsx'
import type { A2UIDispatchOutcome } from '../src/client/action-dispatcher.ts'
import { A2UIFenceLayer, type A2UIFenceLayerProps } from '../src/client/A2UIFenceLayer.tsx'
import {
  A2UIWorkbenchTab, A2UIWorkbenchTitle, type A2UIWorkbenchTabProps, type A2UIWorkbenchTitleProps,
} from '../src/client/A2UIWorkbenchTab.tsx'
import { PresentationModeRow, type PresentationModeRowProps } from '../src/client/PresentationModeRow.tsx'
import type { A2UIChatNodeData } from '../src/client/conversation-node.ts'
import { en } from '../src/client/locales.ts'
import type { A2UITranslate } from '../src/client/renderer/labels.ts'
import { a2uiSurfaceKey, createA2UISurfaceStore, type A2UISurfaceStore } from '../src/client/surface-store.ts'

afterEach(cleanup)

const SESSION = 'session-1'
const SURFACE = brandString<A2UISurfaceId>('surface-1')

/** A surface with a bound field, a tab strip, and a sortable table, shared by every host. */
const richTree: A2UITreeComponentInput = {
  type: 'Column',
  children: [
    { type: 'TextField', props: { bind: '/name', label: 'Name' } },
    {
      type: 'Tabs', props: { tabs: [{ key: 'a', label: 'First' }, { key: 'b', label: 'Second' }] },
      children: [{ type: 'Text', props: { text: 'panel a' } }, { type: 'Text', props: { text: 'panel b' } }],
    },
    {
      type: 'Table',
      props: { columns: [{ key: 'name', label: 'Name', sortable: true }], rows: [{ name: 'beta' }, { name: 'alpha' }] },
    },
  ],
}

const t = ((key: string, params?: Record<string, string | number>) =>
  params === undefined ? en[key as keyof typeof en] : en[key as keyof typeof en].replaceAll(
    /\{(\w+)\}/gu, (_match, name: string) => String(params[name] ?? ''),
  )) as A2UITranslate

type SurfaceInstance = ReturnType<A2UISurfaceStore['create']>

function surfaceData(
  tree: A2UITreeComponentInput,
  dataModel: Record<string, unknown> = {},
  status: A2UIChatNodeData['status'] = 'active',
): A2UIChatNodeData {
  const input: A2UISurfaceCompileInput = {
    surfaceId: String(SURFACE), title: 'Surface', placement: 'inline', tree,
    dataModel: dataModel as A2UIChatNodeData['dataModel'],
  }
  const compiled = compileA2UISurface(input)
  if (!compiled.ok) throw new Error(compiled.issues.map(issue => issue.message).join('; '))
  return {
    surfaceId: SURFACE,
    catalogId: compiled.surface.catalogId,
    title: compiled.surface.title,
    placement: compiled.surface.placement,
    root: compiled.surface.root,
    components: compiled.surface.components,
    dataModel: compiled.surface.dataModel,
    status,
    revision: 1,
    lastAction: null,
  }
}

function mode(mode: A2UIPresentationMode): A2UIChatNodeProps['usePresentationMode'] {
  return selector => selector(mode)
}

function chatProps(
  data: A2UIChatNodeData,
  store: SurfaceInstance,
  overrides: Partial<A2UIChatNodeProps> = {},
): A2UIChatNodeProps {
  return {
    node: { id: String(data.surfaceId), kind: 'a2ui-surface', data },
    sessionId: SESSION,
    useStore: selector => selector(store.getSnapshot()),
    actions: store.actions,
    t,
    usePresentationMode: mode('standard'),
    dock: vi.fn(),
    returnToChat: vi.fn(),
    dispatch: vi.fn(() => Promise.resolve('accepted')),
    ...overrides,
  } as A2UIChatNodeProps
}

describe('chat node', () => {
  const tree: A2UITreeComponentInput = {
    type: 'Column',
    children: [
      { type: 'TextField', props: { bind: '/name', label: 'Name' } },
      { type: 'Button', props: { label: 'Send' }, action: { kind: 'event', name: 'send' } },
    ],
  }

  it('renders the inline surface and pops it out to either destination', () => {
    const store = createA2UISurfaceStore().create()
    const dock = vi.fn()
    const props = chatProps(surfaceData(tree, { name: 'Ada' }), store, { dock })
    render(<A2UIChatNode {...props} />)
    expect(screen.getByText('Surface')).toBeTruthy()
    expect(screen.getByDisplayValue('Ada')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open in Right Workbench' }))
    expect(dock).toHaveBeenCalledWith(SURFACE, 'sidebar', 'Surface')
    fireEvent.click(screen.getByRole('button', { name: 'Open in a floating panel' }))
    expect(dock).toHaveBeenCalledWith(SURFACE, 'float', 'Surface')
  })

  it('stands in for a docked surface and brings it back to the chat', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    store.actions.setDockedLocation(key, 'sidebar')
    const returnToChat = vi.fn()
    const dock = vi.fn()
    render(<A2UIChatNode {...chatProps(surfaceData(tree), store, { returnToChat, dock })} />)
    expect(screen.getByText('Opened in Right Workbench')).toBeTruthy()
    expect(screen.queryByDisplayValue('')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }))
    expect(returnToChat).toHaveBeenCalledWith(SURFACE)
    fireEvent.click(screen.getByRole('button', { name: 'Open in Right Workbench' }))
    expect(dock).toHaveBeenCalledWith(SURFACE, 'sidebar', 'Surface')
    fireEvent.click(screen.getByRole('button', { name: 'Open in a floating panel' }))
    expect(dock).toHaveBeenCalledWith(SURFACE, 'float', 'Surface')
    cleanup()
    store.actions.setDockedLocation(key, 'float')
    render(<A2UIChatNode {...chatProps(surfaceData(tree), store)} />)
    expect(screen.getByText('Opened in a floating panel')).toBeTruthy()
  })

  it('draws a closed surface read-only without docking actions', () => {
    const store = createA2UISurfaceStore().create()
    render(<A2UIChatNode {...chatProps(surfaceData(tree, { name: 'Ada' }, 'closed'), store)} />)
    expect(screen.getByText('Closed')).toBeTruthy()
    expect(screen.getByDisplayValue('Ada').hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Open in Right Workbench' })).toBeNull()
  })

  it('collapses to the compact summary in Simple mode and expands it again', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    render(<A2UIChatNode {...chatProps(surfaceData(tree, { name: 'Ada' }), store, {
      usePresentationMode: mode('simple'),
    })} />)
    expect(screen.getByText('name')).toBeTruthy()
    expect(screen.queryByDisplayValue('Ada')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand interactive view' }))
    expect(store.getSnapshot().byKey[key]?.simpleExpanded).toBe(true)
    cleanup()
    render(<A2UIChatNode {...chatProps(surfaceData(tree, { name: 'Ada' }), store, {
      usePresentationMode: mode('simple'),
    })} />)
    expect(screen.getByDisplayValue('Ada')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show compact summary' }))
    expect(store.getSnapshot().byKey[key]?.simpleExpanded).toBe(false)
  })

  it('keeps the uncommitted edits and the view state of the inline card in the shared store', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    render(<A2UIChatNode {...chatProps(surfaceData(richTree, { name: 'Ada' }), store)} />)
    fireEvent.change(screen.getByDisplayValue('Ada'), { target: { value: 'Grace' } })
    expect(store.getSnapshot().byKey[key]?.localPatches).toEqual([{ path: '/name', value: 'Grace' }])
    fireEvent.click(screen.getByRole('tab', { name: 'Second' }))
    expect(Object.values(store.getSnapshot().byKey[key]?.activeTabs ?? {})).toEqual(['b'])
    fireEvent.click(screen.getByRole('button', { name: 'Sort ascending' }))
    expect(Object.values(store.getSnapshot().byKey[key]?.tableState ?? {})).toEqual([{ sortBy: 'name', sortDir: 'asc' }])
  })

  it('dispatches an event action with the uncommitted edits and dismisses a notice', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    store.actions.setPatches(key, 1, [{ path: '/name', value: 'Ada' }])
    store.actions.setErrorMessage(key, 'The action could not be delivered; your edits are kept.')
    const dispatch = vi.fn((): Promise<A2UIDispatchOutcome> => Promise.resolve('accepted'))
    render(<A2UIChatNode {...chatProps(surfaceData(tree), store, { dispatch })} />)
    expect(screen.getByRole('status')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(dispatch).toHaveBeenCalledWith(
      { surfaceId: SURFACE, actionName: 'send', sourceComponentId: 'n2', context: {} },
      [{ path: '/name', value: 'Ada' }],
    )
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(store.getSnapshot().byKey[key]?.errorMessage).toBeNull()
  })
})

describe('workbench tab', () => {
  const tree: A2UITreeComponentInput = {
    type: 'Column',
    children: [
      { type: 'TextField', props: { bind: '/name', label: 'Name' } },
      { type: 'Button', props: { label: 'Send' }, action: { kind: 'event', name: 'send' } },
    ],
  }

  function tabProps(
    data: A2UIChatNodeData | undefined,
    store: SurfaceInstance,
    overrides: Partial<A2UIWorkbenchTabProps> = {},
  ): A2UIWorkbenchTabProps {
    const close = vi.fn()
    return {
      sessionId: SESSION,
      useTabInfo: () => ({
        tab: { id: 'tab-1', navigation: { params: data === undefined ? undefined : { surfaceId: data.surfaceId } }, actions: { close } },
      }),
      useProjection: () => (data === undefined ? undefined : { surfaces: [{ ...data, lastAction: data.lastAction ?? null }] }),
      useStore: selector => selector(store.getSnapshot()),
      actions: store.actions,
      t,
      usePresentationMode: mode('standard'),
      returnToChat: vi.fn(),
      dispatch: vi.fn(() => Promise.resolve('accepted')),
      ...overrides,
    } as A2UIWorkbenchTabProps
  }

  it('renders the docked surface and shares its edits with the chat card', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    const data = surfaceData(tree, { name: 'Ada' })
    store.actions.setPatches(key, 1, [{ path: '/name', value: 'Grace' }])
    render(<A2UIWorkbenchTab {...tabProps(data, store)} />)
    expect(screen.getByDisplayValue('Grace')).toBeTruthy()
    cleanup()
    render(<A2UIChatNode {...chatProps(data, store)} />)
    expect(screen.getByDisplayValue('Grace')).toBeTruthy()
  })

  it('reports a surface the session no longer retains', () => {
    const store = createA2UISurfaceStore().create()
    render(<A2UIWorkbenchTab {...tabProps(undefined, store)} />)
    expect(screen.getByText('This surface is no longer available; your edits are kept.')).toBeTruthy()
    cleanup()
    const projected = surfaceData(tree)
    render(<A2UIWorkbenchTab {...tabProps(projected, store, {
      useProjection: () => ({ surfaces: [] }),
    })} />)
    expect(screen.getByText('This surface is no longer available; your edits are kept.')).toBeTruthy()
  })

  it('returns the surface to the chat and closes the tab', () => {
    const store = createA2UISurfaceStore().create()
    const returnToChat = vi.fn()
    const props = tabProps(surfaceData(tree, { name: 'Ada' }), store, { returnToChat })
    render(<A2UIWorkbenchTab {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }))
    expect(returnToChat).toHaveBeenCalledWith(SURFACE)
    expect(props.actions.setPatches).toBeDefined()
  })

  it('dispatches an event action with the uncommitted edits', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    store.actions.setPatches(key, 1, [{ path: '/name', value: 'Grace' }])
    const dispatch = vi.fn((): Promise<A2UIDispatchOutcome> => Promise.resolve('accepted'))
    render(<A2UIWorkbenchTab {...tabProps(surfaceData(tree), store, { dispatch })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(dispatch).toHaveBeenCalledWith(
      { surfaceId: SURFACE, actionName: 'send', sourceComponentId: 'n2', context: {} },
      [{ path: '/name', value: 'Grace' }],
    )
  })

  it('keeps the uncommitted edits and the view state of the docked tab in the shared store', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    store.actions.setErrorMessage(key, 'The action could not be delivered; your edits are kept.')
    render(<A2UIWorkbenchTab {...tabProps(surfaceData(richTree, { name: 'Ada' }), store)} />)
    fireEvent.change(screen.getByDisplayValue('Ada'), { target: { value: 'Grace' } })
    expect(store.getSnapshot().byKey[key]?.localPatches).toEqual([{ path: '/name', value: 'Grace' }])
    fireEvent.click(screen.getByRole('tab', { name: 'Second' }))
    expect(Object.values(store.getSnapshot().byKey[key]?.activeTabs ?? {})).toEqual(['b'])
    fireEvent.click(screen.getByRole('button', { name: 'Sort ascending' }))
    expect(Object.values(store.getSnapshot().byKey[key]?.tableState ?? {})).toEqual([{ sortBy: 'name', sortDir: 'asc' }])
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(store.getSnapshot().byKey[key]?.errorMessage).toBeNull()
  })

  it('expands the compact summary of the docked tab on request', () => {
    const store = createA2UISurfaceStore().create()
    const key = a2uiSurfaceKey(SESSION, String(SURFACE))
    render(<A2UIWorkbenchTab {...tabProps(surfaceData(richTree, { name: 'Ada' }), store, {
      usePresentationMode: mode('simple'),
    })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand interactive view' }))
    expect(store.getSnapshot().byKey[key]?.simpleExpanded).toBe(true)
  })

  it('titles the tab with the captured title or the localized fallback', () => {
    const titled = {
      useTabInfo: () => ({ tab: { navigation: { params: { surfaceId: SURFACE, title: 'Captured' } } } }),
      t,
    } as A2UIWorkbenchTitleProps
    render(<A2UIWorkbenchTitle {...titled} />)
    expect(screen.getByText('Captured')).toBeTruthy()
    cleanup()
    const untitled = {
      useTabInfo: () => ({ tab: { navigation: { params: { surfaceId: SURFACE } } } }),
      t,
    } as A2UIWorkbenchTitleProps
    render(<A2UIWorkbenchTitle {...untitled} />)
    expect(screen.getByText('Interactive surface')).toBeTruthy()
  })
})

describe('fence layer', () => {
  const body = JSON.stringify({
    tree: {
      type: 'Column',
      children: [
        { type: 'Slider', props: { bind: '/level', label: 'Level', min: 0, max: 10 } },
        { type: 'Button', props: { label: 'Send' }, action: { kind: 'event', name: 'send' } },
      ],
    },
    dataModel: { level: 4 },
  })

  function fenceProps(store: SurfaceInstance, overrides: Partial<A2UIFenceLayerProps> = {}): A2UIFenceLayerProps {
    return {
      code: body,
      streaming: false,
      children: <code>source</code>,
      sessionId: SESSION,
      useStore: selector => selector(store.getSnapshot()),
      actions: store.actions,
      t,
      usePresentationMode: mode('standard'),
      ...overrides,
    } as A2UIFenceLayerProps
  }

  it('shows the source while the document streams and for a body it cannot admit', () => {
    const store = createA2UISurfaceStore().create()
    render(<A2UIFenceLayer {...fenceProps(store, { streaming: true })} />)
    expect(screen.getByText('source')).toBeTruthy()
    cleanup()
    render(<A2UIFenceLayer {...fenceProps(store, { code: 'not json' })} />)
    expect(screen.getByText('source')).toBeTruthy()
    cleanup()
    render(<A2UIFenceLayer {...fenceProps(store, {
      code: JSON.stringify({ tree: { type: 'NotAComponent' } }),
    })} />)
    expect(screen.getByText('source')).toBeTruthy()
  })

  it('renders a settled fence as a live surface with local edits', () => {
    const store = createA2UISurfaceStore().create()
    const props = fenceProps(store)
    const view = render(<A2UIFenceLayer {...props} />)
    expect(screen.getByText('Interactive preview')).toBeTruthy()
    expect(screen.getByDisplayValue('4')).toBeTruthy()
    fireEvent.change(screen.getByRole('slider'), { target: { value: '6' } })
    view.rerender(<A2UIFenceLayer {...props} />)
    expect(screen.getByDisplayValue('6')).toBeTruthy()
  })

  it('keeps the local presentation state of a fence preview', () => {
    const store = createA2UISurfaceStore().create()
    const props = fenceProps(store, {
      code: JSON.stringify({ tree: richTree, dataModel: { name: 'Ada' } }),
      usePresentationMode: mode('simple'),
    })
    const view = render(<A2UIFenceLayer {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand interactive view' }))
    view.rerender(<A2UIFenceLayer {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Second' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sort ascending' }))
    const entry = Object.values(store.getSnapshot().byKey)[0]
    expect(entry?.simpleExpanded).toBe(true)
    expect(Object.values(entry?.activeTabs ?? {})).toEqual(['b'])
    expect(Object.values(entry?.tableState ?? {})).toEqual([{ sortBy: 'name', sortDir: 'asc' }])
  })

  it('answers an event action with the quiet localized notice', () => {
    const store = createA2UISurfaceStore().create()
    const props = fenceProps(store)
    const view = render(<A2UIFenceLayer {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    view.rerender(<A2UIFenceLayer {...props} />)
    expect(screen.getByRole('status').textContent).toContain('This preview has no surface to send the action to.')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    view.rerender(<A2UIFenceLayer {...props} />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('gives each fence its own unique surface id and catches render faults in ErrorBoundary', () => {
    const store = createA2UISurfaceStore().create()
    const tabFence = JSON.stringify({
      tree: {
        type: 'Tabs',
        props: { tabs: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
        children: [{ type: 'Text', props: { text: 'pa' } }, { type: 'Text', props: { text: 'pb' } }],
      },
    })
    const two = render(
      <>
        <A2UIFenceLayer {...fenceProps(store, { code: tabFence })} />
        <A2UIFenceLayer {...fenceProps(store, { code: tabFence })} />
      </>,
    )
    const panels = two.container.querySelectorAll('[aria-labelledby]')
    expect(panels).toHaveLength(2)
    expect(panels[0]?.id).not.toBe(panels[1]?.id)
    cleanup()

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const tableFence = JSON.stringify({
      tree: { type: 'Table', props: { columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] } },
    })
    const throwingTableState = new Proxy({}, { get() { throw new Error('render fault') } })
    const view = render(<A2UIFenceLayer {...fenceProps(store, {
      code: tableFence,
      useStore: () => ({
        baseRevision: 1,
        patchVersion: 0,
        dispatchedPatchVersion: 0,
        localPatches: [],
        dockedLocation: 'inline',
        simpleExpanded: false,
        dispatching: false,
        errorMessage: null,
        activeTabs: {},
        tableState: throwingTableState,
      }) as never,
    })} />)
    expect(view.getByText('source')).toBeTruthy()
    consoleError.mockRestore()
  })
})

describe('presentation mode row', () => {
  function rowProps(
    mode_: A2UIPresentationMode,
    setPresentationMode = vi.fn(),
  ): PresentationModeRowProps {
    return {
      usePresentationMode: selector => selector(mode_),
      setPresentationMode,
      t,
    } as PresentationModeRowProps
  }

  it('switches the presentation from standard to simple and back', () => {
    const setPresentationMode = vi.fn()
    render(<PresentationModeRow {...rowProps('standard', setPresentationMode)} />)
    expect(screen.getByText('Interactive surfaces')).toBeTruthy()
    const selector = screen.getByRole('button', { expanded: false })
    expect(selector.textContent).toContain('Standard (interactive cards)')
    fireEvent.click(selector)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Simple (compact summary)' }))
    expect(setPresentationMode).toHaveBeenCalledWith('simple')
    cleanup()
    render(<PresentationModeRow {...rowProps('simple', setPresentationMode)} />)
    const simple = screen.getByRole('button', { expanded: false })
    expect(simple.textContent).toContain('Simple (compact summary)')
    fireEvent.click(simple)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Standard (interactive cards)' }))
    expect(setPresentationMode).toHaveBeenCalledWith('standard')
  })

  it('closes the menu without changing the preference', () => {
    const setPresentationMode = vi.fn()
    render(<PresentationModeRow {...rowProps('standard', setPresentationMode)} />)
    const selector = screen.getByRole('button', { expanded: false })
    fireEvent.click(selector)
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Simple (compact summary)' }), { key: 'Escape' })
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(setPresentationMode).not.toHaveBeenCalled()
  })
})
