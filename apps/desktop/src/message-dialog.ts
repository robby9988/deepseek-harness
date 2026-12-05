/** Main-owned update confirmations; closing or replacing a dialog never grants installation permission. */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron'
import type { DesktopLocale } from './locale.ts'
import type { DesktopDialogOverlays, DesktopDialogOverlay } from './dialog-overlay.ts'

/** Channels available only to the isolated message-dialog document. */
export const DESKTOP_DIALOG_IPC = { status: 'dsh-desktop-dialog:status', changed: 'dsh-desktop-dialog:changed', respond: 'dsh-desktop-dialog:respond' } as const

/** Text and choices supplied by the main process, never by product documents. */
export interface DesktopDialogView {
  /** Button running a main-owned action; responses are disabled until it settles. */
  readonly busyButton?: number
  /** Identifies the displayed choices; a response from an older prompt is rejected. */
  readonly revision: number
  readonly locale: string
  readonly title: string
  readonly message: string
  readonly detail: string
  readonly buttons: readonly string[]
  readonly cancelId: number
  readonly closeLabel: string
  readonly technicalDetails: string
  readonly technicalDetailsLabel: string
}

/** Electron message options with separately expandable, main-owned diagnostics. */
export interface DesktopDialogOptions extends MessageBoxOptions {
  readonly technicalDetails?: string
  /** Synchronous auxiliary action that leaves the current prompt and choices open. */
  readonly keepOpenAction?: { index: number; run: () => void }
  /** Main-owned action kept in this dialog; false keeps the prompt open for correction. */
  readonly action?: { index: number; run: () => Promise<boolean> }
}

/** The document can select only a displayed response index. */
export interface DesktopDialogApi {
  status(): Promise<DesktopDialogView | null>
  respond(revision: number, index: number): Promise<void>
  subscribe(listener: (view: DesktopDialogView | null) => void): () => void
}

// main.ts's protocol.handle shell route serves this document and its renderer assets; the modal requires that route.
const page = 'dsh-app://shell/message-dialog.html'

/** One fading backdrop with replaceable confirmation content and explicitly owned cancellation. */
export class DesktopDialog {
  private disposed = false
  private revision = 0
  private view: DesktopDialogOverlay | undefined
  private parent: BrowserWindow | undefined
  private closing: ReturnType<typeof setTimeout> | undefined
  private active: {
    view: DesktopDialogView
    finish: (index: number, retain?: boolean) => void
    respond: (index: number) => Promise<void>
  } | undefined

  /** Focus the current explanation or confirmation without replacing it or granting permission. */
  focus(): void {
    if (this.active === undefined || this.parent?.isDestroyed() !== false) return
    this.parent.focus()
    this.view?.webContents.focus()
  }

  /** Whether a shell prompt is awaiting a response. */
  get isOpen(): boolean { return this.active !== undefined }

  /**
   * @param preload - Bundled isolated preload.
   * @param locale - Shell-owned copy or a reader of the current UI language.
   * @param overlays - Application-owned view creation and input tracking.
   */
  constructor(private readonly preload: string, private readonly locale: DesktopLocale | (() => DesktopLocale),
    private readonly overlays: Pick<DesktopDialogOverlays, 'create'>) {
    ipcMain.handle(DESKTOP_DIALOG_IPC.status, (event) => { this.owned(event); return this.active?.view ?? null })
    ipcMain.handle(DESKTOP_DIALOG_IPC.respond, (event, revision: unknown, index: unknown) => {
      this.owned(event)
      const active = this.active
      if (active === undefined || revision !== active.view.revision) throw new Error('desktop dialog: stale dialog response')
      if (typeof index !== 'number' || !Number.isInteger(index)
        || (index !== active.view.cancelId && (index < 0 || index >= active.view.buttons.length))) {
        throw new Error('desktop dialog: invalid dialog response')
      }
      if (active.view.busyButton !== undefined) return
      return active.respond(index)
    })
  }

  /**
   * @param parent - Window blocked by this confirmation.
   * @param options - Main-owned localized content, response choices, and optional cancellation signal.
   * @returns A displayed response, or cancellation on replacement, abort, close, or load failure; backdrop dismissal fades independently.
   */
  show(parent: BrowserWindow, options: DesktopDialogOptions): Promise<MessageBoxReturnValue> {
    const locale = typeof this.locale === 'function' ? this.locale() : this.locale
    const buttons = options.buttons ?? [locale.messages.dialogAcknowledge]
    const cancelId = options.cancelId ?? buttons.length - 1
    if (this.disposed || options.signal?.aborted === true || parent.isDestroyed()) {
      return Promise.resolve({ response: cancelId, checkboxChecked: false })
    }
    if (this.parent !== parent) { this.cancel(); this.close() }
    this.active?.finish(this.active.view.cancelId, true)
    clearTimeout(this.closing)
    this.closing = undefined
    const existing = this.view
    const surface = existing ?? this.overlays.create(parent, this.preload)
    this.view = surface
    this.parent = parent
    let view: DesktopDialogView = { revision: ++this.revision, locale: locale.id, title: options.title ?? '', message: options.message,
      detail: options.detail ?? '', buttons, cancelId, closeLabel: locale.messages.dialogClose,
      technicalDetails: options.technicalDetails ?? '', technicalDetailsLabel: locale.messages.dialogTechnicalDetails }
    return new Promise((resolve) => {
      const abort = (): void => { finish(cancelId) }
      const finish = (response: number, retain = false): void => {
        if (this.active?.view !== view) return
        this.active = undefined
        options.signal?.removeEventListener('abort', abort)
        if (!retain && !surface.webContents.isDestroyed()) {
          surface.webContents.send(DESKTOP_DIALOG_IPC.changed, null)
          this.closing = setTimeout(() => { this.close() }, 150)
        }
        resolve({ response, checkboxChecked: false })
      }
      const respond = async (index: number): Promise<void> => {
        const publish = (busy: boolean): void => {
          const { busyButton: _busy, ...rest } = view
          view = { ...rest, revision: ++this.revision, ...(busy ? { busyButton: index } : {}) }
          if (this.active !== undefined) this.active.view = view
          surface.webContents.send(DESKTOP_DIALOG_IPC.changed, view)
        }
        if (options.keepOpenAction?.index === index) {
          options.keepOpenAction.run()
          publish(false)
          return
        }
        if (options.action?.index !== index) { finish(index); return }
        publish(true)
        // Keep a fast local read perceptible without delaying the operation itself.
        const held = new Promise<void>((resolveHold) => { setTimeout(resolveHold, 500) })
        try {
          const close = await options.action.run()
          await held
          if (this.active?.view !== view) return
          if (close) finish(index)
          else publish(false)
        } catch (error) {
          await held
          if (this.active?.view === view) publish(false)
          throw error
        }
      }
      this.active = { view, finish, respond }
      options.signal?.addEventListener('abort', abort, { once: true })
      if (existing !== undefined) { surface.webContents.send(DESKTOP_DIALOG_IPC.changed, view); return }
      const failed = (): void => { if (this.view === surface) { this.cancel(); this.close() } }
      surface.webContents.once('destroyed', failed)
      surface.webContents.once('render-process-gone', failed)
      surface.webContents.once('preload-error', failed)
      surface.webContents.on('will-navigate', (event, url) => { if (url !== page) event.preventDefault() })
      surface.webContents.on('will-redirect', (event) => { event.preventDefault() })
      surface.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      void surface.loadURL(page).catch(failed)
    })
  }

  /** Cancel the displayed prompt without authorizing any operation. */
  cancel(): void { this.active?.finish(this.active.view.cancelId) }

  /** Close the document and detach its private IPC handlers. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancel()
    this.close()
    ipcMain.removeHandler(DESKTOP_DIALOG_IPC.status)
    ipcMain.removeHandler(DESKTOP_DIALOG_IPC.respond)
  }

  private close(): void {
    clearTimeout(this.closing)
    this.closing = undefined
    const surface = this.view
    this.view = undefined
    this.parent = undefined
    surface?.destroy()
  }

  private owned(event: IpcMainInvokeEvent): void {
    const surface = this.view
    if (surface === undefined || event.sender !== surface.webContents
      || event.senderFrame !== surface.webContents.mainFrame || event.senderFrame.url !== page) {
      throw new Error('desktop dialog: rejected unowned dialog renderer')
    }
  }
}
