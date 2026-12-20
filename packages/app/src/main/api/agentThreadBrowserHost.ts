/**
 * B6b-2 child-process browser host (segment 1: skeleton + configure).
 * Electron objects are injected through structural interfaces; this module must only be
 * imported from the isolated browser child bundle, never MAIN.
 */
import {
  mkdirSync as nodeMkdirSync,
  promises as nodeFsPromises,
  unlinkSync as nodeUnlinkSync
} from 'node:fs'
import { randomUUID as nodeRandomUUID } from 'node:crypto'
import path from 'node:path'
import {
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError
} from './agentThreadBrowserErrors'
import {
  BROWSER_PIPE_PING_METHOD,
  BROWSER_PIPE_PING_RESULT,
  type PipeHandlerContext,
  type PipeHandlerResult,
  type PipeRequestHandler
} from './agentThreadBrowserPipeClient'
import {
  BROWSER_RPC_METHODS,
  encodeDriverError,
  isBrowserRpcMethod,
  parseRpcEvent,
  parseRpcParams,
  parseRpcResult,
  RpcProtocolError,
  type BrowserRpcEvent,
  type BrowserRpcMethod,
  type BrowserRpcParams,
  type BrowserRpcResult
} from './agentThreadBrowserRpc'
import type { DialogDriver } from './agentThreadBrowserProtocol'
import type { HostLoadUrlOptions, HostReferrerPolicy } from './agentThreadBrowserHostCdp'
import { downscale } from './agentThreadBrowserImages'
import {
  createNativeImageResizeBackend,
  type HostNativeImageFactory
} from './agentThreadBrowserHostPorts'
import {
  createHostPageRegistry,
  type HostPageOpener,
  type HostPagesNotify
} from './agentThreadBrowserHostPages'

export const BROWSER_HOST_PARTITION = 'magicpot-browser'
export const BROWSER_HOST_WEBRTC_POLICY = 'disable_non_proxied_udp' as const
export const BROWSER_HOST_WEBRTC_SWITCH = 'force-webrtc-ip-handling-policy'

export type BrowserHostEvent = {
  preventDefault(): void
}

export type BrowserHostWebContents = {
  readonly id: number
  setWebRTCIPHandlingPolicy(policy: 'disable_non_proxied_udp'): void
  setWindowOpenHandler(handler: (details: unknown) => { action: 'deny' }): unknown
  onWillAttachWebview(listener: (event: BrowserHostEvent) => void): unknown
  onWillPreventUnload(listener: (event: BrowserHostEvent) => void): unknown
  onSelectBluetoothDevice(
    listener: (
      event: BrowserHostEvent,
      devices: readonly unknown[],
      callback: (deviceId: string) => void
    ) => void
  ): unknown
}

export type BrowserHostApp = {
  appendSwitch(name: string, value?: string): void
  onWebContentsCreated(listener: (webContents: BrowserHostWebContents) => void): unknown
  onWindowAllClosed(listener: () => void): unknown
  getAppMetrics(): readonly { pid: number; type: string }[]
  whenReady(): Promise<void>
}

export type BrowserHostProxyConfig = {
  mode: 'fixed_servers'
  proxyRules: string
  proxyBypassRules: string
}

export type BrowserHostDownloadItem = {
  setSavePath(path: string): void
  getReceivedBytes(): number
  getTotalBytes(): number
  getFilename(): string
  getURL(): string
  cancel(): void
  onUpdated(listener: (state: string) => void): unknown
  onceDone(listener: (state: 'completed' | 'cancelled' | 'interrupted') => void): unknown
}

export type BrowserHostSession = {
  onWillDownload(
    listener: (
      event: BrowserHostEvent,
      item: BrowserHostDownloadItem,
      webContents: { id: number }
    ) => void
  ): unknown
  getCookies(): Promise<unknown>
  setProxy(config: BrowserHostProxyConfig): Promise<void>
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (granted: boolean) => void
    ) => void
  ): void
  setPermissionCheckHandler(
    handler: (
      webContents: unknown,
      permission: string,
      requestingOrigin: string,
      details: unknown
    ) => boolean
  ): void
  setDevicePermissionHandler(handler: (details: unknown) => boolean): void
  onSelectHidDevice(
    listener: (
      event: BrowserHostEvent,
      details: unknown,
      callback: (deviceId?: string) => void
    ) => void
  ): unknown
  onSelectSerialPort(
    listener: (
      event: BrowserHostEvent,
      portList: unknown,
      webContents: unknown,
      callback: (portId: string) => void
    ) => void
  ): unknown
  onSelectUsbDevice(
    listener: (
      event: BrowserHostEvent,
      details: unknown,
      callback: (deviceId?: string) => void
    ) => void
  ): unknown
}

type HostDownloadRecord = {
  downloadId: string
  pageId: string
  item: BrowserHostDownloadItem
  localPath: string
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  receivedBytes: number
  totalBytes: number
  done: Promise<'completed' | 'cancelled' | 'interrupted'>
}

export type BrowserHostDeps = Readonly<{
  app: BrowserHostApp
  fromPartition: (partition: string) => BrowserHostSession
  profileRoot: string
  mkdirSync?: (dir: string, options: { recursive: true }) => unknown
  onQuitRequested?: () => void
  notify: HostPagesNotify
  openPage: HostPageOpener
  nativeImage?: HostNativeImageFactory
  randomUUID?: () => string
  now?: () => number
  deleteFile?: (filePath: string) => void
  copyFile?: (source: string, destination: string) => Promise<void>
}>

export type BrowserHost = {
  handlers: Readonly<Record<string, PipeRequestHandler>>
  ready(): Promise<void>
  isConfigured(): boolean
  currentViewport(): { width: number; height: number } | null
  currentSession(): BrowserHostSession | null
}

const rpcOk = (value: unknown): PipeHandlerResult => ({ result: { ok: true, value } })
const rpcError = (error: DriverError): PipeHandlerResult => ({
  result: { ok: false, error: encodeDriverError(error) }
})
const fixedCallFailed = (): DriverError => new DriverError('the call failed')

const resultEnvelopeFailed = (result: unknown): boolean => {
  if (typeof result !== 'object' || result === null || !('ok' in result)) return false
  return result.ok === false
}

const okFor = <M extends BrowserRpcMethod>(
  method: M,
  value: BrowserRpcResult[M],
  body?: Uint8Array
): PipeHandlerResult => {
  const bodyLength = body?.byteLength ?? 0
  try {
    const checked = parseRpcResult(method, { ok: true, value }, bodyLength)
    if (!checked.ok) return rpcError(fixedCallFailed())
    return {
      result: { ok: true, value: checked.value },
      ...(body === undefined ? {} : { body })
    }
  } catch (error) {
    if (error instanceof RpcProtocolError) {
      return rpcError(
        new DriverError('the call failed', {
          detail: 'the result exceeded the browser RPC limits'
        })
      )
    }
    throw error
  }
}

const mapError = (error: unknown): DriverError =>
  error instanceof DriverError ? error : fixedCallFailed()

const HOST_POPUPS_IN_FLIGHT_MAX = 4
const HOST_PAGES_MAX = 40
const HOST_POPUP_OPEN_TIMEOUT_S = 30

const isHostReferrerPolicy = (value: unknown): value is HostReferrerPolicy =>
  value === 'default' ||
  value === 'unsafe-url' ||
  value === 'no-referrer-when-downgrade' ||
  value === 'no-referrer' ||
  value === 'origin' ||
  value === 'strict-origin-when-cross-origin' ||
  value === 'same-origin' ||
  value === 'strict-origin'

export function createBrowserHost(deps: BrowserHostDeps): BrowserHost {
  const app = deps.app
  const makeDir = deps.mkdirSync ?? nodeMkdirSync

  // Ready-before hardening: process-local switches, keep app alive with zero windows,
  // and harden every webContents created from now on.
  app.appendSwitch('disable-quic')
  app.appendSwitch(BROWSER_HOST_WEBRTC_SWITCH, BROWSER_HOST_WEBRTC_POLICY)
  app.onWindowAllClosed(() => {})
  app.onWebContentsCreated((webContents) => {
    webContents.setWebRTCIPHandlingPolicy(BROWSER_HOST_WEBRTC_POLICY)
    webContents.setWindowOpenHandler((details) => {
      try {
        handleWindowOpen(webContents.id, details)
      } catch {
        /* ignore handler failures; always deny */
      }
      return { action: 'deny' }
    })
    webContents.onWillAttachWebview((event) => {
      event.preventDefault()
    })
    // Match KT AUTO_ACCEPT: ignore beforeunload and allow leaving.
    // CDP beforeunload dialogs are still reported through dialog.opened.
    webContents.onWillPreventUnload((event) => {
      event.preventDefault()
    })
    webContents.onSelectBluetoothDevice((event, _devices, callback) => {
      event.preventDefault()
      callback('')
    })
  })

  let session: BrowserHostSession | null = null
  let configured = false
  let configuring = false
  let viewport: { width: number; height: number } | null = null
  let contextClosed = false
  let closingPromise: Promise<void> | null = null
  const closingController = new AbortController()
  const readPageId = (value: unknown): string | undefined => {
    if (typeof value !== 'object' || value === null || !('pageId' in value)) return undefined
    const pageId = value.pageId
    return typeof pageId === 'string' ? pageId : undefined
  }
  const webContentsToPageId = new Map<number, string>()
  const downloads = new Map<string, HostDownloadRecord>()
  let nextDownloadNumber = 0
  const makeDownloadId = (): string => {
    const id = `dl-${nextDownloadNumber}`
    nextDownloadNumber += 1
    return id
  }
  const uuidFactory = deps.randomUUID ?? (() => nodeRandomUUID())
  const now = deps.now ?? Date.now
  const copyFile =
    deps.copyFile ??
    ((source: string, destination: string) => nodeFsPromises.copyFile(source, destination))
  const deleteFile =
    deps.deleteFile ??
    ((filePath: string) => {
      try {
        nodeUnlinkSync(filePath)
      } catch {
        /* ignore */
      }
    })
  const refuseDownload = (event: BrowserHostEvent, item: BrowserHostDownloadItem): void => {
    try {
      event.preventDefault()
    } catch {
      /* ignore */
    }
    try {
      item.cancel()
    } catch {
      /* ignore */
    }
  }
  const handleWillDownload = (
    willEvent: BrowserHostEvent,
    item: BrowserHostDownloadItem,
    webContents: { id: number }
  ): void => {
    if (!configured) {
      refuseDownload(willEvent, item)
      return
    }
    const pageId = webContentsToPageId.get(webContents.id)
    if (pageId === undefined) {
      refuseDownload(willEvent, item)
      return
    }
    const downloadId = makeDownloadId()
    const filename = item.getFilename()
    const url = item.getURL()
    const localPath = path.join(deps.profileRoot, 'downloads', `${uuidFactory()}.part`)
    try {
      item.setSavePath(localPath)
    } catch {
      refuseDownload(willEvent, item)
      return
    }
    const filenameOversized = filename.length > 32_768
    const urlOversized = url.length > 2_097_152
    const oversized = filenameOversized || urlOversized
    const rawParams = {
      pageId,
      downloadId,
      suggestedFilename: filenameOversized ? null : filename,
      url: urlOversized ? null : url,
      ...(oversized ? { oversized: true as const } : {})
    }
    let downloadEvent: BrowserRpcEvent
    try {
      downloadEvent = parseRpcEvent('download.started', rawParams)
    } catch {
      refuseDownload(willEvent, item)
      return
    }
    if (downloadEvent.event !== 'download.started') {
      refuseDownload(willEvent, item)
      return
    }
    let resolveDone: (state: 'completed' | 'cancelled' | 'interrupted') => void = () => {}
    const done = new Promise<'completed' | 'cancelled' | 'interrupted'>((resolve) => {
      resolveDone = resolve
    })
    const record: HostDownloadRecord = {
      downloadId,
      pageId,
      item,
      localPath,
      state: 'progressing',
      receivedBytes: 0,
      totalBytes: 0,
      done
    }
    downloads.set(downloadId, record)
    try {
      deps.notify('download.started', downloadEvent.params)
    } catch {
      /* notify failure is handled by the Child wrapper */
    }
    let lastSentBytes = -1
    let lastSentAt = Number.NEGATIVE_INFINITY
    const sendProgress = (receivedBytes: number, totalBytes: number, force: boolean): void => {
      const current = now()
      if (!force && (receivedBytes === lastSentBytes || current - lastSentAt < 200)) return
      lastSentBytes = receivedBytes
      lastSentAt = current
      try {
        deps.notify('download.progress', { downloadId, receivedBytes, totalBytes })
      } catch {
        /* notify failure is handled by the Child wrapper */
      }
    }
    item.onUpdated(() => {
      record.receivedBytes = item.getReceivedBytes()
      record.totalBytes = item.getTotalBytes()
      sendProgress(record.receivedBytes, record.totalBytes, false)
    })
    item.onceDone((state) => {
      record.state = state
      record.receivedBytes = item.getReceivedBytes()
      record.totalBytes = item.getTotalBytes()
      if (record.receivedBytes !== lastSentBytes) {
        sendProgress(record.receivedBytes, record.totalBytes, true)
      }
      if (state === 'cancelled' || state === 'interrupted') {
        try {
          deleteFile(record.localPath)
        } catch {
          /* ignore */
        }
      }
      try {
        deps.notify('download.finished', {
          downloadId,
          state,
          receivedBytes: record.receivedBytes
        })
      } catch {
        /* notify failure is handled by the Child wrapper */
      }
      resolveDone(state)
    })
  }
  const waitDownloadDone = (
    record: HostDownloadRecord,
    signal: AbortSignal
  ): Promise<
    | { kind: 'done'; state: 'completed' | 'cancelled' | 'interrupted' }
    | { kind: 'aborted' }
    | { kind: 'closed' }
  > =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve({ kind: 'aborted' })
        return
      }
      if (closingController.signal.aborted) {
        resolve({ kind: 'closed' })
        return
      }
      let settled = false
      const finish = (
        outcome:
          | { kind: 'done'; state: 'completed' | 'cancelled' | 'interrupted' }
          | { kind: 'aborted' }
          | { kind: 'closed' }
      ): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        closingController.signal.removeEventListener('abort', onClose)
        resolve(outcome)
      }
      const onAbort = (): void => finish({ kind: 'aborted' })
      const onClose = (): void => finish({ kind: 'closed' })
      signal.addEventListener('abort', onAbort)
      closingController.signal.addEventListener('abort', onClose)
      void record.done.then((state) => finish({ kind: 'done', state }))
    })
  const dialogRecords = new Map<string, { pageId: string; dialog: DialogDriver }>()
  const closedDialogIds = new Set<string>()
  let nextDialogNumber = 0
  const closeDialogsForPage = (pageId: string): void => {
    for (const [dialogId, record] of [...dialogRecords]) {
      if (record.pageId !== pageId) continue
      dialogRecords.delete(dialogId)
      closedDialogIds.add(dialogId)
      if (closedDialogIds.size > 64) {
        const first = closedDialogIds.values().next().value
        if (typeof first === 'string') closedDialogIds.delete(first)
      }
    }
  }
  const pages = createHostPageRegistry({
    notify: (event, params) => {
      if (event === 'page.closed') {
        const pageId = readPageId(params)
        if (pageId !== undefined) closeDialogsForPage(pageId)
      }
      deps.notify(event, params)
    },
    openPage: deps.openPage,
    onRegistered: (record) => {
      webContentsToPageId.set(record.opened.webContents.id, record.pageId)
      const dialogUnsubscribe = record.opened.page.onDialogOpened((dialog) => {
        const dialogId = `d-${nextDialogNumber}`
        nextDialogNumber += 1
        dialogRecords.set(dialogId, { pageId: record.pageId, dialog })
        const messageOversized = dialog.message.length > 1_000_000
        const defaultValueOversized = dialog.defaultValue.length > 1_000_000
        const oversized = messageOversized || defaultValueOversized
        const rawParams = {
          pageId: record.pageId,
          dialogId,
          kind: dialog.kind,
          message: messageOversized ? null : dialog.message,
          defaultValue: defaultValueOversized ? null : dialog.defaultValue,
          ...(oversized ? { oversized: true as const } : {})
        }
        let event: BrowserRpcEvent
        try {
          event = parseRpcEvent('dialog.opened', rawParams)
        } catch {
          dialogRecords.delete(dialogId)
          void dialog.dismiss({}).catch(() => {
            /* ignore dismiss failure */
          })
          return
        }
        if (event.event !== 'dialog.opened') {
          dialogRecords.delete(dialogId)
          void dialog.dismiss({}).catch(() => {
            /* ignore dismiss failure */
          })
          return
        }
        try {
          deps.notify('dialog.opened', event.params)
        } catch {
          /* notify failure is handled by the Child wrapper */
        }
      })
      return () => {
        webContentsToPageId.delete(record.opened.webContents.id)
        dialogUnsubscribe()
      }
    }
  })
  let popupsInFlight = 0
  const isRecordValue = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  const isSafeHeaderText = (value: unknown): value is string =>
    typeof value === 'string' && /^[\x20-\x7e]{0,1024}$/.test(value)
  const parsePopupDetails = (
    details: unknown
  ): { url: string; load: { url: string; options: HostLoadUrlOptions } | null } | null => {
    if (!isRecordValue(details) || typeof details.url !== 'string') return null
    const targetUrl = details.url
    let load: { url: string; options: HostLoadUrlOptions } | null = null
    try {
      const parsed = new URL(targetUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const options: HostLoadUrlOptions = {}
        if (isRecordValue(details.referrer)) {
          const referrer = details.referrer
          if (
            typeof referrer.url === 'string' &&
            referrer.url.length > 0 &&
            isHostReferrerPolicy(referrer.policy)
          ) {
            options.httpReferrer = { url: referrer.url, policy: referrer.policy }
          }
        }
        let postValid = true
        const postBody = details.postBody
        if (postBody !== undefined && postBody !== null) {
          if (!isRecordValue(postBody)) {
            postValid = false
          } else {
            const contentType = postBody.contentType
            const data = postBody.data
            const boundary = postBody.boundary
            if (
              !isSafeHeaderText(contentType) ||
              !Array.isArray(data) ||
              (boundary !== undefined && !isSafeHeaderText(boundary))
            ) {
              postValid = false
            } else {
              const postData: { type: 'rawData'; bytes: Buffer }[] = []
              for (const item of data) {
                if (
                  !isRecordValue(item) ||
                  item.type !== 'rawData' ||
                  !Buffer.isBuffer(item.bytes)
                ) {
                  postValid = false
                  break
                }
                postData.push({ type: 'rawData', bytes: item.bytes })
              }
              if (postValid) {
                options.postData = postData
                options.extraHeaders =
                  'Content-Type: ' +
                  contentType +
                  (boundary !== undefined && boundary.length > 0 ? '; boundary=' + boundary : '')
              }
            }
          }
        }
        if (postValid) load = { url: targetUrl, options }
      }
    } catch {
      load = null
    }
    return { url: targetUrl, load }
  }
  const handleWindowOpen = (openerWcId: number, details: unknown): void => {
    const activeViewport = viewport
    if (activeViewport === null) return
    if (contextClosed || closingPromise !== null || closingController.signal.aborted) return
    const openerPageId = webContentsToPageId.get(openerWcId)
    if (openerPageId === undefined) return
    if (
      popupsInFlight >= HOST_POPUPS_IN_FLIGHT_MAX ||
      webContentsToPageId.size + popupsInFlight >= HOST_PAGES_MAX
    ) {
      return
    }
    const parsed = parsePopupDetails(details)
    if (parsed === null) return
    try {
      deps.notify('window.opening', { pageId: openerPageId })
    } catch {
      /* notify failure is handled by the Child wrapper */
    }
    popupsInFlight += 1
    void pages
      .open(
        { timeout: HOST_POPUP_OPEN_TIMEOUT_S },
        { signal: closingController.signal },
        activeViewport,
        { openerId: openerPageId }
      )
      .then(({ pageId }) => {
        if (parsed.load === null) return
        const record = pages.get(pageId)
        if (record === undefined) return
        try {
          void record.opened.webContents
            .loadURL(parsed.load.url, parsed.load.options)
            .catch(() => {})
        } catch {
          /* ignore load failures */
        }
      })
      .catch(() => {})
      .finally(() => {
        popupsInFlight -= 1
      })
  }
  const getPageOrThrow = (pageId: string) => {
    const record = pages.get(pageId)
    if (record === undefined) throw new PageClosedError('the tab was closed')
    return record.opened.page
  }
  const callSignal = (aborted: boolean | undefined, fallback: AbortSignal): AbortSignal => {
    if (aborted === true) {
      const controller = new AbortController()
      controller.abort()
      return controller.signal
    }
    return fallback
  }

  const readyPromise = app.whenReady().then(() => {
    const readySession = deps.fromPartition(BROWSER_HOST_PARTITION)
    readySession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
    readySession.setPermissionCheckHandler(() => false)
    readySession.setDevicePermissionHandler(() => false)
    readySession.onSelectHidDevice((event, _details, callback) => {
      event.preventDefault()
      callback()
    })
    readySession.onSelectSerialPort((event, _portList, _webContents, callback) => {
      event.preventDefault()
      callback('')
    })
    readySession.onSelectUsbDevice((event, _details, callback) => {
      event.preventDefault()
      callback()
    })
    readySession.onWillDownload((event, item, webContents) => {
      handleWillDownload(event, item, webContents)
    })
    session = readySession
  })

  const runConfigure = async (
    params: BrowserRpcParams['browser.configure'],
    _context: PipeHandlerContext
  ): Promise<PipeHandlerResult> => {
    if (configured || configuring) {
      return rpcError(new DriverError('browser is already configured'))
    }
    if (params.aborted === true) {
      return rpcError(new DriverError('the call was cancelled'))
    }
    if (params.proxyPort === 0) {
      return rpcError(fixedCallFailed())
    }
    configuring = true
    try {
      await readyPromise
      const active = session
      if (active === null) throw fixedCallFailed()
      await active.setProxy({
        mode: 'fixed_servers',
        proxyRules: `http://127.0.0.1:${params.proxyPort}`,
        proxyBypassRules: '<-loopback>'
      })
      makeDir(path.join(deps.profileRoot, 'downloads'), { recursive: true })
      viewport = { width: params.viewport.width, height: params.viewport.height }
      configured = true
      configuring = false
      return rpcOk({ ok: true })
    } catch (error) {
      configuring = false
      configured = false
      return rpcError(mapError(error))
    }
  }

  const handle = async (
    method: string,
    params: unknown,
    context: PipeHandlerContext
  ): Promise<PipeHandlerResult> => {
    try {
      if (!isBrowserRpcMethod(method)) return rpcError(fixedCallFailed())
      if (method === 'browser.configure') {
        if (contextClosed) {
          return rpcError(new DriverDisconnectedError('the browser closed unexpectedly'))
        }
        let parsed: BrowserRpcParams['browser.configure']
        try {
          parsed = parseRpcParams('browser.configure', params)
        } catch {
          return rpcError(fixedCallFailed())
        }
        return await runConfigure(parsed, context)
      }
      try {
        parseRpcParams(method, params)
      } catch {
        return rpcError(fixedCallFailed())
      }
      if (method === 'browser.quit') {
        deps.onQuitRequested?.()
        return rpcOk(null)
      }
      if (!configured) return rpcError(new DriverError('browser is not configured'))
      if (method === 'browser.closeContext') {
        parseRpcParams('browser.closeContext', params)
        if (contextClosed) return okFor('browser.closeContext', null)
        if (closingPromise === null) {
          closingController.abort()
          closingPromise = (async () => {
            try {
              const records = await pages.shutdown()
              await Promise.all(
                records.map(async (record) => {
                  try {
                    await new Promise<void>((resolve, reject) => {
                      const timer = setTimeout(() => reject(new Error('close timeout')), 10_000)
                      record.opened.page.close(10, {}).then(
                        () => {
                          clearTimeout(timer)
                          resolve()
                        },
                        (error: unknown) => {
                          clearTimeout(timer)
                          reject(error)
                        }
                      )
                    })
                  } catch {
                    try {
                      record.opened.window.destroy()
                    } catch {
                      /* ignore */
                    }
                  }
                  await new Promise<void>((resolve) => {
                    let done = false
                    const timer = setTimeout(() => {
                      if (done) return
                      done = true
                      resolve()
                    }, 1000)
                    void pages.whenClosed(record.pageId).then(() => {
                      if (done) return
                      done = true
                      clearTimeout(timer)
                      resolve()
                    })
                  })
                })
              )
              for (const record of downloads.values()) {
                if (record.state === 'progressing') {
                  try {
                    record.item.cancel()
                  } catch {
                    /* ignore */
                  }
                } else if (record.state === 'completed') {
                  try {
                    deleteFile(record.localPath)
                  } catch {
                    /* ignore */
                  }
                }
              }
            } finally {
              contextClosed = true
            }
          })()
        }
        await closingPromise
        return okFor('browser.closeContext', null)
      }
      if (contextClosed) {
        if (method === 'browser.responsive') {
          return okFor('browser.responsive', { responsive: false })
        }
        return rpcError(new DriverDisconnectedError('the browser closed unexpectedly'))
      }
      if (method === 'browser.newPage') {
        const parsed = parseRpcParams('browser.newPage', params)
        const activeViewport = viewport
        if (activeViewport === null) return rpcError(fixedCallFailed())
        try {
          const value = await pages.open(parsed, { signal: context.signal }, activeViewport)
          return rpcOk(value)
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.title' ||
        method === 'page.goto' ||
        method === 'page.history' ||
        method === 'page.waitForLoad'
      ) {
        try {
          switch (method) {
            case 'page.title': {
              const parsed = parseRpcParams('page.title', params)
              const page = getPageOrThrow(parsed.pageId)
              const title = await page.title(parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.title', { title })
            }
            case 'page.goto': {
              const parsed = parseRpcParams('page.goto', params)
              const page = getPageOrThrow(parsed.pageId)
              const result = await page.goto(parsed.url, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.goto', result)
            }
            case 'page.history': {
              const parsed = parseRpcParams('page.history', params)
              const page = getPageOrThrow(parsed.pageId)
              const result = await page.history(parsed.step, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.history', result)
            }
            case 'page.waitForLoad': {
              const parsed = parseRpcParams('page.waitForLoad', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.waitForLoad(parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.waitForLoad', null)
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.snapshot' ||
        method === 'page.content' ||
        method === 'page.refCount' ||
        method === 'page.evaluate'
      ) {
        try {
          switch (method) {
            case 'page.snapshot': {
              const parsed = parseRpcParams('page.snapshot', params)
              const page = getPageOrThrow(parsed.pageId)
              const snapshot = await page.snapshot(parsed.timeout, parsed.boxes ?? false, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.snapshot', { snapshot })
            }
            case 'page.content': {
              const parsed = parseRpcParams('page.content', params)
              const page = getPageOrThrow(parsed.pageId)
              const content = await page.content(parsed.maxChars, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.content', {
                html: content.html,
                text: content.text,
                htmlChars: content.htmlChars,
                textChars: content.textChars,
                passwords: [...content.passwords]
              })
            }
            case 'page.refCount': {
              const parsed = parseRpcParams('page.refCount', params)
              const page = getPageOrThrow(parsed.pageId)
              const count = await page.refCount(parsed.ref, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.refCount', { count })
            }
            case 'page.evaluate': {
              const parsed = parseRpcParams('page.evaluate', params)
              const page = getPageOrThrow(parsed.pageId)
              const result = await page.evaluate(parsed.expression, parsed.arg, {
                ...(parsed.ref === undefined ? {} : { ref: parsed.ref }),
                timeout: parsed.timeout,
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.evaluate', result)
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.probe' ||
        method === 'page.frameViews' ||
        method === 'page.waitForText' ||
        method === 'page.screenshot'
      ) {
        try {
          switch (method) {
            case 'page.probe': {
              const parsed = parseRpcParams('page.probe', params)
              const page = getPageOrThrow(parsed.pageId)
              const probe = await page.probe(parsed.script, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.probe', { results: [...probe.results], failed: probe.failed })
            }
            case 'page.frameViews': {
              const parsed = parseRpcParams('page.frameViews', params)
              const page = getPageOrThrow(parsed.pageId)
              const views = await page.frameViews(parsed.refs, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.frameViews', views)
            }
            case 'page.waitForText': {
              const parsed = parseRpcParams('page.waitForText', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.waitForText(parsed.text, {
                gone: parsed.gone,
                timeout: parsed.timeout,
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.waitForText', null)
            }
            case 'page.screenshot': {
              const parsed = parseRpcParams('page.screenshot', params)
              const page = getPageOrThrow(parsed.pageId)
              const bytes = await page.screenshot({
                ...(parsed.ref === undefined ? {} : { ref: parsed.ref }),
                fullPage: parsed.fullPage,
                maxHeight: parsed.maxHeight,
                imageType: parsed.imageType === 'jpeg' ? 'jpeg' : 'png',
                ...(parsed.quality === undefined ? {} : { quality: parsed.quality }),
                timeout: parsed.timeout,
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.screenshot', { bytes: bytes.byteLength }, bytes)
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.click' ||
        method === 'page.clickAt' ||
        method === 'page.hover' ||
        method === 'page.hoverAt'
      ) {
        try {
          switch (method) {
            case 'page.click': {
              const parsed = parseRpcParams('page.click', params)
              const page = getPageOrThrow(parsed.pageId)
              const button =
                parsed.button === 'right' ? 'right' : parsed.button === 'middle' ? 'middle' : 'left'
              await page.click(parsed.ref, {
                button,
                clickCount: parsed.clickCount,
                modifiers: parsed.modifiers,
                timeout: parsed.timeout,
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.click', null)
            }
            case 'page.clickAt': {
              const parsed = parseRpcParams('page.clickAt', params)
              const page = getPageOrThrow(parsed.pageId)
              const button =
                parsed.button === 'right' ? 'right' : parsed.button === 'middle' ? 'middle' : 'left'
              await page.clickAt(parsed.x, parsed.y, {
                button,
                clickCount: parsed.clickCount,
                modifiers: parsed.modifiers,
                timeout: parsed.timeout,
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.clickAt', null)
            }
            case 'page.hover': {
              const parsed = parseRpcParams('page.hover', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.hover(parsed.ref, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.hover', null)
            }
            case 'page.hoverAt': {
              const parsed = parseRpcParams('page.hoverAt', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.hoverAt(parsed.x, parsed.y, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.hoverAt', null)
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.fill' ||
        method === 'page.typeText' ||
        method === 'page.press' ||
        method === 'page.select'
      ) {
        try {
          switch (method) {
            case 'page.fill': {
              const parsed = parseRpcParams('page.fill', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.fill(parsed.ref, parsed.text, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.fill', null)
            }
            case 'page.typeText': {
              const parsed = parseRpcParams('page.typeText', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.typeText(parsed.ref, parsed.text, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.typeText', null)
            }
            case 'page.press': {
              const parsed = parseRpcParams('page.press', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.press(parsed.ref, parsed.key, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.press', null)
            }
            case 'page.select': {
              const parsed = parseRpcParams('page.select', params)
              const page = getPageOrThrow(parsed.pageId)
              const selected = await page.select(parsed.ref, parsed.labels, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.select', { selected })
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.setChecked' ||
        method === 'page.scrollIntoView' ||
        method === 'page.wheel' ||
        method === 'page.drag' ||
        method === 'page.dragBetween'
      ) {
        try {
          switch (method) {
            case 'page.setChecked': {
              const parsed = parseRpcParams('page.setChecked', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.setChecked(parsed.ref, parsed.checked, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.setChecked', null)
            }
            case 'page.scrollIntoView': {
              const parsed = parseRpcParams('page.scrollIntoView', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.scrollIntoView(parsed.ref, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.scrollIntoView', null)
            }
            case 'page.wheel': {
              const parsed = parseRpcParams('page.wheel', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.wheel(parsed.dx, parsed.dy, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.wheel', null)
            }
            case 'page.drag': {
              const parsed = parseRpcParams('page.drag', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.drag(parsed.ref, parsed.toRef, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.drag', null)
            }
            case 'page.dragBetween': {
              const parsed = parseRpcParams('page.dragBetween', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.dragBetween(parsed.start, parsed.end, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.dragBetween', null)
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'page.setInputFiles' ||
        method === 'page.chooseFiles' ||
        method === 'page.bringToFront' ||
        method === 'page.close'
      ) {
        try {
          switch (method) {
            case 'page.setInputFiles': {
              const parsed = parseRpcParams('page.setInputFiles', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.setInputFiles(parsed.ref, parsed.files, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.setInputFiles', null)
            }
            case 'page.chooseFiles': {
              const parsed = parseRpcParams('page.chooseFiles', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.chooseFiles(parsed.ref, parsed.files, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.chooseFiles', null)
            }
            case 'page.bringToFront': {
              const parsed = parseRpcParams('page.bringToFront', params)
              const page = getPageOrThrow(parsed.pageId)
              await page.bringToFront(parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.bringToFront', null)
            }
            case 'page.close': {
              const parsed = parseRpcParams('page.close', params)
              if (parsed.timeout <= 0) throw new DriverTimeoutError('timed out')
              const record = pages.get(parsed.pageId)
              if (record === undefined) return okFor('page.close', null)
              await record.opened.page.close(parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('page.close', null)
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (method === 'download.saveAs') {
        try {
          const parsed = parseRpcParams('download.saveAs', params)
          const signal = callSignal(parsed.aborted, context.signal)
          if (signal.aborted) return rpcError(new DriverError('the call was cancelled'))
          const record = downloads.get(parsed.downloadId)
          if (record === undefined) return rpcError(fixedCallFailed())
          let state = record.state
          if (state === 'progressing') {
            const outcome = await waitDownloadDone(record, signal)
            if (outcome.kind === 'aborted') {
              return rpcError(new DriverError('the call was cancelled'))
            }
            if (outcome.kind === 'closed') {
              return rpcError(
                new DriverError('Download.save_as: Target page, context or browser has been closed')
              )
            }
            state = outcome.state
          }
          if (state === 'cancelled' || state === 'interrupted') {
            return rpcError(new DriverError('Download.save_as: canceled'))
          }
          try {
            await copyFile(record.localPath, parsed.path)
          } catch {
            return rpcError(fixedCallFailed())
          }
          return okFor('download.saveAs', null)
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (method === 'download.cancel') {
        try {
          const parsed = parseRpcParams('download.cancel', params)
          const signal = callSignal(parsed.aborted, context.signal)
          if (signal.aborted) return rpcError(new DriverError('the call was cancelled'))
          const record = downloads.get(parsed.downloadId)
          if (record === undefined) return rpcError(fixedCallFailed())
          if (record.state === 'progressing') {
            try {
              record.item.cancel()
            } catch {
              return rpcError(fixedCallFailed())
            }
          }
          return okFor('download.cancel', null)
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (method === 'dialog.accept') {
        try {
          const parsed = parseRpcParams('dialog.accept', params)
          const signal = callSignal(parsed.aborted, context.signal)
          if (signal.aborted) return rpcError(new DriverError('the call was cancelled'))
          const record = dialogRecords.get(parsed.dialogId)
          if (record === undefined) {
            if (closedDialogIds.has(parsed.dialogId)) {
              return rpcError(new PageClosedError('the tab was closed'))
            }
            return rpcError(new DriverError('the call failed'))
          }
          await record.dialog.accept(parsed.text, { signal })
          return okFor('dialog.accept', null)
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (method === 'dialog.dismiss') {
        try {
          const parsed = parseRpcParams('dialog.dismiss', params)
          const signal = callSignal(parsed.aborted, context.signal)
          if (signal.aborted) return rpcError(new DriverError('the call was cancelled'))
          const record = dialogRecords.get(parsed.dialogId)
          if (record === undefined) {
            if (closedDialogIds.has(parsed.dialogId)) {
              return rpcError(new PageClosedError('the tab was closed'))
            }
            return rpcError(new DriverError('the call failed'))
          }
          await record.dialog.dismiss({ signal })
          return okFor('dialog.dismiss', null)
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (
        method === 'typeChecked.begin' ||
        method === 'typeChecked.commit' ||
        method === 'typeChecked.abort'
      ) {
        try {
          switch (method) {
            case 'typeChecked.begin': {
              const parsed = parseRpcParams('typeChecked.begin', params)
              const page = getPageOrThrow(parsed.pageId)
              const result = await page.typeCheckedBegin(parsed.ref, parsed.timeout, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              const out = okFor('typeChecked.begin', result)
              if (resultEnvelopeFailed(out.result)) {
                try {
                  await page.typeCheckedAbort(result.token)
                } catch {
                  /* keep original error envelope */
                }
              }
              return out
            }
            case 'typeChecked.commit': {
              const parsed = parseRpcParams('typeChecked.commit', params)
              const page = getPageOrThrow(parsed.pageId)
              const url = await page.typeCheckedCommit(parsed.token, parsed.text, {
                signal: callSignal(parsed.aborted, context.signal)
              })
              return okFor('typeChecked.commit', { url })
            }
            case 'typeChecked.abort': {
              const parsed = parseRpcParams('typeChecked.abort', params)
              const record = pages.get(parsed.pageId)
              if (record === undefined) return okFor('typeChecked.abort', {})
              const url = await record.opened.page.typeCheckedAbort(parsed.token)
              return okFor('typeChecked.abort', url === undefined ? {} : { url })
            }
          }
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (method === 'browser.responsive') {
        try {
          const parsed = parseRpcParams('browser.responsive', params)
          if (parsed.aborted === true) return rpcError(new DriverError('the call was cancelled'))
          if (contextClosed) return okFor('browser.responsive', { responsive: false })
          if (parsed.timeout <= 0) return okFor('browser.responsive', { responsive: false })
          const active = session
          if (active === null) return okFor('browser.responsive', { responsive: false })
          let promise: Promise<unknown>
          try {
            promise = active.getCookies()
          } catch {
            return okFor('browser.responsive', { responsive: false })
          }
          const responsive = await new Promise<boolean>((resolve) => {
            let settled = false
            const finish = (value: boolean): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              resolve(value)
            }
            const timer = setTimeout(() => finish(false), parsed.timeout * 1000)
            promise.then(
              () => finish(true),
              () => finish(false)
            )
          })
          return okFor('browser.responsive', { responsive })
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      if (method === 'browser.processIds') {
        const parsed = parseRpcParams('browser.processIds', params)
        if (parsed.aborted === true) return rpcError(new DriverError('the call was cancelled'))
        try {
          const metrics = app.getAppMetrics()
          const ordered = [
            ...metrics.filter((metric) => metric.type === 'Browser'),
            ...metrics.filter((metric) => metric.type !== 'Browser')
          ]
          const pids = ordered
            .map((metric) => metric.pid)
            .filter((pid) => Number.isSafeInteger(pid) && pid >= 0)
          return okFor('browser.processIds', { pids })
        } catch {
          return okFor('browser.processIds', { pids: [] })
        }
      }
      if (method === 'image.downscale') {
        const parsed = parseRpcParams('image.downscale', params)
        if (parsed.aborted === true) return rpcError(new DriverError('the call was cancelled'))
        const nativeImage = deps.nativeImage
        if (nativeImage === undefined) return rpcError(fixedCallFailed())
        try {
          const backend = createNativeImageResizeBackend(nativeImage)
          const result = downscale(context.body, parsed.maxBytes, { backend })
          if (result === null) return okFor('image.downscale', { bytes: null })
          return okFor('image.downscale', { bytes: result.byteLength }, result)
        } catch (error) {
          return rpcError(mapError(error))
        }
      }
      return rpcError(fixedCallFailed())
    } catch (error) {
      return rpcError(mapError(error))
    }
  }

  const handlers: Record<string, PipeRequestHandler> = {
    [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
  }
  for (const method of BROWSER_RPC_METHODS) {
    handlers[method] = (params, context) => handle(method, params, context)
  }

  return {
    handlers,
    ready: () => readyPromise,
    isConfigured: () => configured,
    currentViewport: () => viewport,
    currentSession: () => session
  }
}
