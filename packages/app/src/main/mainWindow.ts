import { app, BrowserWindow, ipcMain, nativeImage, screen, shell } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'
// 256 px copy of the 4096 px master logo (scripts/assets/generate-logo-sizes.py):
// the master costs a 64 MB decode per window and per canvas drag without its own icon.
import icon from '../../../runtime-assets/resources/icon-256.png?asset'
import { isDev } from './config/buildEnv'
import { resolveTestArtifactPath } from './testUiPolicy'
import {
  getTestWindowPolicy,
  resolveConfiguredTestWindowPlacement,
  showWindowForTestPolicy
} from './testWindowRuntime'
import { attachRendererDiagnostics } from './rendererDiagnostics'
import { getAuthoritativeMainWindow, winController } from './winControls'
import { attachWindowStatePersistence, readWindowState, type WindowState } from './windowState'
import { normalizeAllowedExternalUrl } from './utils/externalUrl'
import {
  isAllowedSubframeNavigation,
  isTrustedRendererNavigation
} from './utils/rendererNavigation'
import { authorizeScopedLocalMediaPath } from './localMediaAccess'
import { getLocalMediaTempRootPath } from './localMediaAllowedRoots'
import {
  forgetLocalMediaTempRootVerification,
  reverifyLocalMediaTempRoot
} from './localMediaTempRoot'
import { CANVAS_DRAG_TEMP_ROOT_REFUSED, writeCanvasSystemDragFiles } from './canvasSystemDragFiles'
import { installInstalledCatalogReadBinding } from './magicAgentRuntime/installedCatalogReadBinding'
import { installStartupStorageReadBinding } from './storageMetadata/startupStorageReadBinding'
import {
  registerMagicAgentTrustedRouteBinding,
  unregisterMagicAgentTrustedRouteBinding
} from './magicAgentRuntime/trustedRouteBinding'

type CanvasStartSystemDragPayload = {
  files: Array<{
    data: Uint8Array
    fileName: string
  }>
  iconDataUrl?: string
}

const testUiPolicy = getTestWindowPolicy()
let canvasStartSystemDragRegistered = false

/**
 * What the window shows while no page is painted: before the first paint, during a reload and
 * while a dead renderer is being replaced. It is the dark theme's background (renderer/src/theme.ts,
 * the app starts in dark mode), so a renderer death is a short dark frame instead of a white sheet.
 * The light theme choice lives in the renderer's storage and is not known here without a read.
 */
export const MAIN_WINDOW_BACKGROUND_COLOR = '#1a1a1a'

/**
 * Listeners of one event ('render-process-gone', 'destroyed', 'did-start-navigation') that the main
 * window's WebContents holds whatever the app does, rounded up: Electron's own forwarder, renderer
 * diagnostics, the two read admissions, the team-queue owner, the scope bindings (skill, goal,
 * first-run), the send-stage breadcrumbs, the unsaved-changes guard and ONE dispatcher
 * (shared/api/createServer/senderDocumentWatch.ts) for everything that comes and goes with use:
 * every open IPC stream, every pending canvas path read and every Agent thread interaction lease
 * (retained background processes, sub-agent jobs, HTML apps, scope bindings, running requests).
 * Measured in the real app: at most 8 of one event ('destroyed'), unchanged across threads, sends,
 * reloads and 120 IPC streams open at once.
 */
export const MAIN_WINDOW_FIXED_WEB_CONTENTS_LISTENERS = 16
/**
 * Listener limit of the main window's WebContents. The count is constant by construction: nothing
 * adds a listener per request, per stream or per retained entry any more, so there is no allowance
 * for running requests to guess, and a leak (listeners added per reload or per request and never
 * removed) warns as soon as it passes the fixed listeners.
 */
export const MAIN_WINDOW_WEB_CONTENTS_MAX_LISTENERS = MAIN_WINDOW_FIXED_WEB_CONTENTS_LISTENERS

function registerCanvasStartSystemDrag(): void {
  if (canvasStartSystemDragRegistered) {
    return
  }

  ipcMain.handle(
    'canvas:start-system-drag',
    async (event, payload: CanvasStartSystemDragPayload): Promise<{ filePath: string }> => {
      // Outside automated test runs (whose artifacts have their own folder) the files go to
      // main's private temp media folder, verified again right before this write: a folder
      // another user planted or opened is refused and nothing is written.
      const tempRoot = testUiPolicy.automatedRun
        ? join(app.getPath('temp'), 'magicpot-local-media')
        : reverifyLocalMediaTempRoot(getLocalMediaTempRootPath())
      let filePaths: string[]
      try {
        filePaths = writeCanvasSystemDragFiles(
          payload.files,
          tempRoot &&
            resolveTestArtifactPath({
              desktopPath: app.getPath('desktop'),
              tempPath: tempRoot,
              policy: testUiPolicy,
              segments: ['drag']
            })
        )
      } catch (error) {
        // Verified again at the next use; the error carries no path.
        forgetLocalMediaTempRootVerification()
        const code = (error as NodeJS.ErrnoException)?.code
        console.warn('[MainWindow] Canvas drag-out files not written:', code || 'refused')
        throw new Error(
          (error as Error)?.message === CANVAS_DRAG_TEMP_ROOT_REFUSED
            ? CANVAS_DRAG_TEMP_ROOT_REFUSED
            : 'CANVAS_DRAG_WRITE_FAILED'
        )
      }
      filePaths.forEach((fullPath) => authorizeScopedLocalMediaPath(fullPath))

      const dragIcon =
        payload.iconDataUrl && payload.iconDataUrl.startsWith('data:')
          ? nativeImage.createFromDataURL(payload.iconDataUrl)
          : nativeImage.createFromPath(icon)

      event.sender.startDrag({
        file: filePaths[0],
        files: filePaths,
        icon: dragIcon.isEmpty() ? nativeImage.createFromPath(icon) : dragIcon
      })

      return { filePath: filePaths[0] }
    }
  )

  canvasStartSystemDragRegistered = true
}

function resolveInitialWindowState(statePath: string): {
  state: WindowState
  hasSavedState: boolean
} {
  const { state, hasSavedState } = readWindowState(statePath)

  if (state.x === undefined || state.y === undefined) {
    const primaryDisplay = screen.getPrimaryDisplay()
    const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize
    state.x = Math.max(0, Math.floor((screenWidth - state.width) / 2))
    state.y = Math.max(0, screenHeight - state.height)
  }

  const testWindowPlacement = resolveConfiguredTestWindowPlacement(state.width, state.height)
  if (testWindowPlacement) {
    state.x = testWindowPlacement.x
    state.y = testWindowPlacement.y
  }

  return { state, hasSavedState }
}

/**
 * The app's page: the dev server URL in development, else the packaged renderer's index file.
 * Navigation and the session permission policy (appRuntime.ts) trust only this page.
 */
export function resolveMainWindowRendererUrl(): string {
  if (isDev() && process.env['ELECTRON_RENDERER_URL']) {
    return process.env['ELECTRON_RENDERER_URL']
  }
  return pathToFileURL(join(__dirname, '../renderer/index.html')).toString()
}

function loadWindowContent(window: BrowserWindow, rendererUrl: string): void {
  window.loadURL(rendererUrl)
}

export function createMainWindow(onCreated?: (window: BrowserWindow) => void): BrowserWindow {
  registerCanvasStartSystemDrag()

  const statePath = join(app.getPath('userData'), 'window-state.json')
  const { state, hasSavedState } = resolveInitialWindowState(statePath)

  const mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    show: false,
    backgroundColor: MAIN_WINDOW_BACKGROUND_COLOR,
    focusable: !testUiPolicy.noFocus,
    skipTaskbar: testUiPolicy.suppressTaskbar,
    autoHideMenuBar: true,
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: false,
      backgroundThrottling: !testUiPolicy.hideWindow,
      devTools: !app.isPackaged
    }
  })

  // The fixed listeners; running requests add none (see MAIN_WINDOW_WEB_CONTENTS_MAX_LISTENERS).
  mainWindow.webContents.setMaxListeners(MAIN_WINDOW_WEB_CONTENTS_MAX_LISTENERS)

  const trustedRendererUrl = resolveMainWindowRendererUrl()
  const disposeCatalogBinding = installInstalledCatalogReadBinding(
    mainWindow,
    trustedRendererUrl,
    () => winController.getMainWindow()
  )
  let disposeStorageBinding: (() => void) | undefined
  try {
    disposeStorageBinding = installStartupStorageReadBinding(
      mainWindow,
      trustedRendererUrl,
      getAuthoritativeMainWindow
    )
    onCreated?.(mainWindow)
    ;(mainWindow as BrowserWindow & { [key: symbol]: boolean | undefined })[
      Symbol.for('magicpot.testWindowRuntime.skipTaskbar')
    ] = testUiPolicy.suppressTaskbar ? true : undefined

    attachWindowStatePersistence(mainWindow, statePath)
    winController.registerWindow(mainWindow)
    const senderId = mainWindow.webContents.id
    registerMagicAgentTrustedRouteBinding(senderId, undefined, {
      trustedUrl: trustedRendererUrl,
      trustedWebContents: mainWindow.webContents
    })
    mainWindow.on('closed', () => {
      try {
        disposeStorageBinding?.()
      } finally {
        try {
          disposeCatalogBinding()
        } finally {
          unregisterMagicAgentTrustedRouteBinding(senderId)
        }
      }
    })

    mainWindow.on('ready-to-show', () => {
      if (!testUiPolicy.suppressTaskbar && hasSavedState && state.isMaximized) {
        mainWindow.maximize()
      }
      if (!testUiPolicy.hideWindow) {
        showWindowForTestPolicy(mainWindow)
      }
    })

    mainWindow.webContents.on('will-navigate', (event, url) => {
      if (isTrustedRendererNavigation(url, trustedRendererUrl)) {
        return
      }

      event.preventDefault()
      console.warn('[App] blocked untrusted renderer navigation:', url)
    })

    // Frames (the canvas's ComfyUI page and what it embeds) may load web pages and inline
    // documents only: never a local file, local-media: or a protocol the operating system opens
    // (search-ms:, ms-*:). The main frame is will-navigate's.
    mainWindow.webContents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame || isAllowedSubframeNavigation(details.url)) {
        return
      }

      details.preventDefault()
      console.warn('[App] blocked frame navigation:', details.url.slice(0, 300))
    })

    mainWindow.webContents.setWindowOpenHandler((details) => {
      try {
        shell.openExternal(normalizeAllowedExternalUrl(details.url))
      } catch (error) {
        console.warn('[App] blocked unsafe external URL:', details.url, error)
      }
      return { action: 'deny' }
    })

    attachRendererDiagnostics(mainWindow)
    loadWindowContent(mainWindow, trustedRendererUrl)

    return mainWindow
  } catch (error) {
    try {
      disposeStorageBinding?.()
    } catch {
      /* Never skip the other independent owner. */
    }
    try {
      disposeCatalogBinding()
    } catch {
      /* Preserve the original setup failure, never repair authority here. */
    }
    throw error
  }
}
