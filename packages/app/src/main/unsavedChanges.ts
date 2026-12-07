import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { UnsavedDocumentState, UnsavedSaveResult } from '@shared/utils/utilWindow'
import { getUiLanguage, mainText, type UiLanguage } from './i18n/mainText'

const SAVE_TIMEOUT_MS = 120_000

type PendingSave = {
  resolve: (result: UnsavedSaveResult) => void
  timer: NodeJS.Timeout
}

export class UnsavedChangesController {
  private readonly states = new Map<number, UnsavedDocumentState>()
  private readonly pendingSaves = new Map<string, PendingSave>()
  private requestSequence = 0
  private promptInFlight: Promise<boolean> | null = null

  registerIpc(): void {
    ipcMain.handle('win:set-unsaved-document-state', (event, state: UnsavedDocumentState) => {
      this.states.set(event.sender.id, {
        dirty: Boolean(state?.dirty),
        // Stored as given (trimmed): the localized default title is applied when the prompt is
        // shown, so a language switch without a restart is honoured.
        title: this.normalizeTitle(state?.title)
      })
    })
    ipcMain.handle('win:unsaved-save-result', (_event, result: UnsavedSaveResult) => {
      const pending = this.pendingSaves.get(result.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pendingSaves.delete(result.requestId)
      pending.resolve(result)
    })
  }

  attach(window: BrowserWindow): void {
    const senderId = window.webContents.id
    window.webContents.on('destroyed', () => {
      this.states.delete(senderId)
    })
    window.webContents.on('will-prevent-unload', (event) => {
      void this.confirm(window).then((shouldLeave) => {
        if (!shouldLeave || window.isDestroyed()) return
        this.states.set(window.webContents.id, { dirty: false, title: '' })
        window.webContents.reload()
      })
      event.preventDefault()
    })
  }

  async confirm(window: BrowserWindow): Promise<boolean> {
    if (window.isDestroyed() || !this.states.get(window.webContents.id)?.dirty) return true
    if (this.promptInFlight) return this.promptInFlight

    this.promptInFlight = this.showPrompt(window).finally(() => {
      this.promptInFlight = null
    })
    return this.promptInFlight
  }

  private async showPrompt(window: BrowserWindow): Promise<boolean> {
    const state = this.states.get(window.webContents.id)
    if (!state?.dirty) return true

    // The language is read when the dialog is shown, never when the state is stored.
    const language = getUiLanguage()
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: mainText(
        'unsaved.prompt',
        { title: this.displayTitle(state.title, language) },
        language
      ),
      // Save / Don't Save / Cancel: the order, defaultId and cancelId are part of the close flow.
      buttons: [
        mainText('unsaved.save', undefined, language),
        mainText('unsaved.dontSave', undefined, language),
        mainText('unsaved.cancel', undefined, language)
      ],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      // '&' marks the access keys of the English labels ('&Save', "Do&n't Save").
      normalizeAccessKeys: true
    })

    if (response === 1) return true
    if (response !== 0) return false

    const result = await this.requestSave(window)
    if (result.success) {
      this.states.set(window.webContents.id, { ...state, dirty: false })
      return true
    }

    const failureLanguage = getUiLanguage()
    await dialog.showMessageBox(window, {
      type: 'error',
      message: mainText('unsaved.saveFailed', undefined, failureLanguage),
      detail: result.error || mainText('unsaved.saveFailedDetail', undefined, failureLanguage),
      buttons: [mainText('unsaved.ok', undefined, failureLanguage)],
      noLink: true
    })
    return false
  }

  private requestSave(window: BrowserWindow): Promise<UnsavedSaveResult> {
    const requestId = `save-before-close-${Date.now()}-${++this.requestSequence}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingSaves.delete(requestId)
        resolve({ requestId, success: false, error: mainText('unsaved.saveTimeout') })
      }, SAVE_TIMEOUT_MS)
      this.pendingSaves.set(requestId, { resolve, timer })
      window.webContents.send('win:request-unsaved-save', requestId)
    })
  }

  private normalizeTitle(title: string | undefined): string {
    return `${title || ''}`.trim()
  }

  /** The title shown in the prompt: the stored one, else the localized default. */
  private displayTitle(title: string | undefined, language: UiLanguage): string {
    return this.normalizeTitle(title) || mainText('unsaved.untitledCanvas', undefined, language)
  }
}

export const unsavedChangesController = new UnsavedChangesController()
