/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/navigation.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-3: port of KT v2.2.7 session/navigation.py (navigate / snapshot). Calls observing,
 * capture and tab_ops helpers on the BrowserSession host; those remain explicit
 * `not ported yet: <method>` stubs until B3h-4/B3h-5.
 */
import {
  ActionFailedError,
  ActionSpecError,
  BrowserTimeoutError,
  DialogOpenedError,
  DriverDisconnectedError,
  DriverError,
  NavigationBlockedError,
  NavigationError,
  PageClosedError,
  PageNavigatingError,
  TimeoutError as PyTimeoutError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import {
  blockedReason,
  endpointOf,
  hopNote,
  unreachable as unreachableText
} from './agentThreadBrowserEgress'
import type { EgressRecord } from './agentThreadBrowserEgress'
import { pyFormatG } from './agentThreadBrowserActions'
import type { NavResponse } from './agentThreadBrowserProtocol'
import type { PageDriver } from './agentThreadBrowserProtocol'
import { settle } from './agentThreadBrowserSettle'
import { UnknownRefError, addBoxes, type SnapshotRendered } from './agentThreadBrowserSnapshot'
import { pyRepr, pyStripText } from './agentThreadBrowserSecrets'
import { HISTORY_STEPS, Op, type BrowserResult } from './agentThreadBrowserSessionTypes'
import type { Tab } from './agentThreadBrowserTabs'
import type { BrowserSession } from './agentThreadBrowserSession'
import type { Observation } from './agentThreadBrowserObserve'

export type NavigateOptions = {
  action?: string | null
  tabId?: string | null
  signal?: AbortSignal
}
export type SnapshotOptions = {
  ref?: string | null
  depth?: number | bigint | null
  query?: string | null
  interactive?: boolean
  boxes?: boolean
  tabId?: string | null
  signal?: AbortSignal
}
type NavHost = BrowserSession

const NONE_LEFT: Readonly<Record<string, string>> = { back: 'earlier', forward: 'later' }

export class SessionNavigation {
  constructor(private readonly host: NavHost) {}

  async navigate(url: string | null = null, options: NavigateOptions = {}): Promise<BrowserResult> {
    const { action = null, tabId = null, signal } = options
    if ((url === null) === (action === null))
      throw new ActionSpecError('give either url or action (back, forward or reload)')
    if (action !== null && !(HISTORY_STEPS as readonly string[]).includes(action))
      throw new ActionSpecError(`action must be one of ${HISTORY_STEPS.join(', ')}`)
    let targetUrl: string | null = url
    if (url !== null) targetUrl = this._check_url(url)
    return await this.host.operation({ launch: true, signal }, async (op) => {
      if (this.host.dialogs.pending !== null) return this.host._pending_result(op)
      let tab: Tab
      if (targetUrl !== null && tabId === null && this.host.tabs.active === null)
        tab = await this.host._open_tab()
      else tab = this.host.tabs.get(tabId)
      op.tab = tab
      return await this._go(op, tab, targetUrl, action, signal)
    })
  }

  async _go(
    op: Op,
    tab: Tab,
    url: string | null,
    action: string | null,
    signal?: AbortSignal
  ): Promise<BrowserResult> {
    const target = url ?? `${action} in ${tab.id}`
    const timeout = this.host.options.navTimeoutS
    this.host._buffer_blocked()
    const mark = this.host._stack!.proxy.mark()
    this.host._nav_event(tab).clear()
    this.host._navUrls.set(tab.id, [])
    let response: NavResponse | null
    try {
      if (url !== null) {
        response = await this.host._call(
          tab,
          (sig?: AbortSignal) => tab.page.goto(url, timeout, { signal: sig }),
          timeout,
          `loading ${url}`,
          signal
        )
      } else {
        response = await this.host._call(
          tab,
          (sig?: AbortSignal) => tab.page.history(action as string, timeout, { signal: sig }),
          timeout,
          target,
          signal
        )
      }
    } catch (error) {
      if (pyIsInstance(error, 'DialogOpenedError')) return this.host._dialog_result(tab, op)
      if (pyIsInstance(error, 'BrowserTimeoutError') || pyIsInstance(error, 'TimeoutError')) {
        this._raise_if_blocked(target, mark, tab, null)
        throw new BrowserTimeoutError(
          `loading ${target} did not finish within ${pyFormatG(timeout)} s; take a ` +
            'snapshot to see how far it got'
        )
      }
      if (pyIsInstance(error, 'DriverDisconnectedError') || pyIsInstance(error, 'PageClosedError'))
        throw error
      if (pyIsInstance(error, 'DriverError')) {
        this._raise_if_blocked(target, mark, tab, null)
        const line = `Navigation failed: loading ${target} failed (${String(error)}).`
        const detail =
          typeof error === 'object' &&
          error !== null &&
          'detail' in error &&
          typeof error.detail === 'string'
            ? error.detail
            : ''
        return this.host._error_result(tab, op, line, detail)
      }
      throw error
    }
    if (response === null) {
      if (action === 'reload') {
        const err = new Error("'reload'")
        err.name = 'KeyError'
        throw err
      }
      throw new NavigationError(
        `there is no ${NONE_LEFT[action as string]} page in this tab's history`
      )
    }
    this._raise_if_blocked(target, mark, tab, response)
    const unreachable = this._unreachable(mark, response)
    if (unreachable) {
      const line = `Navigation failed: loading ${target} failed (${unreachable}).`
      return this.host._error_result(tab, op, line, '')
    }
    await this._settle_tab(tab, signal)
    let obs: Observation
    try {
      obs = await this.host._observe(tab, false, signal)
    } catch (error) {
      if (pyIsInstance(error, 'DialogOpenedError')) return this.host._dialog_result(tab, op)
      if (pyIsInstance(error, 'PageNavigatingError'))
        return this.host._error_result(tab, op, `Page not read: ${String(error)}.`, '')
      throw error
    }
    const [rendered, full] = await this.host._page_view(obs, op, signal)
    return await this.host._page_result(tab, obs, op, rendered, full)
  }

  _check_url(url: unknown): string {
    if (typeof url !== 'string' || !pyStripText(url))
      throw new ActionSpecError('url must be a non-empty http or https URL')
    const stripped = pyStripText(url)
    const decision = this.host.policy.checkUrl(stripped)
    if (!decision.allowed)
      throw new NavigationBlockedError(
        this.host._redact(`cannot open ${stripped}: ${decision.reason}`)
      )
    return stripped
  }

  _blocked_hops(urls: readonly string[], mark: number, tab: Tab): EgressRecord[] {
    if (this.host._stack === null) return []
    const chain = new Set<string>()
    for (const url of [...urls, ...(this.host._navUrls.get(tab.id) ?? [])]) {
      const [host, port] = endpointOf(url)
      if (host) chain.add(JSON.stringify([host, port]))
    }
    const blocked = this.host._stack.proxy
      .since(mark)
      .filter((r: EgressRecord) => r.blocked && chain.has(JSON.stringify([r.host, r.port])))
    if (blocked.length > 0) {
      this.host._buffer_blocked()
      this.host._blocked = this.host._blocked.filter(
        (r: EgressRecord) => !blocked.some((b: EgressRecord) => r === b)
      )
    }
    return blocked
  }

  _raise_if_blocked(target: string, mark: number, tab: Tab, response: NavResponse | null): void {
    const urls = response === null ? [target] : [target, response.url]
    const blocked = this._blocked_hops(urls, mark, tab)
    if (blocked.length === 0) return
    const record = blocked[blocked.length - 1]
    const hop = hopNote(record, target)
    throw new NavigationBlockedError(
      this.host._redact(
        `loading ${target} was blocked by the browser network policy${hop}: ` +
          `${blockedReason(record, this.host.policy)}`
      )
    )
  }

  _unreachable(mark: number, response: NavResponse): string {
    return unreachableText(this.host._stack!.proxy.since(mark), response.url, response.blocked)
  }

  async _settle_tab(tab: Tab, signal?: AbortSignal): Promise<void> {
    const event = this.host._nav_event(tab)
    try {
      await settle(tab.page, event, {
        grace: this.host.settleGrace,
        runtime: this.host.runtime,
        signal
      })
    } finally {
      event.clear()
    }
  }

  async snapshot(options: SnapshotOptions = {}): Promise<BrowserResult> {
    const {
      ref = null,
      depth = null,
      query = null,
      interactive = false,
      boxes = false,
      tabId = null,
      signal
    } = options
    let depthNumber: number | null = null
    if (depth !== null && depth !== undefined) {
      const parsed =
        typeof depth === 'bigint'
          ? depth
          : typeof depth === 'number' && Number.isInteger(depth)
            ? BigInt(depth)
            : null
      if (parsed === null || parsed < 1n)
        throw new ActionSpecError('depth must be a whole number of at least 1')
      depthNumber = Number(parsed)
    }
    return await this.host.operation({ launch: true, signal }, async (op) => {
      if (this.host.dialogs.pending !== null) return this.host._pending_result(op)
      const tab: Tab = this.host.tabs.get(tabId)
      op.tab = tab
      let obs: Observation
      try {
        obs = await this.host._observe(tab, boxes, signal)
      } catch (error) {
        if (pyIsInstance(error, 'PageNavigatingError'))
          return this.host._error_result(tab, op, `Snapshot not taken: ${String(error)}.`, '')
        throw error
      }
      let rendered: SnapshotRendered
      try {
        rendered = await this.host._render(
          addBoxes(obs.nodes, obs.boxes),
          {
            ref,
            depth: depthNumber,
            query,
            interactive,
            maxChars: this.host.options.snapshotMaxChars
          },
          signal
        )
      } catch (error) {
        if (error instanceof UnknownRefError)
          throw new ActionFailedError(
            `ref ${ref} is not on the page now; take a snapshot without ref to see current refs`
          )
        throw error
      }
      if (!rendered.text && query) {
        rendered = {
          text: `(nothing matches ${pyRepr(query)})`,
          totalLines: 0,
          cutLines: 0,
          cutRefs: 0,
          fingerprints: new Map()
        }
      }
      return await this.host._page_result(tab, obs, op, rendered, !interactive)
    })
  }
}

export type { PageDriver }
