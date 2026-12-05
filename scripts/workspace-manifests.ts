/** Discover package manifests from the package manager's workspace declaration. */

import { globSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { PackageManifest, WorkspaceManifest } from './check-workspace-constraints.ts'

/**
 * Read the root manifest and every member declared by pnpm-workspace.yaml.
 * @param repositoryRoot - Repository or fixture root containing the workspace declaration.
 * @param allowEmptyMembers - Return only the root after every member was removed; false by default.
 * @returns Manifests with normalized repository-relative directories.
 * @throws When the declaration is invalid, or matches no members while allowEmptyMembers is false.
 */
export function readWorkspaceManifests(repositoryRoot: string, allowEmptyMembers = false): WorkspaceManifest[] {
  const config = loadYaml(readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8'))
  if (typeof config !== 'object' || config === null || !('packages' in config)
    || !Array.isArray(config.packages) || config.packages.length === 0
    || !config.packages.every((member: unknown): member is string => typeof member === 'string' && member.length > 0)) {
    throw new Error('pnpm-workspace.yaml: packages must be a non-empty list of workspace patterns')
  }
  const patterns = config.packages.filter(member => !member.startsWith('!')).map(member => `${member}/package.json`)
  const exclude = config.packages.filter(member => member.startsWith('!')).map(member => `${member.slice(1)}/package.json`)
  const paths = globSync(patterns, {
    cwd: repositoryRoot,
    exclude: ['**/node_modules/**', '**/.git/**', ...exclude],
  }).map(path => path.replaceAll('\\', '/'))
  if (paths.length === 0 && !allowEmptyMembers) throw new Error('pnpm-workspace.yaml: packages matched no workspace manifests')
  return [...new Set(['package.json', ...paths])].sort().map(path => ({
    dir: dirname(path).replaceAll('\\', '/'),
    manifest: JSON.parse(readFileSync(join(repositoryRoot, path), 'utf8')) as PackageManifest,
  }))
}
