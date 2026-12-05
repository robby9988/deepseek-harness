/** Owns native application menus, Windows popup IPC, and their disposal. */

import { app, ipcMain, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'
import type { DesktopMessages } from './locale.ts'
import type { installDesktopShortcuts } from './keyboard.ts'

/** Product actions used by the native menu owner. */
export interface DesktopApplicationMenuOptions {
  readonly development: boolean
  readonly messages: () => DesktopMessages
  readonly window: () => BrowserWindow | undefined
  readonly shortcuts: ReturnType<typeof installDesktopShortcuts>
  readonly enteredWorkspace: () => boolean
  readonly focus: () => void
  readonly showAbout: () => Promise<void>
  readonly showCommands: () => Promise<void>
  readonly restart: () => void
}

/** Keeps native menu construction and its popup endpoint under one lifecycle owner. */
export class DesktopApplicationMenus {
  private readonly refreshMenu: () => void
  private disposed = false

  /** @param options - Current product state and actions; native menus hold no Host credentials or lifecycle state. */
  constructor(private readonly options: DesktopApplicationMenuOptions) {
    // A custom application menu replaces Electron's default menu, so macOS needs
    // its standard menus and application hide commands declared explicitly.
    // Keep app.name stable: Electron derives its default userData directory from it.
    const darwin = process.platform === 'darwin'
    // A copy of Electron 44's macOS Edit menu that binds Paste and Match Style to Shift+Command+V
    // (#7782) and keeps Electron's Option+Shift+Command+V as a hidden alias.
    const macEditMenu = (messages: DesktopMessages): MenuItemConstructorOptions => ({ role: 'editMenu', submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'pasteAndMatchStyle', accelerator: 'Shift+Command+V' },
      { role: 'pasteAndMatchStyle', accelerator: 'Option+Shift+Command+V', visible: false, acceleratorWorksWhenHidden: true },
      { role: 'delete' },
      { role: 'selectAll' },
      { type: 'separator' },
      { label: messages.substitutionsMenu, submenu: [
        { role: 'showSubstitutions' },
        { type: 'separator' },
        { role: 'toggleSmartQuotes' },
        { role: 'toggleSmartDashes' },
        { role: 'toggleTextReplacement' },
      ] },
      { label: messages.speechMenu, submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
    ] })
    const platformMenus = (): MenuItemConstructorOptions[] => darwin
      ? [this.options.shortcuts.fileMenu(this.options.messages()), macEditMenu(this.options.messages()), { role: 'windowMenu' }]
      : [{ role: 'editMenu' }]
    const hideCommands: MenuItemConstructorOptions[] = darwin
      ? [{ role: 'hide', label: this.options.messages().hideApplication },
        { role: 'hideOthers', label: this.options.messages().hideOtherApplications },
        { role: 'unhide', label: this.options.messages().showAllApplications }, { type: 'separator' }]
      : []
    const applicationItems = (): MenuItemConstructorOptions[] => [
      // Windows has no system About panel; Electron's fallback is a plain
      // message box, so the shell shows its own dimmed dialog instead.
      process.platform === 'win32'
        ? { label: this.options.messages().aboutMenu,
          click: () => { void this.options.showAbout().catch((error: unknown) => { console.error(error) }) } }
        : { label: this.options.messages().aboutMenu, role: 'about' },
      { type: 'separator' },
      this.options.shortcuts.settingsMenuItem(this.options.messages().settingsMenu,
        this.options.enteredWorkspace(), () => { this.options.focus() }),
      { type: 'separator' },
      ...process.platform === 'darwin' || process.platform === 'win32'
        ? [{ label: this.options.messages().cliCommandMenu, click: () => { void this.options.showCommands() } }] : [],
      { type: 'separator' },
      ...this.options.development ? [
        { label: this.options.messages().reloadPageMenu, role: 'reload' as const },
        { label: this.options.messages().restartAppHostMenu, click: () => {
          this.options.restart()
        } },
      ] : [],
      { role: 'toggleDevTools', label: this.options.messages().toggleDevToolsMenu },
      { type: 'separator' },
      ...hideCommands,
      { role: 'quit', ...(darwin ? { label: this.options.messages().quitApplication }
        : process.platform === 'win32' ? { label: this.options.messages().exitApplication } : {}) },
    ]
    const devToolsF12Shortcut: MenuItemConstructorOptions = { role: 'toggleDevTools', visible: false, accelerator: 'F12' }
    const windowsDevToolsShortcuts: MenuItemConstructorOptions[] = [
      { role: 'toggleDevTools', visible: false },
      devToolsF12Shortcut,
    ]
    this.refreshMenu = () => {
      Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'win32'
        ? windowsDevToolsShortcuts : [{
          label: darwin ? app.name : this.options.messages().application,
          submenu: [...applicationItems(), devToolsF12Shortcut],
        }, ...platformMenus()]))
    }
    if (process.platform === 'win32') {
      ipcMain.handle(DESKTOP_IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
        const mainWindow = this.options.window()
        assertDesktopSender(event, ['app'])
        if (mainWindow === undefined || event.sender !== mainWindow.webContents
          || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('desktop menu: rejected sender')
        if ((name !== 'application' && name !== 'edit')
          || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)
          || x < 0 || y < 0 || x > 100_000 || y > 100_000) throw new Error('desktop menu: invalid popup request')
        const window = mainWindow
        // Editor-owned history listens to key events rather than Chromium's native undo stack.
        const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
          label,
          ...(accelerator === undefined ? {} : { accelerator }),
          click: () => {
            this.options.shortcuts.sendEditingKey(keyCode, modifiers)
          },
        })
        const items: MenuItemConstructorOptions[] = name === 'application' ? applicationItems() : [
          editItem(this.options.messages().undo, 'Z', ['control'], 'Ctrl+Z'),
          editItem(this.options.messages().redo, 'Y', ['control'], 'Ctrl+Y'),
          { type: 'separator' },
          editItem(this.options.messages().cut, 'X', ['control'], 'Ctrl+X'),
          editItem(this.options.messages().copy, 'C', ['control'], 'Ctrl+C'),
          editItem(this.options.messages().paste, 'V', ['control'], 'Ctrl+V'),
          editItem(this.options.messages().delete, 'Delete', []),
          { type: 'separator' },
          editItem(this.options.messages().selectAll, 'A', ['control'], 'Ctrl+A'),
        ]
        const zoom = mainWindow.webContents.getZoomFactor()
        return new Promise<void>((resolve) => {
          Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve })
        })
      })
    }
  }

  /** Rebuild native menus using the current locale and shortcut bindings. */
  refresh(): void { if (!this.disposed) this.refreshMenu() }

  /** Stop accepting popup requests once application shutdown has completed. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (process.platform === 'win32') ipcMain.removeHandler(DESKTOP_IPC.windowsMenu)
  }
}
