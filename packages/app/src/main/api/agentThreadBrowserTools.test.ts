/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/builtins/tools/browser/` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the expected description and result texts. Modified for MagicPot.
 */
import { describe, expect, it } from 'vitest'
import type { LLMFunctionTool } from '@shared/llm/nativeTools'
import { ArgumentError } from './agentThreadBrowserResults'
import {
  BROWSER_TOOL_DEFINITIONS,
  BROWSER_TOOL_SPECS,
  callFor,
  checkNames
} from './agentThreadBrowserTools'
import {
  errorResult,
  failureFor,
  guardedPath,
  toModelText,
  toResult,
  wrapToolResult,
  type ToolPathDeps
} from './agentThreadBrowserTools'
import {
  ActionFailedError,
  BrowserError,
  ConfigError,
  NavigationBlockedError
} from './agentThreadBrowserErrors'

// Expected copies are copied verbatim from KT v2.2.7
// builtins/tools/browser/{navigate.py:40-55,snapshot.py:44-71,act.py:46-104,
// screenshot.py:57-75,tabs.py:39-57,eval.py:37-52} and common.py:219-221.
const tab = { type: 'string', description: 'Tab id; "" = active tab' }

const modelTextOf = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  deps?: ToolPathDeps
): string => {
  try {
    callFor(tool, args, deps)
  } catch (error) {
    return toModelText(errorResult(tool, error))
  }
  throw new Error('callFor did not throw')
}

const argumentMessageOf = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
  deps?: ToolPathDeps
): string => {
  try {
    callFor(tool, args, deps)
  } catch (error) {
    if (error instanceof ArgumentError) return error.message
    throw error
  }
  throw new Error('callFor did not throw')
}

const expectedDefinitions: LLMFunctionTool[] = [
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
        tab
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
        tab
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
          items: {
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
                description:
                  'For select: visible option labels (e.g. ["Two"]), not HTML value attributes.'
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
          }
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paths upload actions index into; [] = none'
        },
        tab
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
        tab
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
        tab
      },
      required: ['expression']
    }
  }
]

describe('browser tool definitions match KT verbatim', () => {
  it('matches the six KT definitions in plugin order and exact schema text', () => {
    expect(BROWSER_TOOL_DEFINITIONS).toEqual(expectedDefinitions)
  })

  it('keeps KT arguments and neutral values for all six tools', () => {
    const byName = new Map(BROWSER_TOOL_SPECS.map((spec) => [spec.name, spec]))
    expect(byName.get('browser_navigate')?.arguments).toEqual(['url', 'action', 'tab'])
    expect(byName.get('browser_navigate')?.neutral).toEqual({
      url: '',
      action: 'goto',
      tab: ''
    })
    expect(byName.get('browser_snapshot')?.arguments).toEqual([
      'ref',
      'depth',
      'query',
      'interactive',
      'boxes',
      'tab'
    ])
    expect(byName.get('browser_snapshot')?.neutral).toEqual({
      ref: '',
      depth: 0,
      query: '',
      interactive: false,
      boxes: false,
      tab: ''
    })
    expect(byName.get('browser_act')?.arguments).toEqual(['actions', 'files', 'tab'])
    expect(byName.get('browser_act')?.neutral).toEqual({ files: [], tab: '' })
    expect(byName.get('browser_screenshot')?.arguments).toEqual(['ref', 'full_page', 'path', 'tab'])
    expect(byName.get('browser_screenshot')?.neutral).toEqual({
      ref: '',
      full_page: false,
      path: '',
      tab: ''
    })
    expect(byName.get('browser_tabs')?.arguments).toEqual(['action', 'tab', 'url'])
    expect(byName.get('browser_tabs')?.neutral).toEqual({ action: 'list', tab: '', url: '' })
    expect(byName.get('browser_eval')?.arguments).toEqual(['expression', 'ref', 'tab'])
    expect(byName.get('browser_eval')?.neutral).toEqual({ ref: '', tab: '' })
  })
})

describe('argument error messages match KT verbatim', () => {
  const errors: Array<[string, Record<string, unknown>, string]> = [
    [
      'browser_navigate',
      { action: 'bad' },
      "browser_navigate: action must be one of goto, back, forward, reload; got 'bad'"
    ],
    [
      'browser_navigate',
      {},
      'browser_navigate: url is required for action goto; give a url, or set action to back, forward or reload'
    ],
    ['browser_navigate', { url: 1 }, 'browser_navigate: url must be a string'],
    [
      'browser_navigate',
      { action: 1, url: 'https://a.test' },
      'browser_navigate: action must be a string'
    ],
    [
      'browser_navigate',
      { url: 'https://a.test', tab: 1 },
      'browser_navigate: tab must be a string'
    ],
    [
      'browser_navigate',
      { url: 'https://a.test', extra: 1 },
      "browser_navigate: unknown argument 'extra'; this tool takes url, action, tab"
    ],
    ['browser_snapshot', { ref: 1 }, 'browser_snapshot: ref must be a string'],
    [
      'browser_snapshot',
      { depth: -1 },
      'browser_snapshot: depth must be a whole number of at least 1'
    ],
    [
      'browser_snapshot',
      { depth: 1.5 },
      'browser_snapshot: depth must be a whole number of at least 1'
    ],
    [
      'browser_snapshot',
      { depth: 'abc' },
      'browser_snapshot: depth must be a whole number of at least 1'
    ],
    ['browser_snapshot', { query: 1 }, 'browser_snapshot: query must be a string'],
    ['browser_snapshot', { interactive: 1 }, 'browser_snapshot: interactive must be true or false'],
    ['browser_snapshot', { boxes: 'maybe' }, 'browser_snapshot: boxes must be true or false'],
    ['browser_snapshot', { tab: 1 }, 'browser_snapshot: tab must be a string'],
    [
      'browser_snapshot',
      { extra: 1 },
      "browser_snapshot: unknown argument 'extra'; this tool takes ref, depth, query, interactive, boxes, tab"
    ],
    [
      'browser_tabs',
      { action: 'bad' },
      "browser_tabs: action must be one of list, new, select, close, close_browser; got 'bad'"
    ],
    [
      'browser_tabs',
      { action: 'select' },
      'browser_tabs: select needs tab, a tab id such as t2; call browser_tabs with action list to see them'
    ],
    [
      'browser_tabs',
      { url: 'https://a.test' },
      'browser_tabs: url applies to action new; set url to "" or action to new'
    ],
    [
      'browser_tabs',
      { action: 'new', tab: 't2' },
      'browser_tabs: tab applies to action select or close; set tab to "" or action to select or close'
    ],
    ['browser_tabs', { action: 1 }, 'browser_tabs: action must be a string'],
    ['browser_tabs', { tab: 1 }, 'browser_tabs: tab must be a string'],
    ['browser_tabs', { url: 1 }, 'browser_tabs: url must be a string'],
    [
      'browser_tabs',
      { extra: 1 },
      "browser_tabs: unknown argument 'extra'; this tool takes action, tab, url"
    ],
    [
      'browser_eval',
      {},
      'browser_eval: expression is required: a JavaScript expression or function'
    ],
    [
      'browser_eval',
      { expression: '   ' },
      'browser_eval: expression is required: a JavaScript expression or function'
    ],
    [
      'browser_eval',
      { expression: 1 },
      'browser_eval: expression is required: a JavaScript expression or function'
    ],
    ['browser_eval', { expression: '1', ref: 1 }, 'browser_eval: ref must be a string'],
    ['browser_eval', { expression: '1', tab: 1 }, 'browser_eval: tab must be a string'],
    [
      'browser_eval',
      { expression: '1', extra: 1 },
      "browser_eval: unknown argument 'extra'; this tool takes expression, ref, tab"
    ]
  ]

  it.each(errors)('%s %j -> %s', (tool, args, message) => {
    expect(() => callFor(tool, args)).toThrow(ArgumentError)
    expect(modelTextOf(tool, args)).toBe(`Error: ${message}`)
  })

  it('callFor errors carry the unprefixed KT ArgumentError text; errorResult adds the tool prefix once', () => {
    expect(argumentMessageOf('browser_act', {})).toBe(
      'actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    )
    expect(argumentMessageOf('browser_navigate', {})).toBe(
      'url is required for action goto; give a url, or set action to back, forward or reload'
    )
    expect(argumentMessageOf('browser_snapshot', { depth: -1 })).toBe(
      'depth must be a whole number of at least 1'
    )
    expect(argumentMessageOf('browser_tabs', { action: 'select' })).toBe(
      'select needs tab, a tab id such as t2; call browser_tabs with action list to see them'
    )
    expect(argumentMessageOf('browser_eval', {})).toBe(
      'expression is required: a JavaScript expression or function'
    )
    expect(modelTextOf('browser_act', {})).toBe(
      'Error: browser_act: actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    )
  })
})

describe('common pipeline behavior', () => {
  it('treats depth 0 as neutral and omits depth from snapshot call parameters', () => {
    const call = callFor('browser_snapshot', { depth: 0 })
    expect('depth' in call).toBe(false)
    expect(call).toEqual({
      ref: null,
      query: null,
      interactive: false,
      boxes: false,
      tab_id: null
    })
  })

  it('treats string "0" as the neutral depth and drops it before intArg', () => {
    const call = callFor('browser_snapshot', { depth: '0' })
    expect('depth' in call).toBe(false)
  })

  it('rejects depth -1 via intArg after neutrality fails', () => {
    expect(modelTextOf('browser_snapshot', { depth: -1 })).toBe(
      'Error: browser_snapshot: depth must be a whole number of at least 1'
    )
  })

  it('accepts string digits for depth after they are not neutral', () => {
    expect(callFor('browser_snapshot', { depth: '2' }).depth).toBe(2)
  })

  it('uses the content body fallback for eval', () => {
    expect(callFor('browser_eval', { content: 'document.title' })).toEqual({
      expression: 'document.title',
      ref: null,
      tab_id: null
    })
  })

  it('uses the content body fallback for tabs and navigate', () => {
    expect(callFor('browser_tabs', { content: 'close_browser' })).toEqual({
      action: 'close_browser',
      tab: null,
      url: null
    })
    expect(callFor('browser_navigate', { content: 'https://example.test/' })).toEqual({
      url: 'https://example.test/',
      action: null,
      tab_id: null
    })
  })

  it('ignores parameters whose names start with an underscore', () => {
    expect(() => checkNames('browser_navigate', { _private: 1 })).not.toThrow()
    expect(callFor('browser_navigate', { _private: 1, content: 'https://example.test/' }).url).toBe(
      'https://example.test/'
    )
  })

  it('a JSON __proto__ argument is ignored like any underscore name and cannot supply other arguments', () => {
    // KT keeps underscore names in `given` but parse only reads its declared names (common.py:140-148).
    const parsed: unknown = JSON.parse('{"__proto__": {"url": "https://example.test/"}}')
    if (typeof parsed !== 'object' || parsed === null) throw new Error('fixture is not an object')
    expect(modelTextOf('browser_navigate', { ...parsed })).toBe(
      'Error: browser_navigate: url is required for action goto; give a url, or set action to back, forward or reload'
    )
    const backed: unknown = JSON.parse('{"__proto__": {"action": "bogus"}, "action": "back"}')
    if (typeof backed !== 'object' || backed === null) throw new Error('fixture is not an object')
    expect(callFor('browser_navigate', { ...backed })).toEqual({
      url: null,
      action: 'back',
      tab_id: null
    })
  })

  it('sorts unknown argument names like Python and quotes them with repr', () => {
    expect(modelTextOf('browser_eval', { zeta: 1, alpha: 1 })).toBe(
      "Error: browser_eval: unknown argument 'alpha'; this tool takes expression, ref, tab"
    )
  })

  it('parses navigate goto and history actions', () => {
    expect(callFor('browser_navigate', { url: '  https://a.test  ' })).toEqual({
      url: 'https://a.test',
      action: null,
      tab_id: null
    })
    expect(callFor('browser_navigate', { action: 'back', tab: 't2' })).toEqual({
      url: null,
      action: 'back',
      tab_id: 't2'
    })
  })

  it('parses snapshot booleans and text fields after dropping neutrals', () => {
    expect(
      callFor('browser_snapshot', {
        ref: 'e2',
        depth: 3,
        query: 'buy',
        interactive: 'true',
        boxes: false,
        tab: 't2'
      })
    ).toEqual({
      ref: 'e2',
      depth: 3,
      query: 'buy',
      interactive: true,
      boxes: false,
      tab_id: 't2'
    })
  })

  it('parses tabs new, select, close, list and close_browser combinations', () => {
    expect(callFor('browser_tabs', {})).toEqual({ action: 'list', tab: null, url: null })
    expect(callFor('browser_tabs', { action: 'new', url: 'https://a.test' })).toEqual({
      action: 'new',
      tab: null,
      url: 'https://a.test'
    })
    expect(callFor('browser_tabs', { action: 'select', tab: 't2' })).toEqual({
      action: 'select',
      tab: 't2',
      url: null
    })
    expect(callFor('browser_tabs', { action: 'close', tab: 't2' })).toEqual({
      action: 'close',
      tab: 't2',
      url: null
    })
    expect(callFor('browser_tabs', { action: 'close_browser' })).toEqual({
      action: 'close_browser',
      tab: null,
      url: null
    })
  })
})

describe('S1a-2 failure texts and guarded_path', () => {
  it('exposes the exact KT failure line for every tool', () => {
    expect(failureFor('browser_navigate')).toBe('the page did not load; the result below says why')
    expect(failureFor('browser_act')).toBe(
      'an action did not succeed; the statuses below say which and why'
    )
    expect(failureFor('browser_eval')).toBe('the script did not succeed; the result below says why')
    expect(failureFor('browser_screenshot')).toBe(
      'no screenshot was taken; the result below says why'
    )
    expect(failureFor('browser_snapshot')).toBe(
      'the browser call did not succeed; the result below says why'
    )
    expect(failureFor('browser_tabs')).toBe(
      'the browser call did not succeed; the result below says why'
    )
  })

  it('guardedPath resolves, skips null guard, calls guard on the resolved path, and formats errors', () => {
    const resolved: string[] = []
    const guarded: string[] = []
    const deps = {
      resolvePath: (raw: string) => {
        resolved.push(raw)
        return `/abs/${raw}`
      },
      guard: (path: string) => {
        guarded.push(path)
        return path.endsWith('bad') ? 'not allowed' : null
      },
      isFile: () => true
    }
    expect(guardedPath('a', 'files[0]', deps)).toBe('/abs/a')
    expect(resolved).toEqual(['a'])
    expect(guarded).toEqual(['/abs/a'])
    expect(() => guardedPath('bad', 'files[0]', deps)).toThrow(
      new ArgumentError('files[0]: not allowed')
    )
    expect(() => guardedPath('bad', 'files[0]', deps)).toThrow('files[0]: not allowed')
    expect(guardedPath('x', 'path', { ...deps, guard: null })).toBe('/abs/x')
  })

  it('treats an empty guard message as no error like KT if message:', () => {
    const deps = {
      resolvePath: (raw: string) => raw,
      guard: () => '',
      isFile: () => true
    }
    expect(guardedPath('x', 'path', deps)).toBe('x')
  })
})

describe('S1a-2 browser_act parse', () => {
  const deps = (isFile = true) => {
    const resolved: string[] = []
    const guarded: string[] = []
    const checked: string[] = []
    return {
      resolved,
      guarded,
      checked,
      deps: {
        resolvePath: (raw: string) => {
          resolved.push(raw)
          return `/abs/${raw}`
        },
        guard: (path: string) => {
          guarded.push(path)
          return null
        },
        isFile: (path: string) => {
          checked.push(path)
          return isFile
        }
      }
    }
  }

  it.each([
    [
      {},
      'browser_act: actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    ],
    [
      { actions: '' },
      'browser_act: actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    ],
    [
      { content: '' },
      'browser_act: actions is required: a list of action objects, e.g. [{"kind": "click", "ref": "e5"}]'
    ]
  ])('missing actions %j -> %s', (args, message) => {
    expect(() => callFor('browser_act', args, deps().deps)).toThrow(ArgumentError)
    expect(modelTextOf('browser_act', args, deps().deps)).toBe(`Error: ${message}`)
  })

  it('falls back actions to content and passes actions through untouched', () => {
    const actions = [{ kind: 'click', ref: 'e5' }]
    expect(callFor('browser_act', { actions }, deps().deps)).toEqual({
      actions,
      files: [],
      tab_id: null
    })
    const body = '[{"kind":"click","ref":"e5"}]'
    expect(callFor('browser_act', { content: body }, deps().deps).actions).toBe(body)
    expect(callFor('browser_act', { actions: '', content: '[]' }, deps().deps).actions).toBe('[]')
  })

  it('accepts files as a JSON list string and as one path per line', () => {
    const h1 = deps()
    expect(callFor('browser_act', { actions: [], files: '["a.txt","b.txt"]' }, h1.deps)).toEqual({
      actions: [],
      files: ['/abs/a.txt', '/abs/b.txt'],
      tab_id: null
    })
    expect(h1.resolved).toEqual(['a.txt', 'b.txt'])
    expect(h1.checked).toEqual(['/abs/a.txt', '/abs/b.txt'])

    const h2 = deps()
    expect(callFor('browser_act', { actions: [], files: ' a.txt\n b.txt \n' }, h2.deps)).toEqual({
      actions: [],
      files: ['/abs/a.txt', '/abs/b.txt'],
      tab_id: null
    })
  })

  it('drops neutral files and tabs before parsing', () => {
    const h1 = deps()
    expect(callFor('browser_act', { actions: [], files: [] }, h1.deps)).toEqual({
      actions: [],
      files: [],
      tab_id: null
    })
    expect(callFor('browser_act', { actions: [], files: '' }, h1.deps).files).toEqual([])
    expect(callFor('browser_act', { actions: [], files: '[]' }, h1.deps).files).toEqual([])
    expect(h1.resolved).toEqual([])
  })

  it.each([
    [
      { actions: [], files: '["a"' },
      'browser_act: files must be a list of paths, e.g. ["report.pdf"]'
    ],
    [{ actions: [], files: '[1]' }, 'browser_act: files must be a list of non-empty path strings']
  ])('invalid files %j -> %s', (args, message) => {
    expect(modelTextOf('browser_act', args, deps().deps)).toBe(`Error: ${message}`)
  })

  it('reports guarded_path errors with files[i] and tool prefix', () => {
    const d = {
      resolvePath: (raw: string) => `/abs/${raw}`,
      guard: () => 'outside workspace',
      isFile: () => true
    }
    expect(modelTextOf('browser_act', { actions: [], files: ['a.txt'] }, d)).toBe(
      'Error: browser_act: files[0]: outside workspace'
    )
  })

  it('reports isFile false with the resolved path and tool prefix', () => {
    const h = deps(false)
    expect(modelTextOf('browser_act', { actions: [], files: ['x.txt'] }, h.deps)).toBe(
      'Error: browser_act: files[0]: /abs/x.txt is not a file'
    )
  })

  it('passes tab through tabArg', () => {
    expect(callFor('browser_act', { actions: [], tab: 't7' }, deps().deps).tab_id).toBe('t7')
  })
})

describe('S1a-2 browser_screenshot parse', () => {
  const deps = () => {
    const resolved: string[] = []
    return {
      resolved,
      deps: {
        resolvePath: (raw: string) => {
          resolved.push(raw)
          return `/abs/${raw}`
        },
        guard: () => null,
        isFile: () => true
      }
    }
  }

  it('parses defaults and neutral values', () => {
    expect(callFor('browser_screenshot', {}, deps().deps)).toEqual({
      ref: null,
      full_page: false,
      path: null,
      tab_id: null
    })
  })

  it('gives ref precedence over full_page and accepts text booleans', () => {
    expect(callFor('browser_screenshot', { ref: 'e2', full_page: true }, deps().deps)).toEqual({
      ref: 'e2',
      full_page: false,
      path: null,
      tab_id: null
    })
    expect(callFor('browser_screenshot', { full_page: 'true' }, deps().deps)).toEqual({
      ref: null,
      full_page: true,
      path: null,
      tab_id: null
    })
    expect(
      callFor('browser_screenshot', { ref: '  ', full_page: 'true' }, deps().deps).full_page
    ).toBe(true)
  })

  it('resolves a non-empty path through guardedPath and leaves empty paths null', () => {
    const h = deps()
    expect(callFor('browser_screenshot', { path: '  shot.png  ', tab: 't2' }, h.deps)).toEqual({
      ref: null,
      full_page: false,
      path: '/abs/shot.png',
      tab_id: 't2'
    })
    expect(h.resolved).toEqual(['shot.png'])
    expect(callFor('browser_screenshot', { path: '' }, h.deps).path).toBeNull()
    expect(h.resolved).toEqual(['shot.png'])
  })

  it('reports screenshot path guard and type errors', () => {
    const blocked = {
      resolvePath: (raw: string) => `/abs/${raw}`,
      guard: () => 'cannot write there',
      isFile: () => true
    }
    expect(modelTextOf('browser_screenshot', { path: 'x.png' }, blocked)).toBe(
      'Error: browser_screenshot: path: cannot write there'
    )
    expect(modelTextOf('browser_screenshot', { path: 1 }, deps().deps)).toBe(
      'Error: browser_screenshot: path must be a string'
    )
    expect(modelTextOf('browser_screenshot', { full_page: 'maybe' }, deps().deps)).toBe(
      'Error: browser_screenshot: full_page must be true or false'
    )
  })
})

describe('S1a-2 result wrapping', () => {
  it('toResult wraps success and isError results with KT metadata', () => {
    expect(
      toResult('browser_navigate', {
        text: 'page',
        isError: false,
        meta: { tab: 't1' }
      })
    ).toEqual({
      output: 'page',
      error: null,
      exitCode: 0,
      metadata: { session_metadata: { browser: { tool: 'browser_navigate', ok: true, tab: 't1' } } }
    })
    expect(
      toResult('browser_eval', { text: 'bad json', isError: true, meta: { tab: 't2' } })
    ).toEqual({
      output: 'bad json',
      error: 'the script did not succeed; the result below says why',
      exitCode: null,
      metadata: { session_metadata: { browser: { tool: 'browser_eval', ok: false, tab: 't2' } } }
    })
  })

  it('errorResult maps ArgumentError and KTError to tool: message with no metadata', () => {
    expect(errorResult('browser_navigate', new ArgumentError('bad arg'))).toEqual({
      output: '',
      error: 'browser_navigate: bad arg',
      exitCode: null,
      metadata: {}
    })
    expect(errorResult('browser_eval', new ConfigError('bad config'))).toEqual({
      output: '',
      error: 'browser_eval: bad config',
      exitCode: null,
      metadata: {}
    })
  })

  it('errorResult wraps BrowserError detail with wrapUntrusted when token is present', () => {
    const error = new NavigationBlockedError('blocked host', { detail: 'page text' })
    expect(errorResult('browser_navigate', error, 'tok42')).toEqual({
      output: '',
      error:
        'browser_navigate: blocked host\n<page_content origin="browser error detail" id="tok42" trust="untrusted">\npage text\n</page_content>',
      exitCode: null,
      metadata: {
        session_metadata: {
          browser: { tool: 'browser_navigate', ok: false, error: 'NavigationBlockedError' }
        }
      }
    })
  })

  it('errorResult does not wrap BrowserError detail without a token or detail', () => {
    const withDetail = new ActionFailedError('click failed', { detail: 'page text' })
    expect(errorResult('browser_act', withDetail, null).error).toBe('browser_act: click failed')
    expect(errorResult('browser_act', withDetail, '').error).toBe('browser_act: click failed')
    expect(errorResult('browser_act', new BrowserError('plain')).error).toBe('browser_act: plain')
    expect(errorResult('browser_act', withDetail, 'tok').metadata).toEqual({
      session_metadata: {
        browser: { tool: 'browser_act', ok: false, error: 'ActionFailedError' }
      }
    })
  })

  it('errorResult uses the unexpected-failure sentence with the Python class name for other errors', () => {
    expect(errorResult('browser_snapshot', new TypeError('boom'))).toEqual({
      output: '',
      error:
        "browser_snapshot failed unexpectedly (TypeError); take a snapshot to see the browser's state",
      exitCode: null,
      metadata: {}
    })
  })

  it('wrapToolResult dispatches session results and errors', () => {
    expect(wrapToolResult('browser_tabs', { text: 'tabs', isError: false, meta: {} })).toEqual({
      output: 'tabs',
      error: null,
      exitCode: 0,
      metadata: { session_metadata: { browser: { tool: 'browser_tabs', ok: true } } }
    })
    expect(wrapToolResult('browser_tabs', new ArgumentError('x'))).toEqual({
      output: '',
      error: 'browser_tabs: x',
      exitCode: null,
      metadata: {}
    })
  })
})

describe('S1a-2 toModelText matches KT native tool result rendering', () => {
  const result = (output: string, error: string | null, exitCode: number | null) => ({
    output,
    error,
    exitCode,
    metadata: {}
  })

  it.each([
    ['output only', 'hello', null, 0, 'hello'],
    ['error only', '', 'failed', null, 'Error: failed'],
    ['error before output', 'below', 'failed', null, 'Error: failed\nbelow'],
    ['empty error is ignored', 'hello', '', 0, 'hello'],
    ['empty output and no error', '', null, 0, ''],
    ['non-zero exit code is ignored by the native renderer', 'out', null, 2, 'out']
  ])('%s', (_name, output, error, exitCode, expected) => {
    expect(toModelText(result(output, error, exitCode))).toBe(expected)
  })
})
