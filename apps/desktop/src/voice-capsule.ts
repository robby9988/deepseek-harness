/** Non-focus-stealing, always-on-top floating voice capsule shown when mainWindow is unfocused during dictation. */
import { BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import type { DesktopVoiceCapsuleState, DesktopVoiceCommand } from './ipc.ts'
import { resolveDesktopLocale } from './locale.ts'
import {
  DESKTOP_VOICE_CAPSULE_IPC,
  type DesktopVoiceCapsuleApi,
  type DesktopVoiceCapsuleLabels,
  type DesktopVoiceCapsuleView,
} from './voice-capsule-ipc.ts'

export { DESKTOP_VOICE_CAPSULE_IPC }
export type { DesktopVoiceCapsuleApi, DesktopVoiceCapsuleLabels, DesktopVoiceCapsuleView }

function voiceCapsuleLabelsFor(locale: string): DesktopVoiceCapsuleLabels {
  const { messages } = resolveDesktopLocale(locale)
  return {
    requesting: messages.voiceCapsuleRequesting,
    recording: messages.voiceCapsuleRecording,
    transcribing: messages.voiceCapsuleTranscribing,
    feedback: messages.voiceCapsuleFeedback,
    stop: messages.voiceCapsuleStop,
    send: messages.voiceCapsuleSend,
    cancel: messages.voiceCapsuleCancel,
    placeholder: messages.voiceCapsulePlaceholder,
  }
}

/** Dependencies required by {@link DesktopVoiceCapsuleController}. */
export interface DesktopVoiceCapsuleControllerOptions {
  readonly preload: string
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly onCommand: (command: DesktopVoiceCommand) => void
}

const CAPSULE_PAGE = 'dsh-app://shell/voice-capsule.html'
const CAPSULE_WIDTH = 408
const CAPSULE_HEIGHT = 76
const CAPSULE_BOTTOM_MARGIN = 28

/**
 * Evaluate whether the floating voice capsule should be visible right now.
 * Visible only during an active composer voice session while the main product window is unfocused, minimized, or hidden.
 * @param state - Latest voice capsule state published by the product renderer.
 * @param mainWindow - Current product window, if created.
 * @returns true when the capsule should be shown inactive above other windows.
 */
export function shouldShowVoiceCapsule(
  state: DesktopVoiceCapsuleState | undefined,
  mainWindow: Pick<BrowserWindow, 'isDestroyed' | 'isFocused' | 'isMinimized' | 'isVisible'> | undefined,
): boolean {
  if (state === undefined || state.phase === 'idle' || state.target !== 'composer') return false
  if (mainWindow === undefined || mainWindow.isDestroyed()) return true
  if (mainWindow.isMinimized() || !mainWindow.isVisible()) return true
  return !mainWindow.isFocused()
}

/** Owns the frameless, non-focus-stealing floating voice capsule window and its private IPC bridge. */
export class DesktopVoiceCapsuleController {
  private window: BrowserWindow | undefined
  private state: DesktopVoiceCapsuleView | undefined
  private disposed = false

  /** @param options - Preload path, main window accessor, and voice command callback. */
  constructor(private readonly options: DesktopVoiceCapsuleControllerOptions) {
    ipcMain.handle(DESKTOP_VOICE_CAPSULE_IPC.initial, (event) => {
      this.assertOwned(event)
      return this.state ?? null
    })
    ipcMain.on(DESKTOP_VOICE_CAPSULE_IPC.action, this.handleAction)
  }

  /** Publish updated dictation state and reconcile capsule visibility without stealing focus. */
  update(state: DesktopVoiceCapsuleState): void {
    if (this.disposed) return
    this.state = { ...state, labels: voiceCapsuleLabelsFor(state.locale) }
    this.syncMainWindowVisibility()
  }

  /** Show or hide the capsule according to current state and main-window focus/visibility. */
  syncMainWindowVisibility(): void {
    if (this.disposed) return
    if (!shouldShowVoiceCapsule(this.state, this.options.getMainWindow())) {
      this.hideWindow()
      return
    }
    const win = this.ensureWindow()
    this.positionBottomCenter(win)
    if (!win.webContents.isDestroyed()) {
      win.webContents.send(DESKTOP_VOICE_CAPSULE_IPC.state, this.state)
    }
    win.setAlwaysOnTop(true, 'pop-up-menu')
    if (!win.isVisible()) win.showInactive()
  }

  /** Destroy the capsule window and detach its private IPC handlers. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const win = this.window
    this.window = undefined
    if (win !== undefined && !win.isDestroyed()) win.destroy()
    ipcMain.removeHandler(DESKTOP_VOICE_CAPSULE_IPC.initial)
    ipcMain.removeListener(DESKTOP_VOICE_CAPSULE_IPC.action, this.handleAction)
  }

  private readonly handleAction = (event: IpcMainEvent, kind: unknown): void => {
    const win = this.window
    if (win === undefined || win.isDestroyed() || event.sender !== win.webContents
      || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== CAPSULE_PAGE) {
      return
    }
    if (kind === 'stop' || kind === 'send' || kind === 'cancel') {
      this.options.onCommand({ kind })
    }
  }

  private assertOwned(event: IpcMainInvokeEvent): void {
    const win = this.window
    if (win === undefined || win.isDestroyed() || event.sender !== win.webContents
      || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== CAPSULE_PAGE) {
      throw new Error('desktop voice capsule: rejected IPC from an unowned renderer')
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.window !== undefined && !this.window.isDestroyed()) return this.window
    const win = new BrowserWindow({
      width: CAPSULE_WIDTH,
      height: CAPSULE_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== CAPSULE_PAGE) event.preventDefault()
    })
    win.webContents.on('will-redirect', (event) => { event.preventDefault() })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('closed', () => {
      if (this.window === win) this.window = undefined
    })
    win.once('ready-to-show', () => {
      if (!this.disposed && shouldShowVoiceCapsule(this.state, this.options.getMainWindow()) && !win.isDestroyed()) {
        this.positionBottomCenter(win)
        win.setAlwaysOnTop(true, 'pop-up-menu')
        win.showInactive()
      }
    })
    this.window = win
    void win.loadURL(CAPSULE_PAGE).catch((error: unknown) => {
      console.warn('desktop voice capsule: failed to load document', error)
    })
    return win
  }

  private positionBottomCenter(win: BrowserWindow): void {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const { x, y, width, height } = display.workArea
    const nextX = Math.round(x + (width - CAPSULE_WIDTH) / 2)
    const nextY = Math.round(y + height - CAPSULE_HEIGHT - CAPSULE_BOTTOM_MARGIN)
    win.setBounds({ x: nextX, y: nextY, width: CAPSULE_WIDTH, height: CAPSULE_HEIGHT })
  }

  private hideWindow(): void {
    const win = this.window
    if (win !== undefined && !win.isDestroyed() && win.isVisible()) {
      win.hide()
    }
  }
}
