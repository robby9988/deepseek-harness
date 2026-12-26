/** Structural reader for the optional Desktop multimodal preload bridge. */

/** Supported Win32 physical push-to-talk modifier keys. */
export type DesktopPttKey = 'right_alt' | 'right_ctrl'

/** Persisted Desktop global shortcut and push-to-talk settings. */
export interface DesktopMultimodalPreferences {
  readonly voiceToggleAccelerator: string
  readonly snapAccelerator: string
  readonly win32PttEnabled: boolean
  readonly win32PttKey: DesktopPttKey
}

/** Shortcut registration state reported by the Desktop shell. */
export type DesktopShortcutStatus = 'registered' | 'conflict' | 'disabled' | 'unsupported'

/** Live Desktop shortcut and push-to-talk readiness snapshot. */
export interface DesktopMultimodalStatus {
  readonly preferences: DesktopMultimodalPreferences
  readonly voiceShortcut: DesktopShortcutStatus
  readonly snapShortcut: DesktopShortcutStatus
  readonly win32Ptt: 'active' | 'disabled' | 'unavailable'
}

/** Commands forwarded from Desktop global shortcuts and the floating capsule. */
export type DesktopVoiceCommand =
  | { readonly kind: 'toggle' }
  | { readonly kind: 'ptt-down'; readonly key: DesktopPttKey }
  | { readonly kind: 'ptt-up'; readonly key: DesktopPttKey; readonly durationMs: number }
  | { readonly kind: 'ptt-cancel' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'send' }
  | { readonly kind: 'cancel' }

/** State rendered by the non-focus-stealing Desktop floating voice capsule. */
export interface DesktopVoiceCapsuleState {
  readonly phase: 'idle' | 'requesting' | 'recording' | 'transcribing' | 'feedback'
  readonly level: number
  readonly partialText: string
  readonly message?: string
  readonly theme: 'light' | 'dark'
  readonly locale: string
  readonly target: 'composer' | 'snap'
}

/** Lifecycle notifications emitted while Desktop Snap annotation opens or closes. */
export interface DesktopSnapLifecycleEvent {
  readonly phase: 'annotating' | 'closed'
}

/** Live or final dictation update streamed to the active Snap annotation window. */
export interface DesktopSnapTranscriptPayload {
  readonly partialText: string
  readonly finalText?: string
  readonly recording: boolean
  readonly level: number
}

/** Structural contract for `window.dshDesktop.multimodal`, absent on plain Web. */
export interface DesktopMultimodalApi {
  getStatus(): Promise<DesktopMultimodalStatus>
  updatePreferences(patch: Partial<DesktopMultimodalPreferences>): Promise<DesktopMultimodalStatus>
  startSnap(): Promise<boolean>
  updateVoiceCapsule(state: DesktopVoiceCapsuleState): void
  onVoiceCommand(listener: (command: DesktopVoiceCommand) => void): () => void
  onSnapLifecycle(listener: (event: DesktopSnapLifecycleEvent) => void): () => void
  sendSnapTranscript(payload: DesktopSnapTranscriptPayload): void
}

interface DshDesktopHost {
  readonly multimodal?: DesktopMultimodalApi
}

interface WindowWithDshDesktop {
  readonly dshDesktop?: DshDesktopHost
}

/**
 * Read the optional Desktop multimodal bridge without importing `apps/desktop`.
 * @returns the preload bridge when running inside Desktop, or undefined on Web.
 */
export function getDesktopMultimodal(): DesktopMultimodalApi | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as WindowWithDshDesktop).dshDesktop?.multimodal
}
