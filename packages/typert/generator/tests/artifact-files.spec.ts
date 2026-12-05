import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { assertWorkspaceArtifacts, TypertArtifactError, writePackageArtifacts, writeWorkspaceArtifacts } from '../src/artifact-files.ts'
import type { WorkspaceEmitResult } from '../src/workspace.ts'

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'typert-artifact-files-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, 'packages'))
  writeFileSync(join(root, 'tsconfig.host.json'), '{}\n')
  return root
}

function artifact(name: string, value: number, remote = false): WorkspaceEmitResult {
  return {
    package: `@fixture/${name}`,
    packageRoot: `packages/${name}`,
    face: 'host',
    exports: [],
    js: `export const value = ${String(value)}\n`,
    dts: `export declare const value: ${String(value)}\n`,
    ...(remote ? { remote: {
      js: `export const remote = ${String(value)}\n`,
      dts: `export declare const remote: ${String(value)}\n`,
      dtsMap: '{"version":3}\n',
    } } : {}),
  }
}

function state(root: string, name: string): string {
  return join(root, '.dsh-build', `typert-artifacts.${name}`)
}

describe('Typert artifact completion', () => {
  it('verifies a complete multi-package generation and gives identical rewrites new identities', () => {
    const root = workspace()
    const host = artifact('one', 1, true)
    const client = { ...artifact('one', 2), face: 'client' as const }
    const artifacts = [host, client, artifact('two', 3)]
    writeWorkspaceArtifacts(root, artifacts)
    const generation = assertWorkspaceArtifacts(root)

    expect(readFileSync(join(root, 'packages/one/lib/typert.host.js'), 'utf8')).toBe(host.js)
    expect(readFileSync(join(root, 'packages/one/lib/typert.client.js'), 'utf8')).toBe(client.js)
    expect(readFileSync(join(root, 'packages/one/lib/typert.remote-client.js'), 'utf8')).toBe(host.remote?.js)
    expect(existsSync(state(root, 'lock'))).toBe(false)
    expect(existsSync(`${state(root, 'json')}.pending`)).toBe(false)

    writeWorkspaceArtifacts(root, artifacts)

    expect(assertWorkspaceArtifacts(root)).not.toBe(generation)
    expect(() => assertWorkspaceArtifacts(root, generation)).toThrow('generation changed while artifacts were being consumed')
  })

  it('leaves no completed generation after one package changes and a later file write fails', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1), artifact('two', 1)])
    const blocked = join(root, 'packages/two/lib/typert.host.d.ts')
    rmSync(blocked)
    mkdirSync(blocked)

    expect(() => { writeWorkspaceArtifacts(root, [artifact('one', 2), artifact('two', 2)]) }).toThrow()

    expect(readFileSync(join(root, 'packages/one/lib/typert.host.js'), 'utf8')).toBe(artifact('one', 2).js)
    expect(() => assertWorkspaceArtifacts(root)).toThrow('no readable completed generation')
    expect(existsSync(state(root, 'lock'))).toBe(false)
    rmSync(blocked, { recursive: true })
    writeWorkspaceArtifacts(root, [artifact('one', 2), artifact('two', 2)])
    expect(assertWorkspaceArtifacts(root)).not.toBe('')
  })

  it('rejects failed obsolete-file cleanup and records successful removals', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1, true)])
    const obsolete = join(root, 'packages/one/lib/typert.remote-client.js')
    rmSync(obsolete)
    mkdirSync(obsolete)
    writeFileSync(join(obsolete, 'blocked'), 'not an artifact\n')

    expect(() => { writeWorkspaceArtifacts(root, [artifact('one', 2)]) }).toThrow()
    expect(() => assertWorkspaceArtifacts(root)).toThrow('no readable completed generation')
    rmSync(obsolete, { recursive: true })
    writeWorkspaceArtifacts(root, [artifact('one', 2)])
    expect(assertWorkspaceArtifacts(root)).not.toBe('')
    expect(existsSync(obsolete)).toBe(false)

    writeFileSync(obsolete, 'old remote\n')
    expect(() => assertWorkspaceArtifacts(root)).toThrow('obsolete artifact remains: packages/one/lib/typert.remote-client.js')
  })

  it('does not certify changed outputs when the completion record cannot be published', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1)])
    mkdirSync(`${state(root, 'json')}.pending`)

    expect(() => { writeWorkspaceArtifacts(root, [artifact('one', 2)]) }).toThrow()
    expect(readFileSync(join(root, 'packages/one/lib/typert.host.js'), 'utf8')).toBe(artifact('one', 2).js)
    expect(() => assertWorkspaceArtifacts(root)).toThrow('no readable completed generation')
    expect(existsSync(state(root, 'lock'))).toBe(false)
  })

  it('invalidates a complete workspace when the package writer updates only one contributor', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1), artifact('two', 1)])

    writePackageArtifacts(join(root, 'packages/one'), [artifact('one', 2)])

    expect(() => assertWorkspaceArtifacts(root)).toThrow('no readable completed generation')
    expect(readFileSync(join(root, 'packages/two/lib/typert.host.js'), 'utf8')).toBe(artifact('two', 1).js)
    writeWorkspaceArtifacts(root, [artifact('one', 2), artifact('two', 2)])
    expect(assertWorkspaceArtifacts(root)).not.toBe('')
  })

  it('keeps standalone package writes available without inventing a completed workspace', () => {
    const packageDir = mkdtempSync(join(tmpdir(), 'typert-standalone-'))
    onTestFinished(() => { rmSync(packageDir, { recursive: true, force: true }) })

    writePackageArtifacts(packageDir, [artifact('standalone', 1)])

    expect(readFileSync(join(packageDir, 'lib/typert.host.js'), 'utf8')).toBe(artifact('standalone', 1).js)
    expect(existsSync(state(packageDir, 'lock'))).toBe(false)
    expect(() => assertWorkspaceArtifacts(packageDir)).toThrow('no readable completed generation')
  })

  it('refuses competing workspace and package writers without removing the committed record', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1)])
    const record = readFileSync(state(root, 'json'), 'utf8')
    writeFileSync(state(root, 'lock'), `${String(process.pid)}\n`, { flag: 'wx' })

    expect(() => { writeWorkspaceArtifacts(root, [artifact('one', 2)]) }).toThrow(TypertArtifactError)
    expect(() => { writePackageArtifacts(join(root, 'packages/one'), [artifact('one', 3)]) }).toThrow('cannot acquire')
    expect(() => assertWorkspaceArtifacts(root)).toThrow('a writer is active or was interrupted')
    expect(readFileSync(state(root, 'json'), 'utf8')).toBe(record)
    expect(readFileSync(join(root, 'packages/one/lib/typert.host.js'), 'utf8')).toBe(artifact('one', 1).js)
    rmSync(state(root, 'lock'))
    expect(assertWorkspaceArtifacts(root)).not.toBe('')
  })

  it('rejects modified and missing artifact bytes', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1)])
    const path = join(root, 'packages/one/lib/typert.host.js')
    writeFileSync(path, 'different\n')
    expect(() => assertWorkspaceArtifacts(root)).toThrow('artifact differs from its completed generation: packages/one/lib/typert.host.js')
    rmSync(path)
    expect(() => assertWorkspaceArtifacts(root)).toThrow('cannot read packages/one/lib/typert.host.js')
  })

  it.each([
    ['invalid JSON', '{'],
    ['unsupported version', JSON.stringify({ version: 2, generation: 'one', files: [] })],
    ['missing files', JSON.stringify({ version: 1, generation: 'one' })],
    ['empty identity', JSON.stringify({ version: 1, generation: '', files: [] })],
    ['unsafe path', JSON.stringify({ version: 1, generation: 'one', files: [{ path: '../lib/typert.host.js', sha256: '0'.repeat(64) }] })],
    ['unknown digest', JSON.stringify({ version: 1, generation: 'one', files: [{ path: 'packages/one/lib/typert.host.js', sha256: 'bad' }] })],
    ['duplicate path', JSON.stringify({ version: 1, generation: 'one', files: Array.from({ length: 2 }, () => ({ path: 'packages/one/lib/typert.host.js', sha256: null })) })],
  ])('rejects a damaged completion record: %s', (_name, record) => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [artifact('one', 1)])
    writeFileSync(state(root, 'json'), record)

    expect(() => assertWorkspaceArtifacts(root)).toThrow(/invalid (?:completion record|artifact entry)/)
  })

  it('records an empty generated workspace without requiring any output directory', () => {
    const root = workspace()
    writeWorkspaceArtifacts(root, [])
    expect(assertWorkspaceArtifacts(root)).not.toBe('')
  })
})
