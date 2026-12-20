/**
 * Browser RPC protocol (B6b-1): pure types/constants/validation helpers usable by MAIN and child.
 * Must not import Cdp*, Electron, node:net, PipeServer/PipeClient implementations.
 */
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError
} from './agentThreadBrowserErrors'
import type { PipeErrorCode } from './agentThreadBrowserPipeCodec'

export const BROWSER_RPC_METHODS = [
  'page.title',
  'page.goto',
  'page.history',
  'page.waitForLoad',
  'page.snapshot',
  'page.probe',
  'page.frameViews',
  'page.evaluate',
  'page.content',
  'page.refCount',
  'page.click',
  'page.clickAt',
  'page.fill',
  'page.typeText',
  'page.press',
  'page.select',
  'page.setChecked',
  'page.hover',
  'page.hoverAt',
  'page.scrollIntoView',
  'page.wheel',
  'page.drag',
  'page.dragBetween',
  'page.setInputFiles',
  'page.chooseFiles',
  'page.waitForText',
  'page.screenshot',
  'page.bringToFront',
  'page.close',
  'browser.responsive',
  'browser.processIds',
  'browser.newPage',
  'browser.closeContext',
  'browser.configure',
  'browser.quit',
  'dialog.accept',
  'dialog.dismiss',
  'download.saveAs',
  'download.cancel',
  'image.downscale',
  'typeChecked.begin',
  'typeChecked.commit',
  'typeChecked.abort'
] as const

export type BrowserRpcMethod = (typeof BROWSER_RPC_METHODS)[number]

export const BROWSER_RPC_METHOD = Object.freeze({
  pageTitle: 'page.title',
  pageGoto: 'page.goto',
  pageHistory: 'page.history',
  pageWaitForLoad: 'page.waitForLoad',
  pageSnapshot: 'page.snapshot',
  pageProbe: 'page.probe',
  pageFrameViews: 'page.frameViews',
  pageEvaluate: 'page.evaluate',
  pageContent: 'page.content',
  pageRefCount: 'page.refCount',
  pageClick: 'page.click',
  pageClickAt: 'page.clickAt',
  pageFill: 'page.fill',
  pageTypeText: 'page.typeText',
  pagePress: 'page.press',
  pageSelect: 'page.select',
  pageSetChecked: 'page.setChecked',
  pageHover: 'page.hover',
  pageHoverAt: 'page.hoverAt',
  pageScrollIntoView: 'page.scrollIntoView',
  pageWheel: 'page.wheel',
  pageDrag: 'page.drag',
  pageDragBetween: 'page.dragBetween',
  pageSetInputFiles: 'page.setInputFiles',
  pageChooseFiles: 'page.chooseFiles',
  pageWaitForText: 'page.waitForText',
  pageScreenshot: 'page.screenshot',
  pageBringToFront: 'page.bringToFront',
  pageClose: 'page.close',
  browserResponsive: 'browser.responsive',
  browserProcessIds: 'browser.processIds',
  browserNewPage: 'browser.newPage',
  browserCloseContext: 'browser.closeContext',
  browserConfigure: 'browser.configure',
  browserQuit: 'browser.quit',
  dialogAccept: 'dialog.accept',
  dialogDismiss: 'dialog.dismiss',
  downloadSaveAs: 'download.saveAs',
  downloadCancel: 'download.cancel',
  imageDownscale: 'image.downscale',
  typeCheckedBegin: 'typeChecked.begin',
  typeCheckedCommit: 'typeChecked.commit',
  typeCheckedAbort: 'typeChecked.abort'
} as const satisfies Record<string, BrowserRpcMethod>)

export const BROWSER_RPC_RESERVED_METHODS = [
  'page.close',
  'browser.closeContext',
  'browser.quit',
  'browser.responsive',
  'dialog.accept',
  'dialog.dismiss',
  'download.cancel',
  'typeChecked.abort'
] as const

export type BrowserRpcReservedMethod = (typeof BROWSER_RPC_RESERVED_METHODS)[number]

export const isReservedMethod = (method: string): method is BrowserRpcReservedMethod =>
  method === 'page.close' ||
  method === 'browser.closeContext' ||
  method === 'browser.quit' ||
  method === 'browser.responsive' ||
  method === 'dialog.accept' ||
  method === 'dialog.dismiss' ||
  method === 'download.cancel' ||
  method === 'typeChecked.abort'

const FIXED_BACKSTOP_MS: Readonly<Record<string, number>> = Object.freeze({
  'browser.processIds': 10000,
  'browser.closeContext': 30000,
  'browser.configure': 10000,
  'browser.quit': 30000,
  'dialog.accept': 10000,
  'dialog.dismiss': 10000,
  'download.cancel': 10000,
  'image.downscale': 30000,
  'typeChecked.abort': 5000
})

const P_METHODS = new Set<string>([
  'page.goto',
  'page.history',
  'page.waitForLoad',
  'page.snapshot',
  'page.evaluate',
  'page.click',
  'page.fill',
  'page.typeText',
  'page.press',
  'page.select',
  'page.setChecked',
  'page.hover',
  'page.scrollIntoView',
  'page.setInputFiles',
  'page.waitForText'
])

const W_METHODS = new Set<string>([
  'page.title',
  'page.probe',
  'page.frameViews',
  'page.content',
  'page.refCount',
  'page.hoverAt',
  'page.wheel',
  'page.dragBetween',
  'page.bringToFront',
  'page.close',
  'browser.responsive',
  'browser.newPage',
  'typeChecked.begin',
  'typeChecked.commit'
])

/**
 * Fallback pipe timeout (ms) per protocol §1. `timeoutS` is the method's seconds argument.
 * All timeout-bearing methods reserve an extra 5s cleanup: single-step P/W -> T+15000
 * (P t=0 -> null, W t=0 -> 15000), chooseFiles -> 2T+15000 (t=0 null), screenshot -> 3T+15000
 * (t=0 null), clickAt/drag -> T+15000 (t=0 15000). Fixed methods unchanged; saveAs null.
 * Rule: if a method can fall into more than one timeout category, take the loosest category
 * (treat null as infinity), so a legal call such as page.evaluate with ref and timeout=0 is
 * never declared stuck by the pipe.
 */
export const backstopTimeoutMs = (method: string, timeoutS: number | undefined): number | null => {
  if (method === 'download.saveAs') return null
  const fixed = FIXED_BACKSTOP_MS[method]
  if (fixed !== undefined) return fixed
  const t = timeoutS === undefined ? 0 : timeoutS
  const positive = Number.isFinite(t) && t > 0
  const T = positive ? Math.ceil(t * 1000) : 0
  if (method === 'page.clickAt') return T + 15000
  if (method === 'page.drag') return positive ? T + 15000 : null
  if (method === 'page.chooseFiles') return positive ? 2 * T + 15000 : null
  if (method === 'page.screenshot') return positive ? 3 * T + 15000 : null
  if (P_METHODS.has(method)) return positive ? T + 15000 : null
  if (W_METHODS.has(method)) return positive ? T + 15000 : 15000
  return positive ? T + 15000 : null
}

export const BROWSER_RPC_MAX_MESSAGE_BYTES = 32 * 1024 * 1024
const S_LIMIT_BYTES = 256 * 1024
const M_LIMIT_BYTES = 32 * 1024 * 1024

/**
 * Single per-method pipe message limit (both directions use the same pipe limit; value is the
 * larger of the protocol request/response limits: S=256KiB, M/L/32MiB-special=32MiB).
 */
export const BROWSER_RPC_METHOD_LIMITS: Readonly<Record<BrowserRpcMethod, number>> = Object.freeze({
  'page.title': M_LIMIT_BYTES,
  'page.goto': M_LIMIT_BYTES,
  'page.history': M_LIMIT_BYTES,
  'page.waitForLoad': S_LIMIT_BYTES,
  'page.snapshot': M_LIMIT_BYTES,
  'page.probe': M_LIMIT_BYTES,
  'page.frameViews': M_LIMIT_BYTES,
  'page.evaluate': M_LIMIT_BYTES,
  'page.content': M_LIMIT_BYTES,
  'page.refCount': S_LIMIT_BYTES,
  'page.click': M_LIMIT_BYTES,
  'page.clickAt': M_LIMIT_BYTES,
  'page.fill': M_LIMIT_BYTES,
  'page.typeText': M_LIMIT_BYTES,
  'page.press': M_LIMIT_BYTES,
  'page.select': M_LIMIT_BYTES,
  'page.setChecked': M_LIMIT_BYTES,
  'page.hover': M_LIMIT_BYTES,
  'page.hoverAt': M_LIMIT_BYTES,
  'page.scrollIntoView': M_LIMIT_BYTES,
  'page.wheel': M_LIMIT_BYTES,
  'page.drag': M_LIMIT_BYTES,
  'page.dragBetween': M_LIMIT_BYTES,
  'page.setInputFiles': M_LIMIT_BYTES,
  'page.chooseFiles': M_LIMIT_BYTES,
  'page.waitForText': M_LIMIT_BYTES,
  'page.screenshot': M_LIMIT_BYTES,
  'page.bringToFront': S_LIMIT_BYTES,
  'page.close': S_LIMIT_BYTES,
  'browser.responsive': S_LIMIT_BYTES,
  'browser.processIds': S_LIMIT_BYTES,
  'browser.newPage': S_LIMIT_BYTES,
  'browser.closeContext': S_LIMIT_BYTES,
  'browser.configure': M_LIMIT_BYTES,
  'browser.quit': S_LIMIT_BYTES,
  'dialog.accept': S_LIMIT_BYTES,
  'dialog.dismiss': S_LIMIT_BYTES,
  'download.saveAs': S_LIMIT_BYTES,
  'download.cancel': S_LIMIT_BYTES,
  'image.downscale': M_LIMIT_BYTES,
  'typeChecked.begin': M_LIMIT_BYTES,
  'typeChecked.commit': M_LIMIT_BYTES,
  'typeChecked.abort': S_LIMIT_BYTES
})

export type DriverErrorTag =
  | 'DriverError'
  | 'DriverTimeoutError'
  | 'DriverDisconnectedError'
  | 'PageClosedError'
  | 'ContextDestroyedError'

export type RpcSerializedDriverError = Readonly<{
  tag: DriverErrorTag
  message: string
  detail?: string
}>

export type RpcResultEnvelope =
  Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; error: RpcSerializedDriverError }>

const MAX_ERROR_TEXT_CODE_UNITS = 20000
const isDriverErrorTag = (value: unknown): value is DriverErrorTag =>
  value === 'DriverError' ||
  value === 'DriverTimeoutError' ||
  value === 'DriverDisconnectedError' ||
  value === 'PageClosedError' ||
  value === 'ContextDestroyedError'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined

const callFailed = (): DriverError => new DriverError('the call failed')

const driverErrorWithAllowedTag = (error: unknown): DriverError | null => {
  if (error instanceof DriverTimeoutError) return error
  if (error instanceof DriverDisconnectedError) return error
  if (error instanceof PageClosedError) return error
  if (error instanceof ContextDestroyedError) return error
  if (error instanceof DriverError && error.constructor === DriverError) return error
  return null
}

const tagOfDriverError = (error: DriverError): DriverErrorTag => {
  if (error instanceof DriverTimeoutError) return 'DriverTimeoutError'
  if (error instanceof DriverDisconnectedError) return 'DriverDisconnectedError'
  if (error instanceof PageClosedError) return 'PageClosedError'
  if (error instanceof ContextDestroyedError) return 'ContextDestroyedError'
  return 'DriverError'
}

export const encodeDriverError = (error: unknown): RpcSerializedDriverError => {
  const driver = driverErrorWithAllowedTag(error)
  if (driver === null) return { tag: 'DriverError', message: 'the call failed' }
  const tag = tagOfDriverError(driver)
  const message = driver.message
  if (typeof message !== 'string' || message.length > MAX_ERROR_TEXT_CODE_UNITS) {
    return { tag: 'DriverError', message: 'the call failed' }
  }
  const detail =
    typeof driver.detail === 'string' && driver.detail.length > 0 ? driver.detail : undefined
  if (detail !== undefined && detail.length > MAX_ERROR_TEXT_CODE_UNITS) {
    return { tag: 'DriverError', message: 'the call failed' }
  }
  if (detail === undefined) return { tag, message }
  return { tag, message, detail }
}

const reconstructDriverError = (
  tag: DriverErrorTag,
  message: string,
  detail: string | undefined
): DriverError => {
  const options = detail === undefined ? undefined : { detail }
  switch (tag) {
    case 'DriverTimeoutError':
      return new DriverTimeoutError(message, options)
    case 'DriverDisconnectedError':
      return new DriverDisconnectedError(message, options)
    case 'PageClosedError':
      return new PageClosedError(message, options)
    case 'ContextDestroyedError':
      return new ContextDestroyedError(message, options)
    case 'DriverError':
      return new DriverError(message, options)
  }
}

export const decodeDriverError = (value: unknown): DriverError => {
  let candidate: unknown = value
  if (isRecord(candidate) && own(candidate, 'ok') === false) {
    const nested = own(candidate, 'error')
    if (isRecord(nested)) candidate = nested
  }
  if (!isRecord(candidate)) return callFailed()
  const allowedKeys = new Set(['tag', 'message', 'detail'])
  if (Object.keys(candidate).some((key) => !allowedKeys.has(key))) {
    throw new RpcProtocolError('invalid browser RPC result')
  }
  const tag = own(candidate, 'tag')
  if (!isDriverErrorTag(tag)) return callFailed()
  const message = own(candidate, 'message')
  if (typeof message !== 'string' || message.length > MAX_ERROR_TEXT_CODE_UNITS) return callFailed()
  let detail: string | undefined
  if (Object.prototype.hasOwnProperty.call(candidate, 'detail')) {
    const rawDetail = own(candidate, 'detail')
    if (typeof rawDetail !== 'string' || rawDetail.length > MAX_ERROR_TEXT_CODE_UNITS)
      return callFailed()
    detail = rawDetail
  }
  return reconstructDriverError(tag, message, detail)
}

const PIPE_ERROR_DRIVERS: Readonly<Record<PipeErrorCode, () => DriverError>> = {
  'protocol-error': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'frame-too-large': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'message-too-large': () => new DriverError('the call failed', { detail: 'message too large' }),
  'handshake-failed': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'not-connected': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'session-dead': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'connection-closed': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'in-flight-limit': () =>
    new DriverError('the call failed', { detail: 'too many in-flight requests' }),
  'invalid-request': () => callFailed(),
  'invalid-timeout': () => callFailed(),
  cancelled: () => new DriverError('the call was cancelled'),
  'cancel-timeout': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'request-timeout': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'outbound-backpressure': () =>
    new DriverError('the call failed', { detail: 'outbound queue limit exceeded' }),
  'pipe-unavailable': () => new DriverDisconnectedError('the browser closed unexpectedly'),
  'method-not-found': () => callFailed(),
  'handler-error': () => callFailed(),
  'internal-error': () => callFailed()
}
const isPipeErrorCode = (value: string): value is PipeErrorCode =>
  Object.prototype.hasOwnProperty.call(PIPE_ERROR_DRIVERS, value)

export const mapPipeError = (code: unknown): DriverError => {
  if (typeof code !== 'string' || !isPipeErrorCode(code)) return callFailed()
  return PIPE_ERROR_DRIVERS[code]()
}

export class RpcProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RpcProtocolError'
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_TEXT_CHARS = 10000
const MAX_REF = 64
const MAX_URL = 2_097_152
const MAX_STRING = 32_768
const MAX_ARRAY = 256
const RESULT_BIG_TEXT_MAX = 16_777_216
const RESULT_ARRAY_MAX = 4096
type JsonLimits = { maxDepth: number; maxNodes: number }
const PARAM_JSON_LIMITS: JsonLimits = { maxDepth: 64, maxNodes: 20000 }
const RESULT_JSON_LIMITS: JsonLimits = { maxDepth: 1024, maxNodes: 4_000_000 }

const isParamsObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const assertJsonSafe = (
  value: unknown,
  message = 'invalid browser RPC params',
  depth = 0,
  budget = { nodes: 0 },
  limits: JsonLimits = PARAM_JSON_LIMITS
): void => {
  if (depth > limits.maxDepth || ++budget.nodes > limits.maxNodes) {
    throw new RpcProtocolError(message)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RpcProtocolError(message)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJsonSafe(item, message, depth + 1, budget, limits)
    return
  }
  if (!isParamsObject(value)) return
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new RpcProtocolError(message)
    assertJsonSafe(value[key], message, depth + 1, budget, limits)
  }
}

const badValue = (): never => {
  throw new RpcProtocolError('invalid browser RPC params')
}
const text = (v: unknown, max: number): string =>
  typeof v === 'string' && v.length <= max ? v : badValue()
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : badValue())
const flag = (v: unknown): boolean => (typeof v === 'boolean' ? v : badValue())
const int = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= min && v <= max
    ? v
    : badValue()
const strs = (v: unknown, maxItems: number, maxLen: number): string[] => {
  if (!Array.isArray(v) || v.length > maxItems) return badValue()
  return v.map((item) => text(item, maxLen))
}
const oneOf = (v: unknown, allowed: readonly string[]): string => {
  if (typeof v !== 'string') return badValue()
  for (const item of allowed) if (item === v) return item
  return badValue()
}
class RpcReader {
  private readonly used = new Set<string>()
  constructor(
    private readonly obj: Record<string, unknown>,
    private readonly message: string
  ) {}
  private fail(): never {
    throw new RpcProtocolError(this.message)
  }
  private read(key: string): unknown {
    if (!Object.prototype.hasOwnProperty.call(this.obj, key)) return this.fail()
    this.used.add(key)
    return this.obj[key]
  }
  private strValue(v: unknown, max: number): string {
    if (typeof v !== 'string' || v.length > max) return this.fail()
    return v
  }
  private numValue(v: unknown): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) return this.fail()
    return v
  }
  private intValue(v: unknown, min: number, max: number): number {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || Object.is(v, -0) || v < min || v > max)
      return this.fail()
    return v
  }
  private boolValue(v: unknown): boolean {
    if (typeof v !== 'boolean') return this.fail()
    return v
  }
  private oneOfValue(v: unknown, allowed: readonly string[]): string {
    if (typeof v !== 'string') return this.fail()
    for (const item of allowed) if (item === v) return item
    return this.fail()
  }
  private strsValue(v: unknown, maxItems: number, maxLen: number): string[] {
    if (!Array.isArray(v) || v.length > maxItems) return this.fail()
    return v.map((item) => this.strValue(item, maxLen))
  }
  str(key: string, max: number): string {
    return this.strValue(this.read(key), max)
  }
  id(key: string): string {
    return this.str(key, 128)
  }
  ref(key: string): string {
    return this.str(key, MAX_REF)
  }
  url(key: string): string {
    return this.str(key, MAX_URL)
  }
  bool(key: string): boolean {
    return this.boolValue(this.read(key))
  }
  timeout(key: string): number {
    const n = this.numValue(this.read(key))
    if (n < 0 || n > 3600) return this.fail()
    return n
  }
  num(key: string): number {
    return this.numValue(this.read(key))
  }
  int(key: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
    return this.intValue(this.read(key), min, max)
  }
  enumOf(key: string, allowed: readonly string[]): string {
    return this.oneOfValue(this.read(key), allowed)
  }
  strs(key: string, maxItems: number, maxLen: number): string[] {
    return this.strsValue(this.read(key), maxItems, maxLen)
  }
  mods(key: string): string[] {
    return this.strs(key, 5, 64).map((m) =>
      this.oneOfValue(m, ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'])
    )
  }
  json(key: string, limits?: JsonLimits): unknown {
    const v = this.read(key)
    assertJsonSafe(v, this.message, 0, { nodes: 0 }, limits ?? PARAM_JSON_LIMITS)
    return v
  }
  pointOrRef(key: string): string | [number, number] {
    const v = this.read(key)
    if (typeof v === 'string') return this.strValue(v, MAX_REF)
    if (!Array.isArray(v) || v.length !== 2) return this.fail()
    const point: [number, number] = [this.numValue(v[0]), this.numValue(v[1])]
    return point
  }
  viewport(key: string): { width: number; height: number } {
    const v = this.read(key)
    if (!isParamsObject(v)) return this.fail()
    const keys = Object.keys(v)
    if (keys.some((k) => k !== 'width' && k !== 'height')) return this.fail()
    if (!Object.prototype.hasOwnProperty.call(v, 'width')) return this.fail()
    if (!Object.prototype.hasOwnProperty.call(v, 'height')) return this.fail()
    return {
      width: this.intValue(v.width, 1, 100000),
      height: this.intValue(v.height, 1, 100000)
    }
  }
  refNullable(key: string): string | null {
    const v = this.read(key)
    if (v === null) return null
    return this.strValue(v, MAX_REF)
  }
  optStr(key: string, max: number): string | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.obj, key)) return undefined
    return this.str(key, max)
  }
  optBool(key: string): boolean | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.obj, key)) return undefined
    return this.bool(key)
  }
  optRefNullable(key: string): string | null | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.obj, key)) return undefined
    return this.refNullable(key)
  }
  optQuality(key: string): number | null | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.obj, key)) return undefined
    const v = this.read(key)
    if (v === null) return null
    return this.intValue(v, 0, 100)
  }
  aborted(): { aborted?: boolean } {
    if (!Object.prototype.hasOwnProperty.call(this.obj, 'aborted')) return {}
    return { aborted: this.bool('aborted') }
  }
  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.obj, key)
  }
  nullableNum(key: string): number | null {
    const v = this.read(key)
    if (v === null) return null
    return this.numValue(v)
  }
  nullableStr(key: string, max: number): string | null {
    const v = this.read(key)
    if (v === null) return null
    return this.strValue(v, max)
  }
  optNullableStr(key: string, max: number): string | null | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.obj, key)) return undefined
    return this.nullableStr(key, max)
  }
  intArray(key: string, maxItems: number): number[] {
    const v = this.read(key)
    if (!Array.isArray(v) || v.length > maxItems) return this.fail()
    return v.map((item) => this.intValue(item, 0, Number.MAX_SAFE_INTEGER))
  }
  jsonArray(key: string, maxItems: number, limits?: JsonLimits): unknown[] {
    const v = this.read(key)
    if (!Array.isArray(v) || v.length > maxItems) return this.fail()
    const budget = { nodes: 0 }
    const activeLimits = limits ?? PARAM_JSON_LIMITS
    for (const item of v) assertJsonSafe(item, this.message, 0, budget, activeLimits)
    return v
  }
  finish(): void {
    for (const key of Object.keys(this.obj)) if (!this.used.has(key)) this.fail()
  }
}

const ab = (r: RpcReader): { aborted?: boolean } => r.aborted()

const PARAM_PARSERS = {
  'page.title': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.goto': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    url: r.url('url'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.history': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    step: r.enumOf('step', ['back', 'forward', 'reload']),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.waitForLoad': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.snapshot': (r: RpcReader) => {
    const boxes = r.optBool('boxes')
    return {
      pageId: r.id('pageId'),
      ...(boxes === undefined ? {} : { boxes }),
      timeout: r.timeout('timeout'),
      ...ab(r)
    }
  },
  'page.probe': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    script: r.str('script', MAX_STRING),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.frameViews': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    refs: r.strs('refs', MAX_ARRAY, MAX_REF),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.evaluate': (r: RpcReader) => {
    const ref = r.optRefNullable('ref')
    return {
      pageId: r.id('pageId'),
      expression: r.str('expression', MAX_STRING),
      arg: r.json('arg'),
      ...(ref === undefined ? {} : { ref }),
      timeout: r.timeout('timeout'),
      ...ab(r)
    }
  },
  'page.content': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    maxChars: r.int('maxChars', 0),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.refCount': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.click': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    button: r.enumOf('button', ['left', 'right', 'middle']),
    clickCount: r.int('clickCount', 1, 100),
    modifiers: r.mods('modifiers'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.clickAt': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    x: r.num('x'),
    y: r.num('y'),
    button: r.enumOf('button', ['left', 'right', 'middle']),
    clickCount: r.int('clickCount', 1, 100),
    modifiers: r.mods('modifiers'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.fill': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    text: r.str('text', MAX_TEXT_CHARS),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.typeText': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    text: r.str('text', MAX_TEXT_CHARS),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.press': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.refNullable('ref'),
    key: r.str('key', MAX_STRING),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.select': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    labels: r.strs('labels', 20, MAX_STRING),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.setChecked': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    checked: r.bool('checked'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.hover': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.hoverAt': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    x: r.num('x'),
    y: r.num('y'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.scrollIntoView': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.wheel': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    dx: r.num('dx'),
    dy: r.num('dy'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.drag': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    toRef: r.ref('toRef'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.dragBetween': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    start: r.pointOrRef('start'),
    end: r.pointOrRef('end'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.setInputFiles': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    files: r.strs('files', 20, MAX_STRING),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.chooseFiles': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    files: r.strs('files', 20, MAX_STRING),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.waitForText': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    text: r.str('text', MAX_TEXT_CHARS),
    gone: r.bool('gone'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.screenshot': (r: RpcReader) => {
    const ref = r.optRefNullable('ref')
    const quality = r.optQuality('quality')
    return {
      pageId: r.id('pageId'),
      ...(ref === undefined ? {} : { ref }),
      fullPage: r.bool('fullPage'),
      maxHeight: r.int('maxHeight', 0, 1000000000),
      imageType: r.enumOf('imageType', ['png', 'jpeg']),
      ...(quality === undefined ? {} : { quality }),
      timeout: r.timeout('timeout'),
      ...ab(r)
    }
  },
  'page.bringToFront': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'page.close': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'browser.responsive': (r: RpcReader) => ({ timeout: r.timeout('timeout'), ...ab(r) }),
  'browser.processIds': (r: RpcReader) => ({ ...ab(r) }),
  'browser.newPage': (r: RpcReader) => ({ timeout: r.timeout('timeout'), ...ab(r) }),
  'browser.closeContext': (r: RpcReader) => ({ ...ab(r) }),
  'browser.configure': (r: RpcReader) => ({
    proxyPort: r.int('proxyPort', 0, 65535),
    viewport: r.viewport('viewport'),
    ...ab(r)
  }),
  'browser.quit': (r: RpcReader) => ({ ...ab(r) }),
  'dialog.accept': (r: RpcReader) => {
    const text = r.optStr('text', MAX_STRING)
    return {
      dialogId: r.str('dialogId', MAX_STRING),
      ...(text === undefined ? {} : { text }),
      ...ab(r)
    }
  },
  'dialog.dismiss': (r: RpcReader) => ({ dialogId: r.str('dialogId', MAX_STRING), ...ab(r) }),
  'download.saveAs': (r: RpcReader) => ({
    downloadId: r.str('downloadId', MAX_STRING),
    path: r.str('path', MAX_STRING),
    ...ab(r)
  }),
  'download.cancel': (r: RpcReader) => ({
    downloadId: r.str('downloadId', MAX_STRING),
    ...ab(r)
  }),
  'image.downscale': (r: RpcReader) => ({
    maxBytes: r.int('maxBytes', 1, 32 * 1024 * 1024),
    ...ab(r)
  }),
  'typeChecked.begin': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    ref: r.ref('ref'),
    timeout: r.timeout('timeout'),
    ...ab(r)
  }),
  'typeChecked.commit': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    token: r.str('token', MAX_STRING),
    text: r.str('text', MAX_TEXT_CHARS),
    ...ab(r)
  }),
  'typeChecked.abort': (r: RpcReader) => ({
    pageId: r.id('pageId'),
    token: r.str('token', MAX_STRING),
    ...ab(r)
  })
}

export type BrowserRpcParams = {
  [M in BrowserRpcMethod]: ReturnType<(typeof PARAM_PARSERS)[M]>
}

export const isBrowserRpcMethod = (s: string): s is BrowserRpcMethod => {
  for (const method of BROWSER_RPC_METHODS) if (method === s) return true
  return false
}

const invokeParamParser = <M extends BrowserRpcMethod>(
  method: M,
  reader: RpcReader,
  table: { [K in BrowserRpcMethod]: (r: RpcReader) => BrowserRpcParams[K] }
): BrowserRpcParams[M] => table[method](reader)

export const parseRpcParams = <M extends BrowserRpcMethod>(
  method: M,
  value: unknown
): BrowserRpcParams[M] => {
  const bad = (): never => {
    throw new RpcProtocolError('invalid browser RPC params')
  }
  if (!isBrowserRpcMethod(method)) return bad()
  if (!isParamsObject(value)) return bad()
  for (const key of Object.keys(value)) if (FORBIDDEN_KEYS.has(key)) return bad()
  const reader = new RpcReader(value, 'invalid browser RPC params')
  const parsed = invokeParamParser(method, reader, PARAM_PARSERS)
  reader.finish()
  return parsed
}

const RESULT_MSG = 'invalid browser RPC result'
const EVENT_MSG = 'invalid browser RPC event'
const badResult = (): never => {
  throw new RpcProtocolError(RESULT_MSG)
}
const badEvent = (): never => {
  throw new RpcProtocolError(EVENT_MSG)
}
const resultReader = (value: unknown): RpcReader => {
  if (!isParamsObject(value)) return badResult()
  return new RpcReader(value, RESULT_MSG)
}
const eventReader = (value: unknown): RpcReader => {
  if (!isParamsObject(value)) return badEvent()
  return new RpcReader(value, EVENT_MSG)
}
const withResult = <T>(value: unknown, fn: (r: RpcReader) => T): T => {
  const r = resultReader(value)
  const out = fn(r)
  r.finish()
  return out
}
const withEvent = <T>(value: unknown, fn: (r: RpcReader) => T): T => {
  const r = eventReader(value)
  const out = fn(r)
  r.finish()
  return out
}

type VoidResult = Record<string, never> | null
const voidResult = (value: unknown): VoidResult => {
  if (value === null) return null
  return withResult(value, (): Record<string, never> => ({}))
}
type NavResult = { url: string; status: number | null; blocked?: string | null; download?: boolean }
const navResult = (value: unknown, nullable: boolean): NavResult | null => {
  if (nullable && value === null) return null
  return withResult(value, (r) => {
    const out: NavResult = { url: r.url('url'), status: r.nullableNum('status') }
    const blocked = r.optNullableStr('blocked', MAX_STRING)
    if (blocked !== undefined) out.blocked = blocked
    const download = r.optBool('download')
    if (download !== undefined) out.download = download
    return out
  })
}
type ScreenshotResult = { bytes: number; mimeType?: string; width?: number; height?: number }
const screenshotResult = (value: unknown, bodyLength: number): ScreenshotResult => {
  return withResult(value, (r) => {
    const bytes = r.int('bytes', 0)
    if (bytes !== bodyLength) return badResult()
    const out: ScreenshotResult = { bytes }
    if (r.has('mimeType')) out.mimeType = r.str('mimeType', 64)
    if (r.has('width')) out.width = r.int('width', 0)
    if (r.has('height')) out.height = r.int('height', 0)
    return out
  })
}
const downscaleResult = (value: unknown, bodyLength: number): { bytes: number | null } => {
  return withResult(value, (r) => {
    const bytes = r.nullableNum('bytes')
    if (bytes === null) {
      if (bodyLength !== 0) return badResult()
      return { bytes: null }
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes !== bodyLength) return badResult()
    return { bytes }
  })
}

const RESULT_PARSERS = {
  'page.title': (v: unknown) =>
    withResult(v, (r) => ({ title: r.str('title', RESULT_BIG_TEXT_MAX) })),
  'page.goto': (v: unknown) => navResult(v, false),
  'page.history': (v: unknown) => navResult(v, true),
  'page.waitForLoad': (v: unknown) => voidResult(v),
  'page.snapshot': (v: unknown) =>
    withResult(v, (r) => ({ snapshot: r.str('snapshot', 16_777_216) })),
  'page.probe': (v: unknown) =>
    withResult(v, (r) => ({
      results: r.jsonArray('results', RESULT_ARRAY_MAX, RESULT_JSON_LIMITS),
      failed: r.int('failed', 0)
    })),
  'page.frameViews': (v: unknown) => {
    if (!isParamsObject(v)) return badResult()
    const keys = Object.keys(v)
    if (keys.length > MAX_ARRAY) return badResult()
    const out: Record<string, { url: string; doc: unknown }> = {}
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) return badResult()
      out[key] = withResult(v[key], (r) => ({
        url: r.url('url'),
        doc: r.json('doc', RESULT_JSON_LIMITS)
      }))
    }
    return out
  },
  'page.evaluate': (v: unknown) => {
    assertJsonSafe(v, RESULT_MSG, 0, { nodes: 0 }, RESULT_JSON_LIMITS)
    return v
  },
  'page.content': (v: unknown) =>
    withResult(v, (r) => {
      const out: {
        html: string
        text: string
        htmlChars?: number
        textChars?: number
        passwords?: string[]
      } = { html: r.str('html', 16_777_216), text: r.str('text', 16_777_216) }
      if (r.has('htmlChars')) out.htmlChars = r.int('htmlChars', 0)
      if (r.has('textChars')) out.textChars = r.int('textChars', 0)
      if (r.has('passwords')) out.passwords = r.strs('passwords', 20000, MAX_TEXT_CHARS)
      return out
    }),
  'page.refCount': (v: unknown) => withResult(v, (r) => ({ count: r.int('count', 0) })),
  'page.click': (v: unknown) => voidResult(v),
  'page.clickAt': (v: unknown) => voidResult(v),
  'page.fill': (v: unknown) => voidResult(v),
  'page.typeText': (v: unknown) => voidResult(v),
  'page.press': (v: unknown) => voidResult(v),
  'page.select': (v: unknown) =>
    withResult(v, (r) => ({
      selected: r.strs('selected', MAX_ARRAY, RESULT_BIG_TEXT_MAX)
    })),
  'page.setChecked': (v: unknown) => voidResult(v),
  'page.hover': (v: unknown) => voidResult(v),
  'page.hoverAt': (v: unknown) => voidResult(v),
  'page.scrollIntoView': (v: unknown) => voidResult(v),
  'page.wheel': (v: unknown) => voidResult(v),
  'page.drag': (v: unknown) => voidResult(v),
  'page.dragBetween': (v: unknown) => voidResult(v),
  'page.setInputFiles': (v: unknown) => voidResult(v),
  'page.chooseFiles': (v: unknown) => voidResult(v),
  'page.waitForText': (v: unknown) => voidResult(v),
  'page.screenshot': (v: unknown, bodyLength: number) => screenshotResult(v, bodyLength),
  'page.bringToFront': (v: unknown) => voidResult(v),
  'page.close': (v: unknown) => voidResult(v),
  'browser.responsive': (v: unknown) =>
    withResult(v, (r) => ({ responsive: r.bool('responsive') })),
  'browser.processIds': (v: unknown) =>
    withResult(v, (r) => ({ pids: r.intArray('pids', RESULT_ARRAY_MAX) })),
  'browser.newPage': (v: unknown) =>
    withResult(v, (r) => ({ pageId: r.id('pageId'), url: r.url('url') })),
  'browser.closeContext': (v: unknown) => voidResult(v),
  'browser.configure': (v: unknown) => withResult(v, (r) => ({ ok: r.bool('ok') })),
  'browser.quit': (v: unknown) => voidResult(v),
  'dialog.accept': (v: unknown) => voidResult(v),
  'dialog.dismiss': (v: unknown) => voidResult(v),
  'download.saveAs': (v: unknown) => voidResult(v),
  'download.cancel': (v: unknown) => voidResult(v),
  'image.downscale': (v: unknown, bodyLength: number) => downscaleResult(v, bodyLength),
  'typeChecked.begin': (v: unknown) =>
    withResult(v, (r) => ({
      token: r.str('token', MAX_STRING),
      frameUrl: r.url('frameUrl'),
      remainingMs: r.int('remainingMs', 0, 3_600_000)
    })),
  'typeChecked.commit': (v: unknown) => withResult(v, (r) => ({ url: r.url('url') })),
  'typeChecked.abort': (v: unknown) =>
    withResult(v, (r) => {
      const url = r.optNullableStr('url', MAX_URL)
      return url === undefined ? {} : { url }
    })
} satisfies { [M in BrowserRpcMethod]: (value: unknown, bodyLength: number) => unknown }

export type BrowserRpcResult = {
  [M in BrowserRpcMethod]: ReturnType<(typeof RESULT_PARSERS)[M]>
}

const invokeResultParser = <M extends BrowserRpcMethod>(
  method: M,
  value: unknown,
  bodyLength: number,
  table: { [K in BrowserRpcMethod]: (v: unknown, b: number) => BrowserRpcResult[K] }
): BrowserRpcResult[M] => table[method](value, bodyLength)

export const parseRpcResult = <M extends BrowserRpcMethod>(
  method: M,
  value: unknown,
  bodyLength: number
): { ok: true; value: BrowserRpcResult[M] } | { ok: false; error: DriverError } => {
  if (!isBrowserRpcMethod(method)) return badResult()
  if (!isParamsObject(value)) return badResult()
  for (const key of Object.keys(value)) if (FORBIDDEN_KEYS.has(key)) return badResult()
  if (value.ok === true) {
    if (!Object.prototype.hasOwnProperty.call(value, 'value')) return badResult()
    if (Object.keys(value).some((k) => k !== 'ok' && k !== 'value')) return badResult()
    const binary = method === 'page.screenshot' || method === 'image.downscale'
    if (!binary && bodyLength !== 0) return badResult()
    return { ok: true, value: invokeResultParser(method, value.value, bodyLength, RESULT_PARSERS) }
  }
  if (value.ok === false) {
    if (bodyLength !== 0) return badResult()
    if (!Object.prototype.hasOwnProperty.call(value, 'error')) return badResult()
    if (Object.keys(value).some((k) => k !== 'ok' && k !== 'error')) return badResult()
    if (!isParamsObject(value.error)) return badResult()
    return { ok: false, error: decodeDriverError(value.error) }
  }
  return badResult()
}

export type PageOpenedEvent = {
  pageId: string
  openerId?: string
  url: string | null
  oversized?: true
}
export type PageClosedEvent = { pageId: string }
export type PageUrlEvent = { pageId: string; url: string | null; oversized?: true }
export type DialogOpenedEvent = {
  pageId: string
  dialogId: string
  kind: string
  message: string | null
  defaultValue: string | null
  oversized?: true
}
export type DownloadStartedEvent = {
  pageId: string
  downloadId: string
  suggestedFilename: string | null
  url: string | null
  oversized?: true
}
export type DownloadProgressEvent = {
  downloadId: string
  receivedBytes: number
  totalBytes: number
}
export type DownloadFinishedEvent = {
  downloadId: string
  state: string
  receivedBytes: number
}
export type NavigationStartedEvent = {
  pageId: string
  url?: string | null
  oversized?: true
}
export type WindowOpeningEvent = { pageId: string }
export type BrowserDisconnectedEvent = { reason: string }

export type BrowserRpcEvent =
  | { event: 'page.opened'; params: PageOpenedEvent }
  | { event: 'page.closed'; params: PageClosedEvent }
  | { event: 'page.url'; params: PageUrlEvent }
  | { event: 'dialog.opened'; params: DialogOpenedEvent }
  | { event: 'download.started'; params: DownloadStartedEvent }
  | { event: 'download.progress'; params: DownloadProgressEvent }
  | { event: 'download.finished'; params: DownloadFinishedEvent }
  | { event: 'navigation.started'; params: NavigationStartedEvent }
  | { event: 'window.opening'; params: WindowOpeningEvent }
  | { event: 'browser.disconnected'; params: BrowserDisconnectedEvent }

const eventOversized = (r: RpcReader): boolean => {
  const v = r.optBool('oversized')
  if (v === false) return badEvent()
  return v === true
}
const EVENT_PARSERS = {
  'page.opened': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => {
      const oversized = eventOversized(r)
      const pageId = r.id('pageId')
      const openerId = r.optStr('openerId', 128)
      const url = r.nullableStr('url', MAX_URL)
      if (url === null && !oversized) return badEvent()
      if (oversized && url !== null) return badEvent()
      return {
        event: 'page.opened',
        params: {
          pageId,
          ...(openerId === undefined ? {} : { openerId }),
          url,
          ...(oversized ? { oversized: true } : {})
        }
      }
    }),
  'page.closed': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => ({ event: 'page.closed', params: { pageId: r.id('pageId') } })),
  'page.url': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => {
      const oversized = eventOversized(r)
      const pageId = r.id('pageId')
      const url = r.nullableStr('url', MAX_URL)
      if (url === null && !oversized) return badEvent()
      if (oversized && url !== null) return badEvent()
      return {
        event: 'page.url',
        params: { pageId, url, ...(oversized ? { oversized: true } : {}) }
      }
    }),
  'dialog.opened': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => {
      const oversized = eventOversized(r)
      const pageId = r.id('pageId')
      const dialogId = r.id('dialogId')
      const kind = r.str('kind', 64)
      const message = r.nullableStr('message', 1_000_000)
      const defaultValue = r.nullableStr('defaultValue', 1_000_000)
      const sawNull = message === null || defaultValue === null
      if (!oversized && sawNull) return badEvent()
      if (oversized && !sawNull) return badEvent()
      return {
        event: 'dialog.opened',
        params: {
          pageId,
          dialogId,
          kind,
          message,
          defaultValue,
          ...(oversized ? { oversized: true } : {})
        }
      }
    }),
  'download.started': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => {
      const oversized = eventOversized(r)
      const pageId = r.id('pageId')
      const downloadId = r.id('downloadId')
      const suggestedFilename = r.nullableStr('suggestedFilename', 32_768)
      const url = r.nullableStr('url', MAX_URL)
      const sawNull = suggestedFilename === null || url === null
      if (!oversized && sawNull) return badEvent()
      if (oversized && !sawNull) return badEvent()
      return {
        event: 'download.started',
        params: {
          pageId,
          downloadId,
          suggestedFilename,
          url,
          ...(oversized ? { oversized: true } : {})
        }
      }
    }),
  'download.progress': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => ({
      event: 'download.progress',
      params: {
        downloadId: r.id('downloadId'),
        receivedBytes: r.int('receivedBytes', 0),
        totalBytes: r.int('totalBytes', 0)
      }
    })),
  'download.finished': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => ({
      event: 'download.finished',
      params: {
        downloadId: r.id('downloadId'),
        state: r.enumOf('state', ['completed', 'cancelled', 'interrupted']),
        receivedBytes: r.int('receivedBytes', 0)
      }
    })),
  'navigation.started': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => {
      const oversized = eventOversized(r)
      const pageId = r.id('pageId')
      let url: string | null | undefined
      if (r.has('url')) url = r.nullableStr('url', MAX_URL)
      if (url === null && !oversized) return badEvent()
      if (oversized && url !== null) return badEvent()
      return {
        event: 'navigation.started',
        params: {
          pageId,
          ...(url === undefined ? {} : { url }),
          ...(oversized ? { oversized: true } : {})
        }
      }
    }),
  'window.opening': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => ({ event: 'window.opening', params: { pageId: r.id('pageId') } })),
  'browser.disconnected': (p: unknown): BrowserRpcEvent =>
    withEvent(p, (r) => ({
      event: 'browser.disconnected',
      params: { reason: r.str('reason', 64) }
    }))
} satisfies { [E in BrowserRpcEvent['event']]: (params: unknown) => BrowserRpcEvent }

export type BrowserRpcEventName = keyof typeof EVENT_PARSERS
export const isBrowserRpcEventName = (s: string): s is BrowserRpcEventName => {
  for (const name of Object.keys(EVENT_PARSERS)) if (name === s) return true
  return false
}
const invokeEventParser = <E extends BrowserRpcEventName>(
  event: E,
  params: unknown,
  table: { [K in BrowserRpcEventName]: (p: unknown) => BrowserRpcEvent }
): BrowserRpcEvent => table[event](params)

export const parseRpcEvent = (event: string, params: unknown): BrowserRpcEvent => {
  if (!isBrowserRpcEventName(event)) return badEvent()
  return invokeEventParser(event, params, EVENT_PARSERS)
}
