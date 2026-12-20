/** Unload only the real approval service while the desktop connector remains available. */
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import * as Desktop from '@deepseek-ai/dsh-windows-desktop'
import WindowsSubprocessFixture from './subprocess.ts'

export const name = 'windows-desktop-unload-approval-service-fixture'
export const inject = ['tools', 'subprocess', 'sessionProjections']

/**
 * Withdraw an approval generation without removing the registered desktop tools.
 * @param ctx - isolated approval scope beside the shipped profile and external Windows peer.
 */
export async function apply(ctx: Context): Promise<void> {
  const subprocess = ctx.subprocess
  assert(subprocess instanceof WindowsSubprocessFixture)
  const approval = await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(Desktop, Desktop.Config({ enableMutations: true }))
  const toolNames = (): string[] => ctx.tools.getAll().map(tool => tool.name)
    .filter(name => name.startsWith('windows_')).sort()
  const registered = toolNames()
  assert.equal(registered.length, 7)
  let pending: ApprovalRequest | undefined
  let unloading: Promise<void> | undefined
  const decisions: ApprovalOutcome[] = []
  const decided = Promise.withResolvers<ApprovalOutcome>()
  const lateAnswer = Promise.withResolvers<undefined>()
  ctx.on('approval/request', async (request, next) => {
    if (request.toolName !== 'windows_clipboard_write') return next()
    pending = request
    unloading = approval.dispose()
    await unloading
    assert.equal(request.signal?.aborted, true)
    assert.equal(await decided.promise, 'cancelled')
    lateAnswer.resolve(undefined)
    return 'allowed-once'
  })
  ctx.on('session/event', (session, event) => {
    if (session !== pending?.agent.session || event.type !== 'approval/decided') return
    decisions.push(event.data.outcome)
    decided.resolve(event.data.outcome)
  })
  ctx.on('agent/turn-stopping', async () => {
    assert(pending !== undefined, 'The desktop write must request approval')
    await unloading
    await lateAnswer.promise
    assert.equal(pending.signal?.aborted, true)
    assert.equal(ctx.get('approval'), undefined)
    assert.deepEqual(decisions, ['cancelled'])
    assert.deepEqual(subprocess.operations, ['capabilities', 'system_query'])
    assert.deepEqual(toolNames(), registered)
  })
}
