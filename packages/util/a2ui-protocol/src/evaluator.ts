/**
 * Pure evaluator for the declarative A2UI expression language. Every function
 * reads only its evaluated arguments and the surface data model, so one
 * expression can never mutate state, reach the network, or depend on the order
 * in which a renderer evaluates components.
 *
 * @module @deepseek-ai/dsh-util-a2ui-protocol/evaluator
 */

import { assertNever, deepEqualJson, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { getJsonPointer } from './pointer.ts'
import { DEFAULT_A2UI_LIMITS, type A2UIAction, type A2UICheckRule, type A2UIDynamicValue, type A2UIFunctionName } from './types.ts'

/** Every function name a compiled expression may call. */
export const BUILTIN_A2UI_FUNCTIONS: ReadonlySet<A2UIFunctionName> = new Set<A2UIFunctionName>([
  'add', 'sub', 'mul', 'div', 'mod', 'pow', 'min', 'max', 'abs', 'round', 'floor', 'ceil', 'clamp',
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'and', 'or', 'not', 'if', 'coalesce',
  'concat', 'formatString', 'formatNumber', 'formatPercent', 'upper', 'lower', 'trim', 'contains', 'length',
  'count', 'sum', 'avg', 'at', 'filterEq', 'filterContains',
  'required', 'regex', 'email', 'range', 'minLength', 'maxLength',
])

/** Longest regular-expression pattern the `regex` function compiles. */
const MAX_REGEX_PATTERN_LENGTH = 128

/** Longest input string the `regex` function tests. */
const MAX_REGEX_INPUT_LENGTH = 1024

/** Fixed formatting locale, so one expression renders the same text everywhere. */
const FORMAT_LOCALE = 'en-US'

/** Most fraction digits one formatting function accepts. */
const MAX_FRACTION_DIGITS = 20

/** Address pattern the `email` validation function accepts. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u

/** One evaluated argument; `undefined` means the expression resolved nothing. */
type Evaluated = JsonValue | undefined

/** Options every evaluator entry point accepts. */
export interface A2UIEvaluateOptions {
  /** Absolute pointer relative `./field` expressions resolve against. */
  readonly scopePrefix?: string
  /** Maximum call nesting one expression may reach. */
  readonly maxDepth?: number
}

/** One validation rule the data model currently fails. */
export interface A2UICheckFailure {
  /** Message the failing rule declares. */
  readonly message: string
  /** Presentation severity of the failing rule. */
  readonly severity: 'error' | 'warning'
}

/** Shared value returned when no rule fails, so an unchanged view keeps one reference. */
const NO_CHECK_FAILURES: readonly A2UICheckFailure[] = Object.freeze([])

/** Admit one finite number argument. */
function numberOf(value: Evaluated): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Admit one string argument. */
function stringOf(value: Evaluated): string | null {
  return typeof value === 'string' ? value : null
}

/** Admit one array argument. */
function arrayOf(value: Evaluated): readonly JsonValue[] | null {
  return Array.isArray(value) ? value : null
}

/** Admit one record argument. */
function recordOf(value: Evaluated): Record<string, JsonValue> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null
}

/** Normalize one computed number: a non-finite or negative-zero result is not lossless JSON. */
function numberResult(value: number): JsonValue {
  if (!Number.isFinite(value)) return null
  return Object.is(value, -0) ? 0 : value
}

/** JSON truthiness of one evaluated value. */
function isTruthy(value: Evaluated): boolean {
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== ''
}

/** Text form of one evaluated value; a missing value reads as empty text. */
function stringify(value: Evaluated): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

/**
 * Read a `{m}`, `{m,}`, or `{m,n}` quantifier starting at `{`.
 * @param pattern - full pattern source.
 * @param start - index of the opening `{`.
 * @returns the closing index and whether the quantifier can repeat more than once,
 *   or null when the braces do not form a numeric quantifier.
 */
function readBracedQuantifier(pattern: string, start: number): { readonly end: number; readonly repeatable: boolean } | null {
  const match = /^\{(\d+)(?:,(\d*))?\}/u.exec(pattern.slice(start))
  if (match === null) return null
  const min = Number(match[1])
  const rawMax = match[2]
  const repeatable = rawMax === undefined ? min > 1 : (rawMax === '' || Number(rawMax) > 1)
  return { end: start + match[0].length - 1, repeatable }
}

/**
 * Check whether a quantifier starts right after an atom or group.
 * @param pattern - full pattern source.
 * @param start - index right after the quantified token.
 * @returns the last index consumed and whether it can repeat more than once,
 *   or null when no quantifier follows.
 */
function readQuantifier(pattern: string, start: number): { readonly end: number; readonly repeatable: boolean } | null {
  const char = pattern.charAt(start)
  if (char === '+' || char === '*') return { end: start, repeatable: true }
  if (char === '{') return readBracedQuantifier(pattern, start)
  return null
}

/**
 * Reject regular-expression constructs that can cause catastrophic backtracking:
 * backreferences, nested repeatable quantifiers, and repeatable alternations.
 * @param pattern - candidate regular-expression source.
 * @returns true when the pattern passes the static safety checks.
 */
function isSafeRegexPattern(pattern: string): boolean {
  const stack: { hasQuantifier: boolean; hasAlternation: boolean }[] = []
  let inCharClass = false
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index)
    if (char === '\\') {
      const next = pattern.charAt(index + 1)
      if (!inCharClass && (/^[1-9]$/u.test(next) || next === 'k')) return false
      index += 1
      continue
    }
    if (inCharClass) {
      if (char === ']') inCharClass = false
      continue
    }
    if (char === '[') {
      inCharClass = true
      continue
    }
    if (char === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      continue
    }
    if (char === ')') {
      const group = stack.pop()
      if (group === undefined) continue
      const quantifier = readQuantifier(pattern, index + 1)
      if (quantifier !== null) {
        if (quantifier.repeatable && (group.hasQuantifier || group.hasAlternation)) return false
        index = quantifier.end
      }
      const parent = stack[stack.length - 1]
      if (parent !== undefined && (group.hasQuantifier || quantifier?.repeatable === true)) {
        parent.hasQuantifier = true
      }
      continue
    }
    if (char === '|') {
      const current = stack[stack.length - 1]
      if (current !== undefined) current.hasAlternation = true
      continue
    }
    const quantifier = readQuantifier(pattern, index)
    if (quantifier !== null) {
      const current = stack[stack.length - 1]
      if (current !== undefined && quantifier.repeatable) current.hasQuantifier = true
      index = quantifier.end
    }
  }
  return true
}

/**
 * Compile one validation pattern under the guards that keep `regex` bounded.
 * @param pattern - candidate regular-expression source.
 * @returns the compiled pattern, or null when it exceeds the length guard,
 *   fails static backtracking checks, or does not compile; a rejected pattern
 *   is a failed rule, never a thrown error.
 */
function compilePattern(pattern: string): RegExp | null {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH || !isSafeRegexPattern(pattern)) return null
  try {
    return new RegExp(pattern)
  } catch {
    // An invalid pattern fails the rule instead of breaking the surrounding render.
    return null
  }
}

/** Admit an optional fraction-digit count. */
function fractionDigitsOf(value: Evaluated): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_FRACTION_DIGITS ? value : null
}

/** One own member of a record argument; an absent member reads as `null`. */
function ownEntry(record: Readonly<Record<string, JsonValue>>, key: string): JsonValue | null {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] as JsonValue : null
}

/** Numeric entries of one array argument, ignoring entries that are not numbers. */
function numericEntries(value: Evaluated): readonly number[] | null {
  const array = arrayOf(value)
  if (array === null) return null
  return array.filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
}

/** Elements of one array whose own property matches a text predicate. */
function filterRecords(
  collection: Evaluated,
  key: Evaluated,
  matches: (candidate: string) => boolean,
): JsonValue | null {
  const array = arrayOf(collection)
  const name = stringOf(key)
  if (array === null || name === null) return null
  const filtered = array.filter((entry) => {
    const record = recordOf(entry)
    if (record === null || !Object.prototype.hasOwnProperty.call(record, name)) return false
    const candidate = record[name]
    return typeof candidate === 'string' && matches(candidate)
  })
  return [...filtered]
}

/**
 * Apply one built-in function to its already evaluated arguments.
 * @param name - function the expression called.
 * @param args - evaluated arguments, in declaration order.
 * @returns the function's JSON result; an operand the function cannot read
 *   yields `null` rather than a partial value.
 */
function applyFunction(name: A2UIFunctionName, args: readonly Evaluated[]): JsonValue {
  const first = args[0]
  const second = args[1]
  switch (name) {
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
    case 'mod':
    case 'pow': {
      const left = numberOf(first)
      const right = numberOf(second)
      if (left === null || right === null) return null
      if ((name === 'div' || name === 'mod') && right === 0) return null
      if (name === 'add') return numberResult(left + right)
      if (name === 'sub') return numberResult(left - right)
      if (name === 'mul') return numberResult(left * right)
      if (name === 'div') return numberResult(left / right)
      if (name === 'mod') return numberResult(left % right)
      return numberResult(left ** right)
    }
    case 'min':
    case 'max': {
      const numbers = args.map(numberOf)
      if (numbers.length === 0 || numbers.some(entry => entry === null)) return null
      const values = numbers.filter((entry): entry is number => entry !== null)
      return numberResult(name === 'min' ? Math.min(...values) : Math.max(...values))
    }
    case 'abs':
    case 'round':
    case 'floor':
    case 'ceil': {
      const value = numberOf(first)
      if (value === null) return null
      if (name === 'abs') return numberResult(Math.abs(value))
      if (name === 'round') return numberResult(Math.round(value))
      if (name === 'floor') return numberResult(Math.floor(value))
      return numberResult(Math.ceil(value))
    }
    case 'clamp': {
      const value = numberOf(first)
      const low = numberOf(second)
      const high = numberOf(args[2])
      if (value === null || low === null || high === null || low > high) return null
      return numberResult(Math.min(Math.max(value, low), high))
    }
    case 'eq':
    case 'neq': {
      if (first === undefined || second === undefined) return null
      const equal = deepEqualJson(first, second)
      return name === 'eq' ? equal : !equal
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const left = numberOf(first)
      const right = numberOf(second)
      if (left === null || right === null) return null
      if (name === 'gt') return left > right
      if (name === 'gte') return left >= right
      if (name === 'lt') return left < right
      return left <= right
    }
    case 'and':
      return args.every(isTruthy)
    case 'or':
      return args.some(isTruthy)
    case 'not':
      return !isTruthy(first)
    case 'if':
      return (isTruthy(first) ? second : args[2]) ?? null
    case 'coalesce':
      return args.find(entry => entry !== undefined && entry !== null) ?? null
    case 'concat':
      return args.map(stringify).join('')
    case 'formatString': {
      const template = stringOf(first)
      if (template === null) return null
      let index = 0
      return template.replace(/\{(\d*)\}/g, (_match, pos: string) => {
        const argIndex = pos === '' ? index : Number(pos)
        if (pos === '') index += 1
        return stringify(args[argIndex + 1])
      })
    }
    case 'formatNumber':
    case 'formatPercent': {
      const value = numberOf(first)
      const digits = args[1] === undefined ? 0 : fractionDigitsOf(args[1])
      if (value === null || digits === null) return null
      return new Intl.NumberFormat(FORMAT_LOCALE, {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
        ...name === 'formatPercent' ? { style: 'percent' } : {},
      }).format(value)
    }
    case 'upper':
    case 'lower':
    case 'trim': {
      const value = stringOf(first)
      if (value === null) return null
      if (name === 'upper') return value.toUpperCase()
      if (name === 'lower') return value.toLowerCase()
      return value.trim()
    }
    case 'contains': {
      const text = stringOf(first)
      const needle = stringOf(second)
      if (text !== null && needle !== null) return text.includes(needle)
      const array = arrayOf(first)
      return array === null ? null : array.some(entry => deepEqualJson(entry, second))
    }
    case 'length': {
      const text = stringOf(first)
      if (text !== null) return text.length
      const array = arrayOf(first)
      return array === null ? null : array.length
    }
    case 'count': {
      const array = arrayOf(first)
      if (array !== null) return array.length
      const record = recordOf(first)
      return record === null ? null : Object.keys(record).length
    }
    case 'sum': {
      const entries = numericEntries(first)
      return entries === null ? null : numberResult(entries.reduce((total, entry) => total + entry, 0))
    }
    case 'avg': {
      const entries = numericEntries(first)
      if (entries === null) return null
      if (entries.length === 0) return null
      return numberResult(entries.reduce((total, entry) => total + entry, 0) / entries.length)
    }
    case 'at': {
      const array = arrayOf(first)
      if (array !== null) {
        const index = numberOf(second)
        if (index === null || !Number.isInteger(index) || index < 0) return null
        return array[index] ?? null
      }
      const record = recordOf(first)
      const key = stringOf(second)
      if (record === null || key === null) return null
      return ownEntry(record, key)
    }
    case 'filterEq': {
      const array = arrayOf(first)
      const name = stringOf(second)
      if (array === null || name === null) return null
      const wanted = args[2]
      if (wanted === undefined) return null
      const filtered = array.filter((entry) => {
        const record = recordOf(entry)
        return record !== null && Object.prototype.hasOwnProperty.call(record, name) && deepEqualJson(record[name], wanted)
      })
      return [...filtered]
    }
    case 'filterContains': {
      const needle = stringOf(args[2])
      if (needle === null) return null
      return filterRecords(first, second, candidate => candidate.includes(needle))
    }
    case 'required':
      return first !== undefined && first !== null && first !== '' && !(Array.isArray(first) && first.length === 0)
    case 'regex': {
      const value = stringOf(first)
      const pattern = stringOf(second)
      if (value === null || pattern === null || value.length > MAX_REGEX_INPUT_LENGTH) return false
      const compiled = compilePattern(pattern)
      return compiled === null ? false : compiled.test(value)
    }
    case 'email': {
      const value = stringOf(first)
      return value === null ? false : EMAIL_PATTERN.test(value)
    }
    case 'range': {
      const value = numberOf(first)
      const low = numberOf(second)
      const high = numberOf(args[2])
      if (value === null || low === null || high === null) return false
      return value >= low && value <= high
    }
    case 'minLength':
    case 'maxLength': {
      const text = stringOf(first)
      const array = text === null ? arrayOf(first) : null
      const limit = numberOf(second)
      const size = text === null ? (array === null ? null : array.length) : text.length
      if (size === null || limit === null) return false
      return name === 'minLength' ? size >= limit : size <= limit
    }
    default:
      return assertNever(name, 'A2UI function')
  }
}

/**
 * Evaluate one expression at a given call depth.
 * @param expression - expression to evaluate.
 * @param dataModel - model every pointer reads.
 * @param scopePrefix - absolute pointer relative pointers resolve against.
 * @param maxDepth - maximum call nesting.
 * @param depth - current call nesting.
 * @returns the evaluated JSON value, or `undefined` when the expression
 *   addresses nothing or exceeds the depth budget.
 */
function evaluateAt(
  expression: A2UIDynamicValue,
  dataModel: Readonly<Record<string, JsonValue>>,
  scopePrefix: string | undefined,
  maxDepth: number,
  depth: number,
): Evaluated {
  if (expression === null || typeof expression !== 'object') return expression
  if ('path' in expression) return getJsonPointer(dataModel, expression.path, scopePrefix)
  if (depth > maxDepth) return undefined
  const args = expression.args.map(argument => evaluateAt(argument, dataModel, scopePrefix, maxDepth, depth + 1))
  return applyFunction(expression.call, args)
}

/**
 * Evaluate one declarative expression against a surface data model.
 * @param expression - expression to evaluate.
 * @param dataModel - model every pointer reads.
 * @param options - scope prefix for relative pointers and the depth budget.
 * @returns the evaluated JSON value, or `undefined` when the expression
 *   addresses nothing, calls an unknown function, or exceeds the depth budget.
 */
export function evaluateDynamicValue(
  expression: A2UIDynamicValue,
  dataModel: Readonly<Record<string, JsonValue>>,
  options: A2UIEvaluateOptions = {},
): JsonValue | undefined {
  const maxDepth = options.maxDepth ?? DEFAULT_A2UI_LIMITS.maxExpressionDepth
  return evaluateAt(expression, dataModel, options.scopePrefix, maxDepth, 0)
}

/**
 * Evaluate every validation rule of one component and collect the failures.
 * @param checks - rules to evaluate; an absent list fails nothing.
 * @param dataModel - model every pointer reads.
 * @param options - scope prefix for relative pointers and the depth budget.
 * @returns one entry per rule whose condition is not truthy, in declaration
 *   order; the shared empty list when every rule passes.
 */
export function evaluateChecks(
  checks: readonly A2UICheckRule[] | undefined,
  dataModel: Readonly<Record<string, JsonValue>>,
  options: A2UIEvaluateOptions = {},
): readonly A2UICheckFailure[] {
  if (checks === undefined) return NO_CHECK_FAILURES
  const failures: A2UICheckFailure[] = []
  for (const check of checks) {
    if (isTruthy(evaluateDynamicValue(check.condition, dataModel, options))) continue
    failures.push({ message: check.message, severity: check.severity ?? 'error' })
  }
  return failures.length === 0 ? NO_CHECK_FAILURES : failures
}

/**
 * Build the context one event action dispatches with.
 * @param action - declared event action.
 * @param dataModel - model every pointer reads.
 * @param options - scope prefix for relative pointers and the depth budget.
 * @returns one entry per declared context expression and per included pointer;
 *   an entry that resolves nothing is absent.
 */
export function resolveActionContext(
  action: Extract<A2UIAction, { readonly kind: 'event' }>,
  dataModel: Readonly<Record<string, JsonValue>>,
  options: A2UIEvaluateOptions = {},
): Record<string, JsonValue> {
  const context: Record<string, JsonValue> = {}
  const define = (key: string, value: JsonValue | undefined): void => {
    if (value === undefined) return
    Object.defineProperty(context, key, { value, enumerable: true, writable: true, configurable: true })
  }
  for (const [key, expression] of Object.entries(action.context ?? {})) {
    define(key, evaluateDynamicValue(expression, dataModel, options))
  }
  for (const path of action.includePaths ?? []) {
    define(path, getJsonPointer(dataModel, path, options.scopePrefix))
  }
  return context
}
