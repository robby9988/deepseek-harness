/** Desktop preload bridge for receiving Snap results and voice-enable hints. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { DraftFileUploads } from './contract/slots.ts'
import type { DraftAttachmentId } from './contract/input.ts'

/** Screenshot payload delivered by the Desktop Snap overlay. */
export interface DesktopSnapResult {
  readonly pngBytes: Uint8Array
  readonly fileName: string
  readonly note: string
  readonly submit: boolean
}

/** Voice command broadcast by the Desktop preload API. */
export interface DesktopVoiceCommand {
  readonly kind: 'toggle' | 'ptt-down' | 'ptt-up' | 'ptt-cancel' | 'stop' | 'send' | 'cancel'
}

/** Narrow structural view of `window.dshDesktop.multimodal`. */
export interface DesktopMultimodalBridge {
  onSnapResult(listener: (result: DesktopSnapResult) => void): () => void
  onVoiceCommand(listener: (command: DesktopVoiceCommand) => void): () => void
}

/** Host-provided input shell surface used when landing a Snap result or hint. */
export interface DesktopSnapShell {
  readonly snapshot: {
    readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
    readonly draft: string
    readonly attachmentIds: readonly DraftAttachmentId[]
  }
  readonly actions: {
    captureInsertion(): { readonly start: number; readonly end: number; readonly draftRev: number }
    insertText(text: string, span: { readonly start: number; readonly end: number; readonly draftRev: number }): boolean
  }
  setDraft(text: string): void
  notify(level: 'info' | 'error', text: string): void
  focus(): void
  submit(mode?: 'queue' | 'steer'): void
}

/** Dependencies injected by `ui-conversation`'s `apply`. */
export interface DesktopSnapBridgeDeps {
  /** Read the currently active Session id, or undefined when none is selected. */
  activeSessionId(): SessionId | undefined
  /** Resolve whether a Session currently has a live binding. */
  hasSession(sessionId: SessionId): boolean
  /** Resolve the live input shell for a bound Session. */
  shellFor(sessionId: SessionId): DesktopSnapShell
  /** Add files through the composer's validated intake path; returns rejection copy or null. */
  addFiles(sessionId: SessionId, files: readonly File[]): string | null
  /** Live per-draft upload states used to wait before auto-submitting a Snap image. */
  readonly fileUploads: ObservableSnapshot<DraftFileUploads>
  /** Whether a voice/activity entry is currently registered in `conversation.input.activity`. */
  hasActivityEntry(): boolean
  /** Open the Plugins list when a global voice toggle arrives with no voice plugin active. */
  openPlugins(): void
  /** Localized translator for the `conversation` namespace. */
  readonly t: TranslateNS<'conversation'>
  /** Optional fallback notice surface when no Session is active. */
  onNoSession?(text: string): void
  /** Optional override for reading the Desktop bridge (defaults to `window.dshDesktop?.multimodal`). */
  readBridge?(): DesktopMultimodalBridge | undefined
}

/** Read the Desktop multimodal bridge from `globalThis`, when present. */
function defaultReadBridge(): DesktopMultimodalBridge | undefined {
  const host = globalThis as {
    readonly dshDesktop?: { readonly multimodal?: DesktopMultimodalBridge }
  }
  return host.dshDesktop?.multimodal
}

/**
 * Subscribe to Desktop Snap results and missing-voice toggle hints.
 * Returns a disposer that removes preload listeners and cancels any pending auto-submit wait.
 * @param deps - active-session, intake, navigation, and locale collaborators.
 * @returns disposer cleaning up all registered listeners.
 */
export function installDesktopSnapBridge(deps: DesktopSnapBridgeDeps): () => void {
  const bridge = (deps.readBridge ?? defaultReadBridge)()
  if (bridge === undefined) return () => {}

  const pendingSubmits = new Set<() => void>()
  let disposed = false

  const submitAfterUpload = (
    sessionId: SessionId,
    shell: DesktopSnapShell,
    attachmentId: DraftAttachmentId,
  ): void => {
    const current = deps.fileUploads.getSnapshot()[attachmentId]
    if (current === undefined || current.status === 'ready') {
      shell.submit('queue')
      shell.focus()
      return
    }
    if (current.status === 'error') {
      shell.notify('error', deps.t('snap.uploadFailed'))
      shell.focus()
      return
    }
    let settled = false
    const cancel = (): void => {
      /* v8 ignore next -- guarded by unsubscribe/pendingSubmits removal on first settle. */
      if (settled) return
      settled = true
      pendingSubmits.delete(cancel)
      unsubscribe()
    }
    const unsubscribe = deps.fileUploads.subscribe(() => {
      if (disposed || settled || !deps.hasSession(sessionId)) {
        cancel()
        return
      }
      const next = deps.fileUploads.getSnapshot()[attachmentId]
      if (next === undefined) {
        cancel()
        return
      }
      if (next.status === 'uploading') return
      cancel()
      if (next.status === 'ready') shell.submit('queue')
      else shell.notify('error', deps.t('snap.uploadFailed'))
      shell.focus()
    })
    pendingSubmits.add(cancel)
  }

  const disposeSnap = bridge.onSnapResult((result) => {
    const sessionId = deps.activeSessionId()
    if (sessionId === undefined || !deps.hasSession(sessionId)) {
      deps.onNoSession?.(deps.t('snap.noActiveSession'))
      return
    }
    const shell = deps.shellFor(sessionId)
    const beforeIds = new Set(shell.snapshot.attachmentIds)
    const file = new File([new Uint8Array(result.pngBytes)], result.fileName, { type: 'image/png' })
    const rejected = deps.addFiles(sessionId, [file])
    if (rejected !== null) {
      shell.notify('error', rejected)
      shell.focus()
      return
    }
    const addedId = shell.snapshot.attachmentIds.find(id => !beforeIds.has(id))
    if (result.note.trim() !== '') {
      const span = shell.actions.captureInsertion()
      if (!shell.actions.insertText(result.note, span)) {
        const { phase, draft } = shell.snapshot
        if (phase === 'plain' || phase === 'claimed') {
          shell.setDraft(draft === '' ? result.note : `${draft}\n${result.note}`)
        }
      }
    }
    if (result.submit && addedId !== undefined) {
      submitAfterUpload(sessionId, shell, addedId)
      return
    }
    shell.focus()
  })

  const disposeVoice = bridge.onVoiceCommand((command) => {
    if (command.kind !== 'toggle' || deps.hasActivityEntry()) return
    deps.openPlugins()
    const sessionId = deps.activeSessionId()
    if (sessionId !== undefined && deps.hasSession(sessionId)) {
      deps.shellFor(sessionId).notify('info', deps.t('voice.enableHint'))
    }
  })

  return () => {
    disposed = true
    for (const cancel of [...pendingSubmits]) cancel()
    disposeSnap()
    disposeVoice()
  }
}
