/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/builtins/tools/browser/` and `src/kohakuterrarium/browser/actions.py`
 * (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the names,
 * argument forms, description texts and argument error texts of the six browser tools. Modified
 * for MagicPot.
 */
import type { LLMFunctionTool } from '@shared/llm/nativeTools'

/**
 * Pure contract for the six browser tools (KT v2.2.7 browser_* names, strict JSON forms).
 *
 * No Electron, CDP, filesystem, network, config or secret access lives here: this module only
 * validates model arguments and returns frozen, normalized commands. Nothing in it grants
 * authority: paths are checked lexically only, uploads are validated again by MAIN approval and
 * read checks later, and no field can carry an arbitrary CDP command through to a backend.
 *
 * Risk notes (not read-only): browser_act mutates the page, browser_eval runs arbitrary script
 * with the page's privileges (can change the page, read its fields and send requests),
 * browser_navigate and browser_tabs(new/url) move the browser to a network target, and
 * browser_screenshot(path) writes a file. Raw page text and page-derived strings are untrusted
 * data, never trusted instructions: BROWSER_PAGE_CONTENT_TRUST records the intended marker for
 * the result wrapper the backend will produce later.
 *
 * Product delta for the first release: no persisted profile, no executable/channel/allowPrivate
 * configuration, and no environment secrets. `type.secret` is therefore refused with an explicit
 * unsupported error instead of falling back to `text`.
 */

export const BROWSER_TOOL_NAMES = Object.freeze([
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
  'browser_screenshot',
  'browser_tabs',
  'browser_eval'
] as const)
export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number]

export type BrowserToolRisk =
  'read' | 'egress' | 'mutate' | 'read-file-write' | 'session-egress' | 'script'

/** Risk label per tool so a later approval layer can separate reading from changing/egress. */
export const BROWSER_TOOL_RISKS: Readonly<Record<BrowserToolName, BrowserToolRisk>> = Object.freeze(
  {
    browser_navigate: 'egress',
    browser_snapshot: 'read',
    browser_act: 'mutate',
    browser_screenshot: 'read-file-write',
    browser_tabs: 'session-egress',
    browser_eval: 'script'
  }
)

/** Raw page text is untrusted data (the later result module wraps it in page_content). */
export const BROWSER_PAGE_CONTENT_TRUST = 'untrusted'

export const BROWSER_ACT_MAX_ACTIONS = 20
export const BROWSER_TEXT_MAX_CHARS = 10000
export const BROWSER_KEY_MAX_CHARS = 64
export const BROWSER_COORDINATE_MAX = 100000
export const BROWSER_SCROLL_MAX = 100000
export const BROWSER_WAIT_MAX_SECONDS = 10
export const BROWSER_FILES_MAX = 20
export const BROWSER_PATH_MAX_CHARS = 4096
export const BROWSER_URL_MAX_CHARS = 4096
export const BROWSER_QUERY_MAX_CHARS = 10000
export const BROWSER_ARGS_MAX_BYTES = 128 * 1024
export const BROWSER_REF_MAX_CHARS = 32
export const BROWSER_TAB_MAX_CHARS = 32

const ARGS_MAX_DEPTH = 32
const ARGS_MAX_NODES = 20000

export class BrowserContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrowserContractError'
  }
}

// ---------------------------------------------------------------- guards & small helpers

const REF_PATTERN = /^(?:f\d+)?e\d+$/
const TAB_PATTERN = /^t[1-9][0-9]*$/

export const isBrowserRef = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= BROWSER_REF_MAX_CHARS && REF_PATTERN.test(value)

export const isBrowserTabId = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= BROWSER_TAB_MAX_CHARS && TAB_PATTERN.test(value)

export const isBrowserToolName = (value: unknown): value is BrowserToolName =>
  typeof value === 'string' && (BROWSER_TOOL_NAMES as readonly string[]).includes(value)

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  return prototype === Object.prototype || prototype === null
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

const fail: (tool: string, message: string) => never = (tool, message) => {
  throw new BrowserContractError(`${tool}: ${message}`)
}

const hasControlCharacters = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Exact JSON wire size of a string (UTF-8 bytes incl. quotes, escapes and surrogate escaping). */
const jsonStringBytes = (text: string): number => {
  let bytes = 2
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 0x22 || code === 0x5c) bytes += 2
    else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d)
      bytes += 2
    else if (code < 0x20) bytes += 6
    else if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 6
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6
    else bytes += 3
  }
  return bytes
}

/**
 * Bounded plain-JSON walk with the exact encoded wire size (escaping, quotes, separators and
 * UTF-8 bytes), depth and node limits. Non-finite numbers are counted as `null` here and
 * rejected by the field validators with field-specific errors.
 */
const checkJsonBudget = (tool: string, args: unknown): void => {
  const budget = { bytes: 0, nodes: 0 }
  const spend = (bytes: number): void => {
    budget.bytes += bytes
    if (budget.bytes > BROWSER_ARGS_MAX_BYTES)
      fail(tool, `arguments are larger than the ${BROWSER_ARGS_MAX_BYTES}-byte limit`)
  }
  const walk = (value: unknown, depth: number): void => {
    budget.nodes += 1
    if (budget.nodes > ARGS_MAX_NODES) fail(tool, 'arguments contain too many values')
    if (value === null) {
      spend(4)
      return
    }
    if (typeof value === 'string') {
      spend(jsonStringBytes(value))
      return
    }
    if (typeof value === 'boolean') {
      spend(value ? 4 : 5)
      return
    }
    if (typeof value === 'number') {
      spend(Number.isFinite(value) ? (JSON.stringify(value) as string).length : 4)
      return
    }
    if (typeof value !== 'object')
      fail(tool, `arguments contain unsupported value of type ${typeof value}`)
    if (depth >= ARGS_MAX_DEPTH) fail(tool, 'arguments are nested too deeply')
    if (Array.isArray(value)) {
      spend(2)
      for (let index = 0; index < value.length; index++) {
        if (index > 0) spend(1)
        walk(value[index], depth + 1)
      }
      return
    }
    if (!isPlainObject(value)) fail(tool, 'arguments must be a plain JSON object')
    spend(2)
    const keys = Object.keys(value)
    for (let index = 0; index < keys.length; index++) {
      if (index > 0) spend(1)
      const key = keys[index]!
      spend(jsonStringBytes(key) + 1)
      walk((value as Record<string, unknown>)[key], depth + 1)
    }
  }
  walk(args, 0)
}

const unknownArguments = (
  tool: string,
  args: Record<string, unknown>,
  allowed: readonly string[]
): void => {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key))
      fail(tool, `unknown argument '${key}'; this tool takes ${allowed.join(', ')}`)
  }
}

const readString = (
  tool: string,
  args: Record<string, unknown>,
  key: string
): string | undefined => {
  if (!Object.hasOwn(args, key)) return undefined
  const value = args[key]
  if (typeof value !== 'string') fail(tool, `${key} must be a string`)
  return value as string
}

/** A trimmed string argument; absent or blank is undefined (neutral ""). */
const optionalText = (
  tool: string,
  args: Record<string, unknown>,
  key: string
): string | undefined => {
  const value = readString(tool, args, key)
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

const optionalBool = (
  tool: string,
  args: Record<string, unknown>,
  key: string,
  neutral: boolean
): boolean | undefined => {
  if (!Object.hasOwn(args, key)) return undefined
  const value = args[key]
  if (typeof value !== 'boolean') fail(tool, `${key} must be true or false`)
  const checked = value as boolean
  return checked === neutral ? undefined : checked
}

const checkPathText = (tool: string, value: string, name = 'path'): void => {
  if (value.length > BROWSER_PATH_MAX_CHARS)
    fail(tool, `${name} is longer than ${BROWSER_PATH_MAX_CHARS} characters`)
  if (hasControlCharacters(value)) fail(tool, `${name} contains control characters`)
}

const checkUrlText = (tool: string, value: string): void => {
  if (value.length > BROWSER_URL_MAX_CHARS)
    fail(tool, `url is longer than ${BROWSER_URL_MAX_CHARS} characters`)
  if (hasControlCharacters(value)) fail(tool, 'url contains control characters')
}

/** An exact string argument: absent or exactly "" is undefined; no trimming (strict refs/tabs). */
const optionalExactText = (
  tool: string,
  args: Record<string, unknown>,
  key: string
): string | undefined => {
  const value = readString(tool, args, key)
  if (value === undefined) return undefined
  return value === '' ? undefined : value
}

const optionalRef = (
  tool: string,
  args: Record<string, unknown>,
  key = 'ref'
): string | undefined => {
  const value = optionalExactText(tool, args, key)
  if (value === undefined) return undefined
  if (!isBrowserRef(value))
    fail(tool, `${key} must be a ref from a snapshot, like 'e12' or 'f2e12'`)
  return value
}

const optionalTab = (tool: string, args: Record<string, unknown>): string | undefined => {
  const value = optionalExactText(tool, args, 'tab')
  if (value === undefined) return undefined
  if (!isBrowserTabId(value)) fail(tool, 'tab must be a tab id such as t2')
  return value
}

// ---------------------------------------------------------------- normalized command types

export type BrowserNavigateAction = 'goto' | 'back' | 'forward' | 'reload'
export type BrowserTabAction = 'list' | 'new' | 'select' | 'close' | 'close_browser'
export type BrowserButton = 'left' | 'right' | 'middle'
export type BrowserModifier = 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift'
export type BrowserActionKind =
  | 'click'
  | 'type'
  | 'select'
  | 'check'
  | 'press'
  | 'hover'
  | 'scroll'
  | 'drag'
  | 'upload'
  | 'wait'
  | 'dialog'

export type BrowserAction =
  | Readonly<{
      kind: 'click'
      ref?: string
      x?: number
      y?: number
      button: BrowserButton
      double: boolean
      modifiers: readonly BrowserModifier[]
    }>
  | Readonly<{ kind: 'type'; ref: string; text: string; submit: boolean; slowly: boolean }>
  | Readonly<{ kind: 'select'; ref: string; values: readonly string[] }>
  | Readonly<{ kind: 'check'; ref: string; checked: boolean }>
  | Readonly<{ kind: 'press'; key: string; ref?: string }>
  | Readonly<{ kind: 'hover'; ref?: string; x?: number; y?: number }>
  | Readonly<{ kind: 'scroll'; ref?: string; dx?: number; dy?: number }>
  | Readonly<{
      kind: 'drag'
      ref?: string
      x?: number
      y?: number
      to?: string
      toX?: number
      toY?: number
    }>
  | Readonly<{ kind: 'upload'; ref: string; files: readonly number[] }>
  | Readonly<{ kind: 'wait'; text?: string; textGone?: string; seconds?: number }>
  | Readonly<{ kind: 'dialog'; accept: boolean; text?: string }>

export type BrowserNavigateCommand = Readonly<{
  tool: 'browser_navigate'
  action: BrowserNavigateAction
  url?: string
  tab?: string
}>
export type BrowserSnapshotCommand = Readonly<{
  tool: 'browser_snapshot'
  ref?: string
  depth?: number
  query?: string
  interactive: boolean
  boxes: boolean
  tab?: string
}>
export type BrowserActCommand = Readonly<{
  tool: 'browser_act'
  actions: readonly BrowserAction[]
  files: readonly string[]
  tab?: string
}>
export type BrowserScreenshotCommand = Readonly<{
  tool: 'browser_screenshot'
  ref?: string
  fullPage: boolean
  path?: string
  tab?: string
}>
export type BrowserTabsCommand = Readonly<{
  tool: 'browser_tabs'
  action: BrowserTabAction
  tab?: string
  url?: string
}>
export type BrowserEvalCommand = Readonly<{
  tool: 'browser_eval'
  expression: string
  ref?: string
  tab?: string
}>

export type BrowserCommand =
  | BrowserNavigateCommand
  | BrowserSnapshotCommand
  | BrowserActCommand
  | BrowserScreenshotCommand
  | BrowserTabsCommand
  | BrowserEvalCommand

// ---------------------------------------------------------------- per-tool parsers

const parseNavigate = (tool: string, args: Record<string, unknown>): BrowserNavigateCommand => {
  unknownArguments(tool, args, ['url', 'action', 'tab'])
  const url = optionalText(tool, args, 'url')
  if (url !== undefined) checkUrlText(tool, url)
  const actionText = optionalText(tool, args, 'action') ?? 'goto'
  if (
    actionText !== 'goto' &&
    actionText !== 'back' &&
    actionText !== 'forward' &&
    actionText !== 'reload'
  )
    fail(tool, `action must be one of goto, back, forward, reload; got '${actionText}'`)
  const action = actionText as BrowserNavigateAction
  const tab = optionalTab(tool, args)
  if (action !== 'goto')
    return deepFreeze({ tool: 'browser_navigate', action, ...(tab ? { tab } : {}) })
  if (url === undefined)
    fail(
      tool,
      'url is required for action goto; give a url, or set action to back, forward or reload'
    )
  return deepFreeze({
    tool: 'browser_navigate',
    action,
    url: url as string,
    ...(tab ? { tab } : {})
  })
}

const parseSnapshot = (tool: string, args: Record<string, unknown>): BrowserSnapshotCommand => {
  unknownArguments(tool, args, ['ref', 'depth', 'query', 'interactive', 'boxes', 'tab'])
  const ref = optionalRef(tool, args)
  let depth: number | undefined
  if (Object.hasOwn(args, 'depth')) {
    const value = args.depth
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      fail(tool, 'depth must be a whole number of at least 1')
    depth = (value as number) === 0 ? undefined : (value as number)
  }
  const query = optionalText(tool, args, 'query')
  if (query !== undefined && query.length > BROWSER_QUERY_MAX_CHARS)
    fail(tool, `query is longer than ${BROWSER_QUERY_MAX_CHARS} characters`)
  const interactive = optionalBool(tool, args, 'interactive', false) ?? false
  const boxes = optionalBool(tool, args, 'boxes', false) ?? false
  const tab = optionalTab(tool, args)
  return deepFreeze({
    tool: 'browser_snapshot',
    ...(ref ? { ref } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(query ? { query } : {}),
    interactive,
    boxes,
    ...(tab ? { tab } : {})
  })
}

const parseScreenshot = (tool: string, args: Record<string, unknown>): BrowserScreenshotCommand => {
  unknownArguments(tool, args, ['ref', 'full_page', 'path', 'tab'])
  const ref = optionalRef(tool, args)
  const full = optionalBool(tool, args, 'full_page', false) ?? false
  let path: string | undefined
  if (Object.hasOwn(args, 'path')) {
    const raw = args.path
    if (typeof raw !== 'string') fail(tool, 'path must be a string')
    const trimmed = (raw as string).trim()
    if (trimmed !== '') {
      checkPathText(tool, trimmed)
      path = trimmed
    }
  }
  const tab = optionalTab(tool, args)
  return deepFreeze({
    tool: 'browser_screenshot',
    ...(ref ? { ref } : {}),
    fullPage: ref === undefined ? full : false,
    ...(path ? { path } : {}),
    ...(tab ? { tab } : {})
  })
}

const parseTabs = (tool: string, args: Record<string, unknown>): BrowserTabsCommand => {
  unknownArguments(tool, args, ['action', 'tab', 'url'])
  const actionText = optionalText(tool, args, 'action') ?? 'list'
  if (
    actionText !== 'list' &&
    actionText !== 'new' &&
    actionText !== 'select' &&
    actionText !== 'close' &&
    actionText !== 'close_browser'
  )
    fail(tool, `action must be one of list, new, select, close, close_browser; got '${actionText}'`)
  const action = actionText as BrowserTabAction
  const tab = optionalTab(tool, args)
  const url = optionalText(tool, args, 'url')
  if (url !== undefined) checkUrlText(tool, url)
  if (action === 'select' && tab === undefined)
    fail(
      tool,
      'select needs tab, a tab id such as t2; call browser_tabs with action list to see them'
    )
  if (url !== undefined && action !== 'new')
    fail(tool, 'url applies to action new; set url to "" or action to new')
  if (tab !== undefined && action !== 'select' && action !== 'close')
    fail(tool, 'tab applies to action select or close; set tab to "" or action to select or close')
  return deepFreeze({
    tool: 'browser_tabs',
    action,
    ...(tab ? { tab } : {}),
    ...(url ? { url } : {})
  })
}

const parseEval = (tool: string, args: Record<string, unknown>): BrowserEvalCommand => {
  unknownArguments(tool, args, ['expression', 'ref', 'tab'])
  const expression = Object.hasOwn(args, 'expression') ? args.expression : undefined
  if (typeof expression !== 'string' || expression.trim() === '')
    fail(tool, 'expression is required: a JavaScript expression or function')
  const text = expression as string
  if (text.length > BROWSER_TEXT_MAX_CHARS)
    fail(tool, `expression is longer than ${BROWSER_TEXT_MAX_CHARS} characters`)
  if (text.includes('\u0000')) fail(tool, 'expression contains a NUL character')
  const ref = optionalRef(tool, args)
  const tab = optionalTab(tool, args)
  return deepFreeze({
    tool: 'browser_eval',
    expression: text,
    ...(ref ? { ref } : {}),
    ...(tab ? { tab } : {})
  })
}

// ---------------------------------------------------------------- browser_act

const ACTION_KINDS: readonly BrowserActionKind[] = Object.freeze([
  'click',
  'type',
  'select',
  'check',
  'press',
  'hover',
  'scroll',
  'drag',
  'upload',
  'wait',
  'dialog'
])

const BUTTONS: readonly BrowserButton[] = Object.freeze(['left', 'right', 'middle'])
const MODIFIERS: readonly BrowserModifier[] = Object.freeze([
  'Alt',
  'Control',
  'ControlOrMeta',
  'Meta',
  'Shift'
])

const ACTION_FIELDS: Readonly<Record<BrowserActionKind, readonly string[]>> = Object.freeze({
  click: ['ref', 'x', 'y', 'button', 'double', 'modifiers'],
  type: ['ref', 'text', 'secret', 'submit', 'slowly'],
  select: ['ref', 'values'],
  check: ['ref', 'checked'],
  press: ['key', 'ref'],
  hover: ['ref', 'x', 'y'],
  scroll: ['ref', 'dx', 'dy'],
  drag: ['ref', 'x', 'y', 'to', 'to_x', 'to_y'],
  upload: ['ref', 'files'],
  wait: ['text', 'text_gone', 'seconds'],
  dialog: ['accept', 'text']
})

const ALL_ACTION_FIELDS: readonly string[] = Object.freeze([
  'ref',
  'x',
  'y',
  'button',
  'double',
  'modifiers',
  'text',
  'secret',
  'submit',
  'slowly',
  'values',
  'checked',
  'key',
  'dx',
  'dy',
  'to',
  'to_x',
  'to_y',
  'files',
  'seconds',
  'text_gone',
  'accept'
])

const NUMBER_FIELDS: Readonly<Record<string, { min: number; max: number; neutral: number }>> =
  Object.freeze({
    x: { min: 0, max: BROWSER_COORDINATE_MAX, neutral: 0 },
    y: { min: 0, max: BROWSER_COORDINATE_MAX, neutral: 0 },
    to_x: { min: 0, max: BROWSER_COORDINATE_MAX, neutral: 0 },
    to_y: { min: 0, max: BROWSER_COORDINATE_MAX, neutral: 0 },
    dx: { min: -BROWSER_SCROLL_MAX, max: BROWSER_SCROLL_MAX, neutral: 0 },
    dy: { min: -BROWSER_SCROLL_MAX, max: BROWSER_SCROLL_MAX, neutral: 0 },
    seconds: { min: 0, max: BROWSER_WAIT_MAX_SECONDS, neutral: 0 }
  })

const BOOL_NEUTRALS: Readonly<Record<string, boolean>> = Object.freeze({
  double: false,
  submit: false,
  slowly: false,
  checked: true,
  accept: true
})

const PAIRS: readonly (readonly [string, string])[] = Object.freeze([
  ['x', 'y'],
  ['to_x', 'to_y'],
  ['dx', 'dy']
])
const PAIRED_KEYS = new Set(PAIRS.flat())

/** Strict JSON neutrality: only the exact neutral value of the right type means "not given". */
const isNeutralValue = (key: string, value: unknown): boolean => {
  if (key === 'button') return value === 'left'
  if (Object.hasOwn(NUMBER_FIELDS, key)) return value === NUMBER_FIELDS[key]!.neutral
  if (Object.hasOwn(BOOL_NEUTRALS, key)) return value === BOOL_NEUTRALS[key]
  if (key === 'modifiers' || key === 'values' || key === 'files')
    return Array.isArray(value) && value.length === 0
  return value === ''
}

const parseFiles = (tool: string, args: Record<string, unknown>): string[] => {
  if (!Object.hasOwn(args, 'files')) return []
  const raw = args.files
  if (!Array.isArray(raw)) fail(tool, 'files must be a list of non-empty path strings')
  const entries = raw as unknown[]
  if (entries.length > BROWSER_FILES_MAX)
    fail(tool, `files is longer than ${BROWSER_FILES_MAX} entries`)
  const paths: string[] = []
  for (const entry of entries) {
    if (typeof entry !== 'string') fail(tool, 'files must be a list of non-empty path strings')
    const trimmed = (entry as string).trim()
    if (trimmed === '') fail(tool, 'files must be a list of non-empty path strings')
    checkPathText(tool, trimmed)
    paths.push(trimmed)
  }
  return paths
}

const FENCE_PATTERN = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)```$/

const parseActionJson = (tool: string, raw: string): unknown => {
  const trimmed = raw.trim()
  if (trimmed === '')
    fail(
      tool,
      'actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    )
  const fenced = FENCE_PATTERN.exec(trimmed)
  const body = fenced ? (fenced[1] as string).trim() : trimmed
  let decoded: unknown
  try {
    decoded = JSON.parse(body) as unknown
  } catch {
    return fail(tool, 'actions is not valid JSON: give a JSON list of action objects')
  }
  // The decoded structure must meet the same node/depth/plain-JSON limits: the raw JSON string
  // is only one string value in the outer budget walk.
  checkJsonBudget(tool, decoded)
  return decoded
}

const coerceActionItems = (tool: string, raw: unknown): unknown[] => {
  let value = raw
  if (value === undefined || value === '')
    fail(
      tool,
      'actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    )
  if (typeof value === 'string') value = parseActionJson(tool, value as string)
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    if (
      !Object.hasOwn(value, 'kind') &&
      !Object.hasOwn(value, 'action') &&
      keys.length === 1 &&
      keys[0] === 'actions'
    )
      value = value.actions
    else value = [value]
  }
  if (!Array.isArray(value)) fail(tool, 'actions must be a list of action objects')
  const items = value as unknown[]
  if (items.length === 0) fail(tool, 'actions is empty; give at least one action')
  if (items.length > BROWSER_ACT_MAX_ACTIONS)
    fail(
      tool,
      `at most ${BROWSER_ACT_MAX_ACTIONS} actions per call, got ${items.length}; split the batch`
    )
  return items
}

/** Validates the strict JSON type/range of one present action field before any precedence. */
const validateActionField = (
  failAction: (message: string) => never,
  key: string,
  value: unknown
): void => {
  if (Object.hasOwn(NUMBER_FIELDS, key)) {
    const range = NUMBER_FIELDS[key]!
    if (typeof value !== 'number' || !Number.isFinite(value))
      failAction(`field '${key}' must be a number`)
    const number = value as number
    if (number < range.min || number > range.max)
      failAction(`field '${key}' must be between ${range.min} and ${range.max}`)
    return
  }
  if (Object.hasOwn(BOOL_NEUTRALS, key)) {
    if (typeof value !== 'boolean') failAction(`field '${key}' must be true or false`)
    return
  }
  if (key === 'ref' || key === 'to') {
    if (typeof value !== 'string') failAction(`field '${key}' must be a string`)
    if (value !== '' && !isBrowserRef(value))
      failAction(`field '${key}' must be a ref from a snapshot, like 'e12' or 'f2e12'`)
    return
  }
  if (key === 'secret') {
    if (typeof value !== 'string') failAction("field 'secret' must be a string")
    if (value !== '')
      failAction(
        "field 'secret' is not supported in this release (browser secrets are not available); use 'text' or remove it"
      )
    return
  }
  if (key === 'button') {
    if (typeof value !== 'string' || !BUTTONS.includes(value as BrowserButton))
      failAction(`field 'button' must be one of ${BUTTONS.join(', ')}`)
    return
  }
  if (key === 'modifiers') {
    if (
      !Array.isArray(value) ||
      value.some((item) => typeof item !== 'string' || !MODIFIERS.includes(item as BrowserModifier))
    )
      failAction(`field 'modifiers' must list keys from ${MODIFIERS.join(', ')}`)
    return
  }
  if (key === 'values') {
    if (!Array.isArray(value))
      failAction("field 'values' must be a non-empty list of option labels")
    if (
      (value as unknown[]).length > 0 &&
      (value as unknown[]).some((item) => typeof item !== 'string')
    )
      failAction("field 'values' must be a non-empty list of option labels")
    return
  }
  if (key === 'files') {
    if (!Array.isArray(value))
      failAction("field 'files' must list indexes into the call's 'files' argument")
    for (const item of value as unknown[]) {
      if (typeof item !== 'number' || !Number.isInteger(item))
        failAction("field 'files' must contain integer indexes")
    }
    return
  }
  if (typeof value !== 'string') failAction(`field '${key}' must be a string`)
  const text = value as string
  if (key === 'key') {
    if (text.length > BROWSER_KEY_MAX_CHARS)
      failAction(`field 'key' is longer than ${BROWSER_KEY_MAX_CHARS} characters`)
    if (text !== '' && text.trim() === '') failAction("field 'key' must not be empty")
    return
  }
  if (text.length > BROWSER_TEXT_MAX_CHARS)
    failAction(`field '${key}' is longer than ${BROWSER_TEXT_MAX_CHARS} characters`)
}

const parseActAction = (
  tool: string,
  item: unknown,
  index: number,
  fileCount: number
): BrowserAction => {
  const where = `actions[${index}]`
  const failItem = (message: string): never => fail(tool, `${where}: ${message}`)
  if (!isPlainObject(item)) failItem('each action must be a JSON object')
  const copy: Record<string, unknown> = { ...(item as Record<string, unknown>) }
  let kindValue: unknown = undefined
  if (Object.hasOwn(copy, 'kind')) {
    kindValue = copy.kind
    delete copy.kind
  } else if (Object.hasOwn(copy, 'action')) {
    kindValue = copy.action
    delete copy.action
  }
  if (typeof kindValue !== 'string' || kindValue === '')
    failItem(`missing 'kind'; one of ${ACTION_KINDS.join(', ')}`)
  const kind = kindValue as BrowserActionKind
  if (!ACTION_KINDS.includes(kind))
    failItem(`unknown kind '${String(kind)}'; one of ${ACTION_KINDS.join(', ')}`)
  const failAction = (message: string): never => fail(tool, `${where} (${kind}): ${message}`)
  for (const key of Object.keys(copy)) {
    if (!ALL_ACTION_FIELDS.includes(key))
      failAction(`unknown field '${key}'; allowed: ${ACTION_FIELDS[kind].join(', ') || 'none'}`)
  }
  for (const key of Object.keys(copy)) validateActionField(failAction, key, copy[key])

  const given = (key: string): boolean =>
    Object.hasOwn(copy, key) && !isNeutralValue(key, copy[key])
  // KT precedence: a given ref / to wins over coordinates, scroll ref over offsets, secret over
  // text (secret is refused above), wait takes text, then text_gone, then seconds.
  if (given('ref')) {
    delete copy.x
    delete copy.y
  }
  if (given('to')) {
    delete copy.to_x
    delete copy.to_y
  }
  if (kind === 'scroll' && given('ref')) {
    delete copy.dx
    delete copy.dy
  }
  if (kind === 'wait') {
    const order = ['text', 'text_gone', 'seconds'] as const
    const first = order.find((key) => given(key))
    for (const key of order) if (key !== first) delete copy[key]
  }
  // Neutral-first coordinate policy (matches KT's strict neutral values): a pair whose values are
  // both neutral (0, 0) counts as not given; a pair with at least one non-zero value stays a real
  // CSS-pixel coordinate, including a single zero. The page origin can only be clicked by ref.
  for (const [a, b] of PAIRS) {
    if (!given(a) && !given(b)) {
      delete copy[a]
      delete copy[b]
    }
  }
  for (const key of Object.keys(copy)) {
    if (key === 'text' && kind === 'type') continue
    if (PAIRED_KEYS.has(key)) continue
    if (isNeutralValue(key, copy[key])) delete copy[key]
  }
  for (const key of Object.keys(copy)) {
    if (!ACTION_FIELDS[kind].includes(key)) {
      const neutral = Object.hasOwn(NUMBER_FIELDS, key)
        ? JSON.stringify(NUMBER_FIELDS[key]!.neutral)
        : Object.hasOwn(BOOL_NEUTRALS, key)
          ? JSON.stringify(BOOL_NEUTRALS[key])
          : key === 'button'
            ? '"left"'
            : key === 'modifiers' || key === 'values' || key === 'files'
              ? '[]'
              : '""'
      failAction(`field '${key}' does not apply to ${kind}; set it to ${neutral} or remove it`)
    }
  }

  const str = (key: string): string | undefined =>
    Object.hasOwn(copy, key) ? (copy[key] as string) : undefined
  const num = (key: string): number | undefined =>
    Object.hasOwn(copy, key) ? (copy[key] as number) : undefined
  const bool = (key: string): boolean | undefined =>
    Object.hasOwn(copy, key) ? (copy[key] as boolean) : undefined
  const pointOrRef = (
    refKey: string,
    xKey: string,
    yKey: string,
    message: string
  ): Record<string, unknown> => {
    const ref = str(refKey)
    if (ref !== undefined) return { [refKey === 'to' ? 'to' : 'ref']: ref }
    if (Object.hasOwn(copy, xKey) || Object.hasOwn(copy, yKey)) {
      const x = num(xKey)
      const y = num(yKey)
      if (x !== undefined && y !== undefined)
        return { [xKey === 'to_x' ? 'toX' : 'x']: x, [yKey === 'to_y' ? 'toY' : 'y']: y }
    }
    return failAction(message)
  }

  switch (kind) {
    case 'click': {
      const point = pointOrRef(
        'ref',
        'x',
        'y',
        "field 'ref' is required (or 'x' and 'y' in CSS pixels)"
      )
      return deepFreeze({
        kind: 'click',
        ...point,
        button: (str('button') ?? 'left') as BrowserButton,
        double: bool('double') ?? false,
        modifiers: [...((copy.modifiers as BrowserModifier[] | undefined) ?? [])]
      })
    }
    case 'type': {
      const ref = str('ref')
      if (ref === undefined) failAction("field 'ref' is required")
      return deepFreeze({
        kind: 'type',
        ref: ref as string,
        text: str('text') ?? '',
        submit: bool('submit') ?? false,
        slowly: bool('slowly') ?? false
      })
    }
    case 'select': {
      const ref = str('ref')
      if (ref === undefined) failAction("field 'ref' is required")
      const values = copy.values as string[] | undefined
      if (!values || values.length === 0)
        failAction("field 'values' must be a non-empty list of option labels")
      return deepFreeze({ kind: 'select', ref: ref as string, values: [...(values as string[])] })
    }
    case 'check': {
      const ref = str('ref')
      if (ref === undefined) failAction("field 'ref' is required")
      return deepFreeze({ kind: 'check', ref: ref as string, checked: bool('checked') ?? true })
    }
    case 'press': {
      const key = str('key')
      if (key === undefined) failAction("field 'key' is required")
      const ref = str('ref')
      return deepFreeze({
        kind: 'press',
        key: key as string,
        ...(ref ? { ref } : {})
      })
    }
    case 'hover': {
      const point = pointOrRef(
        'ref',
        'x',
        'y',
        "field 'ref' is required (or 'x' and 'y' in CSS pixels)"
      )
      return deepFreeze({ kind: 'hover', ...point })
    }
    case 'scroll': {
      const ref = str('ref')
      if (ref !== undefined) return deepFreeze({ kind: 'scroll', ref })
      const dx = num('dx') ?? 0
      const dy = num('dy') ?? (Object.hasOwn(copy, 'dx') ? 0 : 600)
      return deepFreeze({ kind: 'scroll', dx, dy })
    }
    case 'drag': {
      const start = pointOrRef(
        'ref',
        'x',
        'y',
        "field 'ref' is required (or 'x' and 'y' in CSS pixels)"
      )
      const end = pointOrRef(
        'to',
        'to_x',
        'to_y',
        "field 'to' is required (or 'to_x' and 'to_y' in CSS pixels)"
      )
      return deepFreeze({ kind: 'drag', ...start, ...end })
    }
    case 'upload': {
      const ref = str('ref')
      if (ref === undefined) failAction("field 'ref' is required")
      const files = copy.files as number[] | undefined
      if (!files || files.length === 0)
        failAction("field 'files' must list indexes into the call's 'files' argument")
      for (const index of files as number[]) {
        if (index < 0 || index >= fileCount)
          failAction(
            `file index ${index} is out of range: the call's 'files' argument has ${fileCount} entr${fileCount === 1 ? 'y' : 'ies'}`
          )
      }
      return deepFreeze({ kind: 'upload', ref: ref as string, files: [...(files as number[])] })
    }
    case 'wait': {
      const text = str('text')
      if (text !== undefined) return deepFreeze({ kind: 'wait', text })
      const textGone = str('text_gone')
      if (textGone !== undefined) return deepFreeze({ kind: 'wait', textGone })
      const seconds = num('seconds')
      if (seconds !== undefined) return deepFreeze({ kind: 'wait', seconds })
      return failAction("wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them")
    }
    case 'dialog': {
      const text = str('text')
      return deepFreeze({
        kind: 'dialog',
        accept: bool('accept') ?? true,
        ...(text !== undefined ? { text } : {})
      })
    }
  }
}

const parseAct = (tool: string, args: Record<string, unknown>): BrowserActCommand => {
  unknownArguments(tool, args, ['actions', 'files', 'tab'])
  const files = parseFiles(tool, args)
  const tab = optionalTab(tool, args)
  const items = coerceActionItems(tool, Object.hasOwn(args, 'actions') ? args.actions : undefined)
  const actions = items.map((item, index) => parseActAction(tool, item, index, files.length))
  return deepFreeze({
    tool: 'browser_act',
    actions,
    files,
    ...(tab ? { tab } : {})
  })
}

// ---------------------------------------------------------------- entry point

/**
 * Validate model arguments for `tool` and return the frozen normalized command. Throws
 * BrowserContractError with a `browser_<tool>: …` message for anything malformed; never throws
 * for anything that only a backend could know (policy, page state, file existence, approvals).
 */
export function parseBrowserCommand(tool: string, args: unknown): BrowserCommand {
  if (!isBrowserToolName(tool))
    throw new BrowserContractError(`unknown browser tool '${String(tool)}'`)
  checkJsonBudget(tool, args)
  if (!isPlainObject(args)) fail(tool, 'arguments must be a plain JSON object')
  switch (tool) {
    case 'browser_navigate':
      return parseNavigate(tool, args)
    case 'browser_snapshot':
      return parseSnapshot(tool, args)
    case 'browser_act':
      return parseAct(tool, args)
    case 'browser_screenshot':
      return parseScreenshot(tool, args)
    case 'browser_tabs':
      return parseTabs(tool, args)
    case 'browser_eval':
      return parseEval(tool, args)
  }
}

// ---------------------------------------------------------------- LLM tool definitions

const tabSchema = (): Record<string, unknown> => ({
  type: 'string',
  description: 'Tab id; "" = active tab'
})

const actActionSchema = (): Record<string, unknown> => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: [...ACTION_KINDS] },
    ref: { type: 'string', default: '' },
    text: { type: 'string', default: '' },
    secret: {
      type: 'string',
      default: '',
      description: 'Not supported in this release; a non-empty value is refused.'
    },
    submit: { type: 'boolean', default: false },
    slowly: { type: 'boolean', default: false },
    values: {
      type: 'array',
      items: { type: 'string' },
      default: [],
      description: 'For select: visible option labels (e.g. ["Two"]), not HTML value attributes.'
    },
    checked: {
      type: 'boolean',
      default: true,
      description: 'Default true; the unused-field neutral value is true.'
    },
    key: { type: 'string', default: '' },
    x: { type: 'number', default: 0 },
    y: { type: 'number', default: 0 },
    button: { type: 'string', enum: [...BUTTONS], default: 'left' },
    double: { type: 'boolean', default: false },
    modifiers: { type: 'array', items: { type: 'string' }, default: [] },
    dx: { type: 'number', default: 0 },
    dy: { type: 'number', default: 0 },
    to: { type: 'string', default: '' },
    to_x: { type: 'number', default: 0 },
    to_y: { type: 'number', default: 0 },
    files: { type: 'array', items: { type: 'integer' }, default: [] },
    seconds: { type: 'number', default: 0 },
    text_gone: { type: 'string', default: '' },
    accept: {
      type: 'boolean',
      default: true,
      description: 'Default true; the unused-field neutral value is true.'
    }
  },
  required: ['kind']
})

const toolDefinitions = (): LLMFunctionTool[] => [
  {
    name: 'browser_navigate',
    description:
      'Open a URL in the browser, or go back, forward or reload. Use it to start browsing or change page; returns the page text with element refs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'URL for goto; ignored for other actions' },
        action: {
          type: 'string',
          enum: ['goto', 'back', 'forward', 'reload'],
          description: 'Default goto'
        },
        tab: tabSchema()
      }
    }
  },
  {
    name: 'browser_snapshot',
    description:
      'Read the current browser page as an accessibility snapshot with element refs. Use it to reread a page, or narrow it with ref, query or interactive.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: {
          type: 'string',
          description: 'Only this element\'s subtree; "" = whole page'
        },
        depth: {
          type: 'integer',
          minimum: 0,
          description: 'Levels below the root; 0 = no limit'
        },
        query: { type: 'string', description: 'Only lines matching this text; "" = all' },
        interactive: { type: 'boolean', description: 'Only interactive elements' },
        boxes: { type: 'boolean', description: 'Add [box=x,y,w,h] to each element' },
        tab: tabSchema()
      }
    }
  },
  {
    name: 'browser_act',
    description:
      'Run a batch of browser actions by ref. Use it to interact with a page; returns statuses and what changed.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        actions: {
          type: 'array',
          description:
            'Run in order; stops at the first failure. Unused fields: "", 0, [], false; checked and accept use true as their unused value. An all-zero coordinate pair counts as not given (use a ref for the page origin).',
          items: actActionSchema()
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paths upload actions index into; [] = none'
        },
        tab: tabSchema()
      },
      required: ['actions']
    }
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture the browser page or one element as an image. Use it for canvas, charts or layout the snapshot cannot show.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: { type: 'string', description: 'Only this element; wins over full_page' },
        full_page: { type: 'boolean', description: 'Whole page' },
        path: { type: 'string', description: 'Also save the image here; "" = don\'t' },
        tab: tabSchema()
      }
    }
  },
  {
    name: 'browser_tabs',
    description:
      'List, open, select or close browser tabs, or close the browser. Use it to manage pages a site opened or to start over with a fresh browser.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'new', 'select', 'close', 'close_browser'],
          description: 'Default list'
        },
        tab: { type: 'string', description: 'Tab id for select or close; else ""' },
        url: { type: 'string', description: 'URL for new; else ""' }
      }
    }
  },
  {
    name: 'browser_eval',
    description:
      'Run JavaScript in the browser page and return JSON. Use it to read state the snapshot does not show.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        expression: { type: 'string', description: 'JavaScript expression or function' },
        ref: { type: 'string', description: 'Element passed to the function; "" = none' },
        tab: tabSchema()
      },
      required: ['expression']
    }
  }
]

export const BROWSER_TOOL_DEFINITIONS: readonly LLMFunctionTool[] = deepFreeze(toolDefinitions())
