/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/driver.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: `first_line`, `timeout_reason` and the modifier-key handling of
 * `click_at`. Modified for MagicPot.
 */
/**
 * Pointer/scroll action engine for B5b-1a, translated from Playwright 1.62.1
 * `packages/playwright-core/src/server/dom.ts` (`_retryAction`, `_retryPointerAction`,
 * `_performPointerAction`, `_clickablePoint`, `_checkFrameIsHitTarget`, `_waitAndScrollIntoViewIfNeeded`),
 * `src/server/chromium/crPage.ts` (`_scrollRectIntoViewIfNeeded`, `_getContentQuads`,
 * `_getBoundingBox`, `_framePosition`) and `src/server/callLog.ts` (`compressCallLog`).
 *
 * Page-side judgments (visible/stable/enabled/hit target) call the vendored Playwright 1.62.1
 * InjectedScript methods (`checkElementStates`, `expectHitTarget`, `setupHitTargetInterceptor`,
 * `describeIFrameStyle`, `getElementBorderWidth`) via the retained per-frame injected objectId
 * from B3c/B5a. No substitute page-side judgment is implemented here.
 *
 * CDP handles/contexts follow B5a: each frame has a Playwright injected instance in its isolated
 * world; element handles are objectIds in the same context; refs come from the last aria snapshot.
 */
import {
  ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
  InvalidAriaRefFrameError,
  routeAriaRefFrame
} from './agentThreadBrowserAriaInvoke'
import {
  BrowserCdpAbortedError,
  BrowserCdpCommandError,
  BrowserCdpDisconnectedError,
  BrowserCdpTimeoutError,
  type BrowserCdpFrame,
  type BrowserCdpFrameRuntime,
  type BrowserCdpSession
} from './agentThreadBrowserCdpSession'
import {
  BrowserKeyboard,
  BrowserMouse,
  UnknownKeyboardKeyError,
  toModifiersMask,
  type InputDispatch
} from './agentThreadBrowserCdpInput'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError
} from './agentThreadBrowserErrors'
import type {
  ClickOptions,
  DriverCallOptions,
  TypeCheckedOptions
} from './agentThreadBrowserProtocol'
import { PLACE_FAILURES, PLACE_JS } from './agentThreadBrowserCdpPlaceScript'

export const BROWSER_CDP_DETAIL_MAX_CHARS = 10000
export const BROWSER_CDP_CLICK_AT_CLEANUP_BUDGET_MS = 5000
const RELEASED_HANDLES_LIMIT = 2048
const DRAG_STEPS = 8
const pythonFloatRepr = (value: number): string => {
  if (!Number.isFinite(value)) return String(value)
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

export const escapeForTextSelectorPython = (text: string, exact = false): string => {
  let escaped = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') escaped += '\\"'
    else if (character === '\\') escaped += '\\\\'
    else if (character === '\n') escaped += '\\n'
    else if (character === '\r') escaped += '\\r'
    else if (character === '\t') escaped += '\\t'
    else if (character === '\b') escaped += '\\b'
    else if (character === '\f') escaped += '\\f'
    else if (code < 0x20 || code > 0x7e) {
      if (code <= 0xffff) escaped += `\\u${code.toString(16).padStart(4, '0')}`
      else {
        const offset = code - 0x10000
        const high = 0xd800 + ((offset >> 10) & 0x3ff)
        const low = 0xdc00 + (offset & 0x3ff)
        escaped += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`
      }
    } else escaped += character
  }
  return `"${escaped}"${exact ? 's' : 'i'}`
}

export const waitForTextSelector = (text: string): string =>
  `internal:text=${escapeForTextSelectorPython(text, false)} >> nth=0`

export const SETUP_DRAG_LISTENERS_DECLARATION = `function() {
  let didStartDrag = Promise.resolve(false);
  let dragEvent = null;
  const dragListener = (event) => dragEvent = event;
  const mouseListener = () => {
    didStartDrag = new Promise((callback) => {
      window.addEventListener("dragstart", dragListener, { once: true, capture: true });
      setTimeout(() => callback(dragEvent ? !dragEvent.defaultPrevented : false), 0);
    });
  };
  window.addEventListener("mousemove", mouseListener, { once: true, capture: true });
  window.__cleanupDrag = async () => {
    const val = await didStartDrag;
    window.removeEventListener("mousemove", mouseListener, { capture: true });
    window.removeEventListener("dragstart", dragListener, { capture: true });
    delete window.__cleanupDrag;
    return val;
  };
}`
const CLEANUP_DRAG_LISTENERS_DECLARATION =
  'function() { return window.__cleanupDrag ? window.__cleanupDrag() : false; }'
const SET_INPUT_FILES_DECLARATION = `function(node, multiple, directoryUpload) {
  const element = this.retarget(node, 'follow-label');
  if (!element) return 'error:notconnected';
  if (element.tagName !== 'INPUT') throw new Error('Node is not an HTMLInputElement');
  if (multiple && !element.multiple && !element.webkitdirectory)
    throw new Error('Non-multiple file input can only accept single file');
  if (directoryUpload && !element.webkitdirectory)
    throw new Error('File input does not support directories, pass individual files instead');
  if (!directoryUpload && element.webkitdirectory)
    throw new Error('[webkitdirectory] input requires passing a path to a directory');
  return element;
}`
const WAIT_FOR_TEXT_QUERY_DECLARATION = `function(selector, state) {
  const parsed = this.parseSelector(selector);
  const elements = this.querySelectorAll(parsed, this.document);
  if (!elements.length) return { attached: false, visible: false, log: '' };
  const element = elements[0];
  const visible = this.utils.isElementVisible(element);
  const preview = this.previewNode(element);
  const log = elements.length > 1
    ? '  locator resolved to ' + elements.length + ' elements. Proceeding with the first one: ' + preview
    : '  locator resolved to ' + (visible ? 'visible' : 'hidden') + ' ' + preview;
  return { attached: true, visible, log };
}`

const redactionCandidates = (text: string): string[] => {
  const values = new Set<string>()
  if (text.length > 0) values.add(text)
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (line.length > 0) values.add(line)
    const escapedLine = JSON.stringify(line).slice(1, -1)
    if (escapedLine.length > 0) values.add(escapedLine)
  }
  const escaped = JSON.stringify(text)
  if (escaped.length > 1) {
    values.add(escaped)
    values.add(escaped.slice(1, -1))
  }
  return [...values].sort((left, right) => right.length - left.length)
}

export class NonRecoverableDOMError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NonRecoverableDOMError'
  }
}

export class FrameDetachedError extends Error {
  constructor() {
    super('Frame was detached.')
    this.name = 'FrameDetachedError'
  }
}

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

const formatSeconds = (ms: number): string => Number((ms / 1000).toPrecision(6)).toString()

/** KT driver.py `timeout_reason`. */
export const timeoutReason = (message: string): string => {
  const match = TIMEOUT_MS_PATTERN.exec(message)
  const head = match ? `timed out after ${formatSeconds(Number(match[1]))} s` : 'timed out'
  const hint = KT_TIMEOUT_HINTS.find(([needle]) => message.includes(needle))?.[1] ?? ''
  return hint.length > 0 ? `${head}: ${hint}` : head
}

const arraysEqual = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export const findRepeatedSubsequences = (
  source: readonly string[]
): Array<{ sequence: string[]; count: number }> => {
  const total = source.length
  const result: Array<{ sequence: string[]; count: number }> = []
  let index = 0
  while (index < total) {
    let maxRepeatCount = 1
    let maxRepeatSubstr = [source[index]]
    let maxRepeatLength = 1
    for (let period = 1; period <= total - index; period += 1) {
      const substr = source.slice(index, index + period)
      let count = 1
      while (
        index + period * count <= total &&
        arraysEqual(source.slice(index + period * (count - 1), index + period * count), substr)
      ) {
        count += 1
      }
      count -= 1
      if (count > 1 && count * period > maxRepeatCount * maxRepeatLength) {
        maxRepeatCount = count
        maxRepeatSubstr = substr
        maxRepeatLength = period
      }
    }
    result.push({ sequence: maxRepeatSubstr, count: maxRepeatCount })
    index += maxRepeatLength * maxRepeatCount
  }
  return result
}

/** Playwright callLog.ts `compressCallLog`. */
export const compressCallLog = (log: readonly string[]): string[] => {
  const lines: string[] = []
  for (const block of findRepeatedSubsequences(log)) {
    for (let index = 0; index < block.sequence.length; index += 1) {
      const line = block.sequence[index]
      const leadingWhitespace = /^\s*/.exec(line)
      const whitespacePrefix = '  ' + (leadingWhitespace?.[0] ?? '')
      const countPrefix = `${block.count} \u00d7 `
      if (block.count > 1 && index === 0) {
        lines.push(whitespacePrefix + countPrefix + line.trim())
      } else if (block.count > 1) {
        lines.push(whitespacePrefix + ' '.repeat(countPrefix.length - 2) + '- ' + line.trim())
      } else {
        lines.push(whitespacePrefix + '- ' + line.trim())
      }
    }
  }
  return lines
}

export const INJECTED_CHECK_ELEMENT_STATES_DECLARATION =
  'function(node, states) { return this.checkElementStates(node, states); }'
export const INJECTED_SETUP_HIT_TARGET_DECLARATION =
  'function(node, actionType, hitPoint, blockAllEvents) { return this.setupHitTargetInterceptor(node, actionType, hitPoint, blockAllEvents); }'
export const INJECTED_STOP_HIT_TARGET_DECLARATION = 'function() { return this.stop(); }'
export const INJECTED_EXPECT_HIT_TARGET_DECLARATION =
  'function(node, hitPoint) { return this.expectHitTarget(hitPoint, node); }'
export const INJECTED_DESCRIBE_IFRAME_STYLE_DECLARATION =
  'function(iframe) { return this.describeIFrameStyle(iframe); }'
export const INJECTED_ELEMENT_BORDER_WIDTH_DECLARATION =
  'function(node) { return this.getElementBorderWidth(node); }'
export const INJECTED_VIEWPORT_SIZE_DECLARATION =
  'function() { return { width: innerWidth, height: innerHeight }; }'
export const INJECTED_FORCE_SCROLL_INTO_VIEW_DECLARATION =
  "function(node, options) { if (node.nodeType === 1) node.scrollIntoView(options); return 'done'; }"
export const INJECTED_PREVIEW_NODE_DECLARATION = 'function(node) { return this.previewNode(node); }'
export const INJECTED_IS_ELEMENT_VISIBLE_DECLARATION =
  "function(node) { return this.elementState(node, 'visible').matches; }"
export const INJECTED_FILL_DECLARATION = 'function(node, value) { return this.fill(node, value); }'
export const INJECTED_SELECT_OPTIONS_DECLARATION =
  'function(node, options) { return this.selectOptions(node, options); }'
export const INJECTED_FOCUS_NODE_DECLARATION =
  'function(node, resetSelectionIfNotFocused) { return this.focusNode(node, resetSelectionIfNotFocused); }'
export const INJECTED_ELEMENT_STATE_DECLARATION =
  'function(node, state) { return this.elementState(node, state); }'
export const INJECTED_PLACE_JS_CALL_DECLARATION = `function(arg) { return (${PLACE_JS})(this, arg); }`

export const formatLocatorResolvedLog = (
  preview: string,
  withVisibility?: boolean,
  visible = false
): string =>
  withVisibility === true
    ? `  locator resolved to ${visible ? 'visible' : 'hidden'} ${preview}`
    : `  locator resolved to ${preview}`

export const formatPlaywrightTimeoutMessage = (
  totalMs: number,
  logLines: readonly string[]
): string => {
  const lines = compressCallLog(logLines)
  return (
    `Timeout ${totalMs}ms exceeded.` + (lines.length > 0 ? `\nCall log:\n${lines.join('\n')}` : '')
  )
}

const makeWaitForNextTask = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof process !== 'undefined' && (process.versions as { electron?: string }).electron)
      setTimeout(resolve, 0)
    else setImmediate(resolve)
  })

type Point = { x: number; y: number }
type PointResult = { point: Point; box?: unknown }
type Quad = [Point, Point, Point, Point]

type RemoteObjectLike = {
  type?: string
  subtype?: string
  value?: unknown
  objectId?: string
}

type ExceptionDetailsLike = {
  text?: string
  exception?: { description?: string; value?: unknown }
}

const getExceptionMessageLike = (details: ExceptionDetailsLike | undefined): string => {
  if (details === undefined) return 'evaluation failed'
  if (details.exception !== undefined && details.exception !== null) {
    if (
      typeof details.exception.description === 'string' &&
      details.exception.description.length > 0
    )
      return details.exception.description
    return String(details.exception.value)
  }
  return details.text ?? ''
}

const remoteValue = (raw: unknown): unknown => {
  if (typeof raw !== 'object' || raw === null) return undefined
  const result = (raw as { result?: RemoteObjectLike }).result
  if (result === undefined) return undefined
  if (result.type === 'undefined') return undefined
  if ('value' in result) return result.value
  return undefined
}

const remoteObjectId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined
  const result = (raw as { result?: RemoteObjectLike }).result
  return typeof result?.objectId === 'string' ? result.objectId : undefined
}

class ActionJavaScriptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionJavaScriptError'
  }
}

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

const translateWaitForError = (session: BrowserCdpSession, error: unknown): DriverError => {
  const translated = translateActionError(session, error)
  if (translated instanceof DriverTimeoutError) return new DriverTimeoutError('timed out')
  return translated
}

export const translateActionError = (session: BrowserCdpSession, error: unknown): DriverError => {
  if (error instanceof DriverError) return error
  if (error instanceof NonRecoverableDOMError) {
    return new DriverError('the call failed', { detail: firstLine(error.message) })
  }
  if (error instanceof BrowserCdpAbortedError) return new DriverError('the call was cancelled')
  if (error instanceof BrowserCdpTimeoutError) return new DriverTimeoutError('timed out')
  if (
    session.isClosing &&
    (error instanceof BrowserCdpDisconnectedError ||
      (error instanceof Error && looksLikeSessionClosed(error.message)))
  ) {
    return new PageClosedError('the tab was closed')
  }
  if (error instanceof BrowserCdpDisconnectedError) {
    return new DriverDisconnectedError('the browser closed unexpectedly')
  }
  if (session.isDisposed) return new DriverDisconnectedError('the browser closed unexpectedly')
  if (session.mainFrameId === undefined) return new PageClosedError('the tab was closed')
  if (error instanceof ActionJavaScriptError) {
    if (looksLikeContextDestroyed(error.message)) {
      return new ContextDestroyedError('a navigation interrupted the call')
    }
    return new DriverError('the call failed', { detail: firstLine(error.message) })
  }
  if (error instanceof BrowserCdpCommandError) {
    if (looksLikeSessionClosed(error.message)) {
      return new DriverDisconnectedError('the browser closed unexpectedly')
    }
    if (looksLikeContextDestroyed(error.message)) {
      return new ContextDestroyedError('a navigation interrupted the call')
    }
    const net = /\bnet::ERR_[A-Z_]{1,60}/.exec(error.message)
    if (net !== null) {
      return new DriverError(net[0], { detail: firstLine(error.message) })
    }
    return new DriverError('the call failed', { detail: firstLine(error.message) })
  }
  if (error instanceof Error) {
    if (looksLikeContextDestroyed(error.message)) {
      return new ContextDestroyedError('a navigation interrupted the call')
    }
    if (looksLikeSessionClosed(error.message)) {
      return new DriverDisconnectedError('the browser closed unexpectedly')
    }
    return new DriverError('the call failed', { detail: firstLine(error.message) })
  }
  return new DriverError('the call failed')
}

const CLICK_MODIFIERS = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] as const
const CLICK_BUTTONS = ['left', 'right', 'middle'] as const

/** Playwright protocol validator FrameClickParams (coreBundle 15289-15301, 16597-16610). */
export const validateClickOptions = (options: ClickOptions): void => {
  const fail = (detail: string): never => {
    throw new DriverError('the call failed', { detail })
  }
  const modifiers = options.modifiers as unknown
  if (modifiers !== undefined) {
    if (!Array.isArray(modifiers)) {
      fail(`modifiers: expected array, got ${modifiers === null ? 'object' : typeof modifiers}`)
    }
    const modifierList = modifiers as readonly unknown[]
    for (let index = 0; index < modifierList.length; index += 1) {
      if (!(CLICK_MODIFIERS as readonly unknown[]).includes(modifierList[index])) {
        fail(`modifiers[${index}]: expected one of (${CLICK_MODIFIERS.join('|')})`)
      }
    }
  }
  const button = options.button as unknown
  if (button !== undefined && !(CLICK_BUTTONS as readonly unknown[]).includes(button)) {
    fail(`button: expected one of (${CLICK_BUTTONS.join('|')})`)
  }
  const clickCount = options.clickCount as unknown
  if (clickCount !== undefined) {
    if (typeof clickCount !== 'number') {
      fail(`clickCount: expected integer, got ${typeof clickCount}`)
    }
    if (!Number.isInteger(clickCount)) {
      fail(`clickCount: expected integer, got float ${String(clickCount)}`)
    }
  }
}

const isCancellation = (session: BrowserCdpSession, error: unknown): boolean => {
  return (
    (error instanceof DriverError &&
      (error.message === 'the call was cancelled' ||
        error instanceof DriverTimeoutError ||
        error instanceof DriverDisconnectedError ||
        error instanceof PageClosedError ||
        error.message === 'timed out')) ||
    error instanceof BrowserCdpAbortedError ||
    error instanceof BrowserCdpTimeoutError ||
    error instanceof BrowserCdpDisconnectedError ||
    session.isDisposed
  )
}

const isNonRetriableActionError = (session: BrowserCdpSession, error: unknown): boolean =>
  isCancellation(session, error) ||
  error instanceof ActionJavaScriptError ||
  error instanceof NonRecoverableDOMError ||
  error instanceof InvalidAriaRefFrameError ||
  error instanceof FrameDetachedError ||
  error instanceof UnknownKeyboardKeyError ||
  (error instanceof Error &&
    (looksLikeSessionClosed(error.message) ||
      /frame (?:has been |was )?detached/i.test(error.message)))

class ActionProgress {
  readonly logLines: string[] = []
  private readonly deadline: number | null
  private readonly signal: AbortSignal | undefined
  readonly totalMs: number

  constructor(
    private readonly session: BrowserCdpSession,
    timeoutMs: number,
    signal?: AbortSignal,
    overrides?: { deadline?: number | null; totalMs?: number }
  ) {
    this.totalMs = overrides?.totalMs ?? timeoutMs
    this.deadline =
      overrides?.deadline !== undefined
        ? overrides.deadline
        : timeoutMs === 0
          ? null
          : session.now() + timeoutMs
    this.signal = signal
  }

  log(message: string): void {
    this.logLines.push(message)
  }

  checkAbort(): void {
    if (this.signal?.aborted) throw new DriverError('the call was cancelled')
  }

  get signalForActions(): AbortSignal | undefined {
    return this.signal
  }

  get deadlineMs(): number | null {
    return this.deadline
  }

  remaining(): number | null {
    this.checkAbort()
    if (this.deadline === null) return null
    const remaining = this.deadline - this.session.now()
    if (remaining <= 0) throw this.timeoutError()
    return remaining
  }

  timeoutError(): DriverTimeoutError {
    const raw = formatPlaywrightTimeoutMessage(this.totalMs, this.logLines)
    return new DriverTimeoutError(timeoutReason(raw), { detail: firstLine(raw) })
  }

  async race<T>(operation: Promise<T>): Promise<T> {
    const timeoutMs = this.remaining()
    this.checkAbort()
    try {
      return await this.session.raceWithCaller(operation, {
        timeoutMs,
        signal: this.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutError()
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw error
    }
  }

  async send(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown> {
    this.checkAbort()
    const timeoutMs = this.remaining()
    this.checkAbort()
    try {
      return await this.session.send(method, params, {
        ...(sessionId === undefined ? {} : { sessionId }),
        timeoutMs,
        signal: this.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutError()
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw error
    }
  }

  async wait(ms: number): Promise<void> {
    this.checkAbort()
    const timeoutMs = this.remaining()
    try {
      await this.session.raceWithCaller(this.session.sleep(ms, { signal: this.signal }), {
        timeoutMs,
        signal: this.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw this.timeoutError()
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw error
    }
  }
}

class WaitForGuard {
  readonly totalMs: number
  private readonly deadline: number
  private readonly signal: AbortSignal | undefined

  constructor(
    private readonly session: BrowserCdpSession,
    timeoutMs: number,
    signal?: AbortSignal,
    deadlineMs?: number
  ) {
    this.totalMs = timeoutMs
    this.deadline = deadlineMs ?? session.now() + timeoutMs
    this.signal = signal
  }

  get signalForGuard(): AbortSignal | undefined {
    return this.signal
  }

  get signalForActions(): AbortSignal | undefined {
    return this.signal
  }

  get deadlineMs(): number {
    return this.deadline
  }

  log(line: string): void {
    void line
  }

  checkAbort(): void {
    if (this.signal?.aborted) throw new DriverError('the call was cancelled')
  }

  remaining(): number {
    this.checkAbort()
    const remaining = this.deadline - this.session.now()
    if (remaining <= 0) throw new DriverTimeoutError('timed out')
    return remaining
  }

  async race<T>(operation: Promise<T>): Promise<T> {
    this.checkAbort()
    const timeoutMs = this.remaining()
    this.checkAbort()
    try {
      return await this.session.raceWithCaller(operation, {
        timeoutMs,
        signal: this.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw new DriverTimeoutError('timed out')
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw error
    }
  }

  async wait(ms: number): Promise<void> {
    this.checkAbort()
    const timeoutMs = this.remaining()
    try {
      await this.session.raceWithCaller(this.session.sleep(ms, { signal: this.signal }), {
        timeoutMs,
        signal: this.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw new DriverTimeoutError('timed out')
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw error
    }
  }

  async send(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown> {
    this.checkAbort()
    const timeoutMs = this.remaining()
    this.checkAbort()
    try {
      return await this.session.send(method, params, {
        ...(sessionId === undefined ? {} : { sessionId }),
        timeoutMs,
        signal: this.signal
      })
    } catch (error) {
      if (error instanceof BrowserCdpTimeoutError) throw new DriverTimeoutError('timed out')
      if (error instanceof BrowserCdpAbortedError) throw new DriverError('the call was cancelled')
      throw error
    }
  }
}

type ResolvedRef = {
  frame: BrowserCdpFrame
  runtime: BrowserCdpFrameRuntime
  objectId: string
  preview: string
}

type FrameOwnerElement = {
  runtime: BrowserCdpFrameRuntime
  objectId: string
}

type PointerActionOptions = {
  force?: boolean
  position?: Point
  scroll?: 'none'
  modifiers?: readonly string[]
  waitAfter?: boolean | 'disabled'
  trial?: boolean
}

const waitForEnabledLog = (waitForEnabled: boolean): string =>
  waitForEnabled ? 'visible, enabled and stable' : 'visible and stable'

const isHitTargetDescription = (value: unknown): value is { hitTargetDescription: string } =>
  typeof value === 'object' &&
  value !== null &&
  'hitTargetDescription' in value &&
  typeof (value as { hitTargetDescription?: unknown }).hitTargetDescription === 'string'

const isMissingState = (value: unknown): value is { missingState: string } =>
  typeof value === 'object' &&
  value !== null &&
  'missingState' in value &&
  typeof (value as { missingState?: unknown }).missingState === 'string'

const quadToRect = (
  quad: readonly Point[]
): { x: number; y: number; width: number; height: number } => {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const point of quad) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

const quadMiddlePoint = (quad: readonly Point[]): Point => {
  const result = { x: 0, y: 0 }
  for (const point of quad) {
    result.x += point.x / 4
    result.y += point.y / 4
  }
  return result
}

const roundPoint = (point: Point): Point => ({
  x: ((point.x * 100) | 0) / 100,
  y: ((point.y * 100) | 0) / 100
})

export type BrowserCdpActionsOptions = Readonly<{
  viewportSize?: { width: number; height: number } | null
}>

type TypeCheckedTokenState = {
  token: string
  mainRuntime: BrowserCdpFrameRuntime
  mainObjectId: string
  frameId: string
  frameUrl: string
  guard: WaitForGuard
  signal?: AbortSignal
  cleanupAbort: AbortController
  released: boolean
  expired: boolean
}

export class BrowserCdpActions {
  readonly keyboard = new BrowserKeyboard()
  readonly mouse = new BrowserMouse(this.keyboard)
  private readonly viewportSize: { width: number; height: number } | null
  private readonly seenRefFrameSeqs = new Set<number>()
  private readonly releasedHandles = new Set<string>()
  private readonly typeCheckedTokens = new Map<string, TypeCheckedTokenState>()
  private readonly expiredTypeCheckedTokens = new Map<string, 'timed out' | 'closed'>()
  private typeCheckedTokenSeq = 0
  private readonly dragManager: BrowserCdpDragManager

  constructor(
    private readonly session: BrowserCdpSession,
    options: BrowserCdpActionsOptions = {}
  ) {
    this.viewportSize = options.viewportSize ?? null
    this.dragManager = new BrowserCdpDragManager(session)
    this.mouse.setDragManager(this.dragManager)
  }

  async click(ref: string, options: ClickOptions): Promise<void> {
    validateClickOptions(options)
    this.assertOpen()
    const timeoutMs = this.timeoutMs(options.timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        return this.retryPointerAction(
          inner,
          resolved,
          'click',
          true,
          async (actionProgress, point) => {
            await this.mouse.click(point.x, point.y, this.dispatchFor(actionProgress), {
              button: options.button,
              clickCount: options.clickCount
            })
          },
          {
            modifiers: options.modifiers,
            waitAfter: true
          }
        )
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
      if (typeof result !== 'string' && result !== undefined) {
        throw new DriverError('the call failed')
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async hover(ref: string, timeout: number, options: DriverCallOptions = {}): Promise<void> {
    this.assertOpen()
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        return this.retryPointerAction(
          inner,
          resolved,
          'hover',
          false,
          async (actionProgress, point) => {
            await this.mouse.move(point.x, point.y, this.dispatchFor(actionProgress), {
              forClick: false
            })
          },
          { waitAfter: 'disabled' }
        )
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async scrollIntoView(
    ref: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    let resolved: ResolvedRef | undefined
    try {
      resolved = await this.waitForRefAttached(progress, ref)
      const remaining = progress.remaining()
      const scrollProgress = new ActionProgress(this.session, remaining ?? 0, options.signal)
      const result = await this.retryAction(scrollProgress, 'scroll into view', async (inner) => {
        inner.log('  waiting for element to be stable')
        const waitResult = await this.checkElementStates(
          resolved!.runtime,
          resolved!.objectId,
          ['stable'],
          inner
        )
        if (waitResult !== undefined) return waitResult
        return await this.scrollRectIntoViewIfNeeded(
          inner,
          resolved!.runtime,
          resolved!.objectId,
          undefined
        )
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
      if (isHitTargetDescription(result)) throw new DriverError('the call failed')
    } catch (error) {
      throw translateActionError(this.session, error)
    } finally {
      if (resolved !== undefined) {
        this.releaseObject(resolved.runtime, resolved.objectId, options.signal)
      }
    }
  }

  async clickAt(x: number, y: number, options: ClickOptions): Promise<void> {
    this.assertOpen()
    this.validateWaitForTimeout(options.timeout, options.signal)
    const guard = new WaitForGuard(this.session, this.timeoutMs(options.timeout), options.signal)
    const dispatch = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      guard.send(method, params)
    try {
      // KT driver.py:357-378 keeps keyboard.down outside the try, so a failed down sends no keyUp.
      for (const key of options.modifiers) await this.keyboard.down(key, dispatch)
      let primaryError: unknown
      try {
        await this.mouse.click(x, y, dispatch, {
          button: options.button,
          clickCount: options.clickCount
        })
      } catch (error) {
        primaryError = error
      }
      let cleanupError: unknown
      try {
        await this.releaseClickAtModifiers(options.modifiers)
      } catch (error) {
        cleanupError = error
      }
      if (primaryError !== undefined) throw primaryError
      if (cleanupError !== undefined) throw cleanupError
    } catch (error) {
      throw translateWaitForError(this.session, error)
    }
  }

  async fill(
    ref: string,
    text: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        inner.log(`  fill("${text}")`)
        return this.retryAction(inner, 'fill', async (p) => {
          p.log('  waiting for element to be visible, enabled and editable')
          const check = await this.checkElementStates(
            resolved.runtime,
            resolved.objectId,
            ['visible', 'enabled', 'editable'],
            p
          )
          if (check !== undefined) return check
          let raw: unknown
          try {
            raw = await this.callInjected(
              p,
              resolved.runtime,
              INJECTED_FILL_DECLARATION,
              [{ objectId: resolved.objectId }, { value: text }],
              true,
              false
            )
          } catch (error) {
            if (isNonRetriableActionError(this.session, error)) throw error
            return 'error:notconnected'
          }
          const value = remoteValue(raw)
          if (value === 'needsinput') {
            if (text) await this.keyboard.insertText(text, this.dispatchFor(p))
            else await this.keyboard.press('Delete', this.dispatchFor(p))
            return 'done'
          }
          return typeof value === 'string' ? value : 'done'
        })
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async typeText(
    ref: string,
    text: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        inner.log(`elementHandle.type("${text}")`)
        const focus = await this.focusNodeInjected(inner, resolved, true)
        if (focus !== 'done') return focus
        await this.keyboard.type(text, this.dispatchFor(inner), {})
        return 'done'
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async press(
    ref: string | null,
    key: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    if (ref === null) {
      if (options.signal?.aborted) throw new DriverError('the call was cancelled')
      if (timeout <= 0) throw new DriverTimeoutError('timed out')
      const guard = new WaitForGuard(this.session, this.timeoutMs(timeout), options.signal)
      try {
        await this.keyboard.press(key, (method, params) => guard.send(method, params))
      } catch (error) {
        throw translateWaitForError(this.session, error)
      }
      return
    }
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        inner.log(`elementHandle.press("${key}")`)
        return this.runWithNavigationSignals(inner, true, async (p) => {
          const focus = await this.focusNodeInjected(p, resolved, true)
          if (focus !== 'done') return focus
          await this.keyboard.press(key, this.dispatchFor(p))
          return 'done'
        })
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async select(
    ref: string,
    labels: readonly string[],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<string[]> {
    this.assertOpen()
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        const optionsToSelect = labels.map((label) => ({ label }))
        let resulting: string[] = []
        const actionResult = await this.retryAction(inner, 'select option', async (p) => {
          p.log('  waiting for element to be visible and enabled')
          const check = await this.checkElementStates(
            resolved.runtime,
            resolved.objectId,
            ['visible', 'enabled'],
            p
          )
          if (check !== undefined) return check
          let raw: unknown
          try {
            raw = await this.callInjected(
              p,
              resolved.runtime,
              INJECTED_SELECT_OPTIONS_DECLARATION,
              [{ objectId: resolved.objectId }, { value: optionsToSelect }],
              true,
              false
            )
          } catch (error) {
            if (isNonRetriableActionError(this.session, error)) throw error
            return 'error:notconnected'
          }
          const value = remoteValue(raw)
          if (Array.isArray(value)) {
            p.log('  selected specified option(s)')
            resulting = value.map(String)
            return 'done'
          }
          return typeof value === 'string' ? value : 'error:optionsnotfound'
        })
        if (actionResult === 'error:notconnected') return actionResult
        return resulting
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
      return Array.isArray(result) ? result.map(String) : []
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async setChecked(
    ref: string,
    checked: boolean,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) =>
        this.setCheckedForElement(inner, resolved, checked)
      )
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async typeCheckedBegin(
    ref: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<{ token: string; frameUrl: string; remainingMs: number }> {
    if (options.signal?.aborted) throw new DriverError('the call was cancelled')
    if (timeout <= 0) throw new DriverTimeoutError('timed out')
    this.assertOpen()
    const guard = new WaitForGuard(this.session, this.timeoutMs(timeout), options.signal)
    let resolved: {
      frame: BrowserCdpFrame
      runtime: BrowserCdpFrameRuntime
      mainObjectId: string
    }
    try {
      resolved = await this.waitForTypeCheckedElement(ref, guard)
    } catch (error) {
      throw translateWaitForError(this.session, error)
    }
    const frame = this.session.getFrame(resolved.frame.frameId)
    const frameUrl = frame?.url ?? ''
    const token = `tc-${++this.typeCheckedTokenSeq}`
    const cleanupAbort = new AbortController()
    const state: TypeCheckedTokenState = {
      token,
      mainRuntime: resolved.runtime,
      mainObjectId: resolved.mainObjectId,
      frameId: resolved.frame.frameId,
      frameUrl,
      guard,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      cleanupAbort,
      released: false,
      expired: false
    }
    this.typeCheckedTokens.set(token, state)
    try {
      void this.session
        .waitForEvent('__magicpot_typechecked_page_closed__', {
          timeoutMs: null,
          signal: cleanupAbort.signal
        })
        .catch(() => {
          if (this.typeCheckedTokens.get(token) === state) {
            this.expireTypeCheckedToken(token, state, 'closed')
          }
        })
      const remainingMs = Math.max(0, Math.ceil(guard.deadlineMs - this.session.now()))
      if (remainingMs <= 0) {
        this.expireTypeCheckedToken(token, state, 'timed out')
      } else {
        void this.session
          .sleep(remainingMs, { signal: cleanupAbort.signal })
          .then(() => {
            if (this.typeCheckedTokens.get(token) === state && !state.expired) {
              this.expireTypeCheckedToken(token, state, 'timed out')
            }
          })
          .catch(() => undefined)
      }
      return { token, frameUrl, remainingMs }
    } catch (error) {
      this.discardTypeCheckedToken(token)
      throw error
    }
  }

  async typeCheckedCommit(
    token: string,
    text: string,
    options: DriverCallOptions = {}
  ): Promise<string> {
    const state = this.typeCheckedTokens.get(token)
    if (state === undefined) {
      if (this.expiredTypeCheckedTokens.has(token)) {
        throw new DriverTimeoutError('timed out')
      }
      throw new DriverError('the call failed')
    }
    this.typeCheckedTokens.delete(token)
    state.cleanupAbort.abort()
    if (state.expired || this.session.now() >= state.guard.deadlineMs) {
      state.expired = true
      this.rememberExpiredTypeCheckedToken(token, 'timed out')
      this.releaseTypeCheckedHandle(state)
      throw new DriverTimeoutError('timed out')
    }
    const combinedSignal =
      state.signal === undefined && options.signal === undefined
        ? undefined
        : state.signal !== undefined && options.signal !== undefined
          ? AbortSignal.any([state.signal, options.signal])
          : (state.signal ?? options.signal)
    if (combinedSignal?.aborted) {
      this.releaseTypeCheckedHandle(state)
      throw new DriverError('the call was cancelled')
    }
    const commitGuard = new WaitForGuard(
      this.session,
      Math.max(1, state.guard.deadlineMs - this.session.now()),
      combinedSignal,
      state.guard.deadlineMs
    )
    try {
      const raw = await commitGuard.send(
        'Runtime.callFunctionOn',
        {
          objectId: state.mainObjectId,
          functionDeclaration: INJECTED_PLACE_JS_CALL_DECLARATION,
          arguments: [{ value: [text, state.frameUrl] }],
          returnByValue: true,
          awaitPromise: false
        },
        state.mainRuntime.sessionId
      )
      if (typeof raw === 'object' && raw !== null && 'exceptionDetails' in raw) {
        const details = (raw as { exceptionDetails?: ExceptionDetailsLike }).exceptionDetails
        throw new ActionJavaScriptError(getExceptionMessageLike(details))
      }
      const outcome = remoteValue(raw)
      if (outcome !== 'ok') {
        const message = typeof outcome === 'string' ? PLACE_FAILURES[outcome] : undefined
        throw new DriverError(message ?? 'the call failed')
      }
      return state.frameUrl
    } catch (error) {
      const translated = translateWaitForError(this.session, error)
      const candidates = redactionCandidates(text)
      const shouldRedact = candidates.some(
        (candidate) =>
          translated.message.includes(candidate) || translated.detail.includes(candidate)
      )
      if (shouldRedact) {
        const redact = (value: string): string => {
          let result = value
          for (const candidate of candidates) {
            result = result.split(candidate).join('[redacted]')
          }
          return result
        }
        return Promise.reject(translated.withText(redact))
      }
      throw translated
    } finally {
      this.releaseTypeCheckedHandle(state)
    }
  }

  async typeCheckedAbort(token: string): Promise<string | undefined> {
    const state = this.typeCheckedTokens.get(token)
    if (state === undefined) return undefined
    this.typeCheckedTokens.delete(token)
    state.cleanupAbort.abort()
    this.releaseTypeCheckedHandle(state)
    return state.frameUrl
  }

  private expireTypeCheckedToken(
    token: string,
    state: TypeCheckedTokenState,
    reason: 'timed out' | 'closed'
  ): void {
    if (this.typeCheckedTokens.get(token) === state) this.typeCheckedTokens.delete(token)
    if (state.expired) return
    state.expired = true
    this.rememberExpiredTypeCheckedToken(token, reason)
    this.releaseTypeCheckedHandle(state)
  }

  private rememberExpiredTypeCheckedToken(token: string, reason: 'timed out' | 'closed'): void {
    if (this.expiredTypeCheckedTokens.has(token)) this.expiredTypeCheckedTokens.delete(token)
    this.expiredTypeCheckedTokens.set(token, reason)
    while (this.expiredTypeCheckedTokens.size > 64) {
      const oldest = this.expiredTypeCheckedTokens.keys().next().value
      if (oldest === undefined) break
      this.expiredTypeCheckedTokens.delete(oldest)
    }
  }

  private discardTypeCheckedToken(token: string): void {
    const state = this.typeCheckedTokens.get(token)
    if (state === undefined) return
    this.typeCheckedTokens.delete(token)
    state.cleanupAbort.abort()
    this.releaseTypeCheckedHandle(state)
  }

  private releaseTypeCheckedHandle(state: TypeCheckedTokenState): void {
    if (state.released) return
    state.released = true
    if (!state.cleanupAbort.signal.aborted) state.cleanupAbort.abort()
    this.releaseObject(state.mainRuntime, state.mainObjectId)
  }

  async typeChecked(
    ref: string,
    text: string,
    allow: (url: string) => boolean,
    options: TypeCheckedOptions
  ): Promise<string> {
    let begin: { token: string; frameUrl: string; remainingMs: number } | undefined
    try {
      begin = await this.typeCheckedBegin(ref, options.timeout, {
        ...(options.signal === undefined ? {} : { signal: options.signal })
      })
      if (!allow(begin.frameUrl)) {
        await this.typeCheckedAbort(begin.token)
        return begin.frameUrl
      }
      const result = await this.typeCheckedCommit(begin.token, text, {
        ...(options.signal === undefined ? {} : { signal: options.signal })
      })
      return result
    } catch (error) {
      if (begin !== undefined) this.discardTypeCheckedToken(begin.token)
      const translated = translateWaitForError(this.session, error)
      const candidates = redactionCandidates(text)
      const shouldRedact = candidates.some(
        (candidate) =>
          translated.message.includes(candidate) || translated.detail.includes(candidate)
      )
      if (shouldRedact) {
        const redact = (value: string): string => {
          let result = value
          for (const candidate of candidates) {
            result = result.split(candidate).join('[redacted]')
          }
          return result
        }
        return Promise.reject(translated.withText(redact))
      }
      throw translated
    }
  }

  async drag(
    ref: string,
    toRef: string,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    const progress = new ActionProgress(this.session, this.timeoutMs(timeout), options.signal)
    try {
      const source = await this.runLocatorAction(progress, ref, async (inner, resolved) =>
        this.retryPointerAction(
          inner,
          resolved,
          'move and down',
          false,
          async (p, point) => {
            await this.mouse.move(point.x, point.y, this.dispatchFor(p), { forClick: false })
            await this.mouse.down(this.dispatchFor(p))
          },
          { waitAfter: 'disabled' }
        )
      )
      if (source === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
      const target = await this.runLocatorAction(progress, toRef, async (inner, resolved) =>
        this.retryPointerAction(
          inner,
          resolved,
          'move and up',
          false,
          async (p, point) => {
            await this.mouse.move(point.x, point.y, this.dispatchFor(p), { forClick: false })
            await this.mouse.up(this.dispatchFor(p))
          },
          { waitAfter: 'disabled' }
        )
      )
      if (target === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async dragBetween(
    start: string | readonly [number, number],
    end: string | readonly [number, number],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    if (options.signal?.aborted) throw new DriverError('the call was cancelled')
    if (timeout <= 0) throw new DriverTimeoutError('timed out')
    const guard = new WaitForGuard(this.session, this.timeoutMs(timeout), options.signal)
    try {
      const from = await this.dragPointFor(start, guard, options)
      const dispatch: InputDispatch = (method, params, sessionId) =>
        guard.send(method, params, sessionId)
      dispatch.deadlineMs = guard.deadlineMs
      dispatch.signal = guard.signalForGuard
      await this.mouse.move(from.x, from.y, dispatch, { forClick: false })
      await this.mouse.down(dispatch)
      const to = await this.dragPointFor(end, guard, options)
      await this.mouse.move(to.x, to.y, dispatch, { forClick: false, steps: DRAG_STEPS })
      await this.mouse.up(dispatch)
    } catch (error) {
      throw translateWaitForError(this.session, error)
    }
  }

  private async dragPointFor(
    target: string | readonly [number, number],
    guard: WaitForGuard,
    options: DriverCallOptions
  ): Promise<{ x: number; y: number }> {
    if (!Array.isArray(target)) {
      const ref = target as string
      await this.scrollIntoView(ref, guard.remaining() / 1000, options)
      const remaining = guard.remaining()
      const progress = new ActionProgress(this.session, remaining, options.signal)
      const resolved = await this.waitForTypeCheckedElement(ref, guard)
      try {
        const box = await this.getBoundingBox(
          progress,
          resolved.mainObjectId,
          resolved.runtime,
          resolved.frame
        )
        if (box === null) throw new DriverError('the element has no box on the page')
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      } finally {
        this.releaseObject(resolved.runtime, resolved.mainObjectId, options.signal)
      }
    }
    const tuple = target as readonly [number, number]
    return { x: tuple[0], y: tuple[1] }
  }

  async setInputFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    if (files.length === 0) {
      throw new DriverError('the call failed', {
        detail: 'files must be a list of non-empty path strings'
      })
    }
    const progress = new ActionProgress(this.session, this.timeoutMs(timeout), options.signal)
    try {
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) =>
        this.setInputFilesForElement(inner, resolved.runtime, resolved.objectId, files)
      )
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  private async setInputFilesForElement(
    progress: ActionProgress,
    runtime: BrowserCdpFrameRuntime,
    objectId: string,
    files: readonly string[]
  ): Promise<unknown> {
    const raw = await this.callInjected(
      progress,
      runtime,
      SET_INPUT_FILES_DECLARATION,
      [{ objectId }, { value: files.length > 1 }, { value: false }],
      false,
      false
    )
    const value = remoteValue(raw)
    if (value === 'error:notconnected') return 'error:notconnected'
    const targetId = remoteObjectId(raw)
    if (targetId === undefined) return 'error:notconnected'
    if (this.session.getFrame(runtime.frameId) === undefined) {
      throw new NonRecoverableDOMError('Cannot set input files to detached input element')
    }
    try {
      await progress.send(
        'DOM.setFileInputFiles',
        { objectId: targetId, files: [...files] },
        runtime.sessionId
      )
      return 'done'
    } finally {
      this.releaseObject(runtime, targetId, progress.signalForActions)
    }
  }

  async chooseFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    if (files.length === 0) {
      throw new DriverError('the call failed', {
        detail: 'files must be a list of non-empty path strings'
      })
    }
    const timeoutMs = this.timeoutMs(timeout)
    const progress = new ActionProgress(this.session, timeoutMs, options.signal)
    const rawTimeoutMs = timeout * 1000
    const rawTimeout = `Timeout ${pythonFloatRepr(rawTimeoutMs)}ms exceeded while waiting for event "filechooser"`
    const chooserDeadline = timeout > 0 ? this.session.now() + rawTimeoutMs : null
    let chooser: { frameId: string; backendNodeId: number } | null = null
    let crashed = false
    const off = this.session.onEvent('Page.fileChooserOpened', (params) => {
      if (chooser !== null) return
      if (typeof params.backendNodeId !== 'number') return
      if (typeof params.frameId !== 'string') return
      if (this.session.getFrame(params.frameId) === undefined) return
      chooser = { frameId: params.frameId, backendNodeId: params.backendNodeId }
    })
    const offCrash2 = this.session.onEvent('Inspector.targetCrashed', () => {
      crashed = true
    })
    const waitForChooser = async (): Promise<{ frameId: string; backendNodeId: number }> => {
      while (chooser === null) {
        if (options.signal?.aborted) throw new DriverError('the call was cancelled')
        if (crashed) throw new DriverError('the call failed', { detail: 'Page crashed' })
        if (this.session.isDisposed || this.session.mainFrameId === undefined) {
          throw new PageClosedError('the tab was closed')
        }
        if (chooserDeadline !== null && this.session.now() >= chooserDeadline) {
          throw new DriverTimeoutError(timeoutReason(rawTimeout), { detail: firstLine(rawTimeout) })
        }
        const sleepMs =
          chooserDeadline === null
            ? 10
            : Math.max(1, Math.min(10, chooserDeadline - this.session.now()))
        await this.session.sleep(sleepMs, {
          ...(options.signal === undefined ? {} : { signal: options.signal })
        })
      }
      const selected = chooser
      chooser = null
      return selected
    }
    try {
      const remaining = progress.remaining()
      await this.click(ref, {
        button: 'left',
        clickCount: 1,
        modifiers: [],
        timeout: remaining === null ? 0 : remaining / 1000,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      })
      for (;;) {
        const chosen = await waitForChooser()
        let runtime: BrowserCdpFrameRuntime
        let targetObjectId: unknown
        try {
          const frameId = chosen.frameId
          if (this.session.getFrame(frameId) === undefined) continue
          const signal = progress.signalForActions
          runtime = await progress.race(
            this.session.ensureFrameWorldForCaller(frameId, {
              timeoutMs: progress.remaining(),
              ...(signal === undefined ? {} : { signal })
            })
          )
          const resolveRaw = await progress.send(
            'DOM.resolveNode',
            { backendNodeId: chosen.backendNodeId, executionContextId: runtime.executionContextId },
            runtime.sessionId
          )
          targetObjectId =
            typeof resolveRaw === 'object' && resolveRaw !== null
              ? (resolveRaw as { object?: { objectId?: unknown } }).object?.objectId
              : undefined
        } catch (error) {
          const cancelled =
            options.signal?.aborted === true ||
            progress.signalForActions?.aborted === true ||
            error instanceof BrowserCdpAbortedError ||
            (error instanceof DriverError && error.message === 'the call was cancelled')
          if (cancelled) throw error
          continue
        }
        if (typeof targetObjectId !== 'string') continue
        try {
          const result = await this.setInputFilesForElement(
            progress,
            runtime,
            targetObjectId,
            files
          )
          if (result === 'error:notconnected') {
            throw new DriverError('the call failed', {
              detail: 'Element is not attached to the DOM'
            })
          }
          return
        } finally {
          this.releaseObject(runtime, targetObjectId, progress.signalForActions)
        }
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    } finally {
      off()
      offCrash2()
    }
  }

  async waitForText(
    text: string,
    options: { gone: boolean; timeout: number; signal?: AbortSignal }
  ): Promise<void> {
    this.assertOpen()
    const progress = new ActionProgress(
      this.session,
      this.timeoutMs(options.timeout),
      options.signal
    )
    const selector = waitForTextSelector(text)
    progress.log(`waiting for locator('${selector}')`)
    const backoff = [20, 50, 100, 100, 500]
    const filtered = [...backoff]
    if (progress.totalMs > 0) {
      while (filtered.length > 0 && filtered[filtered.length - 1] > progress.totalMs / 5) {
        filtered.pop()
      }
    }
    const timeouts = [0, ...filtered]
    let timeoutIndex = 0
    try {
      const mainId = this.session.mainFrameId
      if (mainId === undefined) throw new PageClosedError('the tab was closed')
      for (;;) {
        const waitMs = timeouts[Math.min(timeoutIndex, timeouts.length - 1)]
        timeoutIndex += 1
        try {
          if (waitMs) await progress.wait(waitMs)
          progress.checkAbort()
          progress.remaining()
          const runtime = await this.resolveRuntime(mainId, progress)
          const raw = await this.callInjected(
            progress,
            runtime,
            WAIT_FOR_TEXT_QUERY_DECLARATION,
            [{ value: selector }, { value: options.gone ? 'hidden' : 'visible' }],
            true,
            false
          )
          const value = remoteValue(raw) as { visible?: boolean; log?: string } | undefined
          if (typeof value?.log === 'string' && value.log.length > 0) progress.log(value.log)
          const visible = value?.visible === true
          if (options.gone ? !visible : visible) return
        } catch (error) {
          if (isNonRetriableActionError(this.session, error)) throw error
        }
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async boundingBox(
    ref: string,
    timeout: number,
    options: DriverCallOptions = {},
    context?: { totalMs: number; deadline: number | null; signal?: AbortSignal }
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    this.assertOpen()
    const progress =
      context === undefined
        ? new ActionProgress(this.session, this.timeoutMs(timeout), options.signal)
        : new ActionProgress(this.session, context.totalMs, context.signal, {
            deadline: context.deadline,
            totalMs: context.totalMs
          })
    try {
      let box: { x: number; y: number; width: number; height: number } | null = null
      const result = await this.runLocatorAction(progress, ref, async (inner, resolved) => {
        box = await this.getBoundingBox(inner, resolved.objectId, resolved.runtime, resolved.frame)
        return 'done'
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
      return box
    } catch (error) {
      throw translateActionError(this.session, error)
    }
  }

  async waitAndScrollIntoViewForScreenshot(
    ref: string,
    context: { totalMs: number; deadline: number | null; signal?: AbortSignal }
  ): Promise<void> {
    this.assertOpen()
    const progress = new ActionProgress(this.session, context.totalMs, context.signal, {
      deadline: context.deadline,
      totalMs: context.totalMs
    })
    let resolved: ResolvedRef | undefined
    try {
      resolved = await this.waitForRefAttached(progress, ref)
      const result = await this.retryAction(progress, 'scroll into view', async (inner) => {
        inner.log('  waiting for element to be stable')
        const waitResult = await this.checkElementStates(
          resolved!.runtime,
          resolved!.objectId,
          ['visible', 'stable'],
          inner
        )
        if (waitResult !== undefined) return waitResult
        return await this.scrollRectIntoViewIfNeeded(
          inner,
          resolved!.runtime,
          resolved!.objectId,
          undefined
        )
      })
      if (result === 'error:notconnected') {
        throw new DriverError('the call failed', { detail: 'Element is not attached to the DOM' })
      }
    } catch (error) {
      throw translateActionError(this.session, error)
    } finally {
      if (resolved !== undefined) {
        this.releaseObject(resolved.runtime, resolved.objectId, context.signal)
      }
    }
  }

  async refFrameId(
    ref: string,
    timeout: number,
    options: DriverCallOptions = {},
    context?: { totalMs: number; deadline: number | null; signal?: AbortSignal }
  ): Promise<string> {
    this.assertOpen()
    const progress =
      context === undefined
        ? new ActionProgress(this.session, this.timeoutMs(timeout), options.signal)
        : new ActionProgress(this.session, context.totalMs, context.signal, {
            deadline: context.deadline,
            totalMs: context.totalMs
          })
    let resolved: ResolvedRef | undefined
    try {
      resolved = await this.waitForRefAttached(progress, ref)
      return resolved.frame.frameId
    } catch (error) {
      throw translateActionError(this.session, error)
    } finally {
      if (resolved !== undefined) {
        this.releaseObject(resolved.runtime, resolved.objectId, context?.signal ?? options.signal)
      }
    }
  }

  async hoverAt(
    x: number,
    y: number,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    this.validateWaitForTimeout(timeout, options.signal)
    const guard = new WaitForGuard(this.session, this.timeoutMs(timeout), options.signal)
    try {
      await this.mouse.move(x, y, (method, params) => guard.send(method, params), {
        forClick: false
      })
    } catch (error) {
      throw translateWaitForError(this.session, error)
    }
  }

  async wheel(
    dx: number,
    dy: number,
    timeout: number,
    options: DriverCallOptions = {}
  ): Promise<void> {
    this.assertOpen()
    this.validateWaitForTimeout(timeout, options.signal)
    const guard = new WaitForGuard(this.session, this.timeoutMs(timeout), options.signal)
    const size = this.viewportSize ?? { width: 800, height: 600 }
    const dispatch = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      guard.send(method, params)
    try {
      await this.mouse.move(size.width / 2, size.height / 2, dispatch, { forClick: false })
      await this.mouse.wheel(dx, dy, dispatch)
    } catch (error) {
      throw translateWaitForError(this.session, error)
    }
  }

  private assertOpen(): void {
    if (this.session.isDisposed) {
      throw new DriverDisconnectedError('the browser closed unexpectedly')
    }
    if (this.session.mainFrameId === undefined) throw new PageClosedError('the tab was closed')
  }

  private timeoutMs(timeoutSeconds: number): number {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
      throw new DriverError('the call failed')
    }
    return timeoutSeconds * 1000
  }

  private validateWaitForTimeout(timeoutSeconds: number, signal?: AbortSignal): void {
    const ms = this.timeoutMs(timeoutSeconds)
    if (signal?.aborted) throw new DriverError('the call was cancelled')
    if (ms === 0) throw new DriverTimeoutError('timed out')
  }

  private dispatchFor(progress: ActionProgress): InputDispatch {
    const dispatch: InputDispatch = (method, params, sessionId) =>
      progress.send(method, params, sessionId)
    dispatch.deadlineMs = progress.deadlineMs
    dispatch.signal = progress.signalForActions
    return dispatch
  }

  /**
   * KT driver.py click_at finally loop: every modifier is released in reverse order even after
   * timeout/abort; each keyUp gets its own timeout and the whole cleanup is capped at 5s.
   */
  private async releaseClickAtModifiers(modifiers: readonly string[]): Promise<void> {
    if (modifiers.length === 0) return
    const totalDeadline = this.session.now() + BROWSER_CDP_CLICK_AT_CLEANUP_BUDGET_MS
    let firstError: unknown
    for (let index = modifiers.length - 1; index >= 0; index -= 1) {
      const remainingKeys = index + 1
      const remainingTotal = Math.max(0.001, totalDeadline - this.session.now())
      const timeoutMs = Math.max(0.001, remainingTotal / remainingKeys)
      const deadline = this.session.now() + timeoutMs
      const dispatch = (method: string, params: Record<string, unknown>): Promise<unknown> => {
        if (this.session.isDisposed) {
          return Promise.reject(new BrowserCdpDisconnectedError(method))
        }
        const remaining = deadline - this.session.now()
        if (remaining <= 0) return Promise.reject(new DriverTimeoutError('timed out'))
        return this.session
          .send(method, params, { timeoutMs: remaining })
          .catch((error: unknown) => {
            if (error instanceof BrowserCdpTimeoutError) throw new DriverTimeoutError('timed out')
            throw error
          })
      }
      try {
        await this.keyboard.up(modifiers[index], dispatch)
      } catch (error) {
        if (firstError === undefined) firstError = error
      }
    }
    if (firstError !== undefined) throw firstError
  }

  private routeRefToFrame(ref: string): { frame: BrowserCdpFrame; ref: string } | null {
    const route = routeAriaRefFrame(ref)
    if (route.frameSeq !== null) {
      const frame = this.session.frameBySeq(route.frameSeq)
      if (frame !== undefined) {
        this.seenRefFrameSeqs.add(route.frameSeq)
        return { frame, ref: route.ref }
      }
      if (this.seenRefFrameSeqs.has(route.frameSeq)) throw new FrameDetachedError()
      const knownSeqs = this.session.framesInOrder().map((frame) => frame.frameSeq)
      if (!knownSeqs.includes(route.frameSeq)) throw new InvalidAriaRefFrameError(ref)
      return null
    }
    const mainId = this.session.mainFrameId
    if (mainId === undefined) throw new PageClosedError('the tab was closed')
    const frame = this.session.getFrame(mainId)
    if (frame === undefined) throw new FrameDetachedError()
    return { frame, ref: route.ref }
  }

  private async resolveRuntime(
    frameId: string,
    progress: ActionProgress
  ): Promise<BrowserCdpFrameRuntime> {
    progress.checkAbort()
    const timeoutMs = progress.remaining()
    const operation = this.session.ensureFrameWorldForCaller(frameId, {
      timeoutMs,
      signal: progress.signalForActions
    })
    return this.withAbortSignal(progress, operation)
  }

  private async withAbortSignal<T>(progress: ActionProgress, operation: Promise<T>): Promise<T> {
    return progress.race(operation)
  }

  private async callInjected(
    progress: ActionProgress,
    runtime: BrowserCdpFrameRuntime,
    declaration: string,
    args: Array<Record<string, unknown>>,
    returnByValue: boolean,
    awaitPromise: boolean
  ): Promise<unknown> {
    const raw = await progress.send(
      'Runtime.callFunctionOn',
      {
        objectId: runtime.objectId,
        functionDeclaration: declaration,
        arguments: args,
        returnByValue,
        awaitPromise
      },
      runtime.sessionId
    )
    if (typeof raw === 'object' && raw !== null && 'exceptionDetails' in raw) {
      const details = (raw as { exceptionDetails?: ExceptionDetailsLike }).exceptionDetails
      throw new ActionJavaScriptError(getExceptionMessageLike(details))
    }
    return raw
  }

  private async focusNodeInjected(
    progress: ActionProgress,
    resolved: ResolvedRef,
    resetSelectionIfNotFocused: boolean
  ): Promise<string> {
    try {
      const raw = await this.callInjected(
        progress,
        resolved.runtime,
        INJECTED_FOCUS_NODE_DECLARATION,
        [{ objectId: resolved.objectId }, { value: resetSelectionIfNotFocused }],
        true,
        false
      )
      const value = remoteValue(raw)
      return typeof value === 'string' ? value : 'done'
    } catch (error) {
      if (isNonRetriableActionError(this.session, error)) throw error
      return 'error:notconnected'
    }
  }

  private async readCheckedState(
    progress: ActionProgress,
    resolved: ResolvedRef
  ): Promise<{ matches: boolean; isRadio: boolean }> {
    const raw = await this.callInjected(
      progress,
      resolved.runtime,
      INJECTED_ELEMENT_STATE_DECLARATION,
      [{ objectId: resolved.objectId }, { value: 'checked' }],
      true,
      false
    )
    const value = remoteValue(raw)
    if (
      value === 'error:notconnected' ||
      (typeof value === 'object' &&
        value !== null &&
        (value as { received?: unknown }).received === 'error:notconnected') ||
      typeof value !== 'object' ||
      value === null
    ) {
      throw new Error('Element is not attached to the DOM')
    }
    const record = value as { matches?: unknown; isRadio?: unknown }
    return { matches: record.matches === true, isRadio: record.isRadio === true }
  }

  private async setCheckedForElement(
    progress: ActionProgress,
    resolved: ResolvedRef,
    checked: boolean
  ): Promise<unknown> {
    const initial = await this.readCheckedState(progress, resolved)
    if (initial.matches === checked) return 'done'
    if (!checked && initial.isRadio) {
      throw new NonRecoverableDOMError(
        'Cannot uncheck radio button. Radio buttons can only be unchecked by selecting another radio button in the same group.'
      )
    }
    const clickResult = await this.retryPointerAction(
      progress,
      resolved,
      'click',
      true,
      async (p, point) => {
        await this.mouse.click(point.x, point.y, this.dispatchFor(p), {
          button: 'left',
          clickCount: 1
        })
      },
      { waitAfter: 'disabled' }
    )
    if (clickResult !== 'done') return clickResult
    const finalState = await this.readCheckedState(progress, resolved)
    if (finalState.matches !== checked) {
      throw new NonRecoverableDOMError('Clicking the checkbox did not change its state')
    }
    return 'done'
  }

  private async waitForTypeCheckedElement(
    ref: string,
    guard: WaitForGuard
  ): Promise<{
    frame: BrowserCdpFrame
    runtime: BrowserCdpFrameRuntime
    mainObjectId: string
  }> {
    const backoff = [20, 50, 100, 100, 500]
    const filtered = [...backoff]
    if (guard.totalMs > 0) {
      while (filtered.length > 0 && filtered[filtered.length - 1] > guard.totalMs / 5) {
        filtered.pop()
      }
    }
    const timeouts = [0, ...filtered]
    let timeoutIndex = 0
    for (;;) {
      const timeout = timeouts[Math.min(timeoutIndex, timeouts.length - 1)]
      timeoutIndex += 1
      try {
        if (timeout) await guard.wait(timeout)
        guard.checkAbort()
        guard.remaining()
        const routed = this.routeRefToFrame(ref)
        if (routed === null) continue
        const signal = guard.signalForGuard
        const runtime = await guard.race(
          this.session.ensureFrameWorldForCaller(routed.frame.frameId, {
            timeoutMs: guard.remaining(),
            ...(signal === undefined ? {} : { signal })
          })
        )
        const raw = await guard.send(
          'Runtime.callFunctionOn',
          {
            objectId: runtime.objectId,
            functionDeclaration: ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
            arguments: [{ value: routed.ref }],
            returnByValue: false,
            awaitPromise: false
          },
          runtime.sessionId
        )
        if (typeof raw === 'object' && raw !== null && 'exceptionDetails' in raw) {
          const details = (raw as { exceptionDetails?: ExceptionDetailsLike }).exceptionDetails
          throw new ActionJavaScriptError(getExceptionMessageLike(details))
        }
        const objectId = remoteObjectId(raw)
        if (objectId === undefined) continue
        try {
          const defaultContextId = await guard.race(
            this.session.waitForDefaultContext(routed.frame.frameId, {
              timeoutMs: guard.remaining(),
              ...(signal === undefined ? {} : { signal })
            })
          )
          const describeRaw = await guard.send('DOM.describeNode', { objectId }, runtime.sessionId)
          const describeNode =
            typeof describeRaw === 'object' && describeRaw !== null
              ? (describeRaw as { node?: { backendNodeId?: unknown } }).node
              : undefined
          const backendNodeId = describeNode?.backendNodeId
          if (typeof backendNodeId !== 'number') {
            throw new Error('Could not find object with given id')
          }
          const resolveRaw = await guard.send(
            'DOM.resolveNode',
            { backendNodeId, executionContextId: defaultContextId },
            runtime.sessionId
          )
          const mainObject =
            typeof resolveRaw === 'object' && resolveRaw !== null
              ? (resolveRaw as { object?: { objectId?: unknown } }).object
              : undefined
          if (typeof mainObject?.objectId !== 'string') {
            throw new Error('Could not find object with given id')
          }
          this.releaseObject(runtime, objectId, signal)
          return {
            frame: routed.frame,
            runtime,
            mainObjectId: mainObject.objectId
          }
        } catch (error) {
          this.releaseObject(runtime, objectId, signal)
          throw error
        }
      } catch (error) {
        if (isNonRetriableActionError(this.session, error)) throw error
      }
    }
  }

  private async tryResolveRef(progress: ActionProgress, ref: string): Promise<ResolvedRef | null> {
    const routed = this.routeRefToFrame(ref)
    if (routed === null) return null
    const runtime = await this.resolveRuntime(routed.frame.frameId, progress)
    const raw = await this.callInjected(
      progress,
      runtime,
      ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
      [{ value: routed.ref }],
      false,
      false
    )
    const objectId = remoteObjectId(raw)
    if (objectId === undefined) return null
    const previewRaw = await this.callInjected(
      progress,
      runtime,
      INJECTED_PREVIEW_NODE_DECLARATION,
      [{ objectId }],
      true,
      false
    )
    const previewValue = remoteValue(previewRaw)
    const preview = typeof previewValue === 'string' ? previewValue : String(previewValue ?? '')
    return { frame: routed.frame, runtime, objectId, preview }
  }

  private async isElementVisibleInjected(
    progress: ActionProgress,
    resolved: ResolvedRef
  ): Promise<boolean> {
    const raw = await this.callInjected(
      progress,
      resolved.runtime,
      INJECTED_IS_ELEMENT_VISIBLE_DECLARATION,
      [{ objectId: resolved.objectId }],
      true,
      false
    )
    return Boolean(remoteValue(raw))
  }

  private async waitForRefAttached(progress: ActionProgress, ref: string): Promise<ResolvedRef> {
    progress.log(`waiting for locator('aria-ref=${ref}')`)
    const backoff = [20, 50, 100, 100, 500]
    const filtered = [...backoff]
    if (progress.totalMs > 0) {
      while (filtered.length > 0 && filtered[filtered.length - 1] > progress.totalMs / 5) {
        filtered.pop()
      }
    }
    const timeouts = [0, ...filtered]
    let timeoutIndex = 0
    for (;;) {
      const timeout = timeouts[Math.min(timeoutIndex, timeouts.length - 1)]
      timeoutIndex += 1
      try {
        if (timeout) await progress.wait(timeout)
        progress.checkAbort()
        progress.remaining()
        const resolved = await this.tryResolveRef(progress, ref)
        if (resolved !== null) {
          const visible = await this.isElementVisibleInjected(progress, resolved)
          progress.log(formatLocatorResolvedLog(resolved.preview, true, visible))
          return resolved
        }
      } catch (error) {
        if (isNonRetriableActionError(this.session, error)) throw error
      }
    }
  }

  private async runLocatorAction(
    progress: ActionProgress,
    ref: string,
    action: (progress: ActionProgress, resolved: ResolvedRef) => Promise<unknown>
  ): Promise<unknown> {
    progress.log(`waiting for locator('aria-ref=${ref}')`)
    const backoff = [20, 50, 100, 100, 500]
    const filtered = [...backoff]
    if (progress.totalMs > 0) {
      while (filtered.length > 0 && filtered[filtered.length - 1] > progress.totalMs / 5) {
        filtered.pop()
      }
    }
    const timeouts = [0, ...filtered]
    let timeoutIndex = 0
    for (;;) {
      const timeout = timeouts[Math.min(timeoutIndex, timeouts.length - 1)]
      timeoutIndex += 1
      try {
        if (timeout) await progress.wait(timeout)
        progress.checkAbort()
        progress.remaining()
        const resolved = await this.tryResolveRef(progress, ref)
        if (resolved === null) continue
        progress.log(formatLocatorResolvedLog(resolved.preview))
        let result: unknown
        try {
          result = await action(progress, resolved)
        } finally {
          this.releaseObject(resolved.runtime, resolved.objectId, progress.signalForActions)
        }
        if (result === 'error:notconnected') {
          progress.log('element was detached from the DOM, retrying')
          continue
        }
        return result
      } catch (error) {
        if (isNonRetriableActionError(this.session, error)) throw error
      }
    }
  }

  private releaseObject(
    runtime: BrowserCdpFrameRuntime,
    objectId: string | undefined,
    signal?: AbortSignal
  ): void {
    if (objectId === undefined) return
    if (this.releasedHandles.has(objectId)) return
    if (signal?.aborted) return
    if (this.releasedHandles.size >= RELEASED_HANDLES_LIMIT) {
      const oldest = this.releasedHandles.values().next().value
      if (oldest !== undefined) this.releasedHandles.delete(oldest)
    }
    this.releasedHandles.add(objectId)
    void this.session
      .send(
        'Runtime.releaseObject',
        { objectId },
        {
          sessionId: runtime.sessionId,
          timeoutMs: null,
          ...(signal === undefined ? {} : { signal })
        }
      )
      .catch(() => {})
  }

  private async retryAction(
    progress: ActionProgress,
    actionName: string,
    action: (progress: ActionProgress, retry: number) => Promise<unknown>
  ): Promise<unknown> {
    let retry = 0
    const waitTime = [0, 20, 100, 100, 500]
    for (;;) {
      if (retry) {
        progress.log(`retrying ${actionName} action`)
        const timeout = waitTime[Math.min(retry - 1, waitTime.length - 1)]
        if (timeout) {
          progress.log(`  waiting ${timeout}ms`)
          await progress.wait(timeout)
        }
      } else {
        progress.log(`attempting ${actionName} action`)
      }
      progress.checkAbort()
      progress.remaining()
      const result = await action(progress, retry)
      retry += 1
      if (result === 'error:notvisible') {
        progress.log('  element is not visible')
        continue
      }
      if (result === 'error:notinviewport') {
        progress.log('  element is outside of the viewport')
        continue
      }
      if (result === 'error:optionsnotfound') {
        progress.log('  did not find some options')
        continue
      }
      if (result === 'error:optionnotenabled') {
        progress.log('  option being selected is not enabled')
        continue
      }
      if (isHitTargetDescription(result)) {
        progress.log(`  ${result.hitTargetDescription} intercepts pointer events`)
        continue
      }
      if (isMissingState(result)) {
        progress.log(`  element is not ${result.missingState}`)
        continue
      }
      return result
    }
  }

  private async retryPointerAction(
    progress: ActionProgress,
    resolved: ResolvedRef,
    actionName: string,
    waitForEnabled: boolean,
    action: (progress: ActionProgress, point: Point) => Promise<void>,
    options: PointerActionOptions
  ): Promise<unknown> {
    return this.retryAction(progress, actionName, async (inner, retry) => {
      const scrollOptions: Array<Record<string, unknown> | undefined> = [
        undefined,
        { block: 'end', inline: 'end' },
        { block: 'center', inline: 'center' },
        { block: 'start', inline: 'start' }
      ]
      const forceScrollOptions = scrollOptions[retry % scrollOptions.length]
      return this.performPointerActionForElement(
        inner,
        resolved,
        actionName,
        waitForEnabled,
        action,
        forceScrollOptions,
        options
      )
    })
  }

  private async performPointerActionForElement(
    progress: ActionProgress,
    resolved: ResolvedRef,
    actionName: string,
    waitForEnabled: boolean,
    action: (progress: ActionProgress, point: Point) => Promise<void>,
    forceScrollOptions: Record<string, unknown> | undefined,
    options: PointerActionOptions
  ): Promise<unknown> {
    const doScrollIntoView = async (inner: ActionProgress): Promise<string> => {
      if (options.scroll === 'none') return 'done'
      if (forceScrollOptions !== undefined) {
        try {
          const raw = await this.callInjected(
            inner,
            resolved.runtime,
            INJECTED_FORCE_SCROLL_INTO_VIEW_DECLARATION,
            [{ objectId: resolved.objectId }, { value: forceScrollOptions }],
            true,
            false
          )
          const value = remoteValue(raw)
          return typeof value === 'string' ? value : 'done'
        } catch (error) {
          if (isCancellation(this.session, error)) throw error
          return 'error:notconnected'
        }
      }
      return this.scrollRectIntoViewIfNeeded(
        inner,
        resolved.runtime,
        resolved.objectId,
        options.position === undefined
          ? undefined
          : { x: options.position.x, y: options.position.y, width: 0, height: 0 }
      )
    }

    const frame = resolved.frame
    if (frame.parentFrameId !== null) {
      try {
        await doScrollIntoView(progress)
      } catch (error) {
        if (isCancellation(this.session, error)) throw error
      }
    }

    if (options.force !== true) {
      const states = waitForEnabled ? ['visible', 'enabled', 'stable'] : ['visible', 'stable']
      progress.log(`  waiting for element to be ${waitForEnabledLog(waitForEnabled)}`)
      const result = await this.checkElementStates(
        resolved.runtime,
        resolved.objectId,
        states,
        progress
      )
      if (result !== undefined) return result
      progress.log(`  element is ${waitForEnabledLog(waitForEnabled)}`)
    }

    progress.log('  scrolling into view if needed')
    const scrolled = await doScrollIntoView(progress)
    if (scrolled !== 'done') return scrolled
    progress.log('  done scrolling')

    const maybeResult =
      options.position !== undefined
        ? await this.offsetPoint(progress, resolved, options.position)
        : await this.clickablePoint(progress, resolved)
    if (typeof maybeResult === 'string') return maybeResult
    const point = roundPoint(maybeResult.point)

    let hitTargetHandle: string | undefined
    if (options.force === true) {
      progress.log('  forcing action')
    } else {
      const frameCheckResult = await this.checkFrameIsHitTarget(progress, frame, point)
      if (frameCheckResult === 'error:notconnected' || isHitTargetDescription(frameCheckResult)) {
        return frameCheckResult
      }
      const hitPoint = (frameCheckResult as { framePoint: Point | undefined }).framePoint
      const actionType =
        actionName === 'move and up'
          ? 'drag'
          : actionName === 'hover' || actionName === 'tap'
            ? actionName
            : 'mouse'
      const setup = await this.setupHitTargetInterceptor(
        progress,
        resolved,
        actionType,
        hitPoint,
        options.trial === true
      )
      if (setup === 'error:notconnected' || isHitTargetDescription(setup)) return setup
      hitTargetHandle = setup.objectId
    }

    let actionResult: unknown
    try {
      actionResult = await this.runWithNavigationSignals(
        progress,
        options.waitAfter === true,
        async (inner) => {
          let restoreModifiers: string[] | undefined
          if (options.modifiers !== undefined) {
            restoreModifiers = await this.keyboard.ensureModifiers(
              options.modifiers,
              this.dispatchFor(inner)
            )
          }
          inner.log(`  performing ${actionName} action`)
          await action(inner, point)
          if (restoreModifiers !== undefined) {
            await this.keyboard.ensureModifiers(restoreModifiers, this.dispatchFor(inner))
          }
          if (hitTargetHandle !== undefined) {
            const stopPromise = this.stopHitTargetInterceptorWithStalling(
              inner,
              resolved,
              hitTargetHandle
            )
            if (options.waitAfter !== false) {
              const stopResult = await inner.race(stopPromise)
              if (stopResult !== 'done') return stopResult
            } else {
              void stopPromise.catch(() => {})
            }
          }
          inner.log(`  ${actionName} action done`)
          inner.log('  waiting for scheduled navigations to finish')
          return 'done'
        }
      )
    } finally {
      if (hitTargetHandle !== undefined && !progress.signalForActions?.aborted) {
        // Playwright coreBundle 19945: fire-and-forget stop then dispose.
        void this.rawStopHitTargetInterceptor(resolved, hitTargetHandle)
          .catch(() => {})
          .then(() => {
            this.releaseObject(resolved.runtime, hitTargetHandle, progress.signalForActions)
          })
      }
    }
    if (actionResult !== 'done') return actionResult
    progress.log('  navigations have finished')
    return 'done'
  }

  private async runWithNavigationSignals(
    progress: ActionProgress,
    waitAfter: boolean,
    action: (progress: ActionProgress) => Promise<unknown>
  ): Promise<unknown> {
    if (!waitAfter) return action(progress)
    const mainFrameId = this.session.mainFrameId
    if (mainFrameId === undefined) throw new PageClosedError('the tab was closed')
    const barrier = this.session.createSignalBarrier(mainFrameId, (url) => {
      progress.log(`  navigated to "${url}"`)
    })
    try {
      const result = await action(progress)
      try {
        await progress.send('Page.enable', {})
      } catch (error) {
        if (isNonRetriableActionError(this.session, error)) throw error
      }
      await progress.race(barrier.wait())
      await makeWaitForNextTask()
      return result
    } finally {
      barrier.dispose()
    }
  }

  private async checkElementStates(
    runtime: BrowserCdpFrameRuntime,
    elementObjectId: string,
    states: readonly string[],
    progress: ActionProgress
  ): Promise<undefined | 'error:notconnected' | { missingState: string }> {
    try {
      const raw = await this.callInjected(
        progress,
        runtime,
        INJECTED_CHECK_ELEMENT_STATES_DECLARATION,
        [{ objectId: elementObjectId }, { value: states }],
        true,
        true
      )
      const value = remoteValue(raw)
      if (value === undefined) return undefined
      if (value === 'error:notconnected') return 'error:notconnected'
      if (isMissingState(value)) return value
      return undefined
    } catch (error) {
      if (isNonRetriableActionError(this.session, error)) throw error
      return 'error:notconnected'
    }
  }

  private async setupHitTargetInterceptor(
    progress: ActionProgress,
    resolved: ResolvedRef,
    actionType: string,
    hitPoint: Point | undefined,
    blockAllEvents: boolean
  ): Promise<'error:notconnected' | { hitTargetDescription: string } | { objectId: string }> {
    try {
      const raw = await this.callInjected(
        progress,
        resolved.runtime,
        INJECTED_SETUP_HIT_TARGET_DECLARATION,
        [
          { objectId: resolved.objectId },
          { value: actionType },
          hitPoint === undefined ? {} : { value: hitPoint },
          { value: blockAllEvents }
        ],
        false,
        false
      )
      const objectId = remoteObjectId(raw)
      if (objectId !== undefined) return { objectId }
      const value = remoteValue(raw)
      if (value === 'error:notconnected') return 'error:notconnected'
      return { hitTargetDescription: String(value) }
    } catch (error) {
      if (isNonRetriableActionError(this.session, error)) throw error
      return 'error:notconnected'
    }
  }

  private rawStopHitTargetInterceptor(
    resolved: ResolvedRef,
    handleObjectId: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.releasedHandles.has(handleObjectId)) {
      return Promise.reject(new Error('JSHandle is disposed!'))
    }
    return this.session.send(
      'Runtime.callFunctionOn',
      {
        objectId: handleObjectId,
        functionDeclaration: INJECTED_STOP_HIT_TARGET_DECLARATION,
        arguments: [],
        returnByValue: true,
        awaitPromise: false
      },
      {
        sessionId: resolved.runtime.sessionId,
        timeoutMs: null,
        ...(signal === undefined ? {} : { signal })
      }
    )
  }

  private parseStopResult(raw: unknown): 'done' | { hitTargetDescription: string } | string {
    if (typeof raw === 'object' && raw !== null && 'exceptionDetails' in raw) {
      const details = (raw as { exceptionDetails?: ExceptionDetailsLike }).exceptionDetails
      throw new ActionJavaScriptError(getExceptionMessageLike(details))
    }
    const value = remoteValue(raw)
    if (value === undefined || value === 'done') return 'done'
    if (isHitTargetDescription(value)) return value
    return String(value)
  }

  /**
   * Playwright coreBundle 19926-19944: stop() races against evaluation-stalling events and
   * ignores evaluate errors (turning them into "done"); the outer progress.race enforces
   * timeout/abort. Disposing the handle is fire-and-forget.
   */
  private stopHitTargetInterceptorWithStalling(
    progress: ActionProgress,
    resolved: ResolvedRef,
    handleObjectId: string
  ): Promise<'done' | { hitTargetDescription: string } | string> {
    const operation = (): Promise<unknown> =>
      this.rawStopHitTargetInterceptor(resolved, handleObjectId, progress.signalForActions)
    return this.session
      .raceAgainstEvaluationStallingEvents(resolved.frame.frameId, operation, {
        ...(progress.signalForActions === undefined ? {} : { signal: progress.signalForActions })
      })
      .then((raw) => this.parseStopResult(raw))
      .catch((error: unknown) => {
        if (progress.signalForActions?.aborted) throw error
        return 'done' as const
      })
      .finally(() => {
        this.releaseObject(resolved.runtime, handleObjectId, progress.signalForActions)
      })
  }

  private async clickablePoint(
    progress: ActionProgress,
    resolved: ResolvedRef
  ): Promise<PointResult | 'error:notvisible' | 'error:notinviewport' | 'error:notconnected'> {
    const contentQuadsPromise = this.getContentQuads(
      progress,
      resolved.runtime,
      resolved.objectId,
      resolved.frame
    )
    const viewportPromise = this.getViewportSize(progress)
    const [quads, metrics] = await Promise.all([contentQuadsPromise, viewportPromise])
    if (quads === 'error:notconnected') return quads
    if (quads === null || quads.length === 0) return 'error:notvisible'
    const intersectQuadWithViewport = (quad: readonly Point[]): Point[] =>
      quad.map((point) => ({
        x: Math.min(Math.max(point.x, 0), metrics.width),
        y: Math.min(Math.max(point.y, 0), metrics.height)
      }))
    const computeQuadArea = (quad: readonly Point[]): number => {
      let area = 0
      for (let index = 0; index < quad.length; index += 1) {
        const p1 = quad[index]
        const p2 = quad[(index + 1) % quad.length]
        area += (p1.x * p2.y - p2.x * p1.y) / 2
      }
      return Math.abs(area)
    }
    const filtered = quads
      .map((quad) => intersectQuadWithViewport(quad))
      .filter((quad) => computeQuadArea(quad) > 0.99)
    if (filtered.length === 0) return 'error:notinviewport'
    const quad = filtered[0]
    const box = quadToRect(quad)
    return { point: quadMiddlePoint(quad), box }
  }

  private async offsetPoint(
    progress: ActionProgress,
    resolved: ResolvedRef,
    offset: Point
  ): Promise<PointResult | 'error:notvisible' | 'error:notconnected'> {
    const boxPromise = this.getBoundingBox(
      progress,
      resolved.objectId,
      resolved.runtime,
      resolved.frame
    )
    const borderPromise = this.getElementBorderWidth(
      progress,
      resolved.runtime,
      resolved.objectId
    ).catch(() => undefined)
    const [box, border] = await Promise.all([boxPromise, borderPromise])
    if (!box || !border) return 'error:notvisible'
    if (border === 'error:notconnected') return border
    return {
      point: {
        x: box.x + border.left + offset.x,
        y: box.y + border.top + offset.y
      },
      box
    }
  }

  private async getElementBorderWidth(
    progress: ActionProgress,
    runtime: BrowserCdpFrameRuntime,
    elementObjectId: string
  ): Promise<{ left: number; top: number } | 'error:notconnected'> {
    const raw = await this.callInjected(
      progress,
      runtime,
      INJECTED_ELEMENT_BORDER_WIDTH_DECLARATION,
      [{ objectId: elementObjectId }],
      true,
      false
    )
    const value = remoteValue(raw)
    if (value === 'error:notconnected') return value
    if (typeof value !== 'object' || value === null) return { left: 0, top: 0 }
    const record = value as { left?: unknown; top?: unknown }
    return {
      left: typeof record.left === 'number' ? record.left : 0,
      top: typeof record.top === 'number' ? record.top : 0
    }
  }

  private async getViewportSize(
    progress: ActionProgress
  ): Promise<{ width: number; height: number }> {
    const mainId = this.session.mainFrameId
    if (mainId === undefined) throw new PageClosedError('the tab was closed')
    const runtime = await this.resolveRuntime(mainId, progress)
    const raw = await this.callInjected(
      progress,
      runtime,
      INJECTED_VIEWPORT_SIZE_DECLARATION,
      [],
      true,
      false
    )
    const value = remoteValue(raw)
    if (typeof value !== 'object' || value === null) {
      throw new DriverError('the call failed')
    }
    const record = value as { width?: unknown; height?: unknown }
    if (typeof record.width !== 'number' || typeof record.height !== 'number') {
      throw new DriverError('the call failed')
    }
    return { width: record.width, height: record.height }
  }

  private async getContentQuads(
    progress: ActionProgress,
    runtime: BrowserCdpFrameRuntime,
    elementObjectId: string,
    frame: BrowserCdpFrame
  ): Promise<Quad[] | 'error:notconnected' | null> {
    const raw = await this.sendMayFail(
      progress,
      'DOM.getContentQuads',
      { objectId: elementObjectId },
      runtime.sessionId
    )
    if (raw === null) return null
    if (
      typeof raw !== 'object' ||
      !('quads' in raw) ||
      !Array.isArray((raw as { quads?: unknown }).quads)
    ) {
      return null
    }
    const position = await this.framePosition(progress, frame)
    if (position === null) return null
    const quads = (raw as { quads: number[][] }).quads
    return quads.map((quad) => [
      { x: quad[0] + position.x, y: quad[1] + position.y },
      { x: quad[2] + position.x, y: quad[3] + position.y },
      { x: quad[4] + position.x, y: quad[5] + position.y },
      { x: quad[6] + position.x, y: quad[7] + position.y }
    ])
  }

  private async getBoundingBox(
    progress: ActionProgress,
    objectId: string,
    runtime: BrowserCdpFrameRuntime,
    frame: BrowserCdpFrame
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const raw = await this.sendMayFail(progress, 'DOM.getBoxModel', { objectId }, runtime.sessionId)
    if (raw === null) return null
    if (typeof raw !== 'object' || !('model' in raw)) return null
    const model = (raw as { model?: { border?: unknown } }).model
    const quad = model?.border
    if (
      !Array.isArray(quad) ||
      quad.length < 8 ||
      quad.some((value) => typeof value !== 'number')
    ) {
      return null
    }
    const x = Math.min(quad[0], quad[2], quad[4], quad[6])
    const y = Math.min(quad[1], quad[3], quad[5], quad[7])
    const width = Math.max(quad[0], quad[2], quad[4], quad[6]) - x
    const height = Math.max(quad[1], quad[3], quad[5], quad[7]) - y
    const position = await this.framePosition(progress, frame)
    if (position === null) return null
    return { x: x + position.x, y: y + position.y, width, height }
  }

  private sessionRootFrameFor(frame: BrowserCdpFrame): BrowserCdpFrame | null {
    // coreBundle crPage _framePosition uses frameManager.frame(this._targetId): the target/session
    // root, not the queried frame. Same-process iframes share the top session (offset 0);
    // only OOPIF session roots contribute the owner element's box, recursively per session.
    if (frame.sessionId === undefined) {
      const mainId = this.session.mainFrameId
      return mainId === undefined ? null : (this.session.getFrame(mainId) ?? null)
    }
    if (frame.sessionRoot) return frame
    return (
      this.session
        .framesInOrder()
        .find((candidate) => candidate.sessionId === frame.sessionId && candidate.sessionRoot) ??
      null
    )
  }

  private async framePosition(
    progress: ActionProgress,
    frame: BrowserCdpFrame
  ): Promise<{ x: number; y: number } | null> {
    const sessionRoot = this.sessionRootFrameFor(frame)
    if (sessionRoot === null) return null
    if (sessionRoot.parentFrameId === null) return { x: 0, y: 0 }
    const parent = this.session.getFrame(sessionRoot.parentFrameId)
    if (parent === undefined) return null
    const owner = await this.getFrameOwnerElement(progress, sessionRoot, parent)
    if (owner === null) return null
    const box = await this.getBoundingBox(progress, owner.objectId, owner.runtime, parent)
    if (box === null) return null
    return { x: box.x, y: box.y }
  }

  private async getFrameOwnerElement(
    progress: ActionProgress,
    frame: BrowserCdpFrame,
    parentFrame: BrowserCdpFrame
  ): Promise<FrameOwnerElement | null> {
    const parentRuntime = await this.resolveRuntime(parentFrame.frameId, progress)
    let ownerRaw: unknown
    try {
      ownerRaw = await progress.send(
        'DOM.getFrameOwner',
        { frameId: frame.frameId },
        parentRuntime.sessionId
      )
    } catch (error) {
      if (isNonRetriableActionError(this.session, error)) throw error
      return null
    }
    if (typeof ownerRaw !== 'object' || ownerRaw === null) return null
    const backendNodeId = (ownerRaw as { backendNodeId?: unknown }).backendNodeId
    if (typeof backendNodeId !== 'number') return null
    let resolvedRaw: unknown
    try {
      resolvedRaw = await progress.send(
        'DOM.resolveNode',
        { backendNodeId, executionContextId: parentRuntime.executionContextId },
        parentRuntime.sessionId
      )
    } catch (error) {
      if (isNonRetriableActionError(this.session, error)) throw error
      return null
    }
    if (typeof resolvedRaw !== 'object' || resolvedRaw === null) return null
    const object = (resolvedRaw as { object?: { objectId?: unknown; subtype?: unknown } }).object
    if (object === undefined || object.subtype === 'null' || typeof object.objectId !== 'string') {
      return null
    }
    return { runtime: parentRuntime, objectId: object.objectId }
  }

  private async checkFrameIsHitTarget(
    progress: ActionProgress,
    frame: BrowserCdpFrame,
    point: Point
  ): Promise<
    'error:notconnected' | { hitTargetDescription: string } | { framePoint: Point | undefined }
  > {
    let current = frame
    const data: Array<{
      frame: BrowserCdpFrame
      frameElement: FrameOwnerElement | null
      pointInFrame: Point
    }> = []
    while (current.parentFrameId !== null) {
      const parent = this.session.getFrame(current.parentFrameId)
      if (parent === undefined) return 'error:notconnected'
      const owner = await this.getFrameOwnerElement(progress, current, parent)
      if (owner === null) return 'error:notconnected'
      const box = await this.getBoundingBox(progress, owner.objectId, owner.runtime, parent)
      if (box === null) return 'error:notconnected'
      let style: unknown
      try {
        const raw = await this.callInjected(
          progress,
          owner.runtime,
          INJECTED_DESCRIBE_IFRAME_STYLE_DECLARATION,
          [{ objectId: owner.objectId }],
          true,
          false
        )
        style = remoteValue(raw)
      } catch (error) {
        if (isNonRetriableActionError(this.session, error)) throw error
        style = 'error:notconnected'
      }
      if (style === 'error:notconnected') return 'error:notconnected'
      if (style === 'transformed') return { framePoint: undefined }
      if (typeof style !== 'object' || style === null) return 'error:notconnected'
      const record = style as { left?: unknown; top?: unknown }
      if (typeof record.left !== 'number' || typeof record.top !== 'number') {
        return 'error:notconnected'
      }
      const pointInFrame = {
        x: point.x - box.x - record.left,
        y: point.y - box.y - record.top
      }
      data.push({ frame: current, frameElement: owner, pointInFrame })
      current = parent
    }
    data.push({ frame: current, frameElement: null, pointInFrame: point })
    for (let index = data.length - 1; index > 0; index -= 1) {
      const element = data[index - 1].frameElement
      if (element === null) return 'error:notconnected'
      const point2 = data[index].pointInFrame
      const raw = await this.callInjected(
        progress,
        element.runtime,
        INJECTED_EXPECT_HIT_TARGET_DECLARATION,
        [{ objectId: element.objectId }, { value: point2 }],
        true,
        false
      )
      const hitTargetResult = remoteValue(raw)
      if (hitTargetResult !== 'done') {
        return isHitTargetDescription(hitTargetResult)
          ? hitTargetResult
          : { hitTargetDescription: String(hitTargetResult) }
      }
    }
    return { framePoint: data[0].pointInFrame }
  }

  private async scrollRectIntoViewIfNeeded(
    progress: ActionProgress,
    runtime: BrowserCdpFrameRuntime,
    elementObjectId: string,
    rect: { x: number; y: number; width: number; height: number } | undefined
  ): Promise<'done' | 'error:notvisible' | 'error:notconnected'> {
    try {
      const params: Record<string, unknown> =
        rect === undefined ? { objectId: elementObjectId } : { objectId: elementObjectId, rect }
      await progress.send('DOM.scrollIntoViewIfNeeded', params, runtime.sessionId)
      return 'done'
    } catch (error) {
      if (isCancellation(this.session, error)) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('Node does not have a layout object')) return 'error:notvisible'
      if (message.includes('Node is detached from document')) return 'error:notconnected'
      throw error
    }
  }

  private async sendMayFail(
    progress: ActionProgress,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): Promise<unknown | null> {
    try {
      return await progress.send(method, params, sessionId)
    } catch (error) {
      if (isNonRetriableActionError(this.session, error)) throw error
      return null
    }
  }
}

class BrowserCdpDragManager {
  private dragState: Record<string, unknown> | null = null

  constructor(private readonly session: BrowserCdpSession) {}

  isDragging(): boolean {
    return this.dragState !== null
  }

  private remainingFor(dispatch: InputDispatch): number {
    const deadline = dispatch.deadlineMs
    if (deadline === undefined || deadline === null) return 5000
    return Math.max(1, deadline - this.session.now())
  }

  private async cleanupFrames(timeoutMs: number): Promise<boolean[]> {
    const frames = this.session.framesInOrder()
    return await Promise.all(
      frames.map(async (frame) => {
        const runtime = this.session.existingIsolatedWorldRuntimeForFrame(frame.frameId)
        if (runtime === null) return false
        const raw = await this.session
          .send(
            'Runtime.callFunctionOn',
            {
              objectId: runtime.objectId,
              functionDeclaration: CLEANUP_DRAG_LISTENERS_DECLARATION,
              arguments: [],
              returnByValue: true,
              awaitPromise: true
            },
            { sessionId: runtime.sessionId, timeoutMs: Math.max(1, timeoutMs) }
          )
          .catch(() => undefined)
        return remoteValue(raw) === true
      })
    )
  }

  private async disableInterceptBounded(timeoutMs: number): Promise<void> {
    if (this.session.isDisposed) return
    await this.session
      .send('Input.setInterceptDrags', { enabled: false }, { timeoutMs: Math.max(1, timeoutMs) })
      .catch(() => {})
  }

  private async waitForDragOrCancel(
    dragPromise: Promise<void>,
    dispatch: InputDispatch
  ): Promise<void> {
    const waits: Promise<unknown>[] = [dragPromise]
    const disposeWait = this.session.waitForDisposed()
    waits.push(disposeWait.promise)
    const signal = dispatch.signal
    let abortListener: (() => void) | undefined
    if (signal !== undefined) {
      if (signal.aborted) waits.push(Promise.resolve())
      else {
        waits.push(
          new Promise<void>((resolve) => {
            abortListener = () => resolve()
            signal.addEventListener('abort', abortListener, { once: true })
          })
        )
      }
    }
    const sleepAbort = new AbortController()
    const deadline = dispatch.deadlineMs
    if (deadline !== undefined && deadline !== null) {
      const remaining = deadline - this.session.now()
      if (remaining <= 0) waits.push(Promise.resolve())
      else {
        waits.push(
          this.session.sleep(remaining, { signal: sleepAbort.signal }).catch(() => undefined)
        )
      }
    }
    try {
      await Promise.race(waits)
    } finally {
      disposeWait.cancel()
      if (signal !== undefined && abortListener !== undefined) {
        signal.removeEventListener('abort', abortListener)
      }
      sleepAbort.abort()
    }
  }

  async interceptDragCausedByMove(
    dispatch: InputDispatch,
    x: number,
    y: number,
    button: string,
    _buttons: ReadonlySet<string>,
    modifiers: ReadonlySet<string>,
    moveCallback: () => Promise<void>
  ): Promise<void> {
    if (this.dragState !== null) {
      await dispatch('Input.dispatchDragEvent', {
        type: 'dragOver',
        x,
        y,
        data: this.dragState,
        modifiers: toModifiersMask(modifiers)
      })
      return
    }
    if (button !== 'left') return await moveCallback()
    let dragEvent: { data: unknown } | null = null
    let resolveDrag!: () => void
    const dragPromise = new Promise<void>((resolve) => {
      resolveDrag = resolve
    })
    const off = this.session.onEvent('Input.dragIntercepted', (params) => {
      if (params.data !== undefined) {
        dragEvent = { data: params.data }
        resolveDrag()
      }
    })
    let expectingDrag = false
    let failed = false
    let failure: unknown
    try {
      await dispatch('Input.setInterceptDrags', { enabled: true })
      for (const frame of this.session.framesInOrder()) {
        const runtime = this.session.existingIsolatedWorldRuntimeForFrame(frame.frameId)
        if (runtime === null) continue
        try {
          await dispatch(
            'Runtime.callFunctionOn',
            {
              objectId: runtime.objectId,
              functionDeclaration: SETUP_DRAG_LISTENERS_DECLARATION,
              arguments: [],
              returnByValue: true,
              awaitPromise: false
            },
            runtime.sessionId
          )
        } catch {
          /* safe non-stalling evaluation ignores per-frame errors */
        }
      }
      await moveCallback()
    } catch (error) {
      failed = true
      failure = error
    }
    if (failed) {
      const cleanupDeadline = this.session.now() + 5000
      await this.disableInterceptBounded(5000)
      const remaining = Math.max(1, cleanupDeadline - this.session.now())
      void this.cleanupFrames(remaining)
      off()
      throw failure
    }
    try {
      const results = await this.cleanupFrames(this.remainingFor(dispatch))
      if (results.some((value) => value)) expectingDrag = true
    } catch {
      /* best effort */
    }
    await this.disableInterceptBounded(this.remainingFor(dispatch))
    if (expectingDrag) {
      if (dragEvent === null) await this.waitForDragOrCancel(dragPromise, dispatch)
      const event = dragEvent as { data: unknown } | null
      if (event !== null) {
        this.dragState = event.data as Record<string, unknown>
        await dispatch('Input.dispatchDragEvent', {
          type: 'dragEnter',
          x,
          y,
          data: this.dragState,
          modifiers: toModifiersMask(modifiers)
        })
      }
    }
    off()
  }

  async drop(
    dispatch: InputDispatch,
    x: number,
    y: number,
    modifiers: ReadonlySet<string>
  ): Promise<void> {
    if (this.dragState === null) return
    await dispatch('Input.dispatchDragEvent', {
      type: 'drop',
      x,
      y,
      data: this.dragState,
      modifiers: toModifiersMask(modifiers)
    })
    this.dragState = null
  }
}
