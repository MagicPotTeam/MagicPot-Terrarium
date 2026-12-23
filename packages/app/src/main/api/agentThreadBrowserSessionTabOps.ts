/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/tab_ops.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-4: port of KT v2.2.7 session/tab_ops.py (complete). Installed on BrowserSession.prototype.
 */
import {
  BrowserTimeoutError,
  PageClosedError,
  TabLimitError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import {
  formatDialogs,
  formatDownloads,
  formatTabsOpened,
  joinSections,
  middle,
  oneLine,
  wrapUntrusted,
  LINE_TEXT,
  LINE_URL
} from './agentThreadBrowserResults'
import { CALL_MARGIN_S, READY, type BrowserResult } from './agentThreadBrowserSessionTypes'
import { BrowserResult as Result } from './agentThreadBrowserSessionTypes'
import type { Op } from './agentThreadBrowserSessionTypes'
import { NO_TAB_HINT, type Tab } from './agentThreadBrowserTabs'
import { createTask, discard, TaskCancelledError, type Task } from './agentThreadBrowserTasks'
import { pyWaitForFuture, withAbortSignal } from './agentThreadBrowserPyAsync'
import type { PageDriver } from './agentThreadBrowserProtocol'
import type { BrowserSession } from './agentThreadBrowserSession'
import { ActionFailedError } from './agentThreadBrowserErrors'

export const TITLES_ORIGIN = 'tab titles'

export interface SessionTabsApi {
  _open_tab(): Promise<Tab>
  _finish_late_open(opening: Task<PageDriver>, timeout: number): Promise<void>
  tabs_list(options?: { signal?: AbortSignal }): Promise<BrowserResult>
  _titles(tabs: Tab[]): Promise<string[]>
  _tabs_result(lead: string[], notes?: string[] | null): Promise<BrowserResult>
  tab_new(url?: string | null, options?: { signal?: AbortSignal }): Promise<BrowserResult>
  tab_select(tabId: string, options?: { signal?: AbortSignal }): Promise<BrowserResult>
  tab_close(tabId?: string | null, options?: { signal?: AbortSignal }): Promise<BrowserResult>
  close_browser(options?: { signal?: AbortSignal }): Promise<BrowserResult>
}

export function installSessionTabs(proto: BrowserSession): void {
  const awaitTask = async <T>(task: Task<T>): Promise<T> => {
    await task.completion
    if (task.cancelled && task.error === undefined) throw new TaskCancelledError()
    if (task.error !== undefined) throw task.error
    return task.value as T
  }

  proto._open_tab = async function (this: BrowserSession): Promise<Tab> {
    if (this.tabs.size >= this._maxTabs)
      throw new TabLimitError(
        `the limit of ${this._maxTabs} open tabs is reached; close a tab ` +
          'with browser_tabs close first'
      )
    const timeout: number = this.options.actionTimeoutS
    const browser = this._stack?.browser
    if (browser === null || browser === undefined) {
      const err = new Error("'NoneType' object has no attribute 'browser'")
      err.name = 'AttributeError'
      throw err
    }
    this._expectPage += 1
    const opening = createTask<PageDriver>((signal) =>
      withAbortSignal(
        Promise.resolve().then(() => browser.newPage(timeout, { signal })),
        signal
      )
    )
    let page: PageDriver
    try {
      page = await this._bounded(() => awaitTask(opening), timeout, 'opening a tab')
    } catch (error) {
      this._lateOpens += 1
      this._spawn(() => this._finish_late_open(opening, timeout))
      throw error
    }
    this._expectPage -= 1
    const admitted = this._admit_arrivals(page)
    if (admitted === null) {
      const err = new Error("'NoneType' object has no attribute 'id'")
      err.name = 'AttributeError'
      throw err
    }
    return admitted
  }

  proto._finish_late_open = async function (
    this: BrowserSession,
    opening: Task<PageDriver>,
    timeout: number
  ): Promise<void> {
    let own: PageDriver | null = null
    try {
      own = await pyWaitForFuture(opening, timeout + CALL_MARGIN_S, { runtime: this.runtime })
    } catch (error) {
      if (pyIsInstance(error, 'CancelledError')) throw error
      own = null
    } finally {
      this._expectPage -= 1
      this._lateOpens -= 1
      if (own !== null) {
        if (this._arrived.includes(own))
          this._arrived = this._arrived.filter((x: PageDriver) => x !== own)
        this._refusedPages.add(own)
        const late = own
        this._spawn(() => late.close(timeout))
      }
      if (!this._expectPage) {
        const arrived: PageDriver[] = this._arrived
        this._arrived = []
        for (const page of arrived) this._admit_by_page(page)
      }
    }
  }

  proto.tabs_list = async function (
    this: BrowserSession,
    options: { signal?: AbortSignal } = {}
  ): Promise<BrowserResult> {
    return await this.operation({ launch: false, signal: options.signal }, async () => {
      if (this._state !== READY)
        return new Result('No browser is running; it starts on the first browser call.', {
          tabs: [],
          active: null
        })
      return await this._tabs_result([])
    })
  }

  proto._titles = async function (this: BrowserSession, tabs: Tab[]): Promise<string[]> {
    const timeout: number = this.options.actionTimeoutS
    const tasks = tabs.map((tab) =>
      createTask((signal) =>
        withAbortSignal(
          Promise.resolve().then(() => tab.page.title(timeout)),
          signal
        )
      )
    )
    if (tasks.length > 0) {
      await this.runtime.waitFor(
        Promise.all(tasks.map((task) => task.completion)).then(() => undefined),
        timeout + CALL_MARGIN_S
      )
    }
    const titles: string[] = []
    for (const task of tasks) {
      if (!task.done) {
        discard(task)
        titles.push('')
      } else if (task.cancelled || task.error !== undefined) {
        titles.push('')
      } else {
        const value = task.value
        titles.push(typeof value === 'string' ? value : '')
      }
    }
    return titles
  }

  proto._tabs_result = async function (
    this: BrowserSession,
    lead: string[],
    notes: string[] | null = null
  ): Promise<BrowserResult> {
    const active = this.tabs.active
    const tabs: Tab[] = [...this.tabs]
    const titles = await this._titles(tabs)
    const lines: string[] = []
    const named: string[] = []
    const metaTabs: Array<{ tab: string; url: string }> = []
    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i]
      const title = titles[i]
      const marker = tab === active ? '*' : ' '
      lines.push(`${marker} ${this._header(tab, tab.page.url)}`)
      const line = this._line(title, LINE_TEXT, tab)
      if (line) named.push(`${tab.id}: "${line}"`)
      metaTabs.push({
        tab: tab.id,
        url: this._line(tab.page.url, LINE_URL, tab)
      })
    }
    const summary =
      active === null
        ? `No tab is open; ${NO_TAB_HINT}.`
        : `Tabs (${lines.length}, active ${active.id}):`
    const [events, eventNotes] = await this._events_text(null)
    const text = joinSections(
      ...lead,
      summary,
      ...lines,
      this._wrap(joinSections(...named, events), null, TITLES_ORIGIN),
      eventNotes,
      ...(notes ?? [])
    )
    const meta = { tabs: metaTabs, active: active ? active.id : null }
    return new Result(this._redact(text), meta)
  }

  proto.tab_new = async function (
    this: BrowserSession,
    url: string | null = null,
    options: { signal?: AbortSignal } = {}
  ): Promise<BrowserResult> {
    if (url !== null) url = this._check_url(url)
    return await this.operation({ signal: options.signal }, async (op: Op) => {
      if (this.dialogs.pending !== null) return this._pending_result(op)
      let tab: Tab
      if (op.launched && this.tabs.size === 1) {
        const active = this.tabs.active
        if (active === null) {
          const err = new Error("'NoneType' object has no attribute 'id'")
          err.name = 'AttributeError'
          throw err
        }
        tab = active
      } else tab = await this._open_tab()
      op.tab = tab
      if (url === null) return await this._tabs_result([], op.notes)
      return await this._go(op, tab, url, null, options.signal)
    })
  }

  proto.tab_select = async function (
    this: BrowserSession,
    tabId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<BrowserResult> {
    return await this.operation({ launch: false, signal: options.signal }, async (op: Op) => {
      const tab = this.tabs.select(tabId)
      op.tab = tab
      const timeout: number = this.options.actionTimeoutS
      await this._bounded(
        (sig) => tab.page.bringToFront(timeout, { signal: sig }),
        timeout,
        'showing the tab',
        options.signal
      )
      return await this._tabs_result([`Selected ${tab.id}.`])
    })
  }

  proto.tab_close = async function (
    this: BrowserSession,
    tabId: string | null = null,
    options: { signal?: AbortSignal } = {}
  ): Promise<BrowserResult> {
    return await this.operation({ launch: false, signal: options.signal }, async () => {
      const tab: Tab = this.tabs.get(tabId)
      const timeout: number = this.options.actionTimeoutS
      try {
        await this._bounded(
          (sig) => tab.page.close(timeout, { signal: sig }),
          timeout,
          'closing the tab',
          options.signal
        )
      } catch (error) {
        if (!pyIsInstance(error, 'PageClosedError')) throw error
      }
      if (this.tabs.remove(tab.page) !== null) this._forget_tab(tab)
      return await this._tabs_result([`Closed ${tab.id}.`])
    })
  }

  proto.close_browser = async function (
    this: BrowserSession,
    options: { signal?: AbortSignal } = {}
  ): Promise<BrowserResult> {
    return await this.operation({ launch: false, signal: options.signal }, async () => {
      const running = this._state === READY || this._stale.length > 0
      this._mark_lost(null)
      await this._teardown_stale()
      const message = running
        ? 'Closed the browser; the next browser call starts a fresh one.'
        : 'No browser was running.'
      return new Result(message, { closed: running })
    })
  }
}
