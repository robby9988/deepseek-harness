/** Group one agent's filesystem tool call into the provider's optional recovery history. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

/**
 * Capture mutations without changing the tool's ordinary success or failure value.
 * @param ctx - filesystem provider owner.
 * @param exec - execution whose current Agent owns the retained checkpoint.
 * @param action - awaited filesystem operation, including a complete patch commit.
 * @returns the operation's existing result; recovery history is read separately.
 */
export async function captureFileChanges<T>(ctx: Context, exec: ToolExecution, action: () => Promise<T>): Promise<T> {
  if (!ctx.fs.supportsCheckpoints || exec.agent === undefined) return action()
  return (await ctx.fs.captureChanges(exec.agent, action)).value
}
