/** The Feishu account section the Plugins page shows for each Host view. */
import type { CliAccountPresenter, CliAccountText } from '@deepseek-ai/dsh-cli-account/types'
import type { ConnectorAccountDisplay, ConnectorAccountNote, ConnectorAccountOperation } from '@deepseek-ai/dsh-client-ui-connector-account/types'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { FeishuTextKey } from './locales.ts'
import type { FeishuAppId, FeishuOperationKind, FeishuState } from './types.ts'

type Text = CliAccountText<FeishuTextKey>
type Presenter = CliAccountPresenter<FeishuOperationKind, FeishuTextKey>
type Operation = NonNullable<FeishuState['operation']>
type Step = 'step.downloading' | 'step.configuring' | 'step.authorizing' | 'step.connecting' | 'step.signing-out'

/** The npm package whose bundle page carries the account section. */
export const FEISHU_PACKAGE = '@deepseek-ai/dsh-feishu'

/**
 * List the operations the section's buttons start; each but a check reports a notice in the browser that started it.
 * @param text - writes a key of the Feishu text in every shipped language.
 * @returns the operations with their notices.
 */
export function operations(text: Text): readonly ConnectorAccountOperation<FeishuOperationKind>[] {
  return [
    { kind: 'check' },
    { kind: 'link-app', notice: text('notice.app-linked') },
    { kind: 'sign-in', notice: text('notice.connected') },
    { kind: 'sign-out', notice: text('notice.signed-out') },
  ]
}

function step(operation: Operation): Step {
  if (operation.kind === 'sign-out') return 'step.signing-out'
  switch (operation.phase) {
    case 'downloading': return 'step.downloading'
    case 'configuring': return 'step.configuring'
    case 'authorizing': return 'step.authorizing'
    case 'signing-out': return 'step.signing-out'
    case 'checking':
    case 'verifying':
    case 'cancelling': return 'step.connecting'
    /* v8 ignore next -- closed operation phase union */
    default: return assertNever(operation.phase)
  }
}

/** The row that names the linked app and replaces it after a confirmation. */
function appNotes(appId: FeishuAppId, text: Text, ui: Presenter): ConnectorAccountNote[] {
  return [{
    text: text('app.linked', { id: appId }),
    button: ui.confirmButton({
      label: 'action.replaceApp',
      command: ui.start('link-app'),
      title: 'replaceApp.title',
      body: 'replaceApp.body',
      variant: 'ghost',
    }),
  }]
}

/**
 * The account section for one Host view.
 * @param view - the CLI's default account, the operation in progress, and the last result.
 * @param text - writes a key of the Feishu text in every shipped language.
 * @param ui - shared Plugins page display builders.
 * @returns the phase, status, tag, buttons, detail, linked-app row, and failure guidance.
 */
export function presentAccount(view: FeishuState, text: Text, ui: Presenter): ConnectorAccountDisplay {
  const { account, operation } = view
  if (operation?.kind === 'check') return ui.checking(operation)
  if (operation !== undefined) {
    const current = step(operation)
    const hasLink = operation.authorizationUrl !== undefined
    const detail = !hasLink ? undefined
      : current === 'step.configuring' ? text('detail.configuring')
        : current === 'step.authorizing' ? text('detail.authorizing') : undefined
    return ui.connecting({ status: text(current), cancellable: operation.cancellable, openLink: hasLink, detail })
  }
  // The Service adds the failed command and its exit code.
  const failed = view.result?.outcome === 'failed' ? view.result : undefined
  const failure = failed === undefined ? undefined : { text: text(failed.kind === 'link-app' ? 'failed.linkApp' : 'failed') }
  switch (account.state) {
    case 'unchecked': return failure === undefined ? ui.checking() : ui.unavailable({ missing: false, failure })
    case 'not-installed': return ui.unavailable({ missing: true, failure })
    case 'unconfigured':
      return ui.disconnected({ action: 'action.linkApp', command: ui.start('link-app'), detail: text('detail.no-app'), failure })
    case 'signed-out':
      return ui.disconnected({
        action: 'action.signIn', command: ui.start('sign-in'), detail: text('detail.signed-out'),
        notes: appNotes(account.appId, text, ui), failure,
      })
    case 'unverified': return ui.unavailable({ missing: false, notes: appNotes(account.appId, text, ui), failure })
    case 'connected':
      return ui.connected({
        buttons: [ui.confirmButton({ label: 'action.signOut', command: ui.start('sign-out'), title: 'signOut.title', body: 'signOut.body' })],
        detail: account.userName === undefined ? text('detail.connected') : text('detail.connectedAs', { name: account.userName }),
        notes: appNotes(account.appId, text, ui),
        failure,
      })
    /* v8 ignore next -- closed account state union */
    default: return assertNever(account)
  }
}
