/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `tests/unit/builtins/tools/browser/test_strict_args.py` and
 * `src/kohakuterrarium/browser/actions.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: test cases and expected error texts. Modified for MagicPot.
 */
import { describe, expect, it } from 'vitest'
import {
  BROWSER_ACT_MAX_ACTIONS,
  BROWSER_ARGS_MAX_BYTES,
  BROWSER_FILES_MAX,
  BROWSER_PAGE_CONTENT_TRUST,
  BROWSER_PATH_MAX_CHARS,
  BROWSER_TEXT_MAX_CHARS,
  BROWSER_TOOL_DEFINITIONS,
  BROWSER_TOOL_NAMES,
  BROWSER_TOOL_RISKS,
  BROWSER_WAIT_MAX_SECONDS,
  BrowserContractError,
  isBrowserRef,
  isBrowserTabId,
  isBrowserToolName,
  parseBrowserCommand,
  type BrowserAction,
  type BrowserCommand
} from './agentThreadBrowserContract'

const ACT = 'browser_act'

const parse = (tool: string, args: unknown) => parseBrowserCommand(tool, args)
const rejects = (tool: string, args: unknown, pattern?: RegExp) => {
  const actual = tool === ACT && Array.isArray(args) ? { actions: args } : args
  let thrown: unknown
  try {
    parse(tool, actual)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(BrowserContractError)
  if (pattern) expect((thrown as Error).message).toMatch(pattern)
  return thrown as BrowserContractError
}
const act = (actions: unknown, extra: Record<string, unknown> = {}) =>
  parse(ACT, { actions, ...extra }) as Extract<BrowserCommand, { tool: 'browser_act' }>
const oneAction = (action: unknown, extra: Record<string, unknown> = {}): BrowserAction =>
  act([action], extra).actions[0] as BrowserAction

const read = (command: BrowserCommand): Record<string, unknown> =>
  JSON.parse(JSON.stringify(command)) as Record<string, unknown>

const expectDeepFrozen = (value: unknown, seen = new Set<unknown>()): void => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  expect(Object.isFrozen(value)).toBe(true)
  for (const child of Object.values(value as Record<string, unknown>)) expectDeepFrozen(child, seen)
}

describe('browser tool registry', () => {
  it('lists exactly the six KT browser tools, frozen', () => {
    expect(BROWSER_TOOL_NAMES).toEqual([
      'browser_navigate',
      'browser_snapshot',
      'browser_act',
      'browser_screenshot',
      'browser_tabs',
      'browser_eval'
    ])
    expect(Object.isFrozen(BROWSER_TOOL_NAMES)).toBe(true)
    expect(isBrowserToolName('browser_act')).toBe(true)
    expect(isBrowserToolName('browser_read')).toBe(false)
    expect(isBrowserToolName('__proto__')).toBe(false)
  })

  it('publishes one frozen LLM function definition per tool with strict top-level schemas', () => {
    expect(BROWSER_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([...BROWSER_TOOL_NAMES])
    expect(Object.isFrozen(BROWSER_TOOL_DEFINITIONS)).toBe(true)
    const byName = new Map(BROWSER_TOOL_DEFINITIONS.map((tool) => [tool.name, tool]))
    for (const tool of BROWSER_TOOL_DEFINITIONS) {
      expectDeepFrozen(tool)
      expect(tool.description.length).toBeLessThanOrEqual(160)
      expect(tool.inputSchema.type).toBe('object')
    }
    const props = (name: string) =>
      Object.keys((byName.get(name)!.inputSchema.properties ?? {}) as Record<string, unknown>)
    expect(props('browser_navigate')).toEqual(['url', 'action', 'tab'])
    expect(props('browser_snapshot')).toEqual([
      'ref',
      'depth',
      'query',
      'interactive',
      'boxes',
      'tab'
    ])
    expect(props('browser_act')).toEqual(['actions', 'files', 'tab'])
    expect(props('browser_screenshot')).toEqual(['ref', 'full_page', 'path', 'tab'])
    expect(props('browser_tabs')).toEqual(['action', 'tab', 'url'])
    expect(props('browser_eval')).toEqual(['expression', 'ref', 'tab'])
    expect(byName.get('browser_act')!.inputSchema.required).toEqual(['actions'])
    expect(byName.get('browser_eval')!.inputSchema.required).toEqual(['expression'])
    for (const name of BROWSER_TOOL_NAMES) {
      if (name === 'browser_act' || name === 'browser_eval') continue
      expect(byName.get(name)!.inputSchema.required).toBeUndefined()
    }
    const action = (
      byName.get('browser_act')!.inputSchema.properties as {
        actions: { items: { properties: Record<string, { enum?: unknown }>; required: string[] } }
      }
    ).actions.items
    expect(action.required).toEqual(['kind'])
    expect(action.properties.kind.enum).toEqual([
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
    expect(action.properties.button.enum).toEqual(['left', 'right', 'middle'])
  })

  it('publishes precise risk labels and the untrusted page-content trust value', () => {
    expect(Object.isFrozen(BROWSER_TOOL_RISKS)).toBe(true)
    expect(Object.keys(BROWSER_TOOL_RISKS)).toEqual([...BROWSER_TOOL_NAMES])
    expect(BROWSER_TOOL_RISKS.browser_act).not.toBe('read')
    expect(BROWSER_TOOL_RISKS.browser_eval).not.toBe('read')
    expect(BROWSER_TOOL_RISKS.browser_navigate).not.toBe('read')
    expect(BROWSER_TOOL_RISKS.browser_snapshot).toBe('read')
    expect(BROWSER_PAGE_CONTENT_TRUST).toBe('untrusted')
  })

  it('refuses unknown tool names and non-object arguments', () => {
    rejects('browser_read', {}, /unknown browser tool/)
    rejects('__proto__', {}, /unknown browser tool/)
    rejects('browser_navigate', null, /JSON object/)
    rejects('browser_navigate', [], /JSON object/)
    rejects('browser_navigate', 'http://a.test', /JSON object/)
  })

  it('rejects unknown argument names including prototype-shaped keys', () => {
    rejects(
      'browser_navigate',
      { url: 'http://a.test', cdp: { method: 'Runtime.evaluate' } },
      /unknown argument 'cdp'/
    )
    const protoKey = JSON.parse('{"url":"http://a.test","__proto__":{"x":1}}') as unknown
    rejects('browser_navigate', protoKey, /unknown argument '__proto__'/)
    rejects('browser_navigate', { constructor: 'x' }, /unknown argument 'constructor'/)
    rejects('browser_navigate', { hasOwnProperty: 'x' }, /unknown argument 'hasOwnProperty'/)
    const inherited = Object.create({ url: 'http://a.test' }) as unknown
    rejects('browser_navigate', inherited, /plain JSON object/)
  })

  it('rejects over-budget or deeply nested inputs before interpreting them', () => {
    expect(BROWSER_ARGS_MAX_BYTES).toBe(128 * 1024)
    rejects(
      'browser_act',
      { actions: `[{"kind":"click","ref":"e1"}]${' '.repeat(BROWSER_ARGS_MAX_BYTES)}` },
      /larger than/
    )
    let deep: unknown = 'x'
    for (let i = 0; i < 40; i++) deep = [deep]
    rejects('browser_navigate', { url: deep }, /nested too deeply/)
    rejects('browser_navigate', { url: 'http://a.test', extra: undefined }, /unsupported value/)
  })
})

describe('browser_navigate contract', () => {
  it('defaults to goto and requires a url only for goto', () => {
    rejects('browser_navigate', {}, /url is required for action goto/)
    expect(parse('browser_navigate', { url: '  http://a.test/x  ' })).toEqual({
      tool: 'browser_navigate',
      action: 'goto',
      url: 'http://a.test/x'
    })
    expect(parse('browser_navigate', { url: 'http://a.test', action: 'goto' })).toEqual({
      tool: 'browser_navigate',
      action: 'goto',
      url: 'http://a.test'
    })
    for (const action of ['back', 'forward', 'reload'] as const) {
      expect(
        parse('browser_navigate', {
          url: 'http://ignored.test/',
          action,
          tab: ''
        })
      ).toEqual({ tool: 'browser_navigate', action })
    }
    expect(parse('browser_navigate', { url: 'http://a.test', tab: 't12' })).toEqual({
      tool: 'browser_navigate',
      action: 'goto',
      url: 'http://a.test',
      tab: 't12'
    })
  })

  it('rejects malformed navigate values', () => {
    rejects(
      'browser_navigate',
      { url: 'http://a.test', action: 'open' },
      /action must be one of goto, back, forward, reload/
    )
    rejects('browser_navigate', { url: 7 }, /url must be a string/)
    rejects('browser_navigate', { url: 'http://a.test/\u0007' }, /url contains control characters/)
    rejects(
      'browser_navigate',
      { url: `http://a.test/${'a'.repeat(BROWSER_PATH_MAX_CHARS)}` },
      /url is longer than/
    )
    rejects('browser_navigate', { url: 'http://a.test', tab: 't0' }, /tab must be a tab id/)
    rejects('browser_navigate', { url: 'http://a.test', tab: 't1x' }, /tab must be a tab id/)
    rejects('browser_navigate', { url: 'http://a.test', tab: 2 }, /tab must be a string/)
    expect(isBrowserTabId('t1')).toBe(true)
    expect(isBrowserTabId('t99')).toBe(true)
    expect(isBrowserTabId('t0')).toBe(false)
    expect(isBrowserTabId('')).toBe(false)
  })
})

describe('browser_snapshot contract', () => {
  it('normalizes defaults and accepts a neutral-filled strict call identically to the minimal call', () => {
    const minimal = parse('browser_snapshot', {})
    expect(minimal).toEqual({
      tool: 'browser_snapshot',
      interactive: false,
      boxes: false
    })
    expect(
      parse('browser_snapshot', {
        ref: '',
        depth: 0,
        query: '',
        interactive: false,
        boxes: false,
        tab: ''
      })
    ).toEqual(minimal)
  })

  it('validates filters, refs and boolean types strictly', () => {
    expect(
      parse('browser_snapshot', {
        ref: 'f2e12',
        depth: 3,
        query: '  Save  ',
        interactive: true,
        boxes: true,
        tab: 't3'
      })
    ).toEqual({
      tool: 'browser_snapshot',
      ref: 'f2e12',
      depth: 3,
      query: 'Save',
      interactive: true,
      boxes: true,
      tab: 't3'
    })
    for (const ref of ['e1', 'e0', 'f0e0', 'f12e34']) {
      expect(isBrowserRef(ref)).toBe(true)
      expect(parse('browser_snapshot', { ref })).toMatchObject({ ref })
    }
    for (const ref of ['E1', 'e', 'f1', 'f1e', 'e-1', 'x1', 'e1 ', 'f1e2e3']) {
      expect(isBrowserRef(ref)).toBe(false)
      rejects('browser_snapshot', { ref }, /ref must be a ref from a snapshot/)
    }
    rejects('browser_snapshot', { depth: -1 }, /depth must be a whole number of at least 1/)
    rejects('browser_snapshot', { depth: 1.5 }, /depth must be a whole number of at least 1/)
    rejects('browser_snapshot', { depth: '2' }, /depth must be a whole number of at least 1/)
    rejects('browser_snapshot', { depth: Number.NaN }, /depth must be a whole number of at least 1/)
    rejects('browser_snapshot', { depth: true }, /depth must be a whole number of at least 1/)
    rejects('browser_snapshot', { interactive: 'true' }, /interactive must be true or false/)
    rejects('browser_snapshot', { boxes: 1 }, /boxes must be true or false/)
    rejects(
      'browser_snapshot',
      { query: 'x'.repeat(10001) },
      /query is longer than 10000 characters/
    )
    rejects('browser_snapshot', { query: 5 }, /query must be a string/)
    rejects('browser_snapshot', { tab: 'bad' }, /tab must be a tab id/)
    rejects('browser_snapshot', { depth: 0, hidden: true }, /unknown argument 'hidden'/)
  })
})

describe('browser_screenshot contract', () => {
  it('normalizes defaults and lets ref win over full_page like KT', () => {
    const minimal = parse('browser_screenshot', {})
    expect(minimal).toEqual({ tool: 'browser_screenshot', fullPage: false })
    expect(parse('browser_screenshot', { ref: '', full_page: false, path: '', tab: '' })).toEqual(
      minimal
    )
    expect(parse('browser_screenshot', { ref: 'e2', full_page: true })).toEqual({
      tool: 'browser_screenshot',
      ref: 'e2',
      fullPage: false
    })
    expect(parse('browser_screenshot', { full_page: true, path: '  shots/a.png  ' })).toEqual({
      tool: 'browser_screenshot',
      fullPage: true,
      path: 'shots/a.png'
    })
  })

  it('validates lexical path bounds only, without claiming filesystem authority', () => {
    const long = `${'a'.repeat(BROWSER_PATH_MAX_CHARS - 4)}.png`
    expect(parse('browser_screenshot', { path: long })).toMatchObject({ path: long })
    rejects('browser_screenshot', { path: `${long}a` }, /path is longer than 4096 characters/)
    rejects('browser_screenshot', { path: 'bad\u0000name.png' }, /path contains control characters/)
    rejects('browser_screenshot', { path: 3 }, /path must be a string/)
    rejects('browser_screenshot', { ref: 'nope' }, /ref must be a ref from a snapshot/)
    rejects('browser_screenshot', { full_page: 'true' }, /full_page must be true or false/)
    // Lexical acceptance only: the contract never checks existence, so an arbitrary path parses.
    expect(parse('browser_screenshot', { path: '/outside/place.png' })).toMatchObject({
      path: '/outside/place.png'
    })
  })
})

describe('browser_tabs contract', () => {
  it('defaults to list and enforces cross-field rules', () => {
    const minimal = parse('browser_tabs', {})
    expect(minimal).toEqual({ tool: 'browser_tabs', action: 'list' })
    expect(parse('browser_tabs', { action: 'list', tab: '', url: '' })).toEqual(minimal)
    expect(parse('browser_tabs', { action: 'select', tab: 't2' })).toEqual({
      tool: 'browser_tabs',
      action: 'select',
      tab: 't2'
    })
    expect(parse('browser_tabs', { action: 'close', tab: 't2' })).toEqual({
      tool: 'browser_tabs',
      action: 'close',
      tab: 't2'
    })
    expect(parse('browser_tabs', { action: 'close' })).toEqual({
      tool: 'browser_tabs',
      action: 'close'
    })
    expect(parse('browser_tabs', { action: 'new', url: ' http://a.test/ ' })).toEqual({
      tool: 'browser_tabs',
      action: 'new',
      url: 'http://a.test/'
    })
    expect(parse('browser_tabs', { action: 'new' })).toEqual({
      tool: 'browser_tabs',
      action: 'new'
    })
    expect(parse('browser_tabs', { action: 'close_browser' })).toEqual({
      tool: 'browser_tabs',
      action: 'close_browser'
    })
    rejects('browser_tabs', { action: 'select' }, /select needs tab/)
    rejects('browser_tabs', { action: 'new', tab: 't1' }, /tab applies to action select or close/)
    rejects('browser_tabs', { action: 'list', tab: 't1' }, /tab applies to action select or close/)
    for (const action of ['list', 'select', 'close', 'close_browser'] as const) {
      rejects(
        'browser_tabs',
        { action, url: 'http://a.test', ...(action === 'select' ? { tab: 't1' } : {}) },
        /url applies to action new/
      )
    }
    rejects(
      'browser_tabs',
      { action: 'refresh' },
      /action must be one of list, new, select, close, close_browser/
    )
    rejects('browser_tabs', { action: 'select', tab: 'x1' }, /tab must be a tab id/)
    rejects(
      'browser_tabs',
      { action: 'new', url: 'http://a.test/\u0000' },
      /url contains control characters/
    )
  })
})

describe('browser_eval contract', () => {
  it('requires a bounded non-empty expression and keeps its text verbatim', () => {
    const expression = '(() => document.title)()'
    expect(parse('browser_eval', { expression })).toEqual({ tool: 'browser_eval', expression })
    expect(parse('browser_eval', { expression, ref: '', tab: '' })).toEqual({
      tool: 'browser_eval',
      expression
    })
    expect(parse('browser_eval', { expression: 'a\n\tb', ref: 'e1', tab: 't2' })).toEqual({
      tool: 'browser_eval',
      expression: 'a\n\tb',
      ref: 'e1',
      tab: 't2'
    })
    rejects('browser_eval', {}, /expression is required/)
    rejects('browser_eval', { expression: '   ' }, /expression is required/)
    rejects('browser_eval', { expression: 7 }, /expression is required/)
    rejects(
      'browser_eval',
      { expression: 'x'.repeat(10001) },
      /expression is longer than 10000 characters/
    )
    expect(parse('browser_eval', { expression: 'x'.repeat(10000) })).toMatchObject({
      expression: 'x'.repeat(10000)
    })
    rejects('browser_eval', { expression: 'a\u0000b' }, /NUL/)
    rejects('browser_eval', { expression: '1', ref: 'bad' }, /ref must be a ref from a snapshot/)
    rejects(
      'browser_eval',
      { expression: '1', method: 'Runtime.evaluate' },
      /unknown argument 'method'/
    )
  })
})

describe('browser_act contract', () => {
  it('accepts an array, strict JSON string, fenced JSON, {actions} wrapper or single object', () => {
    const minimal = act([{ kind: 'click', ref: 'e1' }])
    expect(minimal).toEqual({
      tool: 'browser_act',
      actions: [{ kind: 'click', ref: 'e1', button: 'left', double: false, modifiers: [] }],
      files: []
    })
    const fromString = act('[{"kind":"click","ref":"e1"}]')
    expect(fromString).toEqual(minimal)
    const fenced = act('```json\n[{"kind":"click","ref":"e1"}]\n```')
    expect(fenced).toEqual(minimal)
    const wrapped = act({ actions: [{ kind: 'click', ref: 'e1' }] })
    expect(wrapped).toEqual(minimal)
    const single = act({ kind: 'click', ref: 'e1' })
    expect(single).toEqual(minimal)
  })

  it('refuses prose extraction, malformed JSON, empty and oversized batches', () => {
    rejects(
      ACT,
      { actions: 'First click: [{"kind":"click","ref":"e1"}]' },
      /actions is not valid JSON/
    )
    rejects(ACT, { actions: '[{"kind":"click","ref":"e1"}] trailing' }, /actions is not valid JSON/)
    rejects(ACT, { actions: '' }, /actions is required/)
    rejects(ACT, { actions: [] }, /actions is empty/)
    rejects(ACT, { actions: [1] }, /each action must be a JSON object/)
    rejects(
      ACT,
      {
        actions: [
          { kind: 'click', ref: 'e1' },
          { kind: 'click', ref: 'e2' }
        ],
        extra: true
      },
      /unknown argument/
    )
    rejects(ACT, { files: 'a.txt' }, /files must be a list/)
    expect(BROWSER_ACT_MAX_ACTIONS).toBe(20)
    const many = Array.from({ length: 21 }, (_, i) => ({ kind: 'click', ref: `e${i + 1}` }))
    rejects(ACT, { actions: many }, /at most 20 actions per call, got 21/)
    expect(() => act(many.slice(0, 20))).not.toThrow()
  })

  it('normalizes a fully neutral-filled action set to the minimal call', () => {
    const minimal = act([{ kind: 'click', ref: 'e1' }])
    const filled = act([
      {
        kind: 'click',
        ref: 'e1',
        x: 0,
        y: 0,
        button: 'left',
        double: false,
        modifiers: [],
        text: '',
        secret: '',
        submit: false,
        slowly: false,
        values: [],
        checked: true,
        key: '',
        dx: 0,
        dy: 0,
        to: '',
        to_x: 0,
        to_y: 0,
        files: [],
        seconds: 0,
        text_gone: '',
        accept: true
      }
    ])
    expect(filled).toEqual(minimal)
  })

  it('rejects unknown kinds, unknown fields, and real cross-kind values with explicit errors', () => {
    rejects(ACT, [{ kind: 'navigate', ref: 'e1' }], /missing 'kind'|unknown kind/)
    rejects(ACT, [{ ref: 'e1' }], /missing 'kind'/)
    rejects(ACT, [{ kind: 'jump' }], /unknown kind 'jump'/)
    rejects(ACT, [{ kind: 'click', ref: 'e1', zoom: 2 }], /unknown field 'zoom'/)
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', text: 'hello' }],
      /field 'text' does not apply to click/
    )
    rejects(
      ACT,
      [{ kind: 'hover', ref: 'e1', button: 'right' }],
      /field 'button' does not apply to hover/
    )
    rejects(
      ACT,
      [{ kind: 'press', key: 'a', seconds: 3 }],
      /field 'seconds' does not apply to press/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', checked: false }],
      /field 'checked' does not apply to click/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', accept: false }],
      /field 'accept' does not apply to click/
    )
    rejects(ACT, [{ kind: 'click', ref: 'e1', kind2: true }], /unknown field 'kind2'/)
    rejects(ACT, [{ kind: 'click', action: 'click', ref: 'e1' }], /unknown field 'action'/)
    rejects(ACT, [{ kind: 5 }], /missing 'kind'|kind must be a string/)
  })

  it('enforces strict field types, finite numbers, caps and ref syntax', () => {
    rejects(ACT, [{ kind: 'click', ref: 'e1', x: '10', y: 10 }], /field 'x' must be a number/)
    rejects(ACT, [{ kind: 'click', ref: 'e1', x: Number.NaN, y: 10 }], /field 'x' must be a number/)
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', x: Number.POSITIVE_INFINITY, y: 10 }],
      /field 'x' must be a number/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', x: -1, y: 10 }],
      /field 'x' must be between 0 and 100000/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', x: 100001, y: 10 }],
      /field 'x' must be between 0 and 100000/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', double: 'false' }],
      /field 'double' must be true or false/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', button: 'back' }],
      /field 'button' must be one of left, right, middle/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', modifiers: ['Hyper'] }],
      /field 'modifiers' must list keys from/
    )
    rejects(
      ACT,
      [{ kind: 'click', ref: 'e1', modifiers: 'Shift' }],
      /field 'modifiers' must list keys from/
    )
    rejects(ACT, [{ kind: 'click', ref: 'notaref' }], /field 'ref' must be a ref from a snapshot/)
    rejects(
      ACT,
      [{ kind: 'type', ref: 'e1', text: 'x'.repeat(10001) }],
      /field 'text' is longer than 10000 characters/
    )
    rejects(
      ACT,
      [{ kind: 'press', key: 'k'.repeat(65) }],
      /field 'key' is longer than 64 characters/
    )
    rejects(ACT, [{ kind: 'press', key: '   ' }], /field 'key' must not be empty/)
    rejects(ACT, [{ kind: 'scroll', dy: -100001 }], /field 'dy' must be between -100000 and 100000/)
    rejects(ACT, [{ kind: 'wait', seconds: 10.5 }], /field 'seconds' must be between 0 and 10/)
  })

  it('applies KT precedence: ref wins coordinates, wait takes text then text_gone then seconds', () => {
    expect(oneAction({ kind: 'click', ref: 'e1', x: 30, y: 40 })).toEqual({
      kind: 'click',
      ref: 'e1',
      button: 'left',
      double: false,
      modifiers: []
    })
    expect(oneAction({ kind: 'click', x: 0, y: 40 })).toEqual({
      kind: 'click',
      x: 0,
      y: 40,
      button: 'left',
      double: false,
      modifiers: []
    })
    expect(oneAction({ kind: 'click', x: 5, y: 0 })).toEqual({
      kind: 'click',
      x: 5,
      y: 0,
      button: 'left',
      double: false,
      modifiers: []
    })
    rejects(
      ACT,
      [{ kind: 'click', x: 5 }],
      /field 'ref' is required \(or 'x' and 'y' in CSS pixels\)/
    )
    rejects(ACT, [{ kind: 'click' }], /field 'ref' is required \(or 'x' and 'y' in CSS pixels\)/)
    expect(oneAction({ kind: 'hover', x: 1, y: 2, ref: 'e3' })).toEqual({
      kind: 'hover',
      ref: 'e3'
    })
    expect(oneAction({ kind: 'drag', ref: 'e1', x: 3, y: 4, to: 'e2', to_x: 5, to_y: 6 })).toEqual({
      kind: 'drag',
      ref: 'e1',
      to: 'e2'
    })
    expect(oneAction({ kind: 'drag', x: 1, y: 2, to_x: 3, to_y: 0 })).toEqual({
      kind: 'drag',
      x: 1,
      y: 2,
      toX: 3,
      toY: 0
    })
    rejects(ACT, [{ kind: 'drag', ref: 'e1' }], /field 'to' is required \(or 'to_x' and 'to_y'/)
    expect(oneAction({ kind: 'scroll', ref: 'e1', dx: 0, dy: 500 })).toEqual({
      kind: 'scroll',
      ref: 'e1'
    })
    expect(oneAction({ kind: 'scroll' })).toEqual({ kind: 'scroll', dx: 0, dy: 600 })
    expect(oneAction({ kind: 'scroll', dy: -50 })).toEqual({ kind: 'scroll', dx: 0, dy: -50 })
    expect(oneAction({ kind: 'scroll', dx: 30 })).toEqual({ kind: 'scroll', dx: 30, dy: 0 })
    expect(oneAction({ kind: 'wait', text: 'a', text_gone: 'b', seconds: 2 })).toEqual({
      kind: 'wait',
      text: 'a'
    })
    expect(oneAction({ kind: 'wait', text: '', text_gone: 'b', seconds: 2 })).toEqual({
      kind: 'wait',
      textGone: 'b'
    })
    expect(oneAction({ kind: 'wait', seconds: 10 })).toEqual({ kind: 'wait', seconds: 10 })
    rejects(ACT, [{ kind: 'wait' }], /wait needs 'text', 'text_gone' or 'seconds' above 0/)
    rejects(ACT, [{ kind: 'wait', text: '', text_gone: '', seconds: 0 }], /wait needs/)
  })

  it('normalizes each remaining action kind with KT defaults', () => {
    expect(oneAction({ kind: 'type', ref: 'e1' })).toEqual({
      kind: 'type',
      ref: 'e1',
      text: '',
      submit: false,
      slowly: false
    })
    expect(oneAction({ kind: 'type', ref: 'e1', text: '', submit: true, slowly: true })).toEqual({
      kind: 'type',
      ref: 'e1',
      text: '',
      submit: true,
      slowly: true
    })
    rejects(ACT, [{ kind: 'type', ref: 'e1', text: 5 }], /field 'text' must be a string/)
    expect(oneAction({ kind: 'select', ref: 'e1', values: ['One', 'Two'] })).toEqual({
      kind: 'select',
      ref: 'e1',
      values: ['One', 'Two']
    })
    rejects(
      ACT,
      [{ kind: 'select', ref: 'e1', values: [] }],
      /field 'values' must be a non-empty list/
    )
    rejects(
      ACT,
      [{ kind: 'select', ref: 'e1', values: [1] }],
      /field 'values' must be a non-empty list/
    )
    expect(oneAction({ kind: 'check', ref: 'e1' })).toEqual({
      kind: 'check',
      ref: 'e1',
      checked: true
    })
    expect(oneAction({ kind: 'check', ref: 'e1', checked: false })).toEqual({
      kind: 'check',
      ref: 'e1',
      checked: false
    })
    rejects(
      ACT,
      [{ kind: 'check', ref: 'e1', checked: 'false' }],
      /field 'checked' must be true or false/
    )
  })

  it('rejects secret typing explicitly instead of falling back to text', () => {
    rejects(
      ACT,
      [{ kind: 'type', ref: 'e1', secret: 'staging_pw' }],
      /field 'secret' is not supported/
    )
    rejects(
      ACT,
      [{ kind: 'type', ref: 'e1', text: 'plain', secret: 'staging_pw' }],
      /field 'secret' is not supported/
    )
    rejects(
      ACT,
      [{ kind: 'type', ref: 'e1', secret: 'staging_pw', slowly: true }],
      /field 'secret' is not supported/
    )
    expect(oneAction({ kind: 'type', ref: 'e1', text: 'plain', secret: '' })).toEqual({
      kind: 'type',
      ref: 'e1',
      text: 'plain',
      submit: false,
      slowly: false
    })
  })

  it('validates upload indexes against the call files list and bounds file paths', () => {
    expect(
      act([{ kind: 'upload', ref: 'e1', files: [0, 1] }], {
        files: ['  a.txt  ', 'b.png']
      })
    ).toEqual({
      tool: 'browser_act',
      actions: [{ kind: 'upload', ref: 'e1', files: [0, 1] }],
      files: ['a.txt', 'b.png']
    })
    rejects(ACT, [{ kind: 'upload', ref: 'e1', files: [1] }], /file index 1 is out of range/)
    rejects(ACT, [{ kind: 'upload', ref: 'e1', files: [0] }], /file index 0 is out of range/)
    rejects(ACT, [{ kind: 'upload', ref: 'e1', files: [] }], /field 'files' must list indexes/)
    rejects(ACT, [{ kind: 'upload', ref: 'e1', files: [-1] }], /file index -1 is out of range/)
    rejects(ACT, [{ kind: 'upload', ref: 'e1', files: [0.5] }], /integer indexes/)
    expect(BROWSER_FILES_MAX).toBe(20)
    rejects(
      ACT,
      {
        actions: [{ kind: 'click', ref: 'e1' }],
        files: Array.from({ length: 21 }, (_, i) => `f${i}.txt`)
      },
      /files is longer than 20 entries/
    )
    rejects(
      ACT,
      { actions: [{ kind: 'click', ref: 'e1' }], files: ['bad\u0001.txt'] },
      /path contains control characters/
    )
    rejects(
      ACT,
      {
        actions: [{ kind: 'click', ref: 'e1' }],
        files: [`${'a'.repeat(BROWSER_PATH_MAX_CHARS)}.txt`]
      },
      /path is longer than 4096 characters/
    )
  })

  it('normalizes dialog actions and rejects non-neutral wrong types', () => {
    expect(oneAction({ kind: 'dialog' })).toEqual({ kind: 'dialog', accept: true })
    expect(oneAction({ kind: 'dialog', accept: false, text: '  ok  ' })).toEqual({
      kind: 'dialog',
      accept: false,
      text: '  ok  '
    })
    expect(oneAction({ kind: 'dialog', accept: true, text: '' })).toEqual({
      kind: 'dialog',
      accept: true
    })
    rejects(ACT, [{ kind: 'dialog', accept: 'false' }], /field 'accept' must be true or false/)
    rejects(ACT, [{ kind: 'dialog', text: 5 }], /field 'text' must be a string/)
    rejects(ACT, [{ kind: 'dialog', text: 'x'.repeat(10001) }], /field 'text' is longer than/)
  })

  it('freezes parsed commands so later input mutation cannot change them', () => {
    const files = ['a.txt']
    const selectAction = { kind: 'select', ref: 'e1', values: ['One', 'Two'] }
    const uploadAction = { kind: 'upload', ref: 'e2', files: [0] }
    const actions = [selectAction, uploadAction]
    const command = parse(ACT, { actions, files, tab: 't1' })
    files.push('b.txt')
    selectAction.values.push('Three')
    uploadAction.ref = 'e9'
    expect(command).toEqual({
      tool: 'browser_act',
      actions: [
        { kind: 'select', ref: 'e1', values: ['One', 'Two'] },
        { kind: 'upload', ref: 'e2', files: [0] }
      ],
      files: ['a.txt'],
      tab: 't1'
    })
    expectDeepFrozen(command)
  })

  it('proves the normalized union carries the tool name on every branch', () => {
    const commands: BrowserCommand[] = [
      parse('browser_navigate', { url: 'http://a.test' }),
      parse('browser_snapshot', {}),
      parse(ACT, { actions: [{ kind: 'click', ref: 'e1' }] }),
      parse('browser_screenshot', {}),
      parse('browser_tabs', {}),
      parse('browser_eval', { expression: '1' })
    ]
    expect(commands.map((command) => command.tool)).toEqual([...BROWSER_TOOL_NAMES])
    for (const command of commands) expect(Object.isFrozen(command)).toBe(true)
    expect(read(commands[2]).actions).toEqual([
      { kind: 'click', ref: 'e1', button: 'left', double: false, modifiers: [] }
    ])
  })
})

describe('exact JSON wire budget', () => {
  const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
  const typeActions = (text: string, count: number) => ({
    actions: Array.from({ length: count }, () => ({ kind: 'type', ref: 'e1', text }))
  })

  it('accepts a payload of exactly 128 KiB of JSON and rejects one byte more', () => {
    const blank = Array.from({ length: 20 }, () => ({ kind: 'type', ref: 'e1', text: '' }))
    const overhead = wireBytes({ actions: blank })
    const remaining = BROWSER_ARGS_MAX_BYTES - overhead
    const per = Math.floor(remaining / 20)
    const extra = remaining - per * 20
    const actions = Array.from({ length: 20 }, (_, index) => ({
      kind: 'type',
      ref: 'e1',
      text: 'a'.repeat(per + (index < extra ? 1 : 0))
    }))
    const exact = { actions }
    expect(wireBytes(exact)).toBe(BROWSER_ARGS_MAX_BYTES)
    expect(act(exact.actions).actions).toHaveLength(20)
    const oneMore = {
      actions: actions.map((action, index) =>
        index === 0 ? { ...action, text: `${action.text}a` } : action
      )
    }
    expect(wireBytes(oneMore)).toBe(BROWSER_ARGS_MAX_BYTES + 1)
    rejects(ACT, oneMore, /larger than/)
  })

  it('counts JSON escaping and UTF-8 bytes, not raw string lengths', () => {
    // Each quoted character costs 2 wire bytes; a raw-length estimator would let 7 actions pass.
    rejects(ACT, typeActions('"'.repeat(10000), 7), /larger than/)
    rejects(ACT, typeActions('\\'.repeat(10000), 7), /larger than/)
    // Control characters are escaped to 6 bytes each.
    rejects(ACT, typeActions('\u0001'.repeat(10000), 3), /larger than/)
    expect(() => parse(ACT, typeActions('\u0001'.repeat(10000), 2))).not.toThrow()
    // CJK characters take 3 UTF-8 bytes each.
    rejects(ACT, typeActions('中'.repeat(10000), 5), /larger than/)
    expect(() => parse(ACT, typeActions('中'.repeat(10000), 4))).not.toThrow()
    // Astral characters take 4 UTF-8 bytes each.
    rejects(ACT, typeActions('😀'.repeat(5000), 7), /larger than/)
    expect(() => parse(ACT, typeActions('😀'.repeat(5000), 6))).not.toThrow()
  })

  it('revalidates decoded JSON string actions against the node and depth limits', () => {
    const manyNodes = JSON.stringify([
      {
        kind: 'select',
        ref: 'e1',
        values: Array.from({ length: 20005 }, () => 'v')
      }
    ])
    expect(wireBytes({ actions: manyNodes })).toBeLessThan(BROWSER_ARGS_MAX_BYTES)
    rejects(ACT, { actions: manyNodes }, /too many values/)
    const deep = `${'['.repeat(40)}${']'.repeat(40)}`
    rejects(ACT, { actions: deep }, /nested too deeply/)
    const deepObject = JSON.stringify({
      kind: 'click',
      ref: 'e1',
      text: JSON.parse(`${'['.repeat(40)}${']'.repeat(40)}`)
    })
    expect(wireBytes({ actions: deepObject })).toBeLessThan(BROWSER_ARGS_MAX_BYTES)
    rejects(ACT, { actions: deepObject }, /nested too deeply/)
    // A decoded single action object and {actions} wrapper go through the same checks.
    expect(act(JSON.stringify({ kind: 'click', ref: 'e1' }))).toEqual(
      act([{ kind: 'click', ref: 'e1' }])
    )
  })
})

describe('published schema neutrality metadata', () => {
  const actDefinition = BROWSER_TOOL_DEFINITIONS.find((tool) => tool.name === 'browser_act')!
  const actionsSchema = (
    actDefinition.inputSchema.properties as {
      actions: {
        description: string
        items: { properties: Record<string, Record<string, unknown>> }
      }
    }
  ).actions
  const propertyDefaults = Object.fromEntries(
    Object.entries(actionsSchema.items.properties).map(([key, schema]) => [key, schema.default])
  )
  const expectedNeutrals: Record<string, unknown> = {
    kind: undefined,
    ref: '',
    text: '',
    secret: '',
    submit: false,
    slowly: false,
    values: [],
    checked: true,
    key: '',
    x: 0,
    y: 0,
    button: 'left',
    double: false,
    modifiers: [],
    dx: 0,
    dy: 0,
    to: '',
    to_x: 0,
    to_y: 0,
    files: [],
    seconds: 0,
    text_gone: '',
    accept: true
  }

  it('publishes every unused-field neutral as a schema default (including checked/accept true)', () => {
    expect(propertyDefaults).toEqual(expectedNeutrals)
    expect(actionsSchema.items.properties.checked?.description).toMatch(/true/)
    expect(actionsSchema.items.properties.accept?.description).toMatch(/true/)
    expect(actionsSchema.description).toMatch(/checked and accept/)
    expect(actionsSchema.description).toMatch(/true/)
  })

  it('derives a neutral-filled action from published metadata and keeps it equal to the minimal call', () => {
    const derived = Object.fromEntries(
      Object.entries(actionsSchema.items.properties)
        .filter(([key]) => key !== 'kind')
        .map(([key, schema]) => [key, structuredClone(schema.default)])
    )
    expect(oneAction({ kind: 'click', ...derived, ref: 'e1' })).toEqual({
      kind: 'click',
      ref: 'e1',
      button: 'left',
      double: false,
      modifiers: []
    })
    // The published defaults stay type-compatible with their declared JSON type.
    const typeOf = (value: unknown) =>
      Array.isArray(value) ? 'array' : typeof value === 'number' ? 'number' : typeof value
    for (const [key, schema] of Object.entries(actionsSchema.items.properties)) {
      if (key === 'kind') continue
      const declared = schema.type === 'integer' ? 'number' : schema.type
      expect(typeOf(schema.default)).toBe(declared)
    }
  })

  it('documents and enforces the all-zero coordinate neutral policy', () => {
    expect(actionsSchema.description).toMatch(/all-zero/)
    rejects(ACT, [{ kind: 'click', x: 0, y: 0 }], /field 'ref' is required/)
    expect(oneAction({ kind: 'click', ref: 'e1', x: 0, y: 0 })).toEqual({
      kind: 'click',
      ref: 'e1',
      button: 'left',
      double: false,
      modifiers: []
    })
    expect(oneAction({ kind: 'click', x: 0, y: 40 })).toMatchObject({ x: 0, y: 40 })
    expect(oneAction({ kind: 'click', x: 5, y: 0 })).toMatchObject({ x: 5, y: 0 })
  })
})

describe('strict closed schemas', () => {
  const firstSchemaViolation = (
    schema: Record<string, unknown>,
    value: unknown,
    at = '$'
  ): string | null => {
    const type = schema.type as string | undefined
    if (type === 'object') {
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        return `${at}: expected object`
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
      const object = value as Record<string, unknown>
      for (const required of (schema.required ?? []) as string[])
        if (!Object.hasOwn(object, required)) return `${at}: missing required ${required}`
      for (const [key, propertyValue] of Object.entries(object)) {
        const property = properties[key]
        if (!property) {
          if (schema.additionalProperties === false)
            return `${at}: additionalProperties forbids '${key}'`
          continue
        }
        const violation = firstSchemaViolation(property, propertyValue, `${at}.${key}`)
        if (violation) return violation
      }
      return null
    }
    if (type === 'array') {
      if (!Array.isArray(value)) return `${at}: expected array`
      if (schema.items) {
        for (let index = 0; index < value.length; index++) {
          const violation = firstSchemaViolation(
            schema.items as Record<string, unknown>,
            value[index],
            `${at}[${index}]`
          )
          if (violation) return violation
        }
      }
      return null
    }
    if (type === 'string' && typeof value !== 'string') return `${at}: expected string`
    if (type === 'boolean' && typeof value !== 'boolean') return `${at}: expected boolean`
    if ((type === 'number' || type === 'integer') && typeof value !== 'number')
      return `${at}: expected number`
    if (type === 'enum' && schema.enum && !(schema.enum as unknown[]).includes(value))
      return `${at}: not in enum`
    return null
  }
  const byName = new Map(BROWSER_TOOL_DEFINITIONS.map((tool) => [tool.name, tool.inputSchema]))

  it('closes all six top-level schemas and the action object with additionalProperties: false', () => {
    for (const name of BROWSER_TOOL_NAMES)
      expect(byName.get(name)!.additionalProperties).toBe(false)
    const actionSchema = (
      byName.get('browser_act')!.properties as Record<string, Record<string, unknown>>
    ).actions!.items as Record<string, unknown>
    expect(actionSchema.additionalProperties).toBe(false)
  })

  it('makes an unknown field violate the published schema for every tool and action object', () => {
    const validCalls: Array<[string, Record<string, unknown>]> = [
      ['browser_navigate', { url: 'http://a.test' }],
      ['browser_snapshot', {}],
      ['browser_act', { actions: [{ kind: 'click', ref: 'e1' }] }],
      ['browser_screenshot', {}],
      ['browser_tabs', {}],
      ['browser_eval', { expression: '1' }]
    ]
    for (const [name, valid] of validCalls)
      expect(firstSchemaViolation(byName.get(name)!, valid)).toBeNull()
    for (const [name, valid] of validCalls)
      expect(firstSchemaViolation(byName.get(name)!, { ...valid, unknownField: true })).toMatch(
        /additionalProperties forbids 'unknownField'/
      )
    expect(
      firstSchemaViolation(byName.get('browser_act')!, {
        actions: [{ kind: 'click', ref: 'e1', zoom: 2 }]
      })
    ).toMatch(/actions\[0\]: additionalProperties forbids 'zoom'/)
    expect(
      firstSchemaViolation(byName.get('browser_navigate')!, {
        url: 'http://a.test',
        cdp: { method: 'Runtime.evaluate' }
      })
    ).toMatch(/additionalProperties forbids 'cdp'/)
  })
})
