import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
import {
  ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
  ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION
} from './agentThreadBrowserAriaInvoke'
import {
  BrowserCdpSession,
  type CdpMessage,
  type CdpTransport
} from './agentThreadBrowserCdpSession'
import {
  BROWSER_CDP_EVALUATE_TOO_LARGE_MESSAGE,
  BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE,
  BROWSER_UTILITY_EVALUATE_FUNCTION_DECLARATION,
  BrowserCdpPage,
  firstLine,
  normalizeEvaluationExpression,
  timeoutReason
} from './agentThreadBrowserCdpPage'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  PageClosedError
} from './agentThreadBrowserErrors'
import {
  PLAYWRIGHT_UTILITY_SCRIPT,
  PLAYWRIGHT_UTILITY_SCRIPT_METADATA
} from './agentThreadBrowserUtilityScript.generated'

type Handler = (params: Record<string, unknown>, sessionId?: string) => unknown

class FakeClock {
  time = 0
  private nextId = 1
  private timers: Array<{ id: number; at: number; fn: () => void }> = []
  now = (): number => this.time
  setTimeout = (fn: () => void, ms: number): unknown => {
    const timer = { id: this.nextId++, at: this.time + ms, fn }
    this.timers.push(timer)
    return timer.id
  }
  clearTimeout = (handle: unknown): void => {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }
  async flush(rounds = 24): Promise<void> {
    for (let index = 0; index < rounds; index += 1) await Promise.resolve()
  }
  async advance(ms: number): Promise<void> {
    const target = this.time + ms
    for (;;) {
      await this.flush()
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at)[0]
      if (due === undefined) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.time = due.at
      due.fn()
      await this.flush()
    }
    this.time = target
    await this.flush()
  }
}

class FakeTransport implements CdpTransport {
  readonly sent: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = []
  private readonly handlers = new Map<string, Handler>()
  private readonly listeners = new Set<(message: CdpMessage) => void>()

  on(method: string, handler: Handler, sessionId?: string): void {
    this.handlers.set(`${sessionId ?? 'top'}::${method}`, handler)
  }

  send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<unknown> => {
    this.sent.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
    const handler =
      this.handlers.get(`${sessionId ?? 'top'}::${method}`) ?? this.handlers.get(`top::${method}`)
    if (handler === undefined) throw new Error(`unexpected CDP ${method} ${sessionId ?? 'top'}`)
    try {
      return Promise.resolve(handler(params, sessionId))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  subscribe(listener: (message: CdpMessage) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(method: string, params: Record<string, unknown> = {}, sessionId?: string): void {
    for (const listener of [...this.listeners]) {
      listener({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
    }
  }

  calls(method: string, sessionId?: string): Array<Record<string, unknown>> {
    return this.sent
      .filter((entry) => entry.method === method && entry.sessionId === sessionId)
      .map((entry) => entry.params)
  }
}

const deferred = <T = unknown>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const createUtilityVm = (frameId: string, extraCode: string) => {
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    requestIdleCallback: () => 0,
    cancelIdleCallback: () => undefined,
    btoa: (text: string) => Buffer.from(text, 'binary').toString('base64'),
    atob: (text: string) => Buffer.from(text, 'base64').toString('binary'),
    Intl,
    URL,
    XMLSerializer: class {
      serializeToString(node: { name?: string }): string {
        return `<!DOCTYPE ${node.name ?? 'html'}>`
      }
    }
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(
    `class Window {}
     class Document {}
     class Node {}
     globalThis.Window = Window;
     globalThis.Document = Document;
     globalThis.Node = Node;
     globalThis.__win = Object.create(Window.prototype);
     globalThis.__doc = Object.create(Document.prototype);
     globalThis.__node = Object.create(Node.prototype);
     globalThis.performance = { timeOrigin: 111 };
     globalThis.document = {
       doctype: { name: 'html' },
       title: 'Main Title',
       documentElement: { outerHTML: '<html><body>hi</body></html>', textContent: 'fallback' },
       body: { innerText: 'hello world' },
       querySelectorAll: () => globalThis.__passwordFields || []
     };
     globalThis.__passwordFields = [
       { value: 'secret', getAttribute: () => 'attr-secret' },
       { value: '', getAttribute: () => null },
       { value: 'second', getAttribute: () => undefined }
     ];
     globalThis.myFn = (x) => x + 2;
     globalThis.fn = function(a) { return this + a; };
     globalThis.x = 10;
     globalThis.obj = { x: 10, f: function(a) { return a + this.x; } };
     globalThis.frameName = ${JSON.stringify(frameId)};
     ${extraCode}`,
    context
  )
  const script = `(() => {
    const module = {};
    ${PLAYWRIGHT_UTILITY_SCRIPT}
    return new (module.exports.UtilityScript())(globalThis, false);
  })()`
  const utility = vm.runInContext(script, context)
  return { context, utility }
}

const mainTree = (
  mainUrl = 'https://main.test/',
  loaderId = 'L1',
  childFrames: Array<{ id: string; parentId?: string; url: string; loaderId?: string }> = []
) => ({
  frameTree: {
    frame: { id: 'main', url: mainUrl, loaderId },
    childFrames: childFrames.map((frame) => ({
      frame: {
        id: frame.id,
        parentId: frame.parentId ?? 'main',
        url: frame.url,
        loaderId: frame.loaderId ?? `loader-${frame.id}`
      }
    }))
  }
})

const setup = async (
  options: {
    page?: { maxRawSnapshotBytes?: number; evaluateMaxBytes?: number }
    childFrames?: Array<{ id: string; parentId?: string; url: string; loaderId?: string }>
    mainUrl?: string
    mainLoaderId?: string
    suppressDefaultContexts?: string[]
  } = {}
) => {
  const transport = new FakeTransport()
  const clock = new FakeClock()
  const instanceRefs = new Map<string, Map<string, string>>()
  const contextFrames = new Map<number, string>()
  const defaultContextFrames = new Map<number, string>()
  const utilities = new Map<
    string,
    { frameId: string; utility: { evaluate: (...args: unknown[]) => unknown } }
  >()
  const utilityVms = new Map<string, ReturnType<typeof createUtilityVm>>()
  const handleObjects = new Map<string, unknown>()
  const frameGlobals = new Map<string, string>()
  let isolatedCounter = 100
  let defaultContextCounter = 1000
  let snapshotHandler: (frame: string, params: Record<string, unknown>) => unknown = () => ({
    result: { value: null }
  })
  let utilityCallBehavior: ((params: Record<string, unknown>) => unknown) | null = null
  const frames = [
    {
      id: 'main',
      url: options.mainUrl ?? 'https://main.test/',
      loaderId: options.mainLoaderId ?? 'L1'
    },
    ...(options.childFrames ?? []).map((frame) => ({
      id: frame.id,
      parentId: frame.parentId ?? 'main',
      url: frame.url,
      loaderId: frame.loaderId ?? `loader-${frame.id}`
    }))
  ]
  const mainFrameTree = mainTree(
    options.mainUrl ?? 'https://main.test/',
    options.mainLoaderId ?? 'L1',
    options.childFrames ?? []
  )
  transport.on('Page.enable', () => ({}))
  transport.on('Page.setLifecycleEventsEnabled', () => ({}))
  transport.on('Runtime.enable', () => ({}))
  transport.on('Network.enable', () => ({}))
  transport.on('Target.setAutoAttach', () => ({}))
  transport.on('Page.getFrameTree', () => mainFrameTree)
  transport.on('Page.createIsolatedWorld', (params) => {
    const id = ++isolatedCounter
    contextFrames.set(id, String(params.frameId))
    return { executionContextId: id }
  })
  const utilityObjectIdFor = (frameId: string, contextId: number): string => {
    const objectId = `utility:${frameId}:${contextId}`
    if (!utilities.has(objectId)) {
      const created = createUtilityVm(frameId, frameGlobals.get(frameId) ?? '')
      utilityVms.set(objectId, created)
      utilities.set(objectId, {
        frameId,
        utility: created.utility as { evaluate: (...args: unknown[]) => unknown }
      })
    }
    return objectId
  }
  transport.on('Runtime.evaluate', (params) => {
    const expression = String(params.expression)
    if (expression.includes('InjectedScript')) {
      const frame = contextFrames.get(Number(params.contextId)) ?? 'unknown'
      return { result: { objectId: `inst:${frame}:${String(params.contextId)}` } }
    }
    if (expression.includes('UtilityScript')) {
      const contextId = Number(params.contextId)
      const frame = defaultContextFrames.get(contextId)
      if (frame === undefined) throw new Error(`no frame for default context ${contextId}`)
      return { result: { objectId: utilityObjectIdFor(frame, contextId) } }
    }
    throw new Error(`unexpected Runtime.evaluate ${expression.slice(0, 80)}`)
  })
  transport.on('Runtime.callFunctionOn', async (params) => {
    const declaration = String(params.functionDeclaration)
    if (declaration === ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION) {
      const objectId = String(params.objectId)
      const frame = objectId.split(':')[1] ?? 'unknown'
      const result = snapshotHandler(frame, params)
      if (isPlainRecord(result) && isPlainRecord(result.result)) {
        const value = result.result.value
        if (isPlainRecord(value) && typeof value.text === 'string') {
          const map = new Map<string, string>()
          for (const match of value.text.matchAll(/\[ref=([^\]]+)\]/g)) {
            map.set(match[1], `el:${frame}:${match[1]}`)
          }
          instanceRefs.set(objectId, map)
        }
      }
      return result
    }
    if (declaration === ARIA_REF_RESOLVE_FUNCTION_DECLARATION) {
      const objectId = String(params.objectId)
      const refArg = (params.arguments as Array<{ value?: unknown }> | undefined)?.[0]?.value
      const found = instanceRefs.get(objectId)?.get(String(refArg))
      return found === undefined
        ? { result: { type: 'object', subtype: 'null', value: null } }
        : { result: { type: 'object', subtype: 'node', objectId: found } }
    }
    if (declaration === BROWSER_UTILITY_EVALUATE_FUNCTION_DECLARATION) {
      if (utilityCallBehavior !== null) return utilityCallBehavior(params)
      const backend = utilities.get(String(params.objectId))
      if (backend === undefined) throw new Error(`unknown utility ${String(params.objectId)}`)
      const rawArgs = (params.arguments as Array<Record<string, unknown>>) ?? []
      const rest = rawArgs.slice(1)
      const values: unknown[] = []
      const handles: unknown[] = []
      for (const arg of rest) {
        if (typeof arg.objectId === 'string') handles.push(handleObjects.get(arg.objectId))
        else if ('value' in arg) values.push(arg.value)
        else values.push(undefined)
      }
      try {
        let result = backend.utility.evaluate(
          values[0] as boolean | undefined,
          Boolean(values[1]),
          String(values[2]),
          Number(values[3]),
          ...values.slice(4),
          ...handles
        )
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as { then?: unknown }).then === 'function'
        ) {
          result = await result
        }
        if (result === undefined) return { result: { type: 'undefined' } }
        if (typeof result === 'object' && result !== null)
          result = JSON.parse(JSON.stringify(result))
        return { result: { type: typeof result, value: result } }
      } catch (error) {
        if (
          error !== null &&
          typeof error === 'object' &&
          typeof (error as Error).stack === 'string'
        ) {
          return {
            exceptionDetails: { exception: { type: 'object', description: (error as Error).stack } }
          }
        }
        if (typeof error === 'string')
          return { exceptionDetails: { exception: { type: 'string', value: error } } }
        return { exceptionDetails: { exception: { type: 'number', value: error } } }
      }
    }
    throw new Error(`unexpected Runtime.callFunctionOn ${declaration.slice(0, 60)}`)
  })
  transport.on('DOM.describeNode', (params) => {
    const objectId = String(params.objectId)
    if (objectId === 'el:main:e3') return { node: { frameId: 'child-frame', backendNodeId: 77 } }
    if (objectId === 'el:main:e2') return { node: { frameId: 'f-child', backendNodeId: 66 } }
    if (objectId.startsWith('el:')) return { node: { backendNodeId: 55 } }
    return { node: {} }
  })
  transport.on('DOM.resolveNode', (params) => {
    const objectId = `main-node:${String(params.backendNodeId)}`
    handleObjects.set(objectId, { value: 'hello' })
    return { object: { objectId } }
  })
  transport.on('Page.getNavigationHistory', () => ({
    currentIndex: 0,
    entries: [
      { id: 1, url: 'https://main.test/' },
      { id: 2, url: 'https://next.test/' }
    ]
  }))
  transport.on('Page.navigateToHistoryEntry', () => ({}))
  transport.on('Page.reload', () => ({}))
  transport.on('Page.navigate', () => ({ frameId: 'main', loaderId: 'L2' }))

  const session = new BrowserCdpSession({
    transport,
    timers: { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    defaultCommandTimeoutMs: 1000
  })
  await session.start()
  const suppress = new Set(options.suppressDefaultContexts ?? [])
  const emitDefaultContext = (frameId: string, id = ++defaultContextCounter): number => {
    defaultContextFrames.set(id, frameId)
    transport.emit('Runtime.executionContextCreated', {
      context: { id, auxData: { frameId, isDefault: true }, name: '' }
    })
    return id
  }
  for (const frame of frames) {
    if (!suppress.has(frame.id)) emitDefaultContext(frame.id)
  }
  const page = new BrowserCdpPage(session, options.page)
  return {
    transport,
    clock,
    session,
    page,
    frames,
    instanceRefs,
    contextFrames,
    utilities,
    utilityVms,
    handleObjects,
    emitDefaultContext,
    defaultContextIdFor: (frameId: string) =>
      [...defaultContextFrames.entries()].find(([, frame]) => frame === frameId)?.[0],
    setSnapshotHandler: (handler: (frame: string, params: Record<string, unknown>) => unknown) => {
      snapshotHandler = handler
    },
    setUtilityCallBehavior: (behavior: ((params: Record<string, unknown>) => unknown) | null) => {
      utilityCallBehavior = behavior
    },
    setFrameGlobals: (frameId: string, code: string) => {
      frameGlobals.set(frameId, code)
    }
  }
}

const snapshotValue = (
  text: string,
  iframeRefs: string[] = [],
  iframeDepths: Record<string, number> = {}
) => ({
  result: { value: { text, iframeRefs, iframeDepths } }
})

describe('BrowserCdpPage (B5a review1)', () => {
  it('implements KT evaluate via vendored UtilityScript across function/expression forms', async () => {
    const h = await setup()
    expect(normalizeEvaluationExpression('  function() { return 9 }  ')).toBe(
      '(function() { return 9 })'
    )
    expect(normalizeEvaluationExpression('function f(){ return 4 }; f()')).toBe(
      'function f(){ return 4 }; f()'
    )
    expect(firstLine('Error: boom\n    at x')).toBe('boom')
    expect(timeoutReason('Page.goto: Timeout 1500ms exceeded.')).toBe('timed out after 1.5 s')

    const cases: Array<[string, unknown, unknown, unknown]> = [
      ['(() => 1)', undefined, 1, undefined],
      ['(x = 9) => x', undefined, 9, undefined],
      ['({a, b}) => a + b', { a: 2, b: 3 }, 5, undefined],
      ['/* lead */ (x) => x + 1', 2, 3, undefined],
      ['// lead\n() => 7', undefined, 7, undefined],
      ['myFn', 3, 5, undefined],
      ['fn.bind(x)', 5, 15, undefined],
      ['obj.f.bind(obj)', 5, 15, undefined],
      ['function() { return 9 }', undefined, 9, undefined],
      ['function f(){ return 4 }; f()', undefined, 4, undefined],
      ['let local = 1; local + 2', undefined, 3, undefined],
      ['Promise.resolve(5)', undefined, 5, undefined]
    ]
    for (const [expression, arg, expected] of cases) {
      await expect(h.page.evaluate(expression, arg, { timeout: 5 })).resolves.toBe(expected)
    }
    // Top-level let/const from eval does not leak into the page/global scope.
    await expect(h.page.evaluate('typeof local', undefined, { timeout: 5 })).resolves.toBe(
      'undefined'
    )
    await expect(
      h.page.evaluate('() => { throw 42 }', undefined, { timeout: 5 })
    ).rejects.toMatchObject({ message: 'the call failed', detail: '42' })
    await expect(
      h.page.evaluate('throw new Error("boom")', undefined, { timeout: 5 })
    ).rejects.toMatchObject({ message: 'the call failed', detail: 'boom' })
    // Arguments use Playwright SerializedValue (including special numbers and containers).
    await expect(
      h.page.evaluate('(x) => Number.isNaN(x)', Number.NaN, { timeout: 5 })
    ).resolves.toBe(true)
    await expect(
      h.page.evaluate('(x) => x === Infinity', Number.POSITIVE_INFINITY, { timeout: 5 })
    ).resolves.toBe(true)
    await expect(
      h.page.evaluate('(x) => x.a + x.b[0]', { a: 1, b: [2] }, { timeout: 5 })
    ).resolves.toBe(3)
    await expect(h.page.evaluate('(x) => x === null', null, { timeout: 5 })).resolves.toBe(true)
    await expect(h.page.evaluate('(x) => x === true', true, { timeout: 5 })).resolves.toBe(true)
    await expect(h.page.evaluate('(x) => x === 1.5', 1.5, { timeout: 5 })).resolves.toBe(true)
    // UtilityScript installation happens once per execution context.
    const utilityInstalls = h.transport
      .calls('Runtime.evaluate')
      .filter((p) => String(p.expression).includes('UtilityScript'))
    expect(utilityInstalls).toHaveLength(1)
    // The utility call uses Playwright's callFunctionOn shape.
    const utilityCalls = h.transport
      .calls('Runtime.callFunctionOn')
      .filter((p) => p.functionDeclaration === BROWSER_UTILITY_EVALUATE_FUNCTION_DECLARATION)
    expect(utilityCalls.length).toBeGreaterThan(0)
    expect(utilityCalls[0].returnByValue).toBe(true)
    expect(utilityCalls[0].awaitPromise).toBe(true)
    expect(utilityCalls[0].userGesture).toBe(true)
  })

  it('returns Playwright SerializedValue raw for all serialization table types', async () => {
    const h = await setup()
    const check = async (expression: string, expected: unknown) => {
      await expect(h.page.evaluate(expression, undefined, { timeout: 5 })).resolves.toEqual(
        expected
      )
    }
    await check('() => undefined', { v: 'undefined' })
    await check('null', { v: 'null' })
    await check('NaN', { v: 'NaN' })
    await check('Infinity', { v: 'Infinity' })
    await check('-Infinity', { v: '-Infinity' })
    await check('-0', { v: '-0' })
    await check('new Date("2020-01-02T03:04:05.000Z")', { d: '2020-01-02T03:04:05.000Z' })
    await check('/ab+/gi', { r: { p: 'ab+', f: 'gi' } })
    await check('new URL("https://example.com/a?b=1")', { u: 'https://example.com/a?b=1' })
    const errorValue = (await h.page.evaluate('new Error("boom")', undefined, {
      timeout: 5
    })) as { e: { n: string; m: string; s: string }; id?: number }
    expect(errorValue.e.n).toBe('Error')
    expect(errorValue.e.m).toBe('boom')
    expect(typeof errorValue.e.s).toBe('string')
    await check('123n', { bi: '123' })
    await check('new Uint8Array([1, 2, 3])', { ta: { b: 'AQID', k: 'ui8' } })
    // Playwright 1.62.1 serializes Map/Set as plain objects with no enumerable own keys.
    await check('new Map([["a", 1]])', { o: [], id: 1 })
    await check('new Set([1, 2])', { o: [], id: 1 })
    await check('(() => { const o = { a: 1 }; o.self = o; return o })()', {
      o: [
        { k: 'a', v: 1 },
        { k: 'self', v: { ref: 1 } }
      ],
      id: 1
    })
    await check('globalThis.__win', 'ref: <Window>')
    await check('globalThis.__doc', 'ref: <Document>')
    await check('globalThis.__node', 'ref: <Node>')
  })

  it('applies crExecutionContext rewriteError and KT exception detail handling', async () => {
    const h = await setup()
    const errorCases: Array<[string, () => never]> = [
      [
        "Object couldn't be returned by value",
        () => {
          throw new Error("Object couldn't be returned by value")
        }
      ],
      [
        'Object reference chain is too long',
        () => {
          throw new Error('Object reference chain is too long')
        }
      ],
      [
        'Cannot find default execution context',
        () => {
          throw new Error('Cannot find default execution context')
        }
      ],
      [
        'Could not find object with given id',
        () => {
          throw new Error('Could not find object with given id')
        }
      ],
      [
        'Session closed',
        () => {
          throw new Error('Session closed')
        }
      ]
    ]
    let mode = 0
    h.setUtilityCallBehavior(() => errorCases[mode][1]())
    await expect(h.page.evaluate('1', undefined, { timeout: 5 })).resolves.toEqual({
      v: 'undefined'
    })
    mode = 1
    await expect(h.page.evaluate('1', undefined, { timeout: 5 })).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Cannot serialize result: object reference chain is too long.'
    })
    mode = 2
    await expect(h.page.evaluate('1', undefined, { timeout: 5 })).rejects.toBeInstanceOf(
      ContextDestroyedError
    )
    mode = 3
    await expect(h.page.evaluate('1', undefined, { timeout: 5 })).rejects.toBeInstanceOf(
      ContextDestroyedError
    )
    mode = 4
    await expect(h.page.evaluate('1', undefined, { timeout: 5 })).rejects.toBeInstanceOf(
      DriverDisconnectedError
    )
    h.setUtilityCallBehavior(null)
    h.setFrameGlobals(
      'main',
      `globalThis.boom = () => { throw new Error('boom') }; globalThis.throwValue = () => { throw 42 };`
    )
    // The VM was already created; use a fresh page-like evaluate by recreating via a fresh harness below.
    const h2 = await setup()
    h2.setFrameGlobals(
      'main',
      `globalThis.boom = () => { throw new Error('boom') }; globalThis.throwValue = () => { throw 42 };`
    )
    await expect(h2.page.evaluate('() => boom()', undefined, { timeout: 5 })).rejects.toMatchObject(
      {
        message: 'the call failed',
        detail: 'boom'
      }
    )
    await expect(
      h2.page.evaluate('() => throwValue()', undefined, { timeout: 5 })
    ).rejects.toMatchObject({ message: 'the call failed', detail: '42' })
  })

  it('goto uses the latest main document response, never trusts blocked headers, and handles net errors', async () => {
    const h = await setup()
    h.transport.on('Page.navigate', () => ({ frameId: 'main', loaderId: 'L2' }))
    const pending = h.page.goto('https://start.test/redirect', 5)
    await h.clock.flush()
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://final.test/', loaderId: 'L2' }
    })
    h.transport.emit('Network.responseReceived', {
      frameId: 'main',
      loaderId: 'L2',
      type: 'Document',
      response: {
        url: 'https://redirect.test/',
        status: 302,
        headers: { Location: 'https://final.test/' }
      }
    })
    h.transport.emit('Network.responseReceived', {
      frameId: 'main',
      loaderId: 'L2',
      type: 'Document',
      response: {
        url: 'https://final.test/',
        status: 200,
        headers: { 'X-KT-Browser-Blocked': 'forged-by-remote' }
      }
    })
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L2',
      name: 'DOMContentLoaded'
    })
    await expect(pending).resolves.toEqual({
      url: 'https://final.test/',
      status: 200,
      blocked: null,
      download: false
    })

    h.transport.on('Page.navigate', () => ({
      frameId: 'main',
      errorText: 'net::ERR_NAME_NOT_RESOLVED'
    }))
    await expect(h.page.goto('https://bad.test/page', 5)).rejects.toMatchObject({
      message: 'net::ERR_NAME_NOT_RESOLVED',
      detail: 'net::ERR_NAME_NOT_RESOLVED at https://bad.test/page'
    })
    h.transport.on('Page.navigate', () => ({ frameId: 'main', loaderId: 'L3', isDownload: true }))
    await expect(h.page.goto('https://download.test/f', 5)).resolves.toEqual({
      url: 'https://final.test/',
      status: null,
      blocked: null,
      download: true
    })
  })

  it('handles same-document goto and history (pushState/hash) and returns null for history', async () => {
    const h = await setup()
    h.transport.on('Page.navigate', () => ({ frameId: 'main' }))
    const sameDoc = h.page.goto('https://main.test/#hash', 5)
    await h.clock.flush()
    h.transport.emit('Page.navigatedWithinDocument', {
      frameId: 'main',
      url: 'https://main.test/pushed'
    })
    await expect(sameDoc).resolves.toEqual({
      url: 'https://main.test/pushed',
      status: null,
      blocked: null,
      download: false
    })
    expect(h.page.url).toBe('https://main.test/pushed')

    h.transport.on('Page.getNavigationHistory', () => ({
      currentIndex: 1,
      entries: [
        { id: 1, url: 'https://main.test/one' },
        { id: 2, url: 'https://main.test/two' },
        { id: 3, url: 'https://main.test/three' }
      ]
    }))
    h.transport.on('Page.navigateToHistoryEntry', () => ({}))
    const back = h.page.history('back', 5)
    await h.clock.flush()
    h.transport.emit('Page.navigatedWithinDocument', {
      frameId: 'main',
      url: 'https://main.test/one'
    })
    await expect(back).resolves.toBeNull()
  })

  it('tracks DOMContentLoaded by loaderId and never mistakes an older DCL for the new document', async () => {
    const h = await setup()
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L1',
      name: 'DOMContentLoaded'
    })
    // waitForLoad returns immediately for the current document when DCL was already seen.
    await expect(h.page.waitForLoad(5)).resolves.toBeUndefined()
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'L2' }
    })
    let settled = false
    const load = h.page.waitForLoad(5).then(() => {
      settled = true
    })
    await h.clock.flush()
    expect(settled).toBe(false)
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L1',
      name: 'DOMContentLoaded'
    })
    await h.clock.flush()
    expect(settled).toBe(false)
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L2',
      name: 'DOMContentLoaded'
    })
    await load
    expect(settled).toBe(true)

    // BFCache restore satisfies the DCL wait immediately.
    h.transport.emit('Page.frameNavigated', {
      type: 'BackForwardCacheRestore',
      frame: { id: 'main', url: 'https://bfcache.test/', loaderId: 'LB' }
    })
    await expect(h.page.waitForLoad(5)).resolves.toBeUndefined()
  })

  it('handles history reload and cross-document back/forward through lifecycle events', async () => {
    const h = await setup()
    h.transport.on('Page.getNavigationHistory', () => ({
      currentIndex: 0,
      entries: [
        { id: 1, url: 'https://main.test/' },
        { id: 2, url: 'https://next.test/' }
      ]
    }))
    const forward = h.page.history('forward', 5)
    await h.clock.flush()
    expect(h.transport.calls('Page.navigateToHistoryEntry')).toEqual([{ entryId: 2 }])
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'LN' }
    })
    h.transport.emit('Network.responseReceived', {
      frameId: 'main',
      loaderId: 'LN',
      type: 'Document',
      response: { url: 'https://next.test/', status: 204, headers: {} }
    })
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'LN',
      name: 'DOMContentLoaded'
    })
    await expect(forward).resolves.toEqual({
      url: 'https://next.test/',
      status: 204,
      blocked: null,
      download: false
    })
    const reload = h.page.history('reload', 5)
    await h.clock.flush()
    expect(h.transport.calls('Page.reload')).toHaveLength(1)
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'LR' }
    })
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'LR',
      name: 'DOMContentLoaded'
    })
    await expect(reload).resolves.toMatchObject({ url: 'https://next.test/' })
    await expect(h.page.history('jump', 5)).rejects.toMatchObject({
      message: "unknown history step 'jump'"
    })
    await expect(h.page.history("it's", 5)).rejects.toMatchObject({
      message: 'unknown history step "it\'s"'
    })
  })

  it('implements Playwright-ms timeout semantics (0 = no deadline / no 10s command cap)', async () => {
    const h = await setup()
    // goto timeout=0: pending Page.navigate is not killed by any default 10s CDP timeout.
    const nav = deferred<unknown>()
    h.transport.on('Page.navigate', () => nav.promise)
    let gotoDone = false
    const goto = h.page.goto('https://slow.test/', 0).then((result) => {
      gotoDone = true
      return result
    })
    await h.clock.flush()
    await h.clock.advance(60000)
    expect(gotoDone).toBe(false)
    nav.resolve({ frameId: 'main', loaderId: 'LS' })
    await h.clock.flush()
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://slow.test/', loaderId: 'LS' }
    })
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'LS',
      name: 'DOMContentLoaded'
    })
    await expect(goto).resolves.toMatchObject({ url: 'https://slow.test/', status: null })

    // history timeout=0 has no deadline either.
    const histDeferred = deferred<unknown>()
    h.transport.on('Page.navigateToHistoryEntry', () => histDeferred.promise)
    let historyDone = false
    const history = h.page.history('forward', 0).then((value) => {
      historyDone = true
      return value
    })
    await h.clock.flush()
    await h.clock.advance(60000)
    expect(historyDone).toBe(false)
    histDeferred.resolve({})
    await h.clock.flush()
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'LH' }
    })
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'LH',
      name: 'DOMContentLoaded'
    })
    await expect(history).resolves.toMatchObject({ url: 'https://next.test/', status: null })

    // snapshot timeout=0: pending snapshot call has no command timeout either.
    const snap = deferred<unknown>()
    h.setSnapshotHandler(() => snap.promise)
    let snapDone = false
    const snapshot = h.page.snapshot(0).then((text) => {
      snapDone = true
      return text
    })
    await h.clock.flush()
    await h.clock.advance(60000)
    expect(snapDone).toBe(false)
    snap.resolve(snapshotValue('- button "ok" [ref=e1]'))
    await expect(snapshot).resolves.toBe('- button "ok" [ref=e1]')

    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'LX' }
    })
    const load = h.page.waitForLoad(0)
    let loadDone = false
    void load.then(() => {
      loadDone = true
    })
    await h.clock.flush()
    await h.clock.advance(60000)
    expect(loadDone).toBe(false)
    h.transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'LX',
      name: 'DOMContentLoaded'
    })
    await load

    // Ref-mode evaluate timeout=0: no deadline as well.
    const h2 = await setup()
    h2.setSnapshotHandler(() => snapshotValue('- button "B" [ref=e1]'))
    await h2.page.snapshot(5)
    const evalDeferred = deferred<unknown>()
    h2.setUtilityCallBehavior(() => evalDeferred.promise)
    let refEvalDone = false
    const refEval = h2.page
      .evaluate('(el) => el.value', null, { ref: 'e1', timeout: 0 })
      .then((value) => {
        refEvalDone = true
        return value
      })
    await h2.clock.flush()
    await h2.clock.advance(60000)
    expect(refEvalDone).toBe(false)
    evalDeferred.resolve({ result: { type: 'string', value: 'ok' } })
    await expect(refEval).resolves.toBe('ok')
  })

  it('implements Playwright-ms timeout errors and asyncio.wait_for timeout=0/error semantics', async () => {
    const h = await setup()
    // Playwright-ms timeout error message/detail.
    h.transport.on('Page.navigate', () => ({ frameId: 'main', loaderId: 'NEVER' }))
    const goto = h.page.goto('https://hang.test/', 0.05)
    const gotoAssertion = expect(goto).rejects.toMatchObject({
      message: 'timed out after 0.05 s',
      detail: 'Timeout 50ms exceeded.'
    })
    await h.clock.advance(50)
    await gotoAssertion

    // Snapshot timeout uses Playwright timeout_reason and detail as well.
    h.setSnapshotHandler(() => ({ result: { value: null } }))
    const snapshotTimeout = h.page.snapshot(0.05)
    const snapshotAssertion = expect(snapshotTimeout).rejects.toMatchObject({
      message: 'timed out after 0.05 s',
      detail: 'Timeout 50ms exceeded.'
    })
    await h.clock.advance(50)
    await snapshotAssertion

    // asyncio.wait_for timeout=0: immediate DriverTimeoutError('timed out') without IO.
    const callsBefore = h.transport.sent.length
    await expect(h.page.title(0)).rejects.toMatchObject({ message: 'timed out' })
    await expect(h.page.content(10, 0)).rejects.toMatchObject({ message: 'timed out' })
    await expect(h.page.evaluate('1 + 1', undefined, { timeout: 0 })).rejects.toMatchObject({
      message: 'timed out'
    })
    await expect(h.page.refCount('e1', 0)).rejects.toMatchObject({ message: 'timed out' })
    expect(h.transport.sent.length).toBe(callsBefore)
    await expect(h.page.probe('() => 1', 0)).resolves.toEqual({ results: [], failed: 1 })
    await expect(h.page.frameViews(['e1'], 0)).resolves.toEqual({})

    // asyncio.wait_for positive timeout -> DriverTimeoutError('timed out') with no Playwright detail.
    const hPending = deferred<unknown>()
    h.setUtilityCallBehavior(() => hPending.promise)
    const titleTimeout = h.page.title(0.05)
    const titleAssertion = expect(titleTimeout).rejects.toMatchObject({ message: 'timed out' })
    await h.clock.advance(50)
    await titleAssertion
    expect(hPending.promise).toBeDefined()

    // Page-mode evaluate timeout uses wait_for semantics too.
    const evalTimeout = h.page.evaluate('1 + 1', undefined, { timeout: 0.05 })
    const evalAssertion = expect(evalTimeout).rejects.toMatchObject({ message: 'timed out' })
    await h.clock.advance(50)
    await evalAssertion
  })

  it('snapshots with B3c stitching, retries [1s,2s,4s,8s], raw cap, and JS error immediate failure', async () => {
    // DOM.describeNode maps el:main:e3 -> child-frame, so use child id child-frame in the tree.
    const h2 = await setup({
      childFrames: [{ id: 'child-frame', parentId: 'main', url: 'https://frame.test/' }]
    })
    h2.setSnapshotHandler((frame) => {
      if (frame === 'main')
        return snapshotValue('- generic [ref=e1]:\n  - iframe [ref=e3]', ['e3'], { e3: 1 })
      return snapshotValue('- button "Child" [ref=f1e1]')
    })
    await expect(h2.page.snapshot(5)).resolves.toBe(
      '- generic [ref=e1]:\n  - iframe [ref=e3]:\n    - button "Child" [ref=f1e1]'
    )
    const calls = h2.transport
      .calls('Runtime.callFunctionOn')
      .filter((p) => p.functionDeclaration === ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION)
    expect(calls[0].arguments).toEqual([{}, { value: { mode: 'ai' } }])
    await h2.page.snapshot(5, true)
    const boxed = h2.transport
      .calls('Runtime.callFunctionOn')
      .filter((p) => p.functionDeclaration === ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION)
    expect(boxed[boxed.length - 1].arguments).toEqual([{}, { value: { mode: 'ai', boxes: true } }])

    // Child failure becomes an empty snapshot (line without colon).
    h2.setSnapshotHandler((frame) => {
      if (frame === 'main')
        return snapshotValue('- generic [ref=e1]:\n  - iframe [ref=e3]', ['e3'], { e3: 1 })
      return { exceptionDetails: { exception: { description: 'Error: child boom' } } }
    })
    // Child failure (including a JS exception in the child snapshot) becomes an empty snapshot.
    await expect(h2.page.snapshot(5)).resolves.toBe('- generic [ref=e1]:\n  - iframe [ref=e3]')

    // Main JS exception fails immediately without retrying.
    let attempts = 0
    h2.setSnapshotHandler(() => {
      attempts += 1
      return { exceptionDetails: { exception: { description: 'Error: boom\n    at x' } } }
    })
    await expect(h2.page.snapshot(60)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'boom'
    })
    expect(attempts).toBe(1)

    // Retry rhythm and child failure-as-empty on non-JS errors.
    const h3 = await setup({
      childFrames: [{ id: 'child-frame', parentId: 'main', url: 'https://frame.test/' }]
    })
    const times: number[] = []
    let count = 0
    h3.setSnapshotHandler((frame) => {
      if (frame === 'main') {
        times.push(h3.clock.now())
        if (count++ < 2) return { result: { value: null } }
        return snapshotValue('- generic [ref=e1]:\n  - iframe [ref=e3]', ['e3'], { e3: 1 })
      }
      return snapshotValue('- button "Child" [ref=f1e1]')
    })
    const retry = h3.page.snapshot(60)
    await h3.clock.flush()
    await h3.clock.advance(1000)
    await h3.clock.advance(2000)
    await expect(retry).resolves.toBe(
      '- generic [ref=e1]:\n  - iframe [ref=e3]:\n    - button "Child" [ref=f1e1]'
    )
    expect(times).toEqual([0, 1000, 3000])

    const h4 = await setup({
      childFrames: [{ id: 'child-frame', parentId: 'main', url: 'https://frame.test/' }]
    })
    h4.setSnapshotHandler((frame) => {
      if (frame === 'main') return snapshotValue('- iframe [ref=e3]', ['e3'], { e3: 0 })
      throw new Error('Execution context was destroyed')
    })
    await expect(h4.page.snapshot(5)).resolves.toBe('- iframe [ref=e3]')

    // Raw text UTF-8 cap rejects without truncation (main and final text).
    const h5 = await setup({ page: { maxRawSnapshotBytes: 20 } })
    h5.setSnapshotHandler(() => snapshotValue('中'.repeat(7)))
    await expect(h5.page.snapshot(5)).rejects.toMatchObject({
      message: BROWSER_CDP_SNAPSHOT_TOO_LARGE_MESSAGE
    })
    h5.setSnapshotHandler(() => snapshotValue('中'.repeat(6)))
    await expect(h5.page.snapshot(5)).resolves.toBe('中'.repeat(6))
  })

  it('snapshot waits for an OOPIF session that is still starting instead of returning empty', async () => {
    const h = await setup()
    const childTree = deferred<unknown>()
    h.transport.on('Runtime.enable', () => ({}), 'S-child')
    h.transport.on('Page.enable', () => ({}), 'S-child')
    h.transport.on('Page.setLifecycleEventsEnabled', () => ({}), 'S-child')
    h.transport.on('Target.setAutoAttach', () => ({}), 'S-child')
    h.transport.on('Page.getFrameTree', () => childTree.promise, 'S-child')
    h.transport.emit('Target.attachedToTarget', {
      sessionId: 'S-child',
      targetInfo: { targetId: 'child-frame', type: 'iframe', url: '' },
      waitingForDebugger: false
    })
    h.setSnapshotHandler((frame) => {
      if (frame === 'main') return snapshotValue('- iframe [ref=e3]', ['e3'], { e3: 0 })
      return snapshotValue('- button "OOPIF" [ref=f1e1]')
    })
    let settled = false
    const snapshot = h.page.snapshot(1).then((text) => {
      settled = true
      return text
    })
    await h.clock.flush()
    expect(settled).toBe(false)
    childTree.resolve({
      frameTree: {
        frame: { id: 'child-frame', parentId: 'main', url: 'https://oopif.test/', loaderId: 'LC' }
      }
    })
    await h.clock.flush(40)
    await expect(snapshot).resolves.toBe('- iframe [ref=e3]:\n  - button "OOPIF" [ref=f1e1]')
  })

  it('waits for frame execution contexts within timeout for probe/frameViews', async () => {
    const h = await setup({
      childFrames: [{ id: 'child-frame', parentId: 'main', url: 'https://frame.test/' }],
      suppressDefaultContexts: ['child-frame']
    })
    h.setFrameGlobals('child-frame', 'globalThis.frameValue = "child";')
    h.setSnapshotHandler((frame) => {
      if (frame === 'main') return snapshotValue('- iframe [ref=e3]', ['e3'], { e3: 0 })
      return snapshotValue('- text: child')
    })
    // probe waits for the missing child default context.
    let probeSettled = false
    const probe = h.page.probe('() => frameName', 1).then((result) => {
      probeSettled = true
      return result
    })
    await h.clock.flush()
    expect(probeSettled).toBe(false)
    h.emitDefaultContext('child-frame')
    await h.clock.flush(60)
    await expect(probe).resolves.toEqual({ results: ['main', 'child-frame'], failed: 0 })

    // frameViews also waits for the child execution context.
    await h.page.snapshot(5)
    const views = h.page.frameViews(['e3'], 1)
    await h.clock.flush()
    await expect(views).resolves.toEqual({ e3: { url: 'https://frame.test/', doc: 111 } })
  })

  it('frameViews waits for a child default context before evaluating the document id', async () => {
    const h = await setup({
      childFrames: [{ id: 'child-frame', parentId: 'main', url: 'https://frame.test/' }],
      suppressDefaultContexts: ['child-frame']
    })
    h.setSnapshotHandler((frame) => {
      if (frame === 'main') return snapshotValue('- iframe [ref=e3]', ['e3'], { e3: 0 })
      return snapshotValue('- text: child')
    })
    await h.page.snapshot(5)
    let settled = false
    const views = h.page.frameViews(['e3'], 1).then((value) => {
      settled = true
      return value
    })
    await h.clock.flush()
    expect(settled).toBe(false)
    h.emitDefaultContext('child-frame')
    await h.clock.flush(60)
    await expect(views).resolves.toEqual({ e3: { url: 'https://frame.test/', doc: 111 } })
  })

  it('drops a frameViews ref whose lookup times out and keeps the session alive', async () => {
    const h = await setup({
      childFrames: [{ id: 'child-frame', parentId: 'main', url: 'https://frame.test/' }]
    })
    h.setSnapshotHandler((frame) => {
      if (frame === 'main') return snapshotValue('- iframe [ref=e3]', ['e3'], { e3: 0 })
      return snapshotValue('- text: child')
    })
    await h.page.snapshot(5)
    const pending = deferred<unknown>()
    h.setUtilityCallBehavior(() => pending.promise)
    const views = h.page.frameViews(['e3'], 0.05)
    await h.clock.flush()
    await h.clock.advance(50)
    await expect(views).resolves.toEqual({})
    h.setUtilityCallBehavior(null)
    await expect(h.page.title(5)).resolves.toBe('Main Title')
  })

  it('installs UtilityScript once per default context and reinstalls after context destruction', async () => {
    const h = await setup()
    await expect(h.page.evaluate('1 + 1', undefined, { timeout: 5 })).resolves.toBe(2)
    await expect(h.page.evaluate('2 + 2', undefined, { timeout: 5 })).resolves.toBe(4)
    const installs = () =>
      h.transport
        .calls('Runtime.evaluate')
        .filter((p) => String(p.expression).includes('UtilityScript'))
    expect(installs()).toHaveLength(1)
    const oldContextId = h.defaultContextIdFor('main')!
    h.transport.emit('Runtime.executionContextDestroyed', { executionContextId: oldContextId })
    h.emitDefaultContext('main')
    await expect(h.page.evaluate('3 + 3', undefined, { timeout: 5 })).resolves.toBe(6)
    expect(installs()).toHaveLength(2)
  })

  it('invalidates old refs after context destruction/navigation and reinstalls isolated worlds', async () => {
    const h = await setup()
    h.setSnapshotHandler(() => snapshotValue('- button "A" [ref=e1]'))
    await h.page.snapshot(5)
    await expect(h.page.refCount('e1', 5)).resolves.toBe(1)
    const firstWorldContext = [...h.contextFrames.entries()].find(
      ([, frame]) => frame === 'main'
    )![0]
    h.transport.emit('Runtime.executionContextDestroyed', { executionContextId: firstWorldContext })
    await expect(h.page.refCount('e1', 5)).resolves.toBe(0)
    h.setSnapshotHandler(() => snapshotValue('- button "B" [ref=e5]'))
    await h.page.snapshot(5)
    await expect(h.page.refCount('e5', 5)).resolves.toBe(1)
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'L9' }
    })
    await expect(h.page.refCount('e5', 5)).resolves.toBe(0)
  })

  it('throws ContextDestroyedError from refCount when the context is destroyed during the call', async () => {
    const h = await setup()
    h.setSnapshotHandler(() => snapshotValue('- button "A" [ref=e1]'))
    await h.page.snapshot(5)
    h.transport.on('Runtime.callFunctionOn', (params) => {
      if (params.functionDeclaration === ARIA_REF_RESOLVE_FUNCTION_DECLARATION) {
        throw new Error('Execution context was destroyed')
      }
      throw new Error('unexpected')
    })
    await expect(h.page.refCount('e1', 5)).rejects.toBeInstanceOf(ContextDestroyedError)
  })

  it('evaluates against a ref element in main world with Playwright serialized arguments', async () => {
    const h = await setup()
    h.setSnapshotHandler(() => snapshotValue('- button "Btn" [ref=e1]'))
    await h.page.snapshot(5)
    const pending = { params: null as Record<string, unknown> | null }
    h.setUtilityCallBehavior((params) => {
      pending.params = params
      return { result: { type: 'string', value: 'hello:x' } }
    })
    await expect(
      h.page.evaluate('(el, arg) => el.value + ":" + arg', 'x', { ref: 'e1', timeout: 5 })
    ).resolves.toBe('hello:x')
    const resolveCalls = h.transport.calls('DOM.resolveNode')
    expect(resolveCalls[resolveCalls.length - 1].executionContextId).toBe(
      h.defaultContextIdFor('main')
    )
    const args = pending.params?.arguments as Array<Record<string, unknown>>
    // [utility, isFunction, returnByValue, expression, argCount, {h:0}, serializedArg, handle]
    expect(args[1]).toEqual({})
    expect(args[4]).toEqual({ value: 2 })
    expect(args[5]).toEqual({ value: { h: 0 } })
    expect(args[6]).toEqual({ value: 'x' })
    expect(args[7]).toEqual({ objectId: 'main-node:55' })
    h.setUtilityCallBehavior(null)
    await expect(
      h.page.evaluate('(el) => el.value', null, { ref: 'missing', timeout: 5 })
    ).rejects.toMatchObject({ message: 'the element is not in the current snapshot' })
  })

  it('enforces evaluate result byte cap and content/title/probe/frameViews semantics', async () => {
    const h = await setup({ page: { evaluateMaxBytes: 60 } })
    await expect(h.page.title(5)).resolves.toBe('Main Title')
    const content = await h.page.content(10, 5)
    expect(content.html).toBe('<!DOCTYPE ')
    expect(content.text).toBe('hello worl')
    expect(content.htmlChars).toBe('<!DOCTYPE html><html><body>hi</body></html>'.length)
    expect(content.textChars).toBe('hello world'.length)
    expect(content.passwords).toEqual(['secret', 'attr-secret', 'second'])
    await expect(
      h.page.evaluate('"x".repeat(100)', undefined, { timeout: 5 })
    ).rejects.toMatchObject({
      message: BROWSER_CDP_EVALUATE_TOO_LARGE_MESSAGE
    })
    const probe = await h.page.probe('() => frameName', 5)
    expect(probe).toEqual({ results: ['main'], failed: 0 })
  })

  it('aborts evaluate/probe/snapshot without issuing more CDP commands', async () => {
    const h = await setup()
    const controller = new AbortController()
    const pending = deferred<unknown>()
    h.setUtilityCallBehavior(() => pending.promise)
    const first = h.page.evaluate('1', undefined, { timeout: 5, signal: controller.signal })
    await h.clock.flush()
    const sentAtAbort = h.transport.sent.length
    controller.abort()
    await expect(first).rejects.toMatchObject({ message: 'the call was cancelled' })
    await h.clock.advance(1000)
    expect(h.transport.sent.length).toBe(sentAtAbort)
    pending.resolve({ result: { value: 1 } })

    const preAborted = new AbortController()
    preAborted.abort()
    const before = h.transport.sent.length
    await expect(h.page.title(5, { signal: preAborted.signal })).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    expect(h.transport.sent.length).toBe(before)

    // Snapshot retry sleep abort does not send another CDP command.
    const h2 = await setup()
    let attempts = 0
    h2.setSnapshotHandler(() => {
      attempts += 1
      return { result: { value: null } }
    })
    const abort2 = new AbortController()
    const snap = h2.page.snapshot(60, false, { signal: abort2.signal })
    const assertion = expect(snap).rejects.toMatchObject({ message: 'the call was cancelled' })
    await h2.clock.flush()
    expect(attempts).toBe(1)
    const sent2 = h2.transport.sent.length
    abort2.abort()
    await assertion
    await h2.clock.advance(20000)
    expect(attempts).toBe(1)
    expect(h2.transport.sent.length).toBe(sent2)
  })

  it('maps closed/disconnected/context errors and keeps Cdp files out of main entry (static)', async () => {
    const h = await setup()
    h.transport.emit('Page.frameDetached', { frameId: 'main' })
    expect(h.page.isClosed()).toBe(true)
    await expect(h.page.title(1)).rejects.toBeInstanceOf(PageClosedError)
    const h2 = await setup()
    h2.session.dispose()
    await expect(h2.page.title(1)).rejects.toBeInstanceOf(DriverDisconnectedError)
    const h3 = await setup()
    h3.setUtilityCallBehavior(() => {
      throw new Error('Execution context was destroyed')
    })
    await expect(h3.page.title(1)).rejects.toBeInstanceOf(ContextDestroyedError)

    const here = path.dirname(fileURLToPath(import.meta.url))
    const root = path.resolve(here, '../../../../..')
    const config = fs.readFileSync(
      path.join(root, 'config/electron/electron.vite.config.ts'),
      'utf8'
    )
    expect(config).toContain('/packages/app/src/main/api/agentThreadBrowserCdpSession.ts')
    expect(config).toContain('/packages/app/src/main/api/agentThreadBrowserCdpPage.ts')
    expect(config).toContain(
      '/packages/app/src/main/api/agentThreadBrowserUtilityScript.generated.ts'
    )
    const childSource = fs.readFileSync(path.join(here, 'agentThreadBrowserChild.ts'), 'utf8')
    expect(childSource).not.toContain('agentThreadBrowserCdp')
    expect(childSource).not.toContain('agentThreadBrowserUtilityScript')

    // Vendored UtilityScript metadata, NOTICE and generator --check.
    expect(PLAYWRIGHT_UTILITY_SCRIPT_METADATA).toMatchObject({
      playwrightCoreVersion: '1.62.1',
      sourceFile: 'node_modules/playwright-core/lib/coreBundle.js',
      sourceOffset: 728157,
      bytes: 10891,
      sha256: 'e16612f69bedc276ed556f2520ef6f8ecb8feb302c1462d47ef676e983f9b884'
    })
    expect(Buffer.byteLength(PLAYWRIGHT_UTILITY_SCRIPT, 'utf8')).toBe(
      PLAYWRIGHT_UTILITY_SCRIPT_METADATA.bytes
    )
    expect(createHash('sha256').update(PLAYWRIGHT_UTILITY_SCRIPT, 'utf8').digest('hex')).toBe(
      PLAYWRIGHT_UTILITY_SCRIPT_METADATA.sha256
    )
    expect(PLAYWRIGHT_UTILITY_SCRIPT).toContain('var UtilityScript = class')
    expect(PLAYWRIGHT_UTILITY_SCRIPT).toContain('this.global.eval(expression)')
    expect(PLAYWRIGHT_UTILITY_SCRIPT).toContain(
      'evaluate(isFunction, returnByValue, expression, argCount, ...argsAndHandles)'
    )
    const notice = fs.readFileSync(
      path.join(here, 'agentThreadBrowserUtilityScript.NOTICE.md'),
      'utf8'
    )
    expect(notice).toContain('Apache License')
    expect(notice).toContain('Microsoft Corporation')
    const generatorOutput = execFileSync(
      process.execPath,
      [path.join(root, 'scripts/vendor-playwright-utility-script.mjs'), '--check'],
      { encoding: 'utf8' }
    )
    expect(JSON.parse(generatorOutput).check.matchesExisting).toBe(true)
  })

  it('forwards typeCheckedBegin after assertOpen', async () => {
    const { BrowserCdpActions } = await import('./agentThreadBrowserCdpActions')
    const h = await setup()
    const controller = new AbortController()
    const spy = vi
      .spyOn(BrowserCdpActions.prototype, 'typeCheckedBegin')
      .mockResolvedValue({ token: 't1', frameUrl: 'https://x.test/', remainingMs: 5 })
    await expect(h.page.typeCheckedBegin('e1', 3, { signal: controller.signal })).resolves.toEqual({
      token: 't1',
      frameUrl: 'https://x.test/',
      remainingMs: 5
    })
    expect(spy).toHaveBeenCalledWith('e1', 3, { signal: controller.signal })
    spy.mockRestore()
  })

  it('forwards typeCheckedCommit without assertOpen', async () => {
    const { BrowserCdpActions } = await import('./agentThreadBrowserCdpActions')
    const h = await setup()
    const controller = new AbortController()
    const spy = vi
      .spyOn(BrowserCdpActions.prototype, 'typeCheckedCommit')
      .mockResolvedValue('https://x.test/')
    await expect(
      h.page.typeCheckedCommit('tok', 'text', { signal: controller.signal })
    ).resolves.toBe('https://x.test/')
    expect(spy).toHaveBeenCalledWith('tok', 'text', { signal: controller.signal })
    spy.mockRestore()
  })

  it('forwards typeCheckedAbort and stays idempotent', async () => {
    const { BrowserCdpActions } = await import('./agentThreadBrowserCdpActions')
    const h = await setup()
    const spy = vi
      .spyOn(BrowserCdpActions.prototype, 'typeCheckedAbort')
      .mockResolvedValue('https://x.test/')
    await expect(h.page.typeCheckedAbort('tok')).resolves.toBe('https://x.test/')
    expect(spy).toHaveBeenCalledWith('tok')
    spy.mockResolvedValueOnce(undefined)
    await expect(h.page.typeCheckedAbort('tok')).resolves.toBeUndefined()
    spy.mockRestore()
  })
  it('typeCheckedCommit after markPageClosed rejects PageClosedError', async () => {
    const { BrowserCdpActions } = await import('./agentThreadBrowserCdpActions')
    const { PageClosedError } = await import('./agentThreadBrowserErrors')
    const h = await setup()
    const spy = vi
      .spyOn(BrowserCdpActions.prototype, 'typeCheckedBegin')
      .mockResolvedValue({ token: 't1', frameUrl: 'https://x.test/', remainingMs: 5 })
    await h.page.typeCheckedBegin('e1', 3)
    spy.mockRestore()
    h.session.markPageClosed()
    await expect(h.page.typeCheckedCommit('t1', 'x')).rejects.toBeInstanceOf(PageClosedError)
    await expect(h.page.typeCheckedCommit('t1', 'x')).rejects.toMatchObject({
      message: 'the tab was closed'
    })
  })
})
