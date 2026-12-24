/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/lifecycle.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-3: port of KT v2.2.7 session/lifecycle.py (state machine, FIFO lock, launch, staged
 * teardown, idle close, crashes, bounded runners). Runtime/clock/AbortSignal injected (B3d);
 * asyncio.shield -> tracked inner promise that outlives caller abort; CancelledError ->
 * AbortSignal reason / TaskCancelledError.
 */
import {
  defaultBatchRuntime,
  pyFormatG,
  type BatchRuntime,
  type BatchWaitResult
} from './agentThreadBrowserActions'
import {
  BrowserClosedError,
  BrowserError,
  BrowserLaunchError,
  BrowserStateLostError,
  BrowserTimeoutError,
  DialogOpenedError,
  DriverDisconnectedError,
  NoTabError,
  PageClosedError,
  TimeoutError as PyTimeoutError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import type {
  Driver,
  LaunchedProcesses,
  PageDriver,
  DialogDriver,
  DownloadDriver,
  BrowserDriver
} from './agentThreadBrowserProtocol'
import { NetworkPolicy, type ExternalCheck } from './agentThreadBrowserPolicy'
import { planLaunch } from './agentThreadBrowserLaunch'
import {
  claimProfile,
  forgetIfReleased,
  type ProfileClaim,
  type ProfileRuntime
} from './agentThreadBrowserProfiles'
import { LaunchSink, type SinkSession } from './agentThreadBrowserSessionSink'
import {
  CALL_MARGIN_S,
  CLOSED,
  DETAIL_MAX_CHARS,
  LAUNCHING,
  LOST_CRASH,
  LOST_HUNG,
  MAX_TABS,
  NAV_CHAIN_MAX,
  NEW,
  Op,
  PROBE_TIMEOUT_S,
  READY,
  Stack,
  WINDOW_WAIT_S
} from './agentThreadBrowserSessionTypes'
import { DialogManager, type DialogRecord } from './agentThreadBrowserDialogs'
import { Downloads } from './agentThreadBrowserDownloads'
import { BrowserFingerprintRefBook } from './agentThreadBrowserRefs'
import { TabRegistry, type Tab } from './agentThreadBrowserTabs'
import { createTask, discard, TaskCancelledError, type Task } from './agentThreadBrowserTasks'
import { cpSlice } from './agentThreadBrowserSnapshot'
import { pyWaitForCoroutine, withAbortSignal } from './agentThreadBrowserPyAsync'
import { SecretStore } from './agentThreadBrowserSecrets'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'
import type { EgressRecord } from './agentThreadBrowserEgress'
import type { BrowserOptions } from './agentThreadBrowserOptions'
import type { Observation } from './agentThreadBrowserObserve'
import type { BrowserResult } from './agentThreadBrowserSessionTypes'
import { planLaunch as defaultPlanLaunch, type BrowserLaunchPlan } from './agentThreadBrowserLaunch'

export const LOST_MESSAGE =
  'the browser closed unexpectedly during the call; its state was lost and the ' +
  'next call starts a fresh browser'
export type ProxyFactory = (policy: NetworkPolicy) => SessionProxy
export type SessionLogger = {
  debug(message: string, ...rest: unknown[]): void
  warning(message: string, ...rest: unknown[]): void
}
const abortErrorOf = (signal?: AbortSignal): unknown => signal?.reason ?? new TaskCancelledError()
const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw abortErrorOf(signal)
}
export const isCancellation = (error: unknown, signal?: AbortSignal): boolean =>
  (signal?.aborted === true && error === signal.reason) || error instanceof TaskCancelledError
export const isTimeoutError = (error: unknown): boolean => pyIsInstance(error, 'TimeoutError')

const closeLateDriver = async (driver: BrowserDriver): Promise<void> => {
  try {
    await driver.closeBrowser()
  } catch {
    try {
      await driver.kill()
    } catch {
      // best effort
    }
  }
}

async function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return await promise
  if (signal.aborted) throw abortErrorOf(signal)
  return await new Promise<T>((resolve, reject) => {
    let done = false
    const onAbort = (): void => {
      if (!done) {
        done = true
        reject(abortErrorOf(signal))
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (!done) {
          done = true
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        }
      },
      (error) => {
        if (!done) {
          done = true
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      }
    )
  })
}

/** asyncio.Lock FIFO with AbortSignal-aware waiters (wake-then-abort transfers the lock). */
export class FifoLock {
  busy = false
  waiters: Array<{ wake: () => void; cancelled: boolean; woken: boolean }> = []
  constructor(private readonly schedule: (fn: () => void) => void = (fn) => setImmediate(fn)) {}
  async acquire(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    if (!this.busy && this.waiters.length === 0) {
      this.busy = true
      return
    }
    await new Promise<void>((resolve, reject) => {
      const entry = { wake: () => undefined as void, cancelled: false, woken: false }
      entry.wake = () => {
        entry.woken = true
        this.schedule(() => {
          signal?.removeEventListener('abort', onAbort)
          if (signal?.aborted) {
            this.release()
            reject(abortErrorOf(signal))
          } else resolve()
        })
      }
      const onAbort = (): void => {
        if (entry.woken) return
        entry.cancelled = true
        this.waiters = this.waiters.filter((w) => w !== entry)
        reject(abortErrorOf(signal))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(entry)
    })
  }
  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift() as { wake: () => void; cancelled: boolean; woken: boolean }
      if (!next.cancelled) {
        next.wake()
        return
      }
    }
    this.busy = false
  }
}

export class SessionEvent {
  private flag = false
  private waiters: Array<() => void> = []
  isSet(): boolean {
    return this.flag
  }
  set(): void {
    if (this.flag) return
    this.flag = true
    for (const w of this.waiters.splice(0)) w()
  }
  clear(): void {
    this.flag = false
  }
  wait(signal?: AbortSignal): Promise<void> {
    if (this.flag) return Promise.resolve()
    return new Promise((resolve, reject) => {
      let done = false
      const onSet = (): void => {
        if (done) return
        done = true
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        if (done) return
        done = true
        this.waiters = this.waiters.filter((w) => w !== onSet)
        reject(abortErrorOf(signal))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(onSet)
    })
  }
}

export type LifecycleInit = {
  driver: Driver
  externalCheck?: ExternalCheck | null
  stageTimeout: number
  downloads: Downloads
  proxyFactory: ProxyFactory
  runtime?: BatchRuntime
}
export type OperationOptions = { launch?: boolean; quiet?: boolean; signal?: AbortSignal }

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface SessionLifecycle extends SinkSession {
  close_browser(options?: { signal?: AbortSignal }): Promise<BrowserResult>
  _redact(text: string, tab?: Tab | null): string
  readClaims(page: PageDriver): boolean
  readClosed(page: PageDriver): void
  readDialog(page: PageDriver, dialog: DialogDriver): boolean
  readDownload(page: PageDriver, download: DownloadDriver): boolean
  readNavigation(page: PageDriver, url: string | null): boolean
  readWindow(page: PageDriver): boolean
  readPopup(opener: PageDriver, page: PageDriver): void
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class SessionLifecycle {
  options!: BrowserOptions
  logger!: SessionLogger
  planLaunchFn: (
    options: BrowserOptions,
    proxyServer: string,
    opts?: { bundledOnly?: boolean }
  ) => BrowserLaunchPlan = defaultPlanLaunch
  closeTimeout = 0
  settleGrace = 0
  driver!: Driver
  bundledOnly = false
  proxyFactory!: ProxyFactory
  externalCheck: ExternalCheck | null = null
  stageTimeout = 0
  downloads!: Downloads
  dialogs!: DialogManager
  tabs!: TabRegistry
  refs!: BrowserFingerprintRefBook
  lock!: FifoLock
  runtime!: BatchRuntime
  clock!: () => number
  _state: string = NEW
  _generation = 0
  _stack: Stack | null = null
  _stale: Stack[] = []
  _lost: string | null = null
  _launchTask: Task<Stack> | null = null
  _idleTask: Task<void> | null = null
  _closeTask: Task<void> | null = null
  _closeDeadline = 0
  _liveStacks = new Set<Stack>()
  _cleanupTask: Task<void> | null = null
  _teardowns = new Set<Promise<void>>()
  _kills = new Set<Promise<void>>()
  _background = new Set<Promise<void>>()
  _expectPage = 0
  _lateOpens = 0
  _maxTabs = MAX_TABS
  _refusedTabs = 0
  _windowsDue = 0
  _windowsEarly = 0
  _windowArrived = new SessionEvent()
  _refusedPages = new Set<PageDriver>()
  _arrived: PageDriver[] = []
  _nav: Map<string, SessionEvent> = new Map()
  _navUrls: Map<string, string[]> = new Map()
  _navCounts: Map<string, number> = new Map()
  _last: Map<string, Observation> = new Map()
  _blocked: EgressRecord[] = []
  secrets!: SecretStore
  private readonly opSignals = new WeakMap<Op, AbortSignal | undefined>()

  initLifecycle(init: LifecycleInit): void {
    this.driver = init.driver
    this.runtime = init.runtime ?? defaultBatchRuntime
    this.clock = () => this.runtime.now()
    this.bundledOnly = false
    this.proxyFactory = init.proxyFactory
    this.externalCheck = init.externalCheck ?? null
    this.stageTimeout = init.stageTimeout
    this.lock = new FifoLock((fn) => {
      if (this.runtime.callSoon) this.runtime.callSoon(fn)
      else setImmediate(fn)
    })
    this._state = NEW
    this._generation = 0
    this._stack = null
    this._stale = []
    this._lost = null
    this._launchTask = null
    this._idleTask = null
    this._closeTask = null
    this._closeDeadline = 0
    this._liveStacks = new Set()
    this._cleanupTask = null
    this._teardowns = new Set()
    this._kills = new Set()
    this._background = new Set()
    this._expectPage = 0
    this._lateOpens = 0
    this._maxTabs = MAX_TABS
    this._refusedTabs = 0
    this._windowsDue = 0
    this._windowsEarly = 0
    this._windowArrived = new SessionEvent()
    this._refusedPages = new Set()
    this._arrived = []
    this._nav = new Map()
    this._navUrls = new Map()
    this._navCounts = new Map()
    this._last = new Map()
    this._blocked = []
    this.tabs = new TabRegistry()
    this.refs = new BrowserFingerprintRefBook()
    this.dialogs = new DialogManager(undefined, { runtime: this.runtime })
    this.downloads = init.downloads
  }
  get state(): string {
    return this._state
  }
  get generation(): number {
    return this._generation
  }
  get policy(): NetworkPolicy {
    return this.options.networkPolicy(this.externalCheck)
  }
  onPageOpened(page: PageDriver): void {
    this._on_page_opened(page)
  }
  onPageClosed(page: PageDriver): void {
    this._on_page_closed(page)
  }
  onDialog(page: PageDriver, dialog: DialogDriver): void {
    this._on_dialog(page, dialog)
  }
  startDownload(download: DownloadDriver): void {
    this.downloads.start(download)
  }
  onNavigation(page: PageDriver, url: string | null): void {
    this._on_navigation(page, url)
  }
  onWindowOpening(page: PageDriver): void {
    this._on_window_opening(page)
  }
  markLost(reason: string): void {
    this._mark_lost(reason)
  }
  cleanUpSoon(): void {
    this._clean_up_soon()
  }

  async process_ids(): Promise<number[]> {
    const stack = this._stack
    if (stack === null || stack.browser === null) return []
    try {
      return await pyWaitForCoroutine(
        (sig) => withAbortSignal(stack.browser!.processIds(), sig),
        this.options.actionTimeoutS,
        { runtime: this.runtime }
      )
    } catch (error) {
      if (pyIsInstance(error, 'CancelledError')) throw error
      this.logger.debug('Reading browser process ids failed', error)
      return []
    }
  }
  async processIds(): Promise<number[]> {
    return await this.process_ids()
  }
  async drop_connections(): Promise<void> {
    const stack = this._stack
    if (stack !== null) await stack.proxy.dropConnections()
  }
  async dropConnections(): Promise<void> {
    await this.drop_connections()
  }
  async require_bundled(required: boolean): Promise<void> {
    this.bundledOnly = required
    const stack = this._stack
    if (required && stack !== null && !stack.bundledOnly) await this.close_browser()
  }
  async requireBundled(required: boolean): Promise<void> {
    await this.require_bundled(required)
  }
  async rejudge_connections(): Promise<number> {
    const stack = this._stack
    return stack === null ? 0 : await stack.proxy.rejudge()
  }
  async rejudgeConnections(): Promise<number> {
    return await this.rejudge_connections()
  }
  _require_open(): void {
    if (this._state === CLOSED) throw new BrowserClosedError('the browser session is closed')
  }

  async operation<T>(options: OperationOptions, body: (op: Op) => Promise<T>): Promise<T> {
    const launch = options.launch ?? true
    const quiet = options.quiet ?? false
    const signal = options.signal
    this._require_open()
    const op = new Op()
    op.downloadsMark = this.downloads.started
    op.quiet = quiet
    this.opSignals.set(op, signal)
    await this.lock.acquire(signal)
    try {
      this._require_open()
      this._cancel_idle()
      try {
        if (launch) await this._ensure_ready(op, signal)
        op.stack = this._stack
        return await body(op)
      } catch (error) {
        if (isCancellation(error, signal)) {
          if (op.tab !== null) this.refs.reset(op.tab.id)
          throw error
        }
        if (isTimeoutError(error)) await this._drop_if_unresponsive(op)
        throw this._operation_error(error, op)
      } finally {
        this._schedule_idle()
      }
    } finally {
      this.lock.release()
    }
  }
  private async _drop_if_unresponsive(op: Op): Promise<void> {
    const stack = op.stack
    if (stack === null || stack !== this._stack || stack.browser === null) return
    const controller = new AbortController()
    const signal = this.opSignals.get(op)
    let responsive: boolean
    try {
      responsive = await raceSignal(
        stack.browser.responsive(PROBE_TIMEOUT_S, { signal: controller.signal }),
        signal
      )
    } catch (error) {
      controller.abort(error)
      throw error
    }
    if (responsive) return
    if (this._stack !== stack || this._state === CLOSED) return
    this.logger.warning('The browser stopped responding; killing it')
    this._mark_lost(LOST_HUNG)
    await this._kill(stack.browser)
  }

  private _operation_error(error: unknown, op: Op): unknown {
    let exc = error
    let lost = op.stack !== null && this._stack !== op.stack
    if (pyIsInstance(exc, 'DriverDisconnectedError') && !lost) {
      this._mark_lost(LOST_CRASH)
      lost = true
    }
    if (
      lost &&
      !pyIsInstance(exc, 'BrowserStateLostError') &&
      !pyIsInstance(exc, 'BrowserClosedError')
    ) {
      exc =
        this._state === CLOSED
          ? new BrowserClosedError('the browser session was closed during the call')
          : new BrowserStateLostError(LOST_MESSAGE)
    } else if (pyIsInstance(exc, 'PageClosedError')) {
      exc = new NoTabError('the tab was closed during the call')
    }
    if (pyIsInstance(exc, 'BrowserError')) {
      const err = exc as BrowserError
      err.withText((text) => this._redact(text))
      err.detail = cpSlice(err.detail, 0, DETAIL_MAX_CHARS)
    }
    return exc
  }

  async _ensure_ready(op: Op, signal?: AbortSignal): Promise<void> {
    if (
      this._state === READY &&
      this._stack !== null &&
      this._stack.browser !== null &&
      this._stack.browser.isConnected()
    ) {
      this._note_lost(op)
      return
    }
    if (this._state === READY) this._mark_lost(LOST_CRASH)
    await this._teardown_stale(signal)
    this._require_open()
    throwIfAborted(signal)
    this._generation += 1
    this._state = LAUNCHING
    const generation = this._generation
    const task = createTask<Stack>((sig) => this._launch(generation, sig))
    this._launchTask = task
    let callerCancelled = false
    const onAbort = (): void => {
      callerCancelled = true
      task.cancel()
    }
    if (signal?.aborted) {
      callerCancelled = true
      task.cancel()
    } else signal?.addEventListener('abort', onAbort, { once: true })
    let stack: Stack
    try {
      await task.completion
      if (callerCancelled || task.cancelled) {
        if (this._state === CLOSED && !callerCancelled && !signal?.aborted)
          throw new BrowserClosedError('the browser session was closed')
        throw callerCancelled
          ? (signal?.reason ?? new TaskCancelledError())
          : new TaskCancelledError()
      }
      if (task.error !== undefined) throw task.error
      stack = task.value as Stack
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this._launchTask = null
      if (this._state === LAUNCHING && !(task.done && !task.cancelled && task.error === undefined))
        this._state = NEW
    }
    if (this._state === CLOSED) {
      await this._teardown(stack)
      throw new BrowserClosedError('the browser session was closed')
    }
    this._stack = stack
    this._state = READY
    op.launched = true
    this._note_lost(op)
  }

  _note_lost(op: Op): void {
    if (this._lost && !op.quiet) {
      op.notes.push(
        `Browser state was lost (${this._lost}); a fresh browser was started, so ` +
          'earlier tabs, refs, logins and page state are gone.'
      )
      this._lost = null
    }
  }

  private profileRuntime(signal?: AbortSignal): ProfileRuntime {
    return {
      now: () => this.runtime.now(),
      sleep: async (seconds: number) => {
        const outcome = await this.runtime.waitFor(
          new Promise<never>(() => undefined),
          seconds,
          signal
        )
        if (outcome.status === 'aborted') throw abortErrorOf(signal)
        if (outcome.status === 'error') throw outcome.error
      }
    }
  }

  async _launch(generation: number, signal?: AbortSignal): Promise<Stack> {
    let claim: ProfileClaim | null = null
    if (this.options.profileDir !== null)
      claim = await claimProfile(this.options.profileDir, this.profileRuntime(signal))
    let stack: Stack
    try {
      stack = new Stack(this.proxyFactory(this.policy), generation)
      stack.claim = claim
    } catch (error) {
      if (claim !== null) claim.drop()
      throw error
    }
    this._liveStacks.add(stack)
    let plan: BrowserLaunchPlan | null = null
    this._expectPage += 1
    try {
      const starting = Promise.resolve().then(() => stack.proxy.start({ signal }))
      stack.proxyStart = starting
      await raceSignal(starting, signal)
      stack.proxyStart = null
      stack.bundledOnly = this.bundledOnly
      plan = this.planLaunchFn(this.options, stack.proxy.url, { bundledOnly: stack.bundledOnly })
      const driver = await pyWaitForCoroutine(
        (sig) =>
          new Promise<BrowserDriver>((resolve, reject) => {
            let settled = false
            const onOuterAbort = (): void => {
              if (settled) return
              settled = true
              reject(abortErrorOf(signal))
            }
            if (signal?.aborted) return onOuterAbort()
            signal?.addEventListener('abort', onOuterAbort, { once: true })
            const cleanup = (): void => signal?.removeEventListener('abort', onOuterAbort)
            const cancelState = { handled: false }
            sig.addEventListener(
              'abort',
              () => {
                setTimeout(() => {
                  if (settled || cancelState.handled) return
                  settled = true
                  cleanup()
                  reject(sig.reason ?? new TaskCancelledError())
                }, 0)
              },
              { once: true }
            )
            this.driver
              .launch(plan as NonNullable<typeof plan>, new LaunchSink(this, generation, stack), {
                signal: sig,
                cancelHandled: () => {
                  cancelState.handled = true
                }
              } as Parameters<Driver['launch']>[2])
              .then(
                async (browser) => {
                  if (sig.aborted || signal?.aborted) {
                    await closeLateDriver(browser)
                    if (settled) return
                    settled = true
                    cleanup()
                    reject(sig.reason ?? abortErrorOf(signal))
                    return
                  }
                  if (settled) return
                  settled = true
                  cleanup()
                  resolve(browser)
                },
                (error) => {
                  if (settled) return
                  settled = true
                  cleanup()
                  reject(error)
                }
              )
          }),
        plan.timeoutS + CALL_MARGIN_S,
        { runtime: this.runtime, signal }
      )
      stack.browser = driver
      if (claim !== null) claim.heldBy(driver)
      const arrived = this._arrived
      this._arrived = []
      for (const page of [...new Set([...arrived, ...driver.pages()])])
        this._admit(page, { openedByPage: false })
      if (this.tabs.size === 0) {
        const timeout = this.options.actionTimeoutS
        const page = await this._bounded(
          (sig) => driver.newPage(timeout, { signal: sig }),
          timeout,
          'opening a tab',
          signal
        )
        this._admit_arrivals(page)
      }
    } catch (error) {
      if (signal?.aborted) {
        await this._teardown_shielded(stack)
        throw abortErrorOf(signal)
      }
      if (pyIsInstance(error, 'TimeoutError')) {
        await this._teardown_shielded(stack)
        const limit = plan === null ? 0 : plan.timeoutS
        throw new BrowserLaunchError(`starting the browser took longer than ${pyFormatG(limit)} s`)
      }
      await this._teardown_shielded(stack)
      throw error
    } finally {
      this._expectPage -= 1
      this._arrived = []
    }
    return stack
  }

  async _stage(
    operation: (signal: AbortSignal) => Promise<unknown>,
    name: string
  ): Promise<boolean> {
    try {
      await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() => operation(sig)),
            sig
          ),
        this.stageTimeout,
        { runtime: this.runtime }
      )
      return true
    } catch (error) {
      if (pyIsInstance(error, 'CancelledError')) throw error
      this.logger.debug('Browser close stage failed', name, error)
      return false
    }
  }

  async _teardown(stack: Stack): Promise<void> {
    if (stack.tornDown) return
    stack.tornDown = true
    const browser = stack.browser
    if (browser !== null) {
      let clean = await this._stage((sig) => browser.closeContext({ signal: sig }), 'context')
      clean =
        (await this._stage((sig) => browser.closeBrowser({ signal: sig }), 'browser')) && clean
      clean = (await this._stage(() => browser.stop(), 'playwright')) && clean
      if (!clean) await this._kill(browser)
    } else if (stack.started !== null && !stack.started.exited()) {
      await this._kill(stack.started)
    }
    let deferredClose = false
    const startPromise = stack.proxyStart
    if (startPromise !== null) {
      let ended = false
      try {
        await pyWaitForCoroutine((sig) => withAbortSignal(startPromise, sig), this.stageTimeout, {
          runtime: this.runtime
        })
        ended = true
      } catch {
        ended = false
      }
      stack.proxyStart = null
      if (!ended) {
        deferredClose = true
        this._spawn(async () => {
          try {
            await startPromise
          } catch {
            // start failed; still close the proxy
          }
          try {
            await stack.proxy.close()
          } catch {
            // closing a failed proxy is best effort
          }
        })
      }
    }
    if (!deferredClose) await this._stage(() => stack.proxy.close(), 'proxy')
    this._liveStacks.delete(stack)
    if (stack.claim !== null) {
      if (stack.claim.browser === null) stack.claim.drop()
      else forgetIfReleased(stack.claim)
    }
  }

  async _teardown_shielded(stack: Stack, signal?: AbortSignal): Promise<void> {
    const task = Promise.resolve().then(() => this._teardown(stack))
    this._teardowns.add(task)
    void task.then(
      () => {
        this._teardowns.delete(task)
      },
      () => {
        this._teardowns.delete(task)
      }
    )
    void task.catch(() => undefined)
    await raceSignal(task, signal)
  }

  async _teardown_stale(signal?: AbortSignal): Promise<void> {
    const stale = this._stale
    this._stale = []
    for (const stack of stale) await this._teardown_shielded(stack, signal)
  }

  _clean_up_soon(): void {
    if (this._cleanupTask === null || this._cleanupTask.done)
      this._cleanupTask = createTask<void>(async () => {
        await this._teardown_stale()
      })
  }

  _reset_browser_state(): void {
    this.tabs.clear()
    this.refs.reset()
    this.dialogs.clear()
    this.downloads.clear()
    this._nav.clear()
    this._navUrls.clear()
    this._navCounts.clear()
    this._last.clear()
    this._blocked.length = 0
    this._refusedPages.clear()
    this._arrived = []
    this._refusedTabs = 0
    this._windowsDue = 0
    this._windowsEarly = 0
  }

  _mark_lost(reason: string | null): void {
    const stack = this._stack
    this._stack = null
    if (stack !== null) this._stale.push(stack)
    if (this._state === READY) this._state = NEW
    this._lost = reason
    this._reset_browser_state()
    this._cancel_idle()
  }

  _schedule_idle(): void {
    this._cancel_idle()
    if (this._state === READY) {
      // eslint-disable-next-line prefer-const
      let self: Task<void>
      const task = createTask<void>((signal) =>
        this._idle_close(this.options.idleCloseS, signal, () => self)
      )
      self = task
      this._idleTask = task
    }
  }

  _cancel_idle(): void {
    const task = this._idleTask
    this._idleTask = null
    if (task !== null && !task.done) task.cancel()
  }

  async _idle_close(delay: number, signal?: AbortSignal, me?: () => Task<void>): Promise<void> {
    const slept = await this.runtime.waitFor(new Promise<never>(() => undefined), delay, signal)
    if (slept.status === 'aborted') throw abortErrorOf(signal)
    throwIfAborted(signal)
    await this.lock.acquire(signal)
    try {
      const current = me ? me() : null
      if (this._state !== READY || (current !== null && this._idleTask !== current)) return
      this._idleTask = null
      this._mark_lost(`it was closed after ${pyFormatG(delay)} s without use`)
      await this._teardown_stale()
    } finally {
      this.lock.release()
    }
  }

  async close(signal?: AbortSignal): Promise<void> {
    if (this._closeTask === null) {
      this._state = CLOSED
      this._closeDeadline = this.runtime.now() + this.closeTimeout
      this._closeTask = createTask<void>(async () => {
        await this._close()
      })
    }
    const task = this._closeTask
    const remaining = Math.max(0, this._closeDeadline - this.runtime.now())
    if (remaining <= 0 && !task.done) {
      this.logger.warning('Browser close overran its bound; killing what is left')
      this._kill_live_stacks()
      return
    }
    const controller = new AbortController()
    const outcome = await this.runtime.waitFor(task.completion, remaining, signal)
    if (outcome.status === 'aborted') controller.abort(signal?.reason ?? new TaskCancelledError())
    if (outcome.status === 'aborted') throw abortErrorOf(signal)
    if (outcome.status === 'timeout') {
      controller.abort(new TaskCancelledError())
      this.logger.warning('Browser close overran its bound; killing what is left')
      this._kill_live_stacks()
      return
    }
    if (outcome.status === 'error') throw outcome.error
    if (task.error !== undefined) throw task.error
  }

  _kill_live_stacks(): void {
    for (const stack of [...this._liveStacks]) {
      const target = stack.browser ?? stack.started
      if (target !== null) this._start_kill(target)
    }
  }

  _start_kill(browser: LaunchedProcesses): Promise<void> {
    let killing: Promise<void>
    try {
      killing = Promise.resolve(browser.kill())
    } catch (error) {
      this.logger.warning('Killing the browser failed', error)
      killing = Promise.resolve()
    }
    this._kills.add(killing)
    void killing.then(
      () => {
        this._kills.delete(killing)
      },
      (error) => {
        this._kills.delete(killing)
        this.logger.warning('Killing the browser failed', error)
      }
    )
    return killing
  }

  async _kill(browser: LaunchedProcesses, signal?: AbortSignal): Promise<void> {
    await raceSignal(this._start_kill(browser), signal)
  }

  private async _close(): Promise<void> {
    this._cancel_idle()
    const stacks: Stack[] = []
    const task = this._launchTask
    if (task !== null) {
      task.cancel()
      await this.runtime.waitFor(task.completion, this.stageTimeout * 5)
      if (task.done && !task.cancelled && task.error === undefined) stacks.push(task.value as Stack)
    }
    if (this._stack !== null) {
      stacks.push(this._stack)
      this._stack = null
    }
    stacks.push(...this._stale)
    this._stale = []
    this._reset_browser_state()
    for (const stack of stacks) await this._teardown(stack)
    const cleanup = this._cleanupTask
    if (cleanup !== null) await this.runtime.waitFor(cleanup.completion, this.stageTimeout * 5)
    while (this._teardowns.size > 0) {
      const remaining = Math.max(0, this._closeDeadline - this.runtime.now())
      if (remaining <= 0) this._kill_live_stacks()
      const waitS =
        remaining > 0 ? Math.min(remaining, this.stageTimeout * 5) : this.stageTimeout * 5
      const snapshot = [...this._teardowns]
      await this.runtime.waitFor(
        Promise.all(
          snapshot.map((t) =>
            t.then(
              () => undefined,
              () => undefined
            )
          )
        ).then(() => undefined),
        waitS
      )
    }
  }

  _on_page_opened(page: PageDriver): void {
    const known = this.tabs.find(page) !== null || this._refusedPages.has(page)
    if (known || this._arrived.includes(page)) return
    if (this._expectPage > 0) {
      this._arrived.push(page)
      return
    }
    this._admit_by_page(page)
  }
  _admit(page: PageDriver, options: { openedByPage: boolean }): Tab | null {
    const existing = this.tabs.find(page)
    if (existing !== null || this._refusedPages.has(page)) return existing
    if (this.tabs.size >= this._maxTabs) {
      this._refusedTabs += 1
      this._refusedPages.add(page)
      this._spawn(() => page.close(this.options.actionTimeoutS))
      return null
    }
    return this.tabs.add(page, { openedByPage: options.openedByPage })
  }
  _admit_by_page(page: PageDriver): Tab | null {
    if (this._windowsDue > 0) {
      this._windowsDue -= 1
      this._windowArrived.set()
    } else this._windowsEarly += 1
    return this._admit(page, { openedByPage: true })
  }
  _admit_arrivals(own: PageDriver | null): Tab | null {
    const arrived = this._arrived
    this._arrived = []
    const tab: Tab | null = own === null ? null : this.tabs.add(own)
    let others = arrived.filter((page) => page !== own)
    if (this._lateOpens > 0) {
      this._arrived = others
      others = []
    }
    for (const page of others) this._admit_by_page(page)
    if (tab !== null) this.tabs.select(tab.id)
    return tab
  }
  _spawn(coroutine: () => Promise<unknown>): void {
    const promise = Promise.resolve()
      .then(coroutine)
      .then(
        () => undefined,
        (error) => {
          this.logger.debug('Background browser call failed', error)
        }
      )
    this._background.add(promise)
    void promise.then(() => {
      this._background.delete(promise)
    })
  }
  _on_page_closed(page: PageDriver): void {
    if (this._arrived.includes(page)) this._arrived = this._arrived.filter((p) => p !== page)
    const tab = this.tabs.remove(page)
    if (tab !== null) this._forget_tab(tab)
  }
  _forget_tab(tab: Tab): void {
    this.refs.reset(tab.id)
    this.dialogs.forgetTab(tab.id)
    this._nav.delete(tab.id)
    this._last.delete(tab.id)
  }
  _on_dialog(page: PageDriver, dialog: DialogDriver): void {
    let tab = this.tabs.find(page)
    if (tab === null && !this._refusedPages.has(page)) {
      if (this._arrived.includes(page)) this._arrived = this._arrived.filter((p) => p !== page)
      tab = this._admit_by_page(page)
    }
    if (tab === null) {
      this._spawn(() => dialog.dismiss())
      return
    }
    this.dialogs.opened(tab.id, dialog)
  }
  _on_window_opening(page: PageDriver): void {
    if (this.tabs.find(page) === null) return
    if (this._windowsEarly > 0) this._windowsEarly -= 1
    else this._windowsDue += 1
  }

  async _await_windows(op: Op, signal?: AbortSignal): Promise<void> {
    const deadline = this.runtime.now() + WINDOW_WAIT_S
    while (this._windowsDue > 0 && this.runtime.now() < deadline) {
      this._windowArrived.clear()
      try {
        await pyWaitForCoroutine(
          (sig) => withAbortSignal(this._windowArrived.wait(sig), sig),
          Math.max(0, deadline - this.runtime.now()),
          { runtime: this.runtime, signal }
        )
      } catch (error) {
        if (signal?.aborted && (error === signal.reason || pyIsInstance(error, 'CancelledError')))
          throw abortErrorOf(signal)
        if (pyIsInstance(error, 'CancelledError')) throw error
        if (pyIsInstance(error, 'TimeoutError')) break
        throw error
      }
    }
    if (this._windowsDue > 0) {
      this._windowsDue = 0
      op.notes.push(
        `A new tab was requested but did not open within ${pyFormatG(WINDOW_WAIT_S)} s; ` +
          'list tabs to check.'
      )
    }
  }
  _on_navigation(page: PageDriver, url: string | null): void {
    const tab = this.tabs.find(page)
    if (tab === null) return
    this._nav_event(tab).set()
    this._navCounts.set(tab.id, (this._navCounts.get(tab.id) ?? 0) + 1)
    if (url) {
      const chain = this._navUrls.get(tab.id) ?? []
      chain.push(url)
      if (chain.length > NAV_CHAIN_MAX) chain.splice(0, chain.length - NAV_CHAIN_MAX)
      this._navUrls.set(tab.id, chain)
    }
  }
  _nav_event(tab: Tab): SessionEvent {
    let event = this._nav.get(tab.id)
    if (event === undefined) {
      event = new SessionEvent()
      this._nav.set(tab.id, event)
    }
    return event
  }
  async _bounded<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeout: number,
    what: string,
    signal?: AbortSignal
  ): Promise<T> {
    try {
      return await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() => operation(sig)),
            sig
          ),
        timeout + CALL_MARGIN_S,
        { runtime: this.runtime, signal }
      )
    } catch (error) {
      if (signal?.aborted && (error === signal.reason || pyIsInstance(error, 'CancelledError')))
        throw abortErrorOf(signal)
      if (pyIsInstance(error, 'CancelledError')) throw error
      if (pyIsInstance(error, 'TimeoutError'))
        throw new BrowserTimeoutError(`${what} timed out after ${pyFormatG(timeout)} s`)
      throw error
    }
  }
  async _call<T>(
    tab: Tab,
    operation: (signal?: AbortSignal) => Promise<T>,
    timeout: number,
    what: string,
    signal?: AbortSignal
  ): Promise<T> {
    throwIfAborted(signal)
    const call = createTask<T>((sig) => operation(sig))
    const waiter = createTask<DialogRecord>(() => this.dialogs.waitOpened(tab.id))
    const winner = Promise.race([
      call.completion.then(() => call),
      waiter.completion.then(() => waiter)
    ])
    try {
      const outcome = await this.runtime.waitFor(winner, timeout + CALL_MARGIN_S, signal)
      if (outcome.status === 'aborted') {
        discard(call)
        throw abortErrorOf(signal)
      }
      if (outcome.status === 'timeout') {
        discard(call)
        throw new BrowserTimeoutError(`${what} timed out after ${pyFormatG(timeout)} s`)
      }
      if (outcome.status === 'error') {
        discard(call)
        throw outcome.error
      }
      if (call.done) {
        discard(waiter)
        if (call.cancelled) throw new TaskCancelledError()
        if (call.error !== undefined) throw call.error
        return call.value as T
      }
      if (waiter.done && !waiter.cancelled) {
        const record = waiter.value as DialogRecord
        this.dialogs.park(tab.id, call)
        throw sessionDialogOpened(record)
      }
      discard(call)
      throw new BrowserTimeoutError(`${what} timed out after ${pyFormatG(timeout)} s`)
    } catch (error) {
      if (isCancellation(error, signal)) discard(call)
      throw error
    } finally {
      discard(waiter)
    }
  }
  async _pause(tab: Tab, seconds: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    const sleeper = createTask<void>(async (sig) => {
      if (seconds <= 0) return
      const out = await this.runtime.waitFor(new Promise<never>(() => undefined), seconds, sig)
      if (out.status === 'aborted') throw abortErrorOf(sig)
    })
    const waiter = createTask<DialogRecord>(() => this.dialogs.waitOpened(tab.id))
    try {
      const winner = Promise.race([
        sleeper.completion.then(() => sleeper),
        waiter.completion.then(() => waiter)
      ])
      await raceSignal(winner, signal)
      if (waiter.done && !waiter.cancelled) throw sessionDialogOpened(waiter.value as DialogRecord)
    } finally {
      discard(sleeper)
      discard(waiter)
    }
  }
}

export const sessionDialogOpened = (record: DialogRecord): DialogOpenedError =>
  new DialogOpenedError(record, `a ${record.describe()} opened; answer it with the dialog action`, {
    detail: record.message
  })
