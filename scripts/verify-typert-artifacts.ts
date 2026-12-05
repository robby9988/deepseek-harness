/** Check Typert output consistency without claiming that source declarations are unchanged. */

import { resolve } from 'node:path'
import { assertWorkspaceArtifacts } from '../packages/typert/generator/src/artifact-files.ts'

/**
 * Verify the last completed workspace generation without regenerating it.
 * @param args - command arguments; this command accepts none.
 * @param root - workspace containing `.dsh-build` and package outputs.
 * @returns 0 for verified output, 1 for inconsistent output, or 2 for invalid arguments.
 */
export function main(args: readonly string[], root: string): number {
  if (args.length !== 0) {
    console.error('verify-typert-artifacts: expected no arguments')
    return 2
  }
  try {
    const generation = assertWorkspaceArtifacts(root)
    console.log(`verify-typert-artifacts: completed generation ${generation} matches its output files`)
    return 0
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error('Run pnpm run build:lib or pnpm run typecheck to regenerate before consuming Typert artifacts.')
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2), resolve(import.meta.dirname, '..'))
