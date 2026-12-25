/** Durable sidecar state: record keys, validated reads, and serialization. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readSkillManagerState, skillStateKey, stringifySkillManagerState, type SkillManagerState } from '../src/state.ts'

/** Every temp directory this file creates, removed after each test. */
const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skill-state-'))
  tempDirs.push(dir)
  return dir
}

it('keys a record by scope, workspace, and name', () => {
  expect(skillStateKey('user', undefined, 'demo')).toBe('["user",null,"demo"]')
  expect(skillStateKey('workspace', '/w', 'demo')).toBe('["workspace","/w","demo"]')
  expect(skillStateKey('session', undefined, 'demo')).toBe('["session",null,"demo"]')
})

it('reads a missing file as an empty state', async () => {
  expect(readSkillManagerState(join(await tempDir(), 'state.json'))).toEqual({ version: 1, skills: {} })
})

it('round-trips a complete state document', async () => {
  const file = join(await tempDir(), 'state.json')
  const state: SkillManagerState = {
    version: 1,
    skills: {
      '["user",null,"demo"]': {
        name: 'demo',
        scope: 'user',
        path: '/home/.dsh/skills/demo',
        enabled: false,
        modelInvocable: false,
        snapshots: [{ id: '1', digest: 'abc', createdAt: 7, version: '1.0.0', commit: 'deadbeef', source: 'https://example.test' }],
        lastAudit: { riskLevel: 'warn', digest: 'abc', companionScripts: ['run.sh'], findingCount: 2 },
        installedAt: 12345,
      },
      '["workspace","/w","scoped"]': {
        name: 'scoped',
        scope: 'workspace',
        workspacePath: '/w',
        path: '/w/.dsh/skills/scoped',
        enabled: true,
        snapshots: [],
      },
      '["session",null,"live"]': { name: 'live', scope: 'session', enabled: true, snapshots: [] },
    },
    externalPolicies: {
      pathfinder: {
        name: 'pathfinder',
        enabled: false,
        modelInvocable: false,
        description: 'Layered reasoning guides',
        source: 'bundled',
        provider: 'dsh-pathfinder',
        path: '/pkg/assets/pathfinder',
        userInvocable: true,
        packGuides: ['guides/engineering-architecture.md'],
        lastAudit: { riskLevel: 'clean', digest: 'def', companionScripts: [], findingCount: 0 },
      },
    },
    sessionUsage: {
      'session-1': {
        skills: {
          demo: { modelCount: 2, manualCount: 1, lastUsedAt: 999 },
        },
      },
    },
  }
  const serialized = stringifySkillManagerState(state)
  await writeFile(file, serialized, 'utf8')
  expect(serialized.endsWith('\n')).toBe(true)
  expect(readSkillManagerState(file)).toEqual(state)
})

it.each([
  ['malformed JSON', '{ not json'],
  ['a document of another version', '{"version":2,"skills":{}}'],
  ['a record with an unknown scope', '{"version":1,"skills":{"k":{"name":"demo","scope":"global","enabled":true,"snapshots":[]}}}'],
  ['a record without snapshots', '{"version":1,"skills":{"k":{"name":"demo","scope":"user","enabled":true}}}'],
  ['a sessionUsage entry with extra fields', '{"version":1,"skills":{},"sessionUsage":{"s":{"skills":{},"extra":1}}}'],
])('rejects %s', async (_label, raw) => {
  const file = join(await tempDir(), 'state.json')
  await writeFile(file, raw, 'utf8')
  expect(() => readSkillManagerState(file)).toThrow()
})

it('propagates a read failure other than a missing file', async () => {
  const dir = await tempDir()
  expect(() => readSkillManagerState(dir)).toThrow()
})
