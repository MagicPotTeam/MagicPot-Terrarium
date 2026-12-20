/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/tabs.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Tab bookkeeping: stable ids, the active tab, and tabs opened since the last result.
 */

import { NoTabError } from './agentThreadBrowserErrors'
import type { PageDriver } from './agentThreadBrowserProtocol'
import { pyRepr } from './agentThreadBrowserSecrets'

export const NO_TAB_HINT = 'open one with browser_tabs new or browser_navigate'

/** One page with its session id and the document id its refs were recorded on. */
export class Tab {
  readonly id: string
  readonly page: PageDriver
  docId: unknown = null
  readonly openedByPage: boolean
  readonly notes: string[] = []

  constructor(id: string, page: PageDriver, openedByPage = false) {
    this.id = id
    this.page = page
    this.openedByPage = openedByPage
  }
}

/**
 * Tabs `t1`, `t2`, ... in opening order; ids are never reused. The most recently opened tab
 * becomes active. Closing the active tab activates the most recently active remaining tab.
 */
export class TabRegistry {
  private counter = 0
  private readonly tabs = new Map<string, Tab>()
  private history: string[] = []
  private opened: string[] = []

  get size(): number {
    return this.tabs.size
  }

  [Symbol.iterator](): Iterator<Tab> {
    return [...this.tabs.values()][Symbol.iterator]()
  }

  get active(): Tab | null {
    return this.history.length > 0
      ? (this.tabs.get(this.history[this.history.length - 1]) ?? null)
      : null
  }

  /** The tab for `page`, or `null`. */
  find(page: PageDriver): Tab | null {
    for (const tab of this.tabs.values()) if (tab.page === page) return tab
    return null
  }

  /** Register `page` (idempotent) and make it active; `openedByPage` reports once. */
  add(page: PageDriver, options: { openedByPage?: boolean } = {}): Tab {
    let tab = this.find(page)
    if (tab === null) {
      this.counter += 1
      tab = new Tab(`t${this.counter}`, page, options.openedByPage ?? false)
      this.tabs.set(tab.id, tab)
      if (tab.openedByPage) this.opened.push(tab.id)
    }
    this.select(tab.id)
    return tab
  }

  /** The tab `tabId`, or the active tab; raises `NoTabError`. */
  get(tabId?: string | null): Tab {
    if (tabId === null || tabId === undefined) {
      const tab = this.active
      if (tab === null) throw new NoTabError(`no tab is open; ${NO_TAB_HINT}`)
      return tab
    }
    const tab = this.tabs.get(tabId)
    if (tab === undefined) {
      const known = [...this.tabs.keys()].join(', ') || 'none'
      throw new NoTabError(`no tab ${pyRepr(tabId)} (open tabs: ${known})`)
    }
    return tab
  }

  /** Make `tabId` active. */
  select(tabId: string): Tab {
    const tab = this.get(tabId)
    this.history = this.history.filter((id) => id !== tabId)
    this.history.push(tabId)
    return tab
  }

  /** Forget the tab of `page`; returns it, or `null` when unknown. */
  remove(page: PageDriver): Tab | null {
    const tab = this.find(page)
    if (tab === null) return null
    this.tabs.delete(tab.id)
    this.history = this.history.filter((id) => id !== tab.id)
    this.opened = this.opened.filter((id) => id !== tab.id)
    return tab
  }

  /** Tabs a page opened since the last call, still open, oldest first. */
  drainOpened(): Tab[] {
    const opened = this.opened
      .filter((id) => this.tabs.has(id))
      .map((id) => this.tabs.get(id) as Tab)
    this.opened = []
    return opened
  }

  /** Forget every tab; the id counter keeps counting. */
  clear(): void {
    this.tabs.clear()
    this.history = []
    this.opened = []
  }
}
