/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/observing.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-4: port of KT v2.2.7 session/observing.py (complete). Installed on BrowserSession.prototype
 * as a TS mixin (Python mixin methods keep their Python names; public/helper mapping in report).
 */
import { ActionFailedError, PageNavigatingError, pyIsInstance } from './agentThreadBrowserErrors'
import { SecretStore } from './agentThreadBrowserSecrets'
import { FRAME_DOCUMENT_ID_JS } from './agentThreadBrowserProtocol'
import {
  Observation,
  formatBlockedRecords,
  observe,
  originOf,
  readDocument,
  readFresh
} from './agentThreadBrowserObserve'
import {
  formatDialogs,
  formatDownloads,
  formatHeader,
  formatHiddenDropped,
  formatTabsOpened,
  formatTitle,
  formatTruncation,
  joinSections,
  middle,
  oneLine,
  wrapUntrusted,
  LINE_TEXT,
  LINE_URL
} from './agentThreadBrowserResults'
import { newToken } from './agentThreadBrowserResults'
import {
  render,
  type SnapshotFingerprint,
  type SnapshotNode,
  type SnapshotRendered,
  type SnapshotRenderOptions
} from './agentThreadBrowserSnapshot'
import type { BrowserSession } from './agentThreadBrowserSession'
import type { EgressRecord } from './agentThreadBrowserEgress'
import type { ObserveCall } from './agentThreadBrowserObserve'
import { cpSlice } from './agentThreadBrowserSnapshot'
import {
  COMPACT_MAX_CHARS,
  DETAIL_MAX_CHARS,
  DOWNLOAD_WAIT_S,
  PAGE_TEXT_MAX_CHARS,
  type BrowserResultMeta,
  type BrowserResult,
  type Op
} from './agentThreadBrowserSessionTypes'
import { BrowserResult as Result } from './agentThreadBrowserSessionTypes'
import type { Tab } from './agentThreadBrowserTabs'
import { pyIsInstance as isPy } from './agentThreadBrowserErrors'
import { pyEqual } from './agentThreadBrowserPyValue'

export const NAVIGATING = 'the page was navigating; take a snapshot again'
export const LOADING =
  'The page shows no content yet and may still be loading; wait with the wait ' +
  'action of browser_act (text or seconds), then take a snapshot.'
export const TEXT_LEFT_OUT =
  'Page text left out: the page has more than {limit} characters, so only its ' +
  'interactive elements are shown; read the text with browser_snapshot (query ' +
  'or ref narrows it).'

export interface SessionObservingApi {
  readonly token: string
  _secrets: SecretStore
  _token: string
  _blocked: EgressRecord[]
  _initObserve(): void
  _runner(tab: Tab, signal?: AbortSignal): ObserveCall
  _observe(tab: Tab, boxes?: boolean, signal?: AbortSignal): Promise<Observation>
  _reading<T>(tab: Tab, read: () => Promise<T>, signal?: AbortSignal): Promise<T>
  _sync_doc(tab: Tab, docId: unknown): void
  _fresh_refs(tab: Tab, signal?: AbortSignal): Promise<Map<string, SnapshotFingerprint>>
  _check_ref(
    tab: Tab,
    ref: string,
    fresh: ReadonlyMap<string, readonly [string, string]>,
    signal?: AbortSignal
  ): Promise<void>
  _render(
    nodes: readonly SnapshotNode[],
    options?: SnapshotRenderOptions,
    signal?: AbortSignal
  ): Promise<SnapshotRendered>
  _redact(text: string, tab?: Tab | null): string
  _detail(text: string, tab?: Tab | null): string
  _line(text: string, limit: number, tab?: Tab | null): string
  _header(tab: Tab, url: string): string
  _title_line(tab: Tab, title: string): string
  _wrap(text: string, tab: Tab | null, origin: string, shown?: string | null): string
  _take_blocked(): EgressRecord[]
  _buffer_blocked(): void
  _events_text(op: Op | null): Promise<[string, string, Tab[]]>
  _event_notes(opened: Tab[], inProgress: string[]): string
  _meta(tab: Tab, obs: Observation | null, extra?: Partial<BrowserResultMeta>): BrowserResultMeta
  _notes(op: Op, obs: Observation | null): string
  _note_empty_page(obs: Observation, op: Op): void
  _page_result(
    tab: Tab,
    obs: Observation,
    op: Op,
    rendered: SnapshotRendered,
    full?: boolean
  ): Promise<BrowserResult>
  _page_view(obs: Observation, op: Op, signal?: AbortSignal): Promise<[SnapshotRendered, boolean]>
  _compact(obs: Observation, signal?: AbortSignal): Promise<SnapshotRendered>
  _dialog_result(tab: Tab, op: Op, options?: { error?: boolean }): BrowserResult
  _pending_result(op: Op): BrowserResult
  _error_result(tab: Tab, op: Op, line: string, detail: string): BrowserResult
}

export function installSessionObserving(proto: BrowserSession): void {
  Object.defineProperty(proto, 'token', {
    configurable: true,
    get(this: BrowserSession): string {
      return this._token
    }
  })
  proto._initObserve = function (this: BrowserSession): void {
    this._secrets = new SecretStore(this.options.secrets)
    this.secrets = this._secrets
    this._token = newToken()
    this._last = new Map<string, Observation>()
    this._blocked = []
  }
  proto._runner = function (this: BrowserSession, tab: Tab, signal?: AbortSignal): ObserveCall {
    return (operation, timeout, what) => this._call(tab, () => operation(), timeout, what, signal)
  }
  proto._observe = async function (
    this: BrowserSession,
    tab: Tab,
    boxes = false,
    signal?: AbortSignal
  ): Promise<Observation> {
    const obs: Observation = await this._reading(
      tab,
      () =>
        observe(tab.page, this._runner(tab, signal), this.options.actionTimeoutS, {
          redactEntries: this._secrets.entries(),
          cpuOffload: this.cpuOffload,
          boxes,
          signal
        }),
      signal
    )
    this._sync_doc(tab, obs.docId)
    this._last.set(tab.id, obs)
    return obs
  }
  proto._reading = async function <T>(
    this: BrowserSession,
    tab: Tab,
    read: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    try {
      return await read()
    } catch (error) {
      if (!pyIsInstance(error, 'ContextDestroyedError')) throw error
    }
    const timeout: number = this.options.actionTimeoutS
    try {
      await this._call(
        tab,
        (sig) => tab.page.waitForLoad(timeout, { signal: sig }),
        timeout,
        'waiting for the new page',
        signal
      )
    } catch (error) {
      if (!(
        pyIsInstance(error, 'BrowserTimeoutError') || pyIsInstance(error, 'ContextDestroyedError')
      ))
        throw error
    }
    try {
      return await read()
    } catch (error) {
      if (pyIsInstance(error, 'ContextDestroyedError')) throw new PageNavigatingError(NAVIGATING)
      throw error
    }
  }
  proto._sync_doc = function (this: BrowserSession, tab: Tab, docId: unknown): void {
    if (!pyEqual(docId, tab.docId)) {
      this.refs.reset(tab.id)
      tab.docId = docId
    }
  }
  proto._fresh_refs = async function (
    this: BrowserSession,
    tab: Tab,
    signal?: AbortSignal
  ): Promise<Map<string, SnapshotFingerprint>> {
    const timeout: number = this.options.actionTimeoutS
    const runner = this._runner(tab, signal)
    const read = async (): Promise<Map<string, SnapshotFingerprint>> => {
      this._sync_doc(tab, await readDocument(tab.page, runner, timeout, signal))
      return await readFresh(tab.page, runner, timeout, {
        redactEntries: this._secrets.entries(),
        cpuOffload: this.cpuOffload,
        signal
      })
    }
    return (await this._reading(tab, read, signal)) as Map<string, SnapshotFingerprint>
  }
  proto._check_ref = async function (
    this: BrowserSession,
    tab: Tab,
    ref: string,
    fresh: ReadonlyMap<string, readonly [string, string]>,
    signal?: AbortSignal
  ): Promise<void> {
    void signal
    const verdict = this.refs.judge(tab.id, ref, fresh, (text: string) => this._redact(text, tab))
    if (!verdict.ok) throw new ActionFailedError(verdict.message, { detail: verdict.detail ?? '' })
    const timeout: number = this.options.actionTimeoutS
    const count = await this._call(
      tab,
      (sig) => tab.page.refCount(ref, timeout, { signal: sig }),
      timeout,
      `finding ${ref}`,
      signal
    )
    if (!count)
      throw new ActionFailedError(
        `ref ${ref} is no longer on the page; take a snapshot to get current refs`
      )
    if (this.refs.document(tab.id, ref) === null || this.refs.document(tab.id, ref) === undefined)
      return
    const document = await this._call(
      tab,
      (sig) => tab.page.evaluate(FRAME_DOCUMENT_ID_JS, null, { ref, timeout, signal: sig }),
      timeout,
      `reading the frame of ${ref}`,
      signal
    )
    const docVerdict = this.refs.judgeDocument(tab.id, ref, document)
    if (!docVerdict.ok) throw new ActionFailedError(docVerdict.message)
  }
  proto._render = async function (
    this: BrowserSession,
    nodes: readonly SnapshotNode[],
    options: SnapshotRenderOptions = {},
    signal?: AbortSignal
  ): Promise<SnapshotRendered> {
    return await this.cpuOffload.run<SnapshotRendered>(
      { kind: 'render', payload: { nodes, options } },
      { signal }
    )
  }
  proto._redact = function (this: BrowserSession, text: string, tab: Tab | null = null): string {
    const obs = tab !== null ? this._last.get(tab.id) : undefined
    return this._secrets.redact(text, obs?.passwords ?? [])
  }
  proto._detail = function (this: BrowserSession, text: string, tab: Tab | null = null): string {
    return cpSlice(this._redact(text, tab), 0, DETAIL_MAX_CHARS)
  }
  proto._line = function (
    this: BrowserSession,
    text: string,
    limit: number,
    tab: Tab | null = null
  ): string {
    return middle(oneLine(this._redact(text, tab)), limit)
  }
  proto._header = function (this: BrowserSession, tab: Tab, url: string): string {
    const pending = this.dialogs.pending
    return formatHeader(tab.id, this._redact(url, tab), pending ? pending.kind : null)
  }
  proto._title_line = function (this: BrowserSession, tab: Tab, title: string): string {
    return formatTitle(this._redact(title, tab))
  }
  proto._wrap = function (
    this: BrowserSession,
    text: string,
    tab: Tab | null,
    origin: string,
    shown: string | null = null
  ): string {
    if (!text) return ''
    const same = shown !== null && originOf(shown) === origin
    return wrapUntrusted(
      this._redact(text, tab),
      same ? null : this._redact(origin, tab),
      this._token
    )
  }
  proto._take_blocked = function (
    this: BrowserSession
  ): Array<import('./agentThreadBrowserEgress').EgressRecord> {
    this._buffer_blocked()
    const records = this._blocked
    this._blocked = []
    return records
  }
  proto._buffer_blocked = function (this: BrowserSession): void {
    if (this._stack !== null) this._blocked.push(...this._stack.proxy.drainBlocked())
  }
  proto._events_text = async function (
    this: BrowserSession,
    op: Op | null
  ): Promise<[string, string, Tab[]]> {
    if (op !== null && this.downloads.started > op.downloadsMark)
      await this.downloads.wait(DOWNLOAD_WAIT_S)
    const [finished, failed] = this.downloads.drain()
    const opened: Tab[] = this.tabs.drainOpened()
    const inProgress: string[] = this.downloads.inProgress()
    const redact = (text: string): string => this._redact(text)
    const sections: string[] = [
      formatTabsOpened(opened.map((t) => [t.id, redact(t.page.url)] as const)),
      formatDialogs(
        this.dialogs
          .drainReports()
          .map(([kind, message, outcome]) => [kind, redact(message), outcome] as const)
      ),
      formatDownloads(finished.map(([n, p]) => [redact(n), redact(p)] as const)),
      failed
        .map(
          ([n, r]) => `Download failed: ${this._line(n, LINE_TEXT)} (${this._line(r, LINE_TEXT)})`
        )
        .join('\n'),
      inProgress.map((n) => `Download in progress: ${this._line(n, LINE_TEXT)}`).join('\n'),
      formatBlockedRecords(this._take_blocked(), this.policy, redact)
    ]
    return [joinSections(...sections), this._event_notes(opened, inProgress), opened]
  }
  proto._event_notes = function (
    this: BrowserSession,
    opened: Tab[],
    inProgress: string[]
  ): string {
    const notes: string[] = []
    const active = this.tabs.active
    if (opened.length > 0 && active !== null) notes.push(`Active tab is now ${active.id}.`)
    if (inProgress.length > 0) {
      const count = inProgress.length
      notes.push(
        `${count} download${count === 1 ? '' : 's'} ${count === 1 ? 'is' : 'are'} still in progress.`
      )
    }
    if (this._refusedTabs) {
      const count = this._refusedTabs
      this._refusedTabs = 0
      notes.push(
        `Closed ${count} tab${count === 1 ? '' : 's'} beyond the limit of ${this._maxTabs} open tabs.`
      )
    }
    return joinSections(...notes)
  }
  proto._meta = function (
    this: BrowserSession,
    tab: Tab,
    obs: Observation | null,
    extra: Partial<BrowserResultMeta> = {}
  ): BrowserResultMeta {
    const pending = this.dialogs.pending
    const url = obs !== null ? obs.url : tab.page.url
    return {
      tab: tab.id,
      url: this._line(url, LINE_URL, tab),
      dialog: pending ? pending.kind : null,
      ...extra
    }
  }
  proto._notes = function (this: BrowserSession, op: Op, obs: Observation | null): string {
    const notes = [...op.notes]
    if (obs !== null) {
      notes.push(formatHiddenDropped(obs.dropped))
      notes.push(obs.note)
      if (obs.cutFrom)
        notes.push(
          `The page snapshot was cut at ${obs.rawChars} of ${obs.cutFrom} characters; ` +
            'the rest of the page is not shown.'
        )
    }
    return joinSections(...notes)
  }
  proto._note_empty_page = function (this: BrowserSession, obs: Observation, op: Op): void {
    if (obs.url !== 'about:blank' && obs.nodes.length === 0 && !op.notes.includes(LOADING))
      op.notes.push(LOADING)
  }
  proto._page_result = async function (
    this: BrowserSession,
    tab: Tab,
    obs: Observation,
    op: Op,
    rendered: SnapshotRendered,
    full = true
  ): Promise<BrowserResult> {
    this.refs.record(tab.id, rendered.fingerprints, obs.frameDocs)
    this._note_empty_page(obs, op)
    const body = joinSections(
      this._title_line(tab, obs.title),
      rendered.text || (full ? '(no accessible content)' : '(no interactive elements)'),
      formatTruncation(rendered.cutLines, rendered.cutRefs)
    )
    const [events, eventNotes] = await this._events_text(op)
    const text = joinSections(
      this._header(tab, obs.url),
      this._wrap(joinSections(body, events), tab, obs.origin, obs.url),
      eventNotes,
      this._notes(op, obs)
    )
    return new Result(this._redact(text, tab), this._meta(tab, obs))
  }
  proto._page_view = async function (
    this: BrowserSession,
    obs: Observation,
    op: Op,
    signal?: AbortSignal
  ): Promise<[SnapshotRendered, boolean]> {
    const limit = Math.min(PAGE_TEXT_MAX_CHARS, this.options.snapshotMaxChars)
    const full: SnapshotRendered = await this._render(obs.nodes, { maxChars: limit }, signal)
    if (!full.cutLines) {
      this._note_empty_page(obs, op)
      return [full, true]
    }
    op.notes.push(TEXT_LEFT_OUT.replace('{limit}', String(limit)))
    return [await this._compact(obs, signal), false]
  }
  proto._compact = async function (
    this: BrowserSession,
    obs: Observation,
    signal?: AbortSignal
  ): Promise<SnapshotRendered> {
    const limit = Math.min(COMPACT_MAX_CHARS, Math.floor(this.options.snapshotMaxChars / 4))
    return await this._render(obs.nodes, { interactive: true, maxChars: limit }, signal)
  }
  proto._dialog_result = function (
    this: BrowserSession,
    tab: Tab,
    op: Op,
    options: { error?: boolean } = {}
  ): BrowserResult {
    const pending = this.dialogs.pending
    if (pending === null) {
      const err = new Error("'NoneType' object has no attribute 'kind'")
      err.name = 'AttributeError'
      throw err
    }
    const error = options.error ?? false
    const lead = error
      ? `A ${pending.describe()} is waiting for an answer; answer it with the dialog ` +
        'action of browser_act before doing anything else.'
      : ''
    const text = joinSections(
      this._header(tab, tab.page.url),
      lead,
      this._wrap(
        formatDialogs([[pending.kind, this._redact(pending.message, tab)]], true),
        tab,
        originOf(tab.page.url),
        tab.page.url
      ),
      this._notes(op, null)
    )
    return new Result(this._redact(text, tab), this._meta(tab, null), { isError: error })
  }
  proto._pending_result = function (this: BrowserSession, op: Op): BrowserResult {
    const pending = this.dialogs.pending
    if (pending === null) throw new ActionFailedError('no dialog is waiting for an answer')
    let tab: Tab
    try {
      tab = this.tabs.get(pending.tabId)
    } catch (error) {
      if (!isPy(error, 'NoTabError')) throw error
      tab = this.tabs.get()
    }
    op.tab = tab
    return this._dialog_result(tab, op, { error: true })
  }
  proto._error_result = function (
    this: BrowserSession,
    tab: Tab,
    op: Op,
    line: string,
    detail: string
  ): BrowserResult {
    const url = tab.page.url
    const text = joinSections(
      this._header(tab, url),
      line,
      this._wrap(this._detail(detail, tab), tab, originOf(url), url),
      this._notes(op, null)
    )
    return new Result(this._redact(text, tab), this._meta(tab, null), { isError: true })
  }
}
