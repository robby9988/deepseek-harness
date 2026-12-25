/**
 * Browser presentation plugin for the unified device-control gateway:
 * registers keyed tool rows for `device_list`, `device_inspect`, `device_capture`, and `device_act`,
 * plus a priority-0 composer approval adapter that renders the host's four-part risk copy
 * through the shared `conversation.approval.card` Factory without replacing shell approval detail.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-approval/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { DeviceApprovalPanel, type DeviceApprovalInjected, type DeviceApprovalMatch } from './DeviceApprovalPanel.tsx'
import { DeviceToolRow } from './DeviceToolRow.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type DeviceControlLocaleKey } from './locales.ts'

export type { DeviceApprovalComposerProps, DeviceApprovalInjected, DeviceApprovalMatch } from './DeviceApprovalPanel.tsx'
export type { DeviceToolRowProps } from './DeviceToolRow.tsx'
export type { DeviceControlLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Copy for device-control tool rows and risk approval prompts. */
    deviceControl: DeviceControlLocaleKey
  }
}

/** Required browser services: Slot registry and localization dictionaries. */
export const inject = ['slots', 'locale']

const DEVICE_TOOLS = ['device_list', 'device_inspect', 'device_capture', 'device_act'] as const

function selectDeviceApproval({ pendingInteraction }: ComposerChainProps): DeviceApprovalMatch | null {
  if (pendingInteraction === undefined) return null
  const kind: string = pendingInteraction.kind
  if (kind !== 'approval' || pendingInteraction.toolName !== 'device_act') return null
  return pendingInteraction
}

/**
 * Register dictionaries, keyed device-control tool views, and the structured `device_act` approval adapter.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-device-control: dictionaries')

  ctx.slots.inject('tool.call.toolview', function* () {
    for (const key of DEVICE_TOOLS) {
      yield ctx.slots.register({ name: 'tool.call.toolview', key, locale: NS }, DeviceToolRow)
    }
  })

  ctx.slots.inject('conversation.composer', () => ctx.slots.register({
    name: 'conversation.composer',
    priority: 0,
    select: selectDeviceApproval,
    locale: NS,
    inject: (): DeviceApprovalInjected => ({
      resolveReason: reason => ctx.locale.resolveText(reason),
    }),
  }, DeviceApprovalPanel))
}
