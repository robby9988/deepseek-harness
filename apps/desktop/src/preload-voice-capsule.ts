/** Isolated preload bridge for `dsh-app://shell/voice-capsule.html`. */
import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopVoiceCapsuleApi, DesktopVoiceCapsuleView } from './voice-capsule-ipc.ts'
import { DESKTOP_VOICE_CAPSULE_IPC } from './voice-capsule-ipc.ts'

const api: DesktopVoiceCapsuleApi = {
  getState: () => ipcRenderer.invoke(DESKTOP_VOICE_CAPSULE_IPC.initial) as Promise<DesktopVoiceCapsuleView | null>,
  sendAction: (kind) => {
    ipcRenderer.send(DESKTOP_VOICE_CAPSULE_IPC.action, kind)
  },
  subscribe: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, state: DesktopVoiceCapsuleView): void => {
      listener(state)
    }
    ipcRenderer.on(DESKTOP_VOICE_CAPSULE_IPC.state, receive)
    return () => { ipcRenderer.removeListener(DESKTOP_VOICE_CAPSULE_IPC.state, receive) }
  },
}

if (location.href === 'dsh-app://shell/voice-capsule.html') {
  contextBridge.exposeInMainWorld('dshDesktopVoiceCapsule', api)
}
