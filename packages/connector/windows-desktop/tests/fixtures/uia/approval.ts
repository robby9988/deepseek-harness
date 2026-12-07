/** Deterministic human-decision boundary; the real approval service owns recording. */
import type { Context } from '@deepseek-ai/cordis'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'

export const name = 'windows-uia-approval-fixture'
export const inject = ['approval']

/** Answer each real approval request with one operation-scoped grant. */
export function apply(ctx: Context): void {
  ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
}
