/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/driver.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the page-side scripts such as `_CONTENT_JS`, `first_line`,
 * `timeout_reason` and the timeout rules. Modified for MagicPot.
 */
/**
 * Read-only CDP implementation of the B5a PageDriver subset (no Electron, no pipe wiring).
 *
 * Implements: url, isClosed, title, goto, history, waitForLoad, snapshot, probe, frameViews,
 * evaluate, content, refCount. Actions/dialogs/downloads/browser lifecycle are B5b/B6b.
 *
 * B5a review1 highlights:
 * - evaluate follows Playwright's real evaluation path: normalizeEvaluationExpression, then
 *   Runtime.callFunctionOn on the per-context vendored UtilityScript (objectId retained once per
 *   execution context), Playwright SerializedValue arguments/results, getExceptionMessage and
 *   crExecutionContext rewriteError. CdpPage.evaluate returns the raw SerializedValue; MAIN
 *   validates depth/nodes and decodes it (report §8).
 * - Navigation waits use Page.setLifecycleEventsEnabled + per-loader DOMContentLoaded tracking,
 *   not Page.domContentEventFired; same-document navigations wait Page.navigatedWithinDocument.
 * - Timeouts follow KT: Playwright-ms methods treat 0 as no deadline and report
 *   `timed out after X s`; asyncio.wait_for methods treat 0 as immediate timeout and report
 *   `timed out`.
 */
import {
  BrowserCdpActions,
  translateActionError,
  type BrowserCdpActionsOptions
} from './agentThreadBrowserCdpActions'
import {
  ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
  ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION,
  buildPlaywrightAriaCallOptions,
  routeAriaRefFrame
} from './agentThreadBrowserAriaInvoke'
import { stitchAriaFrameText, type AriaFrameSnapshot } from './agentThreadBrowserAriaFrames'
import {
  BrowserCdpAbortedError,
  BrowserCdpCommandError,
  BrowserCdpDisconnectedError,
  BrowserCdpTimeoutError,
  type BrowserCdpFrame,
  type BrowserCdpFrameRuntime,
  type BrowserCdpSession,
  type BrowserCdpUtilityRuntime
} from './agentThreadBrowserCdpSession'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError
} from './agentThreadBrowserErrors'
import {
  frameView,
  navResponse,
  pageContent,
  probeFrames,
  type ClickOptions,
  type DialogDriver,
  type DriverCallOptions,
  type EvaluateOptions,
  type FrameView,
  type NavResponse,
  type PageContent,
  type ProbeFrames,
  type ScreenshotOptions,
  type TypeCheckedOptions,
  type WaitForTextOptions
} from './agentThreadBrowserProtocol'

export const BROWSER_CDP_DEFAULT_MAX_RAW_SNAPSHOT_BYTES = 4 * 1024 * 1024
export const BROWSER_CDP_DEFAULT_EVALUATE_MAX_BYTES = 4 * 1024 * 1024
export const BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE =
  'snapshot raw text exceeds the maximum byte size'
export const BROWSER_CDP_EVALUATE_TOO_LARGE_MESSAGE =
  'evaluate result exceeds the maximum byte size'
export const BROWSER_CDP_DOCUMENT_ID_JS = '() => performance.timeOrigin'
export const BROWSER_SNAPSHOT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000] as const
export const BROWSER_CDP_DETAIL_MAX_CHARS = 10000
export const BROWSER_UTILITY_EVALUATE_FUNCTION_DECLARATION =
  '(utilityScript, ...args) => utilityScript.evaluate(...args)'

/** KT driver.py `_CONTENT_JS` ported verbatim (doctype+outerHTML, body innerText, passwords). */
export const BROWSER_CONTENT_SCRIPT = `(limit) => {
  const doctype = document.doctype
    ? new XMLSerializer().serializeToString(document.doctype) : "";
  const root = document.documentElement;
  const html = doctype + (root ? root.outerHTML : "");
  const body = document.body;
  const text = body ? body.innerText : (root ? root.textContent || "" : "");
  const passwords = [];
  for (const field of document.querySelectorAll("input[type=password]")) {
    for (const value of [field.value, field.getAttribute("value")]) {
      if (value && passwords.length < 100) passwords.push(value.slice(0, 1000));
    }
  }
  return {html: html.slice(0, limit), text: text.slice(0, limit),
          htmlChars: html.length, textChars: text.length, passwords};
}`

const KT_TIMEOUT_HINTS: ReadonlyArray<readonly [string, string]> = [
  [
    'intercepts pointer events',
    'another element covers it (for example a banner or overlay); close that first, or click by x/y'
  ],
  ['element is not enabled', 'the element is disabled'],
  ['element is not editable', 'the element is not editable'],
  ['element is not visible', 'the element is not visible'],
  ['element is not stable', 'the element keeps moving'],
  ['did not find some options', 'no option has that label'],
  [
    'element was detached from the DOM',
    'the element was replaced while acting; take a snapshot and retry'
  ]
]

const CALL_PREFIX = /^(?:Error: )?(?:[A-Za-z]+\.[A-Za-z_]+: )?(?:Error: )?/
const TIMEOUT_MS_PATTERN = /Timeout (\d+)ms exceeded/

/** KT driver.py `first_line`. */
export const firstLine = (
  message: string,
  limit: number = BROWSER_CDP_DETAIL_MAX_CHARS
): string => {
  const line = (message || '').trim().split('\n', 1)[0]?.trim() ?? ''
  return line.replace(CALL_PREFIX, '').slice(0, limit)
}

const formatSeconds = (ms: number): string => {
  const seconds = ms / 1000
  return Number(seconds.toPrecision(6)).toString()
}

/** KT driver.py `timeout_reason`. */
export const timeoutReason = (message: string): string => {
  const match = TIMEOUT_MS_PATTERN.exec(message)
  const head = match ? `timed out after ${formatSeconds(Number(match[1]))} s` : 'timed out'
  const hint = KT_TIMEOUT_HINTS.find(([needle]) => message.includes(needle))?.[1] ?? ''
  return hint.length > 0 ? `${head}: ${hint}` : head
}

export type ScreenshotCaptureRect = { x: number; y: number; width: number; height: number }
export type ScreenshotCaptureResult = { bytes: Uint8Array; width: number; height: number }
export type ScreenshotCapturePort = (
  rect: ScreenshotCaptureRect
) => Promise<ScreenshotCaptureResult>
export type ScreenshotImageCodec = {
  resize(
    image: ScreenshotCaptureResult,
    width: number,
    height: number
  ): ScreenshotCaptureResult | Promise<ScreenshotCaptureResult>
  encodePng(image: ScreenshotCaptureResult): Uint8Array | Promise<Uint8Array>
  encodeJpeg(image: ScreenshotCaptureResult, quality: number): Uint8Array | Promise<Uint8Array>
}
export type DeviceMetricsOverride = {
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
  screenWidth?: number
  screenHeight?: number
  screenOrientation?: { angle: number; type: string }
  dontSetVisibleSize?: boolean
}

export type BrowserCdpPageOptions = Readonly<{
  maxRawSnapshotBytes?: number
  evaluateMaxBytes?: number
  viewportSize?: { width: number; height: number } | null
  closeTab?: () => Promise<void>
  capturePage?: ScreenshotCapturePort
  imageCodec?: ScreenshotImageCodec
  deviceMetricsOverride?: DeviceMetricsOverride | null
}>

const IN_PAGE_PREPARE_FOR_SCREENSHOTS_SOURCE =
  'function inPagePrepareForScreenshots(screenshotStyle, hideCaret, disableAnimations, syncAnimations) {\n  if (syncAnimations) {\n    const style = document.createElement("style");\n    style.textContent = "body {}";\n    document.head.appendChild(style);\n    document.documentElement.getBoundingClientRect();\n    style.remove();\n  }\n  if (!screenshotStyle && !hideCaret && !disableAnimations)\n    return;\n  const collectRoots = (root, roots2 = []) => {\n    roots2.push(root);\n    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);\n    do {\n      const node = walker.currentNode;\n      const shadowRoot = node instanceof Element ? node.shadowRoot : null;\n      if (shadowRoot)\n        collectRoots(shadowRoot, roots2);\n    } while (walker.nextNode());\n    return roots2;\n  };\n  const roots = collectRoots(document);\n  const cleanupCallbacks = [];\n  if (screenshotStyle) {\n    for (const root of roots) {\n      const styleTag = document.createElement("style");\n      styleTag.textContent = screenshotStyle;\n      if (root === document)\n        document.documentElement.append(styleTag);\n      else\n        root.append(styleTag);\n      cleanupCallbacks.push(() => {\n        styleTag.remove();\n      });\n    }\n  }\n  if (hideCaret) {\n    const elements = /* @__PURE__ */ new Map();\n    for (const root of roots) {\n      root.querySelectorAll("input,textarea,[contenteditable]").forEach((element3) => {\n        elements.set(element3, {\n          value: element3.style.getPropertyValue("caret-color"),\n          priority: element3.style.getPropertyPriority("caret-color")\n        });\n        element3.style.setProperty("caret-color", "transparent", "important");\n      });\n    }\n    cleanupCallbacks.push(() => {\n      for (const [element3, value2] of elements)\n        element3.style.setProperty("caret-color", value2.value, value2.priority);\n    });\n  }\n  if (disableAnimations) {\n    const infiniteAnimationsToResume = /* @__PURE__ */ new Set();\n    const handleAnimations = (root) => {\n      for (const animation of root.getAnimations()) {\n        if (!animation.effect || animation.playbackRate === 0 || infiniteAnimationsToResume.has(animation))\n          continue;\n        const endTime = animation.effect.getComputedTiming().endTime;\n        if (Number.isFinite(endTime)) {\n          try {\n            animation.finish();\n          } catch (e) {\n          }\n        } else {\n          try {\n            animation.cancel();\n            infiniteAnimationsToResume.add(animation);\n          } catch (e) {\n          }\n        }\n      }\n    };\n    for (const root of roots) {\n      const handleRootAnimations = handleAnimations.bind(null, root);\n      handleRootAnimations();\n      root.addEventListener("transitionrun", handleRootAnimations);\n      root.addEventListener("animationstart", handleRootAnimations);\n      cleanupCallbacks.push(() => {\n        root.removeEventListener("transitionrun", handleRootAnimations);\n        root.removeEventListener("animationstart", handleRootAnimations);\n      });\n    }\n    cleanupCallbacks.push(() => {\n      for (const animation of infiniteAnimationsToResume) {\n        try {\n          animation.play();\n        } catch (e) {\n        }\n      }\n    });\n  }\n  window.__pwCleanupScreenshot = () => {\n    for (const cleanupCallback of cleanupCallbacks)\n      cleanupCallback();\n    delete window.__pwCleanupScreenshot;\n  };\n}'
const SCREENSHOT_PREPARE_DECLARATION = `function() { (${IN_PAGE_PREPARE_FOR_SCREENSHOTS_SOURCE})(undefined, true, false, false) }`
const SCREENSHOT_CLEANUP_DECLARATION =
  'function() { window.__pwCleanupScreenshot && window.__pwCleanupScreenshot() }'
const SCREENSHOT_FONTS_DECLARATION =
  'function() { return document.fonts ? document.fonts.ready.then(() => true) : true }'
// KT driver.py:119-122 (_SCROLL_HEIGHT_JS), evaluated as an expression like page.evaluate(fn).
const SCREENSHOT_SCROLL_HEIGHT_JS =
  '() => Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0)'
// KT driver.py:69 (_SCROLL_JS), evaluated as an expression like page.evaluate(fn).
const SCREENSHOT_SCROLL_JS = '() => [window.scrollX, window.scrollY]'
const SCREENSHOT_METRICS_DECLARATION = `function() {
  const body = document.body
  const doc = document.documentElement
  if (!body || !doc) return null
  return {
    scrollWidth: Math.max(body.scrollWidth, doc.scrollWidth, body.offsetWidth, doc.offsetWidth, body.clientWidth, doc.clientWidth),
    scrollHeight: Math.max(body.scrollHeight, doc.scrollHeight, body.offsetHeight, doc.offsetHeight, body.clientHeight, doc.clientHeight),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    scrollX: window.scrollX || 0,
    scrollY: window.scrollY || 0
  }
}`
const SCREENSHOT_SCROLL_TO_DECLARATION =
  "function(x, y) { window.scrollTo({ left: x, top: y, behavior: 'instant' }) }"
const SCREENSHOT_METRICS_JS =
  '(() => ({scrollWidth: Math.max(document.documentElement ? document.documentElement.scrollWidth : 0, document.body ? document.body.scrollWidth : 0), scrollHeight: Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0), innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio || 1, scrollX: window.scrollX || 0, scrollY: window.scrollY || 0}))()'
const enclosingIntRect = (rect: {
  x: number
  y: number
  width: number
  height: number
}): {
  x: number
  y: number
  width: number
  height: number
} => {
  const x = Math.floor(rect.x + 1e-3)
  const y = Math.floor(rect.y + 1e-3)
  const x2 = Math.ceil(rect.x + rect.width - 1e-3)
  const y2 = Math.ceil(rect.y + rect.height - 1e-3)
  return { x, y, width: x2 - x, height: y2 - y }
}
const enclosingIntSize = (size: {
  width: number
  height: number
}): { width: number; height: number } => ({
  width: Math.floor(size.width + 1e-3),
  height: Math.floor(size.height + 1e-3)
})
const trimClipToSize = (
  clip: { x: number; y: number; width: number; height: number },
  size: { width: number; height: number }
): { x: number; y: number; width: number; height: number } => {
  const p1 = {
    x: Math.max(0, Math.min(clip.x, size.width)),
    y: Math.max(0, Math.min(clip.y, size.height))
  }
  const p2 = {
    x: Math.max(0, Math.min(clip.x + clip.width, size.width)),
    y: Math.max(0, Math.min(clip.y + clip.height, size.height))
  }
  const result = { x: p1.x, y: p1.y, width: p2.x - p1.x, height: p2.y - p1.y }
  if (!(result.width > 0 && result.height > 0)) {
    throw new DriverError('the call failed', {
      detail: 'Clipped area is either empty or outside the resulting image'
    })
  }
  return result
}

type TimeoutMode = 'playwright' | 'waitFor'

type OperationContext = {
  mode: TimeoutMode
  totalMs: number
  deadline: number | null
  signal?: AbortSignal
}

type SnapshotContext = OperationContext & { boxes: boolean }

type CdpRemoteObject = {
  type?: string
  subtype?: string
  value?: unknown
  unserializableValue?: string
  objectId?: string
  description?: string
}

type CdpExceptionDetails = {
  text?: string
  stackTrace?: {
    callFrames?: Array<{
      url?: string
      lineNumber?: number
      columnNumber?: number
      functionName?: string
    }>
  }
  exception?: { description?: string; value?: unknown }
}

type ResolvedRefElement = {
  frame: BrowserCdpFrame
  runtime: BrowserCdpFrameRuntime
  isolatedObjectId: string
}

class JavaScriptEvaluationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JavaScriptEvaluationError'
  }
}

const UNRESULT_UNDEFINED = Symbol('unresult-undefined')
const CONTINUE_POLLING = Symbol('continue-polling')

const errorMessageOf = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const looksLikeSessionClosed = (message: string): boolean => {
  const lower = message.toLowerCase()
  return (
    lower.includes('session closed') ||
    lower.includes('target closed') ||
    lower.includes('browser has been closed') ||
    lower.includes('websocket is not open')
  )
}

const looksLikeContextDestroyed = (message: string): boolean => {
  const lower = message.toLowerCase()
  return (
    lower.includes('execution context was destroyed') ||
    lower.includes('cannot find context') ||
    lower.includes('cannot find execution context') ||
    lower.includes('cannot find default execution context') ||
    lower.includes('could not find object with given id') ||
    lower.includes('cannot find object with given id') ||
    lower.includes('no frame with given id') ||
    lower.includes('frame with the given id was not found')
  )
}

/** Playwright crProtocolHelper.getExceptionMessage. */
export const getExceptionMessage = (details: CdpExceptionDetails | undefined): string => {
  if (details === undefined) return 'evaluation failed'
  if (details.exception !== undefined && details.exception !== null) {
    if (
      typeof details.exception.description === 'string' &&
      details.exception.description.length > 0
    )
      return details.exception.description
    return String(details.exception.value)
  }
  let message = details.text ?? ''
  if (details.stackTrace?.callFrames !== undefined) {
    for (const callframe of details.stackTrace.callFrames) {
      const location = `${callframe.url ?? ''}:${callframe.lineNumber ?? 0}:${callframe.columnNumber ?? 0}`
      const functionName = callframe.functionName || '<anonymous>'
      message += `\n    at ${functionName} (${location})`
    }
  }
  return message
}

/** Playwright crExecutionContext.rewriteError (adapted to our CDP error wrapper). */
const rewriteEvaluationError = (
  message: string
): BrowserCdpCommandError | typeof UNRESULT_UNDEFINED => {
  if (
    message.includes('Object reference chain is too long') ||
    message.includes('CBOR: stack limit exceeded')
  ) {
    return new BrowserCdpCommandError(
      'Runtime.callFunctionOn',
      'Cannot serialize result: object reference chain is too long.'
    )
  }
  if (message.includes("Object couldn't be returned by value")) return UNRESULT_UNDEFINED
  if (message.includes('Promise was collected')) {
    return new BrowserCdpCommandError(
      'Runtime.callFunctionOn',
      'Resulting promise was garbage collected.'
    )
  }
  if (looksLikeSessionClosed(message)) {
    return new BrowserCdpCommandError('Runtime.callFunctionOn', message)
  }
  // JS exceptions are handled before this helper (exceptionDetails). Anything else is a
  // protocol/session hiccup; Playwright treats it as context destruction.
  return new BrowserCdpCommandError(
    'Runtime.callFunctionOn',
    'Execution context was destroyed, most likely because of a navigation.'
  )
}

/** Playwright normalizeEvaluationExpression (Python clients do not pass isFunction). */
export const normalizeEvaluationExpression = (expression: string, isFunction?: boolean): string => {
  let normalized = expression.trim()
  if (isFunction === true) {
    // JS-client path only; Python does not set isFunction. Keep Playwright's coercion intent
    // without evaluating the expression at normalization time.
    if (!/^(async\s+)?(function\b|\()/.test(normalized) && !/=>/.test(normalized))
      normalized = `function ${normalized}`
  }
  if (/^(async)?\s*function(\s|\()/.test(normalized)) {
    const bodyEnd = findFunctionBodyEnd(normalized)
    // Wrap a single function source so eval returns the function object; top-level multi-
    // statement programs such as `function f(){}; f()` must stay unwrapped for eval.
    if (bodyEnd >= 0 && normalized.slice(bodyEnd).trim() === '') {
      normalized = `(${normalized})`
    }
  }
  return normalized
}

const skipQuoted = (source: string, start: number): number => {
  const quote = source[start]
  let index = start + 1
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\\') {
      index += 2
      continue
    }
    if (quote === '`' && ch === '$' && source[index + 1] === '{') {
      let depth = 1
      index += 2
      while (index < source.length && depth > 0) {
        if (source[index] === '{') depth += 1
        else if (source[index] === '}') depth -= 1
        else if (source[index] === '"' || source[index] === "'" || source[index] === '`')
          index = skipQuoted(source, index) - 1
        index += 1
      }
      continue
    }
    if (ch === quote) return index + 1
    index += 1
  }
  return source.length
}

const skipCommentOrWhitespace = (source: string, start: number): number => {
  let index = start
  while (index < source.length) {
    const ch = source[index]
    if (/\s/.test(ch)) {
      index += 1
      continue
    }
    if (ch === '/' && source[index + 1] === '/') {
      const nl = source.indexOf('\n', index + 2)
      index = nl < 0 ? source.length : nl + 1
      continue
    }
    if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 2
      continue
    }
    break
  }
  return index
}

const findFunctionBodyEnd = (source: string): number => {
  let index = 0
  // Find the parameter list `(` after the function keyword/name.
  let parenStart = -1
  while (index < source.length) {
    const ch = source[index]
    if (ch === '"' || ch === "'" || ch === '`') {
      index = skipQuoted(source, index)
      continue
    }
    if (ch === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      index = skipCommentOrWhitespace(source, index)
      continue
    }
    if (ch === '(') {
      parenStart = index
      break
    }
    index += 1
  }
  if (parenStart < 0) return -1
  let depth = 1
  index = parenStart + 1
  while (index < source.length && depth > 0) {
    const ch = source[index]
    if (ch === '"' || ch === "'" || ch === '`') {
      index = skipQuoted(source, index)
      continue
    }
    if (ch === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      index = skipCommentOrWhitespace(source, index)
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    index += 1
  }
  if (depth !== 0) return -1
  index = skipCommentOrWhitespace(source, index)
  if (source[index] !== '{') return -1
  let braceDepth = 1
  index += 1
  while (index < source.length && braceDepth > 0) {
    const ch = source[index]
    if (ch === '"' || ch === "'" || ch === '`') {
      index = skipQuoted(source, index)
      continue
    }
    if (ch === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      index = skipCommentOrWhitespace(source, index)
      continue
    }
    if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
    index += 1
  }
  return braceDepth === 0 ? index : -1
}

/** Playwright SerializedValue encoder for arguments (None/bool/int/float/str/list/dict). */
export const serializeEvaluationArgument = (value: unknown): unknown => {
  const visited = new Map<object, number>()
  const state = { lastId: 0 }
  const inner = (current: unknown): unknown => {
    if (current === undefined) return { v: 'undefined' }
    if (current === null) return { v: 'null' }
    if (typeof current === 'boolean' || typeof current === 'string') return current
    if (typeof current === 'number') {
      if (Object.is(current, Number.NaN)) return { v: 'NaN' }
      if (Object.is(current, Number.POSITIVE_INFINITY)) return { v: 'Infinity' }
      if (Object.is(current, Number.NEGATIVE_INFINITY)) return { v: '-Infinity' }
      if (Object.is(current, -0)) return { v: '-0' }
      return current
    }
    if (typeof current === 'bigint') return { bi: current.toString() }
    if (typeof current === 'function' || typeof current === 'symbol') {
      throw new DriverError('the argument is not serializable')
    }
    if (typeof current === 'object') {
      const existing = visited.get(current)
      if (existing !== undefined) return { ref: existing }
      if (Array.isArray(current)) {
        const id = ++state.lastId
        visited.set(current, id)
        return { a: current.map((item) => inner(item)), id }
      }
      const id = ++state.lastId
      visited.set(current, id)
      const entries: Array<{ k: string; v: unknown }> = []
      for (const key of Object.keys(current as Record<string, unknown>)) {
        entries.push({ k: key, v: inner((current as Record<string, unknown>)[key]) })
      }
      return { o: entries, id }
    }
    throw new DriverError('the argument is not serializable')
  }
  return inner(value)
}

const TYPED_ARRAY_CTORS: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
  i8: Int8Array,
  ui8: Uint8Array,
  ui8c: Uint8ClampedArray,
  i16: Int16Array,
  ui16: Uint16Array,
  i32: Int32Array,
  ui32: Uint32Array,
  f32: Float32Array,
  f64: Float64Array,
  bi64: BigInt64Array as unknown as new (buffer: ArrayBuffer) => ArrayBufferView,
  bui64: BigUint64Array as unknown as new (buffer: ArrayBuffer) => ArrayBufferView
}

/** Playwright utilityScriptSerializers.parseEvaluationResultValue (used internally for content/probe/frameViews). */
export const parseSerializedValue = (
  value: unknown,
  refs = new Map<number, unknown>()
): unknown => {
  if (Object.is(value, undefined)) return undefined
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    if ('ref' in record) return refs.get(record.ref as number)
    if ('v' in record) {
      switch (record.v) {
        case 'undefined':
          return undefined
        case 'null':
          return null
        case 'NaN':
          return Number.NaN
        case 'Infinity':
          return Number.POSITIVE_INFINITY
        case '-Infinity':
          return Number.NEGATIVE_INFINITY
        case '-0':
          return -0
        default:
          return undefined
      }
    }
    if ('d' in record) return new Date(String(record.d))
    if ('u' in record) return new URL(String(record.u))
    if ('bi' in record) return BigInt(String(record.bi))
    if ('e' in record) {
      const e = record.e as { n?: string; m?: string; s?: string }
      const error = new Error(e.m ?? '')
      error.name = e.n ?? 'Error'
      error.stack = e.s
      return error
    }
    if ('r' in record) {
      const r = record.r as { p?: string; f?: string }
      return new RegExp(r.p ?? '', r.f ?? '')
    }
    if ('a' in record) {
      const array: unknown[] = []
      refs.set(record.id as number, array)
      for (const item of record.a as unknown[]) array.push(parseSerializedValue(item, refs))
      return array
    }
    if ('o' in record) {
      const object: Record<string, unknown> = {}
      refs.set(record.id as number, object)
      for (const entry of record.o as Array<{ k: string; v: unknown }>) {
        if (entry.k === '__proto__') continue
        object[entry.k] = parseSerializedValue(entry.v, refs)
      }
      return object
    }
    if ('ta' in record) {
      const ta = record.ta as { b: string; k: string }
      const bytes = Buffer.from(ta.b, 'base64')
      const Ctor = TYPED_ARRAY_CTORS[ta.k]
      if (Ctor === undefined) return undefined
      return new Ctor(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    }
    if ('ab' in record) {
      const ab = record.ab as { b: string }
      const bytes = Buffer.from(ab.b, 'base64')
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    }
  }
  return value
}

const serializedByteLength = (value: unknown): number => {
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    throw new DriverError('the call failed', { detail: 'unserializable result' })
  }
  return json === undefined ? 0 : Buffer.byteLength(json, 'utf8')
}

const pythonReprString = (value: string): string => {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = ''
  for (const ch of value) {
    if (ch === '\\') out += '\\\\'
    else if (ch === quote) out += `\\${quote}`
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch.charCodeAt(0) < 0x20) out += `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
    else out += ch
  }
  return `${quote}${out}${quote}`
}

export class BrowserCdpPage {
  private readonly session: BrowserCdpSession
  private readonly maxRawSnapshotBytes: number
  private readonly evaluateMaxBytes: number
  private readonly viewportSize: { width: number; height: number } | null
  private readonly closeTabPort: (() => Promise<void>) | undefined
  private readonly capturePagePort: ScreenshotCapturePort | undefined
  private readonly imageCodecPort: ScreenshotImageCodec | undefined
  private deviceMetricsOverrideState: DeviceMetricsOverride | null
  private actionsInstance: BrowserCdpActions | undefined

  constructor(session: BrowserCdpSession, options: BrowserCdpPageOptions = {}) {
    this.session = session
    this.closeTabPort = options.closeTab
    this.capturePagePort = options.capturePage
    this.imageCodecPort = options.imageCodec
    this.deviceMetricsOverrideState = options.deviceMetricsOverride ?? null
    this.maxRawSnapshotBytes =
      options.maxRawSnapshotBytes ?? BROWSER_CDP_DEFAULT_MAX_RAW_SNAPSHOT_BYTES
    this.evaluateMaxBytes = options.evaluateMaxBytes ?? BROWSER_CDP_DEFAULT_EVALUATE_MAX_BYTES
    if (!Number.isSafeInteger(this.maxRawSnapshotBytes) || this.maxRawSnapshotBytes < 1)
      throw new Error('Invalid maxRawSnapshotBytes.')
    if (!Number.isSafeInteger(this.evaluateMaxBytes) || this.evaluateMaxBytes < 1)
      throw new Error('Invalid evaluateMaxBytes.')
    if (options.viewportSize !== undefined && options.viewportSize !== null) {
      if (
        !Number.isFinite(options.viewportSize.width) ||
        !Number.isFinite(options.viewportSize.height) ||
        options.viewportSize.width <= 0 ||
        options.viewportSize.height <= 0
      ) {
        throw new Error('Invalid viewportSize.')
      }
      this.viewportSize = {
        width: options.viewportSize.width,
        height: options.viewportSize.height
      }
    } else {
      this.viewportSize = null
    }
    void session
      .send('Page.setInterceptFileChooserDialog', { enabled: true }, { timeoutMs: null })
      .catch(() => {})
  }

  private get actions(): BrowserCdpActions {
    if (this.actionsInstance === undefined) {
      const actionOptions: BrowserCdpActionsOptions = { viewportSize: this.viewportSize }
      this.actionsInstance = new BrowserCdpActions(this.session, actionOptions)
    }
    return this.actionsInstance
  }

  async click(ref: string, options: ClickOptions): Promise<void> {
    this.assertOpen()
    await this.actions.click(ref, options)
  }

  async clickAt(x: number, y: number, options: ClickOptions): Promise<void> {
    this.assertOpen()
    await this.actions.clickAt(x, y, options)
  }

  async fill(
    ref: string,
    text: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.fill(ref, text, timeout, options)
  }

  async typeText(
    ref: string,
    text: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.typeText(ref, text, timeout, options)
  }

  async press(
    ref: string | null,
    key: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.press(ref, key, timeout, options)
  }

  async select(
    ref: string,
    labels: readonly string[],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<string[]> {
    this.assertOpen()
    return await this.actions.select(ref, labels, timeout, options)
  }

  async setChecked(
    ref: string,
    checked: boolean,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.setChecked(ref, checked, timeout, options)
  }

  async typeChecked(
    ref: string,
    text: string,
    allow: (url: string) => boolean,
    options: TypeCheckedOptions
  ): Promise<string> {
    this.assertOpen()
    return await this.actions.typeChecked(ref, text, allow, options)
  }

  async typeCheckedBegin(
    ref: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<{ token: string; frameUrl: string; remainingMs: number }> {
    this.assertOpen()
    return await this.actions.typeCheckedBegin(ref, timeout, options)
  }

  async typeCheckedCommit(
    token: string,
    text: string,
    options: DriverCallOptions = {}
  ): Promise<string> {
    this.assertOpen()
    return await this.actions.typeCheckedCommit(token, text, options)
  }

  async typeCheckedAbort(token: string): Promise<string | undefined> {
    return await this.actions.typeCheckedAbort(token)
  }

  onDialogOpened(listener: (dialog: DialogDriver) => void): () => void {
    return this.session.onEvent('Page.javascriptDialogOpening', (params, sessionId) => {
      const kind = typeof params.type === 'string' ? params.type : ''
      const message = typeof params.message === 'string' ? params.message : ''
      const defaultValue = typeof params.defaultPrompt === 'string' ? params.defaultPrompt : ''
      let handled = false
      const dialog: DialogDriver = {
        kind,
        message,
        defaultValue,
        accept: async (text, options = {}) => {
          if (handled) {
            throw new DriverError('the call failed', {
              detail: 'Cannot accept dialog which is already handled!'
            })
          }
          if (kind === 'prompt') {
            throw new DriverError('the call failed', { detail: 'prompt() is not supported' })
          }
          handled = true
          await this.answerDialog(kind, sessionId, true, text, options)
        },
        dismiss: async (options = {}) => {
          if (handled) {
            throw new DriverError('the call failed', {
              detail: 'Cannot dismiss dialog which is already handled!'
            })
          }
          handled = true
          await this.answerDialog(kind, sessionId, false, null, options)
        }
      }
      listener(dialog)
    })
  }

  private async answerDialog(
    kind: string,
    sessionId: string | undefined,
    accept: boolean,
    text: string | null | undefined,
    options: DriverCallOptions
  ): Promise<void> {
    try {
      const params: Record<string, unknown> = { accept }
      if (text !== undefined && text !== null) params.promptText = text
      await this.session.send('Page.handleJavaScriptDialog', params, {
        ...(sessionId === undefined ? {} : { sessionId }),
        timeoutMs: null,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      })
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  setDeviceMetricsOverrideState(metrics: DeviceMetricsOverride | null): void {
    this.deviceMetricsOverrideState = metrics
  }

  async screenshot(options: ScreenshotOptions): Promise<Uint8Array> {
    this.assertOpen()
    const format = options.imageType
    if (format !== 'png' && format !== 'jpeg') {
      throw new DriverError('the call failed', { detail: `Unknown image type ${String(format)}` })
    }
    const capturePort = this.capturePagePort
    const codec = this.imageCodecPort
    if (capturePort === undefined || codec === undefined) {
      throw new DriverError('the call failed', {
        detail: 'screenshot host ports are not available'
      })
    }
    if (options.ref !== undefined && options.ref !== null) {
      return await this.screenshotElement(options)
    }
    let scrollHeightValue: unknown = 0
    if (options.fullPage) {
      const heightContext = this.makeWaitForContext(options.timeout, options.signal)
      const rawHeight = await this.sendWithContext(
        'Runtime.evaluate',
        { expression: `(${SCREENSHOT_SCROLL_HEIGHT_JS})()`, returnByValue: true },
        heightContext,
        undefined
      )
      scrollHeightValue = this.screenshotEvaluateValue(rawHeight)
    }
    const context = this.makePlaywrightContext(options.timeout, options.signal)
    const metrics = await this.screenshotMetrics(context, options.fullPage)
    let rect: ScreenshotCaptureRect
    if (options.fullPage) {
      const fullPageSize = { width: metrics.scrollWidth, height: metrics.scrollHeight }
      const docRect =
        typeof scrollHeightValue === 'number' && scrollHeightValue > options.maxHeight
          ? trimClipToSize(
              { x: 0, y: 0, width: this.viewportSize?.width ?? 1280, height: options.maxHeight },
              fullPageSize
            )
          : { x: 0, y: 0, width: fullPageSize.width, height: fullPageSize.height }
      const target = enclosingIntSize({ width: docRect.width, height: docRect.height })
      rect = { x: docRect.x, y: docRect.y, width: target.width, height: target.height }
    } else {
      const viewportSize = { width: metrics.innerWidth, height: metrics.innerHeight }
      const viewportRect = trimClipToSize(
        { x: 0, y: 0, width: viewportSize.width, height: viewportSize.height },
        viewportSize
      )
      const target = enclosingIntSize({
        width: viewportRect.width,
        height: viewportRect.height
      })
      rect = {
        x: metrics.scrollX + viewportRect.x,
        y: metrics.scrollY + viewportRect.y,
        width: target.width,
        height: target.height
      }
    }
    return await this.captureScreenshotRect(
      rect,
      options,
      context,
      metrics,
      'document',
      undefined,
      this.session.mainFrameId
    )
  }

  private async screenshotPrepareFrames(context: OperationContext): Promise<string[]> {
    const timeoutMs =
      context.deadline === null
        ? null
        : Math.max(1, Math.floor(context.deadline - this.session.now()))
    const results = await Promise.all(
      this.session.framesInOrder().map(async (frame) => {
        const runtime = this.session.existingIsolatedWorldRuntimeForFrame(frame.frameId)
        if (runtime === null) return null
        try {
          await this.session.send(
            'Runtime.callFunctionOn',
            {
              objectId: runtime.objectId,
              functionDeclaration: SCREENSHOT_PREPARE_DECLARATION,
              arguments: [],
              returnByValue: true,
              awaitPromise: false
            },
            {
              sessionId: runtime.sessionId,
              timeoutMs,
              ...(context.signal === undefined ? {} : { signal: context.signal })
            }
          )
          return frame.frameId
        } catch {
          return null
        }
      })
    )
    return results.filter((id): id is string => id !== null)
  }

  private async waitForScreenshotFonts(frameId: string, context: OperationContext): Promise<void> {
    const runtime = this.session.existingIsolatedWorldRuntimeForFrame(frameId)
    if (runtime === null) return
    const timeoutMs =
      context.deadline === null
        ? null
        : Math.max(1, Math.floor(context.deadline - this.session.now()))
    await this.session
      .send(
        'Runtime.callFunctionOn',
        {
          objectId: runtime.objectId,
          functionDeclaration: SCREENSHOT_FONTS_DECLARATION,
          arguments: [],
          returnByValue: true,
          awaitPromise: true
        },
        {
          sessionId: runtime.sessionId,
          timeoutMs,
          ...(context.signal === undefined ? {} : { signal: context.signal })
        }
      )
      .catch(() => undefined)
  }

  private async screenshotCleanupFrames(
    frameIds: readonly string[],
    deadline = this.session.now() + 5000
  ): Promise<void> {
    await Promise.all(
      frameIds.map(async (frameId) => {
        if (this.session.getFrame(frameId) === undefined) return
        const runtime = this.session.existingIsolatedWorldRuntimeForFrame(frameId)
        if (runtime === null) return
        const remaining = Math.max(1, deadline - this.session.now())
        await this.session
          .send(
            'Runtime.callFunctionOn',
            {
              objectId: runtime.objectId,
              functionDeclaration: SCREENSHOT_CLEANUP_DECLARATION,
              arguments: [],
              returnByValue: true,
              awaitPromise: false
            },
            { sessionId: runtime.sessionId, timeoutMs: remaining }
          )
          .catch(() => undefined)
      })
    )
  }

  private async captureScreenshotRect(
    rect: ScreenshotCaptureRect,
    options: ScreenshotOptions,
    context: OperationContext,
    metrics: {
      scrollWidth: number
      scrollHeight: number
      innerWidth: number
      innerHeight: number
      dpr: number
      scrollX: number
      scrollY: number
    },
    coords: 'viewport' | 'document',
    preparedFramesOverride?: readonly string[],
    fontsFrameId?: string
  ): Promise<Uint8Array> {
    const capturePort = this.capturePagePort as ScreenshotCapturePort
    const codec = this.imageCodecPort as ScreenshotImageCodec
    const previousOverride = this.deviceMetricsOverrideState
    let overrideApplied = false
    const preparedFrames = preparedFramesOverride ?? (await this.screenshotPrepareFrames(context))
    if (preparedFramesOverride === undefined && fontsFrameId !== undefined) {
      await this.waitForScreenshotFonts(fontsFrameId, context)
    }
    const originalScrollX = metrics.scrollX
    const originalScrollY = metrics.scrollY
    let scrollChanged = false
    try {
      const neededWidth = Math.max(metrics.innerWidth, Math.ceil(rect.width))
      const neededHeight = Math.max(metrics.innerHeight, Math.ceil(rect.height))
      if (neededWidth > metrics.innerWidth || neededHeight > metrics.innerHeight) {
        overrideApplied = true
        await this.sendWithContext(
          'Emulation.setDeviceMetricsOverride',
          {
            width: neededWidth,
            height: neededHeight,
            deviceScaleFactor: metrics.dpr,
            mobile: false
          },
          context,
          undefined
        )
      }
      const afterOverride = await this.screenshotMetrics(context)
      const rawDocRect =
        coords === 'document'
          ? rect
          : {
              x: rect.x + originalScrollX,
              y: rect.y + originalScrollY,
              width: rect.width,
              height: rect.height
            }
      const docRect = trimClipToSize(rawDocRect, {
        width: metrics.scrollWidth,
        height: metrics.scrollHeight
      })
      const pageClipped =
        rawDocRect.x !== docRect.x ||
        rawDocRect.y !== docRect.y ||
        rawDocRect.width !== docRect.width ||
        rawDocRect.height !== docRect.height
      const toViewport = (m: {
        scrollX: number
        scrollY: number
        innerWidth: number
        innerHeight: number
      }): ScreenshotCaptureRect => ({
        x: docRect.x - m.scrollX,
        y: docRect.y - m.scrollY,
        width: docRect.width,
        height: docRect.height
      })
      let viewportRect = toViewport(afterOverride)
      let finalMetrics = afterOverride
      const outside = (
        r: ScreenshotCaptureRect,
        m: { innerWidth: number; innerHeight: number }
      ): boolean =>
        r.x < 0 || r.y < 0 || r.x + r.width > m.innerWidth || r.y + r.height > m.innerHeight
      if (outside(viewportRect, afterOverride) || pageClipped) {
        const targetX = Math.max(0, Math.ceil(docRect.x))
        const targetY = Math.max(0, Math.ceil(docRect.y))
        scrollChanged = true
        await this.screenshotScrollMain(targetX, targetY, context)
        const scrolled = await this.screenshotMetrics(context)
        finalMetrics = scrolled
        viewportRect = toViewport(scrolled)
        if (outside(viewportRect, finalMetrics)) {
          throw new DriverError('the call failed', {
            detail: 'the screenshot area could not be brought into view'
          })
        }
      }
      const intViewport = enclosingIntRect(viewportRect)
      const maxX = Math.max(0, finalMetrics.innerWidth)
      const maxY = Math.max(0, finalMetrics.innerHeight)
      const clampX = Math.max(0, Math.min(intViewport.x, maxX))
      const clampY = Math.max(0, Math.min(intViewport.y, maxY))
      const clampRight = Math.max(clampX, Math.min(intViewport.x + intViewport.width, maxX))
      const clampBottom = Math.max(clampY, Math.min(intViewport.y + intViewport.height, maxY))
      const clampedByBounds =
        intViewport.x < 0 ||
        intViewport.y < 0 ||
        intViewport.x + intViewport.width > maxX ||
        intViewport.y + intViewport.height > maxY
      const captureRect = {
        x: clampX,
        y: clampY,
        width: clampRight - clampX,
        height: clampBottom - clampY
      }
      const captured = await this.withCaller(capturePort(captureRect), context)
      const targetSize = enclosingIntSize({ width: docRect.width, height: docRect.height })
      const targetWidth = clampedByBounds ? captureRect.width : targetSize.width
      const targetHeight = clampedByBounds ? captureRect.height : targetSize.height
      let image: ScreenshotCaptureResult = captured
      if (captured.width !== targetWidth || captured.height !== targetHeight) {
        image = await this.withCaller(
          Promise.resolve(codec.resize(captured, targetWidth, targetHeight)),
          context
        )
      }
      if (options.imageType === 'jpeg') {
        return await this.withCaller(
          Promise.resolve(codec.encodeJpeg(image, options.quality ?? 80)),
          context
        )
      }
      return await this.withCaller(Promise.resolve(codec.encodePng(image)), context)
    } finally {
      const cleanupDeadline = this.session.now() + 5000
      await this.screenshotCleanupFrames(preparedFrames, cleanupDeadline)
      if (overrideApplied) {
        const remaining = Math.max(1, cleanupDeadline - this.session.now())
        if (previousOverride === null) {
          await this.session
            .send('Emulation.clearDeviceMetricsOverride', {}, { timeoutMs: remaining })
            .catch(() => undefined)
        } else {
          await this.session
            .send(
              'Emulation.setDeviceMetricsOverride',
              { ...previousOverride },
              { timeoutMs: remaining }
            )
            .catch(() => undefined)
        }
      }
      if (overrideApplied || scrollChanged) {
        await this.restoreScreenshotScroll(originalScrollX, originalScrollY, cleanupDeadline)
      }
    }
  }

  private async screenshotElement(options: ScreenshotOptions): Promise<Uint8Array> {
    const ref = options.ref as string
    const box = await this.actions.boundingBox(ref, options.timeout, {
      ...(options.signal === undefined ? {} : { signal: options.signal })
    })
    if (box !== null && box.height > options.maxHeight) {
      const scrollContext = this.makeWaitForContext(options.timeout, options.signal)
      const rawScroll = await this.sendWithContext(
        'Runtime.evaluate',
        { expression: `(${SCREENSHOT_SCROLL_JS})()`, returnByValue: true },
        scrollContext,
        undefined
      )
      const scrollValue = this.screenshotEvaluateValue(rawScroll)
      if (
        !Array.isArray(scrollValue) ||
        scrollValue.length !== 2 ||
        typeof scrollValue[0] !== 'number' ||
        typeof scrollValue[1] !== 'number' ||
        !Number.isFinite(scrollValue[0]) ||
        !Number.isFinite(scrollValue[1])
      ) {
        throw new DriverError('the call failed', {
          detail: 'the page returned an invalid scroll position'
        })
      }
      const scrollX = scrollValue[0]
      const scrollY = scrollValue[1]
      const context = this.makePlaywrightContext(options.timeout, options.signal)
      const metrics = await this.screenshotMetrics(context, true)
      const rect = trimClipToSize(
        {
          x: box.x + scrollX,
          y: box.y + scrollY,
          width: box.width,
          height: options.maxHeight
        },
        { width: metrics.scrollWidth, height: metrics.scrollHeight }
      )
      return await this.captureScreenshotRect(
        rect,
        options,
        context,
        metrics,
        'document',
        undefined,
        this.session.mainFrameId
      )
    }
    const context = this.makePlaywrightContext(options.timeout, options.signal)
    const targetFrameId = await this.actions.refFrameId(
      ref,
      options.timeout,
      { ...(options.signal === undefined ? {} : { signal: options.signal }) },
      context
    )
    const preparedFrames = await this.screenshotPrepareFrames(context)
    let handedOff = false
    try {
      await this.waitForScreenshotFonts(targetFrameId, context)
      await this.actions.waitAndScrollIntoViewForScreenshot(ref, context)
      const moved = await this.actions.boundingBox(
        ref,
        options.timeout,
        { ...(options.signal === undefined ? {} : { signal: options.signal }) },
        context
      )
      if (moved === null) {
        throw new DriverError('the call failed', {
          detail: 'Node is either not visible or not an HTMLElement'
        })
      }
      if (moved.width === 0) {
        throw new DriverError('the call failed', { detail: 'Node has 0 width.' })
      }
      if (moved.height === 0) {
        throw new DriverError('the call failed', { detail: 'Node has 0 height.' })
      }
      const metrics = await this.screenshotMetrics(context)
      const docRect = enclosingIntRect({
        x: moved.x + metrics.scrollX,
        y: moved.y + metrics.scrollY,
        width: moved.width,
        height: moved.height
      })
      handedOff = true
      return await this.captureScreenshotRect(
        docRect,
        options,
        context,
        metrics,
        'document',
        preparedFrames
      )
    } finally {
      if (!handedOff) await this.screenshotCleanupFrames(preparedFrames)
    }
  }

  private screenshotEvaluateValue(raw: unknown): unknown {
    if (typeof raw !== 'object' || raw === null) return undefined
    const result = (raw as { result?: { value?: unknown } }).result
    return result?.value
  }

  private async screenshotMainRuntime(context: OperationContext): Promise<BrowserCdpFrameRuntime> {
    const mainId = this.session.mainFrameId
    if (mainId === undefined) throw new PageClosedError('the tab was closed')
    const existing = this.session.existingIsolatedWorldRuntimeForFrame(mainId)
    if (existing !== null) return existing
    return await this.withCaller(
      this.session.ensureFrameWorldForCaller(mainId, {
        timeoutMs: this.remainingTimeout(context),
        ...(context.signal === undefined ? {} : { signal: context.signal })
      }),
      context
    )
  }

  private async screenshotScrollMain(
    x: number,
    y: number,
    context: OperationContext
  ): Promise<void> {
    const runtime = await this.screenshotMainRuntime(context)
    await this.sendWithContext(
      'Runtime.callFunctionOn',
      {
        objectId: runtime.objectId,
        functionDeclaration: SCREENSHOT_SCROLL_TO_DECLARATION,
        arguments: [{ value: x }, { value: y }],
        returnByValue: true
      },
      context,
      runtime.sessionId
    )
  }

  private async restoreScreenshotScroll(
    x: number,
    y: number,
    deadline = this.session.now() + 5000
  ): Promise<void> {
    const mainId = this.session.mainFrameId
    if (mainId === undefined) return
    const runtime = this.session.existingIsolatedWorldRuntimeForFrame(mainId)
    if (runtime === null) return
    const remaining = Math.max(1, deadline - this.session.now())
    await this.session
      .send(
        'Runtime.callFunctionOn',
        {
          objectId: runtime.objectId,
          functionDeclaration: SCREENSHOT_SCROLL_TO_DECLARATION,
          arguments: [{ value: x }, { value: y }],
          returnByValue: true
        },
        { sessionId: runtime.sessionId, timeoutMs: remaining }
      )
      .catch(() => undefined)
  }

  private async screenshotMetrics(
    context: OperationContext,
    requireLayout = false
  ): Promise<{
    scrollWidth: number
    scrollHeight: number
    innerWidth: number
    innerHeight: number
    dpr: number
    scrollX: number
    scrollY: number
  }> {
    const runtime = await this.screenshotMainRuntime(context)
    let value: Record<string, unknown> | undefined
    for (;;) {
      const raw = await this.sendWithContext(
        'Runtime.callFunctionOn',
        {
          objectId: runtime.objectId,
          functionDeclaration: SCREENSHOT_METRICS_DECLARATION,
          arguments: [],
          returnByValue: true
        },
        context,
        runtime.sessionId
      )
      const evaluated = this.screenshotEvaluateValue(raw)
      if (evaluated !== null && evaluated !== undefined) {
        value = evaluated as Record<string, unknown>
        break
      }
      if (!requireLayout) break
      await this.waitWithinDeadline(10, context)
    }
    const number = (key: string, fallback: number): number => {
      const field = value?.[key]
      return typeof field === 'number' && Number.isFinite(field) ? field : fallback
    }
    return {
      scrollWidth: number('scrollWidth', 0),
      scrollHeight: number('scrollHeight', 0),
      innerWidth: number('innerWidth', this.viewportSize?.width ?? 1280),
      innerHeight: number('innerHeight', this.viewportSize?.height ?? 720),
      dpr: number('dpr', 1),
      scrollX: number('scrollX', 0),
      scrollY: number('scrollY', 0)
    }
  }

  async bringToFront(timeout: number, options: DriverCallOptions = {}): Promise<void> {
    if (timeout <= 0) throw new DriverTimeoutError('timed out')
    this.assertOpen()
    if (options.signal?.aborted) throw new DriverError('the call was cancelled')
  }

  async close(timeout: number, options: DriverCallOptions = {}): Promise<void> {
    if (timeout <= 0) throw new DriverTimeoutError('timed out')
    if (this.isClosed()) return
    if (options.signal?.aborted) throw new DriverError('the call was cancelled')
    const port = this.closeTabPort
    if (port === undefined) {
      throw new DriverError('the call failed', { detail: 'closeTab host port is not available' })
    }
    this.session.beginClosing()
    const portPromise = Promise.resolve()
      .then(() => port())
      .then(
        () => {
          this.session.markPageClosed()
        },
        (error: unknown) => {
          this.session.endClosing()
          throw error
        }
      )
    try {
      await this.session.raceWithCaller(portPromise, {
        timeoutMs: timeout * 1000,
        signal: options.signal
      })
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async drag(
    ref: string,
    toRef: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.drag(ref, toRef, timeout, options)
  }

  async dragBetween(
    start: string | readonly [number, number],
    end: string | readonly [number, number],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.dragBetween(start, end, timeout, options)
  }

  async setInputFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.setInputFiles(ref, files, timeout, options)
  }

  async chooseFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.chooseFiles(ref, files, timeout, options)
  }

  async waitForText(text: string, options: WaitForTextOptions): Promise<void> {
    this.assertOpen()
    await this.actions.waitForText(text, options)
  }

  async hover(ref: string, timeout: number, options: DriverCallOptions = {}): Promise<void> {
    this.assertOpen()
    await this.actions.hover(ref, timeout, options)
  }

  async hoverAt(
    x: number,
    y: number,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.hoverAt(x, y, timeout, options)
  }

  async scrollIntoView(
    ref: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.scrollIntoView(ref, timeout, options)
  }

  async wheel(
    dx: number,
    dy: number,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    await this.actions.wheel(dx, dy, timeout, options)
  }

  get url(): string {
    const mainId = this.session.mainFrameId
    if (mainId === undefined) return ''
    return this.session.getFrame(mainId)?.url ?? ''
  }

  isClosed(): boolean {
    return this.session.isDisposed || this.session.mainFrameId === undefined
  }

  async title(timeout: number, options: { signal?: AbortSignal } = {}): Promise<string> {
    this.assertOpen()
    const context = this.makeWaitForContext(timeout, options.signal)
    try {
      const raw = await this.evaluateWithUtility(
        this.requireMainFrameId(),
        'document.title',
        null,
        context
      )
      const value = parseSerializedValue(raw)
      return typeof value === 'string' ? value : String(value ?? '')
    } catch (error) {
      throw this.translateError(error)
    }
  }

  async goto(
    url: string,
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<NavResponse> {
    this.assertOpen()
    const context = this.makePlaywrightContext(timeout, options.signal)
    try {
      const mainId = this.requireMainFrameId()
      const beforeResponseSeq = this.session.documentResponse(mainId)?.sequence ?? 0
      const beforeWithinSeq = this.session.navigatedWithin(mainId)?.seq ?? 0
      const beforeDownload = this.session.downloadEventSequence()
      let navigateResult: Record<string, unknown>
      try {
        const raw = await this.sendWithContext('Page.navigate', { url }, context, undefined, url)
        navigateResult = isPlainRecord(raw) ? raw : {}
      } catch (error) {
        if (errorMessageOf(error).includes('Download is starting')) {
          return navResponse({ url: this.url, download: true })
        }
        throw this.translateError(error, url)
      }
      if (navigateResult.isDownload === true) {
        return navResponse({ url: this.url || url, download: true })
      }
      const errorText =
        typeof navigateResult.errorText === 'string' && navigateResult.errorText.length > 0
          ? navigateResult.errorText
          : undefined
      if (errorText !== undefined) {
        if (this.session.downloadEventSequence() > beforeDownload) {
          return navResponse({ url: this.url || url, download: true })
        }
        const detailText = errorText.includes(' at ') ? errorText : `${errorText} at ${url}`
        const net = /\bnet::ERR_[A-Z_]{1,60}/.exec(errorText)
        if (net !== null) {
          throw new DriverError(net[0], { detail: firstLine(detailText) })
        }
        throw new DriverError('the call failed', { detail: firstLine(detailText) })
      }
      if (this.session.downloadEventSequence() > beforeDownload) {
        return navResponse({ url: this.url || url, download: true })
      }
      const frameId =
        typeof navigateResult.frameId === 'string' && navigateResult.frameId.length > 0
          ? navigateResult.frameId
          : mainId
      const loaderId = typeof navigateResult.loaderId === 'string' ? navigateResult.loaderId : ''
      if (loaderId.length > 0) {
        await this.waitDomContentLoaded(frameId, loaderId, context)
        if (this.session.downloadEventSequence() > beforeDownload) {
          return navResponse({ url: this.url || url, download: true })
        }
        const response = this.session.documentResponseForLoader(mainId, loaderId)
        const current = response !== null && response.sequence > beforeResponseSeq ? response : null
        return navResponse({
          url: this.url || current?.url || url,
          status: current?.status ?? null,
          blocked: null,
          download: false
        })
      }
      // Same-document navigation: Page.navigate has no loaderId.
      await this.waitNavigatedWithin(frameId, beforeWithinSeq, context)
      return navResponse({
        url: this.url || url,
        status: null,
        blocked: null,
        download: false
      })
    } catch (error) {
      throw this.translateError(error, url)
    }
  }

  async history(
    step: string,
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<NavResponse | null> {
    this.assertOpen()
    const context = this.makePlaywrightContext(timeout, options.signal)
    try {
      const mainId = this.requireMainFrameId()
      if (step === 'back' || step === 'forward') {
        const raw = await this.sendWithContext('Page.getNavigationHistory', {}, context, undefined)
        if (
          !isPlainRecord(raw) ||
          typeof raw.currentIndex !== 'number' ||
          !Array.isArray(raw.entries)
        ) {
          throw new DriverError('the call failed', { detail: 'bad navigation history' })
        }
        const targetIndex = raw.currentIndex + (step === 'back' ? -1 : 1)
        if (targetIndex < 0 || targetIndex >= raw.entries.length) return null
        const entry = raw.entries[targetIndex]
        if (!isPlainRecord(entry) || typeof entry.id !== 'number') {
          throw new DriverError('the call failed', { detail: 'bad navigation history entry' })
        }
        const entryUrl = typeof entry.url === 'string' ? entry.url : ''
        const beforeFrameNavSeq = this.session.frameNavigation(mainId)?.seq ?? 0
        const beforeWithinSeq = this.session.navigatedWithin(mainId)?.seq ?? 0
        const beforeResponseSeq = this.session.documentResponse(mainId)?.sequence ?? 0
        await this.sendWithContext(
          'Page.navigateToHistoryEntry',
          { entryId: entry.id },
          context,
          undefined
        )
        const latestNav = this.session.frameNavigation(mainId)
        if (latestNav !== null && latestNav.seq > beforeFrameNavSeq) {
          return this.historyResultFromNavigation(
            mainId,
            latestNav.type,
            latestNav.loaderId,
            latestNav.url || entryUrl,
            beforeResponseSeq,
            context
          )
        }
        const latestWithin = this.session.navigatedWithin(mainId)
        if (latestWithin !== null && latestWithin.seq > beforeWithinSeq) {
          return null
        }
        const first = await this.waitFirstEvent(
          [
            {
              kind: 'frame',
              method: 'Page.frameNavigated',
              predicate: (params) => {
                const frame = params.frame
                return isPlainRecord(frame) && frame.id === mainId
              }
            },
            {
              kind: 'within',
              method: 'Page.navigatedWithinDocument',
              predicate: (params) => params.frameId === mainId
            }
          ],
          context
        )
        if (first.kind === 'within') {
          return null
        }
        const record = this.session.frameNavigation(mainId)
        const recordType = record?.type ?? 'Navigation'
        const recordLoaderId = record?.loaderId ?? this.session.getFrame(mainId)?.loaderId ?? ''
        const recordUrl = record?.url ?? this.session.getFrame(mainId)?.url ?? entryUrl
        return this.historyResultFromNavigation(
          mainId,
          recordType,
          recordLoaderId,
          recordUrl,
          beforeResponseSeq,
          context
        )
      }
      if (step === 'reload') {
        const beforeFrameNavSeq = this.session.frameNavigation(mainId)?.seq ?? 0
        const beforeResponseSeq = this.session.documentResponse(mainId)?.sequence ?? 0
        await this.sendWithContext('Page.reload', {}, context, undefined)
        let record = this.session.frameNavigation(mainId)
        if (record === null || record.seq <= beforeFrameNavSeq) {
          await this.waitEventWithin(
            'Page.frameNavigated',
            (params) => {
              const frame = params.frame
              return isPlainRecord(frame) && frame.id === mainId
            },
            context
          )
          record = this.session.frameNavigation(mainId)
        }
        const navType = record?.type ?? 'Navigation'
        const loaderId = record?.loaderId ?? this.session.getFrame(mainId)?.loaderId ?? ''
        if (navType !== 'BackForwardCacheRestore') {
          await this.waitDomContentLoaded(mainId, loaderId, context)
        }
        const response = this.session.documentResponseForLoader(mainId, loaderId)
        const current = response !== null && response.sequence > beforeResponseSeq ? response : null
        return navResponse({
          url: this.url || record?.url || '',
          status: current?.status ?? null,
          blocked: null,
          download: false
        })
      }
      throw new DriverError(`unknown history step ${pythonReprString(step)}`)
    } catch (error) {
      throw this.translateError(error)
    }
  }

  async waitForLoad(timeout: number, options: { signal?: AbortSignal } = {}): Promise<void> {
    this.assertOpen()
    const context = this.makePlaywrightContext(timeout, options.signal)
    try {
      const mainId = this.requireMainFrameId()
      const frame = this.session.getFrame(mainId)
      const loaderId = frame?.loaderId ?? ''
      if (this.session.isDomContentLoaded(mainId, loaderId)) return
      await this.waitDomContentLoaded(mainId, loaderId, context)
    } catch (error) {
      throw this.translateError(error)
    }
  }

  async snapshot(
    timeout: number,
    boxes = false,
    options: { signal?: AbortSignal } = {}
  ): Promise<string> {
    this.assertOpen()
    const context: SnapshotContext = {
      ...this.makePlaywrightContext(timeout, options.signal),
      boxes
    }
    let attempt = 0
    for (;;) {
      if (attempt > 0) {
        const delay =
          BROWSER_SNAPSHOT_RETRY_DELAYS_MS[
            Math.min(attempt - 1, BROWSER_SNAPSHOT_RETRY_DELAYS_MS.length - 1)
          ]
        await this.waitWithinDeadline(delay, context)
      }
      attempt += 1
      try {
        const result = await this.snapshotMainAttempt(context)
        if (result !== CONTINUE_POLLING) return result
      } catch (error) {
        if (context.signal?.aborted || error instanceof BrowserCdpAbortedError) {
          throw new DriverError('the call was cancelled')
        }
        if (error instanceof JavaScriptEvaluationError) {
          throw this.translateError(error)
        }
        if (
          error instanceof DriverError &&
          error.message === BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE
        )
          throw error
        if (
          error instanceof DriverTimeoutError ||
          error instanceof BrowserCdpTimeoutError ||
          error instanceof DriverDisconnectedError ||
          error instanceof PageClosedError ||
          error instanceof BrowserCdpDisconnectedError ||
          this.session.isDisposed
        ) {
          if (error instanceof BrowserCdpTimeoutError)
            throw this.timeoutErrorFor(context, error.timeoutMs)
          throw this.translateError(error)
        }
        const translated = this.translateError(error)
        if (
          translated instanceof DriverError &&
          translated.message === BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE
        )
          throw translated
        if (
          translated instanceof DriverTimeoutError ||
          translated instanceof DriverDisconnectedError ||
          translated instanceof PageClosedError ||
          (translated instanceof DriverError && translated.message === 'the call was cancelled')
        )
          throw translated
        // Other failures (context destroyed, protocol hiccups, root absent) retry on B3c §9.
      }
    }
  }

  async probe(
    script: string,
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<ProbeFrames> {
    this.assertOpen()
    const signal = options.signal
    if (typeof script !== 'string') throw new DriverError('the call failed')
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    const frames = this.session.framesInOrder()
    if (timeout <= 0) {
      // asyncio.wait_for(..., 0) times out every frame evaluation that needs any IO.
      if (this.session.isDisposed)
        throw new DriverDisconnectedError('the browser closed unexpectedly')
      return probeFrames({ results: [], failed: frames.length })
    }
    const settled = await Promise.all(
      frames.map(async (frame): Promise<{ ok: true; value: unknown } | { ok: false }> => {
        const context = this.makeWaitForContext(timeout, signal)
        try {
          const raw = await this.evaluateWithUtility(frame.frameId, script, null, context)
          const value = parseSerializedValue(raw)
          return { ok: true, value }
        } catch (error) {
          if (
            signal?.aborted ||
            (error instanceof DriverError && error.message === 'the call was cancelled')
          )
            throw error
          return { ok: false }
        }
      })
    )
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    if (this.session.isDisposed) {
      throw new DriverDisconnectedError('the browser closed unexpectedly')
    }
    const results: unknown[] = []
    let failed = 0
    for (const entry of settled) {
      if (entry.ok) results.push(entry.value)
      else failed += 1
    }
    return probeFrames({ results, failed })
  }

  async frameViews(
    refs: readonly string[],
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<Record<string, FrameView>> {
    this.assertOpen()
    const signal = options.signal
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    if (timeout <= 0) {
      if (this.session.isDisposed)
        throw new DriverDisconnectedError('the browser closed unexpectedly')
      return {}
    }
    let views: Array<FrameView | null>
    try {
      views = await Promise.all(
        refs.map(async (ref) => {
          try {
            const context = this.makeWaitForContext(timeout, signal)
            return await this.frameViewOne(ref, context)
          } catch (error) {
            if (
              signal?.aborted ||
              (error instanceof DriverError && error.message === 'the call was cancelled')
            )
              throw error
            return null
          }
        })
      )
    } catch (error) {
      throw this.translateError(error)
    }
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    if (this.session.isDisposed) {
      throw new DriverDisconnectedError('the browser closed unexpectedly')
    }
    const out: Record<string, FrameView> = {}
    for (let index = 0; index < refs.length; index += 1) {
      const view = views[index]
      if (view !== null) out[refs[index]] = view
    }
    return out
  }

  async evaluate(expression: string, arg: unknown, options: EvaluateOptions): Promise<unknown> {
    this.assertOpen()
    if (typeof expression !== 'string') throw new DriverError('the call failed')
    serializeEvaluationArgument(arg)
    const refMode = options.ref !== null && options.ref !== undefined
    const context = refMode
      ? this.makePlaywrightContext(options.timeout, options.signal)
      : this.makeWaitForContext(options.timeout, options.signal)
    try {
      if (refMode) {
        const resolved = await this.resolveRefElement(options.ref as string, context)
        if (resolved === null) {
          throw new DriverError('the element is not in the current snapshot')
        }
        const utility = await this.withCaller(
          this.session.ensureUtilityScript(resolved.frame.frameId),
          context
        )
        const described = await this.sendWithContext(
          'DOM.describeNode',
          { objectId: resolved.isolatedObjectId },
          context,
          resolved.runtime.sessionId
        )
        const backendNodeId = isPlainRecord(described)
          ? isPlainRecord(described.node) && typeof described.node.backendNodeId === 'number'
            ? described.node.backendNodeId
            : undefined
          : undefined
        if (backendNodeId === undefined) throw new DriverError('the call failed')
        const resolvedNode = await this.sendWithContext(
          'DOM.resolveNode',
          { backendNodeId, executionContextId: utility.executionContextId },
          context,
          resolved.runtime.sessionId
        )
        const resolvedObject =
          isPlainRecord(resolvedNode) && isPlainRecord(resolvedNode.object)
            ? resolvedNode.object
            : null
        const mainObjectId =
          resolvedObject !== null && typeof resolvedObject.objectId === 'string'
            ? resolvedObject.objectId
            : undefined
        if (mainObjectId === undefined) throw new DriverError('the call failed')
        const serialized = await this.evaluateWithUtility(
          resolved.frame.frameId,
          expression,
          arg,
          context,
          mainObjectId
        )
        this.enforceByteLimit(serialized)
        return serialized
      }
      const serialized = await this.evaluateWithUtility(
        this.requireMainFrameId(),
        expression,
        arg,
        context
      )
      this.enforceByteLimit(serialized)
      return serialized
    } catch (error) {
      throw this.translateError(error)
    }
  }

  async content(
    maxChars: number,
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<PageContent> {
    this.assertOpen()
    if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
      throw new DriverError('the call failed')
    }
    const context = this.makeWaitForContext(timeout, options.signal)
    try {
      const raw = await this.evaluateWithUtility(
        this.requireMainFrameId(),
        BROWSER_CONTENT_SCRIPT,
        maxChars,
        context
      )
      const value = parseSerializedValue(raw)
      if (!isPlainRecord(value)) throw new DriverError('the call failed')
      const { html, text, htmlChars, textChars, passwords } = value
      if (
        typeof html !== 'string' ||
        typeof text !== 'string' ||
        typeof htmlChars !== 'number' ||
        typeof textChars !== 'number' ||
        !Array.isArray(passwords) ||
        passwords.some((entry) => typeof entry !== 'string')
      ) {
        throw new DriverError('the call failed')
      }
      return pageContent({
        html,
        text,
        htmlChars,
        textChars,
        passwords: passwords as string[]
      })
    } catch (error) {
      throw this.translateError(error)
    }
  }

  async refCount(
    ref: string,
    timeout: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<number> {
    this.assertOpen()
    const context = this.makeWaitForContext(timeout, options.signal)
    try {
      const resolved = await this.resolveRefElement(ref, context)
      return resolved === null ? 0 : 1
    } catch (error) {
      throw this.translateError(error)
    }
  }

  private assertOpen(): void {
    if (this.session.isDisposed)
      throw new DriverDisconnectedError('the browser closed unexpectedly')
    if (this.session.mainFrameId === undefined) throw new PageClosedError('the tab was closed')
  }

  private requireMainFrameId(): string {
    const id = this.session.mainFrameId
    if (id === undefined) throw new PageClosedError('the tab was closed')
    return id
  }

  private validateTimeoutSeconds(timeoutSeconds: number): number {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
      throw new DriverError('the call failed')
    }
    return Math.round(timeoutSeconds * 1000)
  }

  private makePlaywrightContext(timeoutSeconds: number, signal?: AbortSignal): OperationContext {
    const totalMs = this.validateTimeoutSeconds(timeoutSeconds)
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    return {
      mode: 'playwright',
      totalMs,
      deadline: timeoutSeconds === 0 ? null : this.session.now() + totalMs,
      ...(signal === undefined ? {} : { signal })
    }
  }

  private makeWaitForContext(timeoutSeconds: number, signal?: AbortSignal): OperationContext {
    const totalMs = this.validateTimeoutSeconds(timeoutSeconds)
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    if (timeoutSeconds === 0) throw new DriverTimeoutError('timed out')
    return {
      mode: 'waitFor',
      totalMs,
      deadline: this.session.now() + totalMs,
      ...(signal === undefined ? {} : { signal })
    }
  }

  private timeoutErrorFor(context: OperationContext, overrideMs?: number): DriverTimeoutError {
    if (context.mode === 'waitFor') return new DriverTimeoutError('timed out')
    const ms = overrideMs !== undefined && overrideMs > 0 ? overrideMs : context.totalMs
    const raw = `Timeout ${ms}ms exceeded.`
    return new DriverTimeoutError(timeoutReason(raw), { detail: firstLine(raw) })
  }

  private remainingTimeout(context: OperationContext): number | null {
    if (context.signal?.aborted) throw new DriverError('the call was cancelled')
    if (context.deadline === null) return null
    const remaining = context.deadline - this.session.now()
    if (remaining <= 0) throw this.timeoutErrorFor(context)
    return Math.max(1, Math.floor(remaining))
  }

  private async sendWithContext(
    method: string,
    params: Record<string, unknown>,
    context: OperationContext,
    sessionId: string | undefined,
    urlHint?: string
  ): Promise<unknown> {
    const timeoutMs = this.remainingTimeout(context)
    try {
      return await this.session.send(method, params, {
        sessionId,
        timeoutMs,
        signal: context.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw this.translateError(error, urlHint)
    }
  }

  private async withCaller<T>(operation: Promise<T>, context: OperationContext): Promise<T> {
    const timeoutMs = this.remainingTimeout(context)
    try {
      return await this.session.raceWithCaller(operation, {
        timeoutMs,
        signal: context.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw this.translateError(error)
    }
  }

  private async waitWithinDeadline(ms: number, context: OperationContext): Promise<void> {
    const remaining = this.remainingTimeout(context)
    const waitMs = remaining === null ? ms : Math.min(ms, remaining)
    try {
      await this.session.sleep(waitMs, { signal: context.signal })
    } catch (error) {
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw this.translateError(error)
    }
    this.remainingTimeout(context)
  }

  private async waitDomContentLoaded(
    frameId: string,
    loaderId: string,
    context: OperationContext
  ): Promise<void> {
    if (this.session.isDomContentLoaded(frameId, loaderId)) return
    const timeoutMs = this.remainingTimeout(context)
    try {
      await this.session.waitForDomContentLoaded(frameId, loaderId, {
        timeoutMs,
        signal: context.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw this.translateError(error)
    }
  }

  private async waitNavigatedWithin(
    frameId: string,
    beforeSequence: number,
    context: OperationContext
  ): Promise<void> {
    const latest = this.session.navigatedWithin(frameId)
    if (latest !== null && latest.seq > beforeSequence) return
    await this.waitEventWithin(
      'Page.navigatedWithinDocument',
      (params) => params.frameId === frameId,
      context
    )
  }

  private async waitEventWithin(
    method: string,
    predicate: (params: Record<string, unknown>) => boolean,
    context: OperationContext
  ): Promise<Record<string, unknown>> {
    const timeoutMs = this.remainingTimeout(context)
    try {
      return await this.session.waitForEvent(method, {
        timeoutMs,
        signal: context.signal,
        predicate
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw this.translateError(error)
    }
  }

  private async waitFirstEvent(
    events: ReadonlyArray<{
      kind: 'frame' | 'within'
      method: string
      predicate: (params: Record<string, unknown>) => boolean
    }>,
    context: OperationContext
  ): Promise<{ kind: 'frame' | 'within'; params: Record<string, unknown> }> {
    const timeoutMs = this.remainingTimeout(context)
    const controller = new AbortController()
    const outer = context.signal
    const onOuterAbort = (): void => controller.abort()
    if (outer !== undefined) outer.addEventListener('abort', onOuterAbort, { once: true })
    const promises = events.map((event) =>
      this.session
        .waitForEvent(event.method, {
          timeoutMs,
          signal: controller.signal,
          predicate: event.predicate
        })
        .then((params) => ({ kind: event.kind, params }))
    )
    try {
      return await Promise.race(promises)
    } catch (error) {
      if (outer?.aborted) throw new DriverError('the call was cancelled')
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw this.translateError(error)
    } finally {
      controller.abort()
      outer?.removeEventListener('abort', onOuterAbort)
    }
  }

  private async historyResultFromNavigation(
    mainId: string,
    navType: string,
    loaderId: string,
    fallbackUrl: string,
    beforeResponseSeq: number,
    context: OperationContext
  ): Promise<NavResponse> {
    if (navType === 'BackForwardCacheRestore') {
      return navResponse({
        url: this.url || fallbackUrl,
        status: null,
        blocked: null,
        download: false
      })
    }
    if (loaderId.length > 0) {
      await this.waitDomContentLoaded(mainId, loaderId, context)
    }
    const response = this.session.documentResponseForLoader(mainId, loaderId)
    const current = response !== null && response.sequence > beforeResponseSeq ? response : null
    return navResponse({
      url: this.url || current?.url || fallbackUrl,
      status: current?.status ?? null,
      blocked: null,
      download: false
    })
  }

  private async evaluateWithUtility(
    frameId: string,
    expression: string,
    arg: unknown,
    context: OperationContext,
    elementObjectId?: string
  ): Promise<unknown> {
    let utility: BrowserCdpUtilityRuntime
    try {
      utility = await this.withCaller(this.session.ensureUtilityScript(frameId), context)
    } catch (error) {
      throw this.translateError(error)
    }
    const normalized = normalizeEvaluationExpression(expression, false)
    const serializedArg = serializeEvaluationArgument(arg)
    const serializedArgs: unknown[] =
      elementObjectId === undefined ? [serializedArg] : [{ h: 0 }, serializedArg]
    const argCount = serializedArgs.length
    const callArguments: Array<Record<string, unknown>> = [
      { objectId: utility.objectId },
      {}, // options.isFunction = undefined (Python clients do not pass isFunction)
      { value: true },
      { value: normalized },
      { value: argCount },
      ...serializedArgs.map((value) => ({ value })),
      ...(elementObjectId === undefined ? [] : [{ objectId: elementObjectId }])
    ]
    const timeoutMs = this.remainingTimeout(context)
    let raw: unknown
    try {
      raw = await this.session.send(
        'Runtime.callFunctionOn',
        {
          functionDeclaration: BROWSER_UTILITY_EVALUATE_FUNCTION_DECLARATION,
          objectId: utility.objectId,
          arguments: callArguments,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true
        },
        { sessionId: utility.sessionId, timeoutMs, signal: context.signal }
      )
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
      if (error instanceof BrowserCdpAbortedError || context.signal?.aborted) {
        throw new DriverError('the call was cancelled')
      }
      if (error instanceof BrowserCdpDisconnectedError) throw this.translateError(error)
      if (error instanceof BrowserCdpCommandError) {
        const rewritten = rewriteEvaluationError(error.message)
        if (rewritten === UNRESULT_UNDEFINED) return { v: 'undefined' }
        throw this.translateError(rewritten)
      }
      throw this.translateError(error)
    }
    if (!isPlainRecord(raw)) throw new DriverError('the call failed')
    if (raw.exceptionDetails !== undefined) {
      throw new JavaScriptEvaluationError(
        getExceptionMessage(raw.exceptionDetails as CdpExceptionDetails)
      )
    }
    const result = raw.result as CdpRemoteObject | undefined
    if (result === undefined) throw new DriverError('the call failed')
    if (result.type === 'undefined') return { v: 'undefined' }
    if (typeof result.unserializableValue === 'string') {
      if (
        result.unserializableValue === 'NaN' ||
        result.unserializableValue === 'Infinity' ||
        result.unserializableValue === '-Infinity' ||
        result.unserializableValue === '-0'
      ) {
        return { v: result.unserializableValue }
      }
      throw new DriverError('the call failed', { detail: 'unserializable result' })
    }
    if ('value' in result) {
      return result.value === undefined ? { v: 'undefined' } : result.value
    }
    if (result.subtype === 'null') return { v: 'null' }
    throw new DriverError('the call failed', { detail: 'unserializable result' })
  }

  private enforceByteLimit(serialized: unknown): void {
    if (serializedByteLength(serialized) > this.evaluateMaxBytes) {
      throw new DriverError(BROWSER_CDP_EVALUATE_TOO_LARGE_MESSAGE)
    }
  }

  private async snapshotMainAttempt(
    context: SnapshotContext
  ): Promise<string | typeof CONTINUE_POLLING> {
    const mainId = this.requireMainFrameId()
    const root = await this.snapshotFrame(mainId, context, new Set())
    if (root === null) return CONTINUE_POLLING
    const stitched = stitchAriaFrameText(root)
    if (Buffer.byteLength(stitched, 'utf8') > this.maxRawSnapshotBytes) {
      throw new DriverError(BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE)
    }
    return stitched
  }

  private async snapshotFrame(
    frameId: string,
    context: SnapshotContext,
    visiting: Set<string>
  ): Promise<AriaFrameSnapshot | null> {
    if (visiting.has(frameId)) return null
    visiting.add(frameId)
    try {
      const runtime = await this.ensureWorld(frameId, context)
      let raw: unknown
      try {
        raw = await this.callOnInstance(
          runtime,
          ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION,
          [
            {},
            {
              value: buildPlaywrightAriaCallOptions({
                mode: 'ai',
                ...(context.boxes ? { boxes: true } : {})
              })
            }
          ],
          context,
          true
        )
      } catch (error) {
        if (
          error instanceof BrowserCdpDisconnectedError ||
          error instanceof DriverDisconnectedError
        )
          throw error
        throw error
      }
      if (!isPlainRecord(raw)) {
        throw new BrowserCdpCommandError('Runtime.callFunctionOn', 'malformed snapshot result')
      }
      if (raw.exceptionDetails !== undefined) {
        throw new JavaScriptEvaluationError(
          getExceptionMessage(raw.exceptionDetails as CdpExceptionDetails)
        )
      }
      const resultValue = raw.result as { value?: unknown } | undefined
      const value = resultValue?.value
      if (value === null || value === undefined) return null
      if (!isPlainRecord(value)) {
        throw new BrowserCdpCommandError('Runtime.callFunctionOn', 'malformed snapshot result')
      }
      const text = value.text
      const iframeRefsValue = value.iframeRefs
      const iframeDepthsValue = value.iframeDepths
      if (
        typeof text !== 'string' ||
        !Array.isArray(iframeRefsValue) ||
        iframeRefsValue.some((ref) => typeof ref !== 'string') ||
        !isPlainRecord(iframeDepthsValue) ||
        Object.values(iframeDepthsValue).some((depth) => typeof depth !== 'number')
      ) {
        throw new BrowserCdpCommandError('Runtime.callFunctionOn', 'malformed snapshot result')
      }
      if (Buffer.byteLength(text, 'utf8') > this.maxRawSnapshotBytes) {
        throw new DriverError(BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE)
      }
      const iframeRefs = iframeRefsValue as string[]
      const iframeDepths = iframeDepthsValue as Record<string, number>
      const renderedRefs = iframeRefs.filter((ref) =>
        Object.prototype.hasOwnProperty.call(iframeDepths, ref)
      )
      const frames = new Map<string, AriaFrameSnapshot | null>()
      for (const ref of renderedRefs) {
        let childNode: AriaFrameSnapshot | null = null
        try {
          const element = await this.resolveRefElementInFrame(runtime, ref, context)
          if (element !== null) {
            const described = await this.sendWithContext(
              'DOM.describeNode',
              { objectId: element },
              context,
              runtime.sessionId
            )
            const childFrameId =
              isPlainRecord(described) && isPlainRecord(described.node)
                ? typeof described.node.frameId === 'string'
                  ? described.node.frameId
                  : undefined
                : undefined
            if (childFrameId !== undefined) {
              let childFrame = this.session.getFrame(childFrameId)
              if (childFrame === undefined && this.session.hasPendingSessionInits()) {
                await this.withCaller(this.session.waitForPendingSessions(), context)
                childFrame = this.session.getFrame(childFrameId)
              }
              if (childFrame !== undefined) {
                childNode = await this.snapshotFrame(childFrameId, context, visiting)
              }
            }
          }
        } catch (error) {
          if (error instanceof BrowserCdpAbortedError || context.signal?.aborted) {
            throw new DriverError('the call was cancelled')
          }
          if (error instanceof BrowserCdpTimeoutError) throw this.timeoutErrorFor(context)
          if (
            error instanceof DriverTimeoutError ||
            error instanceof DriverDisconnectedError ||
            error instanceof PageClosedError ||
            error instanceof BrowserCdpDisconnectedError
          ) {
            throw error
          }
          const translated = this.translateError(error)
          if (
            translated instanceof DriverError &&
            translated.message === BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE
          )
            throw translated
          if (
            translated instanceof DriverError &&
            (translated.message === 'the call was cancelled' ||
              translated instanceof DriverDisconnectedError ||
              translated instanceof PageClosedError)
          )
            throw translated
          // Any child-frame snapshot failure (including JS errors) is an empty snapshot,
          // matching Playwright's childSnapshotPromises.map(p => p.catch(() => [])).
          childNode = null
        }
        frames.set(ref, childNode)
      }
      return { text, frames }
    } finally {
      visiting.delete(frameId)
    }
  }

  private async frameViewOne(ref: string, context: OperationContext): Promise<FrameView | null> {
    const resolved = await this.resolveRefElement(ref, context)
    if (resolved === null) return null
    const described = await this.sendWithContext(
      'DOM.describeNode',
      { objectId: resolved.isolatedObjectId },
      context,
      resolved.runtime.sessionId
    )
    const childFrameId =
      isPlainRecord(described) && isPlainRecord(described.node)
        ? typeof described.node.frameId === 'string'
          ? described.node.frameId
          : undefined
        : undefined
    if (childFrameId === undefined) return null
    let childFrame = this.session.getFrame(childFrameId)
    if (childFrame === undefined) {
      try {
        childFrame = await this.withCaller(
          this.session.waitForFrame(childFrameId, {
            timeoutMs: this.remainingTimeout(context),
            ...(context.signal === undefined ? {} : { signal: context.signal })
          }),
          context
        )
      } catch (error) {
        if (error instanceof DriverTimeoutError) throw error
        return null
      }
    }
    if (childFrame === undefined || childFrame.url.length === 0) return null
    let doc: unknown = null
    try {
      const raw = await this.evaluateWithUtility(
        childFrameId,
        BROWSER_CDP_DOCUMENT_ID_JS,
        null,
        context
      )
      doc = parseSerializedValue(raw)
    } catch (error) {
      if (error instanceof DriverTimeoutError) throw error
      if (error instanceof DriverError && error.message === 'the call was cancelled') throw error
      if (context.signal?.aborted) throw new DriverError('the call was cancelled')
      doc = null
    }
    return frameView({ url: childFrame.url, doc })
  }

  private routeRefToFrame(ref: string): { frame: BrowserCdpFrame; ref: string } | null {
    const route = routeAriaRefFrame(ref)
    let frame: BrowserCdpFrame | undefined
    if (route.frameSeq === null) {
      const mainId = this.session.mainFrameId
      frame = mainId === undefined ? undefined : this.session.getFrame(mainId)
    } else {
      frame = this.session.frameBySeq(route.frameSeq)
    }
    if (frame === undefined) return null
    return { frame, ref: route.ref }
  }

  private async resolveRefElementInFrame(
    runtime: BrowserCdpFrameRuntime,
    ref: string,
    context: OperationContext
  ): Promise<string | null> {
    const raw = await this.callOnInstance(
      runtime,
      ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
      [{ value: ref }],
      context,
      false
    )
    if (!isPlainRecord(raw)) return null
    if (raw.exceptionDetails !== undefined) {
      throw new JavaScriptEvaluationError(
        getExceptionMessage(raw.exceptionDetails as CdpExceptionDetails)
      )
    }
    const result = raw.result as CdpRemoteObject | undefined
    if (result === undefined) return null
    if (result.subtype === 'null' || result.type === 'undefined') return null
    return typeof result.objectId === 'string' ? result.objectId : null
  }

  private async resolveRefElement(
    ref: string,
    context: OperationContext
  ): Promise<ResolvedRefElement | null> {
    const routed = this.routeRefToFrame(ref)
    if (routed === null) return null
    const runtime = await this.ensureWorld(routed.frame.frameId, context)
    const isolatedObjectId = await this.resolveRefElementInFrame(runtime, routed.ref, context)
    if (isolatedObjectId === null) return null
    return { frame: routed.frame, runtime, isolatedObjectId }
  }

  private async ensureWorld(
    frameId: string,
    context: OperationContext
  ): Promise<BrowserCdpFrameRuntime> {
    const operation = this.session.ensureFrameWorld(frameId)
    try {
      return await this.withCaller(operation, context)
    } catch (error) {
      throw this.translateError(error)
    }
  }

  private async callOnInstance(
    runtime: BrowserCdpFrameRuntime,
    functionDeclaration: string,
    args: Array<Record<string, unknown>>,
    context: OperationContext,
    returnByValue: boolean
  ): Promise<unknown> {
    return this.sendWithContext(
      'Runtime.callFunctionOn',
      {
        objectId: runtime.objectId,
        functionDeclaration,
        arguments: args,
        returnByValue,
        awaitPromise: false
      },
      context,
      runtime.sessionId
    )
  }

  private translateError(error: unknown, urlHint?: string): DriverError {
    if (error instanceof DriverError) return error
    if (
      this.session.isClosing &&
      (error instanceof BrowserCdpDisconnectedError ||
        (error instanceof Error && looksLikeSessionClosed(error.message)))
    ) {
      return new PageClosedError('the tab was closed')
    }
    if (error instanceof JavaScriptEvaluationError) {
      const message = error.message
      if (looksLikeContextDestroyed(message)) {
        return new ContextDestroyedError('a navigation interrupted the call')
      }
      return new DriverError('the call failed', { detail: firstLine(message) })
    }
    if (
      error instanceof BrowserCdpAbortedError ||
      errorMessageOf(error) === 'the call was cancelled'
    ) {
      return new DriverError('the call was cancelled')
    }
    if (error instanceof BrowserCdpTimeoutError || error instanceof DriverTimeoutError) {
      return new DriverTimeoutError('timed out')
    }
    if (error instanceof BrowserCdpDisconnectedError) {
      if (this.session.isClosing) return new PageClosedError('the tab was closed')
      return new DriverDisconnectedError('the browser closed unexpectedly')
    }
    if (this.session.isDisposed) {
      return new DriverDisconnectedError('the browser closed unexpectedly')
    }
    if (error instanceof BrowserCdpCommandError) {
      if (this.session.mainFrameId === undefined) {
        return new PageClosedError('the tab was closed')
      }
      if (looksLikeSessionClosed(error.message)) {
        return new DriverDisconnectedError('the browser closed unexpectedly')
      }
      if (looksLikeContextDestroyed(error.message)) {
        return new ContextDestroyedError('a navigation interrupted the call')
      }
      if (this.session.mainFrameId === undefined) {
        return new PageClosedError('the tab was closed')
      }
      const net = /\bnet::ERR_[A-Z_]{1,60}/.exec(error.message)
      if (net !== null) {
        const line = firstLine(error.message)
        const detail =
          /\bat\s+/.test(line) || (urlHint === undefined && this.url.length === 0)
            ? line
            : `${line} at ${urlHint ?? this.url}`
        return new DriverError(net[0], { detail })
      }
      return new DriverError('the call failed', { detail: firstLine(error.message) })
    }
    if (this.session.mainFrameId === undefined) {
      return new PageClosedError('the tab was closed')
    }
    return new DriverError('the call failed', { detail: firstLine(errorMessageOf(error)) })
  }
}
