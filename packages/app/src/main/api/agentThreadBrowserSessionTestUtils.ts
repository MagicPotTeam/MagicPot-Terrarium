/**
 * Ported from KohakuTerrarium v2.2.7 `tests/helpers/browser_driver.py` and
 * `tests/helpers/waiting.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0; modified for MagicPot (TypeScript port).
 */
/**
 * B3h-2 test utilities ported from KT v2.2.7 `tests/helpers/browser_driver.py` and
 * `waiting.py` (commit 3bd6d3ae…). TEST-ONLY: product modules must never import this file.
 * `evaluate` returns B3h PyValue (bigint ints, PyFloatNumber floats, Map dicts).
 * Time is injected via TestDriverOptions {sleep, clock, schedule}; no real waits are required.
 */
import { connect as netConnect, type Socket } from 'node:net'
import { deflateSync } from 'node:zlib'
import * as fs from 'node:fs'
import { DriverDisconnectedError, PageClosedError, RuntimeError } from './agentThreadBrowserErrors'
import {
  DOCUMENT_ID_JS,
  FRAME_DOCUMENT_ID_JS,
  frameView,
  navResponse,
  pageContent,
  probeFrames,
  type BrowserDriver,
  type ClickOptions,
  type DialogDriver,
  type DownloadDriver,
  type Driver,
  type DriverCallOptions,
  type EventSink,
  type EvaluateOptions,
  type FrameView,
  type LaunchPlan,
  type NavResponse,
  type PageContent,
  type PageDriver,
  type ProbeFrames,
  type ScreenshotOptions,
  type TypeCheckedOptions,
  type WaitForTextOptions
} from './agentThreadBrowserProtocol'
import { PyFloatNumber } from './agentThreadBrowserPyJson'
import { ParseResult, PlaywrightError, PyDateTime, PyPattern } from './agentThreadBrowserPyValue'
import { browserFramePrefix } from './agentThreadBrowserRefs'
import { QUIET_JS } from './agentThreadBrowserSettle'
import { parse as parseSnapshot } from './agentThreadBrowserSnapshot'
import { cpLen, cpSlice } from './agentThreadBrowserSnapshot'
import { frameOwners } from './agentThreadBrowserObserve'
import { TaskCancelledError } from './agentThreadBrowserTasks'

import {
  createProxyAdapterFactory,
  type ProxyAdapterOptions
} from './agentThreadBrowserProxyAdapter'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'
import type { EgressRecord } from './agentThreadBrowserEgress'

export type RealProxyNames = Record<string, readonly string[]>
export type RealProxyFactoryOptions = Readonly<{
  names?: RealProxyNames
  resolve?: (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>
  dial?: (address: string, family: 4 | 6, port: number) => Socket
  routes?: Record<string, number>
  recheck?: (fn: () => void, intervalMs: number) => () => void
  adapterOptions?: ProxyAdapterOptions
  hold: <T>(promise: Promise<T>) => Promise<T>
}>

export const makeRealProxyFactory = (
  deps: RealProxyFactoryOptions
): {
  factory: ProxyFactory
  proxy: () => SessionProxy
  drains: () => readonly (readonly EgressRecord[])[]
} => {
  let created: SessionProxy | null = null
  const drained: EgressRecord[][] = []
  const factory: ProxyFactory = (policy) => {
    const adapterFactory = createProxyAdapterFactory(
      {
        resolve:
          deps.resolve ??
          (async (hostname) => {
            const answer = deps.names?.[hostname]
            if (answer === undefined) throw new Error(`no such host ${hostname}`)
            return answer.map((address) => {
              const family: 4 | 6 = address.includes(':') ? 6 : 4
              return { address, family }
            })
          }),
        dial:
          deps.dial ??
          ((address, _family, port) => {
            const local = deps.routes?.[address]
            if (local === undefined) throw new Error(`no route for ${address}:${port}`)
            return netConnect({ host: '127.0.0.1', port: local })
          }),
        recheck: deps.recheck ?? (() => () => undefined)
      },
      deps.adapterOptions
    )
    const raw = adapterFactory(policy)
    const wrapped: SessionProxy = {
      get url() {
        return raw.url
      },
      get port() {
        return raw.port
      },
      start: (options) => deps.hold(raw.start(options)),
      close: () => deps.hold(raw.close()),
      mark: () => raw.mark(),
      since: (mark) => raw.since(mark),
      drainBlocked: () => {
        const out = raw.drainBlocked()
        drained.push(out)
        return out
      },
      forgetBlocked: (records) => raw.forgetBlocked(records),
      dropConnections: () => deps.hold(raw.dropConnections()),
      rejudge: () => deps.hold(raw.rejudge())
    }
    created = wrapped
    return wrapped
  }
  const proxy = (): SessionProxy => {
    if (created === null) throw new Error('real proxy was not created')
    return created
  }
  return { factory, proxy, drains: () => drained }
}

export const proxiedRequest = (
  port: number,
  raw: string,
  hold: <T>(promise: Promise<T>) => Promise<T>,
  timeoutMs = 10000
): Promise<string> =>
  hold(
    new Promise((resolve, reject) => {
      const socket = netConnect({ host: '127.0.0.1', port })
      const chunks: Buffer[] = []
      let done = false
      const finish = (error?: Error): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        socket.destroy()
        if (error) reject(error)
        else resolve(Buffer.concat(chunks).toString('latin1'))
      }
      const timer = setTimeout(() => finish(new Error('proxied request timed out')), timeoutMs)
      socket.on('data', (chunk: Buffer) => chunks.push(chunk))
      socket.once('close', () => finish())
      socket.once('error', (error: Error) => finish(error))
      socket.once('connect', () => socket.write(Buffer.from(raw, 'latin1')))
    })
  )

export const portRefused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(true))
  })

const MISSING = Symbol('missing')
const abortError = (signal?: AbortSignal): unknown => signal?.reason ?? new TaskCancelledError()
const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw abortError(signal)
}
const withAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (signal === undefined) return promise
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(abortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    let done = false
    const onAbort = (): void => {
      if (done) return
      done = true
      void promise.catch(() => undefined)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}
let nextDoc = 1

export function pngBytes(width: number, height: number, padding = 0): Uint8Array {
  const out = Buffer.alloc(29 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out, 0)
  out.writeUInt32BE(13, 8)
  out.write('IHDR', 12, 'ascii')
  out.writeUInt32BE(width, 16)
  out.writeUInt32BE(height, 20)
  Buffer.from([0x08, 0x06, 0x00, 0x00, 0x00]).copy(out, 24)
  return out
}

export function jpegBytes(width: number, height: number, padding = 0): Uint8Array {
  const out = Buffer.alloc(15 + padding)
  out[0] = 0xff
  out[1] = 0xd8
  out[2] = 0xff
  out[3] = 0xc0
  out.writeUInt16BE(11, 4)
  out[6] = 8
  out.writeUInt16BE(height, 7)
  out.writeUInt16BE(width, 9)
  Buffer.from([0x03, 0x01, 0x22, 0x00]).copy(out, 11)
  return out
}

const crcTable = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const pngChunk = (type: string, data: Uint8Array): Buffer => {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  Buffer.from(data).copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/** Deterministic noisy image; PNG is a real decodable RGB PNG, JPEG is a header+padding stub. */
export function noiseImage(
  width: number,
  height: number,
  imageType = 'png',
  quality: number | null = null
): Uint8Array {
  let seed = (width * 7919 + height) >>> 0
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed >>> 24
  }
  if (imageType === 'png') {
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(width, 0)
    ihdr.writeUInt32BE(height, 4)
    ihdr[8] = 8
    ihdr[9] = 2
    const raw = Buffer.alloc((width * 3 + 1) * height)
    let p = 0
    for (let y = 0; y < height; y += 1) {
      raw[p++] = 0
      for (let x = 0; x < width * 3; x += 1) raw[p++] = rand()
    }
    const idat = deflateSync(raw, { level: 6 })
    return Buffer.concat([
      pngBytes(width, height, 0),
      pngChunk('IDAT', idat),
      pngChunk('IEND', new Uint8Array())
    ])
  }
  const jpeg = jpegBytes(width, height)
  // Roughly 1.5 bytes per pixel keeps random-noise screenshots large, like PIL quality q.
  const extra = Math.max(0, Math.floor(width * height * (quality !== null ? 1.5 : 1.5)))
  const out = Buffer.alloc(jpeg.length + extra)
  Buffer.from(jpeg).copy(out, 0)
  for (let i = jpeg.length; i < out.length; i += 1) out[i] = rand()
  return out
}

/** Python `dict` values used in scripted pages converted to B3g PyValue. */
export function toPyValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'bigint')
    return value
  if (typeof value === 'number')
    return Number.isInteger(value) ? BigInt(value) : new PyFloatNumber(value)
  if (
    value instanceof PyFloatNumber ||
    value instanceof PyDateTime ||
    value instanceof ParseResult ||
    value instanceof PyPattern ||
    value instanceof PlaywrightError
  )
    return value
  if (Array.isArray(value)) return value.map(toPyValue)
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [toPyValue(k), toPyValue(v)]))
  if (typeof value === 'object')
    return new Map(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toPyValue(v)])
    )
  return value
}

/** Small asyncio.Event analogue for tests (no timers). */
export class TestEvent {
  private flag = false
  private waiters: Array<() => void> = []
  isSet(): boolean {
    return this.flag
  }
  set(): void {
    if (this.flag) return
    this.flag = true
    for (const resolve of this.waiters.splice(0)) resolve()
  }
  clear(): void {
    this.flag = false
  }
  wait(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal))
    if (this.flag) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => reject(abortError(signal))
      this.waiters.push(done)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

export type Waitable = TestEvent | Promise<unknown> | null | undefined
const waitOn = async (value: Waitable, signal?: AbortSignal): Promise<void> => {
  if (value === null || value === undefined) return
  if (value instanceof TestEvent) await value.wait(signal)
  else await withAbort(Promise.resolve(value), signal)
}

export type TestDriverOptions = {
  sleep?: (seconds: number) => Promise<void>
  clock?: () => number
  schedule?: (fn: () => void) => void
  callSoon?: (fn: () => void) => void
}
const realSleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000))

export class ScriptedDialog implements DialogDriver {
  readonly kind: string
  readonly message: string
  readonly defaultValue: string
  answer: readonly [string, string | null] | null = null
  readonly answered: Promise<readonly [string, string | null]>
  private resolveAnswered!: (value: readonly [string, string | null]) => void
  constructor(kind: string, message: string, defaultValue = '') {
    this.kind = kind
    this.message = message
    this.defaultValue = defaultValue
    this.answered = new Promise((resolve) => {
      this.resolveAnswered = resolve
    })
  }
  async accept(text?: string | null, _options?: DriverCallOptions): Promise<void> {
    this.answer = ['accept', text ?? null]
    this.resolveAnswered(this.answer)
  }
  async dismiss(_options?: DriverCallOptions): Promise<void> {
    this.answer = ['dismiss', null]
    this.resolveAnswered(this.answer)
  }
}

export class ScriptedDownload implements DownloadDriver {
  readonly suggestedFilename: string
  readonly url: string
  readonly content: Uint8Array
  readonly error: string
  savedTo: string | null = null
  cancelled = false
  constructor(suggestedFilename: string, content: Uint8Array = Buffer.from('data'), error = '') {
    this.suggestedFilename = suggestedFilename
    this.url = 'http://example.test/' + suggestedFilename
    this.content = content
    this.error = error
  }
  async cancel(_options?: DriverCallOptions): Promise<void> {
    this.cancelled = true
  }
  async saveAs(path: string, options?: DriverCallOptions): Promise<void> {
    const signal = options?.signal
    if (this.error) throw new RuntimeError(this.error)
    if (signal?.aborted) throw signal.reason
    fs.writeFileSync(path, this.content)
    this.savedTo = path
  }
}

type PageHandler = (kwargs: Record<string, unknown>) => unknown
export class ScriptedPage implements PageDriver {
  readonly browser: ScriptedBrowser
  private _url: string
  snapshotText: string
  boxesText = ''
  titleText: string
  htmlText = ''
  bodyText = ''
  passwordValues: string[] = []
  doc: bigint = BigInt(nextDoc++)
  probeResults: unknown[] = [{ hidden: [], visible: [], passwords: [] }]
  probeFailed = 0
  frameUrlMap: Record<string, string> = {}
  frameDocMap: Record<string, unknown> = {}
  framePrefixes: Record<string, string> = {}
  evalValue: unknown = null
  historyBack: string[] = []
  closed = false
  calls: Array<[string, Record<string, unknown>]> = []
  typed: Array<[string, string]> = []
  handlers: Record<string, PageHandler | undefined> = {}
  raises: Record<string, unknown> = {}
  hang: Set<string> = new Set()
  private activeSignal: AbortSignal | undefined

  constructor(browser: ScriptedBrowser, url = 'about:blank', snapshot = '', title = '') {
    this.browser = browser
    this._url = url
    this.snapshotText = snapshot
    this.titleText = title
  }
  get url(): string {
    return this._url
  }
  isClosed(): boolean {
    return this.closed
  }
  names(): string[] {
    return this.calls.map(([name]) => name)
  }
  load(url: string, snapshot: string | null = null, title: string | null = null): void {
    this.historyBack.push(this._url)
    this._url = url
    this.doc = BigInt(nextDoc++)
    const site = this.browser.site
    const entry = site instanceof Map ? site.get(url) : site[url]
    if (entry) {
      const map: Record<string, string> = {
        snapshot_text: 'snapshotText',
        boxes_text: 'boxesText',
        title_text: 'titleText',
        html_text: 'htmlText',
        body_text: 'bodyText'
      }
      for (const [name, value] of Object.entries(entry)) {
        const target = (map[name] ?? name) as keyof ScriptedPage
        ;(this as unknown as Record<string, unknown>)[target] = value
      }
    }
    if (snapshot !== null) this.snapshotText = snapshot
    if (title !== null) this.titleText = title
    this.browser.sink.navigationStarted(this, url)
  }
  openDialog(dialog: ScriptedDialog): ScriptedDialog {
    this.browser.sink.dialogOpened(this, dialog)
    return dialog
  }
  private async enter(name: string, kwargs: Record<string, unknown>): Promise<unknown> {
    const signal = this.activeSignal
    this.calls.push([name, { ...kwargs }])
    throwIfAborted(signal)
    if (this.browser.dead) throw new DriverDisconnectedError('the browser closed unexpectedly')
    if (this.closed) throw new PageClosedError('the tab was closed')
    if (Object.prototype.hasOwnProperty.call(this.raises, name)) throw this.raises[name]
    if (this.hang.has(name)) await this.browser.hung(signal)
    const handler = this.handlers[name]
    if (handler === undefined) return MISSING
    const result = handler({ ...kwargs })
    if (result !== null && typeof result === 'object' && 'then' in result)
      return await withAbort(result as Promise<unknown>, signal)
    return result
  }
  private async doCall(
    name: string,
    defaultValue: unknown,
    kwargs: Record<string, unknown>
  ): Promise<unknown> {
    const result = await this.enter(name, kwargs)
    return result === MISSING ? defaultValue : result
  }
  async title(timeout: number, _options?: DriverCallOptions): Promise<string> {
    return (await this.doCall('title', this.titleText, { timeout })) as string
  }
  async goto(url: string, timeout: number, _options?: DriverCallOptions): Promise<NavResponse> {
    const result = await this.enter('goto', { url, timeout })
    if (result === MISSING) {
      this.load(url)
      return navResponse({ url, status: 200 })
    }
    return result as NavResponse
  }
  async history(
    step: string,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<NavResponse | null> {
    const result = await this.enter('history', { step, timeout })
    if (result !== MISSING) return result as NavResponse | null
    if (step === 'reload') {
      this.doc = BigInt(nextDoc++)
      return navResponse({ url: this._url, status: 200 })
    }
    if (step === 'back' && this.historyBack.length > 0) {
      this._url = this.historyBack.pop() as string
      this.doc = BigInt(nextDoc++)
      return navResponse({ url: this._url, status: 200 })
    }
    return null
  }
  async waitForLoad(timeout: number, _options?: DriverCallOptions): Promise<void> {
    await this.doCall('wait_for_load', undefined, { timeout })
  }
  async snapshot(timeout: number, boxes = false, _options?: DriverCallOptions): Promise<string> {
    const def = boxes && this.boxesText ? this.boxesText : this.snapshotText
    if (boxes) return (await this.doCall('snapshot', def, { timeout, boxes: true })) as string
    return (await this.doCall('snapshot', def, { timeout })) as string
  }
  async probe(
    _script: string,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<ProbeFrames> {
    const result = await this.enter('probe', { timeout })
    if (result === MISSING)
      return probeFrames({ results: [...this.probeResults], failed: this.probeFailed })
    return result as ProbeFrames
  }
  async frameViews(
    refs: readonly string[],
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<Record<string, FrameView>> {
    const known = new Map<string, string>()
    for (const ref of Object.keys(this.frameDocMap)) known.set(ref, '')
    for (const [ref, url] of Object.entries(this.frameUrlMap)) known.set(ref, url)
    const views: Record<string, FrameView> = {}
    for (const [ref, url] of known) {
      if (!refs.includes(ref)) continue
      const doc = ref in this.frameDocMap ? toPyValue(this.frameDocMap[ref]) : null
      views[ref] = frameView({ url, doc })
    }
    return (await this.doCall('frame_views', views, { refs: [...refs], timeout })) as Record<
      string,
      FrameView
    >
  }
  async evaluate(expression: string, arg: unknown, options: EvaluateOptions): Promise<unknown> {
    const { ref = null, timeout } = options
    let result: unknown
    if (expression === DOCUMENT_ID_JS) {
      result = await this.doCall('document_id', this.doc, { timeout })
    } else if (expression === FRAME_DOCUMENT_ID_JS) {
      const prefix = ref ? ref.slice(0, Math.max(ref.lastIndexOf('e'), 0)) : ''
      const frame = this.framePrefixes[prefix]
      const doc = frame ? this.frameDocMap[frame] : null
      result = await this.doCall('frame_document', doc ?? null, { ref, timeout })
    } else if (expression === QUIET_JS) {
      result = await this.doCall('settle', 'quiet', { arg, timeout })
    } else {
      result = await this.doCall('evaluate', this.evalValue, { expression, ref, timeout })
    }
    return toPyValue(result)
  }
  async content(
    maxChars: number,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<PageContent> {
    const def = pageContent({
      html: cpSlice(this.htmlText, 0, maxChars),
      text: cpSlice(this.bodyText, 0, maxChars),
      htmlChars: cpLen(this.htmlText),
      textChars: cpLen(this.bodyText),
      passwords: [...this.passwordValues]
    })
    return (await this.doCall('content', def, { max_chars: maxChars, timeout })) as PageContent
  }
  async refCount(ref: string, timeout: number, _options?: DriverCallOptions): Promise<number> {
    const present = this.snapshotText.includes(`[ref=${ref}]`) ? 1 : 0
    return (await this.doCall('ref_count', present, { ref, timeout })) as number
  }
  async click(ref: string, options: ClickOptions): Promise<void> {
    await this.doCall('click', undefined, {
      ref,
      button: options.button,
      click_count: options.clickCount,
      modifiers: [...options.modifiers],
      timeout: options.timeout
    })
  }
  async clickAt(x: number, y: number, options: ClickOptions): Promise<void> {
    await this.doCall('click_at', undefined, {
      x,
      y,
      button: options.button,
      click_count: options.clickCount,
      modifiers: [...options.modifiers],
      timeout: options.timeout
    })
  }
  async fill(
    ref: string,
    text: string,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('fill', undefined, { ref, text, timeout })
  }
  async typeText(
    ref: string,
    text: string,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('type_text', undefined, { ref, text, timeout })
  }
  documentUrl(ref: string): string {
    const prefix = browserFramePrefix(ref)
    if (!prefix) return this._url
    const owner = frameOwners(parseSnapshot(this.snapshotText)).get(prefix)
    return owner ? (this.frameUrlMap[owner] ?? '') : ''
  }
  async typeChecked(
    ref: string,
    text: string,
    allow: (url: string) => boolean,
    options: TypeCheckedOptions
  ): Promise<string> {
    const result = await this.enter('type_checked', { ref, timeout: options.timeout })
    const url = result === MISSING ? this.documentUrl(ref) : (result as string)
    if (allow(url)) this.typed.push([ref, text])
    return url
  }
  async press(
    ref: string | null,
    key: string,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('press', undefined, { ref, key, timeout })
  }
  async select(
    ref: string,
    labels: readonly string[],
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<string[]> {
    return (await this.doCall('select', [...labels], {
      ref,
      labels: [...labels],
      timeout
    })) as string[]
  }
  async setChecked(
    ref: string,
    checked: boolean,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('set_checked', undefined, { ref, checked, timeout })
  }
  async hover(ref: string, timeout: number, _options?: DriverCallOptions): Promise<void> {
    await this.doCall('hover', undefined, { ref, timeout })
  }
  async hoverAt(
    x: number,
    y: number,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('hover_at', undefined, { x, y, timeout })
  }
  async scrollIntoView(ref: string, timeout: number, _options?: DriverCallOptions): Promise<void> {
    await this.doCall('scroll_into_view', undefined, { ref, timeout })
  }
  async wheel(
    dx: number,
    dy: number,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('wheel', undefined, { dx, dy, timeout })
  }
  async drag(
    ref: string,
    toRef: string,
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('drag', undefined, { ref, to_ref: toRef, timeout })
  }
  async dragBetween(
    start: string | readonly [number, number],
    end: string | readonly [number, number],
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('drag_between', undefined, { start, end, timeout })
  }
  async setInputFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('set_input_files', undefined, { ref, files: [...files], timeout })
  }
  async chooseFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    _options?: DriverCallOptions
  ): Promise<void> {
    await this.doCall('choose_files', undefined, { ref, files: [...files], timeout })
  }
  async waitForText(text: string, options: WaitForTextOptions): Promise<void> {
    await this.doCall('wait_for_text', undefined, {
      text,
      gone: options.gone,
      timeout: options.timeout
    })
  }
  async screenshot(options: ScreenshotOptions): Promise<Uint8Array> {
    const def = options.imageType === 'png' ? pngBytes(1280, 800) : jpegBytes(1280, 800)
    return (await this.doCall('screenshot', def, {
      ref: options.ref ?? null,
      full_page: options.fullPage,
      max_height: options.maxHeight,
      image_type: options.imageType,
      quality: options.quality ?? null,
      timeout: options.timeout
    })) as Uint8Array
  }
  async bringToFront(timeout: number, _options?: DriverCallOptions): Promise<void> {
    await this.doCall('bring_to_front', undefined, { timeout })
  }
  async close(timeout: number, _options?: DriverCallOptions): Promise<void> {
    await this.doCall('close', undefined, { timeout })
    this.markClosed()
  }
  markClosed(): void {
    if (!this.closed) {
      this.closed = true
      this.browser.sink.pageClosed(this)
    }
  }
}

export class ScriptedBrowser implements BrowserDriver {
  readonly driver: ScriptedDriver
  readonly plan: LaunchPlan
  readonly sink: EventSink
  alive = true
  connected = true
  dead = false
  killed = false
  readonly survivesKill: boolean
  killDelay = 0
  private killing: Promise<void> | null = null
  unresponsive = false
  probes = 0
  stages: string[] = []
  hangStages: Set<string> = new Set()
  failStages: Set<string> = new Set()
  pageList: ScriptedPage[] = []
  site: Record<string, Record<string, unknown>> | Map<string, Record<string, unknown>> = {}
  pageSetup: ((page: ScriptedPage) => void) | null = null
  private hungWaiters: Array<{ resolve: (v: never) => void; reject: (e: unknown) => void }> = []
  pids: number[]
  constructor(driver: ScriptedDriver, plan: LaunchPlan, sink: EventSink) {
    this.driver = driver
    this.plan = plan
    this.sink = sink
    this.survivesKill = driver.survivesKill
    const first = 4000 + 10 * driver.browsers.length
    this.pids = [first, first + 1, first + 2]
  }
  start(): void {
    const page = new ScriptedPage(this)
    this.pageList.push(page)
    this.sink.pageOpened(page)
  }
  get page(): ScriptedPage {
    return this.pages()[0]
  }
  hung(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    return new Promise((resolve, reject) => {
      const waiter = { resolve: () => undefined, reject: (_e: unknown) => undefined }
      waiter.resolve = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      waiter.reject = (e: unknown) => {
        signal?.removeEventListener('abort', onAbort)
        reject(e)
      }
      const onAbort = (): void => {
        const i = this.hungWaiters.indexOf(waiter)
        if (i >= 0) this.hungWaiters.splice(i, 1)
        reject(abortError(signal))
      }
      this.hungWaiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private release(error: unknown): void {
    const waiters = this.hungWaiters.splice(0)
    for (const w of waiters) w.reject(error)
  }
  pages(): ScriptedPage[] {
    return this.pageList.filter((p) => !p.closed)
  }
  isConnected(): boolean {
    return this.connected
  }
  async processIds(): Promise<number[]> {
    return this.connected ? [...this.pids] : []
  }
  async responsive(timeout: number, options?: DriverCallOptions): Promise<boolean> {
    this.probes += 1
    if (this.unresponsive) {
      await withAbort(this.driver.sleep(timeout), options?.signal)
      return false
    }
    throwIfAborted(options?.signal)
    return this.connected
  }
  async newPage(_timeout: number, options?: DriverCallOptions): Promise<ScriptedPage> {
    throwIfAborted(options?.signal)
    if (this.dead) throw new DriverDisconnectedError('the browser closed unexpectedly')
    const page = new ScriptedPage(this)
    if (this.pageSetup) this.pageSetup(page)
    this.pageList.push(page)
    this.sink.pageOpened(page)
    return page
  }
  openPopup(
    url: string,
    snapshot = '',
    title = '',
    opener: ScriptedPage | null = null
  ): ScriptedPage {
    const page = new ScriptedPage(this, url, snapshot, title)
    this.pageList.push(page)
    this.sink.pageOpened(page)
    if (opener) this.sink.popupOpened(opener, page)
    return page
  }
  crash(): void {
    this.alive = false
    this.connected = false
    this.dead = true
    this.release(new DriverDisconnectedError('the browser closed unexpectedly'))
    this.sink.disconnected()
  }
  private async stage(name: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    this.stages.push(name)
    if (this.hangStages.has(name)) {
      throwIfAborted(signal)
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(abortError(signal)), { once: true })
      })
    }
    if (this.failStages.has(name)) throw new Error(`${name} failed`)
  }
  async closeContext(options?: DriverCallOptions): Promise<void> {
    await this.stage('context', options?.signal)
    this.connected = false
    this.release(new PageClosedError('the tab was closed'))
  }
  async closeBrowser(options?: DriverCallOptions): Promise<void> {
    await this.stage('browser', options?.signal)
    this.alive = false
  }
  async stop(options?: DriverCallOptions): Promise<void> {
    await this.stage('playwright', options?.signal)
    this.alive = false
  }
  kill(): Promise<void> {
    if (this.killing === null) {
      this.killed = true
      this.connected = false
      this.release(new DriverDisconnectedError('the browser closed unexpectedly'))
      if (this.killDelay) {
        this.killing = this.driver.sleep(this.killDelay).then(() => {
          this.killedNow()
        })
      } else {
        this.killedNow()
        this.killing = Promise.resolve()
      }
    }
    return this.killing
  }
  private killedNow(): void {
    const wasAlive = this.alive
    this.alive = this.alive && this.survivesKill
    if (wasAlive && !this.alive) this.driver.callSoon(() => this.sink.disconnected())
  }
  exited(): boolean {
    return !this.alive
  }
}

export class ScriptedDriver implements Driver {
  readonly setup: ((browser: ScriptedBrowser) => void | Promise<void>) | null
  readonly sleep: (seconds: number) => Promise<void>
  readonly clock: () => number
  readonly callSoon: (fn: () => void) => void
  plans: LaunchPlan[] = []
  browsers: ScriptedBrowser[] = []
  fail: unknown = null
  failBeforeStart: unknown = null
  block: Waitable = null
  survivesKill = false
  cleanupHang: Waitable = null
  cleaning = false
  readonly started = new TestEvent()
  constructor(
    setup: ((browser: ScriptedBrowser) => void | Promise<void>) | null = null,
    options: TestDriverOptions = {}
  ) {
    this.setup = setup
    this.sleep = options.sleep ?? realSleep
    this.clock = options.clock ?? (() => performance.now() / 1000)
    this.callSoon = options.callSoon ?? ((fn) => setImmediate(fn))
  }
  get browser(): ScriptedBrowser {
    return this.browsers[this.browsers.length - 1]
  }
  alive(): ScriptedBrowser[] {
    return this.browsers.filter((b) => b.alive)
  }
  async launch(
    plan: LaunchPlan,
    sink: EventSink,
    options?: DriverCallOptions
  ): Promise<ScriptedBrowser> {
    const signal = options?.signal
    throwIfAborted(signal)
    this.plans.push(plan)
    if (this.failBeforeStart !== null) throw this.failBeforeStart
    const browser = new ScriptedBrowser(this, plan, sink)
    this.browsers.push(browser)
    sink.launchStarted(browser)
    this.started.set()
    try {
      if (this.block !== null) await waitOn(this.block, signal)
      throwIfAborted(signal)
      if (this.fail !== null) throw this.fail
      browser.start()
      if (this.setup !== null) await this.setup(browser)
      throwIfAborted(signal)
      return browser
    } catch (error) {
      this.cleaning = true
      const hook = options as { cancelHandled?: () => void } | undefined
      hook?.cancelHandled?.()
      if (this.cleanupHang !== null) await waitOn(this.cleanupHang)
      await browser.kill()
      throw error
    }
  }
}

export type WaitUntilOptions = {
  timeout?: number
  interval?: number
  what?: string
  now?: () => number
  sleep?: (seconds: number) => Promise<void>
}

/** KT tests/helpers/waiting.py wait_until with injected clock/sleep (no real wait in tests). */
export async function waitUntil(
  predicate: () => unknown,
  options: WaitUntilOptions = {}
): Promise<unknown> {
  const timeout = options.timeout ?? 60.0
  const interval = options.interval ?? 0.01
  const what = options.what ?? 'condition'
  const now = options.now ?? (() => performance.now() / 1000)
  const sleep = options.sleep ?? realSleep
  const deadline = now() + timeout
  for (;;) {
    const value = predicate()
    if (value) return value
    if (now() >= deadline) throw new Error(`timed out after ${timeout}s waiting for ${what}`)
    await sleep(interval)
  }
}

// A1: every async ScriptedPage driver method observes the signal in its options argument.
const SIGNAL_METHODS = [
  'title',
  'goto',
  'history',
  'waitForLoad',
  'snapshot',
  'probe',
  'frameViews',
  'evaluate',
  'content',
  'refCount',
  'click',
  'clickAt',
  'fill',
  'typeText',
  'typeChecked',
  'press',
  'select',
  'setChecked',
  'hover',
  'hoverAt',
  'scroll',
  'drag',
  'upload',
  'chooseFiles',
  'screenshot',
  'waitForText',
  'close'
] as const
const pageProto = ScriptedPage.prototype as unknown as Record<
  string,
  (...args: unknown[]) => unknown
>
for (const name of SIGNAL_METHODS) {
  const orig = pageProto[name]
  if (typeof orig !== 'function') continue
  pageProto[name] = function (this: ScriptedPage, ...args: unknown[]): unknown {
    const last = args.length > 0 ? args[args.length - 1] : undefined
    const opts =
      last !== null && typeof last === 'object' ? (last as { signal?: AbortSignal }) : undefined
    const holder = this as unknown as { activeSignal?: AbortSignal }
    const prev = holder.activeSignal
    holder.activeSignal = opts?.signal
    try {
      return orig.apply(this, args)
    } finally {
      holder.activeSignal = prev
    }
  }
}
