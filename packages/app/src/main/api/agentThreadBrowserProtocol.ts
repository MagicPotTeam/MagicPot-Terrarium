/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/protocol.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * The driver protocol: everything `BrowserSession` (B5 CDP backend) needs from a browser. Refs
 * are Playwright AI-snapshot refs (`e12`, `f1e3`). Every `timeout` is in seconds and bounds the
 * driver's own wait; the session adds an outer bound. Failures are the `Driver*` errors from
 * `agentThreadBrowserErrors.ts`. This module holds only types, interfaces, factories and
 * constants; the snake_case -> camelCase mapping and option-object folding are recorded in
 * `RV/report-B3d.md`.
 *
 * MagicPot additions: every driver call accepts an optional `AbortSignal` (`signal` in options
 * objects, or `DriverCallOptions` as the last argument of calls without options). KT relied on
 * asyncio task cancellation, so its protocol had no signal parameter; MagicPot passes the action
 * controller's signal so a timed-out/cancelled action stops before its next driver call.
 */

export const DOCUMENT_ID_JS = '() => performance.timeOrigin'
export const FRAME_DOCUMENT_ID_JS = 'el => el.ownerDocument.defaultView.performance.timeOrigin'

/** One browser to try: an explicit executable, a Playwright channel, or bundled Chromium. */
export type LaunchCandidate = Readonly<{
  label: string
  executablePath?: string | null
  channel?: string | null
}>

/**
 * Structural view of `launch.py` `LaunchPlan` used by `Driver.launch`:
 * everything needed to start one browser, in the order executables are tried.
 * `profileDir == null` means a throwaway profile (a plain launch plus a fresh context);
 * otherwise a persistent context on that directory. (`launch.py`'s kwargs helpers belong to a
 * future launch-plan port; this protocol module carries only the fields `Driver.launch` sees.)
 */
export type LaunchPlan = Readonly<{
  candidates: readonly LaunchCandidate[]
  headless: boolean
  args: readonly string[]
  proxyServer: string
  viewport: readonly [number, number]
  profileDir?: string | null
  deviceScaleFactor?: number
  timeoutS?: number
}>

/** The main-document response of a navigation. */
export type NavResponse = Readonly<{
  url: string
  status: number | null
  /** The `X-KT-Browser-Blocked` code when the filtering proxy answered instead of the site. */
  blocked: string | null
  /** True when the load turned into a download instead of a page. */
  download: boolean
}>

/** Fill a NavResponse with the Python dataclass defaults (status None, blocked None, download False). */
export function navResponse(init: {
  url: string
  status?: number | null
  blocked?: string | null
  download?: boolean
}): NavResponse {
  return Object.freeze({
    url: init.url,
    status: init.status ?? null,
    blocked: init.blocked ?? null,
    download: init.download ?? false
  })
}

/** The main frame's rendered document, each part cut at the caller's bound. */
export type PageContent = Readonly<{
  /** Doctype plus `documentElement.outerHTML`. */
  html: string
  /** `document.body.innerText` (the root's `textContent` without a body). */
  text: string
  /** Full HTML length before the cut. */
  htmlChars: number
  /** Full text length before the cut. */
  textChars: number
  /** Main-frame password-field values, current and as attributes. */
  passwords: readonly string[]
}>

/** Fill a PageContent with the Python dataclass defaults (`passwords=()`). */
export function pageContent(init: {
  html: string
  text: string
  htmlChars: number
  textChars: number
  passwords?: readonly string[]
}): PageContent {
  return Object.freeze({
    html: init.html,
    text: init.text,
    htmlChars: init.htmlChars,
    textChars: init.textChars,
    passwords: Object.freeze([...(init.passwords ?? [])])
  })
}

/** What the frame of an `iframe` ref shows now: its URL and document id. */
export type FrameView = Readonly<{
  url: string
  /** The frame's `DOCUMENT_ID_JS` value, `null` when it could not be read. */
  doc: unknown
}>

/** Fill a FrameView with the Python dataclass default (`doc=None`). */
export function frameView(init: { url: string; doc?: unknown }): FrameView {
  return Object.freeze({ url: init.url, doc: init.doc ?? null })
}

/** Per-frame results of a probe script, plus how many frames failed to run it. */
export type ProbeFrames = Readonly<{
  results: readonly unknown[]
  failed: number
}>

/** Fill ProbeFrames with the Python dataclass default (`failed=0`). */
export function probeFrames(init: { results: readonly unknown[]; failed?: number }): ProbeFrames {
  return Object.freeze({
    results: Object.freeze([...init.results]),
    failed: init.failed ?? 0
  })
}

/** MagicPot addition: optional cancellation signal carried by every driver call. */
export type DriverCallOptions = Readonly<{ signal?: AbortSignal }>

/** A JavaScript dialog: `kind` is alert, confirm, prompt or beforeunload. */
export interface DialogDriver {
  readonly kind: string
  readonly message: string
  readonly defaultValue: string
  accept(text?: string | null, options?: DriverCallOptions): Promise<void>
  dismiss(options?: DriverCallOptions): Promise<void>
}

/** A download the page started. */
export interface DownloadDriver {
  readonly suggestedFilename: string
  readonly url: string
  saveAs(path: string, options?: DriverCallOptions): Promise<void>
  /** Stop a download the session refuses to keep. */
  cancel(options?: DriverCallOptions): Promise<void>
}

export type ClickButton = 'left' | 'right' | 'middle' | string
export type ScreenshotImageType = 'png' | 'jpeg' | string

export type ClickOptions = Readonly<{
  button: ClickButton
  clickCount: number
  modifiers: readonly string[]
  timeout: number
  signal?: AbortSignal
}>

export type EvaluateOptions = Readonly<{
  ref?: string | null
  timeout: number
  signal?: AbortSignal
}>

export type TypeCheckedOptions = Readonly<{
  timeout: number
  signal?: AbortSignal
}>

export type WaitForTextOptions = Readonly<{
  gone: boolean
  timeout: number
  signal?: AbortSignal
}>

export type ScreenshotOptions = Readonly<{
  ref?: string | null
  fullPage: boolean
  maxHeight: number
  imageType: ScreenshotImageType
  quality?: number | null
  timeout: number
  signal?: AbortSignal
}>

/** One tab. */
export interface PageDriver {
  readonly url: string
  isClosed(): boolean
  title(timeout: number, options?: DriverCallOptions): Promise<string>
  goto(url: string, timeout: number, options?: DriverCallOptions): Promise<NavResponse>
  /** `step` is `back`, `forward` or `reload`; `null` when there was nowhere to go. */
  history(step: string, timeout: number, options?: DriverCallOptions): Promise<NavResponse | null>
  /** Wait for `domcontentloaded` of the current main document. */
  waitForLoad(timeout: number, options?: DriverCallOptions): Promise<void>
  /**
   * The full-page AI-mode ARIA snapshot text; never scoped. With `boxes` each element line
   * carries `[box=x,y,w,h]`: its bounding box in viewport CSS pixels.
   */
  snapshot(timeout: number, boxes?: boolean, options?: DriverCallOptions): Promise<string>
  /** Evaluate `script` (a function source) in every frame. */
  probe(script: string, timeout: number, options?: DriverCallOptions): Promise<ProbeFrames>
  /**
   * What each `iframe` ref's frame shows now; refs without a frame are left out.
   * `FrameView.doc` is the frame's `DOCUMENT_ID_JS` value, `null` when it could not be read.
   */
  frameViews(
    refs: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<Record<string, FrameView>>
  /** Run script in the main frame, or against the element of `ref` as first argument. */
  evaluate(expression: string, arg: unknown, options: EvaluateOptions): Promise<unknown>
  /** The main frame's serialized DOM and rendered text, each cut at `maxChars`. */
  content(maxChars: number, timeout: number, options?: DriverCallOptions): Promise<PageContent>
  refCount(ref: string, timeout: number, options?: DriverCallOptions): Promise<number>
  click(ref: string, options: ClickOptions): Promise<void>
  /** Click at CSS-pixel viewport coordinates. */
  clickAt(x: number, y: number, options: ClickOptions): Promise<void>
  fill(ref: string, text: string, timeout: number, options?: DriverCallOptions): Promise<void>
  /** Type `text` one key at a time into `ref`. */
  typeText(ref: string, text: string, timeout: number, options?: DriverCallOptions): Promise<void>
  press(
    ref: string | null,
    key: string,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void>
  select(
    ref: string,
    labels: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<string[]>
  setChecked(
    ref: string,
    checked: boolean,
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void>
  hover(ref: string, timeout: number, options?: DriverCallOptions): Promise<void>
  /** Move the mouse to viewport point `(x, y)`. */
  hoverAt(x: number, y: number, timeout: number, options?: DriverCallOptions): Promise<void>
  scrollIntoView(ref: string, timeout: number, options?: DriverCallOptions): Promise<void>
  wheel(dx: number, dy: number, timeout: number, options?: DriverCallOptions): Promise<void>
  drag(ref: string, toRef: string, timeout: number, options?: DriverCallOptions): Promise<void>
  /**
   * Press the mouse at `start` and release it at `end`: a ref's centre or a viewport point.
   */
  dragBetween(
    start: string | readonly [number, number],
    end: string | readonly [number, number],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void>
  /** Set files on a file input (or a label for one); `NotFileInputError` otherwise. */
  setInputFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void>
  /**
   * Type `text` into `ref` only when `allow` accepts its own document's URL. `ref` is resolved
   * once; the URL judged and the element typed into come from that one resolution, so an element
   * replaced or a document navigated in between fails the call instead of receiving `text`. Only
   * an `input` or `textarea` text field takes `text`; any other element, editable content
   * included, fails the call. Returns the URL judged (empty when it could not be read).
   */
  typeChecked(
    ref: string,
    text: string,
    allow: (url: string) => boolean,
    options: TypeCheckedOptions
  ): Promise<string>
  /** Click `ref` and answer the file chooser it opens with `files`. */
  chooseFiles(
    ref: string,
    files: readonly string[],
    timeout: number,
    options?: DriverCallOptions
  ): Promise<void>
  waitForText(text: string, options: WaitForTextOptions): Promise<void>
  /** A CSS-scale screenshot; a full page or element is clipped to `maxHeight` CSS px. */
  screenshot(options: ScreenshotOptions): Promise<Uint8Array>
  bringToFront(timeout: number, options?: DriverCallOptions): Promise<void>
  close(timeout: number, options?: DriverCallOptions): Promise<void>
}

/**
 * Python `PageDriver.evaluate(expression, arg=None, *, ref=None, timeout)` call arguments with
 * the Python default for `arg` filled in (`null`), since the TS interface requires `arg`.
 */
export function evaluateArgs(
  expression: string,
  options: EvaluateOptions,
  arg: unknown = null
): readonly [string, unknown, EvaluateOptions] {
  return Object.freeze([expression, arg, options] as const)
}

/** What one launch may have started, before and after the launch returns. */
export interface LaunchedProcesses {
  /** Whether every process the launch started is known to have ended; never waits. */
  exited(): boolean
  /**
   * Last resort: start ending every process the launch started, at once. Never blocks the event
   * loop; the result resolves once the kill has finished (it is bounded), and cancelling a wait
   * on it leaves the kill running.
   */
  kill(): Promise<void>
}

/** Callbacks a driver delivers on the event loop; each must return quickly. */
export interface EventSink {
  /**
   * From now on the launch may start browser processes; `processes` can end them. Delivered at
   * most once per launch, before its first browser process can start; a launch that fails without
   * it started none.
   */
  launchStarted(processes: LaunchedProcesses): void
  pageOpened(page: PageDriver): void
  pageClosed(page: PageDriver): void
  dialogOpened(page: PageDriver, dialog: DialogDriver): void
  downloadStarted(page: PageDriver, download: DownloadDriver): void
  /** A main-frame navigation request (or redirect hop) went out to `url`. */
  navigationStarted(page: PageDriver, url?: string | null): void
  /** `page` asked for a new window; its `pageOpened` follows later. */
  windowOpening(page: PageDriver): void
  /**
   * `page`, just reported by `pageOpened`, was opened by `opener`. Delivered right after that
   * `pageOpened` and before any other event of `page`; never for a window opened without opener.
   */
  popupOpened(opener: PageDriver, page: PageDriver): void
  /** The browser went away without the session asking. */
  disconnected(): void
}

/** A launched browser: one context, its pages, and staged shutdown. */
export interface BrowserDriver {
  pages(): PageDriver[]
  isConnected(): boolean
  /** Whether the browser process answers a round trip within `timeout`. */
  responsive(timeout: number, options?: DriverCallOptions): Promise<boolean>
  /** Ids of every browser process, the browser process first. */
  processIds(): Promise<number[]>
  newPage(timeout: number, options?: DriverCallOptions): Promise<PageDriver>
  closeContext(options?: DriverCallOptions): Promise<void>
  closeBrowser(options?: DriverCallOptions): Promise<void>
  /** Stop the automation driver process. */
  stop(): Promise<void>
  /** Last resort: as `LaunchedProcesses.kill`. */
  kill(): Promise<void>
  /** Whether every process of this browser is known to have ended; never waits. */
  exited(): boolean
}

/** Starts browsers. */
export interface Driver {
  /**
   * Start a browser per `plan` with one open page; clean up fully on failure. A failed or
   * cancelled launch ends, by force if need be, the browser processes it started, and finishes
   * that (within a bound) even when cancelled again meanwhile; the object it gave
   * `sink.launchStarted` reports when they have ended.
   */
  launch(plan: LaunchPlan, sink: EventSink, options?: DriverCallOptions): Promise<BrowserDriver>
}
