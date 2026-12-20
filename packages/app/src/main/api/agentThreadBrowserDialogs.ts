/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/dialogs.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * JavaScript dialog handling: auto-accepted kinds, pending dialogs, and parked calls. Python
 * asyncio Events/Futures/Tasks map to internal promise events, `Task` (abort controller) and the
 * injected BatchRuntime wait/timeout race (B3d pattern), so tests use a fake runtime and never
 * wait on real time.
 */

import { defaultBatchRuntime, pyFormatG, type BatchRuntime } from './agentThreadBrowserActions'
import {
  ActionFailedError,
  DialogPendingError,
  TimeoutError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import type { DialogDriver } from './agentThreadBrowserProtocol'
import { createTask, discard, TaskCancelledError, type Task } from './agentThreadBrowserTasks'
import { pyWaitForCoroutine, withAbortSignal } from './agentThreadBrowserPyAsync'

export const DIALOG_KINDS: ReadonlySet<string> = new Set([
  'alert',
  'confirm',
  'prompt',
  'beforeunload'
])
export const AUTO_ACCEPT: ReadonlySet<string> = new Set(['alert', 'beforeunload'])
export const ANSWER_TIMEOUT_S = 5.0

export class DialogRecord {
  readonly tabId: string
  readonly kind: string
  readonly message: string
  readonly defaultValue: string
  outcome: string | null = null
  handle: DialogDriver | null = null

  constructor(tabId: string, kind: string, message: string, defaultValue = '') {
    this.tabId = tabId
    this.kind = kind
    this.message = message
    this.defaultValue = defaultValue
  }

  /** `confirm dialog on t2`: no page text, safe for headers and errors. */
  describe(): string {
    const kind = this.kind === 'dialog' ? '' : `${this.kind} `
    return `${kind}dialog on ${this.tabId}`
  }
}

const kindOf = (value: unknown): string =>
  typeof value === 'string' && DIALOG_KINDS.has(value) ? value : 'dialog'

const abortErrorFor = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')

const errorDetail = (error: unknown): string => {
  if (error !== null && typeof error === 'object' && 'detail' in error) {
    const detail = (error as { detail?: unknown }).detail
    if (typeof detail === 'string' && detail) return detail
  }
  if (error instanceof Error) return error.message || error.name || 'Error'
  return String(error)
}

class TabEvent {
  private flag = false
  private waiters: Array<() => void> = []

  isSet(): boolean {
    return this.flag
  }

  set(): void {
    if (this.flag) return
    this.flag = true
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }

  clear(): void {
    this.flag = false
  }

  wait(): Promise<void> {
    if (this.flag) return Promise.resolve()
    return new Promise<void>((resolve) => this.waiters.push(resolve))
  }
}

/** Every dialog of one browser: reports, pending ones, and the calls they parked. */
export class DialogManager {
  readonly answerTimeout: number
  private readonly runtime: BatchRuntime
  private pendingRecords: DialogRecord[] = []
  private reports: DialogRecord[] = []
  private readonly events = new Map<string, TabEvent>()
  private readonly parked = new Map<string, Task<unknown>>()
  private readonly tasks = new Set<Task<void>>()

  constructor(answerTimeout: number = ANSWER_TIMEOUT_S, options: { runtime?: BatchRuntime } = {}) {
    this.answerTimeout = answerTimeout
    this.runtime = options.runtime ?? defaultBatchRuntime
  }

  /** The oldest unanswered dialog, or `null`. */
  get pending(): DialogRecord | null {
    return this.pendingRecords.length > 0 ? this.pendingRecords[0] : null
  }

  /** Record a dialog the driver reported; accept it at once when it is auto-accepted. */
  opened(tabId: string, dialog: DialogDriver): DialogRecord {
    const record = new DialogRecord(
      tabId,
      kindOf(dialog.kind),
      dialog.message || '',
      dialog.defaultValue || ''
    )
    record.handle = dialog
    if (AUTO_ACCEPT.has(record.kind)) {
      record.outcome = 'accepted automatically'
      this.reports.push(record)
      this.spawn(dialog)
      return record
    }
    this.pendingRecords.push(record)
    this.event(tabId).set()
    return record
  }

  /** Raise `DialogPendingError` while a dialog waits for an answer. */
  requireNone(): void {
    const record = this.pending
    if (record !== null) {
      throw new DialogPendingError(
        `a ${record.describe()} is waiting for an answer; answer it with the ` +
          'dialog action of browser_act before doing anything else',
        { detail: record.message }
      )
    }
  }

  /** Return once a dialog is pending on `tabId`. */
  async waitOpened(tabId: string): Promise<DialogRecord> {
    await this.event(tabId).wait()
    return this.pendingRecords.find((record) => record.tabId === tabId) as DialogRecord
  }

  /** Keep the driver call the dialog interrupted until the dialog is answered. */
  park(tabId: string, call: Task<unknown>): void {
    const previous = this.parked.get(tabId)
    if (previous !== undefined) discard(previous)
    this.parked.set(tabId, call)
  }

  /** Accept or dismiss the oldest pending dialog. */
  async answer(
    accept: boolean,
    text: string | null,
    options: { signal?: AbortSignal } = {}
  ): Promise<DialogRecord> {
    const record = this.pending
    if (record === null)
      throw new DialogPendingError('no dialog is open, so there is nothing to answer')
    const handle = record.handle as DialogDriver
    const signal = options.signal
    try {
      await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() =>
              accept ? handle.accept(text, { signal: sig }) : handle.dismiss({ signal: sig })
            ),
            sig
          ),
        this.answerTimeout,
        { runtime: this.runtime, signal }
      )
    } catch (error) {
      if (pyIsInstance(error, 'CancelledError')) throw error
      if (pyIsInstance(error, 'TimeoutError')) {
        throw new ActionFailedError(`answering the ${record.kind} dialog failed`, {
          detail: `no answer within ${pyFormatG(this.answerTimeout)} s`
        })
      }
      throw new ActionFailedError(`answering the ${record.kind} dialog failed`, {
        detail: errorDetail(error)
      })
    }
    record.outcome = accept ? 'accepted' : 'dismissed'
    const index = this.pendingRecords.indexOf(record)
    if (index >= 0) this.pendingRecords.splice(index, 1)
    if (!this.pendingRecords.some((entry) => entry.tabId === record.tabId))
      this.event(record.tabId).clear()
    return record
  }

  /**
   * Wait for the call parked on `tabId`; return its error, if it raised one. A dialog opening on
   * the tab meanwhile ends the wait at once and the call stays parked behind that dialog.
   */
  async collect(
    tabId: string,
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<unknown> {
    const call = this.parked.get(tabId)
    if (call === undefined) return null
    this.parked.delete(tabId)
    const opened = this.event(tabId)
      .wait()
      .then(() => 'opened' as const)
    const callDone = call.completion.then(() => 'call' as const)
    const racer = Promise.race([callDone, opened])
    const outcome = await this.runtime.waitFor(racer, timeout, options.signal)
    if (outcome.status === 'aborted') {
      discard(call)
      throw abortErrorFor(options.signal)
    }
    if (outcome.status === 'timeout') {
      discard(call)
      return new TimeoutError()
    }
    if (outcome.status === 'error') {
      discard(call)
      return outcome.error
    }
    if (outcome.value === 'call') return call.cancelled ? null : (call.error ?? null)
    this.parked.set(tabId, call)
    return null
  }

  /** `(kind, message, outcome)` of auto-accepted dialogs since the last call. */
  drainReports(): Array<[string, string, string]> {
    const reports = this.reports.map(
      (record) => [record.kind, record.message, record.outcome || ''] as [string, string, string]
    )
    this.reports = []
    return reports
  }

  /** Drop pending dialogs and parked calls of a closed tab. */
  forgetTab(tabId: string): void {
    this.pendingRecords = this.pendingRecords.filter((record) => record.tabId !== tabId)
    this.events.delete(tabId)
    const call = this.parked.get(tabId)
    this.parked.delete(tabId)
    if (call !== undefined) discard(call)
  }

  /** Forget everything; the browser behind these dialogs is gone. */
  clear(): void {
    for (const call of this.parked.values()) discard(call)
    for (const task of this.tasks) task.cancel()
    this.parked.clear()
    this.pendingRecords = []
    this.reports = []
    this.events.clear()
  }

  private event(tabId: string): TabEvent {
    let event = this.events.get(tabId)
    if (event === undefined) {
      event = new TabEvent()
      this.events.set(tabId, event)
    }
    return event
  }

  private spawn(dialog: DialogDriver): void {
    const task = createTask<void>(async (signal) => {
      try {
        await pyWaitForCoroutine(
          (sig) =>
            withAbortSignal(
              Promise.resolve().then(() => dialog.accept(undefined, { signal: sig })),
              sig
            ),
          this.answerTimeout,
          { runtime: this.runtime, signal }
        )
      } catch (error) {
        if (pyIsInstance(error, 'CancelledError')) throw signal.reason ?? error
        if (pyIsInstance(error, 'TimeoutError')) throw new TimeoutError()
        throw error
      }
    })
    this.tasks.add(task)
    void task.completion.then(() => {
      this.tasks.delete(task)
    })
  }
}
