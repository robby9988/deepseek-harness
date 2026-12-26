import type { FileSaveResult } from '@deepseek-ai/dsh-client-ui-file-actions/types'
/** Origin-scoped boot, native directory selection, host paths of picked files, and native application actions. */

import type { DesktopShortcutInput, ShortcutConfigSnapshot, ShortcutSaveResult } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  DESKTOP_IPC,
  SCHEME,
  type DesktopMultimodalPreferences,
  type DesktopMultimodalStatus,
  type DesktopSnapLifecycleEvent,
  type DesktopSnapResult,
  type DesktopSnapTranscriptPayload,
  type DesktopVoiceCapsuleState,
  type DesktopVoiceCommand,
  type DshDesktopProductApi,
} from './ipc.ts'
import { PLATFORM_IPC } from './platform-ipc.ts'
import { markDocumentPlatform, syncWindowFullscreen } from './preload-platform.ts'
import { syncNativeTheme } from './preload-theme.ts'
import { syncWindowsAppearance } from './preload-windows.ts'
import { createDesktopBrowserBridge } from './preload-browser.ts'
import type { FileDragHandle } from '@deepseek-ai/dsh-util-file-drag'
import { createSharedTextureClientExport } from './shared-texture/preload.ts'

function createProductApi(): DshDesktopProductApi {
  return {
    protocolVersion: 1,
    fileActions: {
      save: request => ipcRenderer.invoke(DESKTOP_IPC.fileSave, request) as Promise<FileSaveResult>,
      readClipboardImage: url => ipcRenderer.invoke(DESKTOP_IPC.clipboardImageRead, url) as
        Promise<{ bytes: Uint8Array; mediaType: string }>,
    },
    browser: createDesktopBrowserBridge(),
    fileDrag: {
      prepare: (source, requestId) => ipcRenderer.invoke(DESKTOP_IPC.fileDragPrepare, source, requestId) as
        Promise<FileDragHandle | undefined>,
      cancel: (requestId) => { void ipcRenderer.invoke(DESKTOP_IPC.fileDragCancel, requestId).catch((_error: unknown) => {
        // Main-process shutdown cancels any remaining preparations.
      }) },
      start: handle => ipcRenderer.invoke(DESKTOP_IPC.fileDragStart, handle) as Promise<boolean>,
      release: (handle) => { void ipcRenderer.invoke(DESKTOP_IPC.fileDragRelease, handle).catch((_error: unknown) => {
        // Main-process shutdown also releases every prepared file.
      }) },
    },
    keyboard: {
      closeWindow: revision => ipcRenderer.invoke(DESKTOP_IPC.shortcutsCloseWindow, revision) as Promise<void>,
      subscribe: (listener) => {
        const handle = (_event: Electron.IpcRendererEvent, input: DesktopShortcutInput): void => {
          if (input.kind === 'iframe') {
            const element = document.activeElement
            if (!(element instanceof HTMLIFrameElement) || !element.isConnected
              || !element.matches('iframe[data-sidebar-browser-frame], iframe[data-html-preview]')) return
            if (input.frameName === '' || element.name !== input.frameName) return
          }
          if (input.kind === 'webview') {
            const element = document.activeElement
            if (element?.matches('webview[data-sidebar-browser-frame]') !== true || !element.isConnected
              || input.frameName === '' || element.getAttribute('name') !== input.frameName) return
          }
          listener(input)
        }
        ipcRenderer.on(DESKTOP_IPC.shortcutsInput, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.shortcutsInput, handle) }
      },
    },
    shortcuts: {
      get: definitions => ipcRenderer.invoke(DESKTOP_IPC.shortcutsGet, definitions) as Promise<ShortcutConfigSnapshot>,
      edit: (edit, revision) => ipcRenderer.invoke(DESKTOP_IPC.shortcutsEdit, edit, revision) as Promise<ShortcutSaveResult>,
      recording: active => ipcRenderer.invoke(DESKTOP_IPC.shortcutsRecording, active) as Promise<void>,
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, snapshot: ShortcutConfigSnapshot): void => { listener(snapshot) }
        ipcRenderer.on(DESKTOP_IPC.shortcutsChanged, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.shortcutsChanged, handle) }
      },
    },
    textures: createSharedTextureClientExport(ipcRenderer),
    multimodal: {
      getStatus: () => ipcRenderer.invoke(DESKTOP_IPC.multimodalGetStatus) as Promise<DesktopMultimodalStatus>,
      updatePreferences: (patch: Partial<DesktopMultimodalPreferences>) =>
        ipcRenderer.invoke(DESKTOP_IPC.multimodalUpdatePreferences, patch) as Promise<DesktopMultimodalStatus>,
      startSnap: () => ipcRenderer.invoke(DESKTOP_IPC.multimodalStartSnap) as Promise<boolean>,
      updateVoiceCapsule: (state: DesktopVoiceCapsuleState) => {
        ipcRenderer.send(DESKTOP_IPC.multimodalUpdateVoiceCapsule, state)
      },
      onVoiceCommand: (listener) => {
        const handle = (_event: Electron.IpcRendererEvent, command: DesktopVoiceCommand): void => {
          listener(command)
        }
        ipcRenderer.on(DESKTOP_IPC.multimodalVoiceCommand, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.multimodalVoiceCommand, handle) }
      },
      onSnapResult: (listener) => {
        const handle = (_event: Electron.IpcRendererEvent, result: DesktopSnapResult): void => {
          listener(result)
        }
        ipcRenderer.on(DESKTOP_IPC.multimodalSnapResult, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.multimodalSnapResult, handle) }
      },
      onSnapLifecycle: (listener) => {
        const handle = (_event: Electron.IpcRendererEvent, event: DesktopSnapLifecycleEvent): void => {
          listener(event)
        }
        ipcRenderer.on(DESKTOP_IPC.multimodalSnapLifecycle, handle)
        return () => { ipcRenderer.off(DESKTOP_IPC.multimodalSnapLifecycle, handle) }
      },
      sendSnapTranscript: (payload: DesktopSnapTranscriptPayload) => {
        ipcRenderer.send(DESKTOP_IPC.multimodalSnapTranscript, payload)
      },
    },

  }
}

if (location.protocol === `${SCHEME}:` && location.hostname === 'app') {
  // Chromium commits about:blank without Electron's cancellable navigation events.
  navigation.addEventListener('navigate', (event) => {
    if (new URL(event.destination.url).protocol === 'about:') event.preventDefault()
  })
  contextBridge.exposeInMainWorld('dshOnboarding', {
    hasApiKey: () => ipcRenderer.invoke(DESKTOP_IPC.onboardingApiKey) as Promise<boolean>,
    setActive: (active: boolean) => { ipcRenderer.send(DESKTOP_IPC.onboardingActive, active) },
  })
  ipcRenderer.on(DESKTOP_IPC.enterWorkspace, () => {
    const body = document.body
    const previous = body.getAttribute('tabindex')
    body.tabIndex = -1
    body.focus({ preventScroll: true })
    if (previous === null) body.removeAttribute('tabindex')
    else body.setAttribute('tabindex', previous)
  })
  syncWindowsAppearance()
  contextBridge.exposeInMainWorld('__DSH_DIRECTORY_PICKER__', {
    pick: () => ipcRenderer.invoke(DESKTOP_IPC.directoryPick) as Promise<string | null>,
  })
  // The composer cites dropped, picked, and pasted files and folders that
  // have a real path as `@path` references instead of uploading them; a
  // File without one (pasted bytes) answers '' and uploads as before.
  contextBridge.exposeInMainWorld('__DSH_HOST_PATHS__', {
    pathFor: (file: File) => webUtils.getPathForFile(file),
  })
  contextBridge.exposeInMainWorld('dshDesktopBoot', {
    ready: () => ipcRenderer.invoke(DESKTOP_IPC.boot) as Promise<unknown>,
    failed: (message: string) => ipcRenderer.invoke(DESKTOP_IPC.bootFailed, message) as Promise<void>,
  })
  contextBridge.exposeInMainWorld('dshPlatform', {
    open: (page: 'usage' | 'top-up', bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(PLATFORM_IPC.open, page, bounds),
    setBounds: (bounds: { x: number; y: number; width: number; height: number }) => ipcRenderer.invoke(PLATFORM_IPC.bounds, bounds),
    close: () => ipcRenderer.invoke(PLATFORM_IPC.close),
  })
}

markDocumentPlatform()
syncWindowFullscreen()
syncNativeTheme()
// Main-process IPC also verifies the owning window and top frame.
contextBridge.exposeInMainWorld('dshDesktop', location.protocol === `${SCHEME}:` && location.hostname === 'app' && process.isMainFrame ? createProductApi() : { protocolVersion: 1 })

if (location.protocol === `${SCHEME}:` && location.hostname === 'app') {
  contextBridge.exposeInMainWorld('__DSH_LOCALE__', {
    read: () => ipcRenderer.invoke(DESKTOP_IPC.localeBootstrap),
    onChange: (locale: string) => { ipcRenderer.send(DESKTOP_IPC.localeChanged, locale) },
  })
}
