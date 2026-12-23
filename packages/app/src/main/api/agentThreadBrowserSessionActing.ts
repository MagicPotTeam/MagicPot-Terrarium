/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/acting.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-5a: port of KT v2.2.7 session/acting.py (complete). Installed on BrowserSession.prototype.
 * Action batches use B3d parseActions/runBatch, dialogs B3f DialogManager, downloads B3f
 * Downloads, secrets B3b SecretStore; wait_for/sleep via pyWaitFor / runtime.waitFor.
 */
import {
  DONE,
  FAILED,
  BatchReport,
  Outcome,
  formatDetails,
  formatReport,
  parseActions,
  runBatch
} from './agentThreadBrowserActions'
import {
  ActionFailedError,
  BrowserTimeoutError,
  DialogOpenedError,
  DriverDisconnectedError,
  DriverError,
  PageClosedError,
  PageNavigatingError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import { endpointOf, type EgressRecord } from './agentThreadBrowserEgress'
import { blockedReason, originOf, type Observation } from './agentThreadBrowserObserve'
import {
  formatDialogs,
  formatNavigation,
  formatTruncation,
  joinSections,
  pySplitLines,
  LINE_URL,
  type SnapshotDiff
} from './agentThreadBrowserResults'
import { webOrigin } from './agentThreadBrowserSecrets'
import { settle } from './agentThreadBrowserSettle'
import {
  LOST_CRASH,
  PAGE_TEXT_MAX_CHARS,
  BrowserResult,
  type BrowserResultMeta,
  type Op
} from './agentThreadBrowserSessionTypes'
import type {
  SnapshotNode,
  SnapshotRendered,
  SnapshotFingerprint
} from './agentThreadBrowserSnapshot'
import type { BrowserSession } from './agentThreadBrowserSession'
import type { PageDriver } from './agentThreadBrowserProtocol'
import type { Tab } from './agentThreadBrowserTabs'
import { pyEqual } from './agentThreadBrowserPyValue'

const nowLabel = (lead: string, full: boolean): string =>
  full ? `${lead}:` : `${lead} (interactive elements):`
const emptyLabel = (full: boolean): string =>
  full ? '(no accessible content)' : '(no interactive elements)'

const failDone = (report: BatchReport, index: number | null, reason: string): BatchReport => {
  const done = report.outcomes
    .map((outcome, i) => ({ outcome, i }))
    .filter(({ outcome }) => outcome.status === DONE)
    .map(({ i }) => i)
  if (done.length === 0) return report
  const target = index !== null && done.includes(index) ? index : done[done.length - 1]
  const outcomes = report.outcomes.map((outcome, i) =>
    i === target ? new Outcome(outcome.action, FAILED, reason, outcome.detail) : outcome
  )
  return new BatchReport(outcomes, report.lost)
}

/** The ActionContext of one act call on one tab. */
export class ActContext {
  readonly page: PageDriver
  readonly timeout: number
  readonly files: readonly string[]
  private readonly session: BrowserSession
  private readonly tab: Tab
  private fresh: ReadonlyMap<string, SnapshotFingerprint> | null
  private doneCount = 0
  private seen: number
  private mark: number
  private navigated: number | null = null

  constructor(
    session: BrowserSession,
    tab: Tab,
    files: readonly string[],
    fresh: ReadonlyMap<string, SnapshotFingerprint> | null
  ) {
    this.session = session
    this.tab = tab
    this.page = tab.page
    this.timeout = session.options.actionTimeoutS
    this.files = files
    this.fresh = fresh
    this.seen = session._navCounts.get(tab.id) ?? 0
    const stack = session._stack
    if (stack === null) throw new ActionFailedError('no browser is running')
    this.mark = stack.proxy.mark()
    session._nav_event(tab).clear()
  }

  get navigated_at(): number | null {
    return this.navigated
  }

  private noteNavigation(): void {
    if (this.navigated === null && (this.session._navUrls.get(this.tab.id)?.length ?? 0) > 0)
      this.navigated = this.doneCount - 1
  }

  requireNoDialog(): void {
    this.session.dialogs.requireNone()
  }

  async typeSecret(name: string, ref: string, signal?: AbortSignal): Promise<void> {
    const secrets = this.session._secrets
    const value = secrets.resolve(name)
    const timeout = this.timeout
    const allow = (url: string): boolean => secrets.allows(name, webOrigin(url))
    const url = await this.call(
      (callSignal) =>
        this.page.typeChecked(ref, value, allow, {
          timeout,
          signal: callSignal
        }),
      timeout,
      signal
    )
    const origin = webOrigin(url)
    if (!secrets.allows(name, origin)) {
      const where =
        origin !== null
          ? `${ref} is on ${origin}`
          : `the origin of the frame holding ${ref} could not be read`
      throw new ActionFailedError(
        `refused: secret ${name} may be typed only into ${secrets.origins(name).join(', ')}; ${where}`
      )
    }
  }

  async checkRef(ref: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.fresh === null) this.fresh = await this.session._fresh_refs(this.tab)
    signal?.throwIfAborted()
    await this.session._check_ref(this.tab, ref, this.fresh)
  }

  async call<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeout: number,
    signal?: AbortSignal
  ): Promise<T> {
    return await this.session._call(
      this.tab,
      (callSignal) => operation(callSignal ?? new AbortController().signal),
      timeout,
      'the action',
      signal
    )
  }

  async pause(seconds: number, signal?: AbortSignal): Promise<void> {
    await this.session._pause(this.tab, seconds, signal)
  }

  actionDone(): void {
    this.fresh = null
    this.doneCount += 1
    this.noteNavigation()
  }

  async settle(signal?: AbortSignal): Promise<void> {
    if (this.session.dialogs.pending !== null || this.page.isClosed()) return
    const event = this.session._nav_event(this.tab)
    try {
      await settle(this.page, event, {
        grace: this.session.settleGrace,
        runtime: this.session.runtime,
        signal
      })
    } catch (error) {
      if (pyIsInstance(error, 'PageClosedError')) return
      throw error
    } finally {
      event.clear()
      this.noteNavigation()
    }
  }

  blockedLanding(): string | null {
    const session = this.session
    const stack = session._stack
    if (stack === null) return null
    const count = session._navCounts.get(this.tab.id) ?? 0
    const mark = this.mark
    this.mark = stack.proxy.mark()
    const moved = count > this.seen
    this.seen = count
    if (!moved) return null
    const blocked = session._blocked_hops([this.page.url], mark, this.tab)
    return blocked.length > 0 ? session._blocked_reason(blocked[blocked.length - 1]) : null
  }

  async answerDialog(accept: boolean, text: string | null, signal?: AbortSignal): Promise<string> {
    const dialogs = this.session.dialogs
    const record = await dialogs.answer(accept, text, { signal })
    const error = await dialogs.collect(record.tabId, this.timeout, { signal })
    let reason = `${record.kind} dialog ${record.outcome}`
    if (pyIsInstance(error, 'DriverError') && !pyIsInstance(error, 'TimeoutError'))
      reason += `; the call it interrupted then failed (${String(error)})`
    return reason
  }
}

export interface SessionActingApi {
  act(
    actions: unknown,
    options?: { files?: readonly string[]; tabId?: string | null; signal?: AbortSignal }
  ): Promise<BrowserResult>
  _act_meta(tab: Tab, obs: Observation | null, report: BatchReport): BrowserResultMeta
  _act_result(
    tab: Tab,
    before: Observation | null,
    report: BatchReport,
    op: Op,
    mark: number,
    navigatedAt?: number | null,
    signal?: AbortSignal
  ): Promise<BrowserResult>
  _blocked_reason(record: EgressRecord): string
  _blocked_line(
    tab: Tab,
    before: Observation | null,
    after: Observation | null,
    record: EgressRecord
  ): string
  _opened_tab_section(tab: Tab, opened: Tab[], op: Op, shown: string): Promise<string>
  _delta(
    tab: Tab,
    before: Observation | null,
    after: Observation | null,
    op: Op,
    signal?: AbortSignal
  ): Promise<string>
  _page_instead(
    after: Observation,
    diff: SnapshotDiff,
    signal?: AbortSignal
  ): Promise<SnapshotRendered | null>
}

export function installSessionActing(proto: BrowserSession): void {
  proto.act = async function (
    this: BrowserSession,
    actions: unknown,
    options: { files?: readonly string[]; tabId?: string | null; signal?: AbortSignal } = {}
  ): Promise<BrowserResult> {
    const files = options.files ?? []
    const parsed = parseActions(actions, { files, secrets: this._secrets.names })
    return await this.operation({ signal: options.signal }, async (op: Op) => {
      if (parsed[0].kind !== 'dialog' && this.dialogs.pending !== null)
        return this._pending_result(op)
      const tab: Tab = this.tabs.get(options.tabId ?? null)
      op.tab = tab
      const mark = this._stack!.proxy.mark()
      this._navUrls.set(tab.id, [])
      let before: Observation | null = this._last.get(tab.id) ?? null
      let fresh: ReadonlyMap<string, SnapshotFingerprint> | null = null
      if (this.dialogs.pending === null) {
        try {
          before = await this._observe(tab)
        } catch (error) {
          if (pyIsInstance(error, 'PageNavigatingError'))
            return this._error_result(tab, op, `Actions not run: ${String(error)}.`, '')
          throw error
        }
        fresh = before.fresh
      }
      const ctx = new ActContext(this, tab, files, fresh)
      const report = await runBatch(parsed, ctx, {
        runtime: this.runtime,
        signal: options.signal,
        deadlineS: this.batchDeadlineS(this.options.actionTimeoutS)
      })
      if (report.lost) {
        this._mark_lost(LOST_CRASH)
        const text = joinSections(
          formatReport(report),
          'The browser closed unexpectedly; its state was lost and the next ' +
            'call starts a fresh browser.'
        )
        return new BrowserResult(this._redact(text), this._act_meta(tab, null, report), {
          isError: true
        })
      }
      return await this._act_result(tab, before, report, op, mark, ctx.navigated_at, options.signal)
    })
  }

  proto._act_meta = function (
    this: BrowserSession,
    tab: Tab,
    obs: Observation | null,
    report: BatchReport
  ): BrowserResultMeta {
    const actions = report.outcomes.map((o) => ({
      index: o.action.index,
      kind: o.action.kind,
      ref: o.action.ref,
      status: o.status
    }))
    return this._meta(tab, obs, { actions, ok: report.ok })
  }

  proto._act_result = async function (
    this: BrowserSession,
    tab: Tab,
    before: Observation | null,
    originalReport: BatchReport,
    op: Op,
    mark: number,
    navigatedAt: number | null = null,
    signal?: AbortSignal
  ): Promise<BrowserResult> {
    let report = originalReport
    let after: Observation | null = null
    if (this.tabs.find(tab.page) === null) {
      op.notes.push(`Tab ${tab.id} was closed by the page.`)
    } else if (this.dialogs.pending === null) {
      try {
        after = await this._observe(tab)
      } catch (error) {
        if (pyIsInstance(error, 'DialogOpenedError')) after = null
        else if (pyIsInstance(error, 'PageNavigatingError'))
          op.notes.push(
            'The page was navigating when the result was read; take a ' +
              'snapshot to see the new page.'
          )
        else throw error
      }
    }
    let blocked: EgressRecord[] = []
    if ((this._navUrls.get(tab.id)?.length ?? 0) > 0) {
      const landed = after !== null ? [after.url] : []
      blocked = this._blocked_hops(landed, mark, tab)
    }
    let delta: string
    if (blocked.length > 0) {
      if (report.stopped === null)
        report = failDone(report, navigatedAt, this._blocked_reason(blocked[blocked.length - 1]))
      delta = this._blocked_line(tab, before, after, blocked[blocked.length - 1])
    } else {
      delta = await this._delta(tab, before, after, op, signal)
    }
    const pending = this.dialogs.pending
    if (pending !== null) {
      delta = joinSections(
        delta,
        formatDialogs([[pending.kind, this._redact(pending.message, tab)]], true)
      )
    }
    await this._await_windows(op)
    const [events, eventNotes, opened] = await this._events_text(op)
    const obs = after ?? before
    const url = obs !== null ? obs.url : tab.page.url
    const landedTab = await this._opened_tab_section(tab, opened, op, url)
    const inside = joinSections(
      obs !== null ? this._title_line(tab, obs.title) : '',
      formatDetails(report, (detail) => this._detail(detail, tab)),
      delta,
      events
    )
    const text = joinSections(
      this._header(tab, url),
      formatReport(report),
      this._wrap(inside, tab, originOf(url), url),
      eventNotes,
      landedTab,
      this._notes(op, after)
    )
    const stopped = report.stopped
    return new BrowserResult(this._redact(text, tab), this._act_meta(tab, after, report), {
      isError: stopped !== null && stopped.status === FAILED
    })
  }

  proto._blocked_reason = function (this: BrowserSession, record: EgressRecord): string {
    return (
      `it led to ${record.host}:${record.port}, which the browser network ` +
      `policy blocked (${blockedReason(record, this.policy)}); the page did ` +
      'not load'
    )
  }

  proto._blocked_line = function (
    this: BrowserSession,
    tab: Tab,
    before: Observation | null,
    after: Observation | null,
    record: EgressRecord
  ): string {
    const landed = after !== null ? after.url : tab.page.url
    const chain = [...(this._navUrls.get(tab.id) ?? []), landed]
    const target =
      chain.find((u) => {
        const [host, port] = endpointOf(u)
        return host === record.host && port === record.port
      }) ?? landed
    const to = this._line(target, LINE_URL, tab)
    if (before === null) return `Navigation blocked: ${to}; the page did not load.`
    const start = this._line(before.url, LINE_URL, tab)
    return `Navigation blocked: ${start} → ${to}; the page did not load.`
  }

  proto._opened_tab_section = async function (
    this: BrowserSession,
    tab: Tab,
    opened: Tab[],
    op: Op,
    shown: string
  ): Promise<string> {
    const active = this.tabs.active
    if (active === null || active === tab || !opened.includes(active)) return ''
    let obs: Observation
    try {
      await this._settle_tab(active)
      obs = await this._observe(active)
    } catch (error) {
      if (pyIsInstance(error, 'DriverDisconnectedError')) throw error
      if (
        pyIsInstance(error, 'DialogOpenedError') ||
        pyIsInstance(error, 'BrowserTimeoutError') ||
        pyIsInstance(error, 'DriverError') ||
        pyIsInstance(error, 'PageNavigatingError')
      )
        return `Could not read tab ${active.id} yet; take a snapshot of it.`
      throw error
    }
    const [rendered, full] = await this._page_view(obs, op)
    this.refs.record(active.id, rendered.fingerprints, obs.frameDocs)
    return joinSections(
      this._header(active, obs.url),
      this._wrap(
        joinSections(
          this._title_line(active, obs.title),
          nowLabel(`Tab ${active.id} now`, full),
          rendered.text || emptyLabel(full),
          formatTruncation(rendered.cutLines, rendered.cutRefs)
        ),
        active,
        obs.origin,
        shown
      )
    )
  }

  proto._delta = async function (
    this: BrowserSession,
    tab: Tab,
    before: Observation | null,
    after: Observation | null,
    op: Op,
    signal?: AbortSignal
  ): Promise<string> {
    if (after === null) return ''
    const redact = (text: string): string => this._redact(text, tab)
    if (before === null || !pyEqual(after.docId, before.docId)) {
      let nav = ''
      if (before !== null) {
        nav =
          formatNavigation(
            redact(before.url),
            redact(after.url),
            redact(before.title),
            redact(after.title)
          ) || `Reloaded: ${this._line(after.url, LINE_URL, tab)}`
      }
      const [rendered, full] = await this._page_view(after, op)
      this.refs.record(tab.id, rendered.fingerprints, after.frameDocs)
      return joinSections(
        nav,
        nowLabel('Page now', full),
        rendered.text || emptyLabel(full),
        formatTruncation(rendered.cutLines, rendered.cutRefs)
      )
    }
    const diff = await this.cpuOffload.run<SnapshotDiff>(
      { kind: 'diffSnapshots', payload: { before: before.nodes, after: after.nodes } },
      { signal }
    )
    const page = await this._page_instead(after, diff, signal)
    this.refs.record(tab.id, (page ?? diff).fingerprints, after.frameDocs)
    const nav = formatNavigation(
      redact(before.url),
      redact(after.url),
      redact(before.title),
      redact(after.title)
    )
    if (page !== null) {
      const moved = diff.moved ? ` (${diff.moved} moved)` : ''
      const summary =
        `Page changes: ${diff.added} added, ${diff.changed} changed${moved}, ` +
        `${diff.removed} lines removed. Page now:`
      return joinSections(nav, summary, page.text || emptyLabel(true))
    }
    return joinSections(nav, diff.text || 'No change in the page snapshot.')
  }

  proto._page_instead = async function (
    this: BrowserSession,
    after: Observation,
    diff: SnapshotDiff,
    signal?: AbortSignal
  ): Promise<SnapshotRendered | null> {
    const shown = pySplitLines(diff.text).length - 1
    if (!diff.text || !(diff.truncated || diff.removed > shown)) return null
    const limit = Math.min(PAGE_TEXT_MAX_CHARS, this.options.snapshotMaxChars)
    const page = await this._render(
      after.nodes as readonly SnapshotNode[],
      { maxChars: limit },
      signal
    )
    return page.cutLines ? null : page
  }
}
