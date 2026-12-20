/** Configure the real notification consumer for the headless profile's newly created Session. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import * as Desktop from '@deepseek-ai/dsh-windows-desktop'
import Peer from '../uia/subprocess.ts'

export const name = 'windows-native-reads-snapshot-composition'
export const inject = ['tools', 'subprocess', 'agents']

/** Mount the public connector and wait for the external notification subscription.
 * @param ctx - The scenario-owned Cordis context with its external Windows peer.
 */
export function apply(ctx: Context): void {
  let configured = false
  ctx.on('agent/created', async ({ agent }) => {
    if (configured) throw new Error('Native read snapshot owns exactly one Session')
    configured = true
    await ctx.plugin(Desktop, Desktop.Config({ ocr: { enabled: true }, notifications: {
      enabled: true, appIds: ['Allowed.App'], forwardToSession: agent.session.id,
    } }))
    const peer = ctx.subprocess
    if (!(peer instanceof Peer)) throw new Error('Native read snapshot requires its external Windows process peer')
    await peer.waitForNotificationRead()
  })
}
