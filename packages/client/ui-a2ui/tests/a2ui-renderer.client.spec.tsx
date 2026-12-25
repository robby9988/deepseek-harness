// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compileA2UISurface, type A2UIComponentId, type A2UISurfaceCompileInput, type A2UISurfaceId,
  type A2UITreeComponentInput,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { A2UIChatNodeData } from '../src/client/conversation-node.ts'
import { en } from '../src/client/locales.ts'
import { A2UISurfaceView, type A2UISurfaceViewProps } from '../src/client/renderer/A2UISurfaceView.tsx'
import { liveA2UISurfaceLocal } from '../src/client/surface-store.ts'
import type { A2UITranslate } from '../src/client/renderer/labels.ts'

afterEach(cleanup)

const t = ((key: string, params?: Record<string, string | number>) =>
  params === undefined ? en[key as keyof typeof en] : en[key as keyof typeof en].replaceAll(
    /\{(\w+)\}/gu, (_match, name: string) => String(params[name] ?? ''),
  )) as A2UITranslate

/** `count` choice options with predictable values and labels. */
const options = (count: number): readonly { value: string; label: string }[] =>
  Array.from({ length: count }, (_entry, index) => ({
    value: `v${String(index)}`, label: `Option ${String(index)}`,
  }))

function surface(tree: A2UITreeComponentInput, dataModel: Record<string, unknown> = {}): A2UIChatNodeData {
  const input: A2UISurfaceCompileInput = {
    surfaceId: 'surface-1', title: 'Surface', placement: 'inline', tree,
    dataModel: dataModel as A2UIChatNodeData['dataModel'],
  }
  const compiled = compileA2UISurface(input)
  if (!compiled.ok) throw new Error(compiled.issues.map(issue => issue.message).join('; '))
  return {
    surfaceId: brandString<A2UISurfaceId>('surface-1'),
    catalogId: compiled.surface.catalogId,
    title: compiled.surface.title,
    placement: compiled.surface.placement,
    root: compiled.surface.root,
    components: compiled.surface.components,
    dataModel: compiled.surface.dataModel,
    status: 'active',
    revision: 1,
    lastAction: null,
  }
}

/** Props the tests may still adjust before they render. */
type EditableViewProps = { -readonly [K in keyof A2UISurfaceViewProps]: A2UISurfaceViewProps[K] }

function props(
  data: A2UIChatNodeData,
  overrides: Partial<A2UISurfaceViewProps> = {},
): EditableViewProps {
  return {
    data,
    local: liveA2UISurfaceLocal(undefined, data.revision),
    host: 'chat',
    presentationMode: 'standard',
    t,
    onPatches: vi.fn(),
    onDispatch: vi.fn(),
    onDock: vi.fn(),
    onReturnToChat: vi.fn(),
    onDismissError: vi.fn(),
    onSimpleExpanded: vi.fn(),
    onActiveTab: vi.fn(),
    onTableView: vi.fn(),
    ...overrides,
  }
}

/** A surface whose components bypass the compiler, for shapes only a renderer can reach. */
function raw(
  components: readonly object[],
  root = 'root',
  dataModel: Record<string, unknown> = {},
): A2UIChatNodeData {
  return {
    surfaceId: brandString<A2UISurfaceId>('surface-1'),
    catalogId: 'dsh.a2ui.v1',
    title: 'Surface',
    placement: 'inline',
    root: brandString<A2UIComponentId>(root),
    components: components as A2UIChatNodeData['components'],
    dataModel: dataModel as A2UIChatNodeData['dataModel'],
    status: 'active',
    revision: 1,
    lastAction: null,
  }
}

describe('surface shell', () => {
  it('renders the title, lifecycle badge, and chat chrome', () => {
    const view = props(surface({ type: 'Column' }))
    view.local = { ...view.local, dispatching: true }
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('Surface')).toBeTruthy()
    expect(screen.getByText('Active')).toBeTruthy()
    expect(screen.getByText('Sending')).toBeTruthy()
    fireEvent.click(screen.getByText('Open in Right Workbench'))
    expect(view.onDock).toHaveBeenCalledWith('sidebar')
    fireEvent.click(screen.getByText('Open in a floating panel'))
    expect(view.onDock).toHaveBeenCalledWith('float')
  })

  it('offers return-to-chat only in the Workbench, and none in a fence', () => {
    const data = surface({ type: 'Column' })
    const workbench = props(data, { host: 'workbench' })
    render(<A2UISurfaceView {...workbench} />)
    fireEvent.click(screen.getByText('Return to chat'))
    expect(workbench.onReturnToChat).toHaveBeenCalledOnce()
    cleanup()
    render(<A2UISurfaceView {...props(data, { host: 'fence' })} />)
    expect(screen.queryByText('Return to chat')).toBeNull()
    expect(screen.queryByText('Open in Right Workbench')).toBeNull()
  })

  it('shows a dismissible notice while keeping the surface', () => {
    const view = props(surface({ type: 'Text', props: { text: 'kept' } }))
    view.local = { ...view.local, errorMessage: 'The action could not be delivered; your edits are kept.' }
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('kept')).toBeTruthy()
    fireEvent.click(screen.getByText('Dismiss notice'))
    expect(view.onDismissError).toHaveBeenCalledOnce()
  })

  it('collapses to a summary in Simple mode and expands on request', () => {
    const data = surface({ type: 'Text', props: { text: 'full' } }, {
      alpha: 1, beta: 'two', gamma: { nested: true }, delta: null, epsilon: false, zeta: 3, eta: 4, theta: 5,
    })
    const view = props(data, { presentationMode: 'simple' })
    render(<A2UISurfaceView {...view} />)
    expect(screen.queryByText('full')).toBeNull()
    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.getByText('two')).toBeTruthy()
    expect(screen.queryByText('gamma')).toBeNull()
    expect(screen.getByText('delta')).toBeTruthy()
    expect(screen.queryByText('theta')).toBeNull()
    fireEvent.click(screen.getByText('Expand interactive view'))
    expect(view.onSimpleExpanded).toHaveBeenCalledWith(true)
  })

  it('returns to the compact summary once the local override collapses', () => {
    const data = surface({ type: 'Text', props: { text: 'full' } })
    const view = props(data, { presentationMode: 'simple' })
    view.local = { ...view.local, simpleExpanded: true }
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('full')).toBeTruthy()
    fireEvent.click(screen.getByText('Show compact summary'))
    expect(view.onSimpleExpanded).toHaveBeenCalledWith(false)
  })

  it('draws a closed surface read-only with a quiet badge', () => {
    const data = { ...surface({ type: 'Button', props: { label: 'Go' } }), status: 'closed' as const }
    render(<A2UISurfaceView {...props(data)} />)
    expect(screen.getByText('Closed')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Go' }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByText('Open in Right Workbench')).toBeNull()
  })

  it('marks an awaiting surface and drops uncommitted edits the data model rejects', () => {
    const data = { ...surface({ type: 'Text', props: { text: 'kept' } }), status: 'awaiting_action' as const }
    const view = props(data)
    view.local = { ...view.local, localPatches: [{ path: 'bad', value: 1 }] }
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('Awaiting action')).toBeTruthy()
    expect(screen.getByText('kept')).toBeTruthy()
  })

  it('applies accepted uncommitted edits on top of the committed model', () => {
    const data = surface({ type: 'Text', props: { text: { path: '/a' } } }, { a: 'before' })
    const view = props(data)
    view.local = { ...view.local, localPatches: [{ path: '/a', value: 'after' }] }
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('after')).toBeTruthy()
  })
})

describe('layout components', () => {
  it('renders column, row, grid, card, section, divider, and a hidden node', () => {
    const data = surface({
      type: 'Column', props: { gap: 4, align: 'center' },
      children: [
        { type: 'Row', props: { gap: 2, align: 'end', justify: 'between', wrap: true }, children: [{ type: 'Text', props: { text: 'in row' } }] },
        { type: 'Grid', props: { columns: 9, gap: 6 }, children: [{ type: 'Text', props: { text: 'in grid' } }] },
        { type: 'Card', props: { title: 'Card title', subtitle: 'Card subtitle' }, children: [{ type: 'Text', props: { text: 'in card' } }] },
        { type: 'Section', props: { title: 'Section title' }, children: [{ type: 'Text', props: { text: 'in section' } }] },
        { type: 'Divider', props: { label: 'Split' } },
        { type: 'Text', props: { text: 'hidden' }, visible: false },
      ],
    })
    render(<A2UISurfaceView {...props(data)} />)
    expect(screen.getByText('in row')).toBeTruthy()
    expect(screen.getByText('in grid')).toBeTruthy()
    expect(screen.getByText('Card title')).toBeTruthy()
    expect(screen.getByText('Card subtitle')).toBeTruthy()
    expect(screen.getByText('in card')).toBeTruthy()
    expect(screen.getByText('Split')).toBeTruthy()
    expect(screen.queryByText('hidden')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Section title' }))
    expect(screen.queryByText('in section')).toBeNull()
  })

  it('renders default alignment and column counts', () => {
    const data = surface({
      type: 'Column',
      children: [
        { type: 'Row', children: [{ type: 'Text', props: { text: 'plain row' } }] },
        { type: 'Grid', children: [{ type: 'Text', props: { text: 'plain grid' } }] },
        { type: 'Section', props: { title: 'Open section', open: false }, children: [{ type: 'Text', props: { text: 'closed body' } }] },
        { type: 'Divider' },
      ],
    })
    render(<A2UISurfaceView {...props(data)} />)
    expect(screen.getByText('plain row')).toBeTruthy()
    expect(screen.getByText('plain grid')).toBeTruthy()
    expect(screen.queryByText('closed body')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open section' }))
    expect(screen.getByText('closed body')).toBeTruthy()
  })

  it('selects a tab panel and reports the choice', () => {
    const view = props(surface({
      type: 'Tabs', props: { tabs: [{ key: 'a', label: 'First' }, { key: 'b', label: 'Second' }] },
      children: [
        { type: 'Text', props: { text: 'panel a' } },
        { type: 'Text', props: { text: 'panel b' } },
      ],
    }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('panel a')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Second' }))
    expect(view.onActiveTab).toHaveBeenCalledWith(expect.any(String), 'b')
  })

  it('renders a tabless Tabs body without a tablist', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Tabs', children: [{ type: 'Text', props: { text: 'only panel' } }],
    }))} />)
    expect(screen.getByText('only panel')).toBeTruthy()
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  it('opens a bound modal and closes it through the binding', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'Modal', props: { title: 'Dialog', bind: '/open' }, children: [{ type: 'Text', props: { text: 'dialog body' } }] },
        { type: 'Text', props: { text: 'plain' } },
      ],
    }, { open: true }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('dialog body')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/open', value: false }])
  })

  it('keeps an unbound modal closed and dismisses an opened one locally', () => {
    const view = props(surface({
      type: 'Column',
      children: [{ type: 'Modal', props: { title: 'Unbound', open: true }, children: [{ type: 'Text', props: { text: 'unbound body' } }] }],
    }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('unbound body')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(screen.queryByText('unbound body')).toBeNull()
  })

  it('repeats template children per item with a relative scope', () => {
    const view = props(raw([
      { id: 'root', type: 'List', props: { itemsPath: '/rows', maxItems: 2 }, children: ['item'] },
      { id: 'item', type: 'Text', props: { text: { path: './name' } } },
    ], 'root', { rows: [{ name: 'one' }, { name: 'two' }, { name: 'three' }] }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('one')).toBeTruthy()
    expect(screen.getByText('two')).toBeTruthy()
    expect(screen.queryByText('three')).toBeNull()
  })

  it('binds item data through a compiled List template', () => {
    const view = props(surface({
      type: 'List',
      props: { itemsPath: '/rows' },
      children: [{
        type: 'Row',
        children: [
          { type: 'Text', props: { text: { path: './name' } } },
          { type: 'TextField', props: { label: 'Rename', bind: './name' } },
        ],
      }],
    }, { rows: [{ name: 'one' }, { name: 'two' }] }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('one')).toBeTruthy()
    expect(screen.getByText('two')).toBeTruthy()
    fireEvent.change(screen.getByDisplayValue('two'), { target: { value: 'dos' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/rows/1/name', value: 'dos' }])
  })

  it('shows the empty state for an unbound or empty list', () => {
    render(<A2UISurfaceView {...props(surface({ type: 'List', children: [{ type: 'Text', props: { text: 'x' } }] }))} />)
    expect(screen.getByText('Nothing to show')).toBeTruthy()
    cleanup()
    render(<A2UISurfaceView {...props(surface({
      type: 'List', props: { itemsPath: '/rows' }, children: [{ type: 'Text', props: { text: 'x' } }],
    }, { rows: 'nope' }))} />)
    expect(screen.getByText('Nothing to show')).toBeTruthy()
  })
})

describe('display components', () => {
  it('renders every text variant and tone', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Text', props: { text: 'h1', variant: 'h1', tone: 'brand' } },
        { type: 'Text', props: { text: 'h2', variant: 'h2', tone: 'secondary' } },
        { type: 'Text', props: { text: 'h3', variant: 'h3', tone: 'muted' } },
        { type: 'Text', props: { text: 'h4', variant: 'h4', tone: 'success' } },
        { type: 'Text', props: { text: 'cap', variant: 'caption', tone: 'warning' } },
        { type: 'Text', props: { text: 'mono', variant: 'mono', tone: 'error' } },
        { type: 'Text', props: { text: 'body', variant: 'nope' } },
        { type: 'Text', props: { text: 'default tone', tone: 'nope' } },
      ],
    }))} />)
    for (const text of ['h1', 'h2', 'h3', 'h4', 'cap', 'mono', 'body', 'default tone']) {
      expect(screen.getByText(text)).toBeTruthy()
    }
  })

  it('renders markdown, badge, metric, progress, status, code, diff, json, and callout', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Markdown', props: { content: '**bold**' } },
        { type: 'Badge', props: { label: 'Ready', tone: 'success' } },
        { type: 'Metric', props: { label: 'Latency', value: 12, delta: '+2', tone: 'warning' } },
        { type: 'Progress', props: { value: 25, max: 50, label: 'Half' } },
        { type: 'Progress' },
        { type: 'Status', props: { label: 'Live', state: 'ongoing' } },
        { type: 'Code', props: { code: 'const a = 1', language: 'ts' } },
        { type: 'Diff', props: { path: 'a.ts', oldText: 'a\n', newText: 'b\n' } },
        { type: 'Json', props: { value: { a: 1 } } },
        { type: 'Callout', props: { title: 'Heads up', message: 'Read me', tone: 'error' } },
      ],
    }))} />)
    expect(screen.getByText('bold')).toBeTruthy()
    expect(screen.getByText('Ready')).toBeTruthy()
    expect(screen.getByText('Latency')).toBeTruthy()
    expect(screen.getByText('Half')).toBeTruthy()
    expect(screen.getByText('50%')).toBeTruthy()
    expect(screen.getByText('Live')).toBeTruthy()
    expect(screen.getByText('Heads up')).toBeTruthy()
    expect(screen.getByText('Read me')).toBeTruthy()
  })

  it('renders the quiet defaults of the display family', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Badge' },
        { type: 'Metric', props: { label: 'Count' } },
        { type: 'Progress', props: { value: 5, max: 0 } },
        { type: 'Status', props: { state: 'nope' } },
        { type: 'Json', props: { dataPath: '/missing' } },
        { type: 'Json', props: { value: 'scalar' } },
        { type: 'Diff', props: { newText: 'same' } },
        { type: 'Code' },
        { type: 'Markdown' },
        { type: 'Callout' },
      ],
    }))} />)
    expect(screen.getByText('Count')).toBeTruthy()
    expect(screen.getAllByLabelText('JSON data')).toHaveLength(2)
  })
})

describe('table component', () => {
  const table = (extra: Record<string, unknown> = {}) => surface({
    type: 'Table',
    props: {
      columns: [
        { key: 'name', label: 'Name', sortable: true },
        { key: 'score', label: 'Score', align: 'right', sortable: true },
        { key: 'note', label: 'Note', align: 'center' },
        { key: '', label: 'Skipped' },
      ],
      rows: [{ name: 'beta', score: 2, note: 'x' }, { name: 'alpha', score: 10, note: 'y' }],
      searchable: true,
      ...extra,
    },
  })

  it('sorts, searches, and reports its view state', () => {
    const view = props(table())
    render(<A2UISurfaceView {...view} />)
    const rows = (): string[] => [...document.querySelectorAll('tbody tr')].map(row => row.querySelector('td')?.textContent ?? '')
    expect(rows()).toEqual(['beta', 'alpha'])
    fireEvent.click(screen.getAllByRole('button', { name: 'Sort ascending' })[0]!)
    expect(view.onTableView).toHaveBeenCalledWith(expect.any(String), { sortBy: 'name', sortDir: 'asc' })
  })

  it('applies an active sort and search to the rendered rows', () => {
    const view = props(table())
    view.local = { ...view.local, tableState: { [view.data.root]: { sortBy: 'score', sortDir: 'desc', query: 'alph' } } }
    render(<A2UISurfaceView {...view} />)
    const rows = [...document.querySelectorAll('tbody tr')].map(row => row.querySelector('td')?.textContent ?? '')
    expect(rows).toEqual(['alpha'])
  })

  it('shows the empty state and reads rows from a pointer', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Table', props: { columns: [{ key: 'name' }], rowsPath: '/rows' },
    }, { rows: 'nope' }))} />)
    expect(screen.getByText('No rows')).toBeTruthy()
    cleanup()
    render(<A2UISurfaceView {...props(surface({
      type: 'Table', props: { columns: [{ key: 'name' }], rowsPath: '/rows' },
    }, { rows: [{ name: 'from pointer' }] }))} />)
    expect(screen.getByText('from pointer')).toBeTruthy()
  })

  it('renders a table without columns or searchable input', () => {
    render(<A2UISurfaceView {...props(surface({ type: 'Table', props: { rows: [{ a: 1 }] } }))} />)
    expect(document.querySelectorAll('th')).toHaveLength(0)
    expect(screen.queryByPlaceholderText('Search rows')).toBeNull()
  })
})

describe('chart component', () => {
  const data = [
    { label: 'one', value: 4, other: 2 },
    { label: 'two', value: 8, other: 1 },
  ]

  it('renders every chart shape with a legend', () => {
    for (const chartType of ['bar', 'stackedBar', 'line', 'donut']) {
      render(<A2UISurfaceView {...props(surface({
        type: 'Chart',
        props: { chartType, data, title: 'Chart', limit: 6, series: [{ key: 'value', label: 'Value' }, { key: 'other', label: 'Other' }] },
      }))} />)
      expect(screen.getByRole('img', { name: 'Chart' })).toBeTruthy()
      expect(screen.getAllByText(chartType === 'donut' ? 'one' : 'Value').length).toBeGreaterThan(0)
      cleanup()
    }
  })

  it('renders the implicit series, an unnamed chart, and more series than tokens', () => {
    render(<A2UISurfaceView {...props(surface({ type: 'Chart', props: { data: [{ label: 'a', value: 1 }] } }))} />)
    expect(screen.getByRole('img', { name: 'Legend' })).toBeTruthy()
    cleanup()
    render(<A2UISurfaceView {...props(surface({
      type: 'Chart',
      props: {
        chartType: 'stackedBar',
        data: [{ label: 'a', s0: 1, s1: 1, s2: 1, s3: 1, s4: 1, s5: 1 }],
        series: [
          { key: 's0' }, { key: 's1', label: 'S1' }, { key: 's2', label: 'S2' },
          { key: 's3', label: 'S3' }, { key: 's4', label: 'S4' }, { key: 's5', label: 'S5' },
        ],
      },
    }))} />)
    expect(screen.getAllByText('S5').length).toBeGreaterThan(0)
  })

  it('shows the empty state and skips unusable entries', () => {
    render(<A2UISurfaceView {...props(surface({ type: 'Chart', props: { data: [] } }))} />)
    expect(screen.getByText('No data')).toBeTruthy()
    cleanup()
    render(<A2UISurfaceView {...props(surface({
      type: 'Chart', props: { chartType: 'line', data: ['nope', { label: 'a', value: 'x' }], series: 'nope' },
    }))} />)
    expect(screen.getAllByText('Legend').length).toBeGreaterThan(0)
  })
})

describe('interactive inputs', () => {
  it('binds a text field, writes locally, and reports checks', () => {
    const view = props(surface({
      type: 'Column',
      children: [{
        type: 'TextField', props: { bind: '/name', label: 'Name', placeholder: 'Type' },
        checks: [{ condition: { call: 'required', args: [{ path: '/name' }] }, message: 'Required' }],
      }],
    }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('Required')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('Type'), { target: { value: 'Ada' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/name', value: 'Ada' }])
  })

  it('renders a multiline field and an unbound field', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'TextField', props: { bind: '/note', multiline: true } },
        { type: 'TextField' },
      ],
    }, { note: 'first' }))
    render(<A2UISurfaceView {...view} />)
    const area = screen.getByDisplayValue('first')
    fireEvent.change(area, { target: { value: 'second' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/note', value: 'second' }])
  })

  it('clamps a number field and accepts an empty value', () => {
    const view = props(surface({
      type: 'NumberField', props: { bind: '/n', min: 0, max: 10, step: 1 },
    }, { n: 5 }))
    render(<A2UISurfaceView {...view} />)
    const input = screen.getByDisplayValue('5')
    fireEvent.change(input, { target: { value: '99' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/n', value: 10 }])
    fireEvent.change(input, { target: { value: '' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/n', value: null }])
    fireEvent.change(input, { target: { value: 'abc' } })
    expect(view.onPatches).toHaveBeenLastCalledWith([{ path: '/n', value: null }])
  })

  it('drives a slider, checkbox, switch, and date input', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'Slider', props: { bind: '/s', min: 0, max: 10, step: 2, unit: 'x' } },
        { type: 'CheckBox', props: { bind: '/c', label: 'Check' } },
        { type: 'Switch', props: { bind: '/w', label: 'Toggle' } },
        { type: 'DateTimeInput', props: { bind: '/d', mode: 'datetime-local' } },
        { type: 'Slider' },
        { type: 'CheckBox' },
        { type: 'Switch' },
        { type: 'DateTimeInput' },
      ],
    }, { s: 4, c: true, w: false, d: '2026-01-01T00:00' }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByText('4x')).toBeTruthy()
    fireEvent.change(screen.getByDisplayValue('4'), { target: { value: '6' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/s', value: 6 }])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Check' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/c', value: false }])
    fireEvent.click(screen.getByRole('switch', { name: 'Toggle' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/w', value: true }])
    fireEvent.change(screen.getByDisplayValue('2026-01-01T00:00'), { target: { value: '2026-02-02T00:00' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/d', value: '2026-02-02T00:00' }])
  })

  it('renders a choice picker as chips, segments, and a select', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'ChoicePicker', props: { bind: '/many', options: options(2), multiple: true } },
        { type: 'ChoicePicker', props: { bind: '/few', options: options(2) } },
        { type: 'ChoicePicker', props: { bind: '/manyOptions', options: options(5) } },
        { type: 'ChoicePicker', props: { bind: '/none', options: [] } },
        { type: 'ChoicePicker', props: { bind: '/none', options: 'nope' } },
      ],
    }, { many: ['v0'] }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getAllByText('No options')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Option 1' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/many', value: ['v0', 'v1'] }])
    fireEvent.click(screen.getByRole('tab', { name: 'Option 0' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/few', value: 'v0' }])
    const select = screen.getByRole('combobox')
    fireEvent.change(select, { target: { value: 'v3' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/manyOptions', value: 'v3' }])
  })

  it('removes a chip that is already selected', () => {
    const view = props(surface({
      type: 'ChoicePicker',
      props: { bind: '/many', options: [{ value: 'a', label: 'A' }], multiple: true },
    }, { many: ['a'] }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/many', value: [] }])
  })
})

describe('action buttons', () => {
  it('writes local data on a setData click', () => {
    const view = props(surface({
      type: 'Button', props: { label: 'Bump', variant: 'primary' },
      action: { kind: 'setData', patches: [{ path: '/n', value: { call: 'add', args: [{ path: '/n' }, 1] } }] },
    }, { n: 1 }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Bump' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/n', value: 2 }])
  })

  it('dispatches an event action with its evaluated context', () => {
    const view = props(surface({
      type: 'Button', props: { label: 'Send', variant: 'outline' },
      action: { kind: 'event', name: 'go', context: { n: { path: '/n' } }, includePaths: ['/n'] },
    }, { n: 3 }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(view.onDispatch).toHaveBeenCalledWith({
      surfaceId: 'surface-1', actionName: 'go', sourceComponentId: 'n0', context: { n: 3, '/n': 3 },
    })
  })

  it('confirms a guarded event action before dispatching', () => {
    const view = props(surface({
      type: 'Button', props: { label: 'Delete' },
      action: { kind: 'event', name: 'delete', confirm: { title: 'Sure?', message: 'Really?' } },
    }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(view.onDispatch).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Sure?' })
    expect(within(dialog).getByText('Really?')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(view.onDispatch).toHaveBeenCalledOnce()
  })

  it('cancels a guarded action and does nothing without an action', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'Button', props: { label: 'Guarded' }, action: { kind: 'event', name: 'go', confirm: { title: 'T', message: 'M' } } },
        { type: 'Button', props: { label: 'Idle' } },
      ],
    }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Guarded' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(view.onDispatch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Idle' }))
    expect(view.onPatches).not.toHaveBeenCalled()
  })

  it('blocks an action while an error-severity check fails', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'TextField', props: { bind: '/name' }, checks: [{ condition: { call: 'required', args: [{ path: '/name' }] }, message: 'Required' }] },
        { type: 'Button', props: { label: 'Submit' }, action: { kind: 'event', name: 'go' } },
      ],
    }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(true)
  })

  it('keeps an action enabled when only a warning check fails', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Button', props: { label: 'Submit' },
      checks: [{ condition: false, message: 'Soft', severity: 'warning' }],
      action: { kind: 'event', name: 'go' },
    }))} />)
    expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByText('Soft')).toBeTruthy()
  })

  it('skips a setData write whose pointer or value resolves to nothing', () => {
    const view = props(raw([{
      id: 'root', type: 'Button', props: { label: 'Skip' },
      action: { kind: 'setData', patches: [{ path: 'bad', value: 1 }, { path: '/missing', value: { path: '/absent' } }] },
    }]))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(view.onPatches).toHaveBeenCalledWith([])
  })

  it('renders a disabled button and an unknown component fallback', () => {
    const view = props(raw([
      { id: 'root', type: 'Column', children: ['off', 'unknown', 'parent'] },
      { id: 'off', type: 'Button', props: { label: 'Off', disabled: true } },
      { id: 'unknown', type: 'NotAComponent' },
      { id: 'parent', type: 'AlsoUnknown', children: ['child'] },
      { id: 'child', type: 'Text', props: { text: 'kept child' } },
    ]))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByRole('button', { name: 'Off' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Unsupported component: NotAComponent')).toBeTruthy()
    expect(screen.getByText('kept child')).toBeTruthy()
  })

  it('drops a node the surface never declared', () => {
    const view = props(raw([{ id: 'root', type: 'Column' }], 'ghost'))
    render(<A2UISurfaceView {...view} />)
    expect(document.querySelector('[data-a2ui-surface]')?.querySelectorAll('p')).toHaveLength(0)
  })
})

describe('declarative values', () => {
  it('hides a component whose visible expression reads an empty value', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Text', props: { text: 'zero' }, visible: { path: '/zero' } },
        { type: 'Text', props: { text: 'empty' }, visible: { path: '/empty' } },
      ],
    }, { zero: 0, empty: '' }))} />)
    expect(screen.queryByText('zero')).toBeNull()
    expect(screen.queryByText('empty')).toBeNull()
  })

  it('renders a non-text prop value as its JSON text', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Text', props: { text: true } },
        { type: 'Text', props: { text: { a: 1 } } },
      ],
    }))} />)
    expect(screen.getByText('true')).toBeTruthy()
    expect(screen.getByText('{"a":1}')).toBeTruthy()
  })

  it('drops a tab declaration that names no usable key', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Tabs',
      props: { tabs: [{ path: '/missing' }, { key: '' }, { key: 'a' }] },
      children: [{ type: 'Text', props: { text: 'panel a' } }],
    }))} />)
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: 'a' })).toBeTruthy()
    expect(screen.getByText('panel a')).toBeTruthy()
  })

  it('drops a choice option that names no usable value', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'ChoicePicker',
      props: { options: ['nope', { value: '' }, { value: 'v0' }] },
    }))} />)
    expect(screen.getByRole('tab', { name: 'v0' })).toBeTruthy()
  })

  it('resolves a record member and an array entry that address nothing to null', () => {
    const { container } = render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Json', props: { value: { nested: { path: '/missing' } } } },
        { type: 'Json', props: { value: [{ path: '/missing' }] } },
      ],
    }))} />)
    expect(container.textContent).toContain('nested')
    expect(container.querySelectorAll('[data-json-root-row]')).toHaveLength(2)
  })

  it('replaces an earlier uncommitted write to the same pointer', () => {
    const view = props(surface({ type: 'TextField', props: { bind: '/name' } }, { name: 'a' }))
    view.local = { ...view.local, localPatches: [{ path: '/name', value: 'first' }] }
    render(<A2UISurfaceView {...view} />)
    fireEvent.change(screen.getByDisplayValue('first'), { target: { value: 'second' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/name', value: 'second' }])
  })

  it('reads nothing at a pointer that is not admissible in the current scope', () => {
    render(<A2UISurfaceView {...props(raw([
      { id: 'root', type: 'Table', props: { columns: [{ key: 'a' }], rowsPath: './rows' } },
    ], 'root', { rows: [{ a: 1 }] }))} />)
    expect(screen.getByText('No rows')).toBeTruthy()
  })

  it('renders components that declare no children or title', () => {
    render(<A2UISurfaceView {...props(raw([
      { id: 'root', type: 'Column', children: ['empty', 'tabs', 'list', 'modal'] },
      { id: 'empty', type: 'Column' },
      { id: 'tabs', type: 'Tabs' },
      { id: 'list', type: 'List', props: { itemsPath: '/rows' } },
      { id: 'modal', type: 'Modal', props: { open: true } },
    ], 'root', { rows: [{ a: 1 }] }))} />)
    expect(screen.getByRole('dialog', { name: 'Interactive surface' })).toBeTruthy()
  })

  it('lays out every declared alignment', () => {
    const { container } = render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Column', props: { align: 'start' } },
        { type: 'Column', props: { align: 'center' } },
        { type: 'Column', props: { align: 'end' } },
        { type: 'Row', props: { align: 'start', justify: 'center' } },
        { type: 'Row', props: { align: 'center', justify: 'end' } },
        { type: 'Row', props: { align: 'end', justify: 'between' } },
      ],
    }))} />)
    const layout = [...container.querySelectorAll<HTMLElement>('div')]
      .filter(node => node.style.alignItems !== '')
      .map(node => `${node.style.alignItems} ${node.style.justifyContent}`)
    expect(layout).toEqual([
      'stretch ', 'flex-start ', 'center ', 'flex-end ',
      'flex-start center', 'center flex-end', 'flex-end space-between',
    ])
  })

  it('renders the quiet defaults of the display and action families', () => {
    const { container } = render(<A2UISurfaceView {...props(surface({
      type: 'Column',
      children: [
        { type: 'Text' },
        { type: 'Metric', props: { value: 7 } },
        { type: 'Diff', props: { path: 'a.ts', oldText: 'a\n' } },
        { type: 'Json' },
        { type: 'Button' },
        { type: 'Section', children: [{ type: 'Text', props: { text: 'inside a section' } }] },
        { type: 'Badge', props: { label: 'S', tone: 'secondary' } },
        { type: 'Badge', props: { label: 'M', tone: 'muted' } },
        { type: 'Badge', props: { label: 'B', tone: 'brand' } },
        { type: 'Badge', props: { label: 'E', tone: 'error' } },
      ],
    }))} />)
    expect(container.querySelector('p[data-variant="body"]')?.textContent).toBe('')
    expect(screen.getByText('7')).toBeTruthy()
    expect(screen.getByText('a.ts')).toBeTruthy()
    expect(screen.getByRole('tree')).toBeTruthy()
    expect(screen.getByText('inside a section')).toBeTruthy()
    expect([...container.querySelectorAll('button')].some(button => button.textContent === '')).toBe(true)
    expect(screen.getByText('S')).toBeTruthy()
    expect(screen.getByText('M')).toBeTruthy()
    expect(screen.getByText('B')).toBeTruthy()
    expect(screen.getByText('E')).toBeTruthy()
  })

  it('closes a guarded confirmation without dispatching', () => {
    const view = props(surface({
      type: 'Button', props: { label: 'Delete' },
      action: { kind: 'event', name: 'delete', confirm: { title: 'Sure?', message: 'Really?' } },
    }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(view.onDispatch).not.toHaveBeenCalled()
  })
})

describe('unbound controls', () => {
  it('ignores a write from every control that declares no binding', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'TextField', props: { label: 'Text' } },
        { type: 'NumberField', props: { label: 'Number' } },
        { type: 'Slider', props: { label: 'Range' } },
        { type: 'CheckBox', props: { label: 'Check' } },
        { type: 'Switch', props: { label: 'Toggle' } },
        { type: 'ChoicePicker', props: { options: options(2) } },
        { type: 'ChoicePicker', props: { options: options(5) } },
        { type: 'ChoicePicker', props: { options: options(2), multiple: true } },
        { type: 'DateTimeInput', props: { label: 'When', mode: 'datetime-local' } },
      ],
    }))
    const { container } = render(<A2UISurfaceView {...view} />)
    fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'typed' } })
    fireEvent.change(screen.getByLabelText('Number'), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('Range'), { target: { value: '6' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Check' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Toggle' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Option 0' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'v1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Option 1' }))
    fireEvent.change(screen.getByLabelText('When'), { target: { value: '2026-02-02T00:00' } })
    expect(view.onPatches).not.toHaveBeenCalled()
    expect(container.querySelector('[data-a2ui-surface]')).toBeTruthy()
  })

  it('writes an unclamped number when no range is declared', () => {
    const view = props(surface({ type: 'NumberField', props: { bind: '/n' } }, { n: 5 }))
    render(<A2UISurfaceView {...view} />)
    fireEvent.change(screen.getByDisplayValue('5'), { target: { value: '99' } })
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/n', value: 99 }])
  })

  it('shows the bound value of a single choice picker and reads a multiple value that is not an array', () => {
    const view = props(surface({
      type: 'Column',
      children: [
        { type: 'ChoicePicker', props: { bind: '/few', options: options(2) } },
        { type: 'ChoicePicker', props: { bind: '/many', options: options(2), multiple: true } },
      ],
    }, { few: 'v1', many: 'nope' }))
    render(<A2UISurfaceView {...view} />)
    expect(screen.getByRole('tab', { name: 'Option 1' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('button', { name: 'Option 0' }).getAttribute('data-active')).not.toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Option 0' }))
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/many', value: ['v0'] }])
  })
})

describe('table view state', () => {
  const table = (extra: Record<string, unknown> = {}) => surface({
    type: 'Table',
    props: {
      columns: [
        { key: 'name', label: 'Name', sortable: true },
        { key: 'score', label: 'Score', sortable: true },
      ],
      rows: [{ name: 'beta', score: 2 }, { name: 'alpha', score: 10 }, { name: 'gamma', score: 9 }],
      searchable: true,
      ...extra,
    },
  })
  const rowNames = (): string[] =>
    [...document.querySelectorAll('tbody tr')].map(row => row.querySelector('td')?.textContent ?? '')

  it('sorts numeric cells numerically and text cells as text', () => {
    const numeric = props(table())
    numeric.local = { ...numeric.local, tableState: { [numeric.data.root]: { sortBy: 'score', sortDir: 'desc' } } }
    render(<A2UISurfaceView {...numeric} />)
    expect(rowNames()).toEqual(['alpha', 'gamma', 'beta'])
    cleanup()
    const textual = props(table())
    textual.local = { ...textual.local, tableState: { [textual.data.root]: { sortBy: 'name', sortDir: 'asc' } } }
    render(<A2UISurfaceView {...textual} />)
    expect(rowNames()).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('flips an active ascending sort and reports a search query', () => {
    const view = props(table())
    view.local = { ...view.local, tableState: { [view.data.root]: { sortBy: 'name', sortDir: 'asc' } } }
    render(<A2UISurfaceView {...view} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sort descending' }))
    expect(view.onTableView).toHaveBeenCalledWith(expect.any(String), { sortBy: 'name', sortDir: 'desc' })
    fireEvent.change(screen.getByPlaceholderText('Search rows'), { target: { value: 'alph' } })
    expect(view.onTableView).toHaveBeenCalledWith(expect.any(String), { sortBy: 'name', sortDir: 'asc', query: 'alph' })
  })

  it('skips a column that is not a record and a table that declares no rows', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Table', props: { columns: ['nope', { key: 'name' }], rows: [{ name: 'beta' }] },
    }))} />)
    expect(screen.getAllByRole('columnheader')).toHaveLength(1)
    cleanup()
    render(<A2UISurfaceView {...props(surface({ type: 'Table' }))} />)
    expect(screen.getByText('No rows')).toBeTruthy()
  })
})

describe('chart edge cases', () => {
  it('skips a series that names no usable key and a chart that declares no data', () => {
    render(<A2UISurfaceView {...props(surface({
      type: 'Chart',
      props: { data: [{ label: 'a', value: 1 }], series: ['nope', { label: 'No key' }, { key: 'value' }] },
    }))} />)
    expect(screen.getAllByText('value').length).toBeGreaterThan(0)
    cleanup()
    render(<A2UISurfaceView {...props(surface({ type: 'Chart', props: { series: [{ key: 'value' }] } }))} />)
    expect(screen.getByText('No data')).toBeTruthy()
  })

  it('keys an unlabelled point by its position and skips zero or negative donut arcs', () => {
    render(<A2UISurfaceView {...props(surface({ type: 'Chart', props: { data: [{ value: 1 }] } }))} />)
    expect(screen.getByRole('img', { name: 'Legend' })).toBeTruthy()
    cleanup()
    const donut = render(<A2UISurfaceView {...props(surface({
      type: 'Chart', props: { chartType: 'donut', data: [{ label: 'zero', value: 0 }, { label: 'neg', value: -5 }, { label: 'pos', value: 10 }] },
    }))} />)
    expect(donut.container.querySelectorAll('path')).toHaveLength(1)
    expect(screen.getByText('0')).toBeTruthy()
    cleanup()
    const allZero = render(<A2UISurfaceView {...props(surface({
      type: 'Chart', props: { chartType: 'donut', data: [{ label: 'zero', value: 0 }] },
    }))} />)
    expect(allZero.container.querySelectorAll('path')).toHaveLength(0)
  })
})

describe('local recovery and nested simple summary', () => {
  it('keeps a setData reset button enabled when a surface check blocks event submission', () => {
    const view = props(surface({
      type: 'Column',
      checks: [{ condition: { call: 'gt', args: [{ path: '/gpus' }, 0] }, message: 'Need at least 1 GPU' }],
      children: [
        { type: 'Button', props: { label: 'Reset local' }, action: { kind: 'setData', patches: [{ path: '/gpus', value: 4 }] } },
        { type: 'Button', props: { label: 'Submit' }, action: { kind: 'event', name: 'submit' } },
      ],
    }, { gpus: 0 }))
    render(<A2UISurfaceView {...view} />)
    const resetBtn = screen.getByRole('button', { name: 'Reset local' }) as HTMLButtonElement
    const submitBtn = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement
    expect(resetBtn.disabled).toBe(false)
    expect(submitBtn.disabled).toBe(true)
    fireEvent.click(resetBtn)
    expect(view.onPatches).toHaveBeenCalledWith([{ path: '/gpus', value: 4 }])
  })

  it('flattens nested plain objects for the Simple summary and skips arrays beyond two levels', () => {
    const view = props(surface({ type: 'Text', props: { text: 'body' } }, {
      config: { quant: 'fp8', gpus: 4, deep: { a: 1, ignored: { hidden: 2 } } },
      tags: ['a', 'b'],
    }))
    render(<A2UISurfaceView {...view} presentationMode="simple" />)
    expect(screen.getByText('config.quant')).toBeTruthy()
    expect(screen.getByText('fp8')).toBeTruthy()
    expect(screen.getByText('config.deep.a')).toBeTruthy()
    expect(screen.queryByText('config.deep.ignored.hidden')).toBeNull()
  })

  it('computes surfaceBlocked only from visible components including List item scopes', () => {
    // Hidden failing component must not block Submit.
    const hiddenView = props(surface({
      type: 'Column',
      children: [
        { type: 'Text', visible: false, checks: [{ condition: false, message: 'hidden err' }] },
        { type: 'Button', props: { label: 'Submit' }, action: { kind: 'event', name: 'submit' } },
      ],
    }))
    render(<A2UISurfaceView {...hiddenView} />)
    expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(false)
    cleanup()

    // Passing List relative check must not block Submit.
    const listOk = props(surface({
      type: 'Column',
      children: [
        {
          type: 'List',
          props: { itemsPath: '/items' },
          children: [{ type: 'Text', props: { text: { path: './name' } }, checks: [{ condition: { path: './ok' }, message: 'item err' }] }],
        },
        { type: 'Button', props: { label: 'Submit' }, action: { kind: 'event', name: 'submit' } },
      ],
    }, { items: [{ name: 'a', ok: true }] }))
    render(<A2UISurfaceView {...listOk} />)
    expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(false)
    cleanup()

    // Failing List relative check must block Submit.
    const listFail = props(surface({
      type: 'Column',
      children: [
        {
          type: 'List',
          props: { itemsPath: '/items' },
          children: [{ type: 'Text', props: { text: { path: './name' } }, checks: [{ condition: { path: './ok' }, message: 'item err' }] }],
        },
        { type: 'Button', props: { label: 'Submit' }, action: { kind: 'event', name: 'submit' } },
      ],
    }, { items: [{ name: 'a', ok: false }] }))
    render(<A2UISurfaceView {...listFail} />)
    expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(true)
    cleanup()

    // Guard against cyclic raw component graphs and invalid itemsPath in List.
    const cyclic = raw([
      { id: 'root', type: 'Column', children: ['root'] },
      { id: 'list', type: 'List', children: ['item'] },
    ])
    render(<A2UISurfaceView {...props(cyclic)} />)
    cleanup()
    const missingList = raw([
      { id: 'root', type: 'List', children: ['ghost'] },
    ])
    render(<A2UISurfaceView {...props(missingList)} />)
    cleanup()
    const badChildList = raw([
      { id: 'root', type: 'List', props: { itemsPath: '/items' }, children: ['ghost'] },
    ], 'root', { items: [{ a: 1 }] })
    render(<A2UISurfaceView {...props(badChildList)} />)
  })

  it('keeps the search input mounted when a searchable table matches zero rows', () => {
    const view = props(surface({
      type: 'Table',
      props: {
        searchable: true,
        columns: [{ key: 'name', label: 'Name' }],
        rows: [{ name: 'alpha' }],
      },
    }), {})
    const rendered = render(<A2UISurfaceView {...view} local={{ ...view.local, tableState: { n0: { query: 'zzz' } } }} />)
    expect(screen.getByText('No rows')).toBeTruthy()
    const input = screen.getByRole('textbox', { name: 'Search rows' }) as HTMLInputElement
    expect(input.value).toBe('zzz')
    fireEvent.change(input, { target: { value: '' } })
    expect(view.onTableView).toHaveBeenCalledWith('n0', { query: '' })
    rendered.unmount()
  })

  it('disables event buttons while dispatching and keeps awaiting_action interactive in Simple mode', () => {
    const base = surface({
      type: 'Column',
      children: [
        { type: 'Button', props: { label: 'Send' }, action: { kind: 'event', name: 'send' } },
        { type: 'Slider', props: { bind: '/v', label: 'S', disabled: true } },
        { type: 'CheckBox', props: { bind: '/c', label: 'C', disabled: true } },
        { type: 'Switch', props: { bind: '/w', label: 'W', disabled: true } },
        { type: 'ChoicePicker', props: { bind: '/p', label: 'P', options: [{ value: 'a', label: 'A' }], disabled: true } },
        { type: 'DateTimeInput', props: { bind: '/d', label: 'D', disabled: true } },
      ],
    }, { v: 1, c: false, w: false, p: 'a', d: '' })
    const view = props({ ...base, status: 'awaiting_action' }, { presentationMode: 'simple' })
    render(<A2UISurfaceView {...view} local={{ ...view.local, dispatching: true }} />)
    expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('slider').hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('checkbox').hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('tab', { name: 'A' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByLabelText('D').hasAttribute('disabled')).toBe(true)
  })
})
