/**
 * Shared Plugins page presentation helpers for CLI app plugins that follow the standard account-section dictionary
 * keys (`section.title`, `hint`, `activation.*`, `action.*`, `status.*`, `badge.*`, `step.downloading`,
 * `detail.missing`, `detail.unavailable`).
 */

import type {
  ConnectorAccountButton, ConnectorAccountCommand, ConnectorAccountCopy, ConnectorAccountDisplay,
  ConnectorAccountFailure, ConnectorAccountNote,
} from '@deepseek-ai/dsh-client-ui-connector-account/types'
import type { LocalizedText } from '@deepseek-ai/dsh-package-manifest'
import type { CliAccountPresenter, CliAccountText, CliStartCommand } from './types.ts'

/**
 * Write a plugin's fixed section copy from the standard dictionary keys.
 * @param text - writes a dictionary key in every shipped language.
 * @returns the section title, hint, and activation prompt.
 */
export function standardCopy<Key extends string>(text: CliAccountText<Key>): ConnectorAccountCopy {
  const say = text as CliAccountText<string>
  return {
    title: say('section.title'),
    hint: say('hint'),
    activation: {
      title: say('activation.title'),
      body: say('activation.body'),
      connect: say('action.connect'),
    },
  }
}

/**
 * Create the presentation helper bundle passed to a plugin's `present` callback.
 * @param text - writes a dictionary key in every shipped language.
 * @param checkOperation - the operation kind started by Retry on unavailable states.
 * @returns builders for standard checking, connecting, unavailable, disconnected, and connected displays.
 */
export function createAccountPresenter<Kind extends string, Key extends string>(
  text: CliAccountText<Key>,
  checkOperation: Kind,
): CliAccountPresenter<Kind, Key> {
  const say = text as CliAccountText<string>
  const start = (operation: Kind): CliStartCommand<Kind> => ({ kind: 'start', operation })
  const retry = start(checkOperation)

  const cancelButton = (): ConnectorAccountButton => ({
    label: say('action.cancel'),
    command: { kind: 'cancel' },
    variant: 'ghost',
  })

  const confirmButton: CliAccountPresenter<Kind, Key>['confirmButton'] = ({ label, command, title, body, variant }) => ({
    label: text(label),
    command,
    ...variant === undefined ? {} : { variant },
    confirm: { title: text(title), body: text(body), label: text(label) },
  })

  const checking: CliAccountPresenter<Kind, Key>['checking'] = (operation) => {
    if (operation === undefined) {
      return { phase: 'checking', status: say('status.checking'), buttons: [], notes: [] }
    }
    return {
      phase: 'checking',
      status: say(operation.phase === 'downloading' ? 'step.downloading' : 'status.checking'),
      buttons: operation.cancellable ? [cancelButton()] : [],
      notes: [],
    }
  }

  const connecting: CliAccountPresenter<Kind, Key>['connecting'] = ({ status, cancellable, openLink, detail }) => {
    const buttons: ConnectorAccountButton[] = []
    if (openLink) buttons.push({ label: say('action.open'), command: { kind: 'open' }, variant: 'primary' })
    if (cancellable) buttons.push(cancelButton())
    return {
      phase: 'connecting',
      status,
      badge: say('badge.connecting'),
      buttons,
      notes: [],
      ...detail === undefined ? {} : { detail },
    }
  }

  const authOperation: CliAccountPresenter<Kind, Key>['authOperation'] = (operation) => {
    if (operation.kind === checkOperation) return checking(operation)
    const stepKey = operation.kind === 'sign-out'
      ? 'step.signing-out'
      : operation.phase === 'authorizing' ? 'step.authorizing' : 'step.connecting'
    const authorizing = stepKey === 'step.authorizing' && operation.authorizationUrl !== undefined
    return connecting({
      status: say(stepKey),
      cancellable: operation.cancellable,
      openLink: authorizing,
      detail: authorizing ? say('detail.authorizing') : undefined,
    })
  }

  const pendingOrUnavailable: CliAccountPresenter<Kind, Key>['pendingOrUnavailable'] = (state, options = {}) => {
    if (state === 'unchecked' && options.failure === undefined) return checking()
    return unavailable({ missing: state === 'not-installed', notes: options.notes, failure: options.failure })
  }

  const unavailable: CliAccountPresenter<Kind, Key>['unavailable'] = ({ missing, notes = [], failure }) => ({
    phase: 'unavailable',
    status: say('status.unavailable'),
    badge: say('badge.unavailable'),
    buttons: [{ label: say('action.retry'), command: retry }],
    detail: say(missing ? 'detail.missing' : 'detail.unavailable'),
    notes,
    ...failure === undefined ? {} : { failure },
  })

  const disconnected: CliAccountPresenter<Kind, Key>['disconnected'] = ({ action, command, detail, notes = [], failure }) => ({
    phase: 'disconnected',
    status: say('status.disconnected'),
    badge: say('badge.disconnected'),
    buttons: [{ label: text(action), command, variant: 'primary' }],
    connect: command,
    detail,
    notes,
    ...failure === undefined ? {} : { failure },
  })

  const connected: CliAccountPresenter<Kind, Key>['connected'] = ({ detail, buttons, notes = [], failure }) => ({
    phase: 'connected',
    status: say('status.connected'),
    badge: say('badge.connected'),
    buttons,
    detail,
    notes,
    ...failure === undefined ? {} : { failure },
  })

  return {
    start,
    cancelButton,
    confirmButton,
    checking,
    connecting,
    authOperation,
    pendingOrUnavailable,
    unavailable,
    disconnected,
    connected,
  }
}

export type { ConnectorAccountCommand, ConnectorAccountDisplay, ConnectorAccountFailure, ConnectorAccountNote, LocalizedText }
