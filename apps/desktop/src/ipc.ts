import type { DesktopFileActions } from '@deepseek-ai/dsh-client-ui-file-actions/types'
/** Typed preload operations exposed only by the Electron shell. */

import type { DesktopKeyboardApi, DesktopShortcutsApi } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { IpcMainInvokeEvent } from 'electron'
import type { DesktopBrowserBridge } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import type { DesktopFileDrag } from '@deepseek-ai/dsh-util-file-drag'
import type { SharedTextureClientExport } from '@deepseek-ai/dsh-shared-texture/types'

/** IPC channel names kept private to the desktop application bundle. */
export const DESKTOP_IPC = {
  fileSave: 'dsh-desktop:file-save',
  clipboardImageRead: 'dsh-desktop:clipboard-image-read',
  shortcutsInput: 'dsh-desktop:shortcuts-input',
  shortcutsCloseWindow: 'dsh-desktop:shortcuts-close-window',
  shortcutsGet: 'dsh-desktop:shortcuts-get',
  shortcutsEdit: 'dsh-desktop:shortcuts-edit',
  shortcutsChanged: 'dsh-desktop:shortcuts-changed',
  shortcutsRecording: 'dsh-desktop:shortcuts-recording',
  boot: 'dsh-desktop:boot',
  enterWorkspace: 'dsh-desktop:enter-workspace',
  onboardingActive: 'dsh-desktop:onboarding-active',
  onboardingApiKey: 'dsh-desktop:onboarding-api-key',
  bootFailed: 'dsh-desktop:boot-failed',
  browserAcquire: 'dsh-desktop:browser-acquire',
  browserRelease: 'dsh-desktop:browser-release',
  browserOpenRequested: 'dsh-desktop:browser-open-requested',
  directoryPick: 'dsh-desktop:directory-pick',
  fileDragPrepare: 'dsh-desktop:file-drag-prepare',
  fileDragCancel: 'dsh-desktop:file-drag-cancel',
  fileDragStart: 'dsh-desktop:file-drag-start',
  fileDragRelease: 'dsh-desktop:file-drag-release',
  localeBootstrap: 'dsh-desktop:locale-bootstrap',
  localeChanged: 'dsh-desktop:locale-changed',
  nativeThemeSet: 'dsh-desktop:native-theme-set',
  windowFullscreen: 'dsh-desktop:window-fullscreen',
  windowsAppearance: 'dsh-desktop:windows-appearance',
  windowsMenu: 'dsh-desktop:windows-menu',
  sharedTexture: 'dsh-desktop:shared-texture',
  sharedTextureImported: 'dsh-desktop:shared-texture-imported',
  sharedTextureReleased: 'dsh-desktop:shared-texture-released',
  multimodalGetStatus: 'dsh-desktop:multimodal-get-status',
  multimodalUpdatePreferences: 'dsh-desktop:multimodal-update-preferences',
  multimodalStartSnap: 'dsh-desktop:multimodal-start-snap',
  multimodalUpdateVoiceCapsule: 'dsh-desktop:multimodal-update-voice-capsule',
  multimodalVoiceCommand: 'dsh-desktop:multimodal-voice-command',
  multimodalSnapResult: 'dsh-desktop:multimodal-snap-result',
  multimodalSnapLifecycle: 'dsh-desktop:multimodal-snap-lifecycle',
  multimodalSnapTranscript: 'dsh-desktop:multimodal-snap-transcript',
} as const

/** Physical right-side modifier key monitored by the Windows push-to-talk hook. */
export type DesktopPttKey = 'right_alt' | 'right_ctrl'

/** Persisted Desktop multimodal shortcut and push-to-talk preferences. */
export interface DesktopMultimodalPreferences {
  readonly voiceToggleAccelerator: string
  readonly snapAccelerator: string
  readonly win32PttEnabled: boolean
  readonly win32PttKey: DesktopPttKey
}

/** Registration state of one global accelerator shortcut. */
export type DesktopShortcutState = 'registered' | 'conflict' | 'disabled' | 'unsupported'

/** Live Desktop multimodal preferences and OS registration status. */
export interface DesktopMultimodalStatus {
  readonly preferences: DesktopMultimodalPreferences
  readonly voiceShortcut: DesktopShortcutState
  readonly snapShortcut: DesktopShortcutState
  readonly win32Ptt: 'active' | 'disabled' | 'unavailable'
}

/** Discrete voice control command emitted from global shortcuts, PTT, tray, or the floating capsule. */
export type DesktopVoiceCommand =
  | { readonly kind: 'toggle' }
  | { readonly kind: 'ptt-down'; readonly key: DesktopPttKey }
  | { readonly kind: 'ptt-up'; readonly key: DesktopPttKey; readonly durationMs: number }
  | { readonly kind: 'ptt-cancel' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'send' }
  | { readonly kind: 'cancel' }

/** Live state rendered inside the non-focus-stealing floating voice capsule. */
export interface DesktopVoiceCapsuleState {
  readonly phase: 'idle' | 'requesting' | 'recording' | 'transcribing' | 'feedback'
  readonly level: number
  readonly partialText: string
  readonly message?: string
  readonly theme: 'light' | 'dark'
  readonly locale: string
  readonly target: 'composer' | 'snap'
}

/** Annotated screen-snap result delivered from the frozen-screen overlay to the product window. */
export interface DesktopSnapResult {
  readonly pngBytes: Uint8Array
  readonly fileName: string
  readonly note: string
  readonly submit: boolean
}

/** Lifecycle notification emitted as the frozen-screen overlay enters annotation or closes. */
export interface DesktopSnapLifecycleEvent {
  readonly phase: 'annotating' | 'closed'
}

/** Streaming voice transcript relayed from the product window into the active Snap note bar. */
export interface DesktopSnapTranscriptPayload {
  readonly partialText: string
  readonly finalText?: string
  readonly recording: boolean
  readonly level: number
}

/** Multimodal desktop controls exposed to the owned product renderer. */
export interface DesktopMultimodalApi {
  getStatus(): Promise<DesktopMultimodalStatus>
  updatePreferences(patch: Partial<DesktopMultimodalPreferences>): Promise<DesktopMultimodalStatus>
  startSnap(): Promise<boolean>
  updateVoiceCapsule(state: DesktopVoiceCapsuleState): void
  onVoiceCommand(listener: (command: DesktopVoiceCommand) => void): () => void
  onSnapResult(listener: (result: DesktopSnapResult) => void): () => void
  onSnapLifecycle(listener: (event: DesktopSnapLifecycleEvent) => void): () => void
  sendSnapTranscript(payload: DesktopSnapTranscriptPayload): void
}

/** Native operations scoped to the owned product document. */
export interface DshDesktopProductApi {
  readonly fileActions: DesktopFileActions
  readonly protocolVersion: 1
  readonly browser: DesktopBrowserBridge
  readonly fileDrag: DesktopFileDrag
  readonly keyboard: DesktopKeyboardApi
  readonly shortcuts: DesktopShortcutsApi
  readonly multimodal: DesktopMultimodalApi
  /**
   * Textures the Desktop Host presents in this window; see {@link SharedTextureClientExport}. Desktop-internal: frame
   * forwarding consumes it for the document's whole life, so plugins use frame forwarding instead.
   */
  readonly textures: SharedTextureClientExport
}

/** Scheme of Desktop-owned application documents. */
export const SCHEME = 'dsh-app'

/**
 * Reject IPC outside the allowed Desktop document origins.
 * @param event - IPC caller whose frame URL supplies the origin.
 * @param hostnames - Desktop document hosts allowed for this operation.
 */
export function assertDesktopSender(event: IpcMainInvokeEvent, hostnames: readonly string[]): void {
  const senderFrame = event.senderFrame
  if (senderFrame === null) throw new Error('dsh desktop: rejected IPC without a sender frame')
  const url = new URL(senderFrame.url)
  if (url.protocol !== `${SCHEME}:` || !hostnames.includes(url.hostname)) {
    throw new Error('dsh desktop: rejected IPC from an unowned renderer')
  }
}
