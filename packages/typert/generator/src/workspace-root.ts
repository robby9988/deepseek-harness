/** Filesystem-only lookup of the workspace that owns Typert build outputs. */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Locate the nearest directory containing both the Host aggregate and `packages/`.
 * @param start - directory inside a workspace or standalone package.
 * @returns the absolute workspace root, or undefined when no ancestor qualifies.
 */
export function locateWorkspaceRoot(start: string): string | undefined {
  let current = resolve(start)
  while (!existsSync(join(current, 'tsconfig.host.json')) || !existsSync(join(current, 'packages'))) {
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return current
}

/**
 * Find the workspace root that Typert generation runs against: the nearest
 * directory at or above `start` that holds both `tsconfig.host.json` and
 * `packages/`. A package's own Host face configuration does not qualify.
 * @param start - directory to search from, such as a bundle output or working directory.
 * @returns the absolute workspace root.
 * @throws If no ancestor of `start` qualifies.
 */
export function findWorkspaceRoot(start: string): string {
  const root = locateWorkspaceRoot(start)
  if (root === undefined) throw new Error(`typert-generator: cannot find workspace root above ${start}`)
  return root
}
