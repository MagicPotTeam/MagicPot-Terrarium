import { EventEmitter } from 'node:events'
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnsavedChangesController } from './unsavedChanges'
import { resetUiLanguageForTests, setUiLanguage } from './i18n/mainText'

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { handle: vi.fn() }
}))

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly send = vi.fn()

  constructor(private readonly senderId: number) {
    super()
  }

  get id(): number {
    if (this.destroyed) throw new Error('WebContents has been destroyed')
    return this.senderId
  }
}

class FakeWindow {
  destroyed = false
  readonly contents: FakeWebContents

  constructor(senderId: number) {
    this.contents = new FakeWebContents(senderId)
  }

  get webContents(): FakeWebContents {
    if (this.destroyed) throw new Error('BrowserWindow has been destroyed')
    return this.contents
  }

  isDestroyed(): boolean {
    return this.destroyed
  }
}

function asBrowserWindow(window: FakeWindow): BrowserWindow {
  return window as unknown as BrowserWindow
}

describe('UnsavedChangesController teardown', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 2, checkboxChecked: false })
  })

  it.each([true, false])(
    'removes only the destroyed sender state (window destroyed: %s)',
    async (destroyWindow) => {
      const controller = new UnsavedChangesController()
      controller.registerIpc()
      expect(vi.mocked(ipcMain.handle).mock.calls.map(([channel]) => channel)).toEqual([
        'win:set-unsaved-document-state',
        'win:unsaved-save-result'
      ])
      const setState = vi.mocked(ipcMain.handle).mock.calls[0][1]
      const window = new FakeWindow(41)
      const otherWindow = new FakeWindow(42)
      controller.attach(asBrowserWindow(window))
      controller.attach(asBrowserWindow(otherWindow))
      expect(window.contents.listenerCount('destroyed')).toBe(1)
      expect(window.contents.listenerCount('will-prevent-unload')).toBe(1)

      for (const senderId of [41, 42]) {
        setState({ sender: { id: senderId } } as IpcMainInvokeEvent, {
          dirty: true,
          title: 'Unsaved canvas'
        })
      }
      await expect(controller.confirm(asBrowserWindow(window))).resolves.toBe(false)
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
      vi.mocked(dialog.showMessageBox).mockClear()

      window.destroyed = destroyWindow
      window.contents.destroyed = true
      expect(() => window.contents.id).toThrow('WebContents has been destroyed')
      if (destroyWindow) {
        expect(() => window.webContents).toThrow('BrowserWindow has been destroyed')
      }
      expect(() => window.contents.emit('destroyed')).not.toThrow()

      // Probe the removed sender via a live fake, without inspecting private controller state.
      await expect(controller.confirm(asBrowserWindow(new FakeWindow(41)))).resolves.toBe(true)
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      await expect(controller.confirm(asBrowserWindow(otherWindow))).resolves.toBe(false)
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    }
  )
})

describe('UnsavedChangesController dialog language', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetUiLanguageForTests()
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 2, checkboxChecked: false })
  })
  afterEach(() => {
    vi.useRealTimers()
    resetUiLanguageForTests()
  })

  function setUpDirtyWindow(title: string) {
    const controller = new UnsavedChangesController()
    controller.registerIpc()
    const [[, setState], [, reportSaveResult]] = vi.mocked(ipcMain.handle).mock.calls
    const window = new FakeWindow(51)
    controller.attach(asBrowserWindow(window))
    setState({ sender: { id: 51 } } as IpcMainInvokeEvent, { dirty: true, title })
    return { controller, window, reportSaveResult }
  }

  it.each([
    {
      language: 'en-US',
      message: 'Save changes to “Moodboard” before quitting?',
      buttons: ['&Save', "Do&n't Save", 'Cancel']
    },
    {
      language: 'zh-CN',
      message: '要在退出之前存储对「Moodboard」的更改吗？',
      buttons: ['是(Y)', '否(N)', '取消']
    }
  ])(
    'asks in $language with Save / Don’t Save / Cancel in the same order and defaults',
    async ({ language, message, buttons }) => {
      setUiLanguage(language)
      const { controller, window } = setUpDirtyWindow('  Moodboard  ')

      await expect(controller.confirm(asBrowserWindow(window))).resolves.toBe(false)

      // The language IPC lives in winControls.ts: this controller still owns exactly two channels.
      expect(vi.mocked(ipcMain.handle).mock.calls.map(([channel]) => channel)).toEqual([
        'win:set-unsaved-document-state',
        'win:unsaved-save-result'
      ])
      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        window,
        expect.objectContaining({
          type: 'question',
          message,
          buttons,
          defaultId: 0,
          cancelId: 2,
          noLink: true,
          normalizeAccessKeys: true
        })
      )
    }
  )

  it.each([
    { language: 'en-US', message: 'Save changes to “Untitled canvas” before quitting?' },
    { language: 'zh-CN', message: '要在退出之前存储对「未命名画布」的更改吗？' }
  ])('names an untitled canvas in $language', async ({ language, message }) => {
    setUiLanguage(language)
    const { controller, window } = setUpDirtyWindow('   ')

    await controller.confirm(asBrowserWindow(window))

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({ message })
    )
  })

  it('reads the language when the prompt is shown, not when the state was stored', async () => {
    setUiLanguage('zh-CN')
    const { controller, window } = setUpDirtyWindow('')
    setUiLanguage('en-US')

    await controller.confirm(asBrowserWindow(window))

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({
        message: 'Save changes to “Untitled canvas” before quitting?',
        buttons: ['&Save', "Do&n't Save", 'Cancel']
      })
    )
  })

  it.each([
    {
      language: 'en-US',
      message: 'Could not save the canvas changes.',
      detail: 'Please try again. The window stays open.',
      ok: 'OK'
    },
    {
      language: 'zh-CN',
      message: '无法存储画布更改。',
      detail: '请重试，窗口将保持打开。',
      ok: '确定'
    }
  ])('reports a failed save in $language', async ({ language, message, detail, ok }) => {
    setUiLanguage(language)
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
    const { controller, window, reportSaveResult } = setUpDirtyWindow('Moodboard')

    const closing = controller.confirm(asBrowserWindow(window))
    await vi.waitFor(() => expect(window.contents.send).toHaveBeenCalledTimes(1))
    const [channel, requestId] = window.contents.send.mock.calls[0]
    expect(channel).toBe('win:request-unsaved-save')
    await reportSaveResult({} as IpcMainInvokeEvent, { requestId, success: false })

    await expect(closing).resolves.toBe(false)
    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(window, {
      type: 'error',
      message,
      detail,
      buttons: [ok],
      noLink: true
    })
  })

  it('reports a save that timed out in the UI language', async () => {
    vi.useFakeTimers()
    setUiLanguage('en-US')
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
    const { controller, window } = setUpDirtyWindow('Moodboard')

    const closing = controller.confirm(asBrowserWindow(window))
    await vi.advanceTimersByTimeAsync(120_000)

    await expect(closing).resolves.toBe(false)
    expect(window.contents.send).toHaveBeenCalledTimes(1)
    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(
      window,
      expect.objectContaining({
        message: 'Could not save the canvas changes.',
        detail: 'Timed out waiting for the save to finish.'
      })
    )
  })
})
