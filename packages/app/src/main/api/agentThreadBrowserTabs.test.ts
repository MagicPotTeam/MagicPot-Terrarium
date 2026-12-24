/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_tabs.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
import { describe, expect, it } from 'vitest'
import { NoTabError } from './agentThreadBrowserErrors'
import { TabRegistry } from './agentThreadBrowserTabs'
import type { PageDriver } from './agentThreadBrowserProtocol'

class Page {
  url = 'about:blank'
}
const page = (): PageDriver => new Page() as unknown as PageDriver

describe('tabs', () => {
  it('test_ids_count_up_and_are_never_reused', () => {
    const tabs = new TabRegistry()
    const a = page()
    const b = page()
    expect([tabs.add(a).id, tabs.add(b).id, tabs.add(a).id]).toEqual(['t1', 't2', 't1'])
    tabs.remove(b)
    expect(tabs.add(page()).id).toBe('t3')
    tabs.clear()
    expect(tabs.size).toBe(0)
    expect(tabs.active).toBeNull()
    expect(tabs.add(page()).id).toBe('t4')
  })

  it('test_newest_is_active_and_closing_it_returns_to_the_last_active', () => {
    const tabs = new TabRegistry()
    const pages = [page(), page(), page()]
    for (const p of pages) tabs.add(p)
    tabs.select('t1')
    tabs.select('t3')
    expect(tabs.active?.id).toBe('t3')
    tabs.remove(pages[2])
    expect(tabs.active?.id).toBe('t1')
    tabs.remove(pages[0])
    expect(tabs.active?.id).toBe('t2')
    tabs.remove(pages[1])
    expect(tabs.active).toBeNull()
    expect(tabs.remove(pages[1])).toBeNull()
  })

  it('test_get_without_tabs_and_unknown_ids', () => {
    const tabs = new TabRegistry()
    let error: unknown
    try {
      tabs.get()
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(NoTabError)
    expect((error as Error).message).toContain('no tab is open; open one with')
    tabs.add(page())
    expect(() => tabs.get('t7')).toThrow(/no tab 't7' \(open tabs: t1\)/)
    expect(tabs.get('t1')).toBe(tabs.get())
  })

  it('test_opened_by_page_is_reported_once_and_only_while_open', () => {
    const tabs = new TabRegistry()
    tabs.add(page())
    const popup = page()
    const gone = page()
    tabs.add(popup, { openedByPage: true })
    tabs.add(gone, { openedByPage: true })
    tabs.remove(gone)
    expect(tabs.drainOpened().map((t) => t.id)).toEqual(['t2'])
    expect(tabs.drainOpened()).toEqual([])
    expect([...tabs].map((t) => t.id)).toEqual(['t1', 't2'])
    expect(tabs.find(popup)?.id).toBe('t2')
    expect(tabs.find(gone)).toBeNull()
  })
})
