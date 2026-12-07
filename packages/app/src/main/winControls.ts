// packages/app/src/main/winControls.ts
import { BrowserWindow, ipcMain } from 'electron'
import { unsavedChangesController } from './unsavedChanges'
import { setUiLanguage } from './i18n/mainText'

class WinController {
  private mainWindow: BrowserWindow | null = null

  registerWindow(mainWindow: BrowserWindow) {
    // 广播最大化状态变化（给渲染层同步按钮 UI）
    const sendMaxState = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('win:maximize-changed', mainWindow.isMaximized())
    }
    mainWindow.on('maximize', sendMaxState)
    mainWindow.on('unmaximize', sendMaxState)
    mainWindow.on('close', (event) => {
      event.preventDefault()
      void unsavedChangesController.confirm(mainWindow).then((shouldClose) => {
        if (shouldClose && !mainWindow.isDestroyed()) mainWindow.destroy()
      })
    })
    unsavedChangesController.attach(mainWindow)

    this.mainWindow = mainWindow
  }

  getMainWindow(): BrowserWindow | null {
    return this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
  }

  async confirmAppQuit(): Promise<boolean> {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return true
    return unsavedChangesController.confirm(this.mainWindow)
  }

  initIpc() {
    unsavedChangesController.registerIpc()
    // 窗口控制 IPC
    ipcMain.handle('win:minimize', () => {
      if (!this.mainWindow?.isDestroyed()) this.mainWindow?.minimize()
    })
    ipcMain.handle('win:toggleMaximize', () => {
      if (this.mainWindow?.isDestroyed()) return
      if (this.mainWindow?.isMaximized()) this.mainWindow?.unmaximize()
      else this.mainWindow?.maximize()
    })
    ipcMain.handle('win:isMaximized', () => {
      return !this.mainWindow?.isDestroyed() && this.mainWindow?.isMaximized()
    })
    ipcMain.handle('win:close', () => {
      if (!this.mainWindow?.isDestroyed()) this.mainWindow?.close()
    })
    // The renderer's UI language, for the main-process native dialogs. Anything that is not a
    // string is ignored; zh* is zh-CN and every other string en-US. Never throws.
    ipcMain.handle('win:set-ui-language', (_event, language: unknown) => {
      setUiLanguage(language)
    })
  }
}

export const winController = new WinController()

/** One lazy callable identity for MAIN window installation and IPC delegates; preserve `this`. */
export function getAuthoritativeMainWindow(): BrowserWindow | null {
  return winController.getMainWindow()
}
