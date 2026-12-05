/** The WeCom authorization section the Plugins page shows for each Host view. */
import type { CliAccountPresenter, CliAccountText } from '@deepseek-ai/dsh-cli-account/types'
import type { ConnectorAccountDisplay, ConnectorAccountOperation } from '@deepseek-ai/dsh-client-ui-connector-account/types'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { WecomTextKey } from './locales.ts'
import type { WecomOperationKind, WecomState } from './types.ts'

type Text = CliAccountText<WecomTextKey>
type Presenter = CliAccountPresenter<WecomOperationKind, WecomTextKey>

/** The npm package whose bundle page carries the authorization section. */
export const WECOM_PACKAGE = '@deepseek-ai/dsh-wecom'

/**
 * List the operations the section's buttons start; binding a bot reports a notice in the browser that started it.
 * @param text - writes a key of the WeCom text in every shipped language.
 * @returns the operations with their notices.
 */
export function operations(text: Text): readonly ConnectorAccountOperation<WecomOperationKind>[] {
  return [
    { kind: 'check' },
    { kind: 'connect', notice: text('notice.connected') },
  ]
}

/**
 * The authorization section for one Host view.
 * @param view - the authorization, the operation in progress, and the last result.
 * @param text - writes a key of the WeCom text in every shipped language.
 * @param ui - shared Plugins page display builders.
 * @returns the phase, status, tag, buttons, detail, bound-bot row, and failure guidance.
 */
export function presentAccount(view: WecomState, text: Text, ui: Presenter): ConnectorAccountDisplay {
  const { operation } = view
  if (operation?.kind === 'check') return ui.checking(operation)
  if (operation !== undefined) {
    const hasLink = operation.authorizationUrl !== undefined
    return ui.connecting({
      status: text(operation.phase === 'authorizing' ? 'step.authorizing' : 'step.connecting'),
      cancellable: operation.cancellable,
      openLink: hasLink,
      detail: hasLink ? text('detail.authorizing') : undefined,
    })
  }
  // The Service adds the failed command and its exit code.
  const failure = view.result?.outcome === 'failed' ? { text: text('failed') } : undefined
  switch (view.account.state) {
    case 'unchecked':
    case 'not-installed':
      return ui.pendingOrUnavailable(view.account.state, { failure })
    case 'unauthorized':
      return ui.disconnected({ action: 'action.connect', command: ui.start('connect'), detail: text('detail.disconnected'), failure })
    case 'authorized':
      return ui.connected({
        // Binding again replaces the bot in the CLI's configuration, which the terminal shares, so it asks first.
        buttons: [ui.confirmButton({ label: 'action.rebind', command: ui.start('connect'), title: 'rebind.title', body: 'rebind.body' })],
        detail: text('detail.connected'),
        notes: view.account.botId === undefined ? [] : [{ text: text('bot.bound', { id: view.account.botId }) }],
        failure,
      })
    /* v8 ignore next -- closed account state union */
    default: return assertNever(view.account.state)
  }
}
