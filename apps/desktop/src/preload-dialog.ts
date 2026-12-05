/** Isolated response-only bridge for shell-owned update dialogs. */
import { contextBridge, ipcRenderer } from 'electron'
import { DESKTOP_DIALOG_IPC, type DesktopDialogApi, type DesktopDialogView } from './message-dialog.ts'

const api: DesktopDialogApi = {
  status: () => ipcRenderer.invoke(DESKTOP_DIALOG_IPC.status) as Promise<DesktopDialogView | null>,
  respond: (revision, index) => ipcRenderer.invoke(DESKTOP_DIALOG_IPC.respond, revision, index) as Promise<void>,
  subscribe: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, view: DesktopDialogView | null): void => { listener(view) }
    ipcRenderer.on(DESKTOP_DIALOG_IPC.changed, receive)
    return () => { ipcRenderer.removeListener(DESKTOP_DIALOG_IPC.changed, receive) }
  },
}
if (location.href === 'dsh-app://shell/message-dialog.html') contextBridge.exposeInMainWorld('dshDesktopDialog', api)
