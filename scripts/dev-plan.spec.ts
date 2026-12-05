/** Real-Git regressions for read-only development planning and local package discovery. */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectChangeScope, renderChangeScope } from './change-scope.ts'
import { describeDevPackage, renderDevDescribe } from './dev-describe.ts'
import { createDevPlan, renderDevPlan } from './dev-plan.ts'
import { readDevWorkspace } from './dev-workspace.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function json(root: string, path: string, value: unknown): void {
  write(root, path, JSON.stringify(value, null, 2) + '\n')
}

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function commit(root: string): string {
  git(root, ['add', '--all'])
  git(root, ['commit', '-m', 'fixture'])
  return git(root, ['rev-parse', 'HEAD'])
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dev-plan-'))
  roots.push(root)
  const hooks = join(root, '.hooks')
  mkdirSync(hooks)
  git(root, ['init', '--initial-branch=master'])
  git(root, ['config', 'user.email', 'dev-plan@example.com'])
  git(root, ['config', 'user.name', 'Development Plan Tests'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  git(root, ['config', 'core.hooksPath', hooks])
  json(root, 'package.json', {
    name: '@fixture/root', private: true,
    scripts: Object.fromEntries(['doc-sync', 'typecheck', 'constraints', 'verify-package-dependencies', 'verify-cordis-config', 'build:native-system', 'build:native-windows']
      .map(name => [name, 'node SHOULD_NOT_EXECUTE.js'])),
    devDependencies: { '@fixture/feature': 'workspace:*' },
    // Deliberately different: pnpm-workspace.yaml owns membership, including benchmarks.
    workspaces: ['packages/*/*'],
  })
  write(root, 'pnpm-workspace.yaml', [
    'packages:', '  - vendor/*', '  - vendor/im/*', '  - packages/*/*', '  - apps/*',
    '  - native/system', '  - native/system/packages/*', '  - benchmarks', '  - website',
    "  - '!packages/core/excluded'", '',
  ].join('\n'))
  write(root, '.gitignore', '.hooks/\nignored.ts\n')
  write(root, 'AGENTS.md', '# Fixture instructions\n')
  write(root, 'scripts/AGENTS.md', '# Script instructions\n')
  const members: Array<[string, string, Record<string, Record<string, string>>]> = [
    ['vendor/base', '@fixture/base', {}],
    ['vendor/im/adapter', '@fixture/im', { optionalDependencies: { '@fixture/base': 'workspace:*' } }],
    ['packages/core/feature', '@fixture/feature', { dependencies: { '@fixture/base': 'workspace:*', 'external-library': '^1.0.0' } }],
    ['packages/core/independent', '@fixture/independent', {}],
    ['packages/core/excluded', '@fixture/excluded', {}],
    ['apps/client', '@fixture/app', { peerDependencies: { '@fixture/feature': 'workspace:*' } }],
    ['native/system', '@fixture/native', { dependencies: { '@fixture/base': 'workspace:*' } }],
    ['native/system/packages/platform', '@fixture/platform', { optionalDependencies: { '@fixture/native': 'workspace:*' } }],
    ['benchmarks', '@fixture/benchmarks', { devDependencies: { '@fixture/feature': 'workspace:*' } }],
    ['website', '@fixture/website', { devDependencies: { '@fixture/feature': 'workspace:*' } }],
  ]
  for (const [path, name, dependencies] of members) {
    json(root, path + '/package.json', { name, type: 'module', exports: { '.': { types: './lib/types/index.d.ts', import: './lib/index.js' } }, ...dependencies })
    write(root, path + '/src/index.ts', 'export const value = 1\n')
    write(root, path + '/tests/basic.spec.ts', 'export {}\n')
    write(root, path + '/README.md', '# ' + name + '\n')
    json(root, path + '/tsconfig.json', { compilerOptions: { strict: true }, include: ['src'] })
  }
  json(root, 'apps/client/tsconfig.host.json', { files: [] })
  json(root, 'apps/client/tsconfig.client.json', { files: [] })
  write(root, 'packages/core/feature/tests/behavior.e2e.ts', 'export {}\n')
  commit(root)
  return root
}

function repositoryState(root: string): Record<string, string> {
  return {
    head: git(root, ['rev-parse', 'HEAD']),
    status: git(root, ['status', '--porcelain=v2', '-z']),
    refs: git(root, ['for-each-ref', '--format=%(refname) %(objectname)']),
    index: readFileSync(join(root, '.git/index')).toString('base64'),
    config: readFileSync(join(root, '.git/config')).toString('base64'),
  }
}

describe('read-only development plan', () => {
  it('discovers actual pnpm members and propagates each dependency section with reasons', () => {
    const root = fixture()
    write(root, 'vendor/base/src/index.ts', 'export const value = 2\n')
    const plan = createDevPlan(['--base', 'HEAD'], root)
    const packages = new Map(plan.packages.map(pkg => [pkg.name, pkg]))
    expect(plan.analysis.mode).toBe('focused')
    expect(packages.get('@fixture/feature')?.reasons).toContainEqual({ kind: 'dependency', dependency: '@fixture/base', section: 'dependencies' })
    expect(packages.get('@fixture/im')?.reasons).toContainEqual({ kind: 'dependency', dependency: '@fixture/base', section: 'optionalDependencies' })
    expect(packages.get('@fixture/app')?.reasons).toContainEqual({ kind: 'dependency', dependency: '@fixture/feature', section: 'peerDependencies' })
    expect(packages.get('@fixture/benchmarks')?.reasons).toContainEqual({ kind: 'dependency', dependency: '@fixture/feature', section: 'devDependencies' })
    expect(packages.has('@fixture/native')).toBe(true)
    expect(packages.has('@fixture/platform')).toBe(true)
    expect(packages.has('@fixture/website')).toBe(true)
    expect(packages.has('@fixture/excluded')).toBe(false)
    expect(packages.has('@fixture/independent')).toBe(false)
    expect(packages.get('@fixture/app')?.faces).toEqual(['host', 'client'])
    expect(plan.checks.find(check => check.id === 'unit')).toMatchObject({
      command: { kind: 'vitest', args: ['run', './vendor/base/tests/basic.spec.ts'] }, needs: ['native', 'native-windows'],
    })
    expect(plan.checks.filter(check => check.id === 'native' || check.id === 'native-windows')).toMatchObject([
      { id: 'native', command: { kind: 'pnpm-script', script: 'build:native-system' } },
      { id: 'native-windows', command: { kind: 'pnpm-script', script: 'build:native-windows' } },
    ])
    expect(plan.manual.some(item => item.code === 'consumer-test-selection')).toBe(true)
    expect(plan.manual.some(item => item.code === 'built-artifacts')).toBe(true)
    for (let index = 1; index < plan.checks.length; index += 1) {
      expect(plan.checks[index]?.after).toEqual([plan.checks[index - 1]?.id])
    }
  })

  it('preserves all four path classes, ignores ignored files, and never executes or writes a plan', () => {
    const root = fixture()
    const base = git(root, ['rev-parse', 'HEAD'])
    write(root, 'vendor/base/src/index.ts', 'export const committed = true\n')
    commit(root)
    write(root, 'packages/core/feature/src/index.ts', 'export const staged = true\n')
    git(root, ['add', 'packages/core/feature/src/index.ts'])
    write(root, 'apps/client/src/index.ts', 'export const unstaged = true\n')
    write(root, 'website/tests/new.spec.ts', 'export {}\n')
    write(root, 'ignored.ts', 'export const ignored = true\n')
    const before = repositoryState(root)
    const plan = createDevPlan(['--base', base], root)
    expect(plan.scope.paths).toEqual({
      committed: ['vendor/base/src/index.ts'], staged: ['packages/core/feature/src/index.ts'],
      unstaged: ['apps/client/src/index.ts'], untracked: ['website/tests/new.spec.ts'],
    })
    expect(repositoryState(root)).toEqual(before)
    expect(JSON.parse(renderChangeScope(['--base', base], root))).toEqual(collectChangeScope(['--base', base], root))
    expect(renderDevPlan(['--base', base, '--json'], root)).toBe(JSON.stringify(plan, null, 2) + '\n')
    expect(existsSync(join(root, 'SHOULD_NOT_EXECUTE.js'))).toBe(false)
  })

  it('keeps documentation-only plans focused and leaves runtime consumers out', () => {
    const root = fixture()
    write(root, 'packages/core/feature/README.md', '# Updated documentation\n')
    const plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.analysis.mode).toBe('focused')
    expect(plan.packages.map(pkg => pkg.name)).toEqual(['@fixture/feature'])
    expect(plan.checks.map(check => check.command)).toEqual([{ kind: 'pnpm-script', script: 'doc-sync', args: [] }])
    expect(plan.manual).toEqual([])
  })

  it.each([false, true])('keeps translation sidecars on documentation checks (paired documents changed: %s)', (changeDocuments) => {
    const root = fixture()
    write(root, 'docs/development.md', '# Development guide\n')
    write(root, 'docs/development.zh.md', '# Development guide\n')
    write(root, 'docs/development.i18n.yaml', '/development-guide:\n  en: 1111111111111111\n  zh: 1111111111111111\n')
    commit(root)
    if (changeDocuments) {
      write(root, 'docs/development.md', '# Development guide\n\nUpdated instructions.\n')
      write(root, 'docs/development.zh.md', '# Development guide\n\n更新后的说明。\n')
    }
    write(root, 'docs/development.i18n.yaml', '/development-guide:\n  en: 2222222222222222\n  zh: 2222222222222222\n')

    const plan = createDevPlan(['--base', 'HEAD'], root)

    expect(plan.scope.paths.unstaged).toContain('docs/development.i18n.yaml')
    expect(plan.analysis.mode).toBe('focused')
    expect(plan.analysis.escalations).toEqual([])
    expect(plan.checks.map(check => check.command)).toEqual([{ kind: 'pnpm-script', script: 'doc-sync', args: [] }])
    expect(plan.manual).toEqual([])
  })

  it('reports clean trees without invented work and requires an explicit valid base', () => {
    const root = fixture()
    const plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.analysis.mode).toBe('none')
    expect(plan.packages).toEqual([])
    expect(plan.checks).toEqual([])
    expect(() => createDevPlan([], root)).toThrow('missing required --base')
    expect(() => createDevPlan(['--base', 'does-not-exist'], root)).toThrow('does not resolve to a commit')
    expect(() => renderDevPlan(['--base', 'HEAD', '--execute'], root)).toThrow()
    expect(renderDevPlan(['--base', 'HEAD'], root)).toContain('does not execute')
  })

  it('marks renamed or deleted manifests as incomplete instead of losing their consumers silently', () => {
    const root = fixture()
    renameSync(join(root, 'packages/core/feature'), join(root, 'packages/core/renamed'))
    const plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.analysis.mode).toBe('conservative')
    expect(plan.analysis.inventoryStatus).toBe('incomplete')
    expect(plan.analysis.escalations).toContainEqual(expect.objectContaining({
      code: 'missing-manifest', paths: ['packages/core/feature/package.json'],
    }))
    expect(plan.packages.find(pkg => pkg.name === '@fixture/feature')?.directory).toBe('packages/core/renamed')
    expect(plan.packages.find(pkg => pkg.name === '@fixture/independent')?.reasons).toContainEqual({ kind: 'conservative', code: 'workspace-wide-review' })
  })

  it('still reports incomplete impact when every member manifest has been deleted', () => {
    const root = fixture()
    for (const path of ['vendor', 'packages', 'apps', 'native', 'benchmarks', 'website']) {
      rmSync(join(root, path), { recursive: true })
    }
    const plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.analysis.mode).toBe('conservative')
    expect(plan.analysis.inventoryStatus).toBe('incomplete')
    expect(plan.packages.map(pkg => pkg.name)).toEqual(['@fixture/root'])
    expect(plan.manual.some(item => item.code === 'missing-manifest')).toBe(true)
    expect(() => readDevWorkspace(root)).toThrow('matched no workspace manifests')
  })

  it.each([
    ['packages/core/feature/src/index.ts', "export {}\ndeclare module '@fixture/base' { interface Scope { value: string } }\n", 'ambient-types'],
    ['packages/core/feature/src/globals.d.ts', 'interface Shared { value: string }\n', 'ambient-types'],
    ['scripts/gen-new.ts', 'export const generate = () => 1\n', 'generator'],
    ['packages/core/feature/cordis.yml', '- name: example\n', 'configuration'],
    ['opaque.bin', '\u0000fixture', 'unowned-path'],
  ])('widens %s and reports the reason', (path, content, code) => {
    const root = fixture()
    write(root, path, content)
    const plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.analysis.mode).toBe('conservative')
    expect(plan.analysis.escalations.some(item => item.code === code && item.paths.includes(path))).toBe(true)
    expect(plan.checks.some(check => check.command.kind === 'pnpm-script' && check.command.script === 'constraints')).toBe(true)
  })

  it('does not mistake a string mentioning declare module for declaration merging', () => {
    const root = fixture()
    write(root, 'packages/core/feature/src/index.ts', 'export const text = "declare module example"\n')
    expect(createDevPlan(['--base', 'HEAD'], root).analysis.mode).toBe('focused')
  })

  it('marks explicit non-HEAD comparisons as worktree metadata, not checkout-at-head evidence', () => {
    const root = fixture()
    const base = git(root, ['rev-parse', 'HEAD'])
    write(root, 'packages/core/feature/src/index.ts', 'export const changed = true\n')
    const head = commit(root)
    const plan = createDevPlan(['--base', base, '--head', head], root)
    expect(plan.scope.resolved.headSha).toBe(head)
    expect(plan.analysis.inventoryStatus).toBe('incomplete')
    expect(plan.analysis.escalations.some(item => item.code === 'worktree-inventory')).toBe(true)
  })

  it.each(['build:native-system', 'build:native-windows'])('keeps missing %s preparation and unknown test tiers explicit', (preparation) => {
    const root = fixture()
    write(root, 'packages/core/feature/src/index.ts', 'export const changed = true\n')
    let plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.manual).toContainEqual(expect.objectContaining({ code: 'other-test-config', paths: ['packages/core/feature/tests/behavior.e2e.ts'] }))
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    Reflect.deleteProperty(manifest.scripts, preparation)
    json(root, 'package.json', manifest)
    plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.checks.some(check => check.id === 'unit')).toBe(false)
    expect(plan.manual).toContainEqual(expect.objectContaining({ code: 'missing-check-script', paths: ['package.json#scripts.' + preparation] }))
  })

  it('keeps option-like and spaced test paths in literal argv entries', () => {
    const root = fixture()
    write(root, 'scripts/--reporter strange.spec.ts', 'export {}\n')
    const plan = createDevPlan(['--base', 'HEAD'], root)
    expect(plan.checks.find(check => check.id === 'unit')?.command).toEqual({
      kind: 'vitest', args: ['run', './scripts/--reporter strange.spec.ts'],
    })
  })

  it('rejects malformed manifest dependency sections at the file boundary', () => {
    const root = fixture()
    json(root, 'packages/core/feature/package.json', { name: '@fixture/feature', dependencies: [] })
    expect(() => readDevWorkspace(root)).toThrow('dependencies must be an object')
  })
})

describe('workspace package description', () => {
  it('resolves exact package names and contained paths with current relationships and useful local references', () => {
    const root = fixture()
    const report = describeDevPackage(['@fixture/feature'], root)
    expect(report.formatVersion).toBe(1)
    expect(report.package.directory).toBe('packages/core/feature')
    expect(report.package.docs).toContain('packages/core/feature/README.md')
    expect(report.package.docs).toContain('AGENTS.md')
    expect(report.package.tests).toContain('packages/core/feature/tests/behavior.e2e.ts')
    expect(report.package.faces).toEqual(['unclassified'])
    expect(report.dependencies).toContainEqual({ name: 'external-library', range: '^1.0.0', kind: 'dependencies', workspace: false })
    expect(report.consumers).toContainEqual({ name: '@fixture/benchmarks', directory: 'benchmarks', section: 'devDependencies' })
    expect(report.exportTargets).toEqual(['./lib/index.js', './lib/types/index.d.ts'])
    expect(describeDevPackage(['packages/core/feature/src/index.ts'], join(root, 'apps/client'))).toEqual(report)
    expect(renderDevDescribe(['@fixture/feature', '--json'], root)).toBe(JSON.stringify(report, null, 2) + '\n')
  })

  it('keeps nested native packages separate and rejects excluded or nonexistent selectors', () => {
    const root = fixture()
    const parent = describeDevPackage(['native/system'], root)
    expect(parent.package.tests).toEqual(['native/system/tests/basic.spec.ts'])
    expect(describeDevPackage(['native/system/packages/platform'], root).package.name).toBe('@fixture/platform')
    expect(() => describeDevPackage(['packages/core/excluded'], root)).toThrow('no workspace package')
    expect(() => describeDevPackage(['missing'], root)).toThrow('does not exist')
    expect(() => describeDevPackage(['../outside'], root)).toThrow('inside the repository')
    expect(() => describeDevPackage([], root)).toThrow('expected one')
    expect(() => renderDevDescribe(['@fixture/feature', '--execute'], root)).toThrow()
  })
})
