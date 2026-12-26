/** Isolated IPC channels and view types shared between `voice-capsule.ts` and `preload-voice-capsule.ts`. */
import type { DesktopVoiceCapsuleState } from './ipc.ts'

/** Private IPC channels scoped strictly to `dsh-app://shell/voice-capsule.html`. */
export const DESKTOP_VOICE_CAPSULE_IPC = {
  state: 'dsh-desktop-voice-capsule:state',
  initial: 'dsh-desktop-voice-capsule:initial',
  action: 'dsh-desktop-voice-capsule:action',
} as const

/** Localized labels owned by Electron Main for `voice-capsule.html`. */
export interface DesktopVoiceCapsuleLabels {
  readonly requesting: string
  readonly recording: string
  readonly transcribing: string
  readonly feedback: string
  readonly stop: string
  readonly send: string
  readonly cancel: string
  readonly placeholder: string
}

/** Complete view snapshot delivered to the isolated floating voice capsule renderer. */
export interface DesktopVoiceCapsuleView extends DesktopVoiceCapsuleState {
  readonly labels: DesktopVoiceCapsuleLabels
}

/** Minimal preload bridge exposed only inside the isolated floating voice capsule. */
export interface DesktopVoiceCapsuleApi {
  getState(): Promise<DesktopVoiceCapsuleView | null>
  sendAction(kind: 'stop' | 'send' | 'cancel'): void
  subscribe(listener: (state: DesktopVoiceCapsuleView) => void): () => void
}
