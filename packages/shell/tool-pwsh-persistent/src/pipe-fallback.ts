/** Explicit noninteractive fallback for a terminal that was never allocated. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import { renderShellResult } from '@deepseek-ai/dsh-shell'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'

/**
 * This error is emitted before node-pty creates a target. No generic spawn,
 * startup, timeout, or cleanup error is safe evidence for replaying a command.
 * @param error - exact terminal allocation rejection.
 * @returns whether an explicitly enabled pipe fallback may run once.
 */
export function terminalWasUnavailable(error: unknown): boolean {
  return error instanceof SubprocessError && error.code === 'SUBPROCESS_PTY_UNAVAILABLE'
}

/**
 * Run one command through the deployment's PowerShell shell provider with its
 * current sandbox policy. Persistent extensions and prior shell state do not exist.
 * @param ctx - context carrying an explicitly composed PowerShell shell provider.
 * @param owner - current command owner.
 * @param command - exact command that never reached a terminal.
 * @param timeoutMs - original tool budget, further bounded by the caller signal.
 * @param signal - original command deadline and cancellation.
 * @returns a labelled, noninteractive result including separated stderr and exit status.
 */
export async function executePipeFallback(
  ctx: Context, owner: Agent, command: string, timeoutMs: number, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const shell = ctx.get('shell')
  const policyService = ctx.get('sandboxPolicy')
  if (shell === undefined || policyService === undefined) {
    throw new ToolContextUnavailableError('PowerShell pipe fallback requires a PowerShell ctx.shell provider and ctx.sandboxPolicy')
  }
  const policy = policyService.resolve({ session: owner.session })
  if (policy.mode !== 'danger-full-access' && shell.sandboxMode === undefined) {
    throw new ToolContextUnavailableError('PowerShell pipe fallback requires a sandboxing shell provider for the current confined policy')
  }
  const workdir = await ctx.workingDirectory.ensure(owner, signal)
  signal.throwIfAborted()
  const execution = await shell.execute(shell.resolve({
    command, workdir, timeoutMs, signal, onExpiry: 'kill', sandboxPolicy: policy,
  }))
  const result = await execution.result()
  return '[PowerShell pipe fallback: noninteractive; current directory, variables, functions, mcp: and desktop: drives do not persist.]\n'
    + renderShellResult(result)
}
