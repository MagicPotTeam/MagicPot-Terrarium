import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type WindowLike = { id: string }
type StartupPolicyLike = {
  automatedRun: boolean
  windowMode: string | undefined
}

const afterShowMock = vi.hoisted(() => vi.fn(async () => {}))
const ownerShutdown = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => undefined))
const ktAgentStop = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => undefined))
const confirmQuit = vi.hoisted(() => vi.fn(async () => true))
vi.mock('./winControls', () => ({ winController: { confirmAppQuit: confirmQuit } }))
vi.mock('./llmProxy/providerDispatchOwner', () => ({
  shutdownProviderDispatchOwner: ownerShutdown
}))
vi.mock('./kt/ktService', () => ({ stopKtAgent: ktAgentStop }))

const {
  appMock,
  browserWindowMock,
  setupReadyAppRuntimeMock,
  initializeMainProcessRuntimeMock,
  beforeShowMock,
  beforeQuitMock,
  createMainWindowMock,
  getAppStartupTestWindowPolicyMock,
  startQAppWatcherMock,
  stopQAppWatcherMock,
  initScreenshotManagerMock,
  cleanupScreenshotManagerMock,
  resolveStartupUserDataDirectoryMock,
  initializeAppUpdateManagerMock,
  isAppUpdateInstallInProgressMock,
  startLauncherSmokeTestMock,
  confirmLauncherHealthMock,
  flushLocalMediaAccessGrantsMock,
  registerLocalMediaFileIntakeIpcMock,
  cleanupSubProcessesMock
} = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const appMock = {
    setPath: vi.fn(),
    isPackaged: false,
    whenReady: vi.fn(() => Promise.resolve()),
    on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
      listeners.set(event, handler)
      return appMock
    }),
    quit: vi.fn(),
    exit: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true)
  }

  return {
    appMock,
    browserWindowMock: {
      getAllWindows: vi.fn<() => WindowLike[]>(() => [])
    },
    setupReadyAppRuntimeMock: vi.fn(() => Promise.resolve()),
    initializeMainProcessRuntimeMock: vi.fn(),
    beforeShowMock: vi.fn(() => Promise.resolve()),
    beforeQuitMock: vi.fn(() => Promise.resolve()),
    createMainWindowMock: vi.fn(),
    getAppStartupTestWindowPolicyMock: vi.fn<() => StartupPolicyLike>(() => ({
      automatedRun: false,
      windowMode: undefined
    })),
    startQAppWatcherMock: vi.fn(),
    stopQAppWatcherMock: vi.fn(),
    initScreenshotManagerMock: vi.fn(),
    cleanupScreenshotManagerMock: vi.fn(),
    resolveStartupUserDataDirectoryMock: vi.fn(() => ({
      path: path.resolve('test-user-data'),
      source: 'default' as const
    })),
    initializeAppUpdateManagerMock: vi.fn(() => Promise.resolve()),
    isAppUpdateInstallInProgressMock: vi.fn(() => false),
    startLauncherSmokeTestMock: vi.fn(() => false),
    confirmLauncherHealthMock: vi.fn(() => Promise.resolve(false)),
    flushLocalMediaAccessGrantsMock: vi.fn(),
    registerLocalMediaFileIntakeIpcMock: vi.fn(),
    cleanupSubProcessesMock: vi.fn(() => Promise.resolve())
  }
})

vi.mock('electron', () => ({
  app: appMock,
  BrowserWindow: browserWindowMock
}))

vi.mock('./appRuntime', () => ({
  getAppStartupTestWindowPolicy: getAppStartupTestWindowPolicyMock,
  initializeMainProcessRuntime: initializeMainProcessRuntimeMock,
  setupReadyAppRuntime: setupReadyAppRuntimeMock
}))

vi.mock('./config/userDataDirectory', () => ({
  resolveStartupUserDataDirectory: resolveStartupUserDataDirectoryMock
}))

vi.mock('./localMediaAccess', () => ({
  flushLocalMediaAccessGrants: flushLocalMediaAccessGrantsMock
}))
vi.mock('./localMediaFileIntakeIpc', () => ({
  registerLocalMediaFileIntakeIpc: registerLocalMediaFileIntakeIpcMock
}))

vi.mock('./lifeCycle', () => ({
  beforeShow: beforeShowMock,
  afterShow: afterShowMock,
  cancelStartupTasks: vi.fn(),
  beforeQuit: beforeQuitMock
}))

vi.mock('./mainWindow', () => ({
  createMainWindow: createMainWindowMock
}))

vi.mock('./qApp/watcher', () => ({
  startQAppWatcher: startQAppWatcherMock,
  stopQAppWatcher: stopQAppWatcherMock
}))

vi.mock('./screenshot/screenshotManager', () => ({
  initScreenshotManager: initScreenshotManagerMock,
  cleanupScreenshotManager: cleanupScreenshotManagerMock
}))

vi.mock('./appUpdate/appLauncherBridge', () => ({
  startLauncherSmokeTest: startLauncherSmokeTestMock,
  confirmLauncherHealth: confirmLauncherHealthMock
}))

vi.mock('./appUpdate/updateManager', () => ({
  initializeAppUpdateManager: initializeAppUpdateManagerMock,
  isAppUpdateInstallInProgress: isAppUpdateInstallInProgressMock
}))

vi.mock('./subprocess/subprocess', () => ({
  cleanupSubProcesses: cleanupSubProcessesMock,
  getActiveSubProcesses: () => [{ name: 'worker', pid: 4321 }]
}))

type DataFolderClaimLike = 'open' | 'second-instance' | { usedBy: string | undefined }
const dataFolderLockMock = vi.hoisted(() => ({
  // The decision itself has its own tests; with one computer it follows Electron's lock.
  claimDataFolder: vi.fn(
    (
      _directory: string,
      requestInstanceLock: () => boolean,
      _options: { automated?: boolean; childProcessIds: () => number[] }
    ): DataFolderClaimLike => (requestInstanceLock() ? 'open' : 'second-instance')
  ),
  leaveDataToOtherComputer: vi.fn(
    (_elsewhere: unknown, _options: { confirmLaunch?: () => Promise<unknown> }) => {}
  )
}))
vi.mock('./dataFolderLock', () => dataFolderLockMock)

vi.mock('./utils/loggingOverride', () => ({}))
const processDiagnosticsMock = vi.hoisted(() => ({
  startLocalCrashDumps: vi.fn(),
  startProcessDiagnostics: vi.fn<(options: { getMainWindow: () => unknown }) => void>()
}))
vi.mock('./processDiagnostics', () => processDiagnosticsMock)

function createWindow(id: string) {
  const windowListeners = new Map<string, (...args: unknown[]) => void>()
  const webListeners = new Map<string, (...args: unknown[]) => void>()
  return {
    id,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const previous = windowListeners.get(event)
      windowListeners.set(event, (...args) => {
        previous?.(...args)
        handler(...args)
      })
    }),
    removeListener: vi.fn(),
    isDestroyed: vi.fn(() => false),
    webContents: {
      once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        webListeners.set(event, handler)
      }),
      removeListener: vi.fn()
    },
    emitWindow: (event: string, ...args: unknown[]) => windowListeners.get(event)?.(...args),
    emitWeb: (event: string, ...args: unknown[]) => webListeners.get(event)?.(...args)
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
  await Promise.resolve()
}

async function loadModule() {
  vi.resetModules()
  await import('./index')
  await Promise.resolve()
  await Promise.resolve()
}

function beforeQuitHandler(): (event: { preventDefault(): void }) => Promise<void> {
  const handler = appMock.on.mock.calls.find(([event]) => event === 'before-quit')?.[1]
  if (typeof handler !== 'function') throw new Error('missing before-quit handler')
  return async (event) => {
    await handler(event)
  }
}

describe('main process startup window opening', () => {
  beforeEach(async () => {
    await settle()
    ownerShutdown.mockReset().mockResolvedValue(undefined)
    ktAgentStop.mockReset().mockResolvedValue(undefined)
    confirmQuit.mockReset().mockResolvedValue(true)
    createMainWindowMock.mockReset()
    createMainWindowMock
      .mockReturnValueOnce(createWindow('fallback-window'))
      .mockReturnValueOnce(createWindow('initial-window'))
      .mockReturnValueOnce(createWindow('activate-window'))
    setupReadyAppRuntimeMock.mockClear()
    initializeMainProcessRuntimeMock.mockClear()
    beforeShowMock.mockReset()
    beforeShowMock.mockResolvedValue(undefined)
    beforeQuitMock.mockClear()
    flushLocalMediaAccessGrantsMock.mockClear()
    registerLocalMediaFileIntakeIpcMock.mockClear()
    startQAppWatcherMock.mockClear()
    stopQAppWatcherMock.mockClear()
    initScreenshotManagerMock.mockClear()
    cleanupScreenshotManagerMock.mockClear()
    initializeAppUpdateManagerMock.mockClear()
    isAppUpdateInstallInProgressMock.mockReset().mockReturnValue(false)
    startLauncherSmokeTestMock.mockReset().mockReturnValue(false)
    confirmLauncherHealthMock.mockReset().mockResolvedValue(false)
    appMock.setPath.mockClear()
    appMock.whenReady.mockClear()
    appMock.on.mockClear()
    appMock.quit.mockClear()
    appMock.exit.mockClear()
    appMock.requestSingleInstanceLock.mockReset().mockReturnValue(true)
    appMock.isPackaged = false
    browserWindowMock.getAllWindows.mockReset()
    browserWindowMock.getAllWindows.mockReturnValue([])
    getAppStartupTestWindowPolicyMock.mockReset().mockReturnValue({
      automatedRun: false,
      windowMode: undefined
    })
    resolveStartupUserDataDirectoryMock.mockClear()
    resolveStartupUserDataDirectoryMock.mockReturnValue({
      path: path.resolve('test-user-data'),
      source: 'default'
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('defers runtime recovery until the window is ready to show', async () => {
    const window = createWindow('shown')
    createMainWindowMock.mockReset().mockReturnValue(window)
    await loadModule()
    expect(afterShowMock).not.toHaveBeenCalled()
    window.emitWindow('ready-to-show')
    await settle()
    expect(afterShowMock).toHaveBeenCalledOnce()
    expect(beforeShowMock.mock.invocationCallOrder[0]).toBeLessThan(
      createMainWindowMock.mock.invocationCallOrder[0]
    )
    expect(createMainWindowMock.mock.invocationCallOrder[0]).toBeLessThan(
      afterShowMock.mock.invocationCallOrder[0]
    )
  })

  it('uses the same open path when beforeShow falls back to window creation in interactive mode', async () => {
    const fallbackWindow = createWindow('fallback-window')
    getAppStartupTestWindowPolicyMock.mockReturnValue({
      automatedRun: false,
      windowMode: undefined
    })
    createMainWindowMock.mockReset()
    createMainWindowMock.mockReturnValue(fallbackWindow)
    beforeShowMock.mockRejectedValueOnce(new Error('beforeShow failed'))

    await loadModule()

    expect(registerLocalMediaFileIntakeIpcMock).toHaveBeenCalledTimes(1)
    const getRegisteredMainWindow = registerLocalMediaFileIntakeIpcMock.mock.calls[0]?.[0]
    expect(getRegisteredMainWindow()).toBe(fallbackWindow)

    expect(createMainWindowMock).toHaveBeenCalledTimes(1)
    expect(initScreenshotManagerMock).toHaveBeenCalledTimes(1)
    expect(startQAppWatcherMock).toHaveBeenCalledTimes(1)
    expect(initializeAppUpdateManagerMock).toHaveBeenCalledTimes(1)
    expect(initScreenshotManagerMock).toHaveBeenCalledWith(fallbackWindow)
    expect(startQAppWatcherMock).toHaveBeenCalledWith(fallbackWindow)
  })

  it('uses the same open path when macOS activate recreates the window in interactive mode', async () => {
    getAppStartupTestWindowPolicyMock.mockReturnValue({
      automatedRun: false,
      windowMode: undefined
    })
    const initialWindow = createWindow('initial-window')
    const activateWindow = createWindow('activate-window')
    createMainWindowMock.mockReset()
    createMainWindowMock.mockReturnValueOnce(initialWindow).mockReturnValueOnce(activateWindow)

    await loadModule()

    const activateHandler = appMock.on.mock.calls.find(([event]) => event === 'activate')?.[1] as
      (() => void) | undefined

    expect(activateHandler).toBeTypeOf('function')

    browserWindowMock.getAllWindows.mockReturnValueOnce([])
    activateHandler?.()

    expect(createMainWindowMock).toHaveBeenCalledTimes(2)
    expect(initScreenshotManagerMock).toHaveBeenNthCalledWith(1, initialWindow)
    expect(initScreenshotManagerMock).toHaveBeenNthCalledWith(2, activateWindow)
    expect(startQAppWatcherMock).toHaveBeenNthCalledWith(1, initialWindow)
    expect(startQAppWatcherMock).toHaveBeenNthCalledWith(2, activateWindow)
  })

  it('does nothing on macOS activate when a window already exists in interactive mode', async () => {
    getAppStartupTestWindowPolicyMock.mockReturnValue({
      automatedRun: false,
      windowMode: undefined
    })
    const initialWindow = createWindow('initial-window')
    createMainWindowMock.mockReset()
    createMainWindowMock.mockReturnValue(initialWindow)

    await loadModule()

    const activateHandler = appMock.on.mock.calls.find(([event]) => event === 'activate')?.[1] as
      (() => void) | undefined

    expect(activateHandler).toBeTypeOf('function')

    browserWindowMock.getAllWindows.mockReturnValueOnce([initialWindow] as never)
    activateHandler?.()

    expect(createMainWindowMock).toHaveBeenCalledTimes(1)
    expect(initScreenshotManagerMock).toHaveBeenCalledTimes(1)
    expect(startQAppWatcherMock).toHaveBeenCalledTimes(1)
    expect(initScreenshotManagerMock).toHaveBeenCalledWith(initialWindow)
    expect(startQAppWatcherMock).toHaveBeenCalledWith(initialWindow)
  })

  it('starts local crash dumps before the app is ready and gives the diagnostics the created window', async () => {
    let ready!: () => void
    appMock.whenReady.mockImplementationOnce(
      () => new Promise<void>((resolve) => (ready = resolve))
    )
    const initialWindow = createWindow('diagnosed-window')
    createMainWindowMock.mockReset()
    createMainWindowMock.mockReturnValue(initialWindow)

    await loadModule()

    // Crash dumps must be set up before Electron is ready, or early native crashes are not dumped.
    expect(processDiagnosticsMock.startLocalCrashDumps).toHaveBeenCalledOnce()
    expect(processDiagnosticsMock.startLocalCrashDumps.mock.invocationCallOrder[0]).toBeLessThan(
      appMock.whenReady.mock.invocationCallOrder[0]
    )
    expect(processDiagnosticsMock.startProcessDiagnostics).not.toHaveBeenCalled()

    ready()
    await settle()
    await settle()

    expect(createMainWindowMock).toHaveBeenCalledTimes(1)
    expect(processDiagnosticsMock.startProcessDiagnostics).toHaveBeenCalledOnce()
    // Without the window, no breadcrumb is accepted and every death record has no send stage.
    const [{ getMainWindow }] = processDiagnosticsMock.startProcessDiagnostics.mock.calls[0]
    expect(getMainWindow()).toBe(initialWindow)
  })

  it('creates window with automated startup mode', async () => {
    getAppStartupTestWindowPolicyMock.mockReturnValue({
      automatedRun: true,
      windowMode: 'offscreen'
    })
    const automatedWindow = createWindow('automated-window')
    createMainWindowMock.mockReset()
    createMainWindowMock.mockReturnValue(automatedWindow)

    await loadModule()

    expect(createMainWindowMock).toHaveBeenCalledTimes(1)
    expect(initScreenshotManagerMock).toHaveBeenCalledWith(automatedWindow)
    expect(startQAppWatcherMock).toHaveBeenCalledWith(automatedWindow)
  })

  it('confirms launcher health only after renderer readiness, services, and a stable event turn', async () => {
    const window = createWindow('healthy-window')
    let finishUpdateInitialization = (): void => undefined
    initializeAppUpdateManagerMock.mockReturnValue(
      new Promise<void>((resolve) => {
        finishUpdateInitialization = resolve
      })
    )
    createMainWindowMock.mockReset().mockReturnValue(window)

    await loadModule()
    expect(confirmLauncherHealthMock).not.toHaveBeenCalled()

    window.emitWeb('did-finish-load')
    window.emitWindow('ready-to-show')
    await Promise.resolve()
    expect(confirmLauncherHealthMock).not.toHaveBeenCalled()

    finishUpdateInitialization()
    await Promise.resolve()
    expect(confirmLauncherHealthMock).not.toHaveBeenCalled()

    await settle()
    await settle()
    expect(confirmLauncherHealthMock).toHaveBeenCalledTimes(1)
  })

  it('confirms health when readiness fires before createMainWindow returns', async () => {
    const window = createWindow('synchronously-ready-window')
    createMainWindowMock
      .mockReset()
      .mockImplementation((onCreated?: (created: unknown) => void) => {
        onCreated?.(window)
        window.emitWeb('did-finish-load')
        window.emitWindow('ready-to-show')
        return window
      })

    await loadModule()
    await settle()
    await settle()

    expect(confirmLauncherHealthMock).toHaveBeenCalledTimes(1)
  })

  it('does not confirm launcher health when failure fires before createMainWindow returns', async () => {
    const window = createWindow('synchronously-failed-window')
    createMainWindowMock
      .mockReset()
      .mockImplementation((onCreated?: (created: unknown) => void) => {
        onCreated?.(window)
        window.emitWeb('did-fail-load', {}, -1, 'failed', 'file:///index.html', true)
        window.emitWeb('did-finish-load')
        window.emitWindow('ready-to-show')
        return window
      })

    await loadModule()
    await settle()

    expect(confirmLauncherHealthMock).not.toHaveBeenCalled()
  })

  it('does not confirm launcher health when the renderer crashes during startup', async () => {
    const window = createWindow('crashed-window')
    createMainWindowMock.mockReset().mockReturnValue(window)

    await loadModule()
    window.emitWeb('render-process-gone')
    window.emitWindow('ready-to-show')
    await settle()

    expect(confirmLauncherHealthMock).not.toHaveBeenCalled()
  })

  it('waits for update cleanup once before allowing the final quit', async () => {
    isAppUpdateInstallInProgressMock.mockReturnValue(true)
    let finishCleanup: (() => void) | undefined
    cleanupSubProcessesMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishCleanup = resolve))
    )
    await loadModule()

    const beforeQuitHandler = appMock.on.mock.calls.find(
      ([event]) => event === 'before-quit'
    )?.[1] as ((event: { preventDefault: () => void }) => Promise<void>) | undefined
    const firstEvent = { preventDefault: vi.fn() }
    const repeatedEvent = { preventDefault: vi.fn() }

    const firstQuit = beforeQuitHandler?.(firstEvent)
    const repeatedQuit = beforeQuitHandler?.(repeatedEvent)
    await settle()

    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(repeatedEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(cleanupSubProcessesMock).toHaveBeenCalledTimes(1)
    expect(appMock.quit).not.toHaveBeenCalled()

    finishCleanup?.()
    await firstQuit
    await repeatedQuit

    expect(appMock.quit).toHaveBeenCalledTimes(1)
    const finalEvent = { preventDefault: vi.fn() }
    await beforeQuitHandler?.(finalEvent)
    expect(finalEvent.preventDefault).not.toHaveBeenCalled()
    expect(cleanupSubProcessesMock).toHaveBeenCalledTimes(1)
  })

  it('does not retire dispatch ownership when a normal quit is declined', async () => {
    confirmQuit.mockResolvedValueOnce(false)
    await loadModule()
    const handler = appMock.on.mock.calls.find(
      ([event]) => event === 'before-quit'
    )?.[1] as (event: { preventDefault(): void }) => Promise<void>
    await handler({ preventDefault: vi.fn() })
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(ownerShutdown).not.toHaveBeenCalled()
    expect(beforeQuitMock).not.toHaveBeenCalled()
    expect(appMock.exit).not.toHaveBeenCalled()
  })
  it('tells renderer recovery that the app is quitting only once the quit is confirmed', async () => {
    confirmQuit.mockResolvedValueOnce(false)
    await loadModule()
    const quitState = await import('./appQuitState')
    const handler = appMock.on.mock.calls.find(
      ([event]) => event === 'before-quit'
    )?.[1] as (event: { preventDefault(): void }) => Promise<void>
    await handler({ preventDefault: vi.fn() })
    expect(quitState.isAppQuitting()).toBe(false)
    await handler({ preventDefault: vi.fn() })
    expect(quitState.isAppQuitting()).toBe(true)
  })
  it('retires dispatch ownership before normal quit cleanup, even if native closure remains quarantined', async () => {
    ownerShutdown.mockRejectedValueOnce(new Error('Closure remains quarantined'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadModule()
    const handler = appMock.on.mock.calls.find(
      ([event]) => event === 'before-quit'
    )?.[1] as (event: { preventDefault(): void }) => Promise<void>
    await handler({ preventDefault: vi.fn() })
    expect(ownerShutdown).toHaveBeenCalledOnce()
    expect(beforeQuitMock).toHaveBeenCalledOnce()
    expect(appMock.exit).toHaveBeenCalledWith(0)
    expect(ownerShutdown.mock.invocationCallOrder[0]).toBeLessThan(
      beforeQuitMock.mock.invocationCallOrder[0]
    )
    expect(error).toHaveBeenCalled()
  })
  it('waits for dispatch owner retirement before update subprocess cleanup', async () => {
    isAppUpdateInstallInProgressMock.mockReturnValue(true)
    let retire!: () => void
    ownerShutdown.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          retire = resolve
        })
    )
    await loadModule()
    const handler = appMock.on.mock.calls.find(
      ([event]) => event === 'before-quit'
    )?.[1] as (event: { preventDefault(): void }) => Promise<void>
    const pending = handler({ preventDefault: vi.fn() })
    await settle()
    expect(ownerShutdown).toHaveBeenCalledOnce()
    expect(cleanupSubProcessesMock).not.toHaveBeenCalled()
    retire()
    await pending
    expect(cleanupSubProcessesMock).toHaveBeenCalledOnce()
    expect(appMock.quit).toHaveBeenCalledOnce()
  })
  it('stops KohakuTerrarium between dispatch owner retirement and update subprocess cleanup', async () => {
    isAppUpdateInstallInProgressMock.mockReturnValue(true)
    const order: string[] = []
    ownerShutdown.mockImplementationOnce(async () => {
      order.push('owner')
    })
    ktAgentStop.mockImplementationOnce(async () => {
      order.push('kt')
    })
    cleanupSubProcessesMock.mockImplementationOnce(async () => {
      order.push('cleanup')
    })
    await loadModule()
    const handler = beforeQuitHandler()
    await handler({ preventDefault: vi.fn() })
    expect(order).toEqual(['owner', 'kt', 'cleanup'])
    expect(appMock.quit).toHaveBeenCalledOnce()
  })

  it('continues update cleanup when KohakuTerrarium shutdown fails', async () => {
    isAppUpdateInstallInProgressMock.mockReturnValue(true)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    ktAgentStop.mockImplementationOnce(() => Promise.reject(new Error('kt close failed')))
    await loadModule()
    const handler = beforeQuitHandler()
    await handler({ preventDefault: vi.fn() })
    expect(cleanupSubProcessesMock).toHaveBeenCalledOnce()
    expect(appMock.quit).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('bounds a slow KohakuTerrarium shutdown during update quit and still continues cleanup', async () => {
    isAppUpdateInstallInProgressMock.mockReturnValue(true)
    ktAgentStop.mockImplementationOnce(() => new Promise<void>(() => undefined))
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadModule()
    const handler = beforeQuitHandler()
    vi.useFakeTimers()
    const pending = handler({ preventDefault: vi.fn() })
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(10_000)
    await pending
    vi.useRealTimers()
    expect(cleanupSubProcessesMock).toHaveBeenCalledOnce()
    expect(appMock.quit).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('intercepts update quit until subprocess cleanup completes', async () => {
    isAppUpdateInstallInProgressMock.mockReturnValue(true)
    await loadModule()

    const beforeQuitHandler = appMock.on.mock.calls.find(
      ([event]) => event === 'before-quit'
    )?.[1] as ((event: { preventDefault: () => void }) => Promise<void>) | undefined
    const event = { preventDefault: vi.fn() }

    expect(beforeQuitHandler).toBeTypeOf('function')
    await beforeQuitHandler?.(event)

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(flushLocalMediaAccessGrantsMock).toHaveBeenCalledTimes(1)
    expect(beforeQuitMock).not.toHaveBeenCalled()
    expect(cleanupSubProcessesMock).toHaveBeenCalledTimes(1)
    expect(appMock.quit).toHaveBeenCalledTimes(1)
    expect(cleanupScreenshotManagerMock).toHaveBeenCalled()
    expect(stopQAppWatcherMock).toHaveBeenCalled()
  })
})

describe('one app instance per data folder', () => {
  beforeEach(async () => {
    await settle()
    vi.clearAllMocks()
    createMainWindowMock.mockReset().mockReturnValue(createWindow('initial-window'))
    beforeShowMock.mockReset().mockResolvedValue(undefined)
    isAppUpdateInstallInProgressMock.mockReset().mockReturnValue(false)
    startLauncherSmokeTestMock.mockReset().mockReturnValue(false)
    confirmLauncherHealthMock.mockReset().mockResolvedValue(false)
    appMock.requestSingleInstanceLock.mockReset().mockReturnValue(true)
    appMock.isPackaged = true
    browserWindowMock.getAllWindows.mockReset().mockReturnValue([])
    getAppStartupTestWindowPolicyMock.mockReset().mockReturnValue({
      automatedRun: false,
      windowMode: undefined
    })
  })

  afterEach(() => {
    appMock.isPackaged = false
  })

  const registeredEvents = () => appMock.on.mock.calls.map(([event]) => event)

  function createRunningWindow(state: { minimized?: boolean; visible?: boolean } = {}) {
    const calls: string[] = []
    return {
      id: 'running-window',
      calls,
      once: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isVisible: vi.fn(() => state.visible ?? true),
      isMinimized: vi.fn(() => state.minimized ?? false),
      restore: vi.fn(() => calls.push('restore')),
      show: vi.fn(() => calls.push('show')),
      focus: vi.fn(() => calls.push('focus'))
    }
  }

  async function secondLaunch(): Promise<void> {
    const handler = appMock.on.mock.calls.find(([event]) => event === 'second-instance')?.[1]
    expect(handler).toBeTypeOf('function')
    expect(() => handler?.({}, ['MagicPot.exe'], 'C:\\')).not.toThrow()
  }

  it('takes the lock in packaged builds once the data folder is set, before anything starts', async () => {
    await loadModule()
    await settle()

    expect(appMock.requestSingleInstanceLock).toHaveBeenCalledOnce()
    const userDataSet = appMock.setPath.mock.calls.findIndex(([name]) => name === 'userData')
    expect(appMock.setPath.mock.invocationCallOrder[userDataSet]).toBeLessThan(
      appMock.requestSingleInstanceLock.mock.invocationCallOrder[0]
    )
    expect(appMock.requestSingleInstanceLock.mock.invocationCallOrder[0]).toBeLessThan(
      initializeMainProcessRuntimeMock.mock.invocationCallOrder[0]
    )
    expect(appMock.exit).not.toHaveBeenCalled()
    expect(createMainWindowMock).toHaveBeenCalledOnce()
    expect(registeredEvents()).toEqual(
      expect.arrayContaining(['second-instance', 'window-all-closed', 'before-quit'])
    )
  })

  // A database another computer holds over a share can hang the process: the folder comes first.
  // index.databaseOrder.test.ts covers what the imports do on their own.
  it('claims the data folder before any runtime service can open a database', async () => {
    await loadModule()
    await settle()

    const claimed = dataFolderLockMock.claimDataFolder.mock.invocationCallOrder[0]!
    for (const later of [
      initializeMainProcessRuntimeMock,
      registerLocalMediaFileIntakeIpcMock,
      setupReadyAppRuntimeMock,
      beforeShowMock,
      createMainWindowMock
    ]) {
      expect(later.mock.invocationCallOrder[0]).toBeGreaterThan(claimed)
    }
  })

  it('exits at once, starting and registering nothing, when another instance has the folder', async () => {
    appMock.requestSingleInstanceLock.mockReturnValue(false)

    await loadModule()
    await settle()

    expect(appMock.exit).toHaveBeenCalledExactlyOnceWith(0)
    // Never a quit: before-quit cleanup would run on the folder the running instance uses.
    expect(appMock.quit).not.toHaveBeenCalled()
    expect(initializeMainProcessRuntimeMock).not.toHaveBeenCalled()
    expect(registerLocalMediaFileIntakeIpcMock).not.toHaveBeenCalled()
    expect(appMock.whenReady).not.toHaveBeenCalled()
    expect(setupReadyAppRuntimeMock).not.toHaveBeenCalled()
    expect(beforeShowMock).not.toHaveBeenCalled()
    expect(createMainWindowMock).not.toHaveBeenCalled()
    expect(registeredEvents()).toEqual([])
  })

  describe('when another computer has the data', () => {
    afterEach(() => {
      delete process.env.MAGICPOT_LAUNCH_TOKEN
      vi.unstubAllEnvs()
    })

    it('starts and registers nothing, and leaves it to be told', async () => {
      dataFolderLockMock.claimDataFolder.mockReturnValueOnce({ usedBy: 'OTHER-PC' })
      // index.ts moves these into the data folder on every load, those of earlier tests included.
      for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, path.resolve('system-temp'))
      const systemTemp = os.tmpdir()

      await loadModule()
      await settle()

      expect(dataFolderLockMock.leaveDataToOtherComputer).toHaveBeenCalledExactlyOnceWith(
        { usedBy: 'OTHER-PC' },
        {
          automated: false,
          confirmLaunch: undefined,
          // This computer's temp folder, not the one inside the data folder.
          standInDirectory: path.join(systemTemp, 'magicpot-data-in-use')
        }
      )
      expect(appMock.exit).not.toHaveBeenCalled()
      expect(appMock.quit).not.toHaveBeenCalled()
      expect(initializeMainProcessRuntimeMock).not.toHaveBeenCalled()
      expect(registerLocalMediaFileIntakeIpcMock).not.toHaveBeenCalled()
      expect(appMock.whenReady).not.toHaveBeenCalled()
      expect(createMainWindowMock).not.toHaveBeenCalled()
      expect(registeredEvents()).toEqual([])
    })

    it('hands on how a run the launcher started confirms its start', async () => {
      process.env.MAGICPOT_LAUNCH_TOKEN = 'token'
      dataFolderLockMock.claimDataFolder.mockReturnValueOnce({ usedBy: undefined })

      await loadModule()
      await settle()

      expect(confirmLauncherHealthMock).not.toHaveBeenCalled()
      await dataFolderLockMock.leaveDataToOtherComputer.mock.calls[0]?.[1].confirmLaunch?.()
      expect(confirmLauncherHealthMock).toHaveBeenCalledExactlyOnceWith({ app: appMock })
    })
  })

  it('claims the data folder it has just set, for the running app to watch', async () => {
    await loadModule()
    await settle()

    expect(dataFolderLockMock.claimDataFolder).toHaveBeenCalledOnce()
    const [directory, , options] = dataFolderLockMock.claimDataFolder.mock.calls[0]!
    expect(directory).toBe(path.resolve('test-user-data'))
    expect(options.automated).toBe(false)
    expect(options.childProcessIds()).toEqual([4321])
  })

  it.each([
    ['the launcher update smoke test', 'smoke'],
    ['an automated test run', 'automated'],
    ['an unpackaged (dev) run', 'unpackaged']
  ] as const)('never asks for the lock in %s', async (_label, mode) => {
    if (mode === 'smoke') startLauncherSmokeTestMock.mockReturnValue(true)
    if (mode === 'automated') {
      getAppStartupTestWindowPolicyMock.mockReturnValue({
        automatedRun: true,
        windowMode: 'offscreen'
      })
    }
    if (mode === 'unpackaged') appMock.isPackaged = false

    await loadModule()
    await settle()

    expect(appMock.requestSingleInstanceLock).not.toHaveBeenCalled()
    expect(appMock.exit).not.toHaveBeenCalled()
    if (mode !== 'smoke') expect(createMainWindowMock).toHaveBeenCalledOnce()
    // The smoke test starts nothing; the others are kept off another computer's folder too.
    expect(dataFolderLockMock.claimDataFolder).toHaveBeenCalledTimes(mode === 'smoke' ? 0 : 1)
  })

  it('restores a minimized window, then shows and focuses it, on a second launch', async () => {
    const window = createRunningWindow({ minimized: true })
    createMainWindowMock.mockReset().mockReturnValue(window)
    await loadModule()
    await settle()

    await secondLaunch()

    expect(window.calls).toEqual(['restore', 'show', 'focus'])
  })

  it('shows and focuses a window that is not minimized without restoring it', async () => {
    const window = createRunningWindow()
    createMainWindowMock.mockReset().mockReturnValue(window)
    await loadModule()
    await settle()

    await secondLaunch()

    expect(window.calls).toEqual(['show', 'focus'])
  })

  it('leaves a window that is not shown yet or destroyed alone, and copes with no window', async () => {
    const starting = createRunningWindow({ visible: false })
    createMainWindowMock.mockReset().mockReturnValue(starting)
    await loadModule()
    await settle()
    await secondLaunch()
    expect(starting.calls).toEqual([])

    starting.isDestroyed.mockReturnValue(true)
    starting.isVisible.mockReturnValue(true)
    await secondLaunch()
    expect(starting.calls).toEqual([])

    // Before the app is ready there is no window at all.
    appMock.on.mockClear()
    appMock.whenReady.mockImplementationOnce(() => new Promise<void>(() => undefined))
    await loadModule()
    await secondLaunch()
  })
})
