/**
 * Isolated-world installation and callFunctionOn helpers for the vendored Playwright injected
 * script (playwright-core 1.62.1), plus the pure `aria-ref` frame routing rule.
 *
 * Handle model (matches Playwright server/dom.ts, coreBundle.js byte 1083624 / line 19609
 * `this._injectedScriptPromise = this.rawEvaluateHandle(source12)` and lines 19585-19612):
 * - ONE injected script instance is installed per execution context; B5 evaluates
 *   `buildInjectedScriptInstallExpression(frameSeq, options)` with `Runtime.evaluate` and
 *   `returnByValue:false`, retains the returned objectId, and reinstalls only when the execution
 *   context is destroyed (navigation/frame swap).
 * - Snapshot calls do NOT re-send the 316,714-byte script. B5 calls `Runtime.callFunctionOn` on
 *   that retained instance objectId with `ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION` and arguments
 *   `[selector, ariaOptions]` (the instance is `this`).
 * - Ref resolution uses the SAME instance's `_lastAriaSnapshotForQuery` map:
 *   `ariaSnapshotWithRefs` stores `this._lastAriaSnapshotForQuery = ariaSnapshot` (decoded offset
 *   261113), `generateAriaTree` fills `snapshot.info.set(ref, { element, ... })` (decoded offset
 *   144835), and the injected `aria-ref` selector engine (decoded offset 274500) is:
 *   `queryAll = (root, selector) => { const result = this._lastAriaSnapshotForQuery?.info?.get(selector); return result && result.element.isConnected ? [result.element] : []; }`.
 *   B5 calls `ARIA_REF_RESOLVE_FUNCTION_DECLARATION` on the same instance handle and gets the
 *   element handle (objectId) for `DOM.describeNode`/`DOM.scrollIntoViewIfNeeded`/coordinates.
 *   Iframe refs use the same resolver, then `DOM.describeNode` yields the frameId.
 * - Frame-prefixed refs: server `_jumpToAriaRefFrameIfNeeded` (bundle byte 1123000 / line 20426)
 *   parses `info.parsed.parts[0].name === 'aria-ref'`, body `^f(\d+)e\d+$` (ASCII digits), takes
 *   `frameSeq = +match[1]`, finds `frame.seq === frameSeq`, throws
 *   `Invalid frame in aria-ref selector "${selector}"` (bundle byte 1123489 / line 20436) when
 *   absent, otherwise returns that frame. The body/ref string is NOT stripped: the target
 *   frame's own snapshot has refPrefix `f<frameSeq>`, so its `info` keys are `f1e5` etc.
 *
 * Everything here is pure string construction/parsing. The module never evaluates the script or
 * expressions (no eval / new Function / vm); strings are meant for the browser child's CDP
 * isolated world only.
 */
import {
  PLAYWRIGHT_ARIA_SCRIPT,
  PLAYWRIGHT_ARIA_SCRIPT_METADATA
} from './agentThreadBrowserAriaScript.generated'

export const ARIA_SNAPSHOT_DEFAULT_SELECTOR = 'body,frameset'
export const ARIA_SNAPSHOT_DEFAULT_SDK_LANGUAGE = 'javascript'
export const ARIA_SNAPSHOT_DEFAULT_TEST_ID_ATTRIBUTE = 'data-testid'

export type AriaSnapshotMode = 'ai' | 'default' | 'autoexpect' | 'codegen'

export type AriaSnapshotInvokeOptions = Readonly<{
  /** Passed to `ariaSnapshotWithRefs`; server default is `'default'` (KT uses `'ai'`). */
  mode?: AriaSnapshotMode
  doNotRenderActive?: boolean
  depth?: number
  boxes?: boolean
  /** CSS root selector; server default when no selector is given is `'body,frameset'`. */
  selector?: string
  /** Injected-script constructor overrides (defaults mirror Playwright chromium). */
  sdkLanguage?: string
  testIdAttributeName?: string
}>

export type PlaywrightInjectedScriptOptions = Readonly<{
  isUnderTest: false
  sdkLanguage: string
  frameSeq: number
  testIdAttributeName: string
  stableRafCount: 1
  browserName: 'chromium'
  shouldPrependErrorPrefix: false
  isUtilityWorld: true
  customEngines: readonly []
}>

export type PlaywrightAriaCallOptions = Readonly<{
  mode: AriaSnapshotMode
  doNotRenderActive?: boolean
  depth?: number
  boxes?: boolean
}>

export const buildPlaywrightInjectedScriptOptions = (
  frameSeq: number,
  options: AriaSnapshotInvokeOptions = {}
): PlaywrightInjectedScriptOptions => {
  if (!Number.isSafeInteger(frameSeq) || frameSeq < 0) {
    throw new Error('frameSeq must be a non-negative safe integer')
  }
  return {
    isUnderTest: false,
    sdkLanguage: options.sdkLanguage ?? ARIA_SNAPSHOT_DEFAULT_SDK_LANGUAGE,
    frameSeq,
    testIdAttributeName: options.testIdAttributeName ?? ARIA_SNAPSHOT_DEFAULT_TEST_ID_ATTRIBUTE,
    stableRafCount: 1,
    browserName: 'chromium',
    shouldPrependErrorPrefix: false,
    isUtilityWorld: true,
    customEngines: []
  }
}

export const buildPlaywrightAriaCallOptions = (
  options: AriaSnapshotInvokeOptions = {}
): PlaywrightAriaCallOptions => {
  const callOptions: {
    mode: AriaSnapshotMode
    doNotRenderActive?: boolean
    depth?: number
    boxes?: boolean
  } = { mode: options.mode ?? 'default' }
  if (options.doNotRenderActive !== undefined)
    callOptions.doNotRenderActive = options.doNotRenderActive
  if (options.depth !== undefined) {
    if (!Number.isSafeInteger(options.depth) || options.depth < 0) {
      throw new Error('depth must be a non-negative safe integer')
    }
    callOptions.depth = options.depth
  }
  if (options.boxes !== undefined) callOptions.boxes = options.boxes
  return callOptions
}

/**
 * Expression to evaluate ONCE per execution context (`Runtime.evaluate` with
 * `returnByValue:false`); its result is the InjectedScript instance (retain the objectId).
 * Same shape as Playwright server/dom.ts `source12`:
 * `const module = {}; <source4>; return new (module.exports.InjectedScript())(globalThis, options);`
 */
export function buildInjectedScriptInstallExpression(
  frameSeq: number,
  options: AriaSnapshotInvokeOptions = {}
): string {
  const injectedOptions = buildPlaywrightInjectedScriptOptions(frameSeq, options)
  return [
    '(() => {',
    '  const module = {};',
    `  ${PLAYWRIGHT_ARIA_SCRIPT}`,
    `  const injectedOptions = ${JSON.stringify(injectedOptions)};`,
    '  return new (module.exports.InjectedScript())(globalThis, injectedOptions);',
    '})()'
  ].join('\n')
}

/**
 * Function declaration for `Runtime.callFunctionOn` with the retained InjectedScript instance
 * as `this` and arguments `[selector, ariaOptions]`. Returns `{ text, iframeRefs,
 * iframeDepths }` or `null` when the root selector matches nothing. Mirrors
 * `ariaSnapshotForFrame`'s selector default `selector || "body,frameset"` and
 * `injected.ariaSnapshotWithRefs(elements[0], ariaOptions)`.
 */
export const ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION = [
  'function(selector, ariaOptions) {',
  `  const root = document.querySelector(selector || '${ARIA_SNAPSHOT_DEFAULT_SELECTOR}');`,
  '  if (!root)',
  '    return null;',
  '  const result = this.ariaSnapshotWithRefs(root, ariaOptions);',
  '  return { text: result.text, iframeRefs: result.iframeRefs, iframeDepths: result.iframeDepths };',
  '}'
].join('\n')

/**
 * Function declaration for `Runtime.callFunctionOn` with the retained InjectedScript instance
 * as `this` and argument `[ref]`. Mirrors the injected `aria-ref` selector engine
 * (`_createAriaRefEngine`, decoded offset 274500): returns the connected element from
 * `_lastAriaSnapshotForQuery.info.get(ref)`, else `null`. Works for page refs and iframe refs
 * (same instance); B5 resolves the element handle via `DOM.describeNode` for frameId or
 * geometry.
 */
export const ARIA_REF_RESOLVE_FUNCTION_DECLARATION = [
  'function(ref) {',
  '  const snapshot = this._lastAriaSnapshotForQuery;',
  '  const info = snapshot && snapshot.info;',
  '  const result = info && info.get(ref);',
  '  return result && result.element.isConnected ? result.element : null;',
  '}'
].join('\n')

/** Metadata of the vendored script embedded into every install expression. */
export const ARIA_SNAPSHOT_SCRIPT_METADATA = PLAYWRIGHT_ARIA_SCRIPT_METADATA

export type AriaRefFrameRoute = Readonly<{
  /** Numeric frame seq when the ref has Playwright's `f<seq>e<digits>` prefix, else null. */
  frameSeq: number | null
  /** Ref body unchanged (Playwright does not strip the frame prefix from the selector body). */
  ref: string
}>

export class InvalidAriaRefFrameError extends Error {
  readonly ref: string

  constructor(ref: string) {
    super(`Invalid frame in aria-ref selector "aria-ref=${ref}"`)
    this.name = 'InvalidAriaRefFrameError'
    this.ref = ref
  }
}

const SERVER_ARIA_REF_FRAME_PATTERN = /^f([0-9]+)e[0-9]+$/

/**
 * Port of server `_jumpToAriaRefFrameIfNeeded` (coreBundle.js byte 1123000 / line 20426):
 * only an `aria-ref` part whose body matches `/^f(\d+)e\d+$/` (JS regex: ASCII digits, JS `$`
 * matches only the absolute end of the string — no trailing-newline allowance) routes to another
 * frame; the target frame is the one with
 * `frame.seq === +match[1]`. When `knownFrameSeqs` is provided and the seq is absent, throws
 * `InvalidAriaRefFrameError` with Playwright's exact message (selector string `aria-ref=<ref>`
 * because this helper receives the ref body). The returned `ref` is unchanged.
 */
export function routeAriaRefFrame(
  ref: string,
  knownFrameSeqs?: readonly number[]
): AriaRefFrameRoute {
  const match = SERVER_ARIA_REF_FRAME_PATTERN.exec(ref)
  if (match === null) return Object.freeze({ frameSeq: null, ref })
  const frameSeq = Number(match[1])
  if (knownFrameSeqs !== undefined && !knownFrameSeqs.includes(frameSeq)) {
    throw new InvalidAriaRefFrameError(ref)
  }
  return Object.freeze({ frameSeq, ref })
}
