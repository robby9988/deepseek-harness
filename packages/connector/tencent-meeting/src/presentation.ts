/** The Tencent Meeting account section the Plugins page shows for each Host view. */
import type { CliAccountPresenter, CliAccountText } from '@deepseek-ai/dsh-cli-account/types'
import type { ConnectorAccountDisplay, ConnectorAccountOperation } from '@deepseek-ai/dsh-client-ui-connector-account/types'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { TencentMeetingTextKey } from './locales.ts'
import type { TencentMeetingOperationKind, TencentMeetingState } from './types.ts'

type Text = CliAccountText<TencentMeetingTextKey>
type Presenter = CliAccountPresenter<TencentMeetingOperationKind, TencentMeetingTextKey>

/** The npm package whose bundle page carries the account section. */
export const TENCENT_MEETING_PACKAGE = '@deepseek-ai/dsh-tencent-meeting'

/**
 * List the operations the section's buttons start; signing in and out report a notice in the browser that started them.
 * @param text - writes a key of the Tencent Meeting text in every shipped language.
 * @returns the operations with their notices.
 */
export function operations(text: Text): readonly ConnectorAccountOperation<TencentMeetingOperationKind>[] {
  return [
    { kind: 'check' },
    { kind: 'sign-in', notice: text('notice.connected') },
    { kind: 'sign-out', notice: text('notice.signed-out') },
  ]
}

/**
 * The account section for one Host view.
 * @param view - the default tmeet account, the operation in progress, and the last result.
 * @param text - writes a key of the Tencent Meeting text in every shipped language.
 * @param ui - shared Plugins page display builders.
 * @returns the phase, status, tag, buttons, detail, and failure guidance.
 */
export function presentAccount(view: TencentMeetingState, text: Text, ui: Presenter): ConnectorAccountDisplay {
  if (view.operation !== undefined) return ui.authOperation(view.operation)
  // The Service adds the failed command and its exit code.
  const failure = view.result?.outcome === 'failed' ? { text: text('failed') } : undefined
  switch (view.account.state) {
    case 'unchecked':
    case 'not-installed':
    case 'unverified':
      return ui.pendingOrUnavailable(view.account.state, { failure })
    case 'signed-out':
      return ui.disconnected({ action: 'action.connect', command: ui.start('sign-in'), detail: text('detail.disconnected'), failure })
    case 'connected':
      return ui.connected({
        buttons: [ui.confirmButton({ label: 'action.signOut', command: ui.start('sign-out'), title: 'signOut.title', body: 'signOut.body' })],
        detail: text('detail.connected', { name: view.account.userName }),
        failure,
      })
    /* v8 ignore next -- closed account state union */
    default: return assertNever(view.account)
  }
}
