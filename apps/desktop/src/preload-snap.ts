/** Isolated preload bridge for `dsh-app://shell/snap.html`. */
import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopSnapResult, DesktopSnapTranscriptPayload } from './ipc.ts'
import { DESKTOP_SNAP_IPC, type DesktopSnapInitPayload, type DesktopSnapOverlayApi } from './snap-ipc.ts'

const api: DesktopSnapOverlayApi = {
  getInit: () => ipcRenderer.invoke(DESKTOP_SNAP_IPC.init) as Promise<DesktopSnapInitPayload | null>,
  notifyAnnotating: () => {
    ipcRenderer.send(DESKTOP_SNAP_IPC.annotating)
  },
  submit: (result: DesktopSnapResult) => {
    ipcRenderer.send(DESKTOP_SNAP_IPC.submit, result)
  },
  cancel: () => {
    ipcRenderer.send(DESKTOP_SNAP_IPC.cancel)
  },
  onTranscript: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, payload: DesktopSnapTranscriptPayload): void => {
      listener(payload)
    }
    ipcRenderer.on(DESKTOP_SNAP_IPC.transcript, receive)
    return () => { ipcRenderer.removeListener(DESKTOP_SNAP_IPC.transcript, receive) }
  },
}

if (location.href === 'dsh-app://shell/snap.html') {
  contextBridge.exposeInMainWorld('dshDesktopSnap', api)
}
