// packages/app/src/main/index.ts
import './utils/loggingOverride'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { app, BrowserWindow } from 'electron'
import {
  getAppStartupTestWindowPolicy,
  initializeMainProcessRuntime,
  setupReadyAppRuntime
} from './appRuntime'
import { resolveStartupUserDataDirectory } from './config/userDataDirectory'
import { claimDataFolder, leaveDataToOtherComputer } from './dataFolderLock'
import { startupStorageSnapshot } from './config/startupStorageSnapshot'
import {
  afterShow,
  beforeQuit,
  beforeShow,
  cancelStartupTasks,
  ensureRuntimeServices
} from './lifeCycle'
import { createMainWindow } from './mainWindow'
import { startQAppWatcher, stopQAppWatcher } from './qApp/watcher'
import { cleanupScreenshotManager, initScreenshotManager } from './screenshot/screenshotManager'
import { confirmLauncherHealth, startLauncherSmokeTest } from './appUpdate/appLauncherBridge'
import { initializeAppUpdateManager, isAppUpdateInstallInProgress } from './appUpdate/updateManager'
import { winController } from './winControls'
import { flushLocalMediaAccessGrants } from './localMediaAccess'
import { registerLocalMediaFileIntakeIpc } from './localMediaFileIntakeIpc'
import { cleanupSubProcesses, getActiveSubProcesses } from './subprocess/subprocess'
import { markAppQuitting } from './appQuitState'
import { startLocalCrashDumps, startProcessDiagnostics } from './processDiagnostics'

const startupUserData = resolveStartupUserDataDirectory()
fs.mkdirSync(startupUserData.path, { recursive: true })
app.setPath('userData', startupUserData.path)
// Only record the startup owner's already-applied result. Never initialize/probe from a later read.
try {
  if (app.getPath('userData') === startupUserData.path) {
    startupStorageSnapshot.publish({
      source: startupUserData.source,
      legacyLayout: startupUserData.legacyLayout
    })
  } else {
    startupStorageSnapshot.invalidate()
  }
} catch {
  // A metadata failure must not change existing normal startup/smoke/transport behavior.
  startupStorageSnapshot.invalidate()
}

function setPortableAppPath(name: string, targetPath: string): void {
  try {
    fs.mkdirSync(targetPath, { recursive: true })
    app.setPath(name, targetPath)
  } catch (error) {
    console.warn(`[App] Failed to set portable ${name} path:`, error)
  }
}

setPortableAppPath('sessionData', path.join(startupUserData.path, 'sessionData'))
setPortableAppPath('logs', path.join(startupUserData.path, 'logs'))
setPortableAppPath('crashDumps', path.join(startupUserData.path, 'crashDumps'))
// Local minidumps only (never uploaded); see processDiagnostics.ts.
startLocalCrashDumps()
// Taken before the lines below move this computer's temp folder into the data folder.
const systemTempPath = os.tmpdir()
const portableTempPath = path.join(startupUserData.path, 'runtime', 'temp')
setPortableAppPath('temp', portableTempPath)
process.env.TEMP = portableTempPath
process.env.TMP = portableTempPath
process.env.TMPDIR = portableTempPath

if (startupUserData.source === 'env') {
  console.log(`[App] Using env userData: ${startupUserData.path}`)
} else if (startupUserData.source === 'persisted') {
  console.log(`[App] Using configured userData: ${startupUserData.path}`)
} else if (!app.isPackaged) {
  console.log(`[App] Development userData: ${startupUserData.path}`)
} else {
  console.log(`[App] Production userData: ${startupUserData.path}`)
}

let mainWindow: BrowserWindow | null = null
const launcherSmokeTest = startLauncherSmokeTest({ app })

// One app instance per data folder, on any computer. Two instances would fight over Chromium's
// storage (IndexedDB, Local Storage), config.json, the managed ComfyUI and LLM proxy ports and
// autosave pruning. Asked before `ready`, where Chromium starts writing into the folder, and
// before anything opens a database: opening a WAL database that another computer holds over a
// share can hang the process beyond killing.
// - Electron's single-instance lock, keyed on the userData path set above: a second launch on this
//   computer (a double-click while the app starts, an exe started twice) brings the running window
//   to the front and exits at once. It also refuses when another computer holds the folder.
// - dataFolderLock: tells those two apart, and keeps out other computers in the runs that do not
//   take Electron's lock. Another computer's use is shown to the user before exiting.
// Either way it exits with app.exit, never app.quit: a quit would run the before-quit cleanup
// below on a folder someone else uses, so nothing is registered.
// No Electron lock for the launcher's update smoke test or automated test runs (they share a data
// folder with a running app on purpose), nor for unpackaged runs: an electron-vite dev restart
// kills the main process and starts the next one at once, and that one must never lose the lock
// and end the dev session.
// Known effects: a process started with MAGICPOT_MCP_STDIO_SERVER=1 on a running app's data
// folder now exits at once (it could not work beside it before either), and an app the launcher
// starts while a directly started exe holds the folder on this computer exits early, which the
// launcher counts as a failed launch.
const automatedRun = getAppStartupTestWindowPolicy().automatedRun
const skipSingleInstanceLock = launcherSmokeTest || !app.isPackaged || automatedRun
const dataFolder = launcherSmokeTest
  ? 'open'
  : claimDataFolder(
      startupUserData.path,
      () => skipSingleInstanceLock || app.requestSingleInstanceLock(),
      {
        getWindow: () => mainWindow,
        childProcessIds: () => getActiveSubProcesses().map(({ pid }) => pid),
        automated: automatedRun
      }
    )
const ownsInstance = dataFolder === 'open'
if (dataFolder === 'second-instance') {
  console.log('[App] Another instance is using this data folder: showing it and exiting.')
  app.exit(0)
} else if (dataFolder !== 'open') {
  leaveDataToOtherComputer(dataFolder, {
    automated: automatedRun,
    confirmLaunch: process.env.MAGICPOT_LAUNCH_TOKEN
      ? () => confirmLauncherHealth({ app })
      : undefined,
    standInDirectory: path.join(systemTempPath, 'magicpot-data-in-use')
  })
}

if (ownsInstance && !launcherSmokeTest) {
  initializeMainProcessRuntime(() => mainWindow)
  registerLocalMediaFileIntakeIpc(() => mainWindow)
}

function createWindow(onCreated: (window: BrowserWindow) => void): BrowserWindow {
  const startupPolicy = getAppStartupTestWindowPolicy()
  if (startupPolicy.automatedRun && !startupPolicy.windowMode) {
    throw new Error('Automated startup window policy is incomplete: missing window mode.')
  }

  return createMainWindow(onCreated)
}

async function initializeWindowServices(window: BrowserWindow): Promise<void> {
  // Install before the first await/loadURL; update initialization may outlive ready-to-show.
  const shown = new Promise<void>((resolve) => {
    window.once('ready-to-show', () => setImmediate(resolve))
    window.once('closed', resolve)
  })
  initScreenshotManager(window)
  console.log('[App] 截图管理器已启动')
  startQAppWatcher(window)
  console.log('[App] 快应用目录监视已启动')
  // The next turn runs after MainWindow's show listener (also for hidden test windows).
  const runtimeServicesReady = shown.then(async () => {
    if (!window.isDestroyed()) await afterShow()
  })
  await Promise.all([initializeAppUpdateManager(), runtimeServicesReady])
}

function nextEventTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function confirmHealthyStartup(
  window: BrowserWindow,
  servicesReady: Promise<void>
): Promise<void> {
  if (typeof window.once !== 'function' || typeof window.webContents?.once !== 'function') return

  let failed = false
  let markReady = (): void => undefined
  const rendererReady = new Promise<void>((resolve) => {
    markReady = resolve
  })
  const fail = (): void => {
    failed = true
  }
  const didFailLoad = (_event: unknown, ...args: unknown[]): void => {
    const isMainFrame = args[3]
    if (isMainFrame !== false) fail()
  }

  window.once('ready-to-show', markReady)
  window.webContents.once('did-finish-load', markReady)
  window.once('closed', fail)
  window.webContents.once('render-process-gone', fail)
  window.webContents.once('did-fail-load', didFailLoad)

  try {
    await Promise.all([rendererReady, servicesReady])
    await nextEventTurn()
    if (!failed && !window.isDestroyed()) await confirmLauncherHealth({ app })
  } catch (error) {
    console.error('[App] Startup did not become healthy:', error)
  } finally {
    window.removeListener('closed', fail)
    window.webContents.removeListener('render-process-gone', fail)
    window.webContents.removeListener('did-fail-load', didFailLoad)
  }
}

function openMainWindow(): void {
  let servicesReady: Promise<void> | undefined
  const window = createWindow((createdWindow) => {
    mainWindow = createdWindow
    servicesReady = initializeWindowServices(createdWindow)
    void confirmHealthyStartup(createdWindow, servicesReady)
  })
  mainWindow = window
  if (!servicesReady) {
    servicesReady = initializeWindowServices(window)
    void confirmHealthyStartup(window, servicesReady)
  }
}

if (ownsInstance && !launcherSmokeTest)
  app.whenReady().then(async () => {
    await setupReadyAppRuntime()
    try {
      startProcessDiagnostics({ getMainWindow: () => mainWindow })
    } catch (error) {
      // Diagnostics only: never let them stop the app from starting.
      console.warn('[App] Process diagnostics could not be started', error)
    }

    console.log('[App] 正在准备显示窗口...')
    try {
      await beforeShow()
      console.log('[App] beforeShow 完成')
      openMainWindow()
      const approvalSmokeMarker = process.env['MAGICPOT_APPROVAL_SMOKE_MARKER']?.trim()
      if (approvalSmokeMarker && process.env['MAGICPOT_APPROVAL_SMOKE'] === '1') {
        void ensureRuntimeServices()
          .then(() => import('./magicAgentPlatform2/productionRuntime'))
          .then(({ runMagicAgentApprovalSmoke }) => runMagicAgentApprovalSmoke(approvalSmokeMarker))
          .catch((error) => {
            console.error('MagicAgent approval smoke failed:', error)
            // Keep the smoke-only app alive so the harness can read the durable failure marker.
            // The harness owns shutdown for this explicitly environment-gated path.
          })
      }
      console.log('[App] createWindow 已调用')
    } catch (error) {
      console.error('[App] beforeShow 或 createWindow 出错:', error)
      openMainWindow()
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        openMainWindow()
      }
    })
  })

/** A second launch on this data folder (see ownsInstance) brings the running window forward. */
function showRunningWindow(): void {
  const window = mainWindow
  // Still starting (no window yet, or not shown yet): the window shows itself when it is ready.
  if (!window || window.isDestroyed() || (!window.isVisible() && !window.isMinimized())) {
    return
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.show()
  window.focus()
}

function quitWhenAllWindowsClosed(): void {
  if (process.platform !== 'darwin') {
    app.quit()
  }
}

let allowFinalQuit = false
let updateQuitCleanupPromise: Promise<void> | null = null

async function shutdownProviderDispatchOwner(): Promise<void> {
  await (await import('./llmProxy/providerDispatchOwner')).shutdownProviderDispatchOwner()
}

const KT_UPDATE_SHUTDOWN_TIMEOUT_MS = 10_000

async function stopKtAgentForUpdate(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const stopping = (async () => {
    const { stopKtAgent } = await import('./kt/ktService')
    await stopKtAgent()
  })()
  try {
    await Promise.race([
      stopping,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('KohakuTerrarium shutdown timed out.')),
          KT_UPDATE_SHUTDOWN_TIMEOUT_MS
        )
      })
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function handleBeforeQuit(event: Electron.Event): Promise<void> {
  // Terminal even when confirmation cancels: no old startup lease can become current again.
  startupStorageSnapshot.invalidate()
  if (allowFinalQuit) return

  flushLocalMediaAccessGrants()
  console.log('[App] 应用即将退出...')
  if (isAppUpdateInstallInProgress()) {
    event.preventDefault()
    // The update install closes the app without asking: from here a renderer exit is expected.
    markAppQuitting()
    cancelStartupTasks()
    if (!updateQuitCleanupPromise) {
      cleanupScreenshotManager()
      stopQAppWatcher()
      updateQuitCleanupPromise = shutdownProviderDispatchOwner()
        .catch((error) =>
          console.error(
            '[App] Dispatch ownership shutdown was not confirmed; retained until process exit.',
            error
          )
        )
        .then(async () => {
          try {
            await stopKtAgentForUpdate()
          } catch (error) {
            console.error(
              '[App] KohakuTerrarium shutdown was not confirmed; continuing update install.',
              error
            )
          }
        })
        .then(() => cleanupSubProcesses())
        .finally(() => {
          allowFinalQuit = true
          app.quit()
        })
    }
    await updateQuitCleanupPromise
    return
  }

  event.preventDefault()
  if (!(await winController.confirmAppQuit())) return
  // Confirmed: renderer recovery must not reload the window or raise a dialog during shutdown.
  markAppQuitting()
  cancelStartupTasks()
  cleanupScreenshotManager()
  stopQAppWatcher()
  await shutdownProviderDispatchOwner().catch((error) =>
    console.error(
      '[App] Dispatch ownership shutdown was not confirmed; retained until process exit.',
      error
    )
  )
  await beforeQuit()
  app.exit(0)
}

if (ownsInstance) {
  app.on('second-instance', showRunningWindow)
  app.on('window-all-closed', quitWhenAllWindowsClosed)
  app.on('before-quit', handleBeforeQuit)
}
