import { app, BrowserWindow, Menu, net, protocol, session } from 'electron'
import { electronApp } from '@electron-toolkit/utils'
import { getTestWindowPolicy } from './testWindowRuntime'
import path from 'node:path'
import { type TestUiPolicy } from './testUiPolicy'
import { normalizeLocalFilePath, toFileUrl } from './utils/localFileUrl'
import {
  hasLocalMediaTraversal,
  initializeLocalMediaAccess,
  setLocalMediaGrantExcludedFolders
} from './localMediaAccess'
import { getLocalMediaAllowedRoots } from './localMediaAllowedRoots'
import { checkRendererLocalPath } from './rendererLocalPathAccess'
import { createLocalFileResponse, needsNodeFileResponse } from './localMediaFileResponse'
import {
  flushReportBundleRegistry,
  initializeReportBundleRegistry
} from './reportBundles/reportBundleRegistry'
import { resolveMainWindowRendererUrl } from './mainWindow'
import {
  KT_PANEL_PRIVILEGES,
  KT_PANEL_SCHEME,
  registerKtPanelProtocol
} from './ktPanel/panelProtocol'
import {
  installSessionPermissionPolicy,
  resolveConfiguredComfyOrigin
} from './sessionPermissionPolicy'

const silentErrorCodes = [
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ECONNREFUSED'
]
const blockedDomains = ['*://*.xgoi.cc/*', '*://xgoi.cc/*']
const allowedLocalMediaMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

export function getAppStartupTestWindowPolicy(): TestUiPolicy {
  return getTestWindowPolicy()
}

function createQuitHandler(signal: 'SIGINT' | 'SIGTERM') {
  return () => {
    console.log(`[App] 收到 ${signal} 信号`)
    app.quit()
  }
}

function logSilentNetworkError(error: NodeJS.ErrnoException | null | undefined): boolean {
  if (!error?.code || !silentErrorCodes.includes(error.code)) {
    return false
  }

  console.warn(`[App] 网络错误（已静默处理）: ${error.code}`)
  return true
}

function registerWebContentsPolicies(getMainWindow: () => BrowserWindow | null): void {
  app.on('web-contents-created', (_event, webContents) => {
    if (app.isPackaged) {
      webContents.on('devtools-opened', () => {
        webContents.closeDevTools()
      })
      webContents.on('context-menu', (event) => {
        event.preventDefault()
      })
    }

    webContents.on('before-input-event', (event, input) => {
      if (app.isPackaged && input.type === 'keyDown') {
        const isDevToolsShortcut =
          input.key === 'F12' ||
          (input.control && input.shift && ['i', 'c', 'j'].includes(input.key.toLowerCase()))
        if (isDevToolsShortcut) {
          event.preventDefault()
          return
        }
      }

      if (
        input.type === 'keyDown' &&
        (input.control || input.meta) &&
        input.key.toLowerCase() === 'w'
      ) {
        event.preventDefault()
        const mainWindow = getMainWindow()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app:close-tab')
        }
      }

      if (
        input.type === 'keyDown' &&
        (input.control || input.meta) &&
        input.key.toLowerCase() === 's'
      ) {
        // A framed page (the ComfyUI web view on the canvas) keeps its own Ctrl+S, which saves
        // the workflow there. The app's own pages never get it.
        const focusedFrame = webContents.focusedFrame
        if (focusedFrame && focusedFrame !== webContents.mainFrame) {
          return
        }
        event.preventDefault()
      }
    })
  })
}

function registerProcessErrorHandlers(): void {
  process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
    if (logSilentNetworkError(error)) {
      return
    }
    console.error('[App] 未捕获异常:', error)
  })

  process.on('unhandledRejection', (reason: unknown) => {
    const error = reason as NodeJS.ErrnoException | null | undefined
    if (logSilentNetworkError(error)) {
      return
    }
    console.error('[App] 未处理的 Promise 拒绝:', reason)
  })
}

function registerLocalMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'local-media',
      privileges: {
        standard: true,
        secure: true,
        corsEnabled: true,
        supportFetchAPI: true,
        stream: true
      }
    },
    {
      scheme: KT_PANEL_SCHEME,
      privileges: KT_PANEL_PRIVILEGES
    }
  ])
}

function resolveLocalMediaCorsOrigin(request?: Request): string | null {
  const origin = request?.headers.get('Origin')
  if (!origin) {
    return null
  }
  if (origin === 'null') {
    return origin
  }

  try {
    const parsed = new URL(origin)
    if (parsed.protocol === 'file:') {
      return origin
    }
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return origin
    }
  } catch {
    return null
  }

  return null
}

export function withLocalMediaCorsHeaders(response: Response, request?: Request): Response {
  const headers = new Headers(response.headers)
  const allowedOrigin = resolveLocalMediaCorsOrigin(request)
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin)
    headers.set('Vary', 'Origin')
  } else {
    headers.delete('Access-Control-Allow-Origin')
  }
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
  headers.set('Access-Control-Allow-Headers', 'Range, Content-Type')
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin')

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

async function handleLocalMediaRequest(request: Request): Promise<Response> {
  try {
    if (!allowedLocalMediaMethods.has(request.method.toUpperCase())) {
      return withLocalMediaCorsHeaders(new Response('Method not allowed', { status: 405 }), request)
    }
    if (request.method === 'OPTIONS') {
      return withLocalMediaCorsHeaders(new Response(null, { status: 204 }), request)
    }

    if (hasLocalMediaTraversal(request.url)) {
      return withLocalMediaCorsHeaders(new Response('Forbidden', { status: 403 }), request)
    }

    // The page names this path: realpath runs on the threadpool, never on main's event loop
    // (a file on a mapped drive whose share stopped answering must not block main). Not under
    // the renderer path gate (a board loads every image through here) but under the per-image
    // breaker and the import-source deadline: a root that stopped answering gets no more of
    // the threadpool, and its images answer 503 at once instead of waiting.
    const decision = await checkRendererLocalPath(
      normalizeLocalFilePath(request.url),
      getLocalMediaAllowedRoots(),
      { gate: null }
    )
    const localPath = decision.canonicalPath
    if (!localPath) {
      return decision.reason === 'unavailable'
        ? withLocalMediaCorsHeaders(new Response('Unavailable', { status: 503 }), request)
        : withLocalMediaCorsHeaders(new Response('Forbidden', { status: 403 }), request)
    }

    // Chromium cannot open a Windows path near MAX_PATH (deep chat media); read those here.
    if (needsNodeFileResponse(localPath)) {
      return withLocalMediaCorsHeaders(await createLocalFileResponse(localPath, request), request)
    }
    const fileUrl = toFileUrl(localPath)
    return withLocalMediaCorsHeaders(await net.fetch(fileUrl), request)
  } catch (error) {
    console.error('[App] local-media: 处理失败:', error)
    return withLocalMediaCorsHeaders(new Response('Internal error', { status: 500 }), request)
  }
}

function configureDefaultSession(): void {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: blockedDomains },
    (details, callback) => {
      console.log(`[App] 已拦截访问 ${details.url}`)
      callback({ cancel: true })
    }
  )
  // Without handlers Electron grants every permission, to the canvas's ComfyUI frame too: the
  // app's page keeps them, ComfyUI gets what its page uses, the rest is denied (see the module).
  installSessionPermissionPolicy(session.defaultSession, () => ({
    trustedRendererUrl: resolveMainWindowRendererUrl(),
    comfyOrigin: resolveConfiguredComfyOrigin(),
    allowDevTools: !app.isPackaged
  }))
}

export function initializeMainProcessRuntime(getMainWindow: () => BrowserWindow | null): void {
  app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled')
  // A frame of another origin cannot take the focus by itself, so that an app in the
  // KohakuTerrarium panel cannot pass for one the user clicked. A frame that may says so with
  // `allow`. Chromium has not switched this on for everyone, so its name may change.
  app.commandLine.appendSwitch('enable-blink-features', 'BlockingFocusWithoutUserActivation')
  // No name is resolved ahead of its use: with `<link rel="dns-prefetch">` an app in the panel
  // could carry what it knows out in a host name, past every content security policy.
  // `preconnect` sends nothing only because nothing here listens to the session's `preconnect`
  // event; a listener that connects would open this way out again.
  app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false')
  if (/^(1|true|yes)$/i.test(`${process.env.MAGICPOT_REAL_BOARD_SOFTWARE_GL || ''}`.trim())) {
    app.commandLine.appendSwitch('disable-gpu')
    app.commandLine.appendSwitch('disable-gpu-compositing')
  }
  app.commandLine.appendSwitch('disable-site-isolation-trials')

  registerProcessErrorHandlers()
  registerLocalMediaScheme()
  registerWebContentsPolicies(getMainWindow)
}

export async function setupReadyAppRuntime(): Promise<void> {
  initializeLocalMediaAccess(path.join(app.getPath('userData'), 'local-media-grants.json'))
  // A folder the user granted that holds the app's data (their home folder) never serves its
  // config, grants, chats or Chromium profile: only its media folders are served, as roots.
  setLocalMediaGrantExcludedFolders([app.getPath('userData')])
  initializeReportBundleRegistry({ userDataDir: app.getPath('userData') })
  app.on('will-quit', flushReportBundleRegistry)
  registerKtPanelProtocol()
  protocol.handle('local-media', handleLocalMediaRequest)
  console.log('[App] local-media:// 和 kt-panel:// 协议已注册')

  Menu.setApplicationMenu(null)
  electronApp.setAppUserModelId('com.electron')

  process.on('SIGINT', createQuitHandler('SIGINT'))
  process.on('SIGTERM', createQuitHandler('SIGTERM'))

  configureDefaultSession()
}
