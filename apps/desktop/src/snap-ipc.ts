/** Isolated IPC channels and payload types shared between `snap-overlay.ts` and `preload-snap.ts`. */
import type { DesktopSnapResult, DesktopSnapTranscriptPayload } from './ipc.ts'

/** Private IPC channels scoped strictly to `dsh-app://shell/snap.html`. */
export const DESKTOP_SNAP_IPC = {
  init: 'dsh-desktop-snap:init',
  annotating: 'dsh-desktop-snap:annotating',
  submit: 'dsh-desktop-snap:submit',
  cancel: 'dsh-desktop-snap:cancel',
  transcript: 'dsh-desktop-snap:transcript',
} as const

/** Localized labels owned by Electron Main for `snap.html`. */
export interface DesktopSnapLabels {
  readonly hint: string
  readonly pen: string
  readonly rect: string
  readonly arrow: string
  readonly undo: string
  readonly reset: string
  readonly notePlaceholder: string
  readonly tabAdopt: string
  readonly cancel: string
  readonly draft: string
  readonly send: string
}

/** Payload supplied to the isolated Snap renderer on startup. */
export interface DesktopSnapInitPayload {
  readonly imageDataUrl: string
  readonly displayWidth: number
  readonly displayHeight: number
  readonly scaleFactor: number
  readonly theme: 'light' | 'dark'
  readonly locale: string
  readonly labels: DesktopSnapLabels
}

/** Preload bridge exposed only inside `dsh-app://shell/snap.html`. */
export interface DesktopSnapOverlayApi {
  getInit(): Promise<DesktopSnapInitPayload | null>
  notifyAnnotating(): void
  submit(result: DesktopSnapResult): void
  cancel(): void
  onTranscript(listener: (payload: DesktopSnapTranscriptPayload) => void): () => void
}
