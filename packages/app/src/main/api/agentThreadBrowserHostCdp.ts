/**
 * B6b-2a child host CDP integration: Electron debugger transport, rendererReady and
 * single-page open flow. Uses only injected structural Electron interfaces.
 */
import { DriverError, DriverTimeoutError } from './agentThreadBrowserErrors'
import { BrowserCdpPage } from './agentThreadBrowserCdpPage'
import {
  BrowserCdpAbortedError,
  BrowserCdpSession,
  BrowserCdpTimeoutError,
  type CdpMessage,
  type CdpTransport
} from './agentThreadBrowserCdpSession'
import type { BrowserHostSession } from './agentThreadBrowserHost'
import {
  createCloseTabPort,
  createElectronCapturePort,
  createNativeImageCodec,
  type HostCaptureWebContents,
  type HostCloseWebContents,
  type HostNativeImageFactory
} from './agentThreadBrowserHostPorts'

export type BrowserHostDebuggerMessageListener = (
  method: string,
  params: unknown,
  sessionId: string
) => void

export type BrowserHostDebuggerDetachListener = (reason: string) => void

export type BrowserHostDebugger = {
  attach(protocolVersion: string): void
  detach(): void
  sendCommand(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown>
  onMessage(listener: BrowserHostDebuggerMessageListener): () => void
  onDetach(listener: BrowserHostDebuggerDetachListener): () => void
}

export type BrowserHostRendererWindow = {
  isVisible(): boolean
  isFocused(): boolean
  destroy(): void
}

export type HostReferrerPolicy =
  | 'default'
  | 'unsafe-url'
  | 'no-referrer-when-downgrade'
  | 'no-referrer'
  | 'origin'
  | 'strict-origin-when-cross-origin'
  | 'same-origin'
  | 'strict-origin'

export type HostLoadUrlOptions = {
  httpReferrer?: { url: string; policy: HostReferrerPolicy }
  extraHeaders?: string
  postData?: { type: 'rawData'; bytes: Buffer }[]
}

export type BrowserHostRendererWebContents = {
  loadURL(url: string, options?: HostLoadUrlOptions): Promise<void>
  getURL(): string
  getOSProcessId(): number
  onDomReady(listener: () => void): () => void
  onDidFinishLoad(listener: () => void): () => void
  onDidFailLoad(
    listener: (
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean
    ) => void
  ): () => void
  onRenderProcessGone(listener: (details: unknown) => void): () => void
  onDestroyed(listener: () => void): () => void
}

export type BrowserHostCdpWebContents = BrowserHostRendererWebContents &
  HostCaptureWebContents &
  HostCloseWebContents & {
    readonly id: number
    readonly debugger: BrowserHostDebugger
  }

export type BrowserHostWindowOptions = {
  show: false
  frame: true
  focusable: false
  skipTaskbar: true
  fullscreenable: false
  useContentSize: true
  width: number
  height: number
  webPreferences: {
    sandbox: true
    contextIsolation: true
    nodeIntegration: false
    nodeIntegrationInWorker: false
    nodeIntegrationInSubFrames: false
    webSecurity: true
    allowRunningInsecureContent: false
    webviewTag: false
    plugins: false
    devTools: false
    disableDialogs: true
    safeDialogs: true
    backgroundThrottling: false
    spellcheck: false
  }
}

export type BrowserHostCdpWindow = {
  window: BrowserHostRendererWindow
  webContents: BrowserHostCdpWebContents
}

export type BrowserHostWindowFactory = (options: BrowserHostWindowOptions) => BrowserHostCdpWindow

export type ElectronDebuggerTransport = CdpTransport & {
  onDetach(listener: BrowserHostDebuggerDetachListener): () => void
}

const isPlainParams = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function createElectronDebuggerTransport(
  dbg: BrowserHostDebugger
): ElectronDebuggerTransport {
  return {
    send(method, params, sessionId) {
      return dbg.sendCommand(method, params, sessionId)
    },
    subscribe(listener) {
      return dbg.onMessage((method, params, sessionId) => {
        if (typeof method !== 'string' || method.length === 0) return
        const safeParams = isPlainParams(params) ? params : undefined
        const message: CdpMessage = {
          method,
          ...(safeParams === undefined ? {} : { params: safeParams }),
          ...(sessionId === '' || sessionId === undefined ? {} : { sessionId })
        }
        listener(message)
      })
    },
    onDetach(listener) {
      return dbg.onDetach(listener)
    }
  }
}

export type RendererReadyOptions = {
  signal?: AbortSignal
  timeoutMs?: number
}

const rendererFailed = (): DriverError => new DriverError('the call failed')

export function rendererReady(
  win: BrowserHostRendererWindow,
  wc: BrowserHostRendererWebContents,
  options: RendererReadyOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 6000
  const signal = options.signal
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let loadSettled = false
    let domReadySeen = false
    let didFinishSeen = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsubs: Array<() => void> = []
    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      for (const unsub of unsubs.splice(0)) unsub()
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: DriverError): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const maybeReady = (): void => {
      if (settled || !loadSettled || !domReadySeen || !didFinishSeen) return
      let url: string
      let visible: boolean
      let focused: boolean
      let pid: number
      try {
        url = wc.getURL()
        visible = win.isVisible()
        focused = win.isFocused()
        pid = wc.getOSProcessId()
      } catch {
        return fail(rendererFailed())
      }
      if (url !== 'about:blank' || visible || focused) return fail(rendererFailed())
      if (!Number.isInteger(pid) || pid <= 0) return fail(rendererFailed())
      if (signal?.aborted) return fail(new DriverError('the call was cancelled'))
      settled = true
      cleanup()
      resolve()
    }
    const onAbort = (): void => {
      fail(new DriverError('the call was cancelled'))
    }
    if (signal?.aborted) {
      fail(new DriverError('the call was cancelled'))
      return
    }
    const remaining = Math.max(1, timeoutMs)
    timer = setTimeout(() => fail(new DriverTimeoutError('timed out')), remaining)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      unsubs.push(
        wc.onDomReady(() => {
          domReadySeen = true
          maybeReady()
        })
      )
      unsubs.push(
        wc.onDidFinishLoad(() => {
          didFinishSeen = true
          maybeReady()
        })
      )
      unsubs.push(
        wc.onDidFailLoad((_code, _description, _url, isMainFrame) => {
          if (isMainFrame === false) return
          fail(rendererFailed())
        })
      )
      unsubs.push(wc.onRenderProcessGone(() => fail(rendererFailed())))
      unsubs.push(wc.onDestroyed(() => fail(rendererFailed())))
    } catch {
      fail(rendererFailed())
      return
    }
    try {
      if (win.isVisible() || win.isFocused()) {
        fail(rendererFailed())
        return
      }
    } catch {
      fail(rendererFailed())
      return
    }
    let loading: Promise<void>
    try {
      loading = Promise.resolve(wc.loadURL('about:blank'))
    } catch {
      fail(rendererFailed())
      return
    }
    loading.then(
      () => {
        loadSettled = true
        maybeReady()
      },
      () => fail(rendererFailed())
    )
  })
}

export type OpenHostPageOptions = {
  viewport: { width: number; height: number }
  signal?: AbortSignal
  timeoutMs: number
  createWindow: BrowserHostWindowFactory
  nativeImage: HostNativeImageFactory
}

export type OpenedHostPage = {
  window: BrowserHostRendererWindow
  webContents: BrowserHostCdpWebContents
  cdpSession: BrowserCdpSession
  page: BrowserCdpPage
}

export async function openHostPage(options: OpenHostPageOptions): Promise<OpenedHostPage> {
  const { viewport, signal, createWindow, nativeImage } = options
  const deadline = Date.now() + Math.max(1, options.timeoutMs)
  const remaining = (): number => deadline - Date.now()
  const check = (): void => {
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    if (remaining() <= 0) throw new DriverTimeoutError('timed out')
  }
  let window: BrowserHostRendererWindow | null = null
  let webContents: BrowserHostCdpWebContents | null = null
  let cdpSession: BrowserCdpSession | null = null
  let attached = false
  try {
    check()
    const bundle = createWindow({
      show: false,
      frame: true,
      focusable: false,
      skipTaskbar: true,
      fullscreenable: false,
      useContentSize: true,
      width: viewport.width,
      height: viewport.height,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        plugins: false,
        devTools: false,
        disableDialogs: true,
        safeDialogs: true,
        backgroundThrottling: false,
        spellcheck: false
      }
    })
    window = bundle.window
    webContents = bundle.webContents
    await rendererReady(window, webContents, {
      signal,
      timeoutMs: Math.min(6000, Math.max(1, remaining()))
    })
    check()
    webContents.debugger.attach('1.3')
    attached = true
    cdpSession = new BrowserCdpSession({
      transport: createElectronDebuggerTransport(webContents.debugger)
    })
    await cdpSession.start({ signal, timeoutMs: Math.max(1, remaining()) })
    check()
    const override = {
      mobile: false,
      width: viewport.width,
      height: viewport.height,
      screenWidth: viewport.width,
      screenHeight: viewport.height,
      deviceScaleFactor: 1,
      screenOrientation: { angle: 0, type: 'landscapePrimary' }
    }
    await cdpSession.send('Emulation.setDeviceMetricsOverride', override, {
      signal,
      timeoutMs: Math.max(1, remaining())
    })
    check()
    const page = new BrowserCdpPage(cdpSession, {
      viewportSize: viewport,
      deviceMetricsOverride: override,
      capturePage: createElectronCapturePort(webContents),
      imageCodec: createNativeImageCodec(nativeImage),
      closeTab: createCloseTabPort({ webContents, window })
    })
    return { window, webContents, cdpSession, page }
  } catch (error) {
    if (cdpSession !== null) {
      try {
        cdpSession.dispose()
      } catch {
        /* ignore cleanup errors */
      }
    }
    if (attached && webContents !== null) {
      try {
        webContents.debugger.detach()
      } catch {
        /* ignore cleanup errors */
      }
    }
    if (window !== null) {
      try {
        window.destroy()
      } catch {
        /* ignore cleanup errors */
      }
    }
    if (signal?.aborted || error instanceof BrowserCdpAbortedError) {
      throw new DriverError('the call was cancelled')
    }
    if (error instanceof BrowserCdpTimeoutError) {
      throw new DriverTimeoutError('timed out')
    }
    throw error
  }
}

export type HostGuardWindow = {
  hide(): void
  blur(): void
  setFullScreen(flag: boolean): void
  onShow(listener: () => void): void
  onFocus(listener: () => void): void
  onEnterFullScreen(listener: () => void): void
  onEnterHtmlFullScreen(listener: () => void): void
}

export function installHostWindowGuards(win: HostGuardWindow): void {
  win.onShow(() => {
    try {
      win.hide()
    } catch {
      /* window may already be destroyed */
    }
  })
  win.onFocus(() => {
    try {
      win.blur()
    } catch {
      /* window may already be destroyed */
    }
  })
  win.onEnterFullScreen(() => {
    try {
      win.setFullScreen(false)
    } catch {
      /* window may already be destroyed */
    }
  })
  win.onEnterHtmlFullScreen(() => {
    try {
      win.setFullScreen(false)
    } catch {
      /* window may already be destroyed */
    }
  })
}
