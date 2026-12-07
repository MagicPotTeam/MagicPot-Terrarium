import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dialog } from 'electron'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }))

import { markAppQuitting, markSessionEnding, resetAppQuittingForTests } from './appQuitState'
import {
  resetExpectedRendererExitsForTests,
  takeExpectedRendererExit
} from './expectedRendererExits'
import {
  attachRendererDiagnostics,
  HANG_LATE_END_GRACE_MS,
  handleRendererProcessGone,
  resolveRendererGoneAction,
  shouldRecoverRendererProcess
} from './rendererDiagnostics'
import { resetUiLanguageForTests, setUiLanguage } from './i18n/mainText'

// The dialog text asserted below is the Chinese one: pin the UI language to zh-CN for every test
// (the 'dialog language' cases at the end set their own language).
beforeEach(() => {
  setUiLanguage('zh-CN')
})
afterEach(() => {
  resetUiLanguageForTests()
})

type RendererGoneDetails = {
  exitCode: number
  reason:
    | 'clean-exit'
    | 'abnormal-exit'
    | 'killed'
    | 'crashed'
    | 'oom'
    | 'launch-failed'
    | 'integrity-failure'
    | 'memory-eviction'
}

type TestWindow = {
  on: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  isDestroyed: ReturnType<typeof vi.fn>
  webContents: {
    id: number
    isDestroyed: ReturnType<typeof vi.fn>
    isCrashed: ReturnType<typeof vi.fn>
    on: ReturnType<typeof vi.fn>
    executeJavaScript: ReturnType<typeof vi.fn>
    reload: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
    forcefullyCrashRenderer: ReturnType<typeof vi.fn>
  }
}

function createWindow(): TestWindow {
  return {
    on: vi.fn(),
    close: vi.fn(),
    isDestroyed: vi.fn(() => false),
    webContents: {
      id: 7,
      isDestroyed: vi.fn(() => false),
      isCrashed: vi.fn(() => false),
      on: vi.fn(),
      executeJavaScript: vi.fn().mockResolvedValue(false),
      reload: vi.fn(),
      send: vi.fn(),
      forcefullyCrashRenderer: vi.fn()
    }
  }
}

function listenerOf(window: TestWindow, event: string) {
  return window.webContents.on.mock.calls.find(([name]) => name === event)?.[1]
}

describe('rendererDiagnostics render-process-gone recovery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetAppQuittingForTests()
  })

  it('marks OOM and crash exits as recoverable', () => {
    expect(shouldRecoverRendererProcess({ reason: 'oom', exitCode: 0 })).toBe(true)
    expect(shouldRecoverRendererProcess({ reason: 'crashed', exitCode: 1 })).toBe(true)
    expect(shouldRecoverRendererProcess({ reason: 'abnormal-exit', exitCode: 3 })).toBe(true)
    expect(shouldRecoverRendererProcess({ reason: 'killed', exitCode: 9 })).toBe(false)
    expect(shouldRecoverRendererProcess({ reason: 'clean-exit', exitCode: 0 })).toBe(false)
  })

  it.each([
    ['clean-exit', 'ignore'],
    ['oom', 'reload'],
    ['crashed', 'reload'],
    ['abnormal-exit', 'reload'],
    ['killed', 'prompt'],
    ['launch-failed', 'prompt'],
    ['integrity-failure', 'prompt'],
    ['memory-eviction', 'prompt'],
    ['a-reason-a-later-electron-adds', 'prompt']
  ] as const)('answers the exit reason %s with %s', (reason, action) => {
    expect(resolveRendererGoneAction({ reason, exitCode: 1 } as never)).toBe(action)
  })

  it('logs root-cause details before invoking the recovery path for OOM exits', () => {
    const window = createWindow()
    const details: RendererGoneDetails = { reason: 'oom', exitCode: 137 }
    const recoverRenderer = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    handleRendererProcessGone(window as never, details as never, { recoverRenderer })

    expect(errorSpy).toHaveBeenCalledWith('[App] Renderer process gone', details)
    expect(recoverRenderer).toHaveBeenCalledWith(window, details)
    expect(errorSpy.mock.invocationCallOrder[0]).toBeLessThan(
      recoverRenderer.mock.invocationCallOrder[0]
    )
  })

  it('uses guarded window reload recovery for crash exits', () => {
    const window = createWindow()
    const details: RendererGoneDetails = { reason: 'crashed', exitCode: 1 }
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    handleRendererProcessGone(window as never, details as never)

    expect(warnSpy).toHaveBeenCalledWith(
      '[App] Renderer exited unexpectedly; reloading the window to recover',
      {
        reason: 'crashed',
        exitCode: 1
      }
    )
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
  })

  // Updated for the recovery rules: this used to pin a silent return, which left a blank window.
  it('asks instead of reloading automatically for exits that something outside the page caused', () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    const promptRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const details = { reason: 'memory-eviction', exitCode: 0 }

    handleRendererProcessGone(window as never, details as never, {
      recoverRenderer,
      promptRenderer
    })

    expect(recoverRenderer).not.toHaveBeenCalled()
    expect(window.webContents.reload).not.toHaveBeenCalled()
    expect(promptRenderer).toHaveBeenCalledExactlyOnceWith(window, details, 'not-automatic')
  })

  it('does nothing for a clean exit', () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    const promptRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox).mockReset()

    handleRendererProcessGone(window as never, { reason: 'clean-exit', exitCode: 0 } as never, {
      recoverRenderer,
      promptRenderer
    })
    handleRendererProcessGone(window as never, { reason: 'clean-exit', exitCode: 0 } as never)

    expect(recoverRenderer).not.toHaveBeenCalled()
    expect(promptRenderer).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it.each(['killed', 'launch-failed', 'integrity-failure', 'memory-eviction'] as const)(
    'shows the recovery dialog with Reload as the default for %s and reloads only when confirmed',
    async (reason) => {
      for (const response of [0, 1]) {
        const window = createWindow()
        // A dead renderer: a confirmed reload is only carried out while it is still dead.
        window.webContents.isCrashed.mockReturnValue(true)
        const recoverRenderer = vi.fn()
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        vi.mocked(dialog.showMessageBox)
          .mockReset()
          .mockResolvedValue({ response, checkboxChecked: false })
        attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
        const listener = window.webContents.on.mock.calls.find(
          ([event]) => event === 'render-process-gone'
        )?.[1]
        const details = { reason, exitCode: 9 }

        listener({}, details)

        expect(recoverRenderer).not.toHaveBeenCalled()
        expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
          window,
          expect.objectContaining({
            message: '窗口的显示进程已意外停止。',
            buttons: ['重新加载', '取消'],
            defaultId: 0,
            cancelId: 1
          })
        )
        await Promise.resolve()
        await Promise.resolve()
        expect(recoverRenderer).toHaveBeenCalledTimes(response === 0 ? 1 : 0)
        if (response === 0) expect(recoverRenderer).toHaveBeenCalledWith(window, details)
      }
    }
  )

  it('uses the default dialog and guarded reload when the handler is called without window state', async () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 0, checkboxChecked: false })

    handleRendererProcessGone(window as never, { reason: 'killed', exitCode: 9 } as never)

    expect(window.webContents.reload).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({ defaultId: 0, cancelId: 1 })
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
  })

  it.each([
    'oom',
    'crashed',
    'abnormal-exit',
    'killed',
    'launch-failed',
    'memory-eviction'
  ] as const)('never reloads or asks while the app is quitting: %s', (reason) => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox).mockReset()
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]

    markAppQuitting()
    listener({}, { reason, exitCode: 9 })

    expect(recoverRenderer).not.toHaveBeenCalled()
    expect(window.webContents.reload).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it.each(['crashed', 'killed'] as const)(
    'never reloads or asks once the Windows session is ending: %s',
    (reason) => {
      const window = createWindow()
      const recoverRenderer = vi.fn()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'info').mockImplementation(() => undefined)
      vi.mocked(dialog.showMessageBox).mockReset()
      attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
      const sessionEnd = window.on.mock.calls.find(([event]) => event === 'session-end')?.[1]
      const listener = window.webContents.on.mock.calls.find(
        ([event]) => event === 'render-process-gone'
      )?.[1]
      expect(sessionEnd).toBeTypeOf('function')

      sessionEnd()
      listener({}, { reason, exitCode: 9 })

      expect(recoverRenderer).not.toHaveBeenCalled()
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
    }
  )

  it('the handler on its own raises one dialog for a burst of exits, and asks again after an answer', async () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let resolvePrompt!: (result: { response: number; checkboxChecked: boolean }) => void
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePrompt = resolve
          })
      )

    for (let index = 0; index < 5; index += 1) {
      handleRendererProcessGone(window as never, { reason: 'killed', exitCode: 9 } as never)
    }
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    const answerFirstWindow = resolvePrompt
    // Another window is not held back by this one's open dialog.
    handleRendererProcessGone(createWindow() as never, { reason: 'killed', exitCode: 9 } as never)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)

    answerFirstWindow({ response: 1, checkboxChecked: false })
    for (let index = 0; index < 4; index += 1) await Promise.resolve()
    handleRendererProcessGone(window as never, { reason: 'killed', exitCode: 9 } as never)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(3)
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it('the handler on its own also does nothing once the Windows session is ending', () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox).mockReset()
    markSessionEnding()

    handleRendererProcessGone(window as never, { reason: 'crashed', exitCode: 5 } as never)
    handleRendererProcessGone(window as never, { reason: 'killed', exitCode: 9 } as never)

    expect(window.webContents.reload).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('the handler on its own also does nothing while the app is quitting', () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox).mockReset()
    markAppQuitting()

    handleRendererProcessGone(window as never, { reason: 'crashed', exitCode: 5 } as never)
    handleRendererProcessGone(window as never, { reason: 'killed', exitCode: 9 } as never)

    expect(window.webContents.reload).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('drops a confirmed manual reload when the app started quitting while the dialog was open', async () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let resolvePrompt!: (result: { response: number; checkboxChecked: boolean }) => void
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePrompt = resolve
          })
      )
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    listener({}, { reason: 'killed', exitCode: 9 })
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)

    markAppQuitting()
    resolvePrompt({ response: 0, checkboxChecked: false })
    await Promise.resolve()
    await Promise.resolve()

    expect(recoverRenderer).not.toHaveBeenCalled()
  })

  it('wires render-process-gone events through the recovery handler options', () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    const details: RendererGoneDetails = { reason: 'oom', exitCode: 137 }
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    attachRendererDiagnostics(window as never, { recoverRenderer })

    const rendererGoneListener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]

    expect(rendererGoneListener).toBeTypeOf('function')
    rendererGoneListener?.({}, details)

    expect(recoverRenderer).toHaveBeenCalledWith(window, details)
  })

  it('does not mistake an unresponsive event for a crash or reload a live window', () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    attachRendererDiagnostics(window as never, { recoverRenderer })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'unresponsive'
    )?.[1]
    expect(listener).toBeTypeOf('function')
    listener()
    expect(recoverRenderer).not.toHaveBeenCalled()
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it('limits automatic recovery to three attempts per minute and shows only one prompt while pending', async () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    let resolvePrompt!: (result: { response: number; checkboxChecked: boolean }) => void
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePrompt = resolve
          })
      )
    let now = 1000
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => now })
    const listener = (name: string) =>
      window.webContents.on.mock.calls.find(([event]) => event === name)?.[1]
    const details: RendererGoneDetails = { reason: 'oom', exitCode: 137 }
    listener('render-process-gone')({}, details)
    listener('did-start-loading')()
    listener('did-finish-load')()
    now += 100
    listener('render-process-gone')({}, details)
    listener('render-process-gone')({}, details)
    listener('render-process-gone')({}, details)
    listener('render-process-gone')({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(
      errorSpy.mock.calls.filter(([message]) => message === '[App] Renderer process gone')
    ).toHaveLength(5)
    expect(errorSpy).toHaveBeenCalledWith('[App] Renderer process gone', details)
    resolvePrompt({ response: 1, checkboxChecked: false })
    await Promise.resolve()
    await Promise.resolve()
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
  })

  it('expires attempts after a full minute and does not let a backward clock grant extra attempts', async () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    let now = 10_000
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => now })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    const details: RendererGoneDetails = { reason: 'crashed', exitCode: 7 }
    listener({}, details)
    now = 9000
    listener({}, details)
    listener({}, details)
    listener({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()
    now = 69_999
    listener({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
    await Promise.resolve()
    await Promise.resolve()
    now = 70_000
    listener({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(4)
  })

  it.each(['alive', 'window-destroyed', 'webcontents-destroyed'] as const)(
    'only honors manual reload while the owner is alive: %s',
    async (state) => {
      const window = createWindow()
      window.webContents.isCrashed.mockReturnValue(true)
      const recoverRenderer = vi.fn()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      let resolvePrompt!: (result: { response: number; checkboxChecked: boolean }) => void
      vi.mocked(dialog.showMessageBox)
        .mockReset()
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              resolvePrompt = resolve
            })
        )
      attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
      const listener = window.webContents.on.mock.calls.find(
        ([event]) => event === 'render-process-gone'
      )?.[1]
      const details: RendererGoneDetails = { reason: 'oom', exitCode: 137 }
      for (let index = 0; index < 4; index += 1) listener({}, details)
      expect(recoverRenderer).toHaveBeenCalledTimes(3)
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
      if (state === 'window-destroyed') window.isDestroyed.mockReturnValue(true)
      if (state === 'webcontents-destroyed') window.webContents.isDestroyed.mockReturnValue(true)
      resolvePrompt({ response: 0, checkboxChecked: false })
      await Promise.resolve()
      await Promise.resolve()
      expect(recoverRenderer).toHaveBeenCalledTimes(state === 'alive' ? 4 : 3)
    }
  )

  // Updated for the recovery rules: 'killed' used to be ignored silently; it now asks once.
  it('does not spend the recoverable-crash budget for exits that are answered with the dialog', async () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    for (let index = 0; index < 10; index += 1) listener({}, { reason: 'killed', exitCode: 9 })
    // One question for the whole burst, and no automatic reload.
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(recoverRenderer).not.toHaveBeenCalled()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    for (let index = 0; index < 3; index += 1) listener({}, { reason: 'crashed', exitCode: 1 })
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('does not automatically reload while manual recovery is pending even if the window expires', async () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let resolvePrompt!: (result: { response: number; checkboxChecked: boolean }) => void
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePrompt = resolve
          })
      )
    let now = 1000
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => now })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    const details: RendererGoneDetails = { reason: 'crashed', exitCode: 7 }
    for (let index = 0; index < 4; index += 1) listener({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      window,
      expect.objectContaining({
        message: '窗口多次意外退出，自动恢复已暂停。',
        buttons: ['重新加载', '取消'],
        // Reload is now the default button (was Cancel): Enter must bring a blank window back.
        defaultId: 0,
        cancelId: 1
      })
    )
    now = 61_000
    listener({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    resolvePrompt({ response: 1, checkboxChecked: false })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    listener({}, details)
    expect(recoverRenderer).toHaveBeenCalledTimes(4)
  })

  it('handles a native prompt rejection and preserves the existing recovery cap', async () => {
    const window = createWindow()
    const recoverRenderer = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockRejectedValueOnce(new Error('native dialog failed'))
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(window as never, { recoverRenderer, monotonicNow: () => 1000 })
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    const details: RendererGoneDetails = { reason: 'oom', exitCode: 137 }
    for (let index = 0; index < 4; index += 1) listener({}, details)
    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith('[App] Failed to show renderer recovery prompt')
    )
    await Promise.resolve()
    await Promise.resolve()
    listener({}, details)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    expect(recoverRenderer).toHaveBeenCalledTimes(3)
  })

  it('maintains independent attempt budgets per window', () => {
    const first = createWindow()
    const second = createWindow()
    const recoverRenderer = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(first as never, { recoverRenderer, monotonicNow: () => 1000 })
    attachRendererDiagnostics(second as never, { recoverRenderer, monotonicNow: () => 1000 })
    const firstGone = first.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    const secondGone = second.webContents.on.mock.calls.find(
      ([event]) => event === 'render-process-gone'
    )?.[1]
    const details: RendererGoneDetails = { reason: 'oom', exitCode: 137 }
    for (let index = 0; index < 4; index += 1) firstGone({}, details)
    secondGone({}, details)
    expect(recoverRenderer.mock.calls.filter(([owner]) => owner === first)).toHaveLength(3)
    expect(recoverRenderer.mock.calls.filter(([owner]) => owner === second)).toHaveLength(1)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('keeps renderer console severity, source shortening and truncation', () => {
    const window = createWindow()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    attachRendererDiagnostics(window as never)
    const listener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'console-message'
    )?.[1]
    listener({}, 3, 'x'.repeat(2001), 9, 'file:///hidden/path/index.js')
    expect(error).toHaveBeenCalledWith(
      `[Renderer] ${'x'.repeat(2000)}… [truncated 1 chars] (index.js:9)`
    )
  })

  it('does not recursively forward renderer diagnostic console echoes', () => {
    const window = createWindow()
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    attachRendererDiagnostics(window as never)

    const consoleListener = window.webContents.on.mock.calls.find(
      ([event]) => event === 'console-message'
    )?.[1]

    expect(consoleListener).toBeTypeOf('function')
    consoleListener?.({}, 3, '[Renderer] echoed diagnostic line', 123, 'index.js')
    consoleListener?.({}, 3, '13:34:44.770 › [Renderer] timestamp-prefixed echo', 124, 'index.js')

    expect(infoSpy).not.toHaveBeenCalledWith(expect.stringContaining('[Renderer] echoed'))
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('[Renderer] echoed'))
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('[Renderer] echoed'))
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('timestamp-prefixed echo'))
  })
})

describe('rendererDiagnostics recovery notice', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetAppQuittingForTests()
  })

  it('sends one notice with reason, exit code and time to the page the recovery reload brings up', () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    attachRendererDiagnostics(window as never, {
      monotonicNow: () => 1000,
      wallClockNow: () => 1_700_000_000_000
    })

    // An ordinary load (first start, or a reload the user asked for) says nothing.
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).not.toHaveBeenCalled()

    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(window.webContents.send).not.toHaveBeenCalled()

    listenerOf(window, 'did-finish-load')()
    listenerOf(window, 'did-finish-load')()

    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'crashed',
      exitCode: 5,
      diedAt: 1_700_000_000_000
    })
  })

  it('sends the notice after a reload confirmed in the dialog, and nothing when the dialog is declined', async () => {
    for (const response of [0, 1]) {
      const window = createWindow()
      window.webContents.isCrashed.mockReturnValue(true)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'info').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.mocked(dialog.showMessageBox)
        .mockReset()
        .mockResolvedValue({ response, checkboxChecked: false })
      attachRendererDiagnostics(window as never, {
        monotonicNow: () => 1000,
        wallClockNow: () => 42
      })

      listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
      await Promise.resolve()
      await Promise.resolve()
      listenerOf(window, 'did-finish-load')()

      if (response === 0) {
        expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
          reason: 'killed',
          exitCode: 9,
          diedAt: 42
        })
      } else {
        expect(window.webContents.reload).not.toHaveBeenCalled()
        expect(window.webContents.send).not.toHaveBeenCalled()
      }
    }
  })

  it('drops a confirmed reload when the page came back while the dialog was open (no reload of a healthy page)', async () => {
    const window = createWindow()
    window.webContents.isCrashed.mockReturnValue(true)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let answer!: (response: number) => void
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        () =>
          new Promise(
            (resolve) => (answer = (response) => resolve({ response, checkboxChecked: false }))
          )
      )
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    window.webContents.isCrashed.mockReturnValue(false)
    answer(0)
    await Promise.resolve()
    await Promise.resolve()
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it('reloads once per death up to the budget and asks on the fourth death within 60 s', () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockReturnValue(new Promise(() => undefined))
    let now = 0
    attachRendererDiagnostics(window as never, { monotonicNow: () => now })
    for (let death = 1; death <= 4; death += 1) {
      now += 5_000
      listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
      listenerOf(window, 'did-finish-load')()
      expect(window.webContents.reload).toHaveBeenCalledTimes(Math.min(death, 3))
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(death === 4 ? 1 : 0)
    }
    expect(window.webContents.send).toHaveBeenCalledTimes(3)
  })

  it('stops reloading silently when the page keeps dying slowly: six automatic reloads in ten minutes, then the dialog', async () => {
    const window = createWindow()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    let now = 0
    attachRendererDiagnostics(window as never, { monotonicNow: () => now })
    // One death every 25 s never has three deaths inside 60 s.
    for (let death = 1; death <= 12; death += 1) {
      now += 25_000
      listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
      listenerOf(window, 'did-finish-load')()
      for (let index = 0; index < 6; index += 1) await Promise.resolve()
    }
    expect(window.webContents.reload).toHaveBeenCalledTimes(6)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(6)
    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(
      window,
      expect.objectContaining({ message: '窗口多次意外退出，自动恢复已暂停。', defaultId: 0 })
    )

    // Ten minutes after the first of the six, automatic recovery is available again.
    now = 25_000 + 10 * 60_000
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(7)
  })
})

describe('rendererDiagnostics recovery reload check', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockReturnValue(new Promise(() => undefined))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
  })

  it('asks the user when the renderer is still dead ten seconds after a recovery reload', () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    // The reload was dropped: no load event, no further exit, the renderer stays dead.
    window.webContents.isCrashed.mockReturnValue(true)

    vi.advanceTimersByTime(9_999)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({
        message: '窗口重新加载后仍未恢复。',
        buttons: ['重新加载', '取消'],
        defaultId: 0
      })
    )
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(120_000)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('stays silent when the page loaded, when the page is only slow, and when a later exit was answered', async () => {
    // Loaded: the reload worked.
    const loaded = createWindow()
    attachRendererDiagnostics(loaded as never)
    listenerOf(loaded, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    listenerOf(loaded, 'did-finish-load')()
    loaded.webContents.isCrashed.mockReturnValue(true)
    vi.advanceTimersByTime(60_000)

    // Slow: nothing loaded yet, but the renderer is alive.
    const slow = createWindow()
    attachRendererDiagnostics(slow as never)
    listenerOf(slow, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    vi.advanceTimersByTime(60_000)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()

    // A later exit that the user answered with Cancel is not asked about a second time.
    const declined = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(declined as never)
    listenerOf(declined, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    vi.advanceTimersByTime(2_000)
    listenerOf(declined, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    for (let index = 0; index < 6; index += 1) await Promise.resolve()
    declined.webContents.isCrashed.mockReturnValue(true)
    vi.advanceTimersByTime(60_000)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(declined.webContents.reload).toHaveBeenCalledTimes(1)
  })

  it('never asks while the app is quitting or after the window closed', () => {
    const quitting = createWindow()
    attachRendererDiagnostics(quitting as never)
    listenerOf(quitting, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    quitting.webContents.isCrashed.mockReturnValue(true)
    markAppQuitting()
    vi.advanceTimersByTime(60_000)
    resetAppQuittingForTests()

    const closed = createWindow()
    attachRendererDiagnostics(closed as never)
    listenerOf(closed, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    closed.webContents.isCrashed.mockReturnValue(true)
    closed.on.mock.calls.find(([event]) => event === 'closed')?.[1]()
    vi.advanceTimersByTime(60_000)

    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })
})

describe('rendererDiagnostics unresponsive renderer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
    resetExpectedRendererExitsForTests()
  })

  const flush = async () => {
    for (let index = 0; index < 4; index += 1) await Promise.resolve()
  }

  it('waits 15 s, then offers wait / reload with Wait as the default', () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockReturnValue(new Promise(() => undefined))
    attachRendererDiagnostics(window as never)

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(14_999)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({ buttons: ['等待', '重新加载'], defaultId: 0, cancelId: 0 })
    )
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it('asks nothing when the renderer recovers within 15 s, and closes an open question when it recovers later', async () => {
    const window = createWindow()
    let signal: AbortSignal | undefined
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(((_window: unknown, options: { signal?: AbortSignal }) => {
        signal = options.signal
        return new Promise(() => undefined)
      }) as never)
    attachRendererDiagnostics(window as never)

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(10_000)
    listenerOf(window, 'responsive')()
    vi.advanceTimersByTime(60_000)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    listenerOf(window, 'responsive')()
    expect(signal?.aborted).toBe(true)
  })

  // Replaces a test that expected reload() in the same tick as the forced end. In the real app
  // that reload is cancelled by the exit of the old process and the window stays dead.
  it('on Reload ends the hung renderer and loads the page again only when its exit is reported', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(window as never, { wallClockNow: () => 77 })

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()

    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    // Not yet: the old process is still going away.
    expect(window.webContents.reload).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_000)
    expect(window.webContents.reload).not.toHaveBeenCalled()

    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(window.webContents.forcefullyCrashRenderer.mock.invocationCallOrder[0]).toBeLessThan(
      window.webContents.reload.mock.invocationCallOrder[0]
    )
    // The forced end is not a new crash: no second dialog.
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 77
    })
    vi.advanceTimersByTime(60_000)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
  })

  it("announces the forced end to the death recorder as the user's reload", async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(window as never)
    expect(takeExpectedRendererExit(window.webContents.id)).toBeUndefined()

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()

    expect(takeExpectedRendererExit(window.webContents.id)).toBe('reload-after-hang')
  })

  it('does not spend the crash budget on the hang reload and answers a real crash of the reloaded page', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    let now = 1000
    attachRendererDiagnostics(window as never, { monotonicNow: () => now })

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)

    // The reloaded page really crashes one second later, three times in a row: all are answered.
    for (let crash = 1; crash <= 3; crash += 1) {
      now += 1000
      listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
      expect(window.webContents.reload).toHaveBeenCalledTimes(1 + crash)
    }
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    now += 1000
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(4)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
  })

  // Updated: the follow-up dialog's Reload used to call reload() on the renderer that was still
  // hung (which cannot work) and withdrew the announcement after 5 s.
  it('asks how to recover when the hung renderer does not exit within five seconds, and Reload ends it again', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockResolvedValueOnce({ response: 0, checkboxChecked: false })
      .mockReturnValue(new Promise(() => undefined))
    attachRendererDiagnostics(window as never, { wallClockNow: () => 88 })

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(4_999)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(
      window,
      expect.objectContaining({
        message: '未能结束没有响应的窗口进程。',
        buttons: ['重新加载', '取消'],
        defaultId: 0
      })
    )

    // The user confirms: the hung renderer is ended again and its exit awaited; no reload() on it.
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(2)
    expect(window.webContents.reload).not.toHaveBeenCalled()
    // Not reported in time again: the same question once more.
    vi.advanceTimersByTime(5_000)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(3)

    // The exit comes now: it is the user's reload.
    expect(takeExpectedRendererExit(window.webContents.id)).toBe('reload-after-hang')
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 88
    })
  })

  // Updated: a late exit used to be a plain crash (and a 'killed' one raised the crash dialog).
  it('treats an exit reported after the five seconds as the hang reload: closes the dialog, reloads, marks the record', async () => {
    const window = createWindow()
    let followUp: AbortSignal | undefined
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockImplementation(((_window: unknown, options: { signal?: AbortSignal }) => {
        followUp = options.signal
        return new Promise(() => undefined)
      }) as never)
    attachRendererDiagnostics(window as never, { wallClockNow: () => 99 })

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    vi.advanceTimersByTime(5_000)
    await flush()
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    expect(followUp?.aborted).toBe(false)

    // Still announced to the death recorder long after the 5 s.
    vi.advanceTimersByTime(55_000)
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(followUp?.aborted).toBe(true)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 99
    })
  })

  it('keeps the hang reload when the follow-up dialog was cancelled, until the renderer answers again', async () => {
    const declined = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(declined as never)
    listenerOf(declined, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    vi.advanceTimersByTime(5_000)
    await flush()
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    // Cancel: nothing is done now, but the exit that comes later is still the user's reload.
    listenerOf(declined, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(declined.webContents.reload).toHaveBeenCalledTimes(1)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)

    // The renderer answers again before any exit: the request and its announcement are dropped,
    // and the follow-up dialog is closed.
    const recovered = createWindow()
    let followUp: AbortSignal | undefined
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockImplementation(((_window: unknown, options: { signal?: AbortSignal }) => {
        followUp = options.signal
        return new Promise(() => undefined)
      }) as never)
    let now = 1_000
    attachRendererDiagnostics(recovered as never, { monotonicNow: () => now })
    listenerOf(recovered, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    vi.advanceTimersByTime(5_000)
    await flush()
    listenerOf(recovered, 'responsive')()
    expect(followUp?.aborted).toBe(true)
    expect(takeExpectedRendererExit(recovered.webContents.id)).toBeUndefined()
    now += 1_000
    listenerOf(recovered, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    listenerOf(recovered, 'did-finish-load')()
    expect(recovered.webContents.send).toHaveBeenCalledExactlyOnceWith(
      'app:renderer-recovered',
      expect.objectContaining({ reason: 'crashed', exitCode: 5 })
    )
  })

  it('treats an exit after the hang reload request expired as an ordinary death', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    let now = 1_000
    attachRendererDiagnostics(window as never, { monotonicNow: () => now })
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    vi.advanceTimersByTime(5_000)
    await flush()
    now += 10 * 60_000 + 1
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
      'app:renderer-recovered',
      expect.objectContaining({ reason: 'crashed', exitCode: 5 })
    )
  })

  it('asks again when ending the hung renderer once more fails at once', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockResolvedValueOnce({ response: 0, checkboxChecked: false })
      .mockReturnValue(new Promise(() => undefined))
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    window.webContents.forcefullyCrashRenderer.mockImplementation(() => {
      throw new Error('synthetic')
    })
    vi.advanceTimersByTime(5_000)
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(2)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(3)
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it('drops the hang reload request and its announcement when the window closes', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockReturnValue(new Promise(() => undefined))
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    vi.advanceTimersByTime(5_000)
    window.on.mock.calls.find(([event]) => event === 'closed')?.[1]()
    expect(takeExpectedRendererExit(window.webContents.id)).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('asks at once when the hung renderer cannot be ended, and does nothing when the app quits meanwhile', async () => {
    const window = createWindow()
    window.webContents.forcefullyCrashRenderer.mockImplementation(() => {
      throw new Error('synthetic')
    })
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockReturnValue(new Promise(() => undefined))
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    expect(window.webContents.reload).not.toHaveBeenCalled()

    const quitting = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 1, checkboxChecked: false })
    attachRendererDiagnostics(quitting as never)
    listenerOf(quitting, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    expect(quitting.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    markAppQuitting()
    listenerOf(quitting, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    vi.advanceTimersByTime(60_000)
    expect(quitting.webContents.reload).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('asks again after another 15 s when the user chose to wait and it is still hung', async () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockResolvedValue({ response: 0, checkboxChecked: false })
    attachRendererDiagnostics(window as never)

    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    await flush()
    expect(window.webContents.reload).not.toHaveBeenCalled()
    vi.advanceTimersByTime(15_000)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('never asks while the app is quitting', () => {
    const window = createWindow()
    vi.mocked(dialog.showMessageBox).mockReset()
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    markAppQuitting()
    vi.advanceTimersByTime(30_000)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })
})

describe('rendererDiagnostics dead window after a declined recovery dialog', () => {
  type Answer = { resolve: (response: number) => void; signal?: AbortSignal; message?: string }
  let answers: Answer[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    answers = []
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        ((_window: unknown, options: { signal?: AbortSignal; message?: string }) =>
          new Promise((resolve) => {
            const answer: Answer = {
              resolve: (response) => resolve({ response, checkboxChecked: false }),
              signal: options.signal,
              message: options.message
            }
            answers.push(answer)
            // Like Electron: an aborted dialog closes as if cancelled (cancelId 1 for recovery dialogs).
            options.signal?.addEventListener('abort', () => answer.resolve(1))
          })) as never
      )
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
    resetExpectedRendererExitsForTests()
  })

  const flush = async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve()
  }
  const windowListener = (window: TestWindow, event: string) => {
    const listener = window.on.mock.calls.find(([name]) => name === event)?.[1]
    return () => listener?.()
  }
  const deadWindow = () => {
    const window = createWindow()
    window.webContents.isCrashed.mockReturnValue(true)
    attachRendererDiagnostics(window as never, { wallClockNow: () => 5 })
    return {
      window,
      blur: windowListener(window, 'blur'),
      focus: windowListener(window, 'focus'),
      close: windowListener(window, 'close'),
      closed: windowListener(window, 'closed')
    }
  }

  it('asks once more when the user comes back to the dead window, and Reload then brings it back', async () => {
    const { window, blur, focus } = deadWindow()
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(answers).toHaveLength(1)
    answers[0].resolve(1)
    await flush()

    // The focus that comes back when the dialog closes is not a return: no loop.
    focus()
    focus()
    expect(answers).toHaveLength(1)

    blur()
    focus()
    expect(answers).toHaveLength(2)
    expect(answers[1].message).toBe('窗口的显示进程已意外停止。')
    // While that dialog is open nothing else is asked.
    blur()
    focus()
    expect(answers).toHaveLength(2)

    answers[1].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'killed',
      exitCode: 9,
      diedAt: 5
    })
    blur()
    focus()
    expect(answers).toHaveLength(2)
  })

  it('asks at most once per return, also when every answer is Cancel', async () => {
    const { window, blur, focus } = deadWindow()
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    for (let round = 1; round <= 3; round += 1) {
      answers.at(-1)!.resolve(1)
      await flush()
      // The closing dialog hands the focus back several times: still no new question.
      for (let index = 0; index < 5; index += 1) focus()
      expect(answers).toHaveLength(round)
      blur()
      focus()
      expect(answers).toHaveLength(round + 1)
    }
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  it('does not ask on focus while quitting, after a close request, once closed, or when the renderer is alive again', async () => {
    const quitting = deadWindow()
    listenerOf(quitting.window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    answers[0].resolve(1)
    await flush()
    markAppQuitting()
    quitting.blur()
    quitting.focus()
    resetAppQuittingForTests()
    expect(answers).toHaveLength(1)

    const closing = deadWindow()
    listenerOf(closing.window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    answers[1].resolve(1)
    await flush()
    closing.blur()
    closing.close()
    closing.focus()
    expect(answers).toHaveLength(2)
    closing.closed()
    closing.window.isDestroyed.mockReturnValue(true)
    closing.blur()
    closing.focus()
    expect(answers).toHaveLength(2)

    const alive = deadWindow()
    listenerOf(alive.window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    answers[2].resolve(1)
    await flush()
    alive.window.webContents.isCrashed.mockReturnValue(false)
    alive.blur()
    alive.focus()
    expect(answers).toHaveLength(3)
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(3)
  })

  it('does not ask on focus while an automatic reload is still being checked', () => {
    const { window, blur, focus } = deadWindow()
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    blur()
    focus()
    expect(answers).toHaveLength(0)
  })

  it('withdraws the "did not recover" dialog when the page loads after the check, without a second reload', async () => {
    const { window, blur, focus } = deadWindow()
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    vi.advanceTimersByTime(10_000)
    expect(answers).toHaveLength(1)
    expect(answers[0].message).toBe('窗口重新加载后仍未恢复。')
    expect(answers[0].signal?.aborted).toBe(false)

    // The slow reload finally comes up.
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-finish-load')()
    expect(answers[0].signal?.aborted).toBe(true)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(window.webContents.send).toHaveBeenCalledTimes(1)
    // The withdrawn dialog is not an answer: nothing is asked again later.
    blur()
    focus()
    vi.advanceTimersByTime(60_000)
    expect(answers).toHaveLength(1)
  })

  it('withdraws the recovery dialog when the renderer is no longer dead, before the page has loaded', async () => {
    const { window } = deadWindow()
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    vi.advanceTimersByTime(10_000)
    expect(answers).toHaveLength(1)
    vi.advanceTimersByTime(5_000)
    expect(answers[0].signal?.aborted).toBe(false)
    window.webContents.isCrashed.mockReturnValue(false)
    vi.advanceTimersByTime(1_000)
    expect(answers[0].signal?.aborted).toBe(true)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    // A new death after that gets its own answer.
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(2)
  })

  it('stops looking once the window is closed', () => {
    const { window, closed } = deadWindow()
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(vi.getTimerCount()).toBe(1)
    closed()
    expect(answers[0].signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the reason "unresponsive" when a hang reload has to be retried from the dialog', async () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never, { wallClockNow: () => 66 })
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1)
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(10_000)
    expect(answers[1].message).toBe('窗口重新加载后仍未恢复。')
    answers[1].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(2)
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 66
    })
  })
})

describe('rendererDiagnostics hung renderer that dies after its reload request expired', () => {
  type Answer = { resolve: (response: number) => void; signal?: AbortSignal; message?: string }
  let answers: Answer[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    answers = []
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        ((
          _window: unknown,
          options: { signal?: AbortSignal; message?: string; cancelId?: number }
        ) =>
          new Promise((resolve) => {
            const answer: Answer = {
              resolve: (response) => resolve({ response, checkboxChecked: false }),
              signal: options.signal,
              message: options.message
            }
            answers.push(answer)
            options.signal?.addEventListener('abort', () => answer.resolve(options.cancelId ?? 1))
          })) as never
      )
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
    resetExpectedRendererExitsForTests()
  })

  const flush = async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  }
  /** Hang -> Reload, the forced end is never reported: the 'hang-not-ended' dialog is open. */
  const hungWindowAskedAgain = async () => {
    const window = createWindow()
    const clock = { now: 1_000 }
    attachRendererDiagnostics(window as never, {
      monotonicNow: () => clock.now,
      wallClockNow: () => 42
    })
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1) // 重新加载
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(5_000)
    await flush()
    expect(answers).toHaveLength(2)
    expect(answers[1].message).toBe('未能结束没有响应的窗口进程。')
    return { window, clock }
  }

  it('closes the open "could not be ended" dialog and answers the exit (no dead end)', async () => {
    const { window, clock } = await hungWindowAskedAgain()
    // The user is away; eleven minutes later the hung renderer dies by itself.
    clock.now += 11 * 60_000
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(answers[1].signal?.aborted).toBe(true)
    // An ordinary crash within the budget: reloaded at once, once.
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    await flush()
    expect(answers).toHaveLength(2)
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'crashed',
      exitCode: 5,
      diedAt: 42
    })
  })

  it('asks with the crash dialog for an exit that is not reloaded automatically, and Reload brings the window back', async () => {
    const { window, clock } = await hungWindowAskedAgain()
    clock.now += 11 * 60_000
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(answers[1].signal?.aborted).toBe(true)
    expect(answers).toHaveLength(3)
    expect(answers[2].message).toBe('窗口的显示进程已意外停止。')
    answers[2].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
  })

  it('reloads a renderer that is dead by the time Reload is chosen in the "could not be ended" dialog', async () => {
    const { window } = await hungWindowAskedAgain()
    // The renderer is dead, but no exit was seen (yet): ending it again would never report one.
    window.webContents.isCrashed.mockReturnValue(true)
    answers[1].resolve(0)
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 42
    })
  })

  it('the hang question does not promise that drafts are kept, and asks to check the last message', () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    const call = vi.mocked(dialog.showMessageBox).mock.calls[0] as unknown[] | undefined
    const detail = (call?.[1] as { detail?: string } | undefined)?.detail ?? ''
    expect(detail).not.toContain('草稿')
    expect(detail).toContain('不会自动重新发送')
    expect(detail).toContain('请确认你最后发送的消息仍在对话中')
  })

  it('still ends a renderer that is only hung again when Reload is chosen there', async () => {
    const { window } = await hungWindowAskedAgain()
    answers[1].resolve(0)
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(2)
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })

  // Panel probe S3: Chromium's isCrashed() is false after a normal termination, so a clean exit
  // used to be ignored after the open dialog was withdrawn: a dead, blank window with no dialog.
  it('answers a clean exit of the hung renderer as a death: the dialog is withdrawn and the window reloaded (S3)', async () => {
    const { window, clock } = await hungWindowAskedAgain()
    clock.now += 11 * 60_000
    // isCrashed() stays false, as Chromium reports it for a normal termination.
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(answers[1].signal?.aborted).toBe(true)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    // Updated: the reload really starts here. Without this event the test pinned the silent blank
    // window of a dropped reload (see 'recovery reload that is dropped after a clean exit' below).
    listenerOf(window, 'did-start-loading')()
    await flush()
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(2)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'clean-exit',
      exitCode: 0,
      diedAt: 42
    })
  })

  it('answers a clean exit after the "could not be ended" dialog was cancelled and the request expired', async () => {
    const { window, clock } = await hungWindowAskedAgain()
    answers[1].resolve(1) // 取消
    await flush()
    clock.now += 11 * 60_000
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(answers).toHaveLength(2)
  })

  it('a clean exit of the hung renderer that finds the budget spent asks, and Reload and the question on focus work without isCrashed()', async () => {
    const window = createWindow()
    // A clock that goes back once: the three automatic reloads below stay in the budget while the
    // hang reload request, read from the raw clock, has already expired.
    const clock = { now: 1_000_000 }
    attachRendererDiagnostics(window as never, {
      monotonicNow: () => clock.now,
      wallClockNow: () => 42
    })
    for (let crash = 0; crash < 3; crash += 1) {
      listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
      listenerOf(window, 'did-finish-load')()
    }
    expect(window.webContents.reload).toHaveBeenCalledTimes(3)
    clock.now = 0
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1)
    await flush()
    vi.advanceTimersByTime(5_000)
    await flush()
    expect(answers[1].message).toBe('未能结束没有响应的窗口进程。')
    clock.now = 11 * 60_000
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(answers[1].signal?.aborted).toBe(true)
    expect(answers).toHaveLength(3)
    expect(answers[2].message).toBe('窗口多次意外退出，自动恢复已暂停。')
    // The 1 s look must not take the clean exit for a renderer that came back.
    vi.advanceTimersByTime(5_000)
    expect(answers[2].signal?.aborted).toBe(false)
    // 取消, then the user comes back to the window: asked again.
    answers[2].resolve(1)
    await flush()
    window.on.mock.calls.find(([name]) => name === 'blur')?.[1]()
    window.on.mock.calls.find(([name]) => name === 'focus')?.[1]()
    expect(answers).toHaveLength(4)
    answers[3].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(4)
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
  })

  it('still ignores a clean exit that has nothing to do with a hang', async () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(0)
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })
})

describe('rendererDiagnostics hung renderer that answers again while its forced end is pending', () => {
  type Answer = { resolve: (response: number) => void; signal?: AbortSignal; message?: string }
  let answers: Answer[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    answers = []
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        ((
          _window: unknown,
          options: { signal?: AbortSignal; message?: string; cancelId?: number }
        ) =>
          new Promise((resolve) => {
            const answer: Answer = {
              resolve: (response) => resolve({ response, checkboxChecked: false }),
              signal: options.signal,
              message: options.message
            }
            answers.push(answer)
            options.signal?.addEventListener('abort', () => answer.resolve(options.cancelId ?? 1))
          })) as never
      )
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
    resetExpectedRendererExitsForTests()
  })

  const flush = async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  }
  /** Hang -> Reload; the forced end does not land and the renderer answers again 2 s later. */
  const answersWhileEnding = async () => {
    const window = createWindow()
    const clock = { now: 1_000 }
    attachRendererDiagnostics(window as never, {
      monotonicNow: () => clock.now,
      wallClockNow: () => 42
    })
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    expect(answers[0].message).toBe('窗口已超过 15 秒没有响应。')
    answers[0].resolve(1) // 重新加载
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2_000)
    clock.now += 2_000
    listenerOf(window, 'responsive')()
    vi.advanceTimersByTime(3_000)
    clock.now += 3_000
    await flush()
    return { window, clock }
  }

  // Panel probe S1: the 'could not be ended' dialog used to open over the working window, and its
  // Reload ended the healthy renderer (a reply in progress was lost).
  it('asks nothing and never ends the renderer again once it answers (S1)', async () => {
    const { window } = await answersWhileEnding()
    expect(answers.map((answer) => answer.message)).toEqual(['窗口已超过 15 秒没有响应。'])
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(1)
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    expect(window.webContents.reload).not.toHaveBeenCalled()
    // The announcement to the death recorder is withdrawn with the request.
    expect(takeExpectedRendererExit(window.webContents.id)).toBeUndefined()
  })

  // Panel probe S2: the kept request used to label a later, unrelated crash as the user's hang
  // reload (no budget, the hang notice, the death record 'reload-after-hang').
  it('answers a later, unrelated crash as that crash (S2)', async () => {
    const { window, clock } = await answersWhileEnding()
    clock.now += 5 * 60_000
    vi.advanceTimersByTime(5 * 60_000)
    expect(takeExpectedRendererExit(window.webContents.id)).toBeUndefined()
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(answers).toHaveLength(1)
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'oom',
      exitCode: 0,
      diedAt: 42
    })
    // It used the crash budget: two more crashes are reloaded, the fourth within 60 s asks.
    for (let crash = 0; crash < 2; crash += 1) {
      listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    }
    expect(window.webContents.reload).toHaveBeenCalledTimes(3)
    listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(3)
    expect(answers.at(-1)?.message).toBe('窗口多次意外退出，自动恢复已暂停。')
  })

  it("still treats the forced end as the user's reload when it lands after the renderer answered", async () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never, { wallClockNow: () => 42 })
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1)
    await flush()
    vi.advanceTimersByTime(2_000)
    listenerOf(window, 'responsive')()
    vi.advanceTimersByTime(1_000)
    expect(takeExpectedRendererExit(window.webContents.id)).toBe('reload-after-hang')
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(1)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 42
    })
  })

  // Review of P1e: our own forced end is reported as 'crashed' or 'killed', never as 'oom'. An
  // out-of-memory death inside the grace is a real crash of the reloaded page: it uses the budget.
  it('counts an out-of-memory death inside the grace as a crash that uses the budget', async () => {
    const { window, clock } = await answersWhileEnding()
    vi.advanceTimersByTime(1_000)
    clock.now += 1_000
    listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    await flush()
    listenerOf(window, 'did-start-loading')()
    listenerOf(window, 'did-finish-load')()
    // Two more crashes are reloaded; the next within 60 s asks: the oom took a place in the budget.
    for (let crash = 0; crash < 2; crash += 1) {
      listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    }
    expect(window.webContents.reload).toHaveBeenCalledTimes(3)
    listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(3)
    expect(answers.at(-1)?.message).toBe('窗口多次意外退出，自动恢复已暂停。')
  })

  // Reviewer probe C: the renderer answered during the 5 s wait, the request was dropped, and then
  // our own forced end landed. It used to be answered as an unexpected 'killed': the dialog
  // '窗口的显示进程已意外停止。' although the user had asked for the reload, and an untagged death record.
  it("takes a forced end that lands inside the grace as the user's reload: no dialog, tagged record (probe C)", async () => {
    const { window, clock } = await answersWhileEnding()
    vi.advanceTimersByTime(HANG_LATE_END_GRACE_MS - 1)
    clock.now += HANG_LATE_END_GRACE_MS - 1
    // What the death recorder (the app-level listener, which runs first) reads for this exit.
    expect(takeExpectedRendererExit(window.webContents.id)).toBe('reload-after-hang')
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    await flush()
    window.webContents.isCrashed.mockReturnValue(false)
    listenerOf(window, 'did-start-loading')()
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers.map((answer) => answer.message)).toEqual(['窗口已超过 15 秒没有响应。'])
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 42
    })
    // The crash budget was not used: three crashes of the reloaded page are still reloaded.
    for (let crash = 0; crash < 3; crash += 1) {
      listenerOf(window, 'render-process-gone')({}, { reason: 'oom', exitCode: 0 })
    }
    expect(window.webContents.reload).toHaveBeenCalledTimes(4)
    expect(answers).toHaveLength(1)
  })

  it('answers a death after the grace as unexpected: the dialog, no reload, no tag', async () => {
    const { window, clock } = await answersWhileEnding()
    vi.advanceTimersByTime(HANG_LATE_END_GRACE_MS)
    clock.now += HANG_LATE_END_GRACE_MS
    expect(takeExpectedRendererExit(window.webContents.id)).toBeUndefined()
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    await flush()
    expect(window.webContents.reload).not.toHaveBeenCalled()
    expect(answers.map((answer) => answer.message)).toEqual([
      '窗口已超过 15 秒没有响应。',
      '窗口的显示进程已意外停止。'
    ])
  })

  it('answers a crash after the grace within the crash budget, with its own reason', async () => {
    const { window, clock } = await answersWhileEnding()
    vi.advanceTimersByTime(HANG_LATE_END_GRACE_MS + 1_000)
    clock.now += HANG_LATE_END_GRACE_MS + 1_000
    window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'crashed',
      exitCode: 5,
      diedAt: 42
    })
  })

  it('the grace covers one exit only', async () => {
    const first = await answersWhileEnding()
    expect(takeExpectedRendererExit(first.window.webContents.id)).toBe('reload-after-hang')
    first.window.webContents.isCrashed.mockReturnValue(true)
    listenerOf(first.window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    expect(first.window.webContents.reload).toHaveBeenCalledTimes(1)
    // A second 'killed' one second later is not ours any more.
    vi.advanceTimersByTime(1_000)
    listenerOf(first.window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })
    await flush()
    expect(first.window.webContents.reload).toHaveBeenCalledTimes(1)
    expect(answers.at(-1)?.message).toBe('窗口的显示进程已意外停止。')
  })

  it('withdraws the grace announcement when the window closes', async () => {
    const { window } = await answersWhileEnding()
    window.on.mock.calls.find(([name]) => name === 'closed')?.[1]()
    expect(takeExpectedRendererExit(window.webContents.id)).toBeUndefined()
  })

  it('still asks when the renderer hangs again before the forced end times out, and Reload ends it', async () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1)
    await flush()
    vi.advanceTimersByTime(1_000)
    listenerOf(window, 'responsive')()
    vi.advanceTimersByTime(1_000)
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(3_000)
    await flush()
    expect(answers.map((answer) => answer.message)).toEqual([
      '窗口已超过 15 秒没有响应。',
      '未能结束没有响应的窗口进程。'
    ])
    answers[1].resolve(0)
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(2)
    expect(window.webContents.reload).not.toHaveBeenCalled()
  })
})

describe('rendererDiagnostics recovery reload that is dropped after a clean exit', () => {
  type Answer = { resolve: (response: number) => void; signal?: AbortSignal; message?: string }
  let answers: Answer[] = []
  const HANG = '窗口已超过 15 秒没有响应。'
  const NOT_ENDED = '未能结束没有响应的窗口进程。'
  const RELOAD_FAILED = '窗口重新加载后仍未恢复。'
  const BUDGET = '窗口多次意外退出，自动恢复已暂停。'

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    answers = []
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockImplementation(
        ((
          _window: unknown,
          options: { signal?: AbortSignal; message?: string; cancelId?: number }
        ) =>
          new Promise((resolve) => {
            const answer: Answer = {
              resolve: (response) => resolve({ response, checkboxChecked: false }),
              signal: options.signal,
              message: options.message
            }
            answers.push(answer)
            options.signal?.addEventListener('abort', () => answer.resolve(options.cancelId ?? 1))
          })) as never
      )
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
    resetExpectedRendererExitsForTests()
  })

  const flush = async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  }
  const messages = () => answers.map((answer) => answer.message)
  /** Hang -> Reload chosen: the forced end is in flight (isCrashed() stays false throughout). */
  const hangReloadChosen = async (clock = { now: 1_000 }) => {
    const window = createWindow()
    attachRendererDiagnostics(window as never, {
      monotonicNow: () => clock.now,
      wallClockNow: () => 42
    })
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1) // 重新加载
    await flush()
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    return { window, clock }
  }

  // Reviewer probe A: hang, Reload, the forced end is dropped, 'could not be ended' is open, eleven
  // minutes later a clean exit, reload() is called but no page ever starts. The reload check used
  // to see isCrashed() === false and stay silent: a blank window without a dialog.
  it('asks once with "did not recover" when the reload after a clean exit never starts (probe A)', async () => {
    const { window, clock } = await hangReloadChosen()
    vi.advanceTimersByTime(5_000)
    await flush()
    expect(messages()).toEqual([HANG, NOT_ENDED])
    clock.now += 11 * 60_000
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    // No 'did-start-loading': the reload was dropped.
    vi.advanceTimersByTime(9_999)
    await flush()
    expect(messages()).toEqual([HANG, NOT_ENDED])
    vi.advanceTimersByTime(1)
    await flush()
    expect(messages()).toEqual([HANG, NOT_ENDED, RELOAD_FAILED])
    // Once: nothing is stacked on the open dialog, and the 1 s look does not close it.
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(messages()).toEqual([HANG, NOT_ENDED, RELOAD_FAILED])
    expect(answers[2].signal?.aborted).toBe(false)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    // Reload in the dialog works without isCrashed(), and this time the page starts and loads.
    answers[2].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(2)
    listenerOf(window, 'did-start-loading')()
    vi.advanceTimersByTime(30_000)
    await flush()
    expect(answers).toHaveLength(3)
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'clean-exit',
      exitCode: 0,
      diedAt: 42
    })
    expect(window.webContents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
  })

  // Reviewer probe H: the same gap for a clean exit while the user's reload request is alive.
  it('asks when the hang reload itself ends with a clean exit and its reload never starts (probe H)', async () => {
    const { window } = await hangReloadChosen()
    vi.advanceTimersByTime(1_000)
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10_000)
    await flush()
    expect(messages()).toEqual([HANG, RELOAD_FAILED])
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(2)
    // The retry from the dialog still tells the page that it was reloaded for a hang.
    answers[1].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(2)
    listenerOf(window, 'did-start-loading')()
    listenerOf(window, 'did-finish-load')()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('app:renderer-recovered', {
      reason: 'unresponsive',
      exitCode: 0,
      diedAt: 42
    })
  })

  it('a reload that starts clears the flag: no dialog, no question on focus, later checks see a live renderer', async () => {
    const { window } = await hangReloadChosen()
    vi.advanceTimersByTime(1_000)
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
    listenerOf(window, 'did-start-loading')()
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(messages()).toEqual([HANG])
    window.on.mock.calls.find(([name]) => name === 'blur')?.[1]()
    window.on.mock.calls.find(([name]) => name === 'focus')?.[1]()
    expect(answers).toHaveLength(1)
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
  })

  // Reviewer probe K: the budget dialog is answered with Reload and that reload is dropped.
  it('asks once more, without duplicates, when the reload chosen in the budget dialog never starts (probe K)', async () => {
    const window = createWindow()
    // A clock that goes back once: the three automatic reloads stay in the budget while the hang
    // reload request, read from the raw clock, has already expired.
    const clock = { now: 1_000_000 }
    attachRendererDiagnostics(window as never, {
      monotonicNow: () => clock.now,
      wallClockNow: () => 42
    })
    for (let crash = 0; crash < 3; crash += 1) {
      listenerOf(window, 'render-process-gone')({}, { reason: 'crashed', exitCode: 5 })
      listenerOf(window, 'did-finish-load')()
    }
    expect(window.webContents.reload).toHaveBeenCalledTimes(3)
    clock.now = 0
    listenerOf(window, 'unresponsive')()
    vi.advanceTimersByTime(15_000)
    answers[0].resolve(1)
    await flush()
    vi.advanceTimersByTime(5_000)
    await flush()
    clock.now = 11 * 60_000
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    expect(messages()).toEqual([HANG, NOT_ENDED, BUDGET])
    answers[2].resolve(0) // 重新加载
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(4)
    vi.advanceTimersByTime(10_000)
    await flush()
    expect(messages()).toEqual([HANG, NOT_ENDED, BUDGET, RELOAD_FAILED])
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(4)
    expect(answers[3].signal?.aborted).toBe(false)
    // Reload again, dropped again: one more dialog per attempt, never two at once.
    answers[3].resolve(0)
    await flush()
    expect(window.webContents.reload).toHaveBeenCalledTimes(5)
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(messages()).toEqual([HANG, NOT_ENDED, BUDGET, RELOAD_FAILED, RELOAD_FAILED])
    // The page finally starts while the dialog is open: the question is withdrawn, nothing is reloaded.
    listenerOf(window, 'did-start-loading')()
    vi.advanceTimersByTime(1_000)
    await flush()
    expect(answers[4].signal?.aborted).toBe(true)
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(answers).toHaveLength(5)
    expect(window.webContents.reload).toHaveBeenCalledTimes(5)
  })

  it('forgets the dead window on the next exit', async () => {
    const { window } = await hangReloadChosen()
    vi.advanceTimersByTime(1_000)
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    // A clean exit that has nothing to do with a hang follows before the check: still ignored.
    vi.advanceTimersByTime(5_000)
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(messages()).toEqual([HANG])
    expect(window.webContents.reload).toHaveBeenCalledTimes(1)
  })

  it('forgets the dead window when the window closes', async () => {
    const { window } = await hangReloadChosen()
    vi.advanceTimersByTime(1_000)
    listenerOf(window, 'render-process-gone')({}, { reason: 'clean-exit', exitCode: 0 })
    window.on.mock.calls.find(([name]) => name === 'closed')?.[1]()
    vi.advanceTimersByTime(60_000)
    await flush()
    expect(messages()).toEqual([HANG])
    window.on.mock.calls.find(([name]) => name === 'blur')?.[1]()
    window.on.mock.calls.find(([name]) => name === 'focus')?.[1]()
    expect(answers).toHaveLength(1)
  })
})

describe('rendererDiagnostics dialog language', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.mocked(dialog.showMessageBox)
      .mockReset()
      .mockReturnValue(new Promise(() => undefined))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    resetAppQuittingForTests()
    resetExpectedRendererExitsForTests()
  })

  const askAboutHang = () => {
    const window = createWindow()
    attachRendererDiagnostics(window as never)
    listenerOf(window, 'unresponsive')()
    return window
  }

  it('shows the recovery dialog in English for an en-US UI, with the same buttons and defaults', () => {
    setUiLanguage('en-US')
    const window = createWindow()
    window.webContents.isCrashed.mockReturnValue(true)
    attachRendererDiagnostics(window as never, {
      recoverRenderer: vi.fn(),
      monotonicNow: () => 1000
    })

    listenerOf(window, 'render-process-gone')({}, { reason: 'killed', exitCode: 9 })

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({
        type: 'error',
        title: 'Window Recovery',
        message: "The window's display process stopped unexpectedly.",
        detail: 'Unsaved changes may not be recoverable. Reload the window?',
        buttons: ['Reload', 'Cancel'],
        defaultId: 0,
        cancelId: 1
      })
    )
  })

  it('shows the hang dialog in English for an en-US UI, with Wait still the default', () => {
    setUiLanguage('en-US')
    const window = askAboutHang()
    vi.advanceTimersByTime(15_000)

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({
        type: 'warning',
        title: 'Window Not Responding',
        message: 'The window has not responded for more than 15 seconds.',
        buttons: ['Wait', 'Reload'],
        defaultId: 0,
        cancelId: 0
      })
    )
    // The (window, options) overload: the mock's type only knows the options-only one.
    const call = vi.mocked(dialog.showMessageBox).mock.calls[0] as unknown[] | undefined
    const detail = (call?.[1] as { detail?: string } | undefined)?.detail
    expect(detail).toContain('not sent again automatically')
    expect(detail).toContain('check that your last message is still in the conversation')
  })

  it('uses the language the renderer reported last, read when the hang dialog is shown', () => {
    setUiLanguage('en-US')
    const window = askAboutHang()
    // Switched (and reported) before the 15 s are over: the dialog follows the switch.
    setUiLanguage('zh-CN')
    vi.advanceTimersByTime(15_000)

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({
        title: '窗口没有响应',
        message: '窗口已超过 15 秒没有响应。',
        buttons: ['等待', '重新加载']
      })
    )
  })

  it('falls back to English before any language is reported when the system locale is unknown', () => {
    // This file's electron mock has no `app`: the guarded locale read must not throw.
    resetUiLanguageForTests()
    const window = askAboutHang()
    vi.advanceTimersByTime(15_000)

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({ title: 'Window Not Responding', buttons: ['Wait', 'Reload'] })
    )
  })
})
