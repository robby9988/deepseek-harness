import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  BUILTIN_A2UI_CATALOG,
  BUILTIN_A2UI_COMPONENTS,
  applyA2UISurfaceUpdate,
  compileA2UISurface,
  isValidSurfaceId,
  type A2UICompileOptions,
  type A2UICompileResult,
  type A2UICompiledSurface,
  type A2UISurfaceCompileInput,
  type A2UISurfaceUpdateInput,
  type A2UITreeComponentInput,
} from '../src/index.ts'

function rawInput(text: string): A2UISurfaceCompileInput {
  return JSON.parse(text) as A2UISurfaceCompileInput
}

function compile(input: A2UISurfaceCompileInput, options?: A2UICompileOptions): A2UICompileResult {
  return compileA2UISurface(input, options)
}

function codes(result: A2UICompileResult): readonly string[] {
  return result.ok ? [] : result.issues.map(issue => issue.code)
}

function surface(result: A2UICompileResult): A2UICompiledSurface {
  if (!result.ok) throw new Error(`expected a compiled surface, received ${JSON.stringify(result.issues)}`)
  return result.surface
}

const tree: A2UITreeComponentInput = {
  type: 'Column',
  children: [
    { type: 'Text', props: { text: 'hello' } },
    { id: 'cta', type: 'Button', action: { kind: 'event', name: 'go' } },
  ],
}

const flat: A2UISurfaceCompileInput = {
  surfaceId: 'flat',
  title: 'Flat',
  placement: 'sidebar',
  root: 'root',
  components: [
    { id: 'root', type: 'Column', children: ['leaf'] },
    { id: 'leaf', type: 'Text' },
  ],
}

const baseInput: A2UISurfaceCompileInput = { surfaceId: 'panel', title: 'Panel', placement: 'inline', tree }

describe('isValidSurfaceId', () => {
  it('accepts and rejects ids by the documented pattern', () => {
    expect(isValidSurfaceId('a')).toBe(true)
    expect(isValidSurfaceId('9.panel:one-two_x')).toBe(true)
    expect(isValidSurfaceId('a'.repeat(64))).toBe(true)
    expect(isValidSurfaceId('a'.repeat(65))).toBe(false)
    expect(isValidSurfaceId('')).toBe(false)
    expect(isValidSurfaceId('.leading')).toBe(false)
    expect(isValidSurfaceId('has space')).toBe(false)
  })
})

describe('BUILTIN_A2UI_CATALOG', () => {
  it('declares the built-in component vocabulary', () => {
    expect(BUILTIN_A2UI_COMPONENTS).toHaveLength(29)
    expect(BUILTIN_A2UI_CATALOG.id).toBe('dsh.a2ui.v1')
    expect(BUILTIN_A2UI_CATALOG.components).toBe(BUILTIN_A2UI_COMPONENTS)
  })
})

describe('compileA2UISurface', () => {
  it('flattens a nested tree in pre-order with deterministic ids', () => {
    const compiled = surface(compile(baseInput))
    expect(compiled.root).toBe('n0')
    expect(compiled.components.map(component => component.id)).toEqual(['n0', 'n1', 'cta'])
    expect(compiled.components[0]?.children).toEqual(['n1', 'cta'])
    expect(compiled.components[1]?.props).toEqual({ text: 'hello' })
    expect(compiled.dataModel).toEqual({})
    expect(compiled.catalogId).toBe('dsh.a2ui.v1')
  })

  it('never reuses an id the tree already names', () => {
    const compiled = surface(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      tree: { type: 'Column', children: [{ id: 'n0', type: 'Text' }] },
    }))
    expect(compiled.root).toBe('n1')
    expect(compiled.components.map(component => component.id)).toEqual(['n1', 'n0'])
  })

  it('compiles the flat adjacency list', () => {
    const compiled = surface(compile(flat))
    expect(compiled.root).toBe('root')
    expect(compiled.placement).toBe('sidebar')
    expect(compiled.components[0]?.children).toEqual(['leaf'])
  })

  it('rejects both, neither, and half a flat structure', () => {
    expect(codes(compile({ ...baseInput, root: 'n0', components: [] }))).toEqual(['CONFLICTING_STRUCTURE'])
    expect(codes(compile({ surfaceId: 'panel', title: 'Panel', placement: 'inline' }))).toEqual(['MISSING_STRUCTURE'])
    expect(codes(compile({ surfaceId: 'panel', title: 'Panel', placement: 'inline', root: 'n0' })))
      .toEqual(['INCOMPLETE_FLAT_STRUCTURE'])
    expect(codes(compile({ surfaceId: 'panel', title: 'Panel', placement: 'inline', components: [] })))
      .toEqual(['INCOMPLETE_FLAT_STRUCTURE'])
  })

  it('rejects an inadmissible surface id, title, and placement', () => {
    expect(codes(compile({ ...baseInput, surfaceId: 'bad id' }))).toContain('INVALID_SURFACE_ID')
    expect(codes(compile({ ...baseInput, title: '   ' }))).toContain('EMPTY_TITLE')
    expect(codes(compile(rawInput('{"surfaceId":"panel","title":"Panel","placement":"hud","tree":{"type":"Column"}}'))))
      .toContain('INVALID_PLACEMENT')
  })

  it('rejects an unknown catalog and an unknown component type', () => {
    expect(codes(compile({ ...baseInput, catalogId: 'nope' }))).toContain('UNKNOWN_CATALOG')
    expect(codes(compile({ ...baseInput, tree: { type: 'Widget' } }))).toContain('UNKNOWN_COMPONENT_TYPE')
  })

  it('compiles against a caller-registered catalog', () => {
    const options: A2UICompileOptions = { catalogs: [{ id: 'custom', components: ['Widget'] }] }
    expect(compile({ ...baseInput, catalogId: 'custom', tree: { type: 'Widget' } }, options).ok).toBe(true)
    expect(codes(compile({ ...baseInput, tree: { type: 'Column' } }, options))).toContain('UNKNOWN_CATALOG')
  })

  it('rejects duplicate ids, dangling children, and a missing root', () => {
    expect(codes(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'a',
      components: [{ id: 'a', type: 'Column' }, { id: 'a', type: 'Text' }],
    }))).toContain('DUPLICATE_COMPONENT_ID')
    expect(codes(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'a',
      components: [{ id: 'a', type: 'Column', children: ['ghost'] }],
    }))).toContain('UNKNOWN_CHILD')
    expect(codes(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'ghost',
      components: [{ id: 'a', type: 'Column' }],
    }))).toContain('INVALID_ROOT')
  })

  it('rejects a cyclic component graph', () => {
    expect(codes(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'a',
      components: [{ id: 'a', type: 'Column', children: ['b'] }, { id: 'b', type: 'Column', children: ['a'] }],
    }))).toContain('COMPONENT_CYCLE')
  })

  it('accepts a diamond graph and bounds its depth', () => {
    const diamond = {
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'top',
      components: [
        { id: 'top', type: 'Column', children: ['left', 'right'] },
        { id: 'left', type: 'Column', children: ['shared'] },
        { id: 'right', type: 'Column', children: ['shared'] },
        { id: 'shared', type: 'Text' },
      ],
    } satisfies A2UISurfaceCompileInput
    expect(compile(diamond).ok).toBe(true)
    expect(codes(compile(diamond, { limits: { maxComponents: 200, maxDepth: 2, maxDataBytes: 131_072, maxExpressionDepth: 12 } })))
      .toContain('MAX_DEPTH_EXCEEDED')
  })

  it('bounds the component count, surface bytes, and the data-model size', () => {
    expect(codes(compile(baseInput, { limits: { maxComponents: 1, maxDepth: 16, maxDataBytes: 131_072, maxExpressionDepth: 12 } })))
      .toContain('MAX_COMPONENTS_EXCEEDED')
    expect(codes(compile(baseInput, {
      limits: { maxComponents: 200, maxDepth: 16, maxDataBytes: 131_072, maxExpressionDepth: 12, maxSurfaceBytes: 10 },
    }))).toContain('MAX_SURFACE_BYTES_EXCEEDED')
    expect(codes(compile({ ...baseInput, dataModel: { a: 1 } }, {
      limits: { maxComponents: 200, maxDepth: 16, maxDataBytes: 2, maxExpressionDepth: 12 },
    }))).toContain('MAX_DATA_BYTES_EXCEEDED')
  })

  it('rejects a data model that is not a lossless JSON object', () => {
    expect(codes(compile(rawInput('{"surfaceId":"panel","title":"Panel","placement":"inline","dataModel":[],"tree":{"type":"Column"}}'))))
      .toContain('INVALID_DATA_MODEL')
  })

  it('rejects props that are not lossless JSON', () => {
    expect(codes(compile({
      ...baseInput,
      tree: { type: 'Text', props: { when: new Date() } },
    }))).toContain('INVALID_PROPS')
  })

  it('validates every pointer and expression a component declares', () => {
    const invalid = compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'root',
      components: [{
        id: 'root',
        type: 'Column',
        visible: { path: 'relative' },
        checks: [{ condition: JSON.parse('[1]') as never, message: 'nope' }],
        action: { kind: 'setData', patches: [{ path: 'bad', value: { path: '/ok' } }] },
        props: { bind: { path: 'bad' }, label: 'plain' },
      }],
    })
    expect(codes(invalid).filter(code => code === 'INVALID_POINTER')).toHaveLength(3)
    expect(codes(invalid)).toContain('INVALID_EXPRESSION')
  })

  it('validates event actions, unknown functions, and the expression depth', () => {
    const invalid = compile(rawInput(JSON.stringify({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'root',
      components: [{
        id: 'root',
        type: 'Button',
        action: {
          kind: 'event',
          name: 'go',
          context: { a: { call: 'nope', args: [] } },
          includePaths: ['bad'],
        },
        props: { deep: { call: 'add', args: [{ call: 'add', args: [] }] } },
      }],
    })), { limits: { maxComponents: 200, maxDepth: 16, maxDataBytes: 131_072, maxExpressionDepth: 0 } })
    expect(codes(invalid)).toContain('UNKNOWN_FUNCTION')
    expect(codes(invalid)).toContain('INVALID_POINTER')
    expect(codes(invalid)).toContain('MAX_EXPRESSION_DEPTH_EXCEEDED')
  })

  it('rejects root pointers in setData action patches at compile time', () => {
    expect(codes(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      tree: {
        type: 'Button',
        action: {
          kind: 'setData',
          patches: [
            { path: '', value: 1 },
            { path: '/', value: 2 },
          ],
        },
      },
    }))).toEqual(['INVALID_POINTER', 'INVALID_POINTER'])
  })

  it('rejects a dynamic value that is neither a binding nor a call', () => {
    const ambiguous = { path: '/a', extra: 1 }
    expect(codes(compile({
      ...baseInput,
      tree: { type: 'Text', visible: ambiguous },
    }))).toContain('INVALID_EXPRESSION')
  })

  it('keeps flatten-time issues beside validation issues', () => {
    const result = compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      tree: { type: 'Text', props: { when: new Date() }, visible: { path: 'bad' } },
    })
    expect(codes(result)).toEqual(['INVALID_PROPS', 'INVALID_POINTER'])
  })

  it('compiles components that declare visibility, checks, and nested props', () => {
    const compiled = surface(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'root',
      dataModel: { ok: true },
      components: [
        {
          id: 'root',
          type: 'Column',
          visible: { call: 'and', args: [true, { path: '/ok' }] },
          checks: [{ condition: true, message: 'always' }],
          props: { items: [{ path: '/rows' }], card: { bind: { path: '/a' }, label: 'x' } },
          children: ['leaf'],
        },
        { id: 'leaf', type: 'Text' },
      ],
    }))
    expect(compiled.components[0]?.visible).toEqual({ call: 'and', args: [true, { path: '/ok' }] })
    expect(compiled.components[0]?.checks).toEqual([{ condition: true, message: 'always' }])
  })

  it('carries tree-declared checks into the compiled surface', () => {
    const compiled = surface(compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      tree: {
        type: 'TextField',
        checks: [{ condition: { call: 'required', args: [{ path: '/name' }] }, message: 'required' }],
      },
    }))
    expect(compiled.components[0]?.checks).toHaveLength(1)
  })
})

describe('applyA2UISurfaceUpdate', () => {
  const current = surface(compile(baseInput))

  function update(change: A2UISurfaceUpdateInput, options?: A2UICompileOptions): A2UICompileResult {
    return applyA2UISurfaceUpdate(current, change, options)
  }

  it('returns an equivalent surface for an empty change', () => {
    const result = update({})
    expect(result.ok).toBe(true)
    expect(surface(result).components).toHaveLength(3)
  })

  it('replaces the title and placement', () => {
    const result = surface(update({ title: 'Renamed', placement: 'float' }))
    expect(result.title).toBe('Renamed')
    expect(result.placement).toBe('float')
  })

  it('replaces the structure from a tree', () => {
    const result = surface(update({ tree: { type: 'Card', children: [{ type: 'Text' }] } }))
    expect(result.root).toBe('n0')
    expect(result.components.map(component => component.type)).toEqual(['Card', 'Text'])
  })

  it('upserts components by id and re-roots the surface', () => {
    const result = surface(update({
      root: 'added',
      components: [
        { id: 'n1', type: 'Markdown' },
        { id: 'added', type: 'Text' },
      ],
    }))
    expect(result.root).toBe('added')
    expect(result.components.map(component => component.type)).toEqual(['Column', 'Markdown', 'Button', 'Text'])
  })

  it('replaces the whole component list on request', () => {
    const result = surface(update({ root: 'only', replaceComponents: true, components: [{ id: 'only', type: 'Text' }] }))
    expect(result.components.map(component => component.id)).toEqual(['only'])
  })

  it('re-roots without touching components', () => {
    expect(surface(update({ root: 'cta' })).root).toBe('cta')
  })

  it('upserts components without re-rooting', () => {
    const result = surface(update({ components: [{ id: 'n1', type: 'Markdown' }] }))
    expect(result.root).toBe('n0')
    expect(result.components.map(component => component.type)).toEqual(['Column', 'Markdown', 'Button'])
  })

  it('applies data patches over a replacement model', () => {
    const result = surface(update({
      replaceDataModel: { a: 1 },
      dataPatches: [{ path: '/b', value: 2 }, { path: '/a', remove: true }],
    }))
    expect(result.dataModel).toEqual({ b: 2 })
  })

  it('rejects a patch the model cannot accept', () => {
    const result = update({ dataPatches: [{ path: 'bad', value: 1 }] })
    expect(codes(result)).toEqual(['INVALID_POINTER'])
  })

  it('rejects a tree beside a component list or root', () => {
    expect(codes(update({ tree: { type: 'Text' }, components: [] }))).toEqual(['CONFLICTING_STRUCTURE'])
    expect(codes(update({ tree: { type: 'Text' }, root: 'n0' }))).toEqual(['CONFLICTING_STRUCTURE'])
  })

  it('rejects duplicate component ids within the same upsert batch', () => {
    expect(codes(update({
      components: [
        { id: 'dup', type: 'Text' },
        { id: 'dup', type: 'Markdown' },
      ],
    }))).toEqual(['DUPLICATE_COMPONENT_ID'])
  })

  it('re-validates the resulting surface', () => {
    expect(codes(update({ replaceComponents: true, root: 'only', components: [{ id: 'only', type: 'Widget' }] })))
      .toContain('UNKNOWN_COMPONENT_TYPE')
  })

  it('rejects a replacement tree whose props are not lossless JSON', () => {
    expect(codes(update({ tree: { type: 'Text', props: { when: new Date() } } }))).toEqual(['INVALID_PROPS'])
  })
})

describe('compile result values', () => {
  it('carries the caller data model into the compiled surface', () => {
    const dataModel: Record<string, JsonValue> = { rows: [{ id: 1 }] }
    const compiled = surface(compile({ ...baseInput, dataModel }))
    expect(compiled.dataModel).toBe(dataModel)
  })
})

describe('relative pointers inside a List', () => {
  /** One List item binding every relative-pointer position an item may declare. */
  const item = {
    type: 'Text',
    visible: { path: './enabled' },
    checks: [{ condition: { path: './enabled' }, message: 'nope' }],
    props: { text: { path: './name' }, bind: { path: './name' }, deep: { call: 'concat', args: [{ path: './name' }] } },
  }

  const listTree: A2UITreeComponentInput = {
    type: 'List',
    props: { itemsPath: '/rows' },
    children: [
      item,
      { type: 'Button', action: { kind: 'setData', patches: [{ path: './name', value: { path: './name' } }] } },
      { type: 'Button', action: { kind: 'event', name: 'pick', context: { name: { path: './name' } }, includePaths: ['./name'] } },
    ],
  }

  const listFlat: A2UISurfaceCompileInput = {
    surfaceId: 'flat',
    title: 'Flat',
    placement: 'inline',
    root: 'root',
    components: [
      { id: 'root', type: 'List', props: { itemsPath: '/rows' }, children: ['cell'] },
      { id: 'cell', type: 'Text', props: { text: { path: './name' } }, visible: { path: '.' } },
    ],
  }

  it('accepts a relative pointer on every position of a List item in tree syntax', () => {
    expect(codes(compile({ surfaceId: 'panel', title: 'Panel', placement: 'inline', tree: listTree }))).toEqual([])
  })

  it('accepts a relative pointer on a List item of a flat component list', () => {
    expect(codes(compile(listFlat))).toEqual([])
  })

  it('rejects a relative pointer that names a prototype member of a List item', () => {
    const invalid = compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      tree: { type: 'List', children: [{ type: 'Text', props: { text: { path: './__proto__' } } }] },
    })
    expect(codes(invalid)).toEqual(['INVALID_POINTER'])
  })

  it('rejects a relative pointer outside a List item, and on the List itself', () => {
    const invalid = compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'root',
      components: [
        { id: 'root', type: 'Column', children: ['list', 'outside'] },
        { id: 'list', type: 'List', visible: { path: './name' }, children: ['item'] },
        { id: 'item', type: 'Text', props: { text: { path: './name' } } },
        { id: 'outside', type: 'Text', props: { text: { path: './name' } } },
      ],
    })
    expect(invalid.ok ? [] : invalid.issues.map(issue => `${issue.path}:${issue.code}`)).toEqual([
      'components[1].visible.path:INVALID_POINTER',
      'components[3].props.text.path:INVALID_POINTER',
    ])
  })

  it('walks a List item every parent declares', () => {
    const compiled = compile({
      surfaceId: 'shared',
      title: 'Shared',
      placement: 'inline',
      root: 'root',
      components: [
        { id: 'root', type: 'Column', children: ['list', 'empty'] },
        { id: 'list', type: 'List', children: ['left', 'right'] },
        { id: 'left', type: 'Row', children: ['cell'] },
        { id: 'right', type: 'Row', children: ['cell'] },
        { id: 'cell', type: 'Text', props: { text: { path: './name' } } },
        { id: 'empty', type: 'List' },
      ],
    })
    expect(codes(compiled)).toEqual([])
  })

  it('walks a List child the surface never declares', () => {
    const invalid = compile({
      surfaceId: 'panel',
      title: 'Panel',
      placement: 'inline',
      root: 'root',
      components: [{ id: 'root', type: 'List', children: ['ghost'] }],
    })
    expect(codes(invalid)).toEqual(['UNKNOWN_CHILD'])
  })
})
