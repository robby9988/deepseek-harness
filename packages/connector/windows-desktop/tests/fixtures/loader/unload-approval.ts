/** Unload the real desktop plugin while its write approval is pending. */
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import * as Desktop from '@deepseek-ai/dsh-windows-desktop'
import WindowsSubprocessFixture from './subprocess.ts'

export const name = 'windows-desktop-unload-approval-fixture'
export const inject = ['tools', 'subprocess', 'approval']

/**
 * Drive plugin disposal through the shipped headless approval and Session flow.
 * @param ctx - profile context with only the external Windows endpoint replaced.
 */
export async function apply(ctx: Context): Promise<void> {
  const subprocess = ctx.subprocess
  assert(subprocess instanceof WindowsSubprocessFixture)
  const desktop = await ctx.plugin(Desktop, Desktop.Config({ enableMutations: true }))
  let pending: ApprovalRequest | undefined
  let unloading: Promise<void> | undefined
  const decisions: ApprovalOutcome[] = []
  const decided = Promise.withResolvers<ApprovalOutcome>()
  ctx.on('approval/request', async (request, next) => {
    if (request.toolName !== 'windows_clipboard_write') return next()
    pending = request
    unloading = desktop.dispose()
    await unloading
    assert.equal(request.signal?.aborted, true)
    assert.equal(await decided.promise, 'cancelled')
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
    assert.equal(pending.signal?.aborted, true)
    assert.deepEqual(decisions, ['cancelled'])
    assert.deepEqual(subprocess.operations, ['capabilities'])
    assert.equal(subprocess.started, subprocess.exited)
    assert.equal(ctx.tools.getAll().some(tool => tool.name.startsWith('windows_')), false)
  })
}
