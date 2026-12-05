/** Run a consumer only when one Typert generation remains consistent across its lifetime. */

import { spawn } from 'node:child_process'
import { assertWorkspaceArtifacts } from '../packages/typert/generator/src/artifact-files.ts'

/**
 * Run a command between two checks of the same completed Typert generation.
 * The child receives argv directly and inherits stdio; no shell parses the arguments.
 * A concurrent generation makes an otherwise successful child fail this wrapper.
 * @param root - working directory and workspace owning the artifact completion record.
 * @param command - executable selected by the calling build step.
 * @param args - executable arguments, passed literally without shell expansion.
 * @returns the child exit code, or 1 for a signal, launch, or consistency failure.
 */
export async function runWithTypertArtifacts(root: string, command: string, args: readonly string[]): Promise<number> {
  try {
    const generation = assertWorkspaceArtifacts(root)
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((settle, fail) => {
      const child = spawn(command, args, { cwd: root, stdio: 'inherit' })
      child.once('error', fail)
      child.once('close', (code, signal) => { settle({ code, signal }) })
    })
    if (result.code !== null && result.code !== 0) console.error(`with-typert-artifacts: consumer exited with code ${String(result.code)}`)
    if (result.signal !== null) console.error(`with-typert-artifacts: consumer stopped with ${result.signal}`)
    assertWorkspaceArtifacts(root, generation)
    return result.code ?? 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error('Run pnpm run build:lib or pnpm run typecheck to regenerate, then rerun this consumer.')
    return 1
  }
}

/**
 * Run an explicitly supplied executable and argv with Typert consistency checks.
 * @param args - `--`, the executable, and its arguments; no command string is parsed.
 * @param root - consumer working directory and artifact workspace root.
 * @returns the consumer status, or 2 when the command is missing.
 */
export async function main(args: readonly string[], root: string): Promise<number> {
  const command = args[1]
  if (args[0] !== '--' || command === undefined || command.length === 0) {
    console.error('with-typert-artifacts: expected -- followed by an executable and its arguments')
    return 2
  }
  return runWithTypertArtifacts(root, command, args.slice(2))
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2), process.cwd())
