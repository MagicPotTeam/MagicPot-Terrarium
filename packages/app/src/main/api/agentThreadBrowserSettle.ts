/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/settle.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Waiting for a page to settle after an action: navigation grace, then DOM quiescence. Never
 * waits for network idle. Python asyncio.wait_for/Events map to the injected BatchRuntime
 * race + NavigationSignal + AbortSignal, so tests never wait on real time.
 */

import { defaultBatchRuntime, type BatchRuntime } from './agentThreadBrowserActions'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import { pyWaitForCoroutine, withAbortSignal } from './agentThreadBrowserPyAsync'
import type { PageDriver } from './agentThreadBrowserProtocol'

export const NAV_GRACE_S = 0.15
export const QUIET_MS = 150
export const CAP_S = 2.0
export const ATTEMPTS = 3
export const MIN_STEP_S = 0.05

export const QUIET_JS = `([quietMs, capMs]) => new Promise((resolve) => {
  const start = performance.now();
  let last = start;
  const observer = new MutationObserver(() => { last = performance.now(); });
  observer.observe(document, {subtree: true, childList: true, attributes: true, characterData: true});
  const tick = () => {
    const now = performance.now();
    if (now - last >= quietMs) { observer.disconnect(); resolve("quiet"); }
    else if (now - start >= capMs) { observer.disconnect(); resolve("cap"); }
    else setTimeout(tick, 25);
  };
  setTimeout(tick, 25);
})`

/** Python `asyncio.Event` shape used for navigation start notifications. */
export interface NavigationSignal {
  isSet(): boolean
  wait(): Promise<void>
}

export class Settled {
  readonly reason: string
  readonly navigated: boolean
  readonly elapsed: number

  constructor(reason: string, navigated: boolean, elapsed: number) {
    this.reason = reason
    this.navigated = navigated
    this.elapsed = elapsed
  }
}

export type SettleOptions = {
  grace?: number
  quietMs?: number
  cap?: number
  clock?: () => number
  runtime?: BatchRuntime
  signal?: AbortSignal
}

const abortErrorFor = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')

const isLoss = (error: unknown): boolean =>
  pyIsInstance(error, 'DriverDisconnectedError') || pyIsInstance(error, 'PageClosedError')

const waitNavigation = (navigation: NavigationSignal, signal: AbortSignal): Promise<void> => {
  const base = Promise.resolve().then(() =>
    (navigation.wait as (s?: AbortSignal) => Promise<void>)(signal)
  )
  return withAbortSignal(base, signal)
}

async function loadPage(
  page: PageDriver,
  remaining: number,
  runtime: BatchRuntime,
  signal?: AbortSignal
): Promise<void> {
  if (remaining <= 0) return
  try {
    await pyWaitForCoroutine(
      (sig) =>
        withAbortSignal(
          Promise.resolve().then(() => page.waitForLoad(remaining, { signal: sig })),
          sig
        ),
      remaining + MIN_STEP_S,
      { runtime, signal }
    )
  } catch (error) {
    if (signal?.aborted || pyIsInstance(error, 'CancelledError')) throw abortErrorFor(signal)
    if (pyIsInstance(error, 'TimeoutError')) return
    if (isLoss(error)) throw error
    if (pyIsInstance(error, 'ContextDestroyedError') || pyIsInstance(error, 'DriverError')) return
    throw error
  }
}

/**
 * Wait for `page` to settle; `navigation` is set when one starts. Only a lost browser or a
 * closed page raises; every other failure ends the wait with reason `error`.
 */
export async function settle(
  page: PageDriver,
  navigation: NavigationSignal,
  options: SettleOptions = {}
): Promise<Settled> {
  const grace = options.grace ?? NAV_GRACE_S
  const quietMs = options.quietMs ?? QUIET_MS
  const cap = options.cap ?? CAP_S
  const runtime = options.runtime ?? defaultBatchRuntime
  const clock = options.clock ?? (() => runtime.now())
  const signal = options.signal
  const start = clock()
  const left = (): number => cap - (clock() - start)
  if (signal?.aborted) throw abortErrorFor(signal)
  try {
    await pyWaitForCoroutine(
      (sig) => waitNavigation(navigation, sig),
      Math.min(grace, Math.max(left(), 0)),
      { runtime, signal }
    )
  } catch (error) {
    if (signal?.aborted || pyIsInstance(error, 'CancelledError')) throw abortErrorFor(signal)
    if (!pyIsInstance(error, 'TimeoutError')) throw error
  }
  let navigated = navigation.isSet()
  let reason = 'cap'
  if (navigated) await loadPage(page, left(), runtime, signal)
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const remaining = left()
    if (remaining <= 0) break
    try {
      const value = await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() =>
              page.evaluate(QUIET_JS, [quietMs, Math.trunc(remaining * 1000)], {
                ref: null,
                timeout: remaining + MIN_STEP_S,
                signal: sig
              })
            ),
            sig
          ),
        remaining + MIN_STEP_S,
        { runtime, signal }
      )
      reason = typeof value === 'string' ? value : (value as never)
      break
    } catch (error) {
      if (signal?.aborted || pyIsInstance(error, 'CancelledError')) throw abortErrorFor(signal)
      if (pyIsInstance(error, 'ContextDestroyedError')) {
        navigated = true
        await loadPage(page, left(), runtime, signal)
        continue
      }
      if (isLoss(error)) throw error
      if (pyIsInstance(error, 'TimeoutError')) {
        reason = 'cap'
        break
      }
      if (pyIsInstance(error, 'DriverError')) {
        reason = 'error'
        break
      }
      throw error
    }
  }
  if (reason !== 'quiet' && reason !== 'cap') reason = 'error'
  return new Settled(reason, navigated, clock() - start)
}
