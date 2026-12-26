/**
 * Desktop multimodal coordinator: global shortcuts, lazy Win32 push-to-talk hook polling,
 * floating voice capsule lifecycle, and frozen-screen Snap overlay orchestration.
 */
import { ipcMain, type BrowserWindow, type GlobalShortcut, type IpcMainEvent, type IpcMainInvokeEvent, type PowerMonitor } from 'electron'
import { z } from 'zod'
import {
  DESKTOP_IPC,
  SCHEME,
  type DesktopMultimodalPreferences,
  type DesktopMultimodalStatus,
  type DesktopPttKey,
  type DesktopShortcutState,
  type DesktopSnapLifecycleEvent,
  type DesktopSnapResult,
  type DesktopSnapTranscriptPayload,
  type DesktopVoiceCapsuleState,
  type DesktopVoiceCommand,
} from './ipc.ts'
import {
  defaultMultimodalPreferences,
  mergeMultimodalPreferences,
  readMultimodalPreferences,
  writeMultimodalPreferences,
} from './multimodal-settings.ts'

/** Normalized event drained from the native Win32 push-to-talk hook adapter. */
export type Win32PttAdapterEvent =
  | { readonly kind: 'down'; readonly key: DesktopPttKey; readonly timestampMs: number }
  | { readonly kind: 'up'; readonly key: DesktopPttKey; readonly timestampMs: number; readonly durationMs: number }
  | { readonly kind: 'cancelled'; readonly key: DesktopPttKey; readonly timestampMs: number; readonly reason: 'altgr' | 'combo' }

/** Injectable seam over `@deepseek-ai/node-addon-system/ptt` for tests and non-Windows hosts. */
export interface Win32PttAdapter {
  isSupported(): boolean
  start(options: { readonly key: DesktopPttKey }): void
  poll(): Win32PttAdapterEvent[]
  stop(): void
}

/** Narrow interface implemented by the floating voice capsule controller. */
export interface VoiceCapsuleSink {
  update(state: DesktopVoiceCapsuleState): void
  syncMainWindowVisibility(): void
  dispose(): void
}

/** Narrow interface implemented by the frozen-screen Snap overlay controller. */
export interface SnapOverlaySink {
  start(options: { readonly theme: 'light' | 'dark'; readonly locale: string }): Promise<boolean>
  sendTranscript(payload: DesktopSnapTranscriptPayload): void
  dispose(): void
}

/** Dependencies required by {@link DesktopMultimodalController}. */
export interface DesktopMultimodalControllerOptions {
  readonly userData: string
  readonly platform?: NodeJS.Platform
  readonly globalShortcut: Pick<GlobalShortcut, 'register' | 'unregister'>
  readonly powerMonitor: Pick<PowerMonitor, 'on' | 'off'>
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly assertProductSender: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly getTheme: () => 'light' | 'dark'
  readonly getLocale: () => string
  readonly voiceCapsule: VoiceCapsuleSink
  readonly snapOverlay: SnapOverlaySink
  readonly loadPttAdapter?: () => Promise<Win32PttAdapter>
  readonly pollIntervalMs?: number
}

const DEFAULT_POLL_INTERVAL_MS = 25

const voiceCapsuleStateSchema = z.object({
  phase: z.enum(['idle', 'requesting', 'recording', 'transcribing', 'feedback']),
  level: z.number().finite().min(0).max(1),
  partialText: z.string().max(16_384),
  message: z.string().max(2_048).optional(),
  theme: z.enum(['light', 'dark']),
  locale: z.string().max(32),
  target: z.enum(['composer', 'snap']),
})

const snapTranscriptSchema = z.object({
  partialText: z.string().max(16_384),
  finalText: z.string().max(16_384).optional(),
  recording: z.boolean(),
  level: z.number().finite().min(0).max(1),
})

/** Default lazy loader importing `@deepseek-ai/node-addon-system/ptt` without failing startup off Windows. */
async function defaultLoadPttAdapter(): Promise<Win32PttAdapter> {
  const mod = await import('@deepseek-ai/node-addon-system/ptt')
  return {
    isSupported: () => mod.pttSupported(),
    start: (options) => { mod.startPttHook(options) },
    poll: () => mod.pollPttEvents(),
    stop: () => { mod.stopPttHook() },
  }
}

/** Coordinates OS-level voice triggers, push-to-talk polling, floating capsule, and frozen-screen snap capture. */
export class DesktopMultimodalController {
  private readonly platform: NodeJS.Platform
  private readonly pollIntervalMs: number
  private readonly loadPttAdapter: () => Promise<Win32PttAdapter>
  private preferences: DesktopMultimodalPreferences
  private voiceShortcut: DesktopShortcutState = 'disabled'
  private snapShortcut: DesktopShortcutState = 'disabled'
  private win32Ptt: 'active' | 'disabled' | 'unavailable' = 'disabled'
  private registeredVoiceAccelerator: string | undefined
  private registeredSnapAccelerator: string | undefined
  private pttAdapter: Win32PttAdapter | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private suspended = false
  private disposed = false
  private activeInit: Promise<void> | undefined
  private pttSync: Promise<void> = Promise.resolve()
  private serializeUpdate: Promise<DesktopMultimodalStatus> = Promise.resolve({
    preferences: defaultMultimodalPreferences(),
    voiceShortcut: 'disabled',
    snapShortcut: 'disabled',
    win32Ptt: 'disabled',
  })
  private readonly onSuspend = (): void => { this.handleSuspend() }
  private readonly onResume = (): void => { this.handleResume() }

  /** @param options - Platform seams, IPC ownership verifier, and capsule/snap sinks. */
  constructor(private readonly options: DesktopMultimodalControllerOptions) {
    this.platform = options.platform ?? process.platform
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.loadPttAdapter = options.loadPttAdapter ?? defaultLoadPttAdapter
    this.preferences = defaultMultimodalPreferences(this.platform)
    this.registerIpcHandlers()
    this.options.powerMonitor.on('suspend', this.onSuspend)
    this.options.powerMonitor.on('resume', this.onResume)
  }

  /** Load persisted preferences and activate configured shortcuts and push-to-talk hooks. */
  async initialize(): Promise<void> {
    if (this.disposed) return
    if (this.activeInit === undefined) {
      const next = this.serializeUpdate.then(async () => {
        if (this.disposed) return this.getStatus()
        this.preferences = await readMultimodalPreferences(this.options.userData, this.platform)
        if (this.disposed) return this.getStatus()
        this.applyGlobalShortcuts()
        await this.enqueuePttSync()
        return this.getStatus()
      })
      this.serializeUpdate = next.catch(() => this.getStatus())
      this.activeInit = next.then(() => undefined)
    }
    await this.activeInit
  }

  /** Return the current preferences and OS registration status snapshot. */
  getStatus(): DesktopMultimodalStatus {
    return {
      preferences: { ...this.preferences },
      voiceShortcut: this.voiceShortcut,
      snapShortcut: this.snapShortcut,
      win32Ptt: this.win32Ptt,
    }
  }

  /**
   * Validate, persist, and apply a partial preference patch atomically.
   * @param patch - Untrusted partial preference update from IPC or settings UI.
   * @returns Updated status after re-registering shortcuts and PTT hooks.
   */
  updatePreferences(patch: unknown): Promise<DesktopMultimodalStatus> {
    const next = this.serializeUpdate.then(async () => {
      if (this.disposed) return this.getStatus()
      const merged = mergeMultimodalPreferences(this.preferences, patch)
      await writeMultimodalPreferences(this.options.userData, merged)
      if (this.disposed) return this.getStatus()
      this.preferences = merged
      this.applyGlobalShortcuts()
      await this.enqueuePttSync()
      return this.getStatus()
    })
    this.serializeUpdate = next.catch(() => this.getStatus())
    return next
  }

  /** Dispatch a voice command to the main product window without stealing foreground focus. */
  emitVoiceCommand(command: DesktopVoiceCommand): void {
    if (this.disposed) return
    const mainWindow = this.options.getMainWindow()
    if (mainWindow === undefined || mainWindow.isDestroyed()) return
    mainWindow.webContents.send(DESKTOP_IPC.multimodalVoiceCommand, command)
  }

  /** Trigger the global frozen-screen Snap overlay using the active theme and locale. */
  async startSnap(): Promise<boolean> {
    if (this.disposed) return false
    return this.options.snapOverlay.start({
      theme: this.options.getTheme(),
      locale: this.options.getLocale(),
    })
  }

  /** Emit a Snap lifecycle transition (`annotating` or `closed`) to the main product window. */
  emitSnapLifecycle(event: DesktopSnapLifecycleEvent): void {
    if (this.disposed) return
    const mainWindow = this.options.getMainWindow()
    if (mainWindow === undefined || mainWindow.isDestroyed()) return
    mainWindow.webContents.send(DESKTOP_IPC.multimodalSnapLifecycle, event)
  }

  /** Deliver a finalized Snap result to the product window and bring the window to the foreground. */
  emitSnapResult(result: DesktopSnapResult): void {
    if (this.disposed) return
    const mainWindow = this.options.getMainWindow()
    if (mainWindow === undefined || mainWindow.isDestroyed()) return
    mainWindow.webContents.send(DESKTOP_IPC.multimodalSnapResult, result)
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }

  /** Sync floating voice capsule visibility when the main window gains or loses focus/visibility. */
  syncMainWindowVisibility(): void {
    if (this.disposed) return
    this.options.voiceCapsule.syncMainWindowVisibility()
  }

  /** Unregister all shortcuts, stop PTT hook polling, remove IPC handlers, and dispose child overlays. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unregisterGlobalShortcuts()
    this.stopPttPollingAndHook()
    this.options.powerMonitor.off('suspend', this.onSuspend)
    this.options.powerMonitor.off('resume', this.onResume)
    ipcMain.removeHandler(DESKTOP_IPC.multimodalGetStatus)
    ipcMain.removeHandler(DESKTOP_IPC.multimodalUpdatePreferences)
    ipcMain.removeHandler(DESKTOP_IPC.multimodalStartSnap)
    ipcMain.removeListener(DESKTOP_IPC.multimodalUpdateVoiceCapsule, this.onCapsuleUpdate)
    ipcMain.removeListener(DESKTOP_IPC.multimodalSnapTranscript, this.onSnapTranscript)
    this.options.voiceCapsule.dispose()
    this.options.snapOverlay.dispose()
  }

  private readonly onCapsuleUpdate = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isOwnedMainEvent(event)) return
    const parsed = voiceCapsuleStateSchema.safeParse(raw)
    if (!parsed.success) return
    this.options.voiceCapsule.update({
      phase: parsed.data.phase,
      level: parsed.data.level,
      partialText: parsed.data.partialText,
      theme: parsed.data.theme,
      locale: parsed.data.locale,
      target: parsed.data.target,
      ...(parsed.data.message === undefined ? {} : { message: parsed.data.message }),
    })
  }

  private readonly onSnapTranscript = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isOwnedMainEvent(event)) return
    const parsed = snapTranscriptSchema.safeParse(raw)
    if (!parsed.success) return
    this.options.snapOverlay.sendTranscript({
      partialText: parsed.data.partialText,
      recording: parsed.data.recording,
      level: parsed.data.level,
      ...(parsed.data.finalText === undefined ? {} : { finalText: parsed.data.finalText }),
    })
  }

  private isOwnedMainEvent(event: IpcMainEvent): boolean {
    const mainWindow = this.options.getMainWindow()
    if (mainWindow === undefined || mainWindow.isDestroyed()) return false
    if (event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      return false
    }
    return event.senderFrame.url.startsWith(`${SCHEME}://app/`)
  }

  private registerIpcHandlers(): void {
    ipcMain.handle(DESKTOP_IPC.multimodalGetStatus, (event) => {
      this.options.assertProductSender(event)
      return this.getStatus()
    })
    ipcMain.handle(DESKTOP_IPC.multimodalUpdatePreferences, async (event, patch: unknown) => {
      this.options.assertProductSender(event)
      return this.updatePreferences(patch)
    })
    ipcMain.handle(DESKTOP_IPC.multimodalStartSnap, async (event) => {
      this.options.assertProductSender(event)
      return this.startSnap()
    })
    ipcMain.on(DESKTOP_IPC.multimodalUpdateVoiceCapsule, this.onCapsuleUpdate)
    ipcMain.on(DESKTOP_IPC.multimodalSnapTranscript, this.onSnapTranscript)
  }

  private unregisterGlobalShortcuts(): void {
    if (this.registeredVoiceAccelerator !== undefined) {
      this.options.globalShortcut.unregister(this.registeredVoiceAccelerator)
      this.registeredVoiceAccelerator = undefined
    }
    if (this.registeredSnapAccelerator !== undefined) {
      this.options.globalShortcut.unregister(this.registeredSnapAccelerator)
      this.registeredSnapAccelerator = undefined
    }
  }

  private registerOneShortcut(
    accelerator: string,
    handler: () => void,
  ): { readonly state: DesktopShortcutState; readonly registered?: string } {
    const trimmed = accelerator.trim()
    if (trimmed === '') return { state: 'disabled' }
    let ok = false
    try {
      ok = this.options.globalShortcut.register(trimmed, handler)
    } catch (error) {
      console.warn(`desktop multimodal: invalid or unsupported accelerator "${trimmed}"`, error)
      return { state: 'unsupported' }
    }
    if (!ok) return { state: 'conflict' }
    return { state: 'registered', registered: trimmed }
  }

  private applyGlobalShortcuts(): void {
    this.unregisterGlobalShortcuts()
    const voice = this.registerOneShortcut(this.preferences.voiceToggleAccelerator, () => {
      this.emitVoiceCommand({ kind: 'toggle' })
    })
    this.voiceShortcut = voice.state
    this.registeredVoiceAccelerator = voice.registered

    const snap = this.registerOneShortcut(this.preferences.snapAccelerator, () => {
      void this.startSnap()
    })
    this.snapShortcut = snap.state
    this.registeredSnapAccelerator = snap.registered
  }

  private handleSuspend(): void {
    this.suspended = true
    this.stopPttPollingAndHook()
    if (this.preferences.win32PttEnabled && this.platform === 'win32') {
      this.win32Ptt = 'disabled'
    }
  }

  private handleResume(): void {
    this.suspended = false
    if (!this.disposed) {
      void this.enqueuePttSync()
    }
  }

  private enqueuePttSync(): Promise<void> {
    const next = this.pttSync.then(async () => {
      await this.applyPttState()
    })
    this.pttSync = next.catch(() => undefined)
    return next
  }

  private stopPttPollingAndHook(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    try {
      this.pttAdapter?.stop()
    } catch (error) {
      console.warn('desktop multimodal: failed to stop Win32 PTT hook cleanly', error)
    }
  }

  private async applyPttState(): Promise<void> {
    this.stopPttPollingAndHook()
    if (this.platform !== 'win32') {
      this.win32Ptt = 'unavailable'
      return
    }
    if (!this.preferences.win32PttEnabled || this.suspended || this.disposed) {
      this.win32Ptt = 'disabled'
      return
    }
    let adapter = this.pttAdapter
    if (adapter === undefined) {
      try {
        adapter = await this.loadPttAdapter()
        this.pttAdapter = adapter
      } catch (error) {
        console.warn('desktop multimodal: failed to load Win32 PTT adapter', error)
        this.win32Ptt = 'unavailable'
        return
      }
    }
    if (this.disposed || this.suspended || !this.preferences.win32PttEnabled) {
      this.win32Ptt = 'disabled'
      return
    }
    if (!adapter.isSupported()) {
      this.win32Ptt = 'unavailable'
      return
    }
    try {
      adapter.start({ key: this.preferences.win32PttKey })
    } catch (error) {
      console.warn('desktop multimodal: failed to start Win32 PTT hook', error)
      this.win32Ptt = 'unavailable'
      return
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    this.win32Ptt = 'active'
    this.pollTimer = setInterval(() => {
      this.pollPttOnce()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  private pollPttOnce(): void {
    if (this.disposed || this.suspended || this.pttAdapter === undefined) return
    let events: Win32PttAdapterEvent[]
    try {
      events = this.pttAdapter.poll()
    } catch (error) {
      console.warn('desktop multimodal: Win32 PTT poll failed, disabling hook', error)
      this.stopPttPollingAndHook()
      this.win32Ptt = 'unavailable'
      return
    }
    for (const event of events) {
      switch (event.kind) {
        case 'down':
          this.emitVoiceCommand({ kind: 'ptt-down', key: event.key })
          break
        case 'up':
          this.emitVoiceCommand({ kind: 'ptt-up', key: event.key, durationMs: event.durationMs })
          break
        case 'cancelled':
          this.emitVoiceCommand({ kind: 'ptt-cancel' })
          break
      }
    }
  }
}
