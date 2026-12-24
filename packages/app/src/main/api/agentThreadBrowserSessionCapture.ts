/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/capture.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-4: port of KT v2.2.7 session/capture.py (complete; json_text uses B3g PyValue).
 * Installed on BrowserSession.prototype.
 */
import { ActionSpecError, BrowserTimeoutError, pyIsInstance } from './agentThreadBrowserErrors'
import { pyFormatG } from './agentThreadBrowserActions'
import { imageSize, mimeType } from './agentThreadBrowserImages'
import { originOf } from './agentThreadBrowserObserve'
import { jsonText } from './agentThreadBrowserPyValue'
import { joinSections } from './agentThreadBrowserResults'
import { pyStripText } from './agentThreadBrowserSecrets'
import {
  EVAL_MAX_CHARS,
  FULL_PAGE_MAX_HEIGHT,
  JPEG_QUALITIES,
  type BrowserResult,
  type Op
} from './agentThreadBrowserSessionTypes'
import { BrowserResult as Result } from './agentThreadBrowserSessionTypes'
import type { Tab } from './agentThreadBrowserTabs'
import type { BrowserSession } from './agentThreadBrowserSession'
import { ActionFailedError } from './agentThreadBrowserErrors'
import { cpLen, cpSlice } from './agentThreadBrowserSnapshot'

export { jsonText }

export function cutEvalBody(body: string): string {
  const length = cpLen(body)
  if (length <= EVAL_MAX_CHARS) return body
  const cut = length - EVAL_MAX_CHARS
  return cpSlice(body, 0, EVAL_MAX_CHARS) + `\n… ${cut} more characters cut`
}

export function requireExpression(expression: unknown): asserts expression is string {
  if (typeof expression !== 'string' || !pyStripText(expression))
    throw new ActionSpecError('expression must be non-empty JavaScript')
}

export type ScreenshotOptions = {
  ref?: string | null
  fullPage?: boolean
  maxBytes?: number | null
  maxHeight?: number
  tabId?: string | null
  signal?: AbortSignal
}
export type EvaluateOptions = {
  ref?: string | null
  tabId?: string | null
  signal?: AbortSignal
}

export interface SessionCaptureApi {
  _ref_problem(
    tab: Tab,
    op: Op,
    ref: string | null,
    what: string,
    signal?: AbortSignal
  ): Promise<BrowserResult | null>
  screenshot(options?: ScreenshotOptions): Promise<BrowserResult>
  evaluate(expression: string, options?: EvaluateOptions): Promise<BrowserResult>
}

export function installSessionCapture(proto: BrowserSession): void {
  proto._ref_problem = async function (
    this: BrowserSession,
    tab: Tab,
    op: Op,
    ref: string | null,
    what: string,
    signal?: AbortSignal
  ): Promise<BrowserResult | null> {
    if (ref === null) return null
    try {
      await this._check_ref(tab, ref, await this._fresh_refs(tab, signal), signal)
    } catch (error) {
      if (pyIsInstance(error, 'ActionFailedError') || pyIsInstance(error, 'PageNavigatingError')) {
        const detail =
          typeof error === 'object' &&
          error !== null &&
          'detail' in error &&
          typeof error.detail === 'string'
            ? error.detail
            : ''
        return this._error_result(tab, op, `${what}: ${String(error)}`, detail)
      }
      throw error
    }
    return null
  }

  proto.screenshot = async function (
    this: BrowserSession,
    options: ScreenshotOptions = {}
  ): Promise<BrowserResult> {
    const {
      ref = null,
      fullPage = false,
      maxBytes = null,
      maxHeight = FULL_PAGE_MAX_HEIGHT,
      tabId = null,
      signal
    } = options
    if (ref !== null && fullPage)
      throw new ActionSpecError('give either ref or full_page, not both')
    return await this.operation({ signal }, async (op: Op) => {
      if (this.dialogs.pending !== null) return this._pending_result(op)
      const tab: Tab = this.tabs.get(tabId)
      op.tab = tab
      const problem = await this._ref_problem(tab, op, ref, 'Screenshot not taken', signal)
      if (problem !== null) return problem
      const timeout: number = this.options.actionTimeoutS
      const attempts: Array<[string, number | null]> = [
        ['png', null],
        ...JPEG_QUALITIES.map((q) => ['jpeg', q] as [string, number])
      ]
      let data: Uint8Array = new Uint8Array()
      for (const [imageType, quality] of attempts) {
        data = await this._call(
          tab,
          (sig) =>
            tab.page.screenshot({
              ref,
              fullPage,
              maxHeight,
              imageType,
              quality,
              timeout,
              signal: sig
            }),
          timeout,
          'taking the screenshot',
          signal
        )
        if (maxBytes === null || data.length <= maxBytes) break
      }
      let [width, height] = imageSize(data) ?? [0, 0]
      if ((ref !== null || fullPage) && height >= maxHeight) {
        const what = fullPage ? 'page' : 'element'
        op.notes.unshift(`The image shows at most the top ${maxHeight} px of the ${what}.`)
      }
      let size = `${width}x${height} CSS px`
      if (maxBytes !== null && data.length > maxBytes) {
        const resized = await this.cpuOffload.downscale(data, maxBytes, { signal })
        if (resized === null) {
          const line =
            `Screenshot not returned: even downscaled it stays over the ` +
            `${maxBytes}-byte budget; screenshot one element (ref) or ` +
            'the viewport instead.'
          return this._error_result(tab, op, line, '')
        }
        data = resized
        const cssWidth = width
        ;[width, height] = imageSize(data) ?? [0, 0]
        size =
          `${width}x${height} px, downscaled from ${size} to fit the ` +
          `${maxBytes}-byte budget (multiply image coordinates by ` +
          `${pyFormatG(cssWidth / Math.max(width, 1), 3)} for CSS px)`
      }
      const mime = mimeType(data)
      const line = `Screenshot: ${size}, ${mime}, ${data.length} bytes`
      const text = joinSections(this._header(tab, tab.page.url), line, this._notes(op, null))
      const meta = this._meta(tab, null, { width, height })
      return new Result(this._redact(text, tab), meta, { image: data, mimeType: mime })
    })
  }

  proto.evaluate = async function (
    this: BrowserSession,
    expression: string,
    options: EvaluateOptions = {}
  ): Promise<BrowserResult> {
    const { ref = null, tabId = null, signal } = options
    requireExpression(expression)
    return await this.operation({ signal }, async (op: Op) => {
      if (this.dialogs.pending !== null) return this._pending_result(op)
      const tab: Tab = this.tabs.get(tabId)
      op.tab = tab
      const problem = await this._ref_problem(tab, op, ref, 'Script not run', signal)
      if (problem !== null) return problem
      const timeout: number = this.options.actionTimeoutS
      let failed = false
      let body: string
      try {
        const value = await this._call(
          tab,
          (sig) => tab.page.evaluate(expression, null, { ref, timeout, signal: sig }),
          timeout,
          'the script',
          signal
        )
        body = jsonText(value)
      } catch (error) {
        if (pyIsInstance(error, 'TimeoutError')) {
          throw new BrowserTimeoutError(`the script did not finish within ${pyFormatG(timeout)} s`)
        }
        if (
          pyIsInstance(error, 'DriverDisconnectedError') ||
          pyIsInstance(error, 'PageClosedError')
        )
          throw error
        if (pyIsInstance(error, 'DriverError')) {
          failed = true
          const detail = (error as { detail?: string }).detail || String(error)
          body = `The script threw: ${this._detail(detail, tab)}`
        } else throw error
      }
      body = this._redact(body, tab)
      body = cutEvalBody(body)
      const url = tab.page.url
      const text = joinSections(
        this._header(tab, url),
        this._wrap(body, tab, originOf(url), url),
        this._notes(op, null)
      )
      const meta = this._meta(tab, null)
      return new Result(this._redact(text, tab), meta, { isError: failed })
    })
  }
}
