/** Describe a workspace member without loading its plugins or executing scripts. */

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveChangeScopeRoot } from './change-scope.ts'
import {
  describeDevWorkspacePackage,
  devPackageForPath,
  readDevWorkspace,
  type DevDependency,
  type DevDependencyKind,
  type DevPackageDetails,
} from './dev-workspace.ts'

/** Versioned references and declared relationships for one current workspace member. */
export interface DevDescribeReport {
  readonly formatVersion: 1
  readonly repositoryRoot: string
  readonly package: DevPackageDetails
  readonly dependencies: DevDependency[]
  readonly consumers: Array<{ readonly name: string; readonly directory: string; readonly section: DevDependencyKind }>
  /** Literal manifest export targets; generated targets may not exist before a build. */
  readonly exportTargets: string[]
  readonly limitations: string[]
}

function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (value === null || typeof value !== 'object') return []
  return Object.values(value).flatMap(exportTargets)
}

/**
 * Locate one workspace member by its exact name, directory, or contained file.
 * @param args - One package name or repository-relative path; absolute paths must remain in the repository.
 * @param cwd - Directory inside the Git worktree; relative selectors are repository-root-relative.
 * @returns Current manifest relationships and existing local documentation/test references.
 * @throws When the selector is absent, outside the repository, or belongs to no workspace member.
 */
export function describeDevPackage(args: string[], cwd: string): DevDescribeReport {
  const { positionals } = parseArgs({ args, options: {}, allowPositionals: true, strict: true })
  if (positionals.length !== 1 || positionals[0] === undefined || positionals[0].length === 0) {
    throw new Error('expected one workspace package name or repository-relative path')
  }
  const selector = positionals[0]
  const root = resolveChangeScopeRoot(cwd)
  const packages = readDevWorkspace(root)
  let pkg = packages.find(candidate => candidate.name === selector)
  if (pkg === undefined) {
    const absolute = isAbsolute(selector) ? resolve(selector) : resolve(root, selector)
    const path = relative(root, absolute).replaceAll('\\', '/')
    if (path === '..' || path.startsWith('../') || isAbsolute(path)) throw new Error('package path must remain inside the repository')
    pkg = path === '' ? packages.find(candidate => candidate.directory === '.') : devPackageForPath(packages, path)
    if (!existsSync(join(root, path))) throw new Error('package path does not exist: ' + selector)
  }
  if (pkg === undefined) throw new Error('no workspace package matches ' + JSON.stringify(selector))
  const manifest: unknown = JSON.parse(readFileSync(join(root, pkg.manifestPath), 'utf8'))
  const targets = typeof manifest === 'object' && manifest !== null && 'exports' in manifest ? exportTargets(manifest.exports) : []
  const name = pkg.name
  return {
    formatVersion: 1,
    repositoryRoot: root,
    package: describeDevWorkspacePackage(root, pkg, packages),
    dependencies: pkg.dependencies,
    consumers: packages.flatMap(consumer => consumer.dependencies.filter(dependency => dependency.workspace && dependency.name === name)
      .map(dependency => ({ name: consumer.name, directory: consumer.directory, section: dependency.kind }))),
    exportTargets: [...new Set(targets)].sort(),
    limitations: [
      'Relationships come from current named manifest dependencies, not source imports, generated declarations, or Cordis runtime composition.',
      'Compiler faces describe explicit leaf configs; an ordinary tsconfig needs aggregate review.',
      'Tests are candidate entry files. Use their owning test configuration; e2e, snapshots, platform tests, and built smokes are separate evidence.',
      'Export targets are declarations from package.json and can name artifacts that do not exist until built.',
    ],
  }
}

/**
 * Render a local package-description CLI response.
 * @param args - One package selector and optional --json.
 * @param cwd - Directory inside the Git worktree.
 * @returns JSON when requested, otherwise package relationships and local references.
 */
export function renderDevDescribe(args: string[], cwd: string): string {
  const { values, positionals } = parseArgs({ args, options: { json: { type: 'boolean', default: false } }, allowPositionals: true, strict: true })
  const report = describeDevPackage(positionals, cwd)
  if (values.json) return JSON.stringify(report, null, 2) + '\n'
  const lines = [report.package.name, 'Directory: ' + report.package.directory, 'Dependencies:']
  for (const dependency of report.dependencies) {
    lines.push('  ' + dependency.kind + ': ' + dependency.name + ' (' + dependency.range + (dependency.workspace ? ', workspace' : ', external') + ')')
  }
  lines.push('Declared consumers:')
  for (const consumer of report.consumers) lines.push('  ' + consumer.name + ' via ' + consumer.section)
  lines.push('Documentation:', ...report.package.docs.map(path => '  ' + path))
  lines.push('Compiler projects:', ...report.package.compilerProjects.map(path => '  ' + path))
  lines.push('Candidate tests:', ...report.package.tests.map(path => '  ' + path))
  lines.push('Limits:', ...report.limitations.map(message => '  ' + message))
  return lines.join('\n') + '\n'
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.stdout.write(renderDevDescribe(process.argv.slice(2), process.cwd()))
  } catch (error) {
    process.stderr.write('dev-describe: ' + (error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  }
}
