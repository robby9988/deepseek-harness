/** Read the workspace names and declared edges used by local development reports. */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { readWorkspaceManifests } from './workspace-manifests.ts'

const SECTIONS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'] as const

/** Manifest dependency sections retained separately in impact reports. */
export type DevDependencyKind = typeof SECTIONS[number]

/** One declared dependency, including external packages that have no local source. */
export interface DevDependency {
  readonly name: string
  readonly range: string
  readonly kind: DevDependencyKind
  readonly workspace: boolean
}

/** Current worktree facts about a package manager workspace member. */
export interface DevWorkspacePackage {
  readonly name: string
  readonly directory: string
  readonly manifestPath: string
  readonly dependencies: DevDependency[]
}

/** Local files a developer can read or select for one workspace member. */
export interface DevPackageDetails {
  readonly name: string
  readonly directory: string
  readonly manifestPath: string
  /** Explicit leaf configs only; an ordinary tsconfig does not establish an aggregate face. */
  readonly faces: Array<'host' | 'client' | 'unclassified'>
  readonly compilerProjects: string[]
  readonly docs: string[]
  /** Candidate entry files, not a claim that one Vitest config admits every listed file. */
  readonly tests: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Discover actual pnpm members and preserve all four dependency sections.
 * @param root - Absolute worktree root containing pnpm-workspace.yaml.
 * @param allowEmptyMembers - Permit a root-only inventory for an explicitly detected member deletion; false by default.
 * @returns Members sorted by directory, with duplicate names and malformed declarations rejected.
 */
export function readDevWorkspace(root: string, allowEmptyMembers = false): DevWorkspacePackage[] {
  const manifests = readWorkspaceManifests(root, allowEmptyMembers)
  const names = new Set<string>()
  for (const { dir, manifest } of manifests) {
    if (!isRecord(manifest) || typeof manifest.name !== 'string' || manifest.name.length === 0) {
      throw new Error(dir + '/package.json: expected a nonempty package name')
    }
    if (names.has(manifest.name)) throw new Error('duplicate workspace package name: ' + manifest.name)
    names.add(manifest.name)
  }
  return manifests.map(({ dir, manifest }) => {
    const dependencies: DevDependency[] = []
    for (const kind of SECTIONS) {
      const entries = manifest[kind]
      if (entries === undefined) continue
      if (!isRecord(entries)) throw new Error(dir + '/package.json: ' + kind + ' must be an object')
      for (const [name, range] of Object.entries(entries).sort(([left], [right]) => left.localeCompare(right))) {
        if (typeof range !== 'string') throw new Error(dir + '/package.json: ' + kind + '.' + name + ' must be a string')
        dependencies.push({ name, range, kind, workspace: names.has(name) })
      }
    }
    // Validated above; no fixture or package can enter the inventory without a name.
    const name = manifest.name
    if (name === undefined) throw new Error(dir + '/package.json: missing package name')
    return { name, directory: dir, manifestPath: posix.join(dir, 'package.json'), dependencies }
  })
}

/**
 * Find the most specific workspace member containing a repository-relative path.
 * @param packages - Current workspace inventory.
 * @param path - Forward-slash path from Git or workspace discovery.
 * @returns Owning member, or undefined for root infrastructure outside member directories.
 */
export function devPackageForPath(packages: readonly DevWorkspacePackage[], path: string): DevWorkspacePackage | undefined {
  if (path === 'package.json') return packages.find(pkg => pkg.directory === '.')
  return packages.filter(pkg => pkg.directory !== '.' && (path === pkg.directory || path.startsWith(pkg.directory + '/')))
    .sort((left, right) => right.directory.length - left.directory.length)[0]
}

/**
 * Find existing documentation, compiler configs, and candidate test entry files.
 * @param root - Absolute worktree root.
 * @param pkg - Member whose local files are described.
 * @param packages - Inventory used to exclude nested workspace members' tests.
 * @returns Repository-relative references without loading or executing any package.
 */
export function describeDevWorkspacePackage(
  root: string,
  pkg: DevWorkspacePackage,
  packages: readonly DevWorkspacePackage[],
): DevPackageDetails {
  const configs = ['tsconfig.json', 'tsconfig.host.json', 'tsconfig.client.json']
    .map(name => posix.join(pkg.directory, name)).filter(path => existsSync(join(root, path)))
  const faces: DevPackageDetails['faces'] = []
  if (configs.some(path => path.endsWith('/tsconfig.host.json') || path === 'tsconfig.host.json')) faces.push('host')
  if (configs.some(path => path.endsWith('/tsconfig.client.json') || path === 'tsconfig.client.json')) faces.push('client')
  if (faces.length === 0) faces.push('unclassified')
  const docs = new Set<string>()
  for (const name of ['README.md', 'README.zh.md']) {
    const path = posix.join(pkg.directory, name)
    if (existsSync(join(root, path))) docs.add(path)
  }
  let directory = pkg.directory
  while (true) {
    const path = posix.join(directory, 'AGENTS.md')
    if (existsSync(join(root, path))) docs.add(path)
    if (directory === '.') break
    directory = posix.dirname(directory)
  }
  const patterns = ['**/*.spec.{ts,tsx,mts,js,mjs}', '**/*.test.{ts,tsx,mts,js,mjs}', '**/*.e2e.{ts,tsx,mts,js,mjs}']
    .map(pattern => posix.join(pkg.directory, 'tests', pattern))
  const tests = globSync(patterns, {
    cwd: root,
    exclude: ['**/node_modules/**', '**/lib/**', '**/dist/**', '**/.git/**'],
  }).map(path => path.replaceAll('\\', '/'))
    .filter(path => devPackageForPath(packages, path)?.name === pkg.name)
    .sort()
  return {
    name: pkg.name, directory: pkg.directory, manifestPath: pkg.manifestPath,
    faces, compilerProjects: configs, docs: [...docs].sort(), tests,
  }
}

/**
 * Read root script names without executing package scripts.
 * @param root - Worktree root containing package.json.
 * @returns Script names usable by a planned pnpm invocation.
 */
export function devRootScriptNames(root: string): Set<string> {
  const value: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (!isRecord(value)) throw new Error('package.json must contain an object')
  if (value.scripts === undefined) return new Set()
  if (!isRecord(value.scripts) || Object.values(value.scripts).some(script => typeof script !== 'string')) {
    throw new Error('package.json scripts must be a string-valued object')
  }
  return new Set(Object.keys(value.scripts))
}

/**
 * Collect checked-in development instructions for root-level changes.
 * @param root - Worktree root.
 * @param path - Changed repository-relative path.
 * @returns Existing ancestor instruction files, nearest first.
 */
export function devInstructionsForPath(root: string, path: string): string[] {
  const docs: string[] = []
  let directory = dirname(path).replaceAll('\\', '/')
  while (true) {
    const instruction = posix.join(directory, 'AGENTS.md')
    if (existsSync(join(root, instruction))) docs.push(instruction)
    if (directory === '.') break
    directory = posix.dirname(directory)
  }
  return docs
}
