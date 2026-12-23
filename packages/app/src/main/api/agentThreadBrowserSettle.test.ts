/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_settle.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
import { describe, expect, it } from 'vitest'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError
} from './agentThreadBrowserErrors'
import { QUIET_JS, settle, type NavigationSignal } from './agentThreadBrowserSettle'
import type { BatchRuntime, BatchWaitResult } from './agentThreadBrowserActions'
import type { PageDriver } from './agentThreadBrowserProtocol'

class NavEvent implements NavigationSignal {
  private flag = false
  private resolvers: Array<() => void> = []
  set(): void {
    this.flag = true
    const r = this.resolvers
    this.resolvers = []
    for (const x of r) x()
  }
  isSet(): boolean {
    return this.flag
  }
  wait(): Promise<void> {
    if (this.flag) return Promise.resolve()
    return new Promise((resolve) => this.resolvers.push(resolve))
  }
}

class AutoRuntime implements BatchRuntime {
  time = 0
  now = () => this.time
  waitFor<T>(
    promise: Promise<T>,
    timeout: number,
    signal?: AbortSignal
  ): Promise<BatchWaitResult<T>> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (r: BatchWaitResult<T>): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolve(r)
      }
      const onAbort = (): void => finish({ status: 'aborted' })
      if (signal?.aborted) {
        finish({ status: 'aborted' })
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => finish({ status: 'value', value }),
        (error) => finish({ status: 'error', error })
      )
      if (timeout <= 0) {
        finish({ status: 'timeout' })
        return
      }
      let turns = 0
      const check = (): void => {
        if (settled) return
        if (turns++ < 20) {
          queueMicrotask(check)
          return
        }
        this.time += timeout
        finish({ status: 'timeout' })
      }
      queueMicrotask(check)
    })
  }
}

class Page {
  outcomes: unknown[]
  load: unknown
  calls: Array<[string, unknown]> = []
  constructor(...outcomes: unknown[]) {
    this.outcomes = outcomes
  }
  async evaluate(expression: string, arg: unknown, options: { timeout: number }): Promise<unknown> {
    expect(expression).toBe(QUIET_JS)
    this.calls.push(['evaluate', arg])
    const outcome = this.outcomes.length > 0 ? this.outcomes.shift() : 'quiet'
    if (outcome === 'hang') await new Promise(() => undefined)
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  async waitForLoad(): Promise<void> {
    this.calls.push(['load', null])
    if (this.load === 'hang') await new Promise(() => undefined)
    if (this.load instanceof Error) throw this.load
  }
}

const asPage = (p: Page): PageDriver => p as unknown as PageDriver
const runSettle = (page: Page, nav = new NavEvent(), opts: Record<string, unknown> = {}) =>
  settle(asPage(page), nav, { runtime: new AutoRuntime(), ...opts })

describe('settle', () => {
  it('test_quiet_page_returns_after_the_grace', async () => {
    const page = new Page('quiet')
    const started = performance.now()
    const result = await runSettle(page, new NavEvent(), { grace: 0.05, quietMs: 150, cap: 2.0 })
    expect(result.reason).toBe('quiet')
    expect(result.navigated).toBe(false)
    expect(result.elapsed).toBeGreaterThanOrEqual(0.05 - 1e-6)
    expect(performance.now() - started).toBeLessThan(1000)
    expect(page.calls).toHaveLength(1)
    const [kind, arg] = page.calls[0]
    expect(kind).toBe('evaluate')
    const [quietMs, capMs] = arg as [number, number]
    expect(quietMs).toBe(150)
    expect(capMs).toBeGreaterThan(1800)
    expect(capMs).toBeLessThanOrEqual(2000)
  })

  it('test_navigation_waits_for_the_load_first', async () => {
    const page = new Page('quiet')
    const nav = new NavEvent()
    nav.set()
    const result = await runSettle(page, nav, { grace: 1.0, cap: 2.0 })
    expect(result.navigated).toBe(true)
    expect(result.reason).toBe('quiet')
    expect(page.calls.map((c) => c[0])).toEqual(['load', 'evaluate'])
    expect(result.elapsed).toBeLessThan(0.5)
  })

  it('test_context_destroyed_mid_wait_is_retried_not_surfaced', async () => {
    const page = new Page(new ContextDestroyedError('gone'), 'quiet')
    const result = await runSettle(page, new NavEvent(), { grace: 0.001, cap: 2.0 })
    expect(result.reason).toBe('quiet')
    expect(result.navigated).toBe(true)
    expect(page.calls.map((c) => c[0])).toEqual(['evaluate', 'load', 'evaluate'])
  })

  it('test_repeated_navigation_gives_up_at_the_attempt_limit', async () => {
    const errors = Array.from({ length: 5 }, () => new ContextDestroyedError('gone'))
    const page = new Page(...errors)
    const result = await runSettle(page, new NavEvent(), { grace: 0.001, cap: 2.0 })
    expect(result.reason).toBe('cap')
    expect(result.navigated).toBe(true)
    expect(page.calls.filter((c) => c[0] === 'evaluate')).toHaveLength(3)
  })

  it('test_animated_page_hits_the_cap', async () => {
    expect(
      (await runSettle(new Page('cap'), new NavEvent(), { grace: 0.001, cap: 0.2 })).reason
    ).toBe('cap')
  })

  it('test_hung_script_is_bounded_by_the_cap', async () => {
    const started = performance.now()
    const result = await runSettle(new Page('hang'), new NavEvent(), { grace: 0.001, cap: 0.2 })
    expect(result.reason).toBe('cap')
    expect(performance.now() - started).toBeLessThan(600)
  })

  it('test_hung_load_is_bounded_by_the_cap', async () => {
    const nav = new NavEvent()
    nav.set()
    const page = new Page('quiet')
    page.load = 'hang'
    const result = await runSettle(page, nav, { grace: 0.001, cap: 0.2 })
    expect(result.reason).toBe('cap')
    expect(result.navigated).toBe(true)
    expect(result.elapsed).toBeLessThan(0.6)
  })

  it('test_other_failures_end_the_wait', async () => {
    const cases: Array<[unknown, string]> = [
      [new DriverTimeoutError('timed out'), 'cap'],
      [new DriverError('boom'), 'error'],
      [{ weird: 1 }, 'error']
    ]
    for (const [outcome, reason] of cases) {
      const result = await runSettle(new Page(outcome), new NavEvent(), { grace: 0.001, cap: 1.0 })
      expect(result.reason).toBe(reason)
    }
  })

  it('test_browser_or_tab_loss_propagates', async () => {
    for (const error of [new DriverDisconnectedError('dead'), new PageClosedError('closed')]) {
      await expect(
        runSettle(new Page(error), new NavEvent(), { grace: 0.001, cap: 1.0 })
      ).rejects.toBeInstanceOf(error.constructor as never)
      const nav = new NavEvent()
      nav.set()
      const page = new Page('quiet')
      page.load = error
      await expect(runSettle(page, nav, { grace: 0.001, cap: 1.0 })).rejects.toBeInstanceOf(
        error.constructor as never
      )
    }
  })

  it('test_load_errors_are_tolerated', async () => {
    const nav = new NavEvent()
    nav.set()
    for (const load of [new DriverError('load failed'), new ContextDestroyedError('again')]) {
      const page = new Page('quiet')
      page.load = load
      expect((await runSettle(page, nav, { grace: 0.001, cap: 1.0 })).reason).toBe('quiet')
    }
  })

  it('test_no_time_left_skips_the_script', async () => {
    const ticks = [0, 5, 5, 5, 5, 5, 5]
    let i = 0
    const page = new Page('quiet')
    const result = await runSettle(page, new NavEvent(), {
      grace: 0.001,
      cap: 2.0,
      clock: () => ticks[Math.min(i++, ticks.length - 1)]
    })
    expect(result.reason).toBe('cap')
    expect(page.calls).toEqual([])
  })
})

describe('B3h-3b settle wait_for zero', () => {
  it('own: navigation already set with remaining 0 still times out wait_for and skips script', async () => {
    let waitCalls = 0
    class SetNav implements NavigationSignal {
      isSet(): boolean {
        return true
      }
      async wait(): Promise<void> {
        waitCalls += 1
      }
    }
    const page = new Page('quiet')
    const ticks = [0, 1, 2, 3, 4, 5]
    let index = 0
    const result = await settle(asPage(page), new SetNav(), {
      runtime: new AutoRuntime(),
      grace: 0.1,
      cap: 0,
      clock: () => ticks[Math.min(index++, ticks.length - 1)]
    })
    expect(result.reason).toBe('cap')
    expect(result.navigated).toBe(true)
    expect(result.elapsed).toBe(4)
    expect(page.calls).toEqual([])
    expect(waitCalls).toBe(0)
  })
})
