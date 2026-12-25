import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  BUILTIN_A2UI_FUNCTIONS,
  evaluateChecks,
  evaluateDynamicValue,
  resolveActionContext,
  type A2UIDynamicValue,
  type A2UIFunctionName,
} from '../src/index.ts'

const model: Readonly<Record<string, JsonValue>> = {
  a: { b: 2 },
  list: [1, 2],
  single: [1],
  numbers: [1, 2, 3],
  mixed: [1, 2, 'x'],
  empty: [],
  record: { a: 1, b: 2 },
  pair: { a: 1 },
  rows: [{ k: 1, t: 'abc' }, { k: 2, t: 'xyz' }, 'plain', { t: 'no key' }],
}

function call(name: A2UIFunctionName, ...args: A2UIDynamicValue[]): A2UIDynamicValue {
  return { call: name, args }
}

function path(pointer: string): A2UIDynamicValue {
  return { path: pointer }
}

function value(expression: A2UIDynamicValue, data: Readonly<Record<string, JsonValue>> = model): JsonValue | undefined {
  return evaluateDynamicValue(expression, data)
}

describe('evaluateDynamicValue', () => {
  it('returns JSON literals unchanged', () => {
    expect(value('text')).toBe('text')
    expect(value(7)).toBe(7)
    expect(value(true)).toBe(true)
    expect(value(null)).toBeNull()
  })

  it('reads pointers, scoped pointers, and addresses nothing as undefined', () => {
    expect(value(path('/a/b'))).toBe(2)
    expect(value(path('./b'))).toBeUndefined()
    expect(evaluateDynamicValue(path('./b'), model, { scopePrefix: '/a' })).toBe(2)
    expect(value(path('/missing'))).toBeUndefined()
  })

  it('stops at the call depth budget', () => {
    const nested = call('add', 1, call('add', 1, 1))
    expect(evaluateDynamicValue(nested, {}, { maxDepth: 2 })).toBe(3)
    expect(evaluateDynamicValue(nested, {}, { maxDepth: 1 })).toBe(3)
    expect(evaluateDynamicValue(nested, {}, { maxDepth: 0 })).toBeNull()
  })

  it('throws for a function name the language does not declare', () => {
    const unknown = JSON.parse('{"call":"nope","args":[]}') as A2UIDynamicValue
    expect(() => evaluateDynamicValue(unknown, {})).toThrow()
  })
})

describe('BUILTIN_A2UI_FUNCTIONS', () => {
  it('declares every built-in function name', () => {
    expect(BUILTIN_A2UI_FUNCTIONS.has('add')).toBe(true)
    expect(BUILTIN_A2UI_FUNCTIONS.size).toBe(45)
  })
})

describe('arithmetic functions', () => {
  it('applies binary operations to finite numbers', () => {
    expect(value(call('add', 1, 2))).toBe(3)
    expect(value(call('sub', 5, 2))).toBe(3)
    expect(value(call('mul', 3, 4))).toBe(12)
    expect(value(call('div', 9, 3))).toBe(3)
    expect(value(call('mod', 9, 4))).toBe(1)
    expect(value(call('pow', 2, 8))).toBe(256)
  })

  it('rejects division by zero and non-numeric operands', () => {
    expect(value(call('div', 1, 0))).toBeNull()
    expect(value(call('mod', 1, 0))).toBeNull()
    expect(value(call('add', 'x', 2))).toBeNull()
    expect(value(call('sub', 1, null))).toBeNull()
    expect(value(call('mul', Number.NaN, 2))).toBeNull()
  })

  it('normalizes non-finite and negative-zero results', () => {
    expect(value(call('pow', 10, 400))).toBeNull()
    expect(value(call('mul', -0, 1))).toBe(0)
  })

  it('applies variadic and unary numeric functions', () => {
    expect(value(call('min', 3, 1, 2))).toBe(1)
    expect(value(call('max', 3, 1, 2))).toBe(3)
    expect(value(call('min'))).toBeNull()
    expect(value(call('max', 1, 'x'))).toBeNull()
    expect(value(call('abs', -3))).toBe(3)
    expect(value(call('round', 1.6))).toBe(2)
    expect(value(call('floor', 1.6))).toBe(1)
    expect(value(call('ceil', 1.2))).toBe(2)
    expect(value(call('abs', 'x'))).toBeNull()
    expect(value(call('round', null))).toBeNull()
    expect(value(call('floor', 'x'))).toBeNull()
    expect(value(call('ceil', path('/missing')))).toBeNull()
  })

  it('clamps a value inside its bounds', () => {
    expect(value(call('clamp', 5, 1, 10))).toBe(5)
    expect(value(call('clamp', 0, 1, 10))).toBe(1)
    expect(value(call('clamp', 20, 1, 10))).toBe(10)
    expect(value(call('clamp', 5, 10, 1))).toBeNull()
    expect(value(call('clamp', 'x', 1, 10))).toBeNull()
    expect(value(call('clamp', 5, 'x', 10))).toBeNull()
    expect(value(call('clamp', 5, 1, 'x'))).toBeNull()
  })
})

describe('comparison and logic functions', () => {
  it('compares values structurally and numerically', () => {
    expect(value(call('eq', 1, 1))).toBe(true)
    expect(value(call('eq', path('/pair'), path('/pair')))).toBe(true)
    expect(value(call('neq', 1, 2))).toBe(true)
    expect(value(call('gt', 2, 1))).toBe(true)
    expect(value(call('gte', 1, 1))).toBe(true)
    expect(value(call('lt', 1, 2))).toBe(true)
    expect(value(call('lte', 1, 1))).toBe(true)
  })

  it('reports an unresolved operand as no comparison', () => {
    expect(value(call('eq', 1, path('/missing')))).toBeNull()
    expect(value(call('neq', path('/missing'), 1))).toBeNull()
    expect(value(call('gt', 'x', 1))).toBeNull()
    expect(value(call('gte', 1, null))).toBeNull()
    expect(value(call('lt', 'x', 1))).toBeNull()
    expect(value(call('lte', 1, 'x'))).toBeNull()
  })

  it('applies boolean logic and selection', () => {
    expect(value(call('and', true, 1, 'x'))).toBe(true)
    expect(value(call('and', true, 0))).toBe(false)
    expect(value(call('or', 0, ''))).toBe(false)
    expect(value(call('or', 0, 'x'))).toBe(true)
    expect(value(call('not', 0))).toBe(true)
    expect(value(call('not', 'x'))).toBe(false)
    expect(value(call('if', true, 'yes', 'no'))).toBe('yes')
    expect(value(call('if', 0, 'yes', 'no'))).toBe('no')
    expect(value(call('if', 1, 'yes'))).toBe('yes')
    expect(value(call('if', 0, 'yes'))).toBeNull()
    expect(value(call('coalesce', null, path('/missing'), 0, 5))).toBe(0)
    expect(value(call('coalesce', null, path('/missing')))).toBeNull()
  })
})

describe('string and format functions', () => {
  it('joins and formats text', () => {
    expect(value(call('concat', 'a', 1, true, null, path('/missing'), path('/pair')))).toBe('a1true{"a":1}')
    expect(value(call('formatString', 'Hello {} and {}', 'you', 'me'))).toBe('Hello you and me')
    expect(value(call('formatString', 'TP={0} ({1})', 4, 'FP8'))).toBe('TP=4 (FP8)')
    expect(value(call('formatString', 'Only {}', 'one', 'two'))).toBe('Only one')
    expect(value(call('formatString', 'No args'))).toBe('No args')
    expect(value(call('formatString', 5))).toBeNull()
  })

  it('formats numbers and percentages with a fixed locale', () => {
    expect(value(call('formatNumber', 1234))).toBe('1,234')
    expect(value(call('formatNumber', 1234.5678, 2))).toBe('1,234.57')
    expect(value(call('formatPercent', 0.256, 1))).toBe('25.6%')
    expect(value(call('formatNumber', 'x'))).toBeNull()
    expect(value(call('formatPercent', 0.5, 99))).toBeNull()
  })

  it('transforms, searches, and measures text', () => {
    expect(value(call('upper', 'ab'))).toBe('AB')
    expect(value(call('lower', 'AB'))).toBe('ab')
    expect(value(call('trim', ' a '))).toBe('a')
    expect(value(call('upper', 5))).toBeNull()
    expect(value(call('lower', null))).toBeNull()
    expect(value(call('trim', true))).toBeNull()
    expect(value(call('contains', 'abc', 'b'))).toBe(true)
    expect(value(call('contains', path('/list'), 2))).toBe(true)
    expect(value(call('contains', path('/list'), 3))).toBe(false)
    expect(value(call('contains', 'abc', 5))).toBeNull()
    expect(value(call('length', 'abc'))).toBe(3)
    expect(value(call('length', path('/list')))).toBe(2)
    expect(value(call('length', 5))).toBeNull()
  })
})

describe('collection functions', () => {
  it('counts arrays and records', () => {
    expect(value(call('count', path('/list')))).toBe(2)
    expect(value(call('count', path('/record')))).toBe(2)
    expect(value(call('count', 'x'))).toBeNull()
  })

  it('sums and averages numeric entries', () => {
    expect(value(call('sum', path('/mixed')))).toBe(3)
    expect(value(call('sum', path('/empty')))).toBe(0)
    expect(value(call('sum', 'x'))).toBeNull()
    expect(value(call('avg', path('/numbers')))).toBe(2)
    expect(value(call('avg', path('/empty')))).toBeNull()
    expect(value(call('avg', 'x'))).toBeNull()
  })

  it('reads one position or member', () => {
    expect(value(call('at', path('/list'), 1))).toBe(2)
    expect(value(call('at', path('/list'), 5))).toBeNull()
    expect(value(call('at', path('/list'), -1))).toBeNull()
    expect(value(call('at', path('/list'), 0.5))).toBeNull()
    expect(value(call('at', path('/list'), 'x'))).toBeNull()
    expect(value(call('at', path('/record'), 'a'))).toBe(1)
    expect(value(call('at', path('/record'), 'c'))).toBeNull()
    expect(value(call('at', path('/record'), 'constructor'))).toBeNull()
    expect(value(call('at', path('/record'), 'toString'))).toBeNull()
    expect(value(call('at', path('/record'), '__proto__'))).toBeNull()
    expect(value(call('at', 'x', 0))).toBeNull()
    expect(value(call('at', path('/record'), 0))).toBeNull()
  })

  it('filters records by equality and containment', () => {
    expect(value(call('filterEq', path('/rows'), 'k', 1))).toEqual([{ k: 1, t: 'abc' }])
    expect(value(call('filterEq', 'x', 'k', 1))).toBeNull()
    expect(value(call('filterEq', path('/rows'), 5, 1))).toBeNull()
    expect(value(call('filterEq', path('/rows'), 'k'))).toBeNull()
    expect(value(call('filterContains', path('/rows'), 't', 'b'))).toEqual([{ k: 1, t: 'abc' }])
    expect(value(call('filterContains', path('/rows'), 't', 5))).toBeNull()
    expect(value(call('filterContains', 'x', 't', 'b'))).toBeNull()
    expect(value(call('filterContains', path('/rows'), 5, 'b'))).toBeNull()
  })
})

describe('validation functions', () => {
  it('reports presence', () => {
    expect(value(call('required', 'x'))).toBe(true)
    expect(value(call('required', 0))).toBe(true)
    expect(value(call('required', ''))).toBe(false)
    expect(value(call('required', null))).toBe(false)
    expect(value(call('required', path('/empty')))).toBe(false)
    expect(value(call('required', path('/missing')))).toBe(false)
  })

  it('guards regular-expression validation', () => {
    expect(value(call('regex', 'abc', '^a'))).toBe(true)
    expect(value(call('regex', 'abc', '^b'))).toBe(false)
    expect(value(call('regex', 5, '^a'))).toBe(false)
    expect(value(call('regex', 'abc', 5))).toBe(false)
    expect(value(call('regex', 'abc', 'a'.repeat(129)))).toBe(false)
    expect(value(call('regex', 'abc', '['))).toBe(false)
    expect(value(call('regex', 'a'.repeat(1025), '^a+$'))).toBe(false)
    expect(value(call('regex', 'a'.repeat(30) + '!', '(a+)+$'))).toBe(false)
    expect(value(call('regex', 'a'.repeat(30) + '!', '(a*)*$'))).toBe(false)
    expect(value(call('regex', 'a'.repeat(30) + '!', '(a+)*$'))).toBe(false)
    expect(value(call('regex', 'a'.repeat(30) + '!', '(a|aa)+$'))).toBe(false)
    expect(value(call('regex', 'a'.repeat(30) + '!', '((a)+){2}$'))).toBe(false)
    expect(value(call('regex', 'aba', '([a-z])b\\1'))).toBe(false)
    expect(value(call('regex', 'aba', '(?<c>a)b\\k<c>'))).toBe(false)
    expect(value(call('regex', 'a|b', 'a\\|b'))).toBe(true)
    expect(value(call('regex', 'b', 'a|b'))).toBe(true)
    expect(value(call('regex', 'abc', '[a-z]+'))).toBe(true)
    expect(value(call('regex', 'foo', '(foo|bar)'))).toBe(true)
    expect(value(call('regex', 'a', '(a{1})'))).toBe(true)
    expect(value(call('regex', 'a', '(a{1,1})'))).toBe(true)
    expect(value(call('regex', 'a', 'a{not-a-quantifier}'))).toBe(false)
    expect(value(call('regex', 'ab', '(a)b)'))).toBe(false)
    expect(value(call('regex', 'foo', '^(?:foo|bar){1}$'))).toBe(true)
    expect(value(call('regex', 'a', '[\\]]'))).toBe(false)
    expect(value(call('regex', 'aa', '(a+)(a+)'))).toBe(true)
    expect(value(call('regex', 'ab', '(?:a|b)'))).toBe(true)
    expect(value(call('regex', 'a', 'a{1,}'))).toBe(true)
  })

  it('validates addresses, ranges, and lengths', () => {
    expect(value(call('email', 'a@b.co'))).toBe(true)
    expect(value(call('email', 'nope'))).toBe(false)
    expect(value(call('email', 5))).toBe(false)
    expect(value(call('range', 5, 1, 10))).toBe(true)
    expect(value(call('range', 0, 1, 10))).toBe(false)
    expect(value(call('range', 'x', 1, 10))).toBe(false)
    expect(value(call('range', 5, 'x', 10))).toBe(false)
    expect(value(call('range', 5, 1, 'x'))).toBe(false)
    expect(value(call('minLength', 'abc', 2))).toBe(true)
    expect(value(call('minLength', path('/single'), 2))).toBe(false)
    expect(value(call('minLength', 5, 2))).toBe(false)
    expect(value(call('minLength', 'abc', 'x'))).toBe(false)
    expect(value(call('maxLength', 'abc', 3))).toBe(true)
    expect(value(call('maxLength', path('/list'), 1))).toBe(false)
  })
})

describe('evaluateChecks', () => {
  it('returns one shared empty list when nothing fails', () => {
    const absent = evaluateChecks(undefined, {})
    const passing = evaluateChecks([{ condition: true, message: 'never' }], {})
    expect(absent).toEqual([])
    expect(passing).toBe(absent)
  })

  it('collects failing rules with their severity', () => {
    const failures = evaluateChecks([
      { condition: path('/ok'), message: 'passes' },
      { condition: path('/missing'), message: 'required', severity: 'warning' },
      { condition: false, message: 'failed' },
    ], { ok: true })
    expect(failures).toEqual([
      { message: 'required', severity: 'warning' },
      { message: 'failed', severity: 'error' },
    ])
  })
})

describe('resolveActionContext', () => {
  it('evaluates context expressions and includes pointers', () => {
    const context = resolveActionContext({
      kind: 'event',
      name: 'submit',
      context: { label: path('/name'), missing: path('/absent') },
      includePaths: ['/form', '/absent'],
    }, { name: 'Ada', form: { a: 1 } })
    expect(context).toEqual({ label: 'Ada', '/form': { a: 1 } })
  })

  it('accepts an action that declares neither context nor included paths', () => {
    expect(resolveActionContext({ kind: 'event', name: 'submit' }, {})).toEqual({})
  })

  it('defines an own __proto__ entry without touching a prototype', () => {
    const context = resolveActionContext({
      kind: 'event',
      name: 'submit',
      context: JSON.parse('{"__proto__": 1}') as Record<string, A2UIDynamicValue>,
    }, {})
    expect(Object.getPrototypeOf(context)).toBe(Object.prototype)
    expect(Object.keys(context)).toEqual(['__proto__'])
  })
})
