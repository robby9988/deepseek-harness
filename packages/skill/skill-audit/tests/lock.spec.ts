/** `skills-lock.json` version 2 codec: strict parsing and canonical serialization. */
import { expect, it } from 'vitest'
import { SkillAuditError } from '../src/error.ts'
import { parseSkillsLock, stringifySkillsLock } from '../src/lock.ts'
import type { SkillsLockFile } from '../src/types.ts'

/** One entry that declares every field of the format. */
const fullEntry = {
  source: 'vercel-labs/skills',
  sourceType: 'github',
  computedHash: 'a'.repeat(64),
  sourceUrl: 'https://github.com/vercel-labs/skills',
  ref: 'main',
  commit: '0f1e2d3c4b5a',
  skillPath: 'skills/pdf',
  skillName: 'pdf',
  version: '1.2.3',
  via: 'dsh-index',
  computedHashScope: 'skill-file',
  wellKnownDigest: 'sha256:abc',
  installMode: 'copy',
} as const

/** Every optional field that must hold a string when present. */
const OPTIONAL_STRING_FIELDS = [
  'sourceUrl', 'ref', 'commit', 'skillPath', 'skillName', 'version', 'via', 'wellKnownDigest',
] as const

/** Assert that one document is rejected with `SKILL_AUDIT_INVALID_LOCK` and a matching message. */
function expectInvalidLock(raw: string, message: RegExp): void {
  expect(() => parseSkillsLock(raw)).toThrow(SkillAuditError)
  expect(() => parseSkillsLock(raw)).toThrow(message)
}

it('parses an entry that declares every field', () => {
  expect(parseSkillsLock(JSON.stringify({ version: 2, skills: { pdf: fullEntry } }))).toEqual({
    version: 2,
    skills: { pdf: fullEntry },
  })
})

it('parses an entry that declares only the required fields', () => {
  const entry = { source: './local/pdf', sourceType: 'local', computedHash: 'b'.repeat(64) }
  const lock = parseSkillsLock(JSON.stringify({ version: 2, skills: { pdf: entry } }))

  expect(lock).toEqual({ version: 2, skills: { pdf: entry } })
  expect(Object.keys(lock.skills.pdf ?? {})).toEqual(['source', 'sourceType', 'computedHash'])
})

it('drops fields the format does not define', () => {
  const lock = parseSkillsLock(JSON.stringify({
    version: 2,
    extra: 'ignored',
    skills: { pdf: { source: 's', sourceType: 'git', computedHash: 'h', extra: 'ignored' } },
  }))

  expect(lock).toEqual({ version: 2, skills: { pdf: { source: 's', sourceType: 'git', computedHash: 'h' } } })
})

it.each(['github', 'git', 'well-known', 'dsh-index', 'local'])('parses the %s source type', (sourceType) => {
  const lock = parseSkillsLock(JSON.stringify({ version: 2, skills: { pdf: { source: 's', sourceType, computedHash: 'h' } } }))

  expect(lock.skills.pdf?.sourceType).toBe(sourceType)
})

it('rejects invalid JSON with the parser failure as its cause', () => {
  expect.assertions(2)
  try {
    parseSkillsLock('{')
  } catch (error) {
    expect(error).toBeInstanceOf(SkillAuditError)
    expect(error).toMatchObject({ code: 'SKILL_AUDIT_INVALID_LOCK', cause: expect.any(SyntaxError) as Error })
  }
})

it.each([
  ['null', 'null'],
  ['an array', '[]'],
  ['a number', '2'],
  ['a string', '"lock"'],
])('rejects a document that is %s', (_case, raw) => {
  expectInvalidLock(raw, /document must be a JSON object/)
})

it.each([
  ['a lower version', '{"version":1,"skills":{}}', /version 1 skills-lock\.json is no longer supported/],
  ['a version string', '{"version":"2","skills":{}}', /version must be 2, not string/],
  ['an object version', '{"version":{},"skills":{}}', /version must be 2, not an object/],
  ['a null version', '{"version":null,"skills":{}}', /version must be 2, not null/],
  ['a missing version', '{"skills":{}}', /version must be 2, not undefined/],
])('rejects %s', (_case, raw, message) => {
  expectInvalidLock(raw, message)
})

it.each([
  ['null', '{"version":2,"skills":null}'],
  ['an array', '{"version":2,"skills":[]}'],
  ['a missing value', '{"version":2}'],
])('rejects skills that is %s', (_case, raw) => {
  expectInvalidLock(raw, /skills must be a JSON object/)
})

it.each([
  ['an array', '{"version":2,"skills":{"pdf":[]}}'],
  ['a string', '{"version":2,"skills":{"pdf":"local"}}'],
  ['null', '{"version":2,"skills":{"pdf":null}}'],
])('rejects an entry that is %s', (_case, raw) => {
  expectInvalidLock(raw, /skills\.pdf must be a JSON object/)
})

it.each([
  ['a missing source', '{"sourceType":"git","computedHash":"h"}'],
  ['an empty source', '{"source":"","sourceType":"git","computedHash":"h"}'],
  ['a numeric source', '{"source":7,"sourceType":"git","computedHash":"h"}'],
])('rejects %s', (_case, entry) => {
  expectInvalidLock(`{"version":2,"skills":{"pdf":${entry}}}`, /skills\.pdf\.source must be a non-empty string/)
})

it.each([
  ['an unknown source type', '{"source":"s","sourceType":"npm","computedHash":"h"}'],
  ['a missing source type', '{"source":"s","computedHash":"h"}'],
  ['a numeric source type', '{"source":"s","sourceType":1,"computedHash":"h"}'],
])('rejects %s', (_case, entry) => {
  expectInvalidLock(`{"version":2,"skills":{"pdf":${entry}}}`, /skills\.pdf\.sourceType is not a known source type/)
})

it.each([
  ['a missing computed hash', '{"source":"s","sourceType":"git"}'],
  ['an empty computed hash', '{"source":"s","sourceType":"git","computedHash":""}'],
  ['a numeric computed hash', '{"source":"s","sourceType":"git","computedHash":1}'],
])('rejects %s', (_case, entry) => {
  expectInvalidLock(`{"version":2,"skills":{"pdf":${entry}}}`, /skills\.pdf\.computedHash must be a non-empty string/)
})

it.each(OPTIONAL_STRING_FIELDS)('rejects a non-string %s', (field) => {
  expectInvalidLock(
    `{"version":2,"skills":{"pdf":{"source":"s","sourceType":"git","computedHash":"h","${field}":7}}}`,
    new RegExp(`skills\\.pdf\\.${field} must be a string`),
  )
  expectInvalidLock(
    `{"version":2,"skills":{"pdf":{"source":"s","sourceType":"git","computedHash":"h","${field}":null}}}`,
    new RegExp(`skills\\.pdf\\.${field} must be a string`),
  )
})

it('rejects an unknown computedHashScope and installMode', () => {
  expectInvalidLock(
    '{"version":2,"skills":{"pdf":{"source":"s","sourceType":"git","computedHash":"h","computedHashScope":"tree"}}}',
    /skills\.pdf\.computedHashScope must be "skill-file"/,
  )
  expectInvalidLock(
    '{"version":2,"skills":{"pdf":{"source":"s","sourceType":"git","computedHash":"h","installMode":"link"}}}',
    /skills\.pdf\.installMode must be "copy"/,
  )
})

it('serializes a lock file with sorted keys, two-space indent, and one trailing newline', () => {
  const lock: SkillsLockFile = {
    version: 2,
    skills: {
      zeta: { computedHash: 'h', source: 's', sourceType: 'local' },
      alpha: { computedHash: 'h2', source: 's2', sourceType: 'git' },
    },
  }

  expect(stringifySkillsLock(lock)).toBe([
    '{',
    '  "skills": {',
    '    "alpha": {',
    '      "computedHash": "h2",',
    '      "source": "s2",',
    '      "sourceType": "git"',
    '    },',
    '    "zeta": {',
    '      "computedHash": "h",',
    '      "source": "s",',
    '      "sourceType": "local"',
    '    }',
    '  },',
    '  "version": 2',
    '}',
    '',
  ].join('\n'))
})

it('sorts keys by the order the comparison a < b defines', () => {
  const lock = {
    version: 2,
    skills: {
      b: { source: 's', sourceType: 'local', computedHash: 'h' },
      B: { source: 's', sourceType: 'local', computedHash: 'h' },
      a: { source: 's', sourceType: 'local', computedHash: 'h' },
      '\u{1D49C}': { source: 's', sourceType: 'local', computedHash: 'h' },
      '\uFF3A': { source: 's', sourceType: 'local', computedHash: 'h' },
    },
  } as SkillsLockFile

  const parsed = JSON.parse(stringifySkillsLock(lock)) as { skills: Record<string, unknown> }
  expect(Object.keys(parsed.skills)).toEqual(['B', 'a', 'b', '\u{1D49C}', '\uFF3A'])
})

it('rejects prototype-pollution keys and empty skill names', () => {
  for (const key of ['__proto__', 'constructor', 'prototype', '']) {
    const raw = `{"version":2,"skills":{${JSON.stringify(key)}:{"source":"s","sourceType":"git","computedHash":"h"}}}`
    expectInvalidLock(raw, /is not allowed/)
  }
})

it('skips forbidden prototype keys during canonical serialization', () => {
  const polluted = Object.assign(Object.create(null) as Record<string, unknown>, {
    source: 's',
    sourceType: 'local',
    computedHash: 'h',
    constructor: 'evil',
  })
  const skills = Object.assign(Object.create(null) as Record<string, SkillsLockFile['skills'][string]>, {
    alpha: polluted,
  })
  const lock: SkillsLockFile = { version: 2, skills }
  const text = stringifySkillsLock(lock)
  expect(text).not.toContain('constructor')
})

it('round-trips a lock file through the canonical form', () => {
  const lock: SkillsLockFile = { version: 2, skills: { pdf: fullEntry } }
  const text = stringifySkillsLock(lock)

  expect(parseSkillsLock(text)).toEqual(lock)
  expect(stringifySkillsLock(parseSkillsLock(text))).toBe(text)
})
