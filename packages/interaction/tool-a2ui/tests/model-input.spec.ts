import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { readComponents, readDataPatches, readTree } from '../src/model-input.ts'

/**
 * Run one reader that has to reject its argument.
 * @param run - reader call under test.
 * @returns the violation the reader reported.
 */
function violation(run: () => unknown): string {
  try {
    run()
  } catch (thrown) {
    expect(thrown).toBeInstanceOf(ToolArgsError)
    return (thrown as ToolArgsError).violations.join('; ')
  }
  throw new Error('expected the reader to reject the argument')
}

/**
 * Build one node nested `depth` levels below its own children.
 * @param depth - number of container levels above the leaf.
 * @returns the nested authoring node.
 */
function nested(depth: number): unknown {
  return depth === 0 ? { type: 'Text' } : { type: 'Column', children: [nested(depth - 1)] }
}

/**
 * Build one expression nested `depth` calls deep.
 * @param depth - number of enclosing calls.
 * @returns the nested expression.
 */
function nestedCall(depth: number): unknown {
  return depth === 0 ? 1 : { call: 'add', args: [nestedCall(depth - 1)] }
}

describe('readTree', () => {
  it('reads a node with every authored member', () => {
    expect(readTree({
      id: 'root',
      type: 'Column',
      props: { gap: 8, label: { path: '/title' } },
      visible: { call: 'eq', args: [{ path: '/ready' }, true] },
      checks: [
        { condition: { path: '/ok' }, message: 'not ok' },
        { condition: true, message: 'warn', severity: 'warning' },
      ],
      action: {
        kind: 'event',
        name: 'submit',
        context: { value: { path: '/value' } },
        includePaths: ['/rows'],
        confirm: { title: 'Sure?', message: 'Confirm' },
      },
      children: [{ type: 'Text' }, { type: 'Button', action: { kind: 'setData', patches: [{ path: '/count', value: { call: 'add', args: [{ path: '/count' }, 1] } }] } }],
    }, 'tree')).toEqual({
      id: 'root',
      type: 'Column',
      props: { gap: 8, label: { path: '/title' } },
      visible: { call: 'eq', args: [{ path: '/ready' }, true] },
      checks: [
        { condition: { path: '/ok' }, message: 'not ok' },
        { condition: true, message: 'warn', severity: 'warning' },
      ],
      action: {
        kind: 'event',
        name: 'submit',
        context: { value: { path: '/value' } },
        includePaths: ['/rows'],
        confirm: { title: 'Sure?', message: 'Confirm' },
      },
      children: [
        { type: 'Text' },
        {
          type: 'Button',
          action: {
            kind: 'setData',
            patches: [{ path: '/count', value: { call: 'add', args: [{ path: '/count' }, 1] } }],
          },
        },
      ],
    })
  })

  it('reads a minimal node and drops every empty member', () => {
    expect(readTree({ type: 'Text', checks: [] }, 'tree')).toEqual({ type: 'Text' })
  })

  it('reads every literal an expression may hold', () => {
    expect(readTree({
      type: 'Text',
      props: { a: null, b: 'text', c: 1, d: false },
      visible: 'visible',
    }, 'tree')).toEqual({ type: 'Text', props: { a: null, b: 'text', c: 1, d: false }, visible: 'visible' })
  })
})

describe('readComponents', () => {
  it('reads a flat list with its child ids', () => {
    expect(readComponents([
      { id: 'r0', type: 'Column', children: ['t0'] },
      { id: 't0', type: 'Text', props: { text: { path: '/title' } }, visible: true, checks: [{ condition: false, message: 'never' }], action: { kind: 'event', name: 'pick' } },
    ], 'components')).toEqual([
      { id: 'r0', type: 'Column', children: ['t0'] },
      {
        id: 't0',
        type: 'Text',
        props: { text: { path: '/title' } },
        visible: true,
        checks: [{ condition: false, message: 'never' }],
        action: { kind: 'event', name: 'pick' },
      },
    ])
  })
})

describe('readDataPatches', () => {
  it('reads pointer writes and pointer removals', () => {
    expect(readDataPatches([
      { path: '/count', value: 1 },
      { path: '/rows/0', remove: true },
    ], 'dataPatches')).toEqual([
      { path: '/count', value: 1 },
      { path: '/rows/0', remove: true },
    ])
  })
})

describe('rejections', () => {
  const cases: readonly (readonly [string, () => unknown, string])[] = [
    ['a tree that is not an object', () => readTree([], 'tree'), 'tree must be a component node'],
    ['a node without a type', () => readTree({ id: 'root' }, 'tree'), 'tree.type must be a non-empty string'],
    ['a node with an empty type', () => readTree({ type: '' }, 'tree'), 'tree.type must be a non-empty string'],
    ['a node whose id is not a string', () => readTree({ id: 1, type: 'Text' }, 'tree'), 'tree.id must be a string'],
    ['a node whose props are not an object', () => readTree({ type: 'Text', props: 5 }, 'tree'), 'tree.props must be an object'],
    ['a node whose props are not JSON', () => readTree({ type: 'Text', props: { bad: undefined } }, 'tree'), 'tree.props must be an object'],
    ['a node whose visibility is not an expression', () => readTree({ type: 'Text', visible: [] }, 'tree'), 'tree.visible must be a dynamic value'],
    ['a pointer expression with an extra member', () => readTree({ type: 'Text', visible: { path: '/a', extra: 1 } }, 'tree'), 'tree.visible must be a dynamic value'],
    ['a pointer expression that is not a pointer', () => readTree({ type: 'Text', visible: { path: 5 } }, 'tree'), 'tree.visible must be a dynamic value'],
    ['a call expression with an unknown function', () => readTree({ type: 'Text', visible: { call: 'nope', args: [] } }, 'tree'), 'tree.visible.call must name a built-in function'],
    ['a call expression without an argument list', () => readTree({ type: 'Text', visible: { call: 'add' } }, 'tree'), 'tree.visible must be a dynamic value'],
    ['a call expression with an extra member', () => readTree({ type: 'Text', visible: { call: 'add', args: [], extra: 1 } }, 'tree'), 'tree.visible must be a dynamic value'],
    ['a call argument that is not an expression', () => readTree({ type: 'Text', visible: { call: 'add', args: [[]] } }, 'tree'), 'tree.visible.args[0] must be a dynamic value'],
    ['checks that are not a list', () => readTree({ type: 'Text', checks: 5 }, 'tree'), 'tree.checks must be an array of check rules'],
    ['a check that is not an object', () => readTree({ type: 'Text', checks: [1] }, 'tree'), 'tree.checks[0] must be a check rule'],
    ['a check without a message', () => readTree({ type: 'Text', checks: [{ condition: true }] }, 'tree'), 'tree.checks[0].message must be a string'],
    ['a check with an invalid severity', () => readTree({ type: 'Text', checks: [{ condition: true, message: 'x', severity: 'info' }] }, 'tree'), 'tree.checks[0].severity must be error or warning'],
    ['an action that is not an object', () => readTree({ type: 'Text', action: 5 }, 'tree'), 'tree.action must be an action'],
    ['an unknown action kind', () => readTree({ type: 'Text', action: { kind: 'noop' } }, 'tree'), 'tree.action.kind must be setData or event'],
    ['a setData action without patches', () => readTree({ type: 'Text', action: { kind: 'setData' } }, 'tree'), 'tree.action.patches must be an array of patches'],
    ['a patch that is not an object', () => readTree({ type: 'Text', action: { kind: 'setData', patches: [1] } }, 'tree'), 'tree.action.patches[0] must be a patch'],
    ['a patch without a pointer', () => readTree({ type: 'Text', action: { kind: 'setData', patches: [{ value: 1 }] } }, 'tree'), 'tree.action.patches[0].path must be a string'],
    ['an event action without a name', () => readTree({ type: 'Text', action: { kind: 'event', name: '' } }, 'tree'), 'tree.action.name must be a non-empty string'],
    ['an event context that is not an object', () => readTree({ type: 'Text', action: { kind: 'event', name: 'go', context: 5 } }, 'tree'), 'tree.action.context must be an object of expressions'],
    ['an event context member that is not an expression', () => readTree({ type: 'Text', action: { kind: 'event', name: 'go', context: { a: [] } } }, 'tree'), 'tree.action.context.a must be a dynamic value'],
    ['include paths that are not a list', () => readTree({ type: 'Text', action: { kind: 'event', name: 'go', includePaths: '/rows' } }, 'tree'), 'tree.action.includePaths must be an array of JSON pointers'],
    ['an include path that is not a string', () => readTree({ type: 'Text', action: { kind: 'event', name: 'go', includePaths: [1] } }, 'tree'), 'tree.action.includePaths[0] must be a string'],
    ['a confirmation that is not an object', () => readTree({ type: 'Text', action: { kind: 'event', name: 'go', confirm: 'sure' } }, 'tree'), 'tree.action.confirm must be an object'],
    ['a confirmation without a message', () => readTree({ type: 'Text', action: { kind: 'event', name: 'go', confirm: { title: 'Sure?' } } }, 'tree'), 'tree.action.confirm must carry string title and message'],
    ['children that are not a list', () => readTree({ type: 'Column', children: 5 }, 'tree'), 'tree.children must be an array of component nodes'],
    ['a child that is not a node', () => readTree({ type: 'Column', children: [5] }, 'tree'), 'tree.children[0] must be a component node'],
    ['a flat list that is not a list', () => readComponents({}, 'components'), 'components must be an array of components'],
    ['a flat entry that is not an object', () => readComponents([5], 'components'), 'components[0] must be a component'],
    ['a flat entry without an id', () => readComponents([{ type: 'Text' }], 'components'), 'components[0].id must be a string'],
    ['flat children that are not ids', () => readComponents([{ id: 'r0', type: 'Column', children: [1] }], 'components'), 'components[0].children[0] must be a string'],
    ['patches that are not a list', () => readDataPatches({}, 'dataPatches'), 'dataPatches must be an array of data patches'],
    ['a data patch that is not an object', () => readDataPatches([5], 'dataPatches'), 'dataPatches[0] must be a data patch'],
    ['a data patch without a pointer', () => readDataPatches([{ value: 1 }], 'dataPatches'), 'dataPatches[0].path must be a string'],
    ['a data patch whose value is not JSON', () => readDataPatches([{ path: '/a', value: undefined }], 'dataPatches'), 'dataPatches[0].value must be lossless JSON'],
  ]

  it.each(cases)('rejects %s', (_label, run, expected) => {
    expect(violation(run)).toBe(expected)
  })

  it('rejects a tree nested deeper than the reader walks', () => {
    expect(violation(() => readTree(nested(70), 'tree'))).toContain('is nested too deeply')
  })

  it('rejects an expression nested deeper than the reader walks', () => {
    expect(violation(() => readTree({ type: 'Text', visible: nestedCall(70) }, 'tree')))
      .toContain('is nested too deeply')
  })
})
