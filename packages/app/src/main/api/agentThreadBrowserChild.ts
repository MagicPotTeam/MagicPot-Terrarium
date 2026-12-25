/**
 * Early dedicated runtime for the isolated browser child process (B4a skeleton).
 *
 * Selected by the early bootstrap branch (`--magicpot-isolated-browser-child`) before the normal
 * application initializes; it sets its own profile and Chromium safety switches, connects to the
 * launcher-owned named pipe through the binary RPC client (`PipeClient`), registers only `ping`
 * as a temporary method, and exits when the pipe disconnects. B5 adds CDP; B6b adds real methods.
 *
 * This module must NOT import Electron BrowserWindow, CDP or any aria/snapshot module.
 */
import { lstatSync, mkdirSync } from 'node:fs'
import { realPathSync } from '../utils/realPath'
import path from 'node:path'
import {
  app,
  BrowserWindow,
  nativeImage,
  session,
  type App,
  type Debugger,
  type Event as ElectronEvent,
  type Session,
  type DownloadItem,
  type WebContents
} from 'electron'
import {
  BROWSER_HOST_PARTITION,
  createBrowserHost,
  type BrowserHost,
  type BrowserHostApp,
  type BrowserHostDownloadItem,
  type BrowserHostSession,
  type BrowserHostWebContents
} from './agentThreadBrowserHost'
import {
  installHostWindowGuards,
  openHostPage,
  type BrowserHostCdpWebContents,
  type HostGuardWindow,
  BrowserHostDebugger,
  BrowserHostWindowFactory,
  BrowserHostWindowOptions
} from './agentThreadBrowserHostCdp'
import type { HostPageOpener, HostPagesNotify } from './agentThreadBrowserHostPages'
import type { PipeSocketLike } from './agentThreadBrowserPipeCodec'
import {
  BrowserPipeClient,
  type PipeClientDisconnectReason,
  type PipeHandlerResult,
  type PipeRequestHandler
} from './agentThreadBrowserPipeClient'
import { BROWSER_RPC_MAX_MESSAGE_BYTES, BROWSER_RPC_METHOD_LIMITS } from './agentThreadBrowserRpc'

export const BROWSER_CHILD_FLAG = '--magicpot-isolated-browser-child'
export const BROWSER_CHILD_PIPE_PREFIX = String.raw`\\.\pipe\magicpot-browser-`
export const BROWSER_CHILD_PIPE_SUFFIX = /^[a-f0-9]{32}$/
export const BROWSER_CHILD_NONCE_PATTERN = /^[a-f0-9]{64}$/
export const BROWSER_CHILD_MAX_NOTIFICATION_BYTES = 8 * 1024 * 1024
const BROWSER_CHILD_MAX_NOTIFICATION_QUEUE_COUNT = 4096
const BROWSER_CHILD_MAX_NOTIFICATION_QUEUE_BYTES = 64 * 1024 * 1024
const BROWSER_CHILD_MAX_OUTBOUND_QUEUE_BYTES = 2 * BROWSER_RPC_MAX_MESSAGE_BYTES + 16 * 1024 * 1024

const CONNECT_TIMEOUT_MS = 15000

export type BrowserChildPipe = {
  readonly writableLength?: number
  write(chunk: Buffer | string): unknown
  destroy(): void
  on(event: 'connect' | 'end' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown
}

export type BrowserChildApp = {
  isReady(): boolean
  setPath(name: string, value: string): void
  commandLine: { appendSwitch(name: string, value?: string): void }
  disableHardwareAcceleration(): void
  exit(code: number): void
}

export type BrowserChildProcessLike = Readonly<{
  on(event: 'uncaughtException' | 'unhandledRejection', listener: () => void): unknown
}>

export type BrowserChildRuntimeDeps = Readonly<{
  app?: BrowserChildApp
  processLike?: BrowserChildProcessLike
  hostApp?: BrowserHostApp
  openPage?: HostPageOpener
  fromPartition?: (partition: string) => BrowserHostSession
  connect?: (pipe: string) => BrowserChildPipe
  env?: NodeJS.ProcessEnv
  argv?: readonly string[]
  lstatSync?: typeof lstatSync
  realpathSync?: (root: string) => string
  mkdirSync?: typeof mkdirSync
  setTimeout?: typeof setTimeout
  clearTimeout?: typeof clearTimeout
}>

let activeRuntime = false

/**
 * Start the browser child handshake runtime. Throws on invalid launch contract (bootstrap then
 * calls app.exit(1)); a second concurrent start throws before touching the pipe or profile.
 */
const adaptElectronDebugger = (real: Debugger): BrowserHostDebugger => ({
  attach: (protocolVersion) => real.attach(protocolVersion),
  detach: () => real.detach(),
  sendCommand: (method, params, sessionId) => real.sendCommand(method, params, sessionId),
  onMessage: (listener) => {
    const handler = (
      _event: ElectronEvent,
      method: string,
      params: unknown,
      sessionId: string
    ): void => {
      listener(method, params, sessionId)
    }
    real.on('message', handler)
    return () => real.removeListener('message', handler)
  },
  onDetach: (listener) => {
    const handler = (_event: ElectronEvent, reason: string): void => listener(reason)
    real.on('detach', handler)
    return () => real.removeListener('detach', handler)
  }
})

const adaptElectronWindow = (
  real: BrowserWindow
): { window: BrowserWindow; webContents: BrowserHostCdpWebContents } => {
  const wc = real.webContents
  return {
    window: real,
    webContents: {
      id: wc.id,
      debugger: adaptElectronDebugger(wc.debugger),
      loadURL: (url, options) => wc.loadURL(url, options),
      getURL: () => wc.getURL(),
      getOSProcessId: () => wc.getOSProcessId(),
      onDomReady: (listener) => {
        const handler = (): void => listener()
        wc.on('dom-ready', handler)
        return () => wc.removeListener('dom-ready', handler)
      },
      onDidFinishLoad: (listener) => {
        const handler = (): void => listener()
        wc.on('did-finish-load', handler)
        return () => wc.removeListener('did-finish-load', handler)
      },
      onDidFailLoad: (listener) => {
        const handler = (
          _event: ElectronEvent,
          errorCode: number,
          errorDescription: string,
          validatedURL: string,
          isMainFrame: boolean
        ): void => listener(errorCode, errorDescription, validatedURL, isMainFrame)
        wc.on('did-fail-load', handler)
        return () => wc.removeListener('did-fail-load', handler)
      },
      onRenderProcessGone: (listener) => {
        const handler = (_event: ElectronEvent, details: unknown): void => listener(details)
        wc.on('render-process-gone', handler)
        return () => wc.removeListener('render-process-gone', handler)
      },
      capturePage: (rect, options) => wc.capturePage(rect, options),
      isDestroyed: () => wc.isDestroyed(),
      close: (options) => wc.close(options),
      on: (_event, listener) => wc.on('destroyed', listener),
      removeListener: (_event, listener) => wc.removeListener('destroyed', listener),
      onDestroyed: (listener) => {
        const handler = (): void => listener()
        wc.on('destroyed', handler)
        return () => wc.removeListener('destroyed', handler)
      }
    }
  }
}

const adaptElectronGuardWindow = (real: BrowserWindow): HostGuardWindow => ({
  hide: () => real.hide(),
  blur: () => real.blur(),
  setFullScreen: (flag) => real.setFullScreen(flag),
  onShow: (listener) => {
    real.on('show', () => listener())
  },
  onFocus: (listener) => {
    real.on('focus', () => listener())
  },
  onEnterFullScreen: (listener) => {
    real.on('enter-full-screen', () => listener())
  },
  onEnterHtmlFullScreen: (listener) => {
    real.on('enter-html-full-screen', () => listener())
  }
})

const createElectronHostWindow: BrowserHostWindowFactory = (options: BrowserHostWindowOptions) => {
  const real = new BrowserWindow({
    ...options,
    webPreferences: {
      ...options.webPreferences,
      session: session.fromPartition(BROWSER_HOST_PARTITION)
    }
  })
  installHostWindowGuards(adaptElectronGuardWindow(real))
  return adaptElectronWindow(real)
}

const adaptElectronWebContents = (real: WebContents): BrowserHostWebContents => ({
  id: real.id,
  setWebRTCIPHandlingPolicy: (policy) => real.setWebRTCIPHandlingPolicy(policy),
  setWindowOpenHandler: (handler) => real.setWindowOpenHandler(handler),
  onWillAttachWebview: (listener) => real.on('will-attach-webview', (event) => listener(event)),
  onWillPreventUnload: (listener) => real.on('will-prevent-unload', (event) => listener(event)),
  onSelectBluetoothDevice: (listener) =>
    real.on('select-bluetooth-device', (event, devices, callback) =>
      listener(event, devices, callback)
    )
})

const adaptElectronApp = (real: App): BrowserHostApp => ({
  appendSwitch: (name, value) =>
    value === undefined
      ? real.commandLine.appendSwitch(name)
      : real.commandLine.appendSwitch(name, value),
  onWebContentsCreated: (listener) =>
    real.on('web-contents-created', (_event, webContents) =>
      listener(adaptElectronWebContents(webContents))
    ),
  onWindowAllClosed: (listener) => real.on('window-all-closed', listener),
  getAppMetrics: () => real.getAppMetrics(),
  whenReady: () => real.whenReady()
})

const adaptElectronDownloadItem = (item: DownloadItem): BrowserHostDownloadItem => ({
  setSavePath: (filePath) => item.setSavePath(filePath),
  getReceivedBytes: () => item.getReceivedBytes(),
  getTotalBytes: () => item.getTotalBytes(),
  getFilename: () => item.getFilename(),
  getURL: () => item.getURL(),
  cancel: () => item.cancel(),
  onUpdated: (listener) => item.on('updated', (_event, state) => listener(state)),
  onceDone: (listener) => item.once('done', (_event, state) => listener(state))
})

const adaptElectronSession = (real: Session): BrowserHostSession => ({
  getCookies: () => real.cookies.get({}),
  onWillDownload: (listener) =>
    real.on('will-download', (event, item, webContents) =>
      listener(event, adaptElectronDownloadItem(item), { id: webContents.id })
    ),
  setProxy: (config) => real.setProxy(config),
  setPermissionRequestHandler: (handler) =>
    real.setPermissionRequestHandler((webContents, permission, callback) =>
      handler(webContents, permission, callback)
    ),
  setPermissionCheckHandler: (handler) =>
    real.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
      handler(webContents, permission, requestingOrigin, details)
    ),
  setDevicePermissionHandler: (handler) =>
    real.setDevicePermissionHandler((details) => handler(details)),
  onSelectHidDevice: (listener) =>
    real.on('select-hid-device', (event, details, callback) => listener(event, details, callback)),
  onSelectSerialPort: (listener) =>
    real.on('select-serial-port', (event, portList, webContents, callback) =>
      listener(event, portList, webContents, callback)
    ),
  onSelectUsbDevice: (listener) =>
    real.on('select-usb-device', (event, details, callback) => listener(event, details, callback))
})

export function startBrowserChildRuntime(deps: BrowserChildRuntimeDeps = {}): void {
  const runtimeApp = deps.app ?? (app as unknown as BrowserChildApp)
  const env = deps.env ?? process.env
  const argv = deps.argv ?? process.argv
  const connectChannel = deps.connect
  const readLstat = deps.lstatSync ?? lstatSync
  const readRealpath = deps.realpathSync ?? ((root: string) => realPathSync(root))
  const makeDir = deps.mkdirSync ?? mkdirSync
  if (activeRuntime) throw new Error('Browser child runtime already started.')
  if (runtimeApp.isReady() || !argv.includes(BROWSER_CHILD_FLAG))
    throw new Error('Browser child requires its early dedicated entry.')
  const nonce = env.MAGICPOT_BROWSER_CHILD_NONCE
  const root = env.MAGICPOT_BROWSER_CHILD_PROFILE
  const pipe = env.MAGICPOT_BROWSER_CHILD_PIPE
  if (
    !pipe?.startsWith(BROWSER_CHILD_PIPE_PREFIX) ||
    !BROWSER_CHILD_PIPE_SUFFIX.test(pipe.slice(BROWSER_CHILD_PIPE_PREFIX.length))
  )
    throw new Error('Browser child local pipe unavailable.')
  if (!nonce || !BROWSER_CHILD_NONCE_PATTERN.test(nonce) || !root || !path.isAbsolute(root))
    throw new Error('Browser child launch contract unavailable.')
  const stat = readLstat(root)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    path.resolve(readRealpath(root)).toLowerCase() !== path.resolve(root).toLowerCase()
  )
    throw new Error('Browser child profile is not a canonical owned directory.')
  runtimeApp.setPath('userData', root)
  for (const name of ['sessionData', 'logs', 'crashDumps'] as const) {
    const dir = path.join(root, name)
    makeDir(dir)
    runtimeApp.setPath(name, dir)
  }
  // Process-local Chromium switches: never applied to the normal application (same as HTML child).
  runtimeApp.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')
  runtimeApp.commandLine.appendSwitch('disable-background-networking')
  runtimeApp.commandLine.appendSwitch('disable-component-update')
  runtimeApp.commandLine.appendSwitch('disable-domain-reliability')
  runtimeApp.commandLine.appendSwitch('no-pings')
  runtimeApp.disableHardwareAcceleration()
  activeRuntime = true
  let ending = false
  let quitFallback: ReturnType<typeof setTimeout> | null = null
  let quitRequested = false
  const makeTimeout = deps.setTimeout ?? setTimeout
  const makeClearTimeout = deps.clearTimeout ?? clearTimeout
  const clearQuitFallback = (): void => {
    if (quitFallback === null) return
    makeClearTimeout(quitFallback)
    quitFallback = null
  }
  let client: BrowserPipeClient | null = null
  const quit = (code: number): void => {
    if (ending) return
    ending = true
    activeRuntime = false
    clearQuitFallback()
    try {
      client?.close()
    } catch {
      /* pipe already gone */
    }
    runtimeApp.exit(code)
  }
  const fatal = (): void => {
    if (ending) return
    ending = true
    activeRuntime = false
    try {
      client?.close()
    } catch {
      /* pipe already gone */
    }
    runtimeApp.exit(1)
  }
  const runtimeProcess: BrowserChildProcessLike = deps.processLike ?? process
  runtimeProcess.on('uncaughtException', fatal)
  runtimeProcess.on('unhandledRejection', fatal)
  type PendingNotification = {
    event: string
    params: unknown
    bytes: number
    seq: number
  }
  const notificationQueue: PendingNotification[] = []
  let notificationQueuedBytes = 0
  let nextNotificationSeq = 1
  let lastEnqueuedNotificationSeq = 0
  let sentNotificationSeq = 0
  let sendingNotification = false
  const notificationWaiters: Array<{ seq: number; resolve: () => void }> = []
  const resolveNotificationWaiters = (): void => {
    for (let i = notificationWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = notificationWaiters[i]
      if (waiter !== undefined && waiter.seq <= sentNotificationSeq) {
        notificationWaiters.splice(i, 1)
        waiter.resolve()
      }
    }
  }
  const drainNotifications = (): void => {
    if (sendingNotification) return
    const active = client
    if (active === null) return
    const next = notificationQueue[0]
    if (next === undefined) return
    sendingNotification = true
    void active
      .notify(next.event, next.params, undefined, {
        maxMessageBytes: BROWSER_CHILD_MAX_NOTIFICATION_BYTES
      })
      .then(() => {
        const removed = notificationQueue.shift()
        if (removed !== undefined) notificationQueuedBytes -= removed.bytes
        sendingNotification = false
        sentNotificationSeq = next.seq
        resolveNotificationWaiters()
        drainNotifications()
      })
      .catch(() => {
        sendingNotification = false
        if (!quitRequested && !ending) quit(1)
      })
  }
  const notify: HostPagesNotify = (event, params) => {
    if (client === null) return
    const serialized = JSON.stringify(params ?? null) ?? 'null'
    const bytes = Buffer.byteLength(serialized)
    if (
      notificationQueue.length >= BROWSER_CHILD_MAX_NOTIFICATION_QUEUE_COUNT ||
      notificationQueuedBytes + bytes >= BROWSER_CHILD_MAX_NOTIFICATION_QUEUE_BYTES
    ) {
      quit(1)
      return
    }
    const seq = nextNotificationSeq
    nextNotificationSeq += 1
    lastEnqueuedNotificationSeq = seq
    notificationQueue.push({ event, params, bytes, seq })
    notificationQueuedBytes += bytes
    drainNotifications()
  }
  const waitForNotifications = (targetSeq: number): Promise<void> => {
    if (sentNotificationSeq >= targetSeq) return Promise.resolve()
    return new Promise<void>((resolve) => {
      notificationWaiters.push({ seq: targetSeq, resolve })
    })
  }
  const openPage: HostPageOpener =
    deps.openPage ??
    ((options) =>
      openHostPage({
        ...options,
        createWindow: createElectronHostWindow,
        nativeImage
      }))
  const host = createBrowserHost({
    app: deps.hostApp ?? adaptElectronApp(app),
    profileRoot: root,
    fromPartition:
      deps.fromPartition ??
      ((partition: string) => adaptElectronSession(session.fromPartition(partition))),
    notify,
    openPage,
    nativeImage,
    onQuitRequested: () => {
      quitRequested = true
      if (quitFallback !== null) return
      quitFallback = makeTimeout(() => {
        quitFallback = null
        quit(0)
      }, 5000)
    }
  })
  const handlers: Record<string, PipeRequestHandler> = {}
  for (const [name, handler] of Object.entries(host.handlers)) {
    handlers[name] = async (params, context): Promise<PipeHandlerResult> => {
      let result: PipeHandlerResult
      try {
        result = await handler(params, context)
      } catch (error) {
        await waitForNotifications(lastEnqueuedNotificationSeq)
        throw error
      }
      await waitForNotifications(lastEnqueuedNotificationSeq)
      return result
    }
  }
  try {
    client = new BrowserPipeClient({
      pipeName: pipe,
      nonce,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      handlers,
      maxMessageBytes: BROWSER_RPC_MAX_MESSAGE_BYTES,
      methodLimits: BROWSER_RPC_METHOD_LIMITS,
      maxOutboundQueueBytes: BROWSER_CHILD_MAX_OUTBOUND_QUEUE_BYTES,
      ...(connectChannel !== undefined
        ? { connect: (name: string) => connectChannel(name) as unknown as PipeSocketLike }
        : {}),
      onDisconnected: (reason: PipeClientDisconnectReason) => quit(reason === 'closed' ? 0 : 1)
    })
  } catch {
    activeRuntime = false
    throw new Error('Browser child local pipe unavailable.')
  }
  void client.connect().catch(() => quit(1))
}
