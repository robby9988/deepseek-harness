/** Win11 global frozen-screen Snap overlay: captures cursor display, hosts annotation canvas, and returns PNG + note. */
import { BrowserWindow, desktopCapturer, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { DesktopSnapLifecycleEvent, DesktopSnapResult, DesktopSnapTranscriptPayload } from './ipc.ts'
import { resolveDesktopLocale } from './locale.ts'
import {
  DESKTOP_SNAP_IPC,
  type DesktopSnapInitPayload,
  type DesktopSnapLabels,
  type DesktopSnapOverlayApi,
} from './snap-ipc.ts'

export { DESKTOP_SNAP_IPC }
export type { DesktopSnapInitPayload, DesktopSnapLabels, DesktopSnapOverlayApi }

function snapLabelsFor(locale: string): DesktopSnapLabels {
  const { messages } = resolveDesktopLocale(locale)
  return {
    hint: messages.snapHint,
    pen: messages.snapPen,
    rect: messages.snapRect,
    arrow: messages.snapArrow,
    undo: messages.snapUndo,
    reset: messages.snapReset,
    notePlaceholder: messages.snapNotePlaceholder,
    tabAdopt: messages.snapTabAdopt,
    cancel: messages.snapCancel,
    draft: messages.snapDraft,
    send: messages.snapSend,
  }
}

/** Dependencies required by {@link DesktopSnapOverlayController}. */
export interface DesktopSnapOverlayControllerOptions {
  readonly preload: string
  readonly onLifecycle: (event: DesktopSnapLifecycleEvent) => void
  readonly onResult: (result: DesktopSnapResult) => void
}

const SNAP_PAGE = 'dsh-app://shell/snap.html'
const MAX_PNG_BYTES = 32 * 1024 * 1024

const snapSubmitSchema = z.object({
  pngBytes: z.instanceof(Uint8Array).refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= MAX_PNG_BYTES, {
    message: 'Snap PNG payload is empty or exceeds the maximum size.',
  }),
  fileName: z.string().min(1).max(128).regex(/^snap-\d{8}-\d{6}\.png$/u),
  note: z.string().max(16_384),
  submit: z.boolean(),
})

/** Format a local timestamped Snap PNG filename (`snap-YYYYMMDD-HHmmss.png`). */
export function formatSnapFileName(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `snap-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`
}

/** Manages the single active frozen-screen Snap overlay window and its isolated IPC handlers. */
export class DesktopSnapOverlayController {
  private window: BrowserWindow | undefined
  private initPayload: DesktopSnapInitPayload | undefined
  private annotatingNotified = false
  private closedNotified = false
  private starting = false
  private disposed = false

  /** @param options - Preload path and main-process lifecycle/result callbacks. */
  constructor(private readonly options: DesktopSnapOverlayControllerOptions) {
    ipcMain.handle(DESKTOP_SNAP_IPC.init, (event) => {
      this.assertOwned(event)
      return this.initPayload ?? null
    })
    ipcMain.on(DESKTOP_SNAP_IPC.annotating, this.handleAnnotating)
    ipcMain.on(DESKTOP_SNAP_IPC.submit, this.handleSubmit)
    ipcMain.on(DESKTOP_SNAP_IPC.cancel, this.handleCancel)
  }

  /**
   * Capture the display under the cursor and open the frameless frozen-screen overlay.
   * @param options - Active theme and locale forwarded into the overlay toolbar and note bar.
   * @returns true if the overlay window opened, false if already active, disposed, or capture returned no source.
   */
  async start(options: { readonly theme: 'light' | 'dark'; readonly locale: string }): Promise<boolean> {
    if (this.disposed || this.starting) return false
    if (this.window !== undefined && !this.window.isDestroyed()) {
      this.window.focus()
      return true
    }
    this.starting = true
    let win: BrowserWindow | undefined
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const { x, y, width, height } = display.bounds
      const scaleFactor = display.scaleFactor || 1
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.max(1, Math.round(width * scaleFactor)),
          height: Math.max(1, Math.round(height * scaleFactor)),
        },
      })
      if (this.disposed) return false
      const matched = sources.find(source => source.display_id === String(display.id)) ?? sources[0]
      if (matched === undefined) return false

      this.initPayload = {
        imageDataUrl: matched.thumbnail.toDataURL(),
        displayWidth: width,
        displayHeight: height,
        scaleFactor,
        theme: options.theme,
        locale: options.locale,
        labels: snapLabelsFor(options.locale),
      }
      this.annotatingNotified = false
      this.closedNotified = false

      win = new BrowserWindow({
        x,
        y,
        width,
        height,
        show: false,
        frame: false,
        transparent: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: false,
        backgroundColor: options.theme === 'dark' ? '#16181D' : '#FAF9F6',
        webPreferences: {
          preload: this.options.preload,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      })
      const created = win
      created.setAlwaysOnTop(true, 'screen-saver')
      created.webContents.on('will-navigate', (event, url) => {
        if (url !== SNAP_PAGE) event.preventDefault()
      })
      created.webContents.on('will-redirect', (event) => { event.preventDefault() })
      created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      created.once('closed', () => {
        if (this.window === created) this.window = undefined
        this.emitClosedOnce()
      })
      created.once('ready-to-show', () => {
        if (!this.disposed && !created.isDestroyed()) {
          created.setBounds({ x, y, width, height })
          created.setAlwaysOnTop(true, 'screen-saver')
          created.show()
          created.focus()
        }
      })
      this.window = created
      await created.loadURL(SNAP_PAGE)
      if (this.disposed) {
        if (!created.isDestroyed()) created.destroy()
        return false
      }
      return true
    } catch (error) {
      if (win !== undefined && !win.isDestroyed()) {
        win.destroy()
      }
      if (this.window === win) this.window = undefined
      this.emitClosedOnce()
      throw error
    } finally {
      this.starting = false
    }
  }

  /** Forward live voice dictation transcript updates into the active Snap note bar. */
  sendTranscript(payload: DesktopSnapTranscriptPayload): void {
    const win = this.window
    if (this.disposed || win === undefined || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(DESKTOP_SNAP_IPC.transcript, payload)
  }

  /** Close any active overlay window and detach private IPC handlers. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeWindow()
    ipcMain.removeHandler(DESKTOP_SNAP_IPC.init)
    ipcMain.removeListener(DESKTOP_SNAP_IPC.annotating, this.handleAnnotating)
    ipcMain.removeListener(DESKTOP_SNAP_IPC.submit, this.handleSubmit)
    ipcMain.removeListener(DESKTOP_SNAP_IPC.cancel, this.handleCancel)
  }

  private readonly handleAnnotating = (event: IpcMainEvent): void => {
    if (!this.isOwnedEvent(event) || this.annotatingNotified) return
    this.annotatingNotified = true
    this.options.onLifecycle({ phase: 'annotating' })
  }

  private readonly handleSubmit = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isOwnedEvent(event)) return
    const parsed = snapSubmitSchema.safeParse(raw)
    if (!parsed.success) return
    const result: DesktopSnapResult = {
      pngBytes: new Uint8Array(parsed.data.pngBytes),
      fileName: parsed.data.fileName,
      note: parsed.data.note,
      submit: parsed.data.submit,
    }
    this.closeWindow()
    this.emitClosedOnce()
    this.options.onResult(result)
  }

  private readonly handleCancel = (event: IpcMainEvent): void => {
    if (!this.isOwnedEvent(event)) return
    this.closeWindow()
    this.emitClosedOnce()
  }

  private emitClosedOnce(): void {
    if (this.closedNotified) return
    this.closedNotified = true
    this.initPayload = undefined
    this.options.onLifecycle({ phase: 'closed' })
  }

  private closeWindow(): void {
    const win = this.window
    this.window = undefined
    if (win !== undefined && !win.isDestroyed()) win.destroy()
  }

  private isOwnedEvent(event: IpcMainEvent): boolean {
    const win = this.window
    return win !== undefined && !win.isDestroyed() && event.sender === win.webContents
      && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === SNAP_PAGE
  }

  private assertOwned(event: IpcMainInvokeEvent): void {
    const win = this.window
    if (win === undefined || win.isDestroyed() || event.sender !== win.webContents
      || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== SNAP_PAGE) {
      throw new Error('desktop snap: rejected IPC from an unowned renderer')
    }
  }
}
