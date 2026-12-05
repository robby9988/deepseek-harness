/** The DingTalk account section the Plugins page shows for each Host view. */
import type { CliAccountPresenter, CliAccountText } from '@deepseek-ai/dsh-cli-account/types'
import type { ConnectorAccountDisplay, ConnectorAccountOperation } from '@deepseek-ai/dsh-client-ui-connector-account/types'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { DingtalkTextKey } from './locales.ts'
import type { DingtalkOperationKind, DingtalkState } from './types.ts'

type Text = CliAccountText<DingtalkTextKey>
type Presenter = CliAccountPresenter<DingtalkOperationKind, DingtalkTextKey>
type Account = DingtalkState['account']

/** The npm package whose bundle page carries the account section. */
export const DINGTALK_PACKAGE = '@deepseek-ai/dsh-dingtalk'

/**
 * List the operations the section's buttons start; signing in and out report a notice in the browser that started them.
 * @param text - writes a key of the DingTalk text in every shipped language.
 * @returns the operations with their notices.
 */
export function operations(text: Text): readonly ConnectorAccountOperation<DingtalkOperationKind>[] {
  return [
    { kind: 'check' },
    { kind: 'sign-in', notice: text('notice.connected') },
    { kind: 'sign-out', notice: text('notice.signed-out') },
  ]
}

/** The signed-in user and organization as far as `auth status` reported them. */
function connectedDetail(account: Extract<Account, { readonly state: 'connected' }>, text: Text): NonNullable<ConnectorAccountDisplay['detail']> {
  if (account.userName === undefined) return text('detail.connected')
  if (account.corpName === undefined) return text('detail.connectedAs', { name: account.userName })
  return text('detail.connectedIn', { name: account.userName, org: account.corpName })
}

/**
 * The account section for one Host view.
 * @param view - the current dws account, the operation in progress, and the last result.
 * @param text - writes a key of the DingTalk text in every shipped language.
 * @param ui - shared Plugins page display builders.
 * @returns the phase, status, tag, buttons, detail, and failure; the Service adds a failed command and its exit code.
 */
export function presentAccount(view: DingtalkState, text: Text, ui: Presenter): ConnectorAccountDisplay {
  if (view.operation !== undefined) return ui.authOperation(view.operation)
  const failed = view.result?.outcome === 'failed' ? view.result : undefined
  const failure = failed === undefined ? undefined : { text: text(failed.kind === 'sign-in' ? 'failed.signIn' : 'failed') }
  const { account } = view
  switch (account.state) {
    case 'unchecked':
    case 'not-installed':
    case 'unverified':
      return ui.pendingOrUnavailable(account.state, { failure })
    case 'signed-out':
      return ui.disconnected({ action: 'action.connect', command: ui.start('sign-in'), detail: text('detail.disconnected'), failure })
    case 'connected':
      return ui.connected({
        buttons: [
          // dws keeps several accounts; another sign-in adds one and makes it the current account.
          { label: text('action.addAccount'), command: ui.start('sign-in') },
          ui.confirmButton({ label: 'action.signOut', command: ui.start('sign-out'), title: 'signOut.title', body: 'signOut.body' }),
        ],
        detail: connectedDetail(account, text),
        failure,
      })
    /* v8 ignore next -- closed account state union */
    default: return assertNever(account)
  }
}
