/** Structured composer takeover for `device_act` risk-gated approvals. */
import type { ApprovalPresentationRequest, PendingApproval } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { parseDeviceApprovalCopy } from './device-model.ts'

/** Injected locale helper supplied by the plugin apply closure. */
export interface DeviceApprovalInjected {
  /**
   * Resolve host-supplied bilingual approval copy in the active UI language.
   * @param reason - localized presentation text with an English fallback.
   * @returns resolved text for the active UI language.
   */
  resolveReason(reason: NonNullable<ApprovalPresentationRequest['displayReason']>): string
}

/** Structural subset of {@link PendingApproval} read by the device-control panel. */
export type DeviceApprovalMatch = Pick<
  PendingApproval,
  'kind' | 'key' | 'toolName' | 'reason' | 'displayReason' | 'answerable' | 'answer'
>

/** Composed props for the `device_act` composer approval takeover. */
export type DeviceApprovalComposerProps =
  PropsRuntime<'conversation.composer'>
  & PropsRenderFactories
  & { matched: DeviceApprovalMatch }
  & PropsLocale<'deviceControl'>
  & DeviceApprovalInjected

/**
 * Present one high-risk `device_act` approval using the shared approval card Factory.
 * Separates the host's four-part bilingual copy into headline action, visible target/reason
 * description, and an amber risk popover carrying the control-channel and Esc×2 stop notice.
 * @param props - matched pending approval, Factory renderer, locale seat, and text resolver.
 * @returns the shared approval card configured for device-control safety copy.
 */
export function DeviceApprovalPanel(props: DeviceApprovalComposerProps) {
  const approval = props.matched
  const resolved = approval.displayReason === undefined
    ? approval.reason
    : props.resolveReason(approval.displayReason)
  const parsed = resolved === undefined ? null : parseDeviceApprovalCopy(resolved)

  if (parsed === null) {
    return props.renderFactorySlot('conversation.approval.card', {
      requestKey: approval.key,
      title: resolved ?? props.t('approval.fallback'),
      canAnswer: () => approval.answerable,
      onAllow: () => approval.answer('allowed-once'),
      onReject: () => approval.answer('rejected'),
    })
  }

  return props.renderFactorySlot('conversation.approval.card', {
    requestKey: approval.key,
    title: parsed.actionSummary,
    description: props.t('approval.summaryLine', {
      app: parsed.appSummary,
      reason: parsed.reasonSummary,
    }),
    warning: {
      label: props.t('approval.riskLabel'),
      title: props.t('approval.riskTitle'),
      detail: `${parsed.reasonSummary}\n\n${parsed.controlModeSummary}`,
    },
    canAnswer: () => approval.answerable,
    onAllow: () => approval.answer('allowed-once'),
    onReject: () => approval.answer('rejected'),
  })
}
