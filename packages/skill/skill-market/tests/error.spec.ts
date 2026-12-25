/** The typed tool failures the market's Remote failures become. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it } from 'vitest'
import { SKILL_MARKET_ERROR_CODES, SkillMarketError, skillMarketToolError } from '../src/error.ts'

it('carries its name, code, and cause', () => {
  const cause = new Error('why')
  const error = new SkillMarketError('nope', 'SKILL_MARKET_FAILED', { cause })
  expect([error.name, error.code, error.message, error.cause]).toEqual(['SkillMarketError', 'SKILL_MARKET_FAILED', 'nope', cause])
  expect(error).toBeInstanceOf(HarnessError)
})

it.each([
  ['skill-market/unknown-source', { sourceId: 'src' }, 'SKILL_MARKET_SOURCE_NOT_FOUND'],
  ['skill-market/invalid-source', { sourceId: 'src', reason: 'unknown source kind' }, 'SKILL_MARKET_INVALID_SOURCE'],
  ['skill-market/fetch-failed', { url: 'https://x.example', reason: 'network' }, 'SKILL_MARKET_FETCH_FAILED'],
  ['skill-market/invalid-index', { url: 'https://x.example', reason: 'unexpected-shape' }, 'SKILL_MARKET_INVALID_INDEX'],
  ['skill-market/unknown-entry', { sourceId: 'src', entryId: 'alpha' }, 'SKILL_MARKET_ENTRY_NOT_FOUND'],
] as const)('converts a %s failure', (code, details, expected) => {
  const remote = new RemoteError(code, 'the source refused the read', details)
  const error = skillMarketToolError(remote)
  expect(error).toBeInstanceOf(SkillMarketError)
  expect(error).toMatchObject({ code: expected, message: 'the source refused the read', cause: remote })
})

it('keeps a failure whose code it does not classify', () => {
  const harness = new HarnessError('nope', 'SOMETHING_ELSE')
  expect(skillMarketToolError(harness)).toBe(harness)
})

it.each([
  ['an Error', new Error('offline'), 'offline'],
  ['a bare value', 'boom', 'boom'],
])('reports %s as a failed read', (_case, thrown, message) => {
  const error = skillMarketToolError(thrown)
  expect(error).toBeInstanceOf(SkillMarketError)
  expect(error).toMatchObject({ code: 'SKILL_MARKET_FAILED', message, cause: thrown })
})

it('declares one tool code for every code it can carry', () => {
  const codes = new Set<string>(SKILL_MARKET_ERROR_CODES)
  expect(codes.size).toBe(SKILL_MARKET_ERROR_CODES.length)
  for (const code of SKILL_MARKET_ERROR_CODES) expect(new SkillMarketError('x', code).code).toBe(code)
})
