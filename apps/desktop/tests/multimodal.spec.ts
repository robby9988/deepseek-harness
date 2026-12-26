import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, MenuItemConstructorOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_IPC, type DesktopVoiceCapsuleState, type DesktopVoiceCommand } from '../src/ipc.ts'
import { resolveDesktopLocale } from '../src/locale.ts'
import {
  MULTIMODAL_SETTINGS_FILENAME,
  defaultMultimodalPreferences,
  mergeMultimodalPreferences,
  readMultimodalPreferences,
  writeMultimodalPreferences,
} from '../src/multimodal-settings.ts'
import {
  DesktopMultimodalController,
  type SnapOverlaySink,
  type VoiceCapsuleSink,
  type Win32PttAdapter,
  type Win32PttAdapterEvent,
} from '../src/multimodal.ts'
import { DESKTOP_SNAP_IPC, DesktopSnapOverlayController, formatSnapFileName } from '../src/snap-overlay.ts'
import { DesktopTray } from '../src/tray.ts'
import { DESKTOP_VOICE_CAPSULE_IPC, DesktopVoiceCapsuleController, shouldShowVoiceCapsule } from '../src/voice-capsule.ts'

const electronMock = await vi.hoisted(async () => {
  const { EventEmitter: EE } = await import('node:events')
  const invokeHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const onListeners = new Map<string, Set<(event: IpcMainEvent, ...args: unknown[]) => void>>()
  const windows: FakeBrowserWindow[] = []
  const menus: MenuItemConstructorOptions[][] = []

  class FakeWebContents extends EE {
    readonly sent: Array<{ channel: string; payload: unknown }> = []
    readonly mainFrame = { url: 'dsh-app://shell/snap.html' }
    destroyed = false
    send = vi.fn((channel: string, payload?: unknown) => {
      this.sent.push({ channel, payload })
    })
    isDestroyed = () => this.destroyed
    setWindowOpenHandler = vi.fn()
  }

  class FakeBrowserWindow extends EE {
    readonly webContents = new FakeWebContents()
    readonly setAlwaysOnTop = vi.fn()
    readonly setBounds = vi.fn()
    readonly show = vi.fn(() => { this.visible = true })
    readonly showInactive = vi.fn(() => { this.visible = true })
    readonly hide = vi.fn(() => { this.visible = false })
    readonly focus = vi.fn(() => { this.focused = true })
    readonly restore = vi.fn(() => { this.minimized = false })
    readonly loadURL = vi.fn(async (url: string) => {
      this.webContents.mainFrame.url = url
    })
    readonly destroy = vi.fn(() => {
      this.destroyed = true
      this.webContents.destroyed = true
      this.emit('closed')
    })
    destroyed = false
    visible = false
    focused = false
    minimized = false
    constructor(readonly options: Record<string, unknown>) {
      super()
      windows.push(this)
    }
    isDestroyed = () => this.destroyed
    isVisible = () => this.visible
    isFocused = () => this.focused
    isMinimized = () => this.minimized
  }

  class FakeTray extends EE {
    readonly setToolTip = vi.fn()
    readonly setContextMenu = vi.fn()
    readonly destroy = vi.fn()
    constructor(readonly image: unknown) { super() }
  }

  const getSources = vi.fn(async () => [
    {
      display_id: '999',
      thumbnail: { toDataURL: () => 'data:image/png;base64,OTHER' },
    },
    {
      display_id: '42',
      thumbnail: { toDataURL: () => 'data:image/png;base64,MATCHED' },
    },
  ])

  return {
    invokeHandlers,
    onListeners,
    windows,
    menus,
    FakeBrowserWindow,
    FakeTray,
    getSources,
    ipcMain: {
      handle: vi.fn((channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        invokeHandlers.set(channel, handler)
      }),
      removeHandler: vi.fn((channel: string) => {
        invokeHandlers.delete(channel)
      }),
      on: vi.fn((channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) => {
        const set = onListeners.get(channel) ?? new Set()
        set.add(listener)
        onListeners.set(channel, set)
      }),
      removeListener: vi.fn((channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) => {
        onListeners.get(channel)?.delete(listener)
      }),
    },
    screen: {
      getCursorScreenPoint: vi.fn(() => ({ x: 100, y: 100 })),
      getDisplayNearestPoint: vi.fn(() => ({
        id: 42,
        scaleFactor: 2,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      })),
    },
    desktopCapturer: { getSources },
    nativeImage: { createFromPath: vi.fn((path: string) => ({ path })) },
    Menu: {
      buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
        menus.push(template)
        return { template }
      }),
    },
  }
})

vi.mock('electron', () => ({
  BrowserWindow: electronMock.FakeBrowserWindow,
  Tray: electronMock.FakeTray,
  Menu: electronMock.Menu,
  nativeImage: electronMock.nativeImage,
  ipcMain: electronMock.ipcMain,
  screen: electronMock.screen,
  desktopCapturer: electronMock.desktopCapturer,
}))

const tempDirs: string[] = []
afterEach(async () => {
  electronMock.invokeHandlers.clear()
  electronMock.onListeners.clear()
  electronMock.windows.length = 0
  electronMock.menus.length = 0
  vi.clearAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multimodal-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeMainWindow(overrides: Partial<{
  destroyed: boolean
  focused: boolean
  minimized: boolean
  visible: boolean
  url: string
}> = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const mainFrame = { url: overrides.url ?? 'dsh-app://app/' }
  const webContents = {
    mainFrame,
    send: vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload })
    }),
  }
  const win = {
    webContents,
    sent,
    isDestroyed: vi.fn(() => overrides.destroyed ?? false),
    isFocused: vi.fn(() => overrides.focused ?? true),
    isMinimized: vi.fn(() => overrides.minimized ?? false),
    isVisible: vi.fn(() => overrides.visible ?? true),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  }
  return win
}

function emitOn(channel: string, event: IpcMainEvent, ...args: unknown[]): void {
  const listeners = electronMock.onListeners.get(channel)
  if (listeners === undefined) return
  for (const listener of listeners) listener(event, ...args)
}

describe('multimodal settings persistence', () => {
  it('returns platform defaults when multimodal.json is absent and persists atomically', async () => {
    const dir = await makeTempDir()
    const winDefaults = defaultMultimodalPreferences('win32')
    expect(winDefaults).toEqual({
      voiceToggleAccelerator: 'Alt+Space',
      snapAccelerator: 'Alt+Shift+A',
      win32PttEnabled: true,
      win32PttKey: 'right_alt',
    })
    expect(defaultMultimodalPreferences('darwin').win32PttEnabled).toBe(false)

    expect(await readMultimodalPreferences(dir, 'win32')).toEqual(winDefaults)

    const updated = mergeMultimodalPreferences(winDefaults, {
      voiceToggleAccelerator: '  Ctrl+Shift+V  ',
      win32PttKey: 'right_ctrl',
    })
    await writeMultimodalPreferences(dir, updated)
    const raw = await readFile(join(dir, MULTIMODAL_SETTINGS_FILENAME), 'utf8')
    expect(JSON.parse(raw)).toEqual(updated)
    expect(await readMultimodalPreferences(dir, 'win32')).toEqual(updated)
  })

  it('falls back to defaults on invalid JSON or invalid schema', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, MULTIMODAL_SETTINGS_FILENAME), '{not-json', 'utf8')
    expect(await readMultimodalPreferences(dir, 'win32')).toEqual(defaultMultimodalPreferences('win32'))

    await writeFile(
      join(dir, MULTIMODAL_SETTINGS_FILENAME),
      JSON.stringify({ win32PttKey: 'left_alt' }),
      'utf8',
    )
    expect(await readMultimodalPreferences(dir, 'win32')).toEqual(defaultMultimodalPreferences('win32'))
  })
})

describe('DesktopMultimodalController', () => {
  function setupController(options: {
    userData: string
    platform?: NodeJS.Platform
    register?: (accel: string, cb: () => void) => boolean
    pttAdapter?: Win32PttAdapter
    mainWindow?: ReturnType<typeof makeFakeMainWindow>
  }) {
    const registered = new Map<string, () => void>()
    const globalShortcut = {
      register: vi.fn((accel: string, cb: () => void) => {
        const ok = options.register ? options.register(accel, cb) : true
        if (ok) registered.set(accel, cb)
        return ok
      }),
      unregister: vi.fn((accel: string) => { registered.delete(accel) }),
    }
    const powerMonitor = new EventEmitter()
    const mainWindow = options.mainWindow ?? makeFakeMainWindow()
    const voiceCapsule: VoiceCapsuleSink = {
      update: vi.fn(),
      syncMainWindowVisibility: vi.fn(),
      dispose: vi.fn(),
    }
    const snapOverlay: SnapOverlaySink = {
      start: vi.fn(async () => true),
      sendTranscript: vi.fn(),
      dispose: vi.fn(),
    }
    const assertProductSender = vi.fn((event: IpcMainInvokeEvent) => {
      if (event.sender !== (mainWindow.webContents as never) || event.senderFrame !== mainWindow.webContents.mainFrame) {
        throw new Error('rejected unowned renderer')
      }
      return mainWindow as never as BrowserWindow
    })

    const controller = new DesktopMultimodalController({
      userData: options.userData,
      platform: options.platform ?? 'win32',
      globalShortcut,
      powerMonitor: powerMonitor as never,
      getMainWindow: () => mainWindow as never as BrowserWindow,
      assertProductSender,
      getTheme: () => 'dark',
      getLocale: () => 'zh-CN',
      voiceCapsule,
      snapOverlay,
      ...(options.pttAdapter ? { loadPttAdapter: async () => options.pttAdapter! } : {}),
      pollIntervalMs: 10,
    })

    return { controller, registered, globalShortcut, powerMonitor, mainWindow, voiceCapsule, snapOverlay, assertProductSender }
  }

  it('tracks globalShortcut registered, conflict, disabled, and unsupported states explicitly', async () => {
    const dir = await makeTempDir()
    const f = setupController({
      userData: dir,
      platform: 'linux',
      register: (accel) => {
        if (accel === 'Alt+Space') return false
        if (accel === 'BAD++KEY') throw new Error('bad accelerator')
        return true
      },
    })
    await f.controller.initialize()
    expect(f.controller.getStatus()).toMatchObject({
      voiceShortcut: 'conflict',
      snapShortcut: 'registered',
      win32Ptt: 'unavailable',
    })

    const updated = await f.controller.updatePreferences({
      voiceToggleAccelerator: '',
      snapAccelerator: 'BAD++KEY',
    })
    expect(updated.voiceShortcut).toBe('disabled')
    expect(updated.snapShortcut).toBe('unsupported')
    expect(f.globalShortcut.unregister).toHaveBeenCalledWith('Alt+Shift+A')

    f.controller.dispose()
    expect(f.voiceCapsule.dispose).toHaveBeenCalledOnce()
    expect(f.snapOverlay.dispose).toHaveBeenCalledOnce()
  })

  it('polls Win32 PTT hook events, emits voice commands, and handles suspend/resume', async () => {
    const dir = await makeTempDir()
    let pending: Win32PttAdapterEvent[] = [
      { kind: 'down', key: 'right_alt', timestampMs: 10 },
      { kind: 'up', key: 'right_alt', timestampMs: 410, durationMs: 400 },
      { kind: 'cancelled', key: 'right_alt', timestampMs: 500, reason: 'combo' },
    ]
    const adapter: Win32PttAdapter = {
      isSupported: vi.fn(() => true),
      start: vi.fn(),
      poll: vi.fn(() => {
        const out = pending
        pending = []
        return out
      }),
      stop: vi.fn(),
    }
    const f = setupController({ userData: dir, platform: 'win32', pttAdapter: adapter })
    await f.controller.initialize()
    expect(f.controller.getStatus().win32Ptt).toBe('active')
    expect(adapter.start).toHaveBeenCalledWith({ key: 'right_alt' })

    await vi.waitFor(() => {
      expect(f.mainWindow.sent).toHaveLength(3)
    })
    const commands = f.mainWindow.sent.map(entry => entry.payload as DesktopVoiceCommand)
    expect(commands).toEqual([
      { kind: 'ptt-down', key: 'right_alt' },
      { kind: 'ptt-up', key: 'right_alt', durationMs: 400 },
      { kind: 'ptt-cancel' },
    ])

    f.powerMonitor.emit('suspend')
    expect(adapter.stop).toHaveBeenCalled()
    expect(f.controller.getStatus().win32Ptt).toBe('disabled')

    f.powerMonitor.emit('resume')
    await vi.waitFor(() => {
      expect(f.controller.getStatus().win32Ptt).toBe('active')
    })

    // Poll error degrades cleanly to unavailable instead of throwing unhandled.
    vi.mocked(adapter.poll).mockImplementation(() => { throw new Error('native crash') })
    await vi.waitFor(() => {
      expect(f.controller.getStatus().win32Ptt).toBe('unavailable')
    })

    f.controller.dispose()
  })

  it('enforces IPC sender checks on invoke handlers and main-frame checks on send listeners', async () => {
    const dir = await makeTempDir()
    const f = setupController({ userData: dir, platform: 'linux' })
    await f.controller.initialize()

    const foreignEvent: IpcMainInvokeEvent = {
      sender: { id: 999 },
      senderFrame: { url: 'https://evil.example/' },
    } as never

    const getStatus = electronMock.invokeHandlers.get(DESKTOP_IPC.multimodalGetStatus)!
    const updatePrefs = electronMock.invokeHandlers.get(DESKTOP_IPC.multimodalUpdatePreferences)!
    const startSnap = electronMock.invokeHandlers.get(DESKTOP_IPC.multimodalStartSnap)!

    expect(() => getStatus(foreignEvent)).toThrow('rejected unowned renderer')
    await expect(updatePrefs(foreignEvent, { win32PttEnabled: false })).rejects.toThrow('rejected unowned renderer')
    await expect(startSnap(foreignEvent)).rejects.toThrow('rejected unowned renderer')

    const ownedInvokeEvent: IpcMainInvokeEvent = {
      sender: f.mainWindow.webContents,
      senderFrame: f.mainWindow.webContents.mainFrame,
    } as never
    expect(getStatus(ownedInvokeEvent)).toEqual(f.controller.getStatus())
    expect(await startSnap(ownedInvokeEvent)).toBe(true)
    expect(f.snapOverlay.start).toHaveBeenCalledWith({ theme: 'dark', locale: 'zh-CN' })

    const validCapsule: DesktopVoiceCapsuleState = {
      phase: 'recording',
      level: 0.6,
      partialText: '你好',
      theme: 'light',
      locale: 'zh-CN',
      target: 'composer',
    }
    emitOn(DESKTOP_IPC.multimodalUpdateVoiceCapsule, foreignEvent as never, validCapsule)
    expect(f.voiceCapsule.update).not.toHaveBeenCalled()

    emitOn(DESKTOP_IPC.multimodalUpdateVoiceCapsule, ownedInvokeEvent as never, validCapsule)
    expect(f.voiceCapsule.update).toHaveBeenCalledWith(validCapsule)

    emitOn(DESKTOP_IPC.multimodalSnapTranscript, foreignEvent as never, {
      partialText: 'spoof',
      recording: true,
      level: 0.4,
    })
    expect(f.snapOverlay.sendTranscript).not.toHaveBeenCalled()

    emitOn(DESKTOP_IPC.multimodalSnapTranscript, ownedInvokeEvent as never, {
      partialText: '测试',
      recording: true,
      level: 0.4,
    })
    expect(f.snapOverlay.sendTranscript).toHaveBeenCalledWith({
      partialText: '测试',
      recording: true,
      level: 0.4,
    })

    // Snap result restores, shows, and focuses main window.
    const result = {
      pngBytes: new Uint8Array([137, 80, 78, 71]),
      fileName: 'snap-20261226-120000.png',
      note: 'note',
      submit: true,
    }
    f.mainWindow.isMinimized.mockReturnValue(true)
    f.controller.emitSnapResult(result)
    expect(f.mainWindow.sent.at(-1)).toEqual({ channel: DESKTOP_IPC.multimodalSnapResult, payload: result })
    expect(f.mainWindow.restore).toHaveBeenCalledOnce()
    expect(f.mainWindow.show).toHaveBeenCalledOnce()
    expect(f.mainWindow.focus).toHaveBeenCalledOnce()

    f.controller.dispose()
  })
})

describe('floating voice capsule visibility and IPC', () => {
  const activeState: DesktopVoiceCapsuleState = {
    phase: 'recording',
    level: 0.5,
    partialText: 'hello',
    theme: 'dark',
    locale: 'en',
    target: 'composer',
  }

  it('shows only for active composer voice sessions when main window is unfocused/minimized/hidden', () => {
    expect(shouldShowVoiceCapsule(undefined, makeFakeMainWindow({ focused: false }) as never)).toBe(false)
    expect(shouldShowVoiceCapsule({ ...activeState, phase: 'idle' }, makeFakeMainWindow({ focused: false }) as never)).toBe(false)
    expect(shouldShowVoiceCapsule({ ...activeState, target: 'snap' }, makeFakeMainWindow({ focused: false }) as never)).toBe(false)
    expect(shouldShowVoiceCapsule(activeState, makeFakeMainWindow({ focused: true, visible: true, minimized: false }) as never)).toBe(false)
    expect(shouldShowVoiceCapsule(activeState, makeFakeMainWindow({ focused: false }) as never)).toBe(true)
    expect(shouldShowVoiceCapsule(activeState, makeFakeMainWindow({ focused: true, minimized: true }) as never)).toBe(true)
    expect(shouldShowVoiceCapsule(activeState, makeFakeMainWindow({ focused: true, visible: false }) as never)).toBe(true)
    expect(shouldShowVoiceCapsule(activeState, undefined)).toBe(true)
  })

  it('creates a non-focusable sandboxed capsule window, calls showInactive, and relays actions safely', () => {
    let focused = false
    const onCommand = vi.fn()
    const mainWin: BrowserWindow = {
      isDestroyed: () => false,
      isFocused: () => focused,
      isMinimized: () => false,
      isVisible: () => true,
    } as never
    const controller = new DesktopVoiceCapsuleController({
      preload: 'C:/app/lib/preload-voice-capsule.cjs',
      getMainWindow: () => mainWin,
      onCommand,
    })

    controller.update(activeState)
    const win = electronMock.windows[0]!
    expect(win.options.focusable).toBe(false)
    expect(win.options.skipTaskbar).toBe(true)
    expect(win.options.frame).toBe(false)
    expect(win.options.transparent).toBe(true)
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'pop-up-menu')
    expect(win.showInactive).toHaveBeenCalledOnce()

    // Foreign sender cannot relay capsule actions.
    emitOn(DESKTOP_VOICE_CAPSULE_IPC.action, {
      sender: { id: 1 },
      senderFrame: { url: 'dsh-app://app/' },
    } as never, 'send')
    expect(onCommand).not.toHaveBeenCalled()

    win.webContents.mainFrame.url = 'dsh-app://shell/voice-capsule.html'
    emitOn(DESKTOP_VOICE_CAPSULE_IPC.action, {
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    } as never, 'stop')
    expect(onCommand).toHaveBeenCalledWith({ kind: 'stop' })

    // Regaining focus hides the capsule immediately.
    focused = true
    controller.syncMainWindowVisibility()
    expect(win.hide).toHaveBeenCalledOnce()

    controller.dispose()
  })
})

describe('DesktopSnapOverlayController', () => {
  it('formats timestamped snap PNG filenames', () => {
    const fileName = formatSnapFileName(new Date(2026, 11, 26, 9, 5, 3))
    expect(fileName).toBe('snap-20261226-090503.png')
  })

  it('captures cursor display by display_id, notifies annotating, and submits validated PNG bytes', async () => {
    const onLifecycle = vi.fn()
    const onResult = vi.fn()
    const controller = new DesktopSnapOverlayController({
      preload: 'C:/app/lib/preload-snap.cjs',
      onLifecycle,
      onResult,
    })

    const opened = await controller.start({ theme: 'light', locale: 'en' })
    expect(opened).toBe(true)
    expect(electronMock.getSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 3840, height: 2160 },
    })

    const win = electronMock.windows[0]!
    expect(win.options.alwaysOnTop).toBe(true)
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')

    const initHandler = electronMock.invokeHandlers.get(DESKTOP_SNAP_IPC.init)!
    const ownedEvent = {
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    }
    const init = initHandler(ownedEvent as never)
    expect(init).toMatchObject({
      imageDataUrl: 'data:image/png;base64,MATCHED',
      displayWidth: 1920,
      displayHeight: 1080,
      scaleFactor: 2,
      theme: 'light',
      locale: 'en',
      labels: {
        pen: 'Pen',
        draft: 'Add to draft',
        send: 'Send',
      },
    })

    emitOn(DESKTOP_SNAP_IPC.annotating, ownedEvent as never)
    expect(onLifecycle).toHaveBeenCalledWith({ phase: 'annotating' })

    controller.sendTranscript({ partialText: '截图说明', recording: true, level: 0.7 })
    expect(win.webContents.sent.at(-1)).toEqual({
      channel: DESKTOP_SNAP_IPC.transcript,
      payload: { partialText: '截图说明', recording: true, level: 0.7 },
    })

    const payload = {
      pngBytes: new Uint8Array([137, 80, 78, 71]),
      fileName: 'snap-20261226-090503.png',
      note: 'fix alignment',
      submit: false,
    }
    emitOn(DESKTOP_SNAP_IPC.submit, ownedEvent as never, payload)
    expect(onLifecycle).toHaveBeenCalledWith({ phase: 'closed' })
    expect(onResult).toHaveBeenCalledWith(payload)
    expect(win.destroy).toHaveBeenCalledOnce()

    controller.dispose()
  })
})

describe('DesktopTray multimodal entries', () => {
  it('renders localized Voice Input and Snap Screen actions when supplied', () => {
    const open = vi.fn()
    const voiceInput = vi.fn()
    const snapScreen = vi.fn()
    const quit = vi.fn()
    const tray = new DesktopTray({
      iconPath: 'C:/app/resources/tray.ico',
      locale: () => resolveDesktopLocale('zh'),
      open,
      voiceInput,
      snapScreen,
      quit,
    })
    const labels = electronMock.menus[0]!.map(item => item.type === 'separator' ? 'separator' : item.label)
    expect(labels).toEqual(['打开 DeepSeek Harness', 'separator', '语音输入', '屏幕截图', 'separator', '退出 DeepSeek Harness'])
    ;(electronMock.menus[0]![2] as { click: () => void }).click()
    ;(electronMock.menus[0]![3] as { click: () => void }).click()
    expect(voiceInput).toHaveBeenCalledOnce()
    expect(snapScreen).toHaveBeenCalledOnce()
    tray.dispose()
  })
})
