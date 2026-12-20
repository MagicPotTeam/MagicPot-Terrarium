/**
 * B6b-3 segment 2a: RemotePageDriver skeleton and navigation methods.
 * Remaining PageDriver methods are added by later segments.
 */
import { DriverDisconnectedError, DriverError, NotFileInputError } from './agentThreadBrowserErrors'
import { endpointOf, type EgressRecord } from './agentThreadBrowserEgress'
import {
  frameView,
  navResponse,
  pageContent,
  probeFrames,
  type ClickOptions,
  type DialogDriver,
  type DownloadDriver,
  type DriverCallOptions,
  type EvaluateOptions,
  type EventSink,
  type PageDriver,
  type FrameView,
  type NavResponse,
  type PageContent,
  type ProbeFrames,
  type ScreenshotOptions,
  type TypeCheckedOptions,
  type WaitForTextOptions
} from './agentThreadBrowserProtocol'
import { WaitCancelledError } from './agentThreadBrowserPyAsync'
import { PlaywrightValueError, parsePlaywrightValue } from './agentThreadBrowserPyValue'
import type {
  BrowserRpcEvent,
  DialogOpenedEvent,
  DownloadStartedEvent
} from './agentThreadBrowserRpc'
import {
  createRemoteRpc,
  type RemoteRpc,
  type RemoteRpcDeadCause,
  type RemoteRpcLogger,
  type RemoteRpcServer
} from './agentThreadBrowserRemoteRpc'

export type ProxyRecordSource = {
  mark(): number
  since(mark: number): readonly EgressRecord[]
}

// KT proxy.py:79 (_CLIENT_ERRORS) and :492/:523/:548 status codes; the same values are
// produced by ProxyAdapter.ts:28/:170-178, but that constant is not exported.
const blockedStatusForCode = (code: string): number => {
  if (code === 'upstream' || code === 'resolve_failed') return 502
  if (code === 'malformed' || code === 'credentials' || code === 'control_char') return 400
  return 403
}

export type RemotePageDriverOptions = Readonly<{
  rpc: RemoteRpc
  pageId: string
  initialUrl: string
  records: ProxyRecordSource
}>

export class RemotePageDriver {
  private readonly rpc: RemoteRpc
  private readonly pageId: string
  private readonly records: ProxyRecordSource
  private urlValue: string
  private closed = false

  constructor(options: RemotePageDriverOptions) {
    this.rpc = options.rpc
    this.pageId = options.pageId
    this.records = options.records
    this.urlValue = options.initialUrl
  }

  get url(): string {
    return this.urlValue
  }

  isClosed(): boolean {
    return this.closed
  }

  /** Event state machine hook: update the cached URL after a URL event/navigation reply. */
  applyUrl(url: string): void {
    this.urlValue = url
  }

  /** Event state machine hook: mark this page closed without calling the child. */
  markClosed(): void {
    this.closed = true
  }

  async title(timeout: number, options?: DriverCallOptions): Promise<string> {
    const { value } = await this.rpc.call(
      'page.title',
      { pageId: this.pageId, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    return value.title
  }

  async goto(url: string, timeout: number, options?: DriverCallOptions): Promise<NavResponse> {
    const mark = this.records.mark()
    const { value } = await this.rpc.call(
      'page.goto',
      { pageId: this.pageId, url, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    if (value === null) throw new DriverError('the call failed')
    const records = this.records.since(mark)
    const blocked = this.blockedFrom(records, value.url, value.status, value.download)
    // RPC NavResult only includes blocked/download when present. blocked is always derived
    // from the proxy records above; download passes through as parsed (navResponse supplies
    // the KT dataclass default false when it is absent).
    const result = navResponse({
      url: value.url,
      status: value.status,
      blocked,
      download: value.download
    })
    this.applyUrl(result.url)
    return result
  }

  async history(
    step: string,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<NavResponse | null> {
    const mark = this.records.mark()
    const { value } = await this.rpc.call(
      'page.history',
      { pageId: this.pageId, step, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    const records = this.records.since(mark)
    if (value === null) return null
    const blocked = this.blockedFrom(records, value.url, value.status, value.download)
    const result = navResponse({
      url: value.url,
      status: value.status,
      blocked,
      download: value.download
    })
    this.applyUrl(result.url)
    return result
  }

  async waitForLoad(timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.waitForLoad',
      { pageId: this.pageId, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async snapshot(timeout: number, boxes?: boolean, options?: DriverCallOptions): Promise<string> {
    const { value } = await this.rpc.call(
      'page.snapshot',
      {
        pageId: this.pageId,
        ...(boxes === undefined ? {} : { boxes }),
        timeout
      },
      { signal: options?.signal, timeoutS: timeout }
    )
    return value.snapshot
  }

  async probe(script: string, timeout: number, options?: DriverCallOptions): Promise<ProbeFrames> {
    const { value } = await this.rpc.call(
      'page.probe',
      { pageId: this.pageId, script, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    return probeFrames({ results: value.results, failed: value.failed })
  }

  async frameViews(
    refs: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<Record<string, FrameView>> {
    const { value } = await this.rpc.call(
      'page.frameViews',
      { pageId: this.pageId, refs: [...refs], timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    const out: Record<string, FrameView> = {}
    for (const [key, view] of Object.entries(value)) {
      out[key] = frameView({ url: view.url, doc: view.doc })
    }
    return out
  }

  async evaluate(expression: string, arg: unknown, options: EvaluateOptions): Promise<unknown> {
    this.validateEvaluateArg(arg)
    const ref = options.ref
    const { value } = await this.rpc.call(
      'page.evaluate',
      {
        pageId: this.pageId,
        expression,
        arg,
        ...(ref === undefined || ref === null ? {} : { ref }),
        timeout: options.timeout
      },
      { signal: options.signal, timeoutS: options.timeout }
    )
    try {
      return parsePlaywrightValue(value)
    } catch (error) {
      if (error instanceof PlaywrightValueError) {
        throw new DriverError('the call failed', { detail: error.message })
      }
      throw error
    }
  }

  async content(
    maxChars: number,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<PageContent> {
    const { value } = await this.rpc.call(
      'page.content',
      { pageId: this.pageId, maxChars, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    // Host always sends all three (Host.ts page.content okFor); a missing one cannot come from
    // a correct child, so it fails closed instead of defaulting.
    if (
      value.htmlChars === undefined ||
      value.textChars === undefined ||
      value.passwords === undefined
    ) {
      throw this.rpc.failProtocol()
    }
    return pageContent({
      html: value.html,
      text: value.text,
      htmlChars: value.htmlChars,
      textChars: value.textChars,
      passwords: value.passwords
    })
  }

  async refCount(ref: string, timeout: number, options?: DriverCallOptions): Promise<number> {
    const { value } = await this.rpc.call(
      'page.refCount',
      { pageId: this.pageId, ref, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    return value.count
  }

  async click(ref: string, options: ClickOptions): Promise<void> {
    await this.rpc.call(
      'page.click',
      {
        pageId: this.pageId,
        ref,
        button: options.button,
        clickCount: options.clickCount,
        modifiers: [...options.modifiers],
        timeout: options.timeout
      },
      { signal: options.signal, timeoutS: options.timeout }
    )
  }

  async clickAt(x: number, y: number, options: ClickOptions): Promise<void> {
    await this.rpc.call(
      'page.clickAt',
      {
        pageId: this.pageId,
        x,
        y,
        button: options.button,
        clickCount: options.clickCount,
        modifiers: [...options.modifiers],
        timeout: options.timeout
      },
      { signal: options.signal, timeoutS: options.timeout }
    )
  }

  async hover(ref: string, timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.hover',
      { pageId: this.pageId, ref, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async hoverAt(x: number, y: number, timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.hoverAt',
      { pageId: this.pageId, x, y, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async fill(
    ref: string,
    text: string,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    await this.rpc.call(
      'page.fill',
      { pageId: this.pageId, ref, text, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async typeText(
    ref: string,
    text: string,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    await this.rpc.call(
      'page.typeText',
      { pageId: this.pageId, ref, text, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async press(
    ref: string | null,
    key: string,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    await this.rpc.call(
      'page.press',
      { pageId: this.pageId, ref, key, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async select(
    ref: string,
    labels: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<string[]> {
    const { value } = await this.rpc.call(
      'page.select',
      { pageId: this.pageId, ref, labels: [...labels], timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    return [...value.selected]
  }

  async setChecked(
    ref: string,
    checked: boolean,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    await this.rpc.call(
      'page.setChecked',
      { pageId: this.pageId, ref, checked, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async scrollIntoView(ref: string, timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.scrollIntoView',
      { pageId: this.pageId, ref, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async wheel(dx: number, dy: number, timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.wheel',
      { pageId: this.pageId, dx, dy, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async drag(
    ref: string,
    toRef: string,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    await this.rpc.call(
      'page.drag',
      { pageId: this.pageId, ref, toRef, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async dragBetween(
    start: string | readonly [number, number],
    end: string | readonly [number, number],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    const startParam: string | [number, number] =
      typeof start === 'string' ? start : [start[0], start[1]]
    const endParam: string | [number, number] = typeof end === 'string' ? end : [end[0], end[1]]
    await this.rpc.call(
      'page.dragBetween',
      { pageId: this.pageId, start: startParam, end: endParam, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async chooseFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    await this.rpc.call(
      'page.chooseFiles',
      { pageId: this.pageId, ref, files: [...files], timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async setInputFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void> {
    try {
      await this.rpc.call(
        'page.setInputFiles',
        { pageId: this.pageId, ref, files: [...files], timeout },
        { signal: options?.signal, timeoutS: timeout }
      )
    } catch (error) {
      if (error instanceof DriverError) {
        const text = error.detail.toLowerCase()
        if (text.includes('htmlinputelement') || text.includes('not an input')) {
          throw new NotFileInputError(`${ref} is not a file input`)
        }
      }
      throw error
    }
  }

  async waitForText(text: string, options: WaitForTextOptions): Promise<void> {
    await this.rpc.call(
      'page.waitForText',
      { pageId: this.pageId, text, gone: options.gone, timeout: options.timeout },
      { signal: options.signal, timeoutS: options.timeout }
    )
  }

  async screenshot(options: ScreenshotOptions): Promise<Uint8Array> {
    const ref = options.ref
    const quality = options.quality
    const { body } = await this.rpc.call(
      'page.screenshot',
      {
        pageId: this.pageId,
        ...(ref === undefined || ref === null ? {} : { ref }),
        fullPage: options.fullPage,
        maxHeight: options.maxHeight,
        imageType: options.imageType,
        ...(quality === undefined || quality === null ? {} : { quality }),
        timeout: options.timeout
      },
      { signal: options.signal, timeoutS: options.timeout }
    )
    return new Uint8Array(body)
  }

  async bringToFront(timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.bringToFront',
      { pageId: this.pageId, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
  }

  async close(timeout: number, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'page.close',
      { pageId: this.pageId, timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    this.markClosed()
  }

  async typeChecked(
    ref: string,
    text: string,
    allow: (url: string) => boolean,
    options: TypeCheckedOptions
  ): Promise<string> {
    const { value: begin } = await this.rpc.call(
      'typeChecked.begin',
      { pageId: this.pageId, ref, timeout: options.timeout },
      { signal: options.signal, timeoutS: options.timeout }
    )
    const token = begin.token
    const frameUrl = begin.frameUrl
    const remainingMs = begin.remainingMs
    let allowed: boolean
    try {
      allowed = allow(frameUrl)
    } catch (error) {
      await this.abortTypeChecked(token)
      throw error
    }
    if (!allowed) {
      await this.abortTypeChecked(token)
      return frameUrl
    }
    const commitTimeoutS = Math.min(remainingMs, options.timeout * 1000) / 1000
    try {
      const { value } = await this.rpc.call(
        'typeChecked.commit',
        { pageId: this.pageId, token, text },
        { signal: options.signal, timeoutS: commitTimeoutS }
      )
      return value.url
    } catch (error) {
      await this.abortTypeChecked(token)
      throw error
    }
  }

  private async abortTypeChecked(token: string): Promise<void> {
    try {
      await this.rpc.call('typeChecked.abort', { pageId: this.pageId, token })
    } catch {
      /* abort is best effort and never changes the original outcome */
    }
  }

  private validateEvaluateArg(arg: unknown): void {
    const seen = new Set<object>()
    const visit = (value: unknown): void => {
      if (value === undefined) throw new DriverError('the call failed')
      if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
        throw new DriverError('the call failed')
      }
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new DriverError('the call failed')
        return
      }
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return
      if (typeof value !== 'object') throw new DriverError('the call failed')
      if (seen.has(value)) throw new DriverError('the call failed')
      if (Array.isArray(value)) {
        seen.add(value)
        for (const item of value) visit(item)
        seen.delete(value)
        return
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) throw new DriverError('the call failed')
      if (Object.getOwnPropertySymbols(value).length > 0) throw new DriverError('the call failed')
      seen.add(value)
      for (const entry of Object.entries(value)) visit(entry[1])
      seen.delete(value)
    }
    visit(arg)
  }

  private blockedFrom(
    records: readonly EgressRecord[],
    finalUrl: string,
    status: number | null,
    download: boolean | undefined
  ): string | null {
    if (download === true || status === null) return null
    const endpoint = endpointOf(finalUrl)
    const host = endpoint[0]
    const port = endpoint[1]
    if (host === '' || port === 0) return null
    let last: EgressRecord | undefined
    for (const record of records) {
      if (record.host === host && record.port === port) last = record
    }
    if (last === undefined) return null
    if (!(last.blocked || last.code === 'upstream' || last.code === 'resolve_failed')) {
      return null
    }
    return blockedStatusForCode(last.code) === status ? last.code : null
  }
}

const OVERSIZED_DIALOG_MESSAGE = '[dialog message too long to display]'

export type RemoteDialogDriverOptions = Readonly<{
  rpc: RemoteRpc
  event: DialogOpenedEvent
}>

export class RemoteDialogDriver implements DialogDriver {
  readonly kind: string
  readonly message: string
  readonly defaultValue: string
  private readonly rpc: RemoteRpc
  private readonly dialogId: string

  constructor(options: RemoteDialogDriverOptions) {
    this.rpc = options.rpc
    this.dialogId = options.event.dialogId
    this.kind = options.event.kind
    this.message = options.event.message === null ? OVERSIZED_DIALOG_MESSAGE : options.event.message
    this.defaultValue = options.event.defaultValue === null ? '' : options.event.defaultValue
  }

  async accept(text?: string | null, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'dialog.accept',
      {
        dialogId: this.dialogId,
        ...(text !== null && text !== undefined ? { text } : {})
      },
      { signal: options?.signal }
    )
  }

  async dismiss(options?: DriverCallOptions): Promise<void> {
    await this.rpc.call('dialog.dismiss', { dialogId: this.dialogId }, { signal: options?.signal })
  }
}

export type RemoteDownloadDriverOptions = Readonly<{
  rpc: RemoteRpc
  event: DownloadStartedEvent
}>

export class RemoteDownloadDriver implements DownloadDriver {
  readonly suggestedFilename: string
  readonly url: string
  private readonly rpc: RemoteRpc
  private readonly downloadId: string

  constructor(options: RemoteDownloadDriverOptions) {
    this.rpc = options.rpc
    this.downloadId = options.event.downloadId
    this.suggestedFilename =
      options.event.suggestedFilename === null ? '' : options.event.suggestedFilename
    this.url = options.event.url === null ? '' : options.event.url
  }

  async saveAs(path: string, options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'download.saveAs',
      { downloadId: this.downloadId, path },
      { signal: options?.signal }
    )
  }

  async cancel(options?: DriverCallOptions): Promise<void> {
    await this.rpc.call(
      'download.cancel',
      { downloadId: this.downloadId },
      { signal: options?.signal }
    )
  }
}

export type RemoteLaunchedProcess = Readonly<{
  exited(): boolean
  kill(): Promise<void>
  close(): Promise<unknown>
}>

export type RemoteBrowserDriverOptions = Readonly<{
  server: RemoteRpcServer
  sink: EventSink
  records: ProxyRecordSource
  processes: RemoteLaunchedProcess
  logger: RemoteRpcLogger
}>

type RemoteDialogRecord = {
  driver: RemoteDialogDriver
  pageId: string
}

type RemoteDownloadRecord = {
  driver: RemoteDownloadDriver
  receivedBytes: number
  totalBytes: number
  state: string | null
}

export class RemoteBrowserDriver {
  private readonly server: RemoteRpcServer
  private readonly sink: EventSink
  private readonly records: ProxyRecordSource
  private readonly processes: RemoteLaunchedProcess
  private readonly logger: RemoteRpcLogger
  private readonly rpc: RemoteRpc
  private readonly pagesMap = new Map<string, RemotePageDriver>()
  private readonly closedPages = new Map<string, RemotePageDriver>()
  private readonly dialogs = new Map<string, RemoteDialogRecord>()
  private readonly downloads = new Map<string, RemoteDownloadRecord>()
  private disconnected = false
  private closing = false
  private contextClosed = false
  private serverClosed = false
  private processesClosePromise: Promise<unknown> | null = null
  private killPromise: Promise<void> | null = null

  constructor(options: RemoteBrowserDriverOptions) {
    this.server = options.server
    this.sink = options.sink
    this.records = options.records
    this.processes = options.processes
    this.logger = options.logger
    this.rpc = createRemoteRpc(options.server, {
      onEvent: (event) => {
        this.handleEvent(event)
      },
      onDead: (cause) => {
        this.onDead(cause)
      },
      logger: options.logger
    })
  }

  pages(): PageDriver[] {
    return [...this.pagesMap.values()]
  }

  isConnected(): boolean {
    return this.server.state === 'ready' && !this.disconnected && !this.contextClosed
  }

  async responsive(timeout: number, options?: DriverCallOptions): Promise<boolean> {
    if (!this.isConnected()) return false
    try {
      const { value } = await this.rpc.call(
        'browser.responsive',
        { timeout },
        { signal: options?.signal, timeoutS: timeout }
      )
      return value.responsive
    } catch (error) {
      // KT lets cancellation propagate and answers False for every Playwright error (K724-732).
      // Cancellation is decided by our own signal, never by error text the child sent back.
      if (options?.signal?.aborted === true) throw error
      if (error instanceof DriverError) return false
      throw error
    }
  }

  async processIds(): Promise<number[]> {
    const { value } = await this.rpc.call('browser.processIds', {})
    return [...value.pids]
  }

  async newPage(timeout: number, options?: DriverCallOptions): Promise<PageDriver> {
    const { value } = await this.rpc.call(
      'browser.newPage',
      { timeout },
      { signal: options?.signal, timeoutS: timeout }
    )
    const page = this.pagesMap.get(value.pageId)
    if (page !== undefined) return page
    const closed = this.closedPages.get(value.pageId)
    if (closed !== undefined) return closed
    throw this.rpc.failProtocol()
  }

  async downscale(
    data: Uint8Array,
    maxBytes: number,
    options?: { signal?: AbortSignal }
  ): Promise<Uint8Array | null> {
    const { value, body } = await this.rpc.call(
      'image.downscale',
      { maxBytes },
      { signal: options?.signal, body: data }
    )
    if (value.bytes === null) return null
    if (body.length > maxBytes) throw this.rpc.failProtocol()
    return Uint8Array.from(body)
  }

  private rememberClosedPage(pageId: string, page: RemotePageDriver): void {
    this.closedPages.delete(pageId)
    this.closedPages.set(pageId, page)
    while (this.closedPages.size > 64) {
      const oldest = this.closedPages.keys().next().value
      if (oldest === undefined) break
      this.closedPages.delete(oldest)
    }
  }

  async configure(
    config: Readonly<{
      proxyPort: number
      viewport: readonly [number, number] | Readonly<{ width: number; height: number }>
    }>,
    options?: DriverCallOptions
  ): Promise<void> {
    const rawViewport = config.viewport
    const viewport =
      'width' in rawViewport
        ? { width: rawViewport.width, height: rawViewport.height }
        : { width: rawViewport[0], height: rawViewport[1] }
    const { value } = await this.rpc.call(
      'browser.configure',
      { proxyPort: config.proxyPort, viewport },
      { signal: options?.signal }
    )
    if (value.ok !== true) throw new DriverError('the call failed')
  }

  async closeContext(options?: DriverCallOptions): Promise<void> {
    this.beginClosing()
    try {
      await this.rpc.call('browser.closeContext', {}, { signal: options?.signal })
    } catch (error) {
      if (!(error instanceof DriverDisconnectedError)) throw error
    }
    this.contextClosed = true
    this.cleanupRemainingPages('browser close context left pages')
  }

  async closeBrowser(options?: DriverCallOptions): Promise<void> {
    this.beginClosing()
    if (this.server.state === 'ready') {
      try {
        await this.rpc.call('browser.quit', {}, { signal: options?.signal })
      } catch (error) {
        if (!(error instanceof DriverDisconnectedError)) throw error
      }
    }
    this.closeServerOnce()
    this.cleanupRemainingPages('browser close left pages')
    await this.waitForProcessesClose(options?.signal)
    if (!this.processes.exited()) {
      throw new DriverError('the call failed', {
        detail: 'the browser processes did not exit'
      })
    }
  }

  async stop(): Promise<void> {
    this.beginClosing()
    this.closeServerOnce()
    this.cleanupRemainingPages('browser stop left pages')
    await this.waitForProcessesClose()
    if (!this.processes.exited()) {
      throw new DriverError('the call failed', {
        detail: 'the browser processes did not exit'
      })
    }
  }

  kill(): Promise<void> {
    try {
      this.beginClosing()
    } catch (error) {
      this.warn('browser beginClosing failed', error)
    }
    if (this.killPromise !== null) return this.killPromise
    let killing: Promise<void>
    try {
      killing = Promise.resolve(this.processes.kill()).then(
        () => undefined,
        (error) => {
          this.warn('browser process kill failed', error)
        }
      )
    } catch (error) {
      this.warn('browser process kill failed', error)
      killing = Promise.resolve()
    }
    this.closeServerOnce()
    this.cleanupRemainingPages('browser kill left pages')
    this.killPromise = killing
    return killing
  }

  exited(): boolean {
    return this.processes.exited()
  }

  private beginClosing(): void {
    if (this.closing) return
    this.closing = true
    this.rpc.beginClosing()
  }

  private closeServerOnce(): void {
    if (this.serverClosed) return
    this.serverClosed = true
    try {
      this.server.close()
    } catch (error) {
      this.warn('browser pipe close failed', error)
    }
  }

  private startProcessesClose(): Promise<unknown> {
    if (this.processesClosePromise === null) {
      try {
        this.processesClosePromise = Promise.resolve(this.processes.close())
      } catch (error) {
        this.processesClosePromise = Promise.reject(error)
      }
      void this.processesClosePromise.catch(() => undefined)
    }
    return this.processesClosePromise
  }

  private waitForProcessesClose(signal?: AbortSignal): Promise<unknown> {
    const closing = this.startProcessesClose()
    if (signal === undefined) return closing
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new WaitCancelledError())
    }
    return new Promise<unknown>((resolve, reject) => {
      let settled = false
      const onAbort = (): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(signal.reason ?? new WaitCancelledError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      closing.then(
        (value) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }

  private cleanupRemainingPages(reason: string): void {
    const snapshot = [...this.pagesMap.entries()]
    if (snapshot.length > 0) this.warn(reason, snapshot.length)
    for (let index = snapshot.length - 1; index >= 0; index -= 1) {
      const entry = snapshot[index]
      if (entry === undefined) continue
      const [pageId, page] = entry
      this.pagesMap.delete(pageId)
      page.markClosed()
      this.callSink('pageClosed', () => {
        this.sink.pageClosed(page)
      })
    }
    this.dialogs.clear()
    this.downloads.clear()
  }

  private warn(message: string, ...rest: unknown[]): void {
    try {
      this.logger.warning(message, ...rest)
    } catch {
      /* logger failures must not affect the state machine */
    }
  }

  private callSink(label: string, callback: () => void): void {
    try {
      callback()
    } catch (error) {
      this.warn(`sink ${label} failed`, error)
    }
  }

  private handleEvent(event: BrowserRpcEvent): void {
    if (this.disconnected) return
    switch (event.event) {
      case 'page.opened': {
        const params = event.params
        if (this.pagesMap.has(params.pageId)) {
          this.rpc.failProtocol()
          return
        }
        const page = new RemotePageDriver({
          rpc: this.rpc,
          pageId: params.pageId,
          initialUrl: params.url === null ? '' : params.url,
          records: this.records
        })
        this.pagesMap.set(params.pageId, page)
        this.callSink('pageOpened', () => {
          this.sink.pageOpened(page)
        })
        if (params.openerId !== undefined) {
          const opener = this.pagesMap.get(params.openerId)
          if (opener === undefined) {
            this.warn('page.opened opener not found', params.pageId, params.openerId)
          } else {
            this.callSink('popupOpened', () => {
              this.sink.popupOpened(opener, page)
            })
          }
        }
        return
      }
      case 'page.closed': {
        const page = this.pagesMap.get(event.params.pageId)
        if (page === undefined) {
          this.warn('page.closed for unknown page', event.params.pageId)
          return
        }
        page.markClosed()
        this.pagesMap.delete(event.params.pageId)
        this.rememberClosedPage(event.params.pageId, page)
        for (const [dialogId, record] of [...this.dialogs]) {
          if (record.pageId === event.params.pageId) this.dialogs.delete(dialogId)
        }
        this.callSink('pageClosed', () => {
          this.sink.pageClosed(page)
        })
        return
      }
      case 'page.url': {
        const params = event.params
        const page = this.pagesMap.get(params.pageId)
        if (page === undefined) {
          this.warn('page.url for unknown page', params.pageId)
          return
        }
        if (params.url === null) this.warn('page.url is oversized', params.pageId)
        page.applyUrl(params.url === null ? '' : params.url)
        return
      }
      case 'navigation.started': {
        const params = event.params
        const page = this.pagesMap.get(params.pageId)
        if (page === undefined) {
          this.warn('navigation.started for unknown page', params.pageId)
          return
        }
        const url = params.url ?? null
        this.callSink('navigationStarted', () => {
          this.sink.navigationStarted(page, url)
        })
        return
      }
      case 'window.opening': {
        const page = this.pagesMap.get(event.params.pageId)
        if (page === undefined) {
          this.warn('window.opening for unknown page', event.params.pageId)
          return
        }
        this.callSink('windowOpening', () => {
          this.sink.windowOpening(page)
        })
        return
      }
      case 'dialog.opened': {
        const params = event.params
        if (this.dialogs.has(params.dialogId)) {
          this.rpc.failProtocol()
          return
        }
        const page = this.pagesMap.get(params.pageId)
        if (page === undefined) {
          try {
            void this.rpc
              .call('dialog.dismiss', { dialogId: params.dialogId })
              .catch(() => undefined)
          } catch {
            /* best-effort dismiss */
          }
          this.warn('dialog.opened for unknown page', params.pageId, params.dialogId)
          return
        }
        const dialog = new RemoteDialogDriver({ rpc: this.rpc, event: params })
        this.dialogs.set(params.dialogId, { driver: dialog, pageId: params.pageId })
        this.callSink('dialogOpened', () => {
          this.sink.dialogOpened(page, dialog)
        })
        return
      }
      case 'download.started': {
        const params = event.params
        if (this.downloads.has(params.downloadId)) {
          this.rpc.failProtocol()
          return
        }
        const page = this.pagesMap.get(params.pageId)
        if (page === undefined) {
          try {
            void this.rpc
              .call('download.cancel', { downloadId: params.downloadId })
              .catch(() => undefined)
          } catch {
            /* best-effort cancel */
          }
          this.warn('download.started for unknown page', params.pageId, params.downloadId)
          return
        }
        const download = new RemoteDownloadDriver({ rpc: this.rpc, event: params })
        this.downloads.set(params.downloadId, {
          driver: download,
          receivedBytes: 0,
          totalBytes: 0,
          state: null
        })
        this.callSink('downloadStarted', () => {
          this.sink.downloadStarted(page, download)
        })
        return
      }
      case 'download.progress': {
        const record = this.downloads.get(event.params.downloadId)
        if (record === undefined) return
        record.receivedBytes = event.params.receivedBytes
        record.totalBytes = event.params.totalBytes
        return
      }
      case 'download.finished': {
        const record = this.downloads.get(event.params.downloadId)
        if (record === undefined) return
        record.receivedBytes = event.params.receivedBytes
        record.state = event.params.state
        this.downloads.delete(event.params.downloadId)
        return
      }
      case 'browser.disconnected': {
        this.warn(
          'browser.disconnected event ignored; onTerminated handles disconnection',
          event.params.reason
        )
        return
      }
    }
  }

  private onDead(cause: RemoteRpcDeadCause): void {
    if (this.disconnected) return
    this.disconnected = true
    void cause
    try {
      void this.startProcessesClose().catch(() => undefined)
    } catch {
      /* best-effort close */
    }
    const snapshot = [...this.pagesMap.entries()]
    for (const [pageId, page] of snapshot) {
      this.pagesMap.delete(pageId)
      page.markClosed()
      this.callSink('pageClosed', () => {
        this.sink.pageClosed(page)
      })
    }
    this.dialogs.clear()
    this.downloads.clear()
    this.callSink('disconnected', () => {
      this.sink.disconnected()
    })
  }
}
