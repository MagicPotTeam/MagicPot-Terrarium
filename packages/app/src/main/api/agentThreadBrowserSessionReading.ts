/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/reading.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-5b: port of KT v2.2.7 session/reading.py (complete). Installed on BrowserSession.prototype.
 * Private read pages are outside the tab registry; windows/dialogs/downloads/navigation are
 * intercepted through the Sink read* hooks. wait_for uses pyWaitForCoroutine/Future and
 * asyncio.wait/sleep uses runtime.waitFor (per B3h-3b); exceptions use pyIsInstance.
 */
import {
  ActionFailedError,
  ActionSpecError,
  BrowserTimeoutError,
  ConfigError,
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  NavigationBlockedError,
  NavigationError,
  PageClosedError,
  PageNavigatingError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import {
  blockedHops,
  hopNote,
  blockedReason,
  unreachable,
  type EgressRecord
} from './agentThreadBrowserEgress'
import type { BrowserOptions } from './agentThreadBrowserOptions'
import type {
  DialogDriver,
  DownloadDriver,
  PageContent,
  PageDriver
} from './agentThreadBrowserProtocol'
import { MIN_REDACT_LENGTH, valueForms, type SecretStore } from './agentThreadBrowserSecrets'
import { settle } from './agentThreadBrowserSettle'
import { cpLen, cpSlice } from './agentThreadBrowserSnapshot'
import { pyStripText } from './agentThreadBrowserSecrets'
import { pyFormatG } from './agentThreadBrowserActions'
import {
  CALL_MARGIN_S,
  NAV_CHAIN_MAX,
  WINDOW_WAIT_S,
  type Op,
  type Stack
} from './agentThreadBrowserSessionTypes'
import { TaskCancelledError, createTask, type Task } from './agentThreadBrowserTasks'
import { pyWaitForCoroutine, pyWaitForFuture, withAbortSignal } from './agentThreadBrowserPyAsync'
import { SessionEvent } from './agentThreadBrowserSessionLifecycle'
import type { BrowserSession } from './agentThreadBrowserSession'
import type { Tab } from './agentThreadBrowserTabs'

export const READ_MAX_CHARS = 1_000_000
export const READ_MAX_CHARS_LIMIT = 10_000_000

export class PageRead {
  readonly url: string
  readonly status: number | null
  readonly title: string
  readonly html: string
  readonly text: string
  readonly htmlTruncated: boolean
  readonly textTruncated: boolean
  constructor(
    url: string,
    status: number | null,
    title: string,
    html: string,
    text: string,
    htmlTruncated = false,
    textTruncated = false
  ) {
    this.url = url
    this.status = status
    this.title = title
    this.html = html
    this.text = text
    this.htmlTruncated = htmlTruncated
    this.textTruncated = textTruncated
  }
}

const yieldMacro = (runtime: { callSoon?: (fn: () => void) => void }): Promise<void> =>
  new Promise<void>((resolve) => {
    if (runtime.callSoon) runtime.callSoon(resolve)
    else setImmediate(resolve)
  })
const abortError = (signal?: AbortSignal): unknown => signal?.reason ?? new TaskCancelledError()
const raceSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    let done = false
    const onAbort = (): void => {
      if (done) return
      done = true
      void promise.catch(() => undefined)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}
const errorDetail = (error: unknown): string =>
  typeof error === 'object' &&
  error !== null &&
  'detail' in error &&
  typeof error.detail === 'string'
    ? error.detail
    : ''

const readLimit = (maxChars: unknown): number => {
  if (
    typeof maxChars !== 'number' ||
    !Number.isInteger(maxChars) ||
    maxChars < 1 ||
    maxChars > READ_MAX_CHARS_LIMIT
  )
    throw new ActionSpecError(`max_chars must be a whole number from 1 to ${READ_MAX_CHARS_LIMIT}`)
  return maxChars
}

const dropPartial = (text: string, forms: readonly string[]): string => {
  let longest = 0
  const textLen = cpLen(text)
  for (const form of forms) {
    const formLen = cpLen(form)
    for (let size = Math.min(formLen - 1, textLen); size > longest; size -= 1) {
      if (text.endsWith(cpSlice(form, 0, size))) {
        longest = size
        break
      }
    }
  }
  return longest > 0 ? cpSlice(text, 0, textLen - longest) : text
}

const cut = (
  redact: (text: string) => string,
  forms: readonly string[],
  raw: string,
  total: number,
  limit: number
): readonly [string, boolean] => {
  const cutFlag = total > limit || cpLen(raw) > limit
  let text = redact(cpSlice(raw, 0, limit))
  if (cutFlag) text = dropPartial(text, forms)
  if (cpLen(text) > limit) return [cpSlice(text, 0, limit), true]
  return [text, cutFlag]
}

export interface SessionReadingApi {
  _readOwned: WeakSet<PageDriver>
  _readPage: PageDriver | null
  _readNav: SessionEvent
  _readChain: string[]
  _readUrl: string
  _readMark: { stack: Stack; mark: number } | null
  _readWindows: number
  _readPopups: number
  _readArrived: SessionEvent
  _readDownloaded: boolean
  _readUndecided: Map<PageDriver, PageDriver | null>
  _readEndSignal: AbortSignal | undefined
  _init_read(): void
  read_page(url: unknown, options?: { maxChars?: unknown; signal?: AbortSignal }): Promise<PageRead>
  _read_target(url: unknown): string
  _open_read_page(op: Op, signal?: AbortSignal): Promise<PageDriver>
  _finish_late_read_open(opening: Task<PageDriver>, timeout: number): Promise<void>
  _read(page: PageDriver, url: string, limit: number, signal?: AbortSignal): Promise<PageRead>
  _read_call<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    what: string,
    signal?: AbortSignal
  ): Promise<T>
  _read_content(page: PageDriver, limit: number, signal?: AbortSignal): Promise<PageContent>
  _read_title(page: PageDriver, signal?: AbortSignal): Promise<string>
  _raise_read_blocked(target: string, mark: number, landed?: string | null): void
  _page_read(
    url: string,
    status: number | null,
    title: string,
    content: PageContent,
    limit: number
  ): PageRead
  _secret_forms(): string[]
  _await_read_windows(signal?: AbortSignal): Promise<void>
  _end_read(page: PageDriver): Promise<void>
  _close_read_page(page: PageDriver): Promise<void>
  _claim(page: PageDriver): void
  _read_claims(page: PageDriver): boolean
  _read_popup(opener: PageDriver, page: PageDriver): void
  _read_decide(page: PageDriver, stack?: Stack | null): void
  _read_dialog(page: PageDriver, dialog: DialogDriver): boolean
  _read_download(page: PageDriver, download: DownloadDriver): boolean
  _read_navigation(page: PageDriver, url: string | null): boolean
  _read_window(page: PageDriver): boolean
  _read_closed(page: PageDriver): void
}

export function installSessionReading(proto: BrowserSession): void {
  proto._init_read = function (this: BrowserSession): void {
    this._readOwned = new WeakSet()
    this._readPage = null
    this._readNav = new SessionEvent()
    this._readChain = []
    this._readUrl = ''
    this._readMark = null
    this._readWindows = 0
    this._readPopups = 0
    this._readArrived = new SessionEvent()
    this._readDownloaded = false
    this._readUndecided = new Map()
    this._readEndSignal = undefined
  }

  proto.read_page = async function (
    this: BrowserSession,
    url: unknown,
    options: { maxChars?: unknown; signal?: AbortSignal } = {}
  ): Promise<PageRead> {
    this._require_open()
    const target = this._read_target(url)
    const limit = readLimit(options.maxChars === undefined ? READ_MAX_CHARS : options.maxChars)
    return await this.operation({ quiet: true, signal: options.signal }, async (op: Op) => {
      const page = await this._open_read_page(op, options.signal)
      this._readEndSignal = options.signal
      try {
        const read = await this._read(page, target, limit, options.signal)
        await yieldMacro(this.runtime)
        await this._await_read_windows(options.signal)
        return read
      } finally {
        await yieldMacro(this.runtime)
        const endSignal = this._readEndSignal
        try {
          await this._end_read(page)
        } finally {
          void endSignal
          this._readEndSignal = undefined
        }
      }
    })
  }

  proto._read_target = function (this: BrowserSession, url: unknown): string {
    if (typeof url !== 'string' || !pyStripText(url))
      throw new ActionSpecError('url must be a non-empty http or https URL')
    const stripped = pyStripText(url)
    const decision = this.policy.checkUrl(stripped)
    if (!decision.allowed)
      throw new NavigationBlockedError(
        this._secrets.redact(`cannot open ${stripped}: ${decision.reason}`)
      )
    return stripped
  }

  proto._open_read_page = async function (
    this: BrowserSession,
    op: Op,
    signal?: AbortSignal
  ): Promise<PageDriver> {
    const timeout = this.options.actionTimeoutS
    const browser = op.stack?.browser
    if (browser === null || browser === undefined) {
      const err = new Error("'NoneType' object has no attribute 'browser'")
      err.name = 'AttributeError'
      throw err
    }
    this._expectPage += 1
    const opening = createTask<PageDriver>((sig) =>
      withAbortSignal(
        Promise.resolve().then(() => browser.newPage(timeout, { signal: sig })),
        sig
      )
    )
    let page: PageDriver
    try {
      page = await this._bounded(
        async () => {
          await opening.completion
          if (opening.error !== undefined) throw opening.error
          return opening.value as PageDriver
        },
        timeout,
        'opening a tab to read in',
        signal
      )
    } catch (error) {
      this._lateOpens += 1
      this._spawn(() => this._finish_late_read_open(opening, timeout))
      throw error
    }
    this._expectPage -= 1
    if (this._arrived.includes(page)) this._arrived = this._arrived.filter((p) => p !== page)
    this._admit_arrivals(null)
    this._readOwned.add(page)
    this._readPage = page
    this._readNav = new SessionEvent()
    this._readArrived = new SessionEvent()
    this._readChain = []
    this._readWindows = 0
    this._readPopups = 0
    this._readDownloaded = false
    return page
  }

  proto._finish_late_read_open = async function (
    this: BrowserSession,
    opening: Task<PageDriver>,
    timeout: number
  ): Promise<void> {
    let own: PageDriver | null = null
    let cancelError: unknown = null
    try {
      own = await pyWaitForFuture(opening, timeout + CALL_MARGIN_S, { runtime: this.runtime })
    } catch (error) {
      if (pyIsInstance(error, 'CancelledError')) cancelError = error
      else own = null
    } finally {
      this._expectPage -= 1
      this._lateOpens -= 1
      if (own !== null) {
        if (this._arrived.includes(own)) this._arrived = this._arrived.filter((p) => p !== own)
        this._readOwned.add(own)
        const late = own
        this._spawn(() => this._close_read_page(late))
      }
      if (this._expectPage === 0) {
        const arrived = this._arrived
        this._arrived = []
        for (const page of arrived) this._admit_by_page(page)
      }
    }
    if (cancelError !== null) throw cancelError
  }

  proto._read = async function (
    this: BrowserSession,
    page: PageDriver,
    url: string,
    limit: number,
    signal?: AbortSignal
  ): Promise<PageRead> {
    const stack = this._stack
    if (stack === null) {
      const err = new Error("'NoneType' object has no attribute 'proxy'")
      err.name = 'AttributeError'
      throw err
    }
    const mark = stack.proxy.mark()
    this._readMark = { stack, mark }
    this._readUrl = url
    const timeout = this.options.navTimeoutS
    let response
    try {
      response = await this._bounded(
        (callSignal) => page.goto(url, timeout, { signal: callSignal }),
        timeout,
        `loading ${url}`,
        signal
      )
    } catch (error) {
      if (pyIsInstance(error, 'TimeoutError')) {
        this._raise_read_blocked(url, mark)
        throw new BrowserTimeoutError(
          `loading ${url} did not finish within ${pyFormatG(timeout)} s`
        )
      }
      if (pyIsInstance(error, 'DriverDisconnectedError')) throw error
      if (pyIsInstance(error, 'PageClosedError'))
        throw new NavigationError('the page was closed during the read')
      if (pyIsInstance(error, 'DriverError')) {
        this._raise_read_blocked(url, mark)
        throw new NavigationError(`loading ${url} failed (${String(error)})`, {
          detail: errorDetail(error)
        })
      }
      throw error
    }
    this._raise_read_blocked(url, mark, response.url)
    if (response.download || (this._readDownloaded && response.status === null))
      throw new NavigationError(
        `loading ${url} started a download, which a page read does not keep`
      )
    const reason = unreachable(stack.proxy.since(mark), response.url, response.blocked)
    if (reason) throw new NavigationError(`loading ${url} failed (${reason})`)
    try {
      await settle(page, this._readNav, {
        grace: this.settleGrace,
        runtime: this.runtime,
        signal
      })
    } catch (error) {
      if (pyIsInstance(error, 'PageClosedError'))
        throw new NavigationError('the page was closed during the read')
      throw error
    }
    const content = await this._read_content(page, limit, signal)
    const title = await this._read_title(page, signal)
    this._raise_read_blocked(url, mark, page.url)
    return this._page_read(page.url, response.status, title, content, limit)
  }

  proto._read_call = async function <T>(
    this: BrowserSession,
    operation: (signal: AbortSignal) => Promise<T>,
    what: string,
    signal?: AbortSignal
  ): Promise<T> {
    const timeout = this.options.actionTimeoutS
    try {
      return await this._bounded((sig) => operation(sig), timeout, what, signal)
    } catch (error) {
      if (
        pyIsInstance(error, 'DriverDisconnectedError') ||
        pyIsInstance(error, 'ContextDestroyedError')
      )
        throw error
      if (pyIsInstance(error, 'PageClosedError'))
        throw new NavigationError('the page was closed during the read')
      if (pyIsInstance(error, 'DriverTimeoutError'))
        throw new BrowserTimeoutError(`${what} timed out after ${pyFormatG(timeout)} s`)
      if (pyIsInstance(error, 'DriverError'))
        throw new NavigationError(`${what} failed (${String(error)})`, {
          detail: errorDetail(error)
        })
      throw error
    }
  }

  proto._read_content = async function (
    this: BrowserSession,
    page: PageDriver,
    limit: number,
    signal?: AbortSignal
  ): Promise<PageContent> {
    const timeout = this.options.actionTimeoutS
    const read = (): Promise<PageContent> =>
      this._read_call(
        (sig) => page.content(limit, timeout, { signal: sig }),
        'reading the page',
        signal
      )
    try {
      return await read()
    } catch (error) {
      if (!pyIsInstance(error, 'ContextDestroyedError')) throw error
    }
    try {
      await this._read_call(
        (sig) => page.waitForLoad(timeout, { signal: sig }),
        'waiting for the new page',
        signal
      )
    } catch (error) {
      if (
        !pyIsInstance(error, 'BrowserTimeoutError') &&
        !pyIsInstance(error, 'ContextDestroyedError')
      )
        throw error
    }
    try {
      return await read()
    } catch (error) {
      if (pyIsInstance(error, 'ContextDestroyedError'))
        throw new PageNavigatingError('the page kept navigating; read it again')
      throw error
    }
  }

  proto._read_title = async function (
    this: BrowserSession,
    page: PageDriver,
    signal?: AbortSignal
  ): Promise<string> {
    const timeout = this.options.actionTimeoutS
    try {
      const title = await this._read_call(() => page.title(timeout), 'reading the title', signal)
      return title || ''
    } catch (error) {
      if (
        pyIsInstance(error, 'BrowserTimeoutError') ||
        pyIsInstance(error, 'ContextDestroyedError') ||
        pyIsInstance(error, 'NavigationError')
      )
        return ''
      throw error
    }
  }

  proto._raise_read_blocked = function (
    this: BrowserSession,
    target: string,
    mark: number,
    landed: string | null = null
  ): void {
    const stack = this._stack
    if (stack === null) return
    const urls = [target, ...this._readChain, ...(landed ? [landed] : [])]
    const blocked = blockedHops(stack.proxy.since(mark), urls)
    if (blocked.length === 0) return
    const record = blocked[blocked.length - 1]
    throw new NavigationBlockedError(
      this._secrets.redact(
        `loading ${target} was blocked by the browser network policy` +
          `${hopNote(record, target)}: ${blockedReason(record, this.policy)}`
      )
    )
  }

  proto._page_read = function (
    this: BrowserSession,
    url: string,
    status: number | null,
    title: string,
    content: PageContent,
    limit: number
  ): PageRead {
    const passwords = content.passwords
    const redact = (text: string): string => this._secrets.redact(text, passwords)
    const forms = [
      ...this._secret_forms(),
      ...passwords
        .filter((value) => cpLen(value) >= MIN_REDACT_LENGTH)
        .flatMap((value) => [...valueForms(value)])
    ]
    const [html, htmlCut] = cut(redact, forms, content.html, content.htmlChars, limit)
    const [text, textCut] = cut(redact, forms, content.text, content.textChars, limit)
    const [cutTitle] = cut(redact, forms, title, cpLen(title), limit)
    return new PageRead(redact(url), status, cutTitle, html, text, htmlCut, textCut)
  }

  proto._secret_forms = function (this: BrowserSession): string[] {
    const forms: string[] = []
    for (const name of this._secrets.names) {
      try {
        forms.push(...valueForms(this._secrets.resolve(name)))
      } catch (error) {
        if (pyIsInstance(error, 'ConfigError')) continue
        throw error
      }
    }
    return forms
  }

  proto._await_read_windows = async function (
    this: BrowserSession,
    signal?: AbortSignal
  ): Promise<void> {
    const deadline = this.runtime.now() + WINDOW_WAIT_S
    while (this._readPopups < this._readWindows && this.runtime.now() < deadline) {
      this._readArrived.clear()
      try {
        await pyWaitForCoroutine(
          (sig) => withAbortSignal(this._readArrived.wait(sig), sig),
          Math.max(0, deadline - this.runtime.now()),
          { runtime: this.runtime, signal }
        )
      } catch (error) {
        if (signal?.aborted && error === signal.reason) throw error
        if (pyIsInstance(error, 'TimeoutError')) break
        throw error
      }
    }
  }

  proto._end_read = async function (this: BrowserSession, page: PageDriver): Promise<void> {
    const started = this._readMark
    if (started !== null && started.stack === this._stack) {
      const urls = [this._readUrl, ...this._readChain, page.url]
      started.stack.proxy.forgetBlocked(blockedHops(started.stack.proxy.since(started.mark), urls))
    }
    this._readPage = null
    this._readChain = []
    this._readMark = null
    const closing = Promise.resolve().then(() => this._close_read_page(page))
    this._teardowns.add(closing)
    void closing.then(
      () => this._teardowns.delete(closing),
      () => this._teardowns.delete(closing)
    )
    await raceSignal(closing, this._readEndSignal)
  }

  proto._close_read_page = async function (this: BrowserSession, page: PageDriver): Promise<void> {
    const timeout = this.options.actionTimeoutS
    try {
      await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() => page.close(timeout, { signal: sig })),
            sig
          ),
        timeout + CALL_MARGIN_S,
        { runtime: this.runtime }
      )
    } catch (error) {
      this.logger.debug(
        "Closing a read's page failed",
        error instanceof Error ? error.name : String(error)
      )
    }
  }

  proto._claim = function (this: BrowserSession, page: PageDriver): void {
    this._readOwned.add(page)
    this._readPopups += 1
    this._readArrived.set()
    this._spawn(() => this._close_read_page(page))
  }

  proto._read_claims = function (this: BrowserSession, page: PageDriver): boolean {
    if (this._readOwned.has(page) || this._readUndecided.has(page)) return true
    if (this._readPage === null) return false
    if (this.tabs.find(page) !== null || this._refusedPages.has(page)) return false
    if (this._arrived.includes(page)) return false
    this._readUndecided.set(page, null)
    const stack = this._stack
    const schedule = this.runtime.callSoon ?? ((fn: () => void) => setImmediate(fn))
    schedule(() => this._read_decide(page, stack))
    return true
  }

  proto._read_popup = function (this: BrowserSession, opener: PageDriver, page: PageDriver): void {
    if (this._readUndecided.has(page)) this._readUndecided.set(page, opener)
  }

  proto._read_decide = function (
    this: BrowserSession,
    page: PageDriver,
    stack?: Stack | null
  ): void {
    if (!this._readUndecided.has(page)) return
    const opener = this._readUndecided.get(page) ?? null
    this._readUndecided.delete(page)
    if (stack !== undefined && stack !== null && stack !== this._stack) return
    if (opener !== null && !this._readOwned.has(opener)) this._on_page_opened(page)
    else this._claim(page)
  }

  proto._read_dialog = function (
    this: BrowserSession,
    page: PageDriver,
    dialog: DialogDriver
  ): boolean {
    this._read_decide(page)
    if (!this._readOwned.has(page)) return false
    this._spawn(() => dialog.dismiss())
    return true
  }

  proto._read_download = function (
    this: BrowserSession,
    page: PageDriver,
    download: DownloadDriver
  ): boolean {
    this._read_decide(page)
    if (!this._readOwned.has(page)) return false
    if (page === this._readPage) this._readDownloaded = true
    this._spawn(() => download.cancel())
    return true
  }

  proto._read_navigation = function (
    this: BrowserSession,
    page: PageDriver,
    url: string | null
  ): boolean {
    this._read_decide(page)
    if (!this._readOwned.has(page)) return false
    if (page === this._readPage) {
      this._readNav.set()
      if (url) {
        this._readChain.push(url)
        if (this._readChain.length > NAV_CHAIN_MAX)
          this._readChain.splice(0, this._readChain.length - NAV_CHAIN_MAX)
      }
    }
    return true
  }

  proto._read_window = function (this: BrowserSession, page: PageDriver): boolean {
    this._read_decide(page)
    if (!this._readOwned.has(page)) return false
    if (page === this._readPage) this._readWindows += 1
    return true
  }

  proto._read_closed = function (this: BrowserSession, page: PageDriver): void {
    this._readUndecided.delete(page)
    this._readOwned.delete(page)
  }

  // Sink.read* hooks (SessionLifecycle no-ops are shadowed here).
  proto.readClaims = function (this: BrowserSession, page: PageDriver): boolean {
    return this._read_claims(page)
  }
  proto.readClosed = function (this: BrowserSession, page: PageDriver): void {
    this._read_closed(page)
  }
  proto.readDialog = function (
    this: BrowserSession,
    page: PageDriver,
    dialog: DialogDriver
  ): boolean {
    return this._read_dialog(page, dialog)
  }
  proto.readDownload = function (
    this: BrowserSession,
    page: PageDriver,
    download: DownloadDriver
  ): boolean {
    return this._read_download(page, download)
  }
  proto.readNavigation = function (
    this: BrowserSession,
    page: PageDriver,
    url: string | null
  ): boolean {
    return this._read_navigation(page, url)
  }
  proto.readWindow = function (this: BrowserSession, page: PageDriver): boolean {
    return this._read_window(page)
  }
  proto.readPopup = function (this: BrowserSession, opener: PageDriver, page: PageDriver): void {
    this._read_popup(opener, page)
  }
}
