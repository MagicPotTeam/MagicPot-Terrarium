/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/builtins/tools/browser/` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the description texts, result texts and call flow of the six
 * browser tools. Modified for MagicPot.
 */
import type { LLMFunctionTool } from '@shared/llm/nativeTools'
import { isNeutral } from './agentThreadBrowserActions'
import {
  ArgumentError,
  BODY_ARG,
  ERROR_ORIGIN,
  FAILED,
  TAB_ARG,
  boolArg,
  filesList,
  intArg,
  sessionMetadata,
  tabArg,
  textArg,
  wrapUntrusted
} from './agentThreadBrowserResults'
import { BrowserError, KTError } from './agentThreadBrowserErrors'
import { pyRepr } from './agentThreadBrowserSecrets'

export const FILES_ARG = 'files'
export const PATH_ARG = 'path'
const HISTORY_STEPS: readonly string[] = ['back', 'forward', 'reload']

type ToolSpec = Readonly<{
  name: string
  arguments: readonly string[]
  neutral: Readonly<Record<string, unknown>>
  failure: string
}>

const NAVIGATE_ARGUMENTS: readonly string[] = ['url', 'action', TAB_ARG]
const NAVIGATE_NEUTRAL = Object.freeze({ url: '', action: 'goto', [TAB_ARG]: '' })
const SNAPSHOT_ARGUMENTS: readonly string[] = [
  'ref',
  'depth',
  'query',
  'interactive',
  'boxes',
  TAB_ARG
]
const SNAPSHOT_NEUTRAL = Object.freeze({
  ref: '',
  depth: 0,
  query: '',
  interactive: false,
  boxes: false,
  [TAB_ARG]: ''
})
const ACT_ARGUMENTS: readonly string[] = ['actions', FILES_ARG, TAB_ARG]
const ACT_NEUTRAL = Object.freeze({ [FILES_ARG]: [], [TAB_ARG]: '' })
const SCREENSHOT_ARGUMENTS: readonly string[] = ['ref', 'full_page', PATH_ARG, TAB_ARG]
const SCREENSHOT_NEUTRAL = Object.freeze({
  ref: '',
  full_page: false,
  [PATH_ARG]: '',
  [TAB_ARG]: ''
})
const TABS_ARGUMENTS: readonly string[] = ['action', TAB_ARG, 'url']
const TABS_NEUTRAL = Object.freeze({ action: 'list', [TAB_ARG]: '', url: '' })
const EVAL_ARGUMENTS: readonly string[] = ['expression', 'ref', TAB_ARG]
const EVAL_NEUTRAL = Object.freeze({ ref: '', [TAB_ARG]: '' })

export const NAVIGATE_FAILURE = 'the page did not load; the result below says why'
export const ACT_FAILURE = 'an action did not succeed; the statuses below say which and why'
export const EVAL_FAILURE = 'the script did not succeed; the result below says why'
export const SCREENSHOT_FAILURE = 'no screenshot was taken; the result below says why'

export const BROWSER_TOOL_SPECS: readonly ToolSpec[] = Object.freeze([
  Object.freeze({
    name: 'browser_navigate',
    arguments: NAVIGATE_ARGUMENTS,
    neutral: NAVIGATE_NEUTRAL,
    failure: NAVIGATE_FAILURE
  }),
  Object.freeze({
    name: 'browser_snapshot',
    arguments: SNAPSHOT_ARGUMENTS,
    neutral: SNAPSHOT_NEUTRAL,
    failure: FAILED
  }),
  Object.freeze({
    name: 'browser_act',
    arguments: ACT_ARGUMENTS,
    neutral: ACT_NEUTRAL,
    failure: ACT_FAILURE
  }),
  Object.freeze({
    name: 'browser_screenshot',
    arguments: SCREENSHOT_ARGUMENTS,
    neutral: SCREENSHOT_NEUTRAL,
    failure: SCREENSHOT_FAILURE
  }),
  Object.freeze({
    name: 'browser_tabs',
    arguments: TABS_ARGUMENTS,
    neutral: TABS_NEUTRAL,
    failure: FAILED
  }),
  Object.freeze({
    name: 'browser_eval',
    arguments: EVAL_ARGUMENTS,
    neutral: EVAL_NEUTRAL,
    failure: EVAL_FAILURE
  })
])

const specFor = (tool: string): ToolSpec => {
  const spec = BROWSER_TOOL_SPECS.find((item) => item.name === tool)
  if (spec === undefined) throw new Error(`unknown browser tool '${tool}'`)
  return spec
}

const compareCodePoints = (left: string, right: string): number => {
  const a = Array.from(left)
  const b = Array.from(right)
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const diff = (a[index].codePointAt(0) ?? 0) - (b[index].codePointAt(0) ?? 0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

const fail = (_tool: string, message: string): never => {
  throw new ArgumentError(message)
}

const tabSchema = () => ({ type: 'string', description: 'Tab id; "" = active tab' })

const actionSchema = (): Record<string, unknown> => ({
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: [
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
      ]
    },
    ref: { type: 'string' },
    text: { type: 'string' },
    secret: { type: 'string' },
    submit: { type: 'boolean' },
    slowly: { type: 'boolean' },
    values: {
      type: 'array',
      items: { type: 'string' },
      description: 'For select: visible option labels (e.g. ["Two"]), not HTML value attributes.'
    },
    checked: { type: 'boolean' },
    key: { type: 'string' },
    x: { type: 'number' },
    y: { type: 'number' },
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    double: { type: 'boolean' },
    modifiers: { type: 'array', items: { type: 'string' } },
    dx: { type: 'number' },
    dy: { type: 'number' },
    to: { type: 'string' },
    to_x: { type: 'number' },
    to_y: { type: 'number' },
    files: { type: 'array', items: { type: 'integer' } },
    seconds: { type: 'number' },
    text_gone: { type: 'string' },
    accept: { type: 'boolean' }
  },
  required: ['kind']
})

const definitions = (): LLMFunctionTool[] => [
  {
    name: 'browser_navigate',
    description:
      'Open a URL in the browser, or go back, forward or reload. Use it to start browsing or change page; returns the page text with element refs.',
    inputSchema: {
      type: 'object',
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
      properties: {
        ref: { type: 'string', description: 'Only this element\'s subtree; "" = whole page' },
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
      properties: {
        actions: {
          type: 'array',
          description: 'Run in order; stops at the first failure. Unused fields: "", 0, [], false',
          items: actionSchema()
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
      properties: {
        expression: { type: 'string', description: 'JavaScript expression or function' },
        ref: { type: 'string', description: 'Element passed to the function; "" = none' },
        tab: tabSchema()
      },
      required: ['expression']
    }
  }
]

export const BROWSER_TOOL_DEFINITIONS: readonly LLMFunctionTool[] = Object.freeze(definitions())

export const checkNames = (tool: string, args: Readonly<Record<string, unknown>>): void => {
  const spec = specFor(tool)
  const allowed = new Set<string>([...spec.arguments, BODY_ARG])
  const unknown = Object.keys(args)
    .filter((key) => !allowed.has(key) && !key.startsWith('_'))
    .sort(compareCodePoints)
  const first = unknown[0]
  if (first !== undefined) {
    fail(tool, `unknown argument ${pyRepr(first)}; this tool takes ${spec.arguments.join(', ')}`)
  }
}

export type ToolPathDeps = Readonly<{
  resolvePath(raw: string): string
  guard: ((path: string) => string | null) | null
  isFile(path: string): boolean
}>

export const guardedPath = (raw: string, name: string, deps: ToolPathDeps): string => {
  const path = deps.resolvePath(raw)
  if (deps.guard !== null) {
    const message = deps.guard(path)
    if (message) throw new ArgumentError(`${name}: ${message}`)
  }
  return path
}

type Parser = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  deps?: ToolPathDeps
) => Record<string, unknown>

const parseNavigate: Parser = (tool, args) => {
  const action = textArg(args, 'action')
  if (action !== null && !HISTORY_STEPS.some((step) => step === action)) {
    fail(tool, `action must be one of goto, ${HISTORY_STEPS.join(', ')}; got ${pyRepr(action)}`)
  }
  let url: string | null = null
  if (action === null) {
    url = textArg(args, 'url') ?? textArg(args, BODY_ARG)
    if (url === null) {
      fail(
        tool,
        'url is required for action goto; give a url, or set action to back, forward or reload'
      )
    }
  }
  return { url, action, tab_id: tabArg(args) }
}

const parseSnapshot: Parser = (tool, args) => {
  const depth = intArg(args, 'depth')
  return {
    ref: textArg(args, 'ref'),
    ...(depth !== null ? { depth } : {}),
    query: textArg(args, 'query'),
    interactive: boolArg(args, 'interactive'),
    boxes: boolArg(args, 'boxes'),
    tab_id: tabArg(args)
  }
}

const parseTabs: Parser = (tool, args) => {
  const action = textArg(args, 'action') ?? textArg(args, BODY_ARG) ?? 'list'
  if (
    action !== 'list' &&
    action !== 'new' &&
    action !== 'select' &&
    action !== 'close' &&
    action !== 'close_browser'
  ) {
    fail(
      tool,
      `action must be one of list, new, select, close, close_browser; got ${pyRepr(action)}`
    )
  }
  const tab = tabArg(args)
  const url = textArg(args, 'url')
  if (action === 'select' && tab === null) {
    fail(
      tool,
      'select needs tab, a tab id such as t2; call browser_tabs with action list to see them'
    )
  }
  if (url !== null && action !== 'new') {
    fail(tool, 'url applies to action new; set url to "" or action to new')
  }
  if (tab !== null && action !== 'select' && action !== 'close') {
    fail(tool, 'tab applies to action select or close; set tab to "" or action to select or close')
  }
  return { action, tab, url }
}

const parseEval: Parser = (tool, args) => {
  let expression: unknown = args.expression
  if (expression === null || expression === undefined || expression === '') {
    expression = args[BODY_ARG]
  }
  if (typeof expression !== 'string' || expression.trim() === '') {
    fail(tool, 'expression is required: a JavaScript expression or function')
  }
  return {
    expression,
    ref: textArg(args, 'ref'),
    tab_id: tabArg(args)
  }
}

const parseAct: Parser = (tool, args, deps) => {
  let actions: unknown = args.actions
  if (actions === null || actions === undefined || actions === '') actions = args[BODY_ARG]
  if (actions === null || actions === undefined || actions === '')
    fail(
      tool,
      'actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    )
  const files: string[] = []
  const rawFiles = filesList(args[FILES_ARG])
  for (let index = 0; index < rawFiles.length; index += 1) {
    const raw = rawFiles[index]
    if (deps === undefined) throw new Error('path dependencies are required for upload files')
    const path = guardedPath(raw, `files[${index}]`, deps)
    if (!deps.isFile(path)) fail(tool, `files[${index}]: ${path} is not a file`)
    files.push(path)
  }
  return { actions, files, tab_id: tabArg(args) }
}

const parseScreenshot: Parser = (tool, args, deps) => {
  const ref = textArg(args, 'ref')
  const fullPage = boolArg(args, 'full_page') && ref === null
  const rawPath = textArg(args, PATH_ARG)
  let path: string | null = null
  if (rawPath !== null) {
    if (deps === undefined) throw new Error('path dependencies are required for screenshot path')
    path = guardedPath(rawPath, PATH_ARG, deps)
  }
  return { ref, full_page: fullPage, path, tab_id: tabArg(args) }
}

const parsers: Readonly<Record<string, Parser>> = Object.freeze({
  browser_navigate: parseNavigate,
  browser_snapshot: parseSnapshot,
  browser_act: parseAct,
  browser_screenshot: parseScreenshot,
  browser_tabs: parseTabs,
  browser_eval: parseEval
})

export const callFor = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  deps?: ToolPathDeps
): Record<string, unknown> => {
  const spec = specFor(tool)
  checkNames(tool, args)
  // Build `given` with own data properties only: assigning a model-sent "__proto__" key would
  // replace the prototype and let the parsers read arguments KT never sees.
  const given: Record<string, unknown> = Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) => !(Object.hasOwn(spec.neutral, key) && isNeutral(value, spec.neutral[key]))
    )
  )
  const parser = parsers[tool]
  if (parser === undefined) throw new Error(`unknown browser tool '${tool}'`)
  return parser(tool, given, deps)
}

export type BrowserToolSessionResult = Readonly<{
  text: string
  isError: boolean
  meta: Readonly<Record<string, unknown>>
}>

export type BrowserToolResult = Readonly<{
  output: string
  error: string | null
  exitCode: number | null
  metadata: Readonly<Record<string, unknown>>
}>

export const failureFor = (tool: string): string => {
  const spec = BROWSER_TOOL_SPECS.find((item) => item.name === tool)
  return spec === undefined ? FAILED : spec.failure
}

const isSessionResult = (value: unknown): value is BrowserToolSessionResult =>
  value !== null &&
  typeof value === 'object' &&
  'text' in value &&
  typeof value.text === 'string' &&
  'isError' in value &&
  typeof value.isError === 'boolean' &&
  'meta' in value &&
  value.meta !== null &&
  typeof value.meta === 'object'

export const toResult = (tool: string, result: BrowserToolSessionResult): BrowserToolResult => {
  const meta = { tool, ok: !result.isError, ...result.meta }
  const metadata = sessionMetadata(meta)
  if (result.isError) {
    return {
      output: result.text,
      error: failureFor(tool),
      exitCode: null,
      metadata
    }
  }
  return { output: result.text, error: null, exitCode: 0, metadata }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const pythonErrorName = (error: unknown): string => {
  if (error instanceof KTError) return error.name
  if (error instanceof Error) {
    if (error.name && error.name !== 'Error') return error.name
    const constructorName = error.constructor.name
    return constructorName || 'Exception'
  }
  if (error === null) return 'NoneType'
  if (typeof error === 'string') return 'str'
  if (typeof error === 'number') return Number.isInteger(error) ? 'int' : 'float'
  if (typeof error === 'boolean') return 'bool'
  if (typeof error === 'bigint') return 'int'
  if (Array.isArray(error)) return 'list'
  if (typeof error === 'object') return 'dict'
  return typeof error
}

export const errorResult = (
  tool: string,
  error: unknown,
  token?: string | null
): BrowserToolResult => {
  if (error instanceof ArgumentError) {
    return { output: '', error: `${tool}: ${errorText(error)}`, exitCode: null, metadata: {} }
  }
  if (error instanceof BrowserError) {
    let text = `${tool}: ${errorText(error)}`
    if (error.detail && token) text += `\n${wrapUntrusted(error.detail, ERROR_ORIGIN, token)}`
    const meta = { tool, ok: false, error: pythonErrorName(error) }
    return {
      output: '',
      error: text,
      exitCode: null,
      metadata: sessionMetadata(meta)
    }
  }
  if (error instanceof KTError) {
    return { output: '', error: `${tool}: ${errorText(error)}`, exitCode: null, metadata: {} }
  }
  return {
    output: '',
    error: `${tool} failed unexpectedly (${pythonErrorName(error)}); take a snapshot to see the browser's state`,
    exitCode: null,
    metadata: {}
  }
}

export const wrapToolResult = (
  tool: string,
  input: BrowserToolSessionResult | unknown,
  token?: string | null
): BrowserToolResult => {
  if (isSessionResult(input)) return toResult(tool, input)
  return errorResult(tool, input, token)
}

export const toModelText = (result: BrowserToolResult): string => {
  const output = result.output ?? ''
  if (result.error) {
    return output ? `Error: ${result.error}\n${output}` : `Error: ${result.error}`
  }
  return output
}
