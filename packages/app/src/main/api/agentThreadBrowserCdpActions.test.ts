/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/driver.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the expected error texts. Modified for MagicPot.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
import { ARIA_REF_RESOLVE_FUNCTION_DECLARATION } from './agentThreadBrowserAriaInvoke'
import {
  BrowserCdpActions,
  INJECTED_CHECK_ELEMENT_STATES_DECLARATION,
  INJECTED_DESCRIBE_IFRAME_STYLE_DECLARATION,
  INJECTED_ELEMENT_BORDER_WIDTH_DECLARATION,
  INJECTED_EXPECT_HIT_TARGET_DECLARATION,
  INJECTED_FORCE_SCROLL_INTO_VIEW_DECLARATION,
  INJECTED_SETUP_HIT_TARGET_DECLARATION,
  INJECTED_STOP_HIT_TARGET_DECLARATION,
  INJECTED_VIEWPORT_SIZE_DECLARATION,
  compressCallLog,
  escapeForTextSelectorPython,
  firstLine,
  SETUP_DRAG_LISTENERS_DECLARATION,
  timeoutReason,
  waitForTextSelector
} from './agentThreadBrowserCdpActions'

const createDragScriptEnv = () => {
  const listeners = new Map<string, Array<{ fn: (event: unknown) => void; once: boolean }>>()
  const timers: Array<() => void> = []
  let cleanup: (() => Promise<boolean>) | undefined
  const windowObject = {
    addEventListener(
      type: string,
      fn: (event: unknown) => void,
      options?: { once?: boolean }
    ): void {
      const list = listeners.get(type) ?? []
      list.push({ fn, once: options?.once === true })
      listeners.set(type, list)
    },
    removeEventListener(type: string, fn: (event: unknown) => void): void {
      const list = listeners.get(type) ?? []
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn)
      )
    },
    get __cleanupDrag(): (() => Promise<boolean>) | undefined {
      return cleanup
    },
    set __cleanupDrag(value: (() => Promise<boolean>) | undefined) {
      cleanup = value
    }
  }
  const context = vm.createContext({
    window: windowObject,
    setTimeout: (fn: () => void) => {
      timers.push(fn)
    }
  })
  vm.runInContext(`(${SETUP_DRAG_LISTENERS_DECLARATION})()`, context)
  const dispatch = (type: string, event: unknown): void => {
    const list = [...(listeners.get(type) ?? [])]
    listeners.set(
      type,
      list.filter((entry) => !entry.once)
    )
    for (const entry of list) entry.fn(event)
  }
  return {
    mousemove(): void {
      dispatch('mousemove', {})
    },
    dragstart(defaultPrevented: boolean): void {
      dispatch('dragstart', { defaultPrevented })
    },
    runTimers(): void {
      while (timers.length > 0) {
        const fn = timers.shift()
        fn?.()
      }
    },
    async cleanup(): Promise<boolean> {
      this.runTimers()
      return cleanup === undefined ? false : await cleanup()
    }
  }
}

const KT_ORACLE = {
  escapes: [
    { input: '中文', escaped: '"\\u4e2d\\u6587"i' },
    { input: '😀', escaped: '"\\ud83d\\ude00"i' },
    { input: '\u0001\n\t\r\b\f', escaped: '"\\u0001\\n\\t\\r\\b\\f"i' },
    { input: 'A"B\\C', escaped: '"A\\"B\\\\C"i' },
    { input: 'A"B\n中', escaped: '"A\\"B\\n\\u4e2d"i' }
  ],
  timeoutOracle: [
    { first: 'Timeout 0.4ms exceeded.', reason: 'timed out: the element is not visible' },
    {
      first: 'Timeout 500ms exceeded.',
      reason: 'timed out after 0.5 s: the element is not visible'
    },
    {
      first: 'Timeout 1500ms exceeded.',
      reason: 'timed out after 1.5 s: the element is not visible'
    },
    {
      first: 'Timeout 300.00000000000006ms exceeded.',
      reason: 'timed out: the element is not visible'
    },
    {
      first: 'Timeout 30000ms exceeded.',
      reason: 'timed out after 30 s: the element is not visible'
    },
    {
      first: 'Timeout 3600000ms exceeded.',
      reason: 'timed out after 3600 s: the element is not visible'
    }
  ],
  placeSha: '19d38d7d62e91a221c8c4d39eb4b7f9495d4dfdf797d7a8f25a26faaeedc8dbb',
  placeFailures: {
    moved: 'the element was replaced or its document changed during the call',
    editable: 'the element is editable content, not an input or textarea field',
    not_text: 'the element is not a text field',
    not_editable: 'the text field is disabled or read-only',
    rejected: 'the field did not accept the value (wrong format for its type)'
  },
  m4Detached: {
    first: 'Timeout 100ms exceeded.',
    reason:
      'timed out after 0.1 s: the element was replaced while acting; take a snapshot and retry'
  },
  chooserTimeout5000: {
    message: 'timed out',
    detail: 'Timeout 5000.0ms exceeded while waiting for event "filechooser"'
  },
  chooserTimeout100: {
    message: 'timed out',
    detail: 'Timeout 100.0ms exceeded while waiting for event "filechooser"'
  },
  pageCrashed: { message: 'the call failed', detail: 'Page crashed' },
  pageClosed: { message: 'the tab was closed' }
} as const
import {
  BrowserCdpSession,
  type CdpMessage,
  type CdpTransport
} from './agentThreadBrowserCdpSession'
import { BrowserCdpPage } from './agentThreadBrowserCdpPage'
import {
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError
} from './agentThreadBrowserErrors'
import type { ClickOptions, DialogDriver } from './agentThreadBrowserProtocol'
import { PLACE_FAILURES, PLACE_JS, PLACE_JS_SHA256 } from './agentThreadBrowserCdpPlaceScript'

const FILL_DECLARATION = 'function(node, value) { return this.fill(node, value); }'
const SELECT_OPTIONS_DECLARATION =
  'function(node, options) { return this.selectOptions(node, options); }'
const FOCUS_NODE_DECLARATION =
  'function(node, resetSelectionIfNotFocused) { return this.focusNode(node, resetSelectionIfNotFocused); }'
const ELEMENT_STATE_DECLARATION = 'function(node, state) { return this.elementState(node, state); }'

const remoteFor = (value: unknown): unknown => {
  if (value === undefined) return { result: { type: 'undefined' } }
  if (typeof value === 'string') return { result: { type: 'string', value } }
  if (typeof value === 'number') return { result: { type: 'number', value } }
  if (typeof value === 'boolean') return { result: { type: 'boolean', value } }
  if (
    typeof value === 'object' &&
    value !== null &&
    '__exception' in value &&
    typeof (value as { __exception?: unknown }).__exception === 'string'
  ) {
    return {
      exceptionDetails: {
        exception: { description: (value as { __exception: string }).__exception }
      }
    }
  }
  return { result: { type: 'object', value } }
}

type Handler = (params: Record<string, unknown>, sessionId?: string) => unknown

const isScrollToCall = (
  entry: { method: string; params: Record<string, unknown> },
  x: number,
  y: number
): boolean => {
  if (entry.method !== 'Runtime.callFunctionOn') return false
  if (!String(entry.params.functionDeclaration).includes('window.scrollTo({')) return false
  const args = entry.params.arguments as Array<{ value?: unknown }> | undefined
  return Number(args?.[0]?.value) === x && Number(args?.[1]?.value) === y
}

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
  async flush(rounds = 200): Promise<void> {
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

  cloneHandlers(toSession: string, excludeMethods: readonly string[] = []): void {
    for (const [key, handler] of [...this.handlers]) {
      if (!key.startsWith('top::')) continue
      const method = key.slice('top::'.length)
      if (excludeMethods.includes(method)) continue
      this.handlers.set(`${toSession}::${method}`, handler)
    }
  }

  send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<unknown> => {
    this.sent.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
    const handler = this.handlers.get(`${sessionId ?? 'top'}::${method}`)
    if (handler === undefined) throw new Error(`unexpected CDP ${method} on ${sessionId ?? 'top'}`)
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

  calls(method: string): Array<Record<string, unknown>> {
    return this.sent.filter((entry) => entry.method === method).map((entry) => entry.params)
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

const CLICK = (overrides: Partial<ClickOptions> = {}): ClickOptions => ({
  button: 'left',
  clickCount: 1,
  modifiers: [],
  timeout: 5,
  ...overrides
})

const setup = async (
  options: {
    childFrames?: Array<{ id: string; url: string }>
    viewportSize?: { width: number; height: number } | null
    closeTab?: () => Promise<void>
    focusEmulationFails?: boolean
    capturePage?: (rect: { x: number; y: number; width: number; height: number }) => Promise<{
      bytes: Uint8Array
      width: number
      height: number
    }>
    imageCodec?: {
      resize(
        image: { bytes: Uint8Array; width: number; height: number },
        width: number,
        height: number
      ): { bytes: Uint8Array; width: number; height: number }
      encodePng(image: { bytes: Uint8Array; width: number; height: number }): Uint8Array
      encodeJpeg(
        image: { bytes: Uint8Array; width: number; height: number },
        quality: number
      ): Uint8Array
    }
    deviceMetricsOverride?: {
      width: number
      height: number
      deviceScaleFactor: number
      mobile: boolean
    } | null
    oopif?: {
      frameId: string
      url: string
      childFrames?: Array<{ id: string; url: string }>
    }
  } = {}
) => {
  const transport = new FakeTransport()
  const clock = new FakeClock()
  const contextFrames = new Map<number, string>()
  const refs = new Map<string, Map<string, string>>()
  refs.set(
    'main',
    new Map([
      ['e1', 'el:main:e1'],
      ['e2', 'el:main:e2']
    ])
  )
  const childFrames = options.childFrames ?? []
  const mainTree = {
    frameTree: {
      frame: { id: 'main', url: 'https://main.test/', loaderId: 'L1' },
      childFrames: childFrames.map((frame) => ({
        frame: {
          id: frame.id,
          parentId: 'main',
          url: frame.url,
          loaderId: `loader-${frame.id}`
        }
      }))
    }
  }
  const oopifTree =
    options.oopif === undefined
      ? undefined
      : {
          frameTree: {
            frame: {
              id: options.oopif.frameId,
              parentId: 'main',
              url: options.oopif.url,
              loaderId: `loader-${options.oopif.frameId}`
            },
            childFrames: (options.oopif.childFrames ?? []).map((frame) => ({
              frame: {
                id: frame.id,
                parentId: options.oopif!.frameId,
                url: frame.url,
                loaderId: `loader-${frame.id}`
              }
            }))
          }
        }
  transport.on('Page.enable', () => ({}))
  transport.on('Page.setLifecycleEventsEnabled', () => ({}))
  transport.on('Runtime.enable', () => ({}))
  transport.on('Network.enable', () => ({}))
  transport.on('Target.setAutoAttach', () => ({}))
  transport.on('Page.getFrameTree', () => mainTree)
  let isolatedCounter = 100
  transport.on('Page.createIsolatedWorld', (params, sessionId) => {
    const id = ++isolatedCounter
    const frameId = String(params.frameId)
    contextFrames.set(id, frameId)
    transport.emit(
      'Runtime.executionContextCreated',
      {
        context: {
          id,
          name: String(params.worldName ?? ''),
          auxData: { frameId, isDefault: false }
        }
      },
      sessionId
    )
    return { executionContextId: id }
  })
  transport.on('Runtime.evaluate', (params) => {
    const expression = String(params.expression)
    const frame = contextFrames.get(Number(params.contextId)) ?? 'unknown'
    if (!expression.includes('InjectedScript')) {
      return { result: { objectId: `util:${frame}:${String(params.contextId)}` } }
    }
    return { result: { objectId: `inst:${frame}:${String(params.contextId)}` } }
  })

  let checkBehavior: (frame: string, node: string, states: readonly string[]) => unknown = () =>
    undefined
  let setupBehavior: (frame: string, node: string, actionType: string) => string | 'handle' = () =>
    'handle'
  let stopBehavior: (handleObjectId: string) => unknown = () => 'done'
  let expectHitBehavior: (frame: string, node: string, point: unknown) => unknown = () => 'done'
  let describeStyleBehavior: (frame: string, node: string) => unknown = () => ({
    left: 2,
    top: 2
  })
  const borderBehavior: (frame: string, node: string) => unknown = () => ({ left: 1, top: 1 })
  let viewportBehavior: () => unknown = () => ({ width: 1280, height: 800 })
  const forceScrollBehavior: (frame: string, options: unknown) => unknown = () => 'done'
  let previewBehavior: (frame: string, node: string, sessionId?: string) => string = (
    _frame,
    node
  ) => `<${node}>`
  let visibleBehavior: (frame: string, node: string, sessionId?: string) => boolean = () => true
  let fillBehavior: (frame: string, node: string, value: string) => unknown = () => 'needsinput'
  let selectBehavior: (frame: string, node: string, options: unknown) => unknown = () => []
  let focusBehavior: (frame: string, node: string, reset: unknown) => unknown = () => 'done'
  let elementStateBehavior: (frame: string, node: string, state: string) => unknown = () => ({
    matches: false,
    isRadio: false,
    received: 'unchecked'
  })
  let placeBehavior: (frame: string, text: string, url: string) => unknown = () => 'ok'
  let setInputBehavior: (node: string, multiple: boolean) => unknown = (node) => ({
    objectId: node
  })
  let waitTextBehavior: (selector: string, state: string) => unknown = () => ({
    attached: true,
    visible: true,
    log: '  locator resolved to visible <x>'
  })
  let dragScriptEnv: ReturnType<typeof createDragScriptEnv> | null = null
  let armDragData: unknown = null
  let callFunctionOnHook: ((params: Record<string, unknown>) => unknown | undefined) | null = null
  const records = {
    checkStates: [] as Array<{ frame: string; node: string; states: readonly string[] }>,
    setup: [] as Array<{
      frame: string
      node: string
      actionType: string
      hitPoint: unknown
      blockAllEvents: unknown
    }>,
    stop: [] as string[],
    stopCalls: [] as Array<{ handle: string; sessionId?: string }>,
    expectHit: [] as Array<{ frame: string; node: string; point: unknown }>,
    describeStyle: [] as Array<{ frame: string; node: string }>,
    forceScroll: [] as Array<{ frame: string; options: unknown }>,
    getFrameOwner: [] as Array<Record<string, unknown>>,
    resolveNode: [] as Array<Record<string, unknown>>,
    boxModel: [] as Array<Record<string, unknown>>,
    releaseObject: [] as Array<Record<string, unknown>>,
    releaseSessions: [] as Array<string | undefined>,
    scroll: [] as Array<Record<string, unknown>>,
    scrollSessions: [] as Array<string | undefined>,
    preview: [] as Array<{ frame: string; node: string; sessionId?: string }>,
    visible: [] as Array<{ frame: string; node: string; sessionId?: string }>,
    fill: [] as Array<{ frame: string; node: string; value: string }>,
    selectOptions: [] as Array<{ frame: string; node: string; options: unknown }>,
    focus: [] as Array<{ frame: string; node: string; reset: unknown }>,
    elementState: [] as Array<{ frame: string; node: string; state: string }>,
    place: [] as Array<{
      frame: string
      objectId: string
      text: string
      url: string
      sessionId?: string
    }>,
    describeNode: [] as Array<Record<string, unknown>>,
    mainResolveNode: [] as Array<Record<string, unknown>>,
    setInputFiles: [] as Array<Record<string, unknown>>,
    waitText: [] as Array<{ selector: string; state: string }>,
    dragEvents: [] as Array<Record<string, unknown>>,
    interceptDrags: [] as Array<Record<string, unknown>>
  }
  const hitHandleSessions = new Map<string, string | undefined>()
  const elementBackends = new Map<string, number>()
  const mainObjectByBackend = new Map<number, string>()
  let hitHandleCounter = 0
  let nextElementBackend = 7000
  let resolveNodeFailures = 0
  const registerKnownElement = (objectId: string): void => {
    if (elementBackends.has(objectId)) return
    const backend = nextElementBackend
    nextElementBackend += 1
    elementBackends.set(objectId, backend)
    const frame = objectId.split(':')[1] ?? 'main'
    mainObjectByBackend.set(backend, `main-el:${frame}:${backend}`)
  }
  registerKnownElement('el:main:e1')
  registerKnownElement('el:main:e2')
  const parseInstanceFrame = (objectId: string): string => objectId.split(':')[1] ?? 'main'

  transport.on('Runtime.callFunctionOn', async (params, sessionId) => {
    if (callFunctionOnHook !== null) {
      const hooked = await callFunctionOnHook(params)
      if (hooked !== undefined) return hooked
    }
    const declaration = String(params.functionDeclaration)
    const rawArgs = (params.arguments as Array<Record<string, unknown>>) ?? []
    const firstNode =
      rawArgs[0] !== undefined && typeof rawArgs[0].objectId === 'string'
        ? rawArgs[0].objectId
        : undefined
    if (declaration.includes('window.__cleanupDrag')) {
      if (declaration.startsWith('function() { return window.__cleanupDrag')) {
        const value = dragScriptEnv === null ? false : await dragScriptEnv.cleanup()
        return { result: { type: 'boolean', value } }
      }
      dragScriptEnv = createDragScriptEnv()
      return { result: { type: 'boolean', value: true } }
    }
    if (declaration.startsWith('function(node, multiple')) {
      const node = String(firstNode)
      try {
        const result = setInputBehavior(node, rawArgs[1]?.value === true)
        if (
          typeof result === 'object' &&
          result !== null &&
          typeof (result as { objectId?: unknown }).objectId === 'string'
        ) {
          return { result: { type: 'object', objectId: (result as { objectId: string }).objectId } }
        }
        return remoteFor(result)
      } catch (error) {
        return {
          exceptionDetails: {
            exception: { description: error instanceof Error ? error.message : String(error) }
          }
        }
      }
    }
    if (declaration.startsWith('function(selector, state)')) {
      const selector = String(rawArgs[0]?.value ?? '')
      const state = String(rawArgs[1]?.value ?? '')
      records.waitText.push({ selector, state })
      return remoteFor(waitTextBehavior(selector, state))
    }
    if (
      declaration.includes('caret-color') ||
      declaration.includes('__pwCleanupScreenshot') ||
      declaration.includes('document.fonts')
    ) {
      return { result: { type: 'boolean', value: true } }
    }
    if (declaration === ARIA_REF_RESOLVE_FUNCTION_DECLARATION) {
      const objectId = String(params.objectId)
      const frame = parseInstanceFrame(objectId)
      const ref = rawArgs[0]?.value
      const found = refs.get(frame)?.get(String(ref))
      return found === undefined
        ? { result: { type: 'object', subtype: 'null', value: null } }
        : { result: { type: 'object', subtype: 'node', objectId: found } }
    }
    if (declaration === 'function(node) { return this.previewNode(node); }') {
      const frame = parseInstanceFrame(String(params.objectId))
      records.preview.push({
        frame,
        node: String(firstNode),
        ...(sessionId === undefined ? {} : { sessionId })
      })
      return {
        result: {
          type: 'string',
          value: previewBehavior(frame, String(firstNode), sessionId)
        }
      }
    }
    if (declaration === "function(node) { return this.elementState(node, 'visible').matches; }") {
      const frame = parseInstanceFrame(String(params.objectId))
      records.visible.push({
        frame,
        node: String(firstNode),
        ...(sessionId === undefined ? {} : { sessionId })
      })
      return {
        result: {
          type: 'boolean',
          value: visibleBehavior(frame, String(firstNode), sessionId)
        }
      }
    }
    if (declaration === FILL_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      const value = String(rawArgs[1]?.value ?? '')
      records.fill.push({ frame, node: String(firstNode), value })
      return remoteFor(fillBehavior(frame, String(firstNode), value))
    }
    if (declaration === SELECT_OPTIONS_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      records.selectOptions.push({
        frame,
        node: String(firstNode),
        options: rawArgs[1]?.value
      })
      return remoteFor(selectBehavior(frame, String(firstNode), rawArgs[1]?.value))
    }
    if (declaration === FOCUS_NODE_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      records.focus.push({
        frame,
        node: String(firstNode),
        reset: rawArgs[1]?.value
      })
      return remoteFor(focusBehavior(frame, String(firstNode), rawArgs[1]?.value))
    }
    if (declaration === ELEMENT_STATE_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      const state = String(rawArgs[1]?.value ?? '')
      records.elementState.push({ frame, node: String(firstNode), state })
      return remoteFor(elementStateBehavior(frame, String(firstNode), state))
    }
    if (
      declaration.startsWith('function(arg) { return (') &&
      declaration.includes('const textTypes = ["", "text"')
    ) {
      const objectId = String(params.objectId)
      const parts = objectId.split(':')
      const frame = parts[1] ?? 'main'
      const arg = rawArgs[0]?.value
      const [text, url] = Array.isArray(arg) ? [String(arg[0]), String(arg[1])] : ['', '']
      records.place.push({
        frame,
        objectId,
        text,
        url,
        ...(sessionId === undefined ? {} : { sessionId })
      })
      try {
        return remoteFor(placeBehavior(frame, text, url))
      } catch (error) {
        return {
          exceptionDetails: {
            exception: {
              description: error instanceof Error ? error.message : String(error)
            }
          }
        }
      }
    }
    if (declaration === INJECTED_CHECK_ELEMENT_STATES_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      const states = (rawArgs[1]?.value as string[]) ?? []
      records.checkStates.push({ frame, node: String(firstNode), states })
      const value = checkBehavior(frame, String(firstNode), states)
      if (value === undefined) return { result: { type: 'undefined' } }
      if (typeof value === 'string') return { result: { type: 'string', value } }
      return { result: { type: 'object', value } }
    }
    if (declaration === INJECTED_SETUP_HIT_TARGET_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      const actionType = String(rawArgs[1]?.value)
      const hitPoint =
        rawArgs[2] !== undefined && 'value' in rawArgs[2] ? rawArgs[2].value : undefined
      records.setup.push({
        frame,
        node: String(firstNode),
        actionType,
        hitPoint,
        blockAllEvents: rawArgs[3]?.value
      })
      const behavior = setupBehavior(frame, String(firstNode), actionType)
      if (behavior === 'handle') {
        const handle = `hit-handle-${++hitHandleCounter}`
        hitHandleSessions.set(handle, sessionId)
        return { result: { type: 'object', objectId: handle } }
      }
      return { result: { type: 'string', value: behavior } }
    }
    if (declaration === INJECTED_STOP_HIT_TARGET_DECLARATION) {
      const handle = String(params.objectId)
      const expectedSession = hitHandleSessions.get(handle)
      if (expectedSession !== sessionId) {
        throw new Error(
          `stop on wrong session: expected ${expectedSession ?? 'top'}, got ${sessionId ?? 'top'}`
        )
      }
      records.stop.push(handle)
      records.stopCalls.push({
        handle,
        ...(sessionId === undefined ? {} : { sessionId })
      })
      const value = stopBehavior(handle)
      if (value === 'done' || typeof value === 'string') {
        return { result: { type: 'string', value } }
      }
      return { result: { type: 'object', value } }
    }
    if (declaration === INJECTED_EXPECT_HIT_TARGET_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      records.expectHit.push({
        frame,
        node: String(firstNode),
        point: rawArgs[1]?.value
      })
      const value = expectHitBehavior(frame, String(firstNode), rawArgs[1]?.value)
      if (value === 'done' || typeof value === 'string') {
        return { result: { type: 'string', value } }
      }
      return { result: { type: 'object', value } }
    }
    if (declaration === INJECTED_DESCRIBE_IFRAME_STYLE_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      records.describeStyle.push({ frame, node: String(firstNode) })
      const value = describeStyleBehavior(frame, String(firstNode))
      if (typeof value === 'string') return { result: { type: 'string', value } }
      return { result: { type: 'object', value } }
    }
    if (declaration === INJECTED_ELEMENT_BORDER_WIDTH_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      return { result: { type: 'object', value: borderBehavior(frame, String(firstNode)) } }
    }
    if (declaration === INJECTED_VIEWPORT_SIZE_DECLARATION) {
      return { result: { type: 'object', value: viewportBehavior() } }
    }
    if (declaration === INJECTED_FORCE_SCROLL_INTO_VIEW_DECLARATION) {
      const frame = parseInstanceFrame(String(params.objectId))
      const scrollOptions = rawArgs[1]?.value
      records.forceScroll.push({ frame, options: scrollOptions })
      const value = forceScrollBehavior(frame, scrollOptions)
      return { result: { type: 'string', value: String(value) } }
    }
    throw new Error(`unexpected callFunctionOn ${declaration.slice(0, 80)}`)
  })

  const quads = new Map<string, number[][]>([
    ['el:main:e1', [[100, 100, 140, 100, 140, 140, 100, 140]]],
    ['el:main:e2', [[200, 200, 220, 200, 220, 220, 200, 220]]]
  ])
  const boxes = new Map<string, number[]>()
  const frameOwners = new Map<string, number>()
  const backendObjects = new Map<number, string>()
  let backendCounter = 900
  for (const frame of childFrames) {
    frameOwners.set(frame.id, backendCounter)
    backendObjects.set(backendCounter, `iframe-el:${frame.id}`)
    boxes.set(`iframe-el:${frame.id}`, [50, 60, 350, 60, 350, 260, 50, 260])
    backendCounter += 1
  }
  if (options.oopif !== undefined) {
    frameOwners.set(options.oopif.frameId, backendCounter)
    backendObjects.set(backendCounter, `iframe-el:main:${options.oopif.frameId}`)
    boxes.set(`iframe-el:main:${options.oopif.frameId}`, [50, 60, 350, 60, 350, 260, 50, 260])
    backendCounter += 1
    for (const child of options.oopif.childFrames ?? []) {
      frameOwners.set(child.id, backendCounter)
      backendObjects.set(backendCounter, `iframe-el:${options.oopif.frameId}:${child.id}`)
      boxes.set(`iframe-el:${options.oopif.frameId}:${child.id}`, [5, 7, 25, 7, 25, 27, 5, 27])
      backendCounter += 1
    }
  }
  transport.on('DOM.getContentQuads', (params) => {
    const objectId = String(params.objectId)
    const value = quads.get(objectId)
    return value === undefined ? { quads: [] } : { quads: value }
  })
  transport.on('DOM.scrollIntoViewIfNeeded', (params, sessionId) => {
    records.scroll.push(params)
    records.scrollSessions.push(sessionId)
    return {}
  })
  transport.on('DOM.getFrameOwner', (params) => {
    records.getFrameOwner.push(params)
    const backend = frameOwners.get(String(params.frameId))
    if (backend === undefined) throw new Error('Frame with the given id was not found.')
    return { backendNodeId: backend }
  })
  transport.on('DOM.describeNode', (params) => {
    records.describeNode.push(params)
    const objectId = String(params.objectId)
    const backend = elementBackends.get(objectId)
    if (backend === undefined) throw new Error('Could not find object with given id')
    return { node: { backendNodeId: backend, frameId: objectId.split(':')[1] ?? 'main' } }
  })
  transport.on('DOM.resolveNode', (params) => {
    records.resolveNode.push(params)
    const backend = Number(params.backendNodeId)
    if (resolveNodeFailures > 0 && mainObjectByBackend.has(backend)) {
      resolveNodeFailures -= 1
      throw new Error('Could not find object with given id')
    }
    const ownObject = backendObjects.get(backend) ?? mainObjectByBackend.get(backend)
    if (ownObject === undefined) throw new Error('Could not find object with given id')
    if (mainObjectByBackend.has(backend)) records.mainResolveNode.push(params)
    return { object: { objectId: ownObject } }
  })
  transport.on('DOM.getBoxModel', (params, sessionId) => {
    records.boxModel.push({
      ...params,
      ...(sessionId === undefined ? {} : { sessionId })
    })
    const objectId = String(params.objectId)
    const border = boxes.get(objectId) ?? [0, 0, 100, 0, 100, 50, 0, 50]
    return { model: { border } }
  })
  transport.on('Runtime.releaseObject', (params, sessionId) => {
    records.releaseObject.push(params)
    records.releaseSessions.push(sessionId)
    return {}
  })
  transport.on('Page.setInterceptFileChooserDialog', () => ({}))
  transport.on('Page.handleJavaScriptDialog', () => ({}))
  transport.on('Emulation.setDeviceMetricsOverride', () => ({}))
  transport.on('Emulation.clearDeviceMetricsOverride', () => ({}))
  transport.on('Emulation.setFocusEmulationEnabled', () => {
    if (options.focusEmulationFails === true) throw new Error('focus emulation unsupported')
    return {}
  })
  transport.on('DOM.setFileInputFiles', (params, sessionId) => {
    records.setInputFiles.push({
      ...params,
      ...(sessionId === undefined ? {} : { sessionId })
    })
    return {}
  })
  transport.on('Input.setInterceptDrags', (params) => {
    records.interceptDrags.push(params)
    return {}
  })
  transport.on('Input.dispatchDragEvent', (params) => {
    records.dragEvents.push(params)
    return {}
  })

  const inputEvents: Array<{ method: string; params: Record<string, unknown> }> = []
  for (const method of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText']) {
    transport.on(method, (params) => {
      inputEvents.push({ method, params })
      if (method === 'Input.dispatchMouseEvent' && armDragData !== null) {
        if (params.type === 'mouseMoved' && params.button === 'left') {
          const arm = armDragData as {
            startDrag?: boolean
            cancelled?: boolean
            suppressEvent?: boolean
            deferEvent?: boolean
            data?: unknown
          }
          armDragData = null
          if (dragScriptEnv !== null) {
            dragScriptEnv.mousemove()
            const startDrag = arm.startDrag !== false
            const cancelled = arm.cancelled === true
            if (startDrag) {
              dragScriptEnv.dragstart(cancelled)
              if (!cancelled && arm.suppressEvent !== true) {
                const emitIntercepted = (): void => {
                  transport.emit('Input.dragIntercepted', {
                    data: arm.data ?? (arm.startDrag === undefined ? arm : {})
                  })
                }
                if (arm.deferEvent === true) setTimeout(emitIntercepted, 0)
                else emitIntercepted()
              }
            }
            dragScriptEnv.runTimers()
          }
        }
      }
      return {}
    })
  }

  const session = new BrowserCdpSession({
    transport,
    timers: { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    defaultCommandTimeoutMs: 1000
  })
  let nextDefaultContextId = 1
  const defaultContextIds = new Map<string, number>()
  const emitDefaultContext = (frameId: string, sessionId?: string): void => {
    const id = nextDefaultContextId++
    defaultContextIds.set(frameId, id)
    transport.emit(
      'Runtime.executionContextCreated',
      {
        context: {
          id,
          name: '',
          origin: '',
          auxData: { frameId, isDefault: true }
        }
      },
      sessionId
    )
  }
  await session.start()
  for (const frame of session.framesInOrder()) {
    if (frame.sessionId === undefined) emitDefaultContext(frame.frameId)
  }
  if (oopifTree !== undefined && options.oopif !== undefined) {
    transport.cloneHandlers('S-oopif', [
      'Input.dispatchMouseEvent',
      'Input.dispatchKeyEvent',
      'Input.insertText'
    ])
    transport.on('Page.getFrameTree', () => oopifTree, 'S-oopif')
    transport.emit('Target.attachedToTarget', {
      sessionId: 'S-oopif',
      targetInfo: {
        targetId: options.oopif.frameId,
        type: 'iframe',
        url: options.oopif.url
      },
      waitingForDebugger: false
    })
    await session.waitForPendingSessions()
    for (const frame of session.framesInOrder()) {
      if (frame.sessionId === 'S-oopif') emitDefaultContext(frame.frameId, 'S-oopif')
    }
  }
  const page = new BrowserCdpPage(session, {
    ...(options.viewportSize === undefined ? {} : { viewportSize: options.viewportSize }),
    ...(options.closeTab === undefined ? {} : { closeTab: options.closeTab }),
    ...(options.capturePage === undefined ? {} : { capturePage: options.capturePage }),
    ...(options.imageCodec === undefined ? {} : { imageCodec: options.imageCodec }),
    ...(options.deviceMetricsOverride === undefined
      ? {}
      : { deviceMetricsOverride: options.deviceMetricsOverride })
  })
  const registerRefFrame = (frameId: string, quad: number[][]): string | undefined => {
    const frame = session.getFrame(frameId)
    if (frame === undefined) return undefined
    const ref = `f${frame.frameSeq}e1`
    const elementId = `el:${frameId}:${ref}`
    refs.set(frameId, new Map([[ref, elementId]]))
    quads.set(elementId, quad)
    registerKnownElement(elementId)
    return ref
  }
  const childFrame = childFrames.length > 0 ? session.getFrame(childFrames[0].id) : undefined
  for (const frame of childFrames) {
    registerRefFrame(frame.id, [[60, 80, 80, 80, 80, 100, 60, 100]])
  }
  if (options.oopif !== undefined) {
    registerRefFrame(options.oopif.frameId, [[10, 20, 30, 20, 30, 40, 10, 40]])
    for (const frame of options.oopif.childFrames ?? []) {
      registerRefFrame(frame.id, [[15, 27, 35, 27, 35, 47, 15, 47]])
    }
  }
  const refForFrame = (frameId: string): string | undefined => {
    const frame = session.getFrame(frameId)
    return frame === undefined ? undefined : `f${frame.frameSeq}e1`
  }
  const input = (method?: string) =>
    inputEvents
      .filter((entry) => method === undefined || entry.method === method)
      .map((entry) => entry.params)
  return {
    transport,
    clock,
    session,
    page,
    refs,
    records,
    backendFor: (objectId: string) => elementBackends.get(objectId),
    inputEvents,
    input,
    childFrameId: childFrame?.frameId,
    refForFrame,
    defaultContextIds,
    setCheckBehavior: (
      behavior: (frame: string, node: string, states: readonly string[]) => unknown
    ) => {
      checkBehavior = behavior
    },
    setSetupBehavior: (
      behavior: (frame: string, node: string, actionType: string) => string | 'handle'
    ) => {
      setupBehavior = behavior
    },
    setStopBehavior: (behavior: (handleObjectId: string) => unknown) => {
      stopBehavior = behavior
    },
    setExpectHitBehavior: (behavior: (frame: string, node: string, point: unknown) => unknown) => {
      expectHitBehavior = behavior
    },
    setDescribeStyleBehavior: (behavior: (frame: string, node: string) => unknown) => {
      describeStyleBehavior = behavior
    },
    setViewportBehavior: (behavior: () => unknown) => {
      viewportBehavior = behavior
    },
    setPreviewBehavior: (behavior: (frame: string, node: string, sessionId?: string) => string) => {
      previewBehavior = behavior
    },
    setVisibleBehavior: (
      behavior: (frame: string, node: string, sessionId?: string) => boolean
    ) => {
      visibleBehavior = behavior
    },
    setFillBehavior: (behavior: (frame: string, node: string, value: string) => unknown) => {
      fillBehavior = behavior
    },
    setSelectBehavior: (behavior: (frame: string, node: string, options: unknown) => unknown) => {
      selectBehavior = behavior
    },
    setFocusBehavior: (behavior: (frame: string, node: string, reset: unknown) => unknown) => {
      focusBehavior = behavior
    },
    setElementStateBehavior: (
      behavior: (frame: string, node: string, state: string) => unknown
    ) => {
      elementStateBehavior = behavior
    },
    setPlaceBehavior: (behavior: (frame: string, text: string, url: string) => unknown) => {
      placeBehavior = behavior
    },
    setResolveNodeFailures: (count: number) => {
      resolveNodeFailures = count
    },
    setInputBehavior: (behavior: (node: string, multiple: boolean) => unknown) => {
      setInputBehavior = behavior
    },
    setWaitTextBehavior: (behavior: (selector: string, state: string) => unknown) => {
      waitTextBehavior = behavior
    },
    armDrag: (data: unknown) => {
      armDragData = data
      dragScriptEnv = null
    },
    setCallFunctionOnHook: (
      hook: ((params: Record<string, unknown>) => unknown | undefined) | null
    ) => {
      callFunctionOnHook = hook
    }
  }
}

const expectPlaywrightTimeout = async (
  promise: Promise<unknown>,
  h: Awaited<ReturnType<typeof setup>>,
  ms: number,
  reason: string
): Promise<void> => {
  const assertion = expect(promise).rejects.toMatchObject({
    message: reason,
    detail: `Timeout ${ms}ms exceeded.`
  })
  await h.clock.advance(ms)
  await assertion
  await expect(promise).rejects.toBeInstanceOf(DriverTimeoutError)
}

describe('BrowserCdpActions (B5b-1a click/clickAt/hover/hoverAt/scrollIntoView/wheel)', () => {
  it('click sends Playwright-ordered mouse events and calls injected checkElementStates', async () => {
    const h = await setup()
    await h.page.click('e1', CLICK())
    expect(h.input()).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 120,
        y: 120,
        modifiers: 0,
        force: 0
      },
      {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        x: 120,
        y: 120,
        modifiers: 0,
        clickCount: 1,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        x: 120,
        y: 120,
        modifiers: 0,
        clickCount: 1
      }
    ])
    expect(h.records.checkStates).toEqual([
      {
        frame: 'main',
        node: 'el:main:e1',
        states: ['visible', 'enabled', 'stable']
      }
    ])
    expect(h.records.scroll).toEqual([{ objectId: 'el:main:e1' }])
    expect(h.records.setup).toEqual([
      {
        frame: 'main',
        node: 'el:main:e1',
        actionType: 'mouse',
        hitPoint: { x: 120, y: 120 },
        blockAllEvents: false
      }
    ])
    // L4: after the callback stop disposes the handle, the outer finally stop fails locally
    // (no second CDP Runtime.callFunctionOn).
    expect(h.records.stop).toEqual(['hit-handle-1'])
    // waitAfter=true calls inputActionEpilogue Page.enable after the action.
    expect(h.transport.calls('Page.enable').length).toBeGreaterThanOrEqual(2)
    const methods = h.transport.sent.map((entry) => entry.method)
    const moved = methods.indexOf('Input.dispatchMouseEvent')
    const pressed = methods.lastIndexOf('Input.dispatchMouseEvent')
    expect(moved).toBeGreaterThan(methods.indexOf('DOM.scrollIntoViewIfNeeded'))
    expect(pressed).toBeGreaterThan(moved)
  })

  it('click applies button/clickCount/modifier key order and clears modifiers before waitAfter', async () => {
    const h = await setup()
    await h.page.click(
      'e1',
      CLICK({ button: 'right', clickCount: 2, modifiers: ['Control', 'Shift'] })
    )
    const keyEvents = h.input('Input.dispatchKeyEvent')
    const mouseEvents = h.input('Input.dispatchMouseEvent')
    expect(keyEvents.map((entry) => [entry.type, entry.code, entry.key, entry.modifiers])).toEqual([
      ['rawKeyDown', 'ControlLeft', 'Control', 2],
      ['rawKeyDown', 'ShiftLeft', 'Shift', 10],
      ['keyUp', 'ControlLeft', 'Control', 8],
      ['keyUp', 'ShiftLeft', 'Shift', 0]
    ])
    expect(mouseEvents).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 120,
        y: 120,
        modifiers: 10,
        force: 0
      },
      {
        type: 'mousePressed',
        button: 'right',
        buttons: 2,
        x: 120,
        y: 120,
        modifiers: 10,
        clickCount: 1,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'right',
        buttons: 0,
        x: 120,
        y: 120,
        modifiers: 10,
        clickCount: 1
      },
      {
        type: 'mousePressed',
        button: 'right',
        buttons: 2,
        x: 120,
        y: 120,
        modifiers: 10,
        clickCount: 2,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'right',
        buttons: 0,
        x: 120,
        y: 120,
        modifiers: 10,
        clickCount: 2
      }
    ])
    const keyMethodPositions = h.transport.sent
      .map((entry, index) => ({ method: entry.method, params: entry.params, index }))
      .filter((entry) => entry.method === 'Input.dispatchKeyEvent')
      .map((entry) => entry.index)
    const firstMouse = h.transport.sent.findIndex(
      (entry) => entry.method === 'Input.dispatchMouseEvent'
    )
    expect(keyMethodPositions[0]).toBeLessThan(firstMouse)
    expect(keyMethodPositions[1]).toBeLessThan(firstMouse)
  })

  it('clickAt uses wait_for semantics, manual keyboard modifiers and raw mouse click', async () => {
    const h = await setup()
    await h.page.clickAt(300, 400, CLICK({ button: 'left', clickCount: 1, modifiers: ['Control'] }))
    expect(h.inputEvents).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: expect.objectContaining({
          type: 'rawKeyDown',
          code: 'ControlLeft',
          modifiers: 2
        })
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          button: 'none',
          buttons: 0,
          x: 300,
          y: 400,
          modifiers: 2,
          force: 0
        }
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mousePressed',
          button: 'left',
          buttons: 1,
          x: 300,
          y: 400,
          modifiers: 2,
          clickCount: 1,
          force: 0.5
        }
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseReleased',
          button: 'left',
          buttons: 0,
          x: 300,
          y: 400,
          modifiers: 2,
          clickCount: 1
        }
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: expect.objectContaining({
          type: 'keyUp',
          code: 'ControlLeft',
          modifiers: 0
        })
      }
    ])
    expect(h.records.checkStates).toEqual([])
    expect(h.records.scroll).toEqual([])
    expect(h.transport.calls('DOM.getContentQuads')).toEqual([])
  })

  it('hover uses visible+stable, actionType hover, mouseMoved only, and no Page.enable epilogue', async () => {
    const h = await setup()
    const pageEnableBefore = h.transport.calls('Page.enable').length
    await h.page.hover('e1', 5)
    expect(h.records.checkStates).toEqual([
      { frame: 'main', node: 'el:main:e1', states: ['visible', 'stable'] }
    ])
    expect(h.records.setup).toEqual([
      {
        frame: 'main',
        node: 'el:main:e1',
        actionType: 'hover',
        hitPoint: { x: 120, y: 120 },
        blockAllEvents: false
      }
    ])
    expect(h.input()).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 120,
        y: 120,
        modifiers: 0,
        force: 0
      }
    ])
    expect(h.transport.calls('Page.enable').length).toBe(pageEnableBefore)

    const invisible = await setup()
    invisible.setCheckBehavior(() => ({ missingState: 'visible' }))
    await expectPlaywrightTimeout(
      invisible.page.hover('e1', 0.1),
      invisible,
      100,
      'timed out after 0.1 s: the element is not visible'
    )
  })

  it('scrollIntoView waits for stable and calls DOM.scrollIntoViewIfNeeded without pointer checks', async () => {
    const h = await setup()
    await h.page.scrollIntoView('e1', 5)
    expect(h.records.checkStates).toEqual([
      { frame: 'main', node: 'el:main:e1', states: ['stable'] }
    ])
    expect(h.records.scroll).toEqual([{ objectId: 'el:main:e1' }])
    expect(h.records.setup).toEqual([])
    expect(h.inputEvents).toEqual([])
  })

  it('hoverAt and wheel use asyncio wait_for paths with current mouse state', async () => {
    const h = await setup()
    await h.page.hoverAt(50, 60, 5)
    expect(h.input()).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 50,
        y: 60,
        modifiers: 0,
        force: 0
      }
    ])
    h.inputEvents.length = 0
    await h.page.wheel(5, -8, 5)
    expect(h.input()).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 400,
        y: 300,
        modifiers: 0,
        force: 0
      },
      {
        type: 'mouseWheel',
        x: 400,
        y: 300,
        modifiers: 0,
        deltaX: 5,
        deltaY: -8
      }
    ])
    expect(h.records.checkStates).toEqual([])

    const h2 = await setup({ viewportSize: { width: 1000, height: 500 } })
    await h2.page.wheel(1, 2, 5)
    expect(h2.input('Input.dispatchMouseEvent')[0]).toMatchObject({ x: 500, y: 250 })
  })

  it('clicks a same-process child frame element using top-session page coordinates without frame offset', async () => {
    const h = await setup({ childFrames: [{ id: 'child-frame', url: 'https://frame.test/' }] })
    await h.page.click('f1e1', CLICK())
    // Only the hit-target walk asks for the iframe owner; _framePosition adds no offset because
    // the same-process iframe shares the top CDP session (coreBundle _framePosition).
    expect(h.records.getFrameOwner).toEqual([{ frameId: 'child-frame' }])
    expect(h.records.boxModel).toEqual([{ objectId: 'iframe-el:child-frame' }])
    const resolve = h.records.resolveNode[0]
    expect(resolve).toMatchObject({ backendNodeId: 900 })
    expect(typeof resolve.executionContextId).toBe('number')
    expect(h.records.describeStyle).toEqual([{ frame: 'main', node: 'iframe-el:child-frame' }])
    expect(h.records.expectHit).toEqual([
      {
        frame: 'main',
        node: 'iframe-el:child-frame',
        point: { x: 70, y: 90 }
      }
    ])
    expect(h.records.setup).toEqual([
      {
        frame: 'child-frame',
        node: 'el:child-frame:f1e1',
        actionType: 'mouse',
        hitPoint: { x: 18, y: 28 },
        blockAllEvents: false
      }
    ])
    expect(h.input()).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 70,
        y: 90,
        modifiers: 0,
        force: 0
      },
      {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        x: 70,
        y: 90,
        modifiers: 0,
        clickCount: 1,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        x: 70,
        y: 90,
        modifiers: 0,
        clickCount: 1
      }
    ])
    // Pre-scroll for child frames happens before the actionability check.
    expect(h.records.checkStates).toEqual([
      {
        frame: 'child-frame',
        node: 'el:child-frame:f1e1',
        states: ['visible', 'enabled', 'stable']
      }
    ])
  })

  it('retries invisible/unstable/disabled elements until success or timeout with KT hints', async () => {
    const h = await setup()
    const queue = [{ missingState: 'visible' }, { missingState: 'visible' }, undefined]
    h.setCheckBehavior(() => queue.shift())
    const retryingClick = h.page.click('e1', CLICK())
    await h.clock.flush()
    await h.clock.advance(20)
    await retryingClick
    expect(h.records.checkStates).toHaveLength(3)

    const invisible = await setup()
    invisible.setCheckBehavior(() => ({ missingState: 'visible' }))
    const invisiblePromise = invisible.page.click('e1', CLICK({ timeout: 0.1 }))
    await expectPlaywrightTimeout(
      invisiblePromise,
      invisible,
      100,
      'timed out after 0.1 s: the element is not visible'
    )

    const unstable = await setup()
    unstable.setCheckBehavior(() => ({ missingState: 'stable' }))
    const unstablePromise = unstable.page.click('e1', CLICK({ timeout: 0.1 }))
    await expectPlaywrightTimeout(
      unstablePromise,
      unstable,
      100,
      'timed out after 0.1 s: the element keeps moving'
    )

    const disabled = await setup()
    disabled.setCheckBehavior(() => ({ missingState: 'enabled' }))
    const disabledPromise = disabled.page.click('e1', CLICK({ timeout: 0.1 }))
    await expectPlaywrightTimeout(
      disabledPromise,
      disabled,
      100,
      'timed out after 0.1 s: the element is disabled'
    )
  })

  it('retries pointer interception, logs the KT hint and rotates forceScrollOptions', async () => {
    const obstructed = await setup()
    obstructed.setSetupBehavior(() => '<div id="cover">')
    const obstructedPromise = obstructed.page.click('e1', CLICK({ timeout: 0.1 }))
    await expectPlaywrightTimeout(
      obstructedPromise,
      obstructed,
      100,
      'timed out after 0.1 s: another element covers it (for example a banner or overlay); close that first, or click by x/y'
    )

    const rotating = await setup()
    let attempts = 0
    rotating.setSetupBehavior(() => {
      attempts += 1
      return attempts < 4 ? '<div id="cover">' : 'handle'
    })
    const clickPromise = rotating.page.click('e1', CLICK({ timeout: 5 }))
    // retry 1 wait is 0ms, retry 2 waits 20ms, retry 3 waits 100ms.
    await rotating.clock.advance(20)
    await rotating.clock.advance(100)
    await clickPromise
    expect(rotating.records.forceScroll).toEqual([
      { frame: 'main', options: { block: 'end', inline: 'end' } },
      { frame: 'main', options: { block: 'center', inline: 'center' } },
      { frame: 'main', options: { block: 'start', inline: 'start' } }
    ])
  })

  it('retries detached elements and preserves the detached KT hint on timeout', async () => {
    const h = await setup()
    let first = true
    h.setCheckBehavior((_frame, _node, _states) => {
      if (first) {
        first = false
        return 'error:notconnected'
      }
      h.refs.set('main', new Map())
      return 'error:notconnected'
    })
    const clickPromise = h.page.click('e1', CLICK({ timeout: 0.1 }))
    await expectPlaywrightTimeout(
      clickPromise,
      h,
      100,
      'timed out after 0.1 s: the element was replaced while acting; take a snapshot and retry'
    )
    expect(h.records.checkStates.length).toBeGreaterThanOrEqual(1)
  })

  it('scrollIntoView reports element-not-stable and element-not-visible hints on timeout', async () => {
    const unstable = await setup()
    unstable.setCheckBehavior(() => ({ missingState: 'stable' }))
    const unstablePromise = unstable.page.scrollIntoView('e1', 0.1)
    await expectPlaywrightTimeout(
      unstablePromise,
      unstable,
      100,
      'timed out after 0.1 s: the element keeps moving'
    )

    const notVisible = await setup()
    notVisible.transport.on('DOM.scrollIntoViewIfNeeded', () => {
      throw new Error('Node does not have a layout object')
    })
    const notVisiblePromise = notVisible.page.scrollIntoView('e1', 0.1)
    await expectPlaywrightTimeout(
      notVisiblePromise,
      notVisible,
      100,
      'timed out after 0.1 s: the element is not visible'
    )
  })

  it('Playwright-ms timeout=0 keeps waiting without the 10s CDP command cap', async () => {
    const h = await setup()
    const pending = deferred<unknown>()
    h.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === INJECTED_CHECK_ELEMENT_STATES_DECLARATION) {
        return pending.promise
      }
      return undefined
    })
    let settled = false
    const click = h.page.click('e1', CLICK({ timeout: 0 })).then(() => {
      settled = true
    })
    await h.clock.flush()
    await h.clock.advance(60000)
    expect(settled).toBe(false)
    pending.resolve({ result: { type: 'undefined' } })
    await click
    expect(settled).toBe(true)

    const h2 = await setup()
    const scrollPending = deferred<unknown>()
    h2.transport.on('DOM.scrollIntoViewIfNeeded', () => scrollPending.promise)
    let scrollSettled = false
    const scroll = h2.page.scrollIntoView('e1', 0).then(() => {
      scrollSettled = true
    })
    await h2.clock.flush()
    await h2.clock.advance(60000)
    expect(scrollSettled).toBe(false)
    scrollPending.resolve({})
    await scroll
    expect(scrollSettled).toBe(true)
  })

  it('wait_for methods timeout=0 immediately time out and positive timeouts report timed out', async () => {
    const h = await setup()
    const before = h.transport.sent.length
    const clickAt0 = h.page.clickAt(1, 2, CLICK({ timeout: 0 }))
    await expect(clickAt0).rejects.toBeInstanceOf(DriverTimeoutError)
    await expect(clickAt0).rejects.toMatchObject({ message: 'timed out' })
    const hoverAt0 = h.page.hoverAt(1, 2, 0)
    await expect(hoverAt0).rejects.toBeInstanceOf(DriverTimeoutError)
    await expect(hoverAt0).rejects.toMatchObject({ message: 'timed out' })
    const wheel0 = h.page.wheel(1, 2, 0)
    await expect(wheel0).rejects.toBeInstanceOf(DriverTimeoutError)
    await expect(wheel0).rejects.toMatchObject({ message: 'timed out' })
    expect(h.transport.sent.length).toBe(before)

    const pendingInput = deferred<unknown>()
    h.transport.on('Input.dispatchMouseEvent', () => pendingInput.promise)
    const clickAt = h.page.clickAt(1, 2, CLICK({ timeout: 0.05 }))
    const assertion = expect(clickAt).rejects.toMatchObject({ message: 'timed out' })
    await h.clock.advance(50)
    await assertion
    await expect(clickAt).rejects.toBeInstanceOf(DriverTimeoutError)

    const h2 = await setup()
    const pendingMove = deferred<unknown>()
    h2.transport.on('Input.dispatchMouseEvent', () => pendingMove.promise)
    const hoverAt = h2.page.hoverAt(1, 2, 0.05)
    const hoverAssertion = expect(hoverAt).rejects.toMatchObject({ message: 'timed out' })
    await h2.clock.advance(50)
    await hoverAssertion
    await expect(hoverAt).rejects.toBeInstanceOf(DriverTimeoutError)

    const h3 = await setup()
    const pendingWheel = deferred<unknown>()
    h3.transport.on('Input.dispatchMouseEvent', () => pendingWheel.promise)
    const wheel = h3.page.wheel(1, 2, 0.05)
    const wheelAssertion = expect(wheel).rejects.toMatchObject({ message: 'timed out' })
    await h3.clock.advance(50)
    await wheelAssertion
    await expect(wheel).rejects.toBeInstanceOf(DriverTimeoutError)
  })

  it('wait_for timeout=0 has no driver detail; non-timeout errors use Playwright text', async () => {
    const h = await setup()
    const unknownClickAt = h.page.clickAt(1, 2, CLICK({ timeout: 5, modifiers: ['Hyper'] }))
    await expect(unknownClickAt).rejects.toBeInstanceOf(DriverError)
    await expect(unknownClickAt).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Unknown key: "Hyper"'
    })
    const unknownClick = h.page.click('e1', CLICK({ timeout: 5, modifiers: ['Hyper'] }))
    await expect(unknownClick).rejects.toBeInstanceOf(DriverError)
    await expect(unknownClick).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'modifiers[0]: expected one of (Alt|Control|ControlOrMeta|Meta|Shift)'
    })
    expect(h.transport.calls('DOM.scrollIntoViewIfNeeded')).toEqual([])
    const badFrame = h.page.click('f99e1', CLICK({ timeout: 5 }))
    await expect(badFrame).rejects.toBeInstanceOf(DriverError)
    await expect(badFrame).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Invalid frame in aria-ref selector "aria-ref=f99e1"'
    })
    const h2 = await setup()
    h2.session.dispose()
    await expect(h2.page.click('e1', CLICK())).rejects.toBeInstanceOf(DriverDisconnectedError)
  })

  it('aborting before or during an action stops all further CDP commands', async () => {
    const h = await setup()
    const before = h.transport.sent.length
    const pre = new AbortController()
    pre.abort()
    await expect(h.page.click('e1', CLICK({ signal: pre.signal }))).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    await expect(h.page.clickAt(1, 2, CLICK({ signal: pre.signal }))).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    await expect(h.page.hover('e1', 5, { signal: pre.signal })).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    await expect(h.page.hoverAt(1, 2, 5, { signal: pre.signal })).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    await expect(h.page.scrollIntoView('e1', 5, { signal: pre.signal })).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    await expect(h.page.wheel(1, 2, 5, { signal: pre.signal })).rejects.toMatchObject({
      message: 'the call was cancelled'
    })
    expect(h.transport.sent.length).toBe(before)

    const retrying = await setup()
    retrying.setCheckBehavior(() => ({ missingState: 'visible' }))
    const controller = new AbortController()
    const click = retrying.page.click('e1', CLICK({ timeout: 5, signal: controller.signal }))
    await retrying.clock.flush()
    await retrying.clock.advance(20)
    await retrying.clock.flush()
    const sentAtAbort = retrying.transport.sent.length
    controller.abort()
    await expect(click).rejects.toMatchObject({ message: 'the call was cancelled' })
    await retrying.clock.advance(1000)
    expect(retrying.transport.sent.length).toBe(sentAtAbort)

    const clickAtHarness = await setup()
    const pendingClick = deferred<unknown>()
    clickAtHarness.transport.on('Input.dispatchMouseEvent', () => pendingClick.promise)
    const abortClickAt = new AbortController()
    const clickAt = clickAtHarness.page.clickAt(
      10,
      20,
      CLICK({ modifiers: ['Control'], timeout: 5, signal: abortClickAt.signal })
    )
    await clickAtHarness.clock.flush()
    const sentBeforeClickAtAbort = clickAtHarness.transport.sent.filter(
      (entry) =>
        entry.method === 'Input.dispatchKeyEvent' || entry.method === 'Input.dispatchMouseEvent'
    ).length
    abortClickAt.abort()
    await expect(clickAt).rejects.toMatchObject({ message: 'the call was cancelled' })
    await clickAtHarness.clock.advance(1000)
    const clickAtEvents = clickAtHarness.transport.sent.filter(
      (entry) =>
        entry.method === 'Input.dispatchKeyEvent' || entry.method === 'Input.dispatchMouseEvent'
    )
    // MEDIUM-6: modifier release is the only CDP allowed after abort.
    expect(clickAtEvents.length).toBe(sentBeforeClickAtAbort + 1)
    expect(clickAtEvents[clickAtEvents.length - 1]).toMatchObject({
      method: 'Input.dispatchKeyEvent',
      params: { type: 'keyUp', code: 'ControlLeft', modifiers: 0 }
    })
  })

  it('compresses call logs and formats KT timeout_reason/first_line identically', () => {
    const compressed = compressCallLog([
      'attempting click action',
      '  waiting for element to be visible, enabled and stable',
      '  element is not visible',
      'retrying click action',
      '  waiting 20ms',
      '  waiting 20ms',
      '  waiting 20ms'
    ])
    expect(compressed).toContain('  - attempting click action')
    expect(compressed.some((line) => line.includes('3 \u00d7'))).toBe(true)
    expect(firstLine('Error: boom\n    at x')).toBe('boom')
    expect(timeoutReason('Timeout 1500ms exceeded.\nCall log:\n  - element is not visible')).toBe(
      'timed out after 1.5 s: the element is not visible'
    )
    expect(timeoutReason('Timeout 50ms exceeded.')).toBe('timed out after 0.05 s')
  })

  it('keeps CdpInput/CdpActions out of MAIN and adds both to the vite entry forbidden list', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const root = path.resolve(here, '../../../../..')
    const config = fs.readFileSync(
      path.join(root, 'config/electron/electron.vite.config.ts'),
      'utf8'
    )
    expect(config).toContain('/packages/app/src/main/api/agentThreadBrowserCdpInput.ts')
    expect(config).toContain('/packages/app/src/main/api/agentThreadBrowserCdpActions.ts')
    expect(config).toContain('/packages/app/src/main/api/agentThreadBrowserCdpPlaceScript.ts')
    const actions = fs.readFileSync(path.join(here, 'agentThreadBrowserCdpActions.ts'), 'utf8')
    expect(actions).toContain('checkElementStates')
    expect(actions).toContain('expectHitTarget')
    expect(actions).toContain('setupHitTargetInterceptor')
    const child = fs.readFileSync(path.join(here, 'agentThreadBrowserChild.ts'), 'utf8')
    expect(/agentThreadBrowserCdp/.test(child)).toBe(false)
    const mainEntry = fs.readFileSync(path.join(root, 'packages/app/src/main/index.ts'), 'utf8')
    expect(/agentThreadBrowserCdp(Actions|Input|Page|Session)/.test(mainEntry)).toBe(false)
  })

  it('fake transport rejects unknown sessionId and never falls back to top', async () => {
    const h = await setup()
    expect(() => h.transport.send('Page.enable', {}, 'unknown-session')).toThrow(
      'unexpected CDP Page.enable on unknown-session'
    )
  })

  it('HIGH-1: OOPIF adds the session-root offset once, including a same-process iframe inside OOPIF', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    const rootRef = h.refForFrame('oopif-root')!
    await h.page.click(rootRef, CLICK())
    expect(h.records.getFrameOwner).toEqual([{ frameId: 'oopif-root' }, { frameId: 'oopif-root' }])
    expect(h.records.boxModel.every((call) => call.objectId === 'iframe-el:main:oopif-root')).toBe(
      true
    )
    expect(h.records.expectHit).toEqual([
      { frame: 'main', node: 'iframe-el:main:oopif-root', point: { x: 70, y: 90 } }
    ])
    expect(h.records.setup).toEqual([
      {
        frame: 'oopif-root',
        node: `el:oopif-root:${rootRef}`,
        actionType: 'mouse',
        hitPoint: { x: 18, y: 28 },
        blockAllEvents: false
      }
    ])
    expect(h.input()[1]).toMatchObject({ type: 'mousePressed', x: 70, y: 90 })
    expect(h.records.stopCalls.length).toBeGreaterThanOrEqual(1)
    expect(h.records.stopCalls.every((call) => call.sessionId === 'S-oopif')).toBe(true)
    expect(
      h.transport.sent.some(
        (entry) => entry.method === 'DOM.getContentQuads' && entry.sessionId === 'S-oopif'
      )
    ).toBe(true)

    const nested = await setup({
      oopif: {
        frameId: 'oopif-root',
        url: 'https://oopif.test/',
        childFrames: [{ id: 'oopif-inner', url: 'https://inner.test/' }]
      }
    })
    const innerRef = nested.refForFrame('oopif-inner')!
    await nested.page.click(innerRef, CLICK())
    expect(nested.records.expectHit).toEqual([
      { frame: 'main', node: 'iframe-el:main:oopif-root', point: { x: 75, y: 97 } },
      { frame: 'oopif-root', node: 'iframe-el:oopif-root:oopif-inner', point: { x: 23, y: 35 } }
    ])
    expect(nested.records.setup).toEqual([
      {
        frame: 'oopif-inner',
        node: `el:oopif-inner:${innerRef}`,
        actionType: 'mouse',
        hitPoint: { x: 18, y: 28 },
        blockAllEvents: false
      }
    ])
    expect(nested.input()[1]).toMatchObject({ type: 'mousePressed', x: 75, y: 97 })
    expect(
      nested.records.getFrameOwner.filter((call) => call.frameId === 'oopif-root').length
    ).toBe(3)
    expect(
      nested.records.getFrameOwner.filter((call) => call.frameId === 'oopif-inner').length
    ).toBe(1)
  })

  it('HIGH-2: OOPIF stop uses the child session and hit-target failure retries with the KT hint', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    const rootRef = h.refForFrame('oopif-root')!
    h.setStopBehavior(() => ({ hitTargetDescription: '<div id="cover">' }))
    const click = h.page.click(rootRef, CLICK({ timeout: 0.1 }))
    await expectPlaywrightTimeout(
      click,
      h,
      100,
      'timed out after 0.1 s: another element covers it (for example a banner or overlay); close that first, or click by x/y'
    )
    expect(h.records.stopCalls.length).toBeGreaterThanOrEqual(1)
    expect(h.records.stopCalls.every((call) => call.sessionId === 'S-oopif')).toBe(true)
  })

  it('HIGH-3a: dispose/stop are fire-and-forget and stalled renderer replies do not block click', async () => {
    const h = await setup()
    const pendingRelease = deferred<unknown>()
    h.transport.on('Runtime.releaseObject', () => pendingRelease.promise)
    const click = h.page.click('e1', CLICK()).then(() => 'resolved' as const)
    const outcome = await Promise.race([
      click,
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 50))
    ])
    expect(outcome).toBe('resolved')
    expect(h.transport.calls('Runtime.releaseObject').length).toBeGreaterThanOrEqual(1)
    pendingRelease.resolve({})

    const h2 = await setup()
    let stopCalls = 0
    const pendingStop = deferred<unknown>()
    h2.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') throw new Error('Frame has been detached.')
      return {}
    })
    h2.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === INJECTED_STOP_HIT_TARGET_DECLARATION && stopCalls === 0) {
        stopCalls += 1
        return pendingStop.promise
      }
      return undefined
    })
    const click2 = h2.page.click('e1', CLICK()).then(
      () => 'resolved' as const,
      (error: unknown) => error as DriverError
    )
    const outcome2 = await Promise.race([
      click2,
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 50))
    ])
    expect(outcome2).not.toBe('blocked')
    expect((outcome2 as DriverError).detail).toBe('Frame has been detached.')
    expect(stopCalls).toBe(1)
    pendingStop.resolve({})
  })

  it('HIGH-3b: alert dialogs do not hang or timeout stop() for timeout>0 and timeout=0', async () => {
    for (const timeout of [0.05, 0]) {
      const h = await setup()
      let opened = false
      h.transport.on('Input.dispatchMouseEvent', (params) => {
        if (params.type === 'mousePressed' && !opened) {
          opened = true
          h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
        }
        return {}
      })
      const result = await Promise.race([
        h.page.click('e1', CLICK({ timeout })).then(() => 'resolved' as const),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 50))
      ])
      expect(result).toBe('resolved')
      expect(h.session.hasOpenJavascriptDialog()).toBe(true)
      h.transport.emit('Page.javascriptDialogClosed', { result: true, userInput: '' })
      expect(h.session.hasOpenJavascriptDialog()).toBe(false)
    }
    for (const timeout of [0.05, 0]) {
      const h = await setup()
      const pendingStop = deferred<unknown>()
      let started = false
      let markStarted!: () => void
      const startedPromise = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      h.setCallFunctionOnHook((params) => {
        if (params.functionDeclaration === INJECTED_STOP_HIT_TARGET_DECLARATION && !started) {
          started = true
          markStarted()
          return pendingStop.promise
        }
        return undefined
      })
      const clickPromise = h.page.click('e1', CLICK({ timeout })).then(() => 'resolved' as const)
      await startedPromise
      await h.clock.flush()
      h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
      const result = await Promise.race([
        clickPromise,
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 50))
      ])
      expect(result).toBe('resolved')
      pendingStop.resolve({})
    }
    const h = await setup()
    h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
    await expect(
      h.session.raceAgainstEvaluationStallingEvents('main', Promise.resolve(1))
    ).rejects.toThrow('Open JavaScript dialog prevents evaluation')
    h.transport.emit('Page.javascriptDialogClosed', { result: true, userInput: '' })
    h.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://nav.test/',
      disposition: 'currentTab'
    })
    await expect(
      h.session.raceAgainstEvaluationStallingEvents('main', Promise.resolve(1))
    ).rejects.toThrow('Frame is currently attempting a navigation')
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://nav.test/', loaderId: 'L2' }
    })
  })

  it('HIGH-7: navigation requested during click waits for commit and interrupts pending stop', async () => {
    const h = await setup()
    let opened = false
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed' && !opened) {
        opened = true
        h.transport.emit('Page.frameRequestedNavigation', {
          frameId: 'main',
          url: 'https://next.test/',
          disposition: 'currentTab'
        })
      }
      return {}
    })
    let resolved = false
    const clickPromise = h.page.click('e1', CLICK({ timeout: 0.05 })).then(() => {
      resolved = true
    })
    await h.clock.flush()
    expect(resolved).toBe(false)
    const beforeCommit = await Promise.race([
      clickPromise.then(() => 'resolved' as const),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20))
    ])
    expect(beforeCommit).toBe('pending')
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'L2' }
    })
    await clickPromise
    expect(resolved).toBe(true)

    const h2 = await setup()
    const pendingStop = deferred<unknown>()
    let started = false
    let markStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    h2.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === INJECTED_STOP_HIT_TARGET_DECLARATION && !started) {
        started = true
        markStarted()
        return pendingStop.promise
      }
      return undefined
    })
    let resolved2 = false
    const click2 = h2.page.click('e1', CLICK({ timeout: 0.05 })).then(() => {
      resolved2 = true
    })
    await startedPromise
    await h2.clock.flush()
    h2.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://next2.test/',
      disposition: 'currentTab'
    })
    await h2.clock.flush()
    expect(resolved2).toBe(false)
    h2.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next2.test/', loaderId: 'L3' }
    })
    await click2
    expect(resolved2).toBe(true)
    pendingStop.resolve({})
  })

  it('MEDIUM-4: context-destroyed errors retry until timeout instead of reporting navigation interrupted', async () => {
    const h = await setup()
    let calls = 0
    h.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === ARIA_REF_RESOLVE_FUNCTION_DECLARATION) {
        calls += 1
        throw new Error('Execution context was destroyed')
      }
      return undefined
    })
    const click = h.page.click('e1', CLICK({ timeout: 0.1 }))
    const assertion = expect(click).rejects.toBeInstanceOf(DriverTimeoutError)
    await h.clock.advance(100)
    await assertion
    const error = (await click.catch((reason: unknown) => reason)) as DriverError
    expect(error.message).toBe('timed out after 0.1 s')
    expect(error.detail).toBe('Timeout 100ms exceeded.')
    expect(calls).toBeGreaterThanOrEqual(2)

    const h2 = await setup()
    let first = true
    h2.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === ARIA_REF_RESOLVE_FUNCTION_DECLARATION) {
        if (first) {
          first = false
          throw new Error('Execution context was destroyed')
        }
      }
      return undefined
    })
    const recovering = h2.page.click('e1', CLICK({ timeout: 5 }))
    await h2.clock.flush()
    await h2.clock.advance(20)
    await recovering
  })

  it('MEDIUM-6: clickAt modifier cleanup follows KT driver try/finally and 5s budget', async () => {
    const downFail = await setup()
    const downActions = new BrowserCdpActions(downFail.session)
    await expect(
      downActions.clickAt(1, 2, CLICK({ modifiers: ['Control', 'Hyper'], timeout: 5 }))
    ).rejects.toMatchObject({ message: 'the call failed', detail: 'Unknown key: "Hyper"' })
    expect(
      downFail.input('Input.dispatchKeyEvent').map((params) => [params.type, params.code])
    ).toEqual([['rawKeyDown', 'ControlLeft']])
    expect(downFail.input('Input.dispatchMouseEvent')).toEqual([])
    expect(downActions.keyboard.modifiers().has('Control')).toBe(true)

    const timeoutHarness = await setup()
    const timeoutActions = new BrowserCdpActions(timeoutHarness.session)
    const pendingMouse = deferred<unknown>()
    timeoutHarness.transport.on('Input.dispatchMouseEvent', () => pendingMouse.promise)
    const timedOut = timeoutActions.clickAt(
      10,
      20,
      CLICK({ modifiers: ['Control', 'Shift'], timeout: 0.05 })
    )
    const timeoutAssertion = expect(timedOut).rejects.toMatchObject({ message: 'timed out' })
    await timeoutHarness.clock.advance(50)
    await timeoutAssertion
    expect(
      timeoutHarness
        .input('Input.dispatchKeyEvent')
        .map((params) => [params.type, params.code, params.modifiers])
    ).toEqual([
      ['rawKeyDown', 'ControlLeft', 2],
      ['rawKeyDown', 'ShiftLeft', 10],
      ['keyUp', 'ShiftLeft', 2],
      ['keyUp', 'ControlLeft', 0]
    ])
    expect(timeoutActions.keyboard.modifiers().size).toBe(0)

    const abortHarness = await setup()
    const abortActions = new BrowserCdpActions(abortHarness.session)
    const pendingAbortMouse = deferred<unknown>()
    abortHarness.transport.on('Input.dispatchMouseEvent', () => pendingAbortMouse.promise)
    const controller = new AbortController()
    const aborted = abortActions.clickAt(
      1,
      2,
      CLICK({ modifiers: ['Control', 'Shift'], timeout: 5, signal: controller.signal })
    )
    await abortHarness.clock.flush()
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ message: 'the call was cancelled' })
    expect(
      abortHarness
        .input('Input.dispatchKeyEvent')
        .map((params) => [params.type, params.code, params.modifiers])
    ).toEqual([
      ['rawKeyDown', 'ControlLeft', 2],
      ['rawKeyDown', 'ShiftLeft', 10],
      ['keyUp', 'ShiftLeft', 2],
      ['keyUp', 'ControlLeft', 0]
    ])
    expect(abortActions.keyboard.modifiers().size).toBe(0)

    const budgetHarness = await setup()
    const budgetActions = new BrowserCdpActions(budgetHarness.session)
    let keyUps = 0
    const pendingKeyUp = deferred<unknown>()
    budgetHarness.transport.on('Input.dispatchKeyEvent', (params) => {
      if (params.type === 'keyUp') {
        keyUps += 1
        return pendingKeyUp.promise
      }
      return {}
    })
    const budgetClick = budgetActions.clickAt(
      1,
      2,
      CLICK({ modifiers: ['Control', 'Shift'], timeout: 5 })
    )
    const budgetAssertion = expect(budgetClick).rejects.toMatchObject({ message: 'timed out' })
    await budgetHarness.clock.advance(2500)
    // The first keyUp timed out at 2500ms and the loop immediately attempted the second.
    expect(keyUps).toBe(2)
    expect(budgetHarness.clock.time).toBe(2500)
    await budgetHarness.clock.advance(2500)
    await budgetAssertion
    expect(budgetHarness.clock.time).toBe(5000)
    expect(keyUps).toBe(2)
    expect(budgetActions.keyboard.modifiers().size).toBe(0)
  })

  it('LOW: timeout_reason/first_line match the real Python KT oracle for float timeout values', async () => {
    const timeoutSeconds = [0.0004, 0.5, 1.5, 0.1 + 0.2, 30, 3600]
    const messages = timeoutSeconds.map(
      (seconds) =>
        `Timeout ${seconds * 1000}ms exceeded.\nCall log:\n  - waiting for element to be visible, enabled and stable\n  - element is not visible`
    )
    const oracle = KT_ORACLE.timeoutOracle
    messages.forEach((message, index) => {
      expect(firstLine(message)).toBe(oracle[index].first)
      expect(timeoutReason(message)).toBe(oracle[index].reason)
    })

    const h = await setup()
    h.setCheckBehavior(() => ({ missingState: 'visible' }))
    const click = h.page.click('e1', CLICK({ timeout: 0.0004 }))
    const assertion = expect(click).rejects.toMatchObject({
      message: 'timed out: the element is not visible',
      detail: 'Timeout 0.4ms exceeded.'
    })
    await h.clock.advance(1)
    await assertion
  })

  it('LOW: locator resolved call log uses injected preview/visibility lookups', async () => {
    const module = (await import('./agentThreadBrowserCdpActions')) as Record<string, unknown>
    expect(typeof module.formatLocatorResolvedLog).toBe('function')
    const format = module.formatLocatorResolvedLog as (
      preview: string,
      withVisibility?: boolean,
      visible?: boolean
    ) => string
    expect(format('<button>Go</button>')).toBe('  locator resolved to <button>Go</button>')
    expect(format('<div>', true, true)).toBe('  locator resolved to visible <div>')
    expect(format('<div>', true, false)).toBe('  locator resolved to hidden <div>')

    const h = await setup()
    h.setPreviewBehavior((_frame, node) => `<button>${node}</button>`)
    h.setVisibleBehavior(() => true)
    await h.page.click('e1', CLICK())
    expect(h.records.preview).toEqual([{ frame: 'main', node: 'el:main:e1' }])
    expect(h.records.visible).toEqual([])
    await h.page.scrollIntoView('e1', 5)
    expect(h.records.visible).toEqual([{ frame: 'main', node: 'el:main:e1' }])
    expect(h.records.preview.length).toBe(2)
  })

  it('R1-M1: OOPIF child session enables Network; Chromium download/204 keep pending until loadingFailed', async () => {
    const outcomes: Array<{ name: string; emit: (h: Awaited<ReturnType<typeof setup>>) => void }> =
      [
        {
          name: 'download',
          emit: (h) =>
            h.transport.emit(
              'Page.downloadWillBegin',
              { frameId: 'oopif-root', url: 'https://oopif.test/file.bin' },
              'S-oopif'
            )
        },
        {
          name: '204',
          emit: (h) =>
            h.transport.emit(
              'Network.responseReceived',
              {
                frameId: 'oopif-root',
                loaderId: 'L2',
                requestId: 'L2',
                type: 'Document',
                response: { url: 'https://oopif.test/204', status: 204, headers: {} }
              },
              'S-oopif'
            )
        }
      ]
    for (const outcome of outcomes) {
      const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
      expect(
        h.transport.sent.some(
          (entry) => entry.method === 'Network.enable' && entry.sessionId === 'S-oopif'
        )
      ).toBe(true)
      h.transport.emit(
        'Network.requestWillBeSent',
        { frameId: 'oopif-root', loaderId: 'L2', requestId: 'L2', type: 'Document' },
        'S-oopif'
      )
      expect(h.session.hasPendingNavigation('oopif-root')).toBe(true)
      outcome.emit(h)
      expect(h.session.hasPendingNavigation('oopif-root')).toBe(true)
      h.transport.emit(
        'Network.loadingFailed',
        {
          frameId: 'oopif-root',
          loaderId: 'L2',
          requestId: 'L2',
          type: 'Document',
          errorText: 'net::ERR_BLOCKED_BY_CLIENT'
        },
        'S-oopif'
      )
      expect(h.session.hasPendingNavigation('oopif-root')).toBe(false)
      await expect(
        h.session.raceAgainstEvaluationStallingEvents('oopif-root', Promise.resolve('ok'))
      ).resolves.toBe('ok')
      const ref = h.refForFrame('oopif-root')!
      await h.page.click(ref, CLICK())
      expect(h.records.stopCalls.some((call) => call.sessionId === 'S-oopif')).toBe(true)
    }
  })

  it('R1-M2: dialogs are counted per session, cleared by removal/crash, stale target dialogs ignored', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' }, 'S-oopif')
    expect(h.session.hasOpenJavascriptDialog()).toBe(true)
    await expect(
      h.session.raceAgainstEvaluationStallingEvents('oopif-root', Promise.resolve(1))
    ).rejects.toThrow('Open JavaScript dialog prevents evaluation')
    h.transport.emit('Target.detachedFromTarget', { sessionId: 'S-oopif' })
    expect(h.session.hasOpenJavascriptDialog()).toBe(false)
    expect(h.session.getFrame('oopif-root')).toBeUndefined()
    await expect(
      h.session.raceAgainstEvaluationStallingEvents('main', Promise.resolve('ok'))
    ).resolves.toBe('ok')
    await h.page.click('e1', CLICK())

    const stale = await setup()
    stale.transport.emit(
      'Page.javascriptDialogOpening',
      { type: 'alert', message: 'x' },
      'unknown-session'
    )
    expect(stale.session.hasOpenJavascriptDialog()).toBe(false)

    const crashed = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    crashed.transport.emit(
      'Page.javascriptDialogOpening',
      { type: 'alert', message: 'x' },
      'S-oopif'
    )
    expect(crashed.session.hasOpenJavascriptDialog()).toBe(true)
    crashed.transport.emit(
      'Target.targetCrashed',
      { targetId: 'oopif-root', status: 'crashed' },
      'S-oopif'
    )
    expect(crashed.session.hasOpenJavascriptDialog()).toBe(false)
  })

  it('R1-M3: dismissing beforeunload aborts pending navigation and releases the barrier', async () => {
    const h = await setup()
    let requested = false
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed' && !requested) {
        requested = true
        h.transport.emit('Page.frameRequestedNavigation', {
          frameId: 'main',
          url: 'https://next.test/',
          disposition: 'currentTab'
        })
      }
      return {}
    })
    let resolved = false
    const click = h.page.click('e1', CLICK({ timeout: 0.05 })).then(() => {
      resolved = true
    })
    await h.clock.flush()
    expect(h.session.hasPendingNavigation('main')).toBe(true)
    h.transport.emit('Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: 'leave?'
    })
    expect(h.session.hasOpenJavascriptDialog()).toBe(true)
    await h.clock.flush()
    expect(resolved).toBe(false)
    h.transport.emit('Page.javascriptDialogClosed', { result: false, userInput: '' })
    await click
    expect(resolved).toBe(true)
    expect(h.session.hasPendingNavigation('main')).toBe(false)
    expect(h.session.hasOpenJavascriptDialog()).toBe(false)

    const accepted = await setup()
    let requested2 = false
    accepted.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed' && !requested2) {
        requested2 = true
        accepted.transport.emit('Page.frameRequestedNavigation', {
          frameId: 'main',
          url: 'https://next.test/',
          disposition: 'currentTab'
        })
      }
      return {}
    })
    const click2 = accepted.page.click('e1', CLICK({ timeout: 0.05 }))
    await accepted.clock.flush()
    accepted.transport.emit('Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: 'leave?'
    })
    accepted.transport.emit('Page.javascriptDialogClosed', { result: true, userInput: '' })
    await accepted.clock.flush()
    expect(accepted.session.hasPendingNavigation('main')).toBe(true)
    accepted.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'L2' }
    })
    await click2
  })

  it('R1-L1/L2: requestId must equal loaderId; commit keeps mismatched pending document', async () => {
    const h = await setup()
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'L9',
      requestId: 'R9',
      type: 'Document'
    })
    expect(h.session.hasPendingNavigation('main')).toBe(false)
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'L2',
      requestId: 'L2',
      type: 'Document'
    })
    expect(h.session.hasPendingNavigation('main')).toBe(true)
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://a.test/', loaderId: 'L3' }
    })
    expect(h.session.hasPendingNavigation('main')).toBe(true)
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://a.test/', loaderId: 'L2' }
    })
    expect(h.session.hasPendingNavigation('main')).toBe(false)
  })

  it('R1-L3: abort after final stop started prevents the finally releaseObject CDP', async () => {
    const h = await setup()
    const controller = new AbortController()
    const pendingFinalStop = deferred<unknown>()
    let started = false
    let markStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') throw new Error('Frame has been detached.')
      return {}
    })
    h.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === INJECTED_STOP_HIT_TARGET_DECLARATION && !started) {
        started = true
        markStarted()
        return pendingFinalStop.promise
      }
      return undefined
    })
    const click = h.page.click('e1', CLICK({ timeout: 5, signal: controller.signal }))
    await startedPromise
    await h.clock.flush()
    await expect(click).rejects.toMatchObject({ detail: 'Frame has been detached.' })
    controller.abort()
    const sentAtAbort = h.transport.sent.length
    pendingFinalStop.resolve({ result: { type: 'string', value: 'done' } })
    await h.clock.flush()
    await h.clock.advance(1000)
    expect(h.transport.sent.length).toBe(sentAtAbort)
  })

  it('R1-L4: disposed handles fail locally and are never released twice', async () => {
    const h = await setup()
    await h.page.click('e1', CLICK())
    expect(h.records.stop).toEqual(['hit-handle-1'])
    const releasedIds = h.records.releaseObject.map((params) => String(params.objectId))
    expect(new Set(releasedIds).size).toBe(releasedIds.length)
  })

  it('R1-L5: barrier resolves click only after a next task', async () => {
    const h = await setup()
    let requested = false
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed' && !requested) {
        requested = true
        h.transport.emit('Page.frameRequestedNavigation', {
          frameId: 'main',
          url: 'https://next.test/',
          disposition: 'currentTab'
        })
      }
      return {}
    })
    let resolved = false
    const click = h.page.click('e1', CLICK({ timeout: 1 })).then(() => {
      resolved = true
    })
    await h.clock.flush()
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'L2' }
    })
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
    expect(resolved).toBe(false)
    await click
    expect(resolved).toBe(true)
  })

  it('R1 barriers: loadingFailed/frameDetached/removeSession release; download does not', async () => {
    const h = await setup()
    const failedBarrier = h.session.createSignalBarrier('main')
    h.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://x.test/',
      disposition: 'currentTab'
    })
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'L4',
      requestId: 'L4',
      type: 'Document'
    })
    let failedDone = false
    const failedWait = failedBarrier.wait().then(() => {
      failedDone = true
    })
    await h.clock.flush()
    expect(failedDone).toBe(false)
    h.transport.emit('Network.loadingFailed', {
      requestId: 'L4',
      type: 'Document',
      errorText: 'net::ERR_FAILED'
    })
    await failedWait
    expect(failedDone).toBe(true)
    expect(h.session.hasPendingNavigation('main')).toBe(false)
    failedBarrier.dispose()

    const downloadBarrier = h.session.createSignalBarrier('main')
    h.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://next.test/',
      disposition: 'currentTab'
    })
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'L5',
      requestId: 'L5',
      type: 'Document'
    })
    let downloadDone = false
    const downloadWait = downloadBarrier.wait().then(() => {
      downloadDone = true
    })
    await h.clock.flush()
    expect(downloadDone).toBe(false)
    h.transport.emit('Page.downloadWillBegin', { frameId: 'main', url: 'https://dl.test/' })
    await h.clock.flush()
    expect(downloadDone).toBe(false)
    expect(h.session.hasPendingNavigation('main')).toBe(true)
    h.transport.emit('Network.loadingFailed', {
      requestId: 'L5',
      type: 'Document',
      errorText: 'net::ERR_ABORTED'
    })
    await downloadWait
    expect(downloadDone).toBe(true)
    expect(h.session.hasPendingNavigation('main')).toBe(false)
    downloadBarrier.dispose()

    const detached = await setup()
    const detachedBarrier = detached.session.createSignalBarrier('main')
    detached.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://x.test/',
      disposition: 'currentTab'
    })
    detached.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'L6',
      requestId: 'L6',
      type: 'Document'
    })
    let detachedDone = false
    const detachedWait = detachedBarrier.wait().then(() => {
      detachedDone = true
    })
    await detached.clock.flush()
    expect(detachedDone).toBe(false)
    detached.transport.emit('Page.frameDetached', { frameId: 'main', reason: 'remove' })
    await detachedWait
    expect(detachedDone).toBe(true)
    detachedBarrier.dispose()

    const removed = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    const removedBarrier = removed.session.createSignalBarrier('oopif-root')
    removed.transport.emit(
      'Page.frameRequestedNavigation',
      { frameId: 'oopif-root', url: 'https://oopif.test/x', disposition: 'currentTab' },
      'S-oopif'
    )
    removed.transport.emit(
      'Network.requestWillBeSent',
      { frameId: 'oopif-root', loaderId: 'L7', requestId: 'L7', type: 'Document' },
      'S-oopif'
    )
    let removedDone = false
    const removedWait = removedBarrier.wait().then(() => {
      removedDone = true
    })
    await removed.clock.flush()
    expect(removedDone).toBe(false)
    removed.transport.emit('Target.detachedFromTarget', { sessionId: 'S-oopif' })
    await removedWait
    expect(removedDone).toBe(true)
    removedBarrier.dispose()
  })

  it('R1: a navigation that never commits times out within the action deadline', async () => {
    const h = await setup()
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') {
        h.transport.emit('Page.frameRequestedNavigation', {
          frameId: 'main',
          url: 'https://stuck.test/',
          disposition: 'currentTab'
        })
      }
      return {}
    })
    const click = h.page.click('e1', CLICK({ timeout: 0.05 }))
    await expectPlaywrightTimeout(click, h, 50, 'timed out after 0.05 s')
  })

  it('B5b1b: PLACE_JS hash-lock and Python KT oracle for script + failures', () => {
    expect(PLACE_JS_SHA256).toBe(createHash('sha256').update(PLACE_JS, 'utf8').digest('hex'))
    expect(PLACE_JS_SHA256).toBe(KT_ORACLE.placeSha)
    expect(PLACE_FAILURES).toEqual(KT_ORACLE.placeFailures)
  })

  it('B5b1b fill: injected fill + needsinput insertText / empty Delete / errors / timeout', async () => {
    const h = await setup()
    await h.page.fill('e1', 'hello', 5)
    expect(h.records.checkStates).toEqual([
      { frame: 'main', node: 'el:main:e1', states: ['visible', 'enabled', 'editable'] }
    ])
    expect(h.records.fill).toEqual([{ frame: 'main', node: 'el:main:e1', value: 'hello' }])
    expect(h.inputEvents).toEqual([{ method: 'Input.insertText', params: { text: 'hello' } }])

    const hEmpty = await setup()
    await hEmpty.page.fill('e1', '', 5)
    expect(hEmpty.input('Input.insertText')).toEqual([])
    expect(
      hEmpty.input('Input.dispatchKeyEvent').map((params) => [params.type, params.code])
    ).toEqual([
      ['rawKeyDown', 'Delete'],
      ['keyUp', 'Delete']
    ])

    const hDone = await setup()
    hDone.setFillBehavior(() => 'done')
    await hDone.page.fill('e1', '2025-01-01', 5)
    expect(hDone.records.fill).toHaveLength(1)
    expect(hDone.inputEvents).toEqual([])

    const hError = await setup()
    hError.setFillBehavior(() => ({
      __exception: 'Error: Input of type "checkbox" cannot be filled\n    at x'
    }))
    const failed = hError.page.fill('e1', 'x', 5)
    await expect(failed).rejects.toBeInstanceOf(DriverError)
    await expect(failed).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Input of type "checkbox" cannot be filled'
    })
    expect(hError.records.fill).toHaveLength(1)
    expect(hError.records.checkStates).toHaveLength(1)

    const hTimeout = await setup()
    hTimeout.setCheckBehavior(() => ({ missingState: 'editable' }))
    const timed = hTimeout.page.fill('e1', 'x', 0.1)
    await expectPlaywrightTimeout(
      timed,
      hTimeout,
      100,
      'timed out after 0.1 s: the element is not editable'
    )
  })

  it('B5b1b typeText: focus then keyboard.type with emoji/CJK/newline/Tab', async () => {
    const h = await setup()
    await h.page.typeText('e1', 'a😀中\n\tb', 5)
    expect(h.records.focus).toEqual([{ frame: 'main', node: 'el:main:e1', reset: true }])
    expect(h.records.checkStates).toEqual([])
    expect(
      h.inputEvents.map((entry) => {
        const p = entry.params
        return entry.method === 'Input.insertText'
          ? ['insertText', p.text]
          : [p.type, p.code, p.key, p.text]
      })
    ).toEqual([
      ['keyDown', 'KeyA', 'a', 'a'],
      ['keyUp', 'KeyA', 'a', undefined],
      ['insertText', '😀'],
      ['insertText', '中'],
      ['keyDown', 'Enter', 'Enter', '\r'],
      ['keyUp', 'Enter', 'Enter', undefined],
      ['insertText', '\t'],
      ['keyDown', 'KeyB', 'b', 'b'],
      ['keyUp', 'KeyB', 'b', undefined]
    ])

    const hTimeout = await setup()
    const pendingFocus = deferred<unknown>()
    hTimeout.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === FOCUS_NODE_DECLARATION) return pendingFocus.promise
      return undefined
    })
    const timed = hTimeout.page.typeText('e1', 'x', 0.1)
    await expectPlaywrightTimeout(timed, hTimeout, 100, 'timed out after 0.1 s')
  })

  it('B5b1b press: null wait_for keyboard.press, ref focus+press barrier, combos and unknown keys', async () => {
    const h = await setup()
    await h.page.press(null, 'Control+Shift+A', 5)
    expect(
      h
        .input('Input.dispatchKeyEvent')
        .map((params) => [params.type, params.code, params.key, params.modifiers])
    ).toEqual([
      ['rawKeyDown', 'ControlLeft', 'Control', 2],
      ['rawKeyDown', 'ShiftLeft', 'Shift', 10],
      ['rawKeyDown', 'KeyA', 'A', 10],
      ['keyUp', 'KeyA', 'A', 10],
      ['keyUp', 'ShiftLeft', 'Shift', 2],
      ['keyUp', 'ControlLeft', 'Control', 0]
    ])

    const hRef = await setup()
    const pageEnableBefore = hRef.transport.calls('Page.enable').length
    await hRef.page.press('e1', 'Enter', 5)
    expect(hRef.records.focus).toEqual([{ frame: 'main', node: 'el:main:e1', reset: true }])
    expect(
      hRef.input('Input.dispatchKeyEvent').map((params) => [params.type, params.code])
    ).toEqual([
      ['keyDown', 'Enter'],
      ['keyUp', 'Enter']
    ])
    expect(hRef.transport.calls('Page.enable').length).toBeGreaterThan(pageEnableBefore)

    const hCombo = await setup()
    await hCombo.page.press('e1', 'ControlOrMeta+A', 5)
    expect(
      hCombo.input('Input.dispatchKeyEvent').map((params) => [params.type, params.code])
    ).toEqual([
      ['rawKeyDown', 'ControlLeft'],
      ['rawKeyDown', 'KeyA'],
      ['keyUp', 'KeyA'],
      ['keyUp', 'ControlLeft']
    ])

    const hUnknown = await setup()
    const beforeUnknown = hUnknown.transport.sent.length
    await expect(hUnknown.page.press(null, 'Nope', 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Unknown key: "Nope"'
    })
    expect(hUnknown.transport.sent.length).toBe(beforeUnknown)
    await expect(hUnknown.page.press('e1', 'Nope', 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Unknown key: "Nope"'
    })
    expect(hUnknown.records.focus).toHaveLength(1)

    const hZero = await setup()
    const beforeZero = hZero.transport.sent.length
    await expect(hZero.page.press(null, 'A', 0)).rejects.toMatchObject({ message: 'timed out' })
    expect(hZero.transport.sent.length).toBe(beforeZero)
  })

  it('B5b1b select: labels options, values return, errors and missing-option timeout', async () => {
    const h = await setup()
    h.setSelectBehavior(() => ['b', 'a'])
    const values = await h.page.select('e1', ['Alpha', 'Beta'], 5)
    expect(values).toEqual(['b', 'a'])
    expect(h.records.checkStates).toEqual([
      { frame: 'main', node: 'el:main:e1', states: ['visible', 'enabled'] }
    ])
    expect(h.records.selectOptions).toEqual([
      {
        frame: 'main',
        node: 'el:main:e1',
        options: [{ label: 'Alpha' }, { label: 'Beta' }]
      }
    ])
    expect(h.inputEvents).toEqual([])

    const hError = await setup()
    hError.setSelectBehavior(() => ({
      __exception: 'Error: Element is not a <select> element\n    at x'
    }))
    await expect(hError.page.select('e1', ['A'], 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Element is not a <select> element'
    })

    const hMissing = await setup()
    hMissing.setSelectBehavior(() => 'error:optionsnotfound')
    const timed = hMissing.page.select('e1', ['Missing'], 0.1)
    await expectPlaywrightTimeout(
      timed,
      hMissing,
      100,
      'timed out after 0.1 s: no option has that label'
    )

    const hDisabled = await setup()
    hDisabled.setSelectBehavior(() => 'error:optionnotenabled')
    const disabled = hDisabled.page.select('e1', ['Disabled'], 0.1)
    await expectPlaywrightTimeout(disabled, hDisabled, 100, 'timed out after 0.1 s')
  })

  it('B5b1b setChecked: target state, click and verify, radio uncheck, non-checkbox, no-change error', async () => {
    const h = await setup()
    h.setElementStateBehavior(() => ({ matches: true, isRadio: false, received: 'checked' }))
    await h.page.setChecked('e1', true, 5)
    expect(h.records.elementState).toEqual([
      { frame: 'main', node: 'el:main:e1', state: 'checked' }
    ])
    expect(h.inputEvents).toEqual([])
    expect(h.records.setup).toEqual([])

    const hToggle = await setup()
    const states = [
      { matches: false, isRadio: false, received: 'unchecked' },
      { matches: true, isRadio: false, received: 'checked' }
    ]
    hToggle.setElementStateBehavior(() => states.shift())
    const enableBefore = hToggle.transport.calls('Page.enable').length
    await hToggle.page.setChecked('e1', true, 5)
    expect(hToggle.records.elementState).toHaveLength(2)
    expect(hToggle.input('Input.dispatchMouseEvent')[1]).toMatchObject({ type: 'mousePressed' })
    expect(hToggle.transport.calls('Page.enable').length).toBe(enableBefore)

    const hRadio = await setup()
    hRadio.setElementStateBehavior(() => ({ matches: true, isRadio: true, received: 'checked' }))
    await expect(hRadio.page.setChecked('e1', false, 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail:
        'Cannot uncheck radio button. Radio buttons can only be unchecked by selecting another radio button in the same group.'
    })
    expect(hRadio.inputEvents).toEqual([])

    const hStuck = await setup()
    hStuck.setElementStateBehavior(() => ({
      matches: false,
      isRadio: false,
      received: 'unchecked'
    }))
    await expect(hStuck.page.setChecked('e1', true, 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Clicking the checkbox did not change its state'
    })
    expect(hStuck.records.elementState).toHaveLength(2)

    const hText = await setup()
    hText.setElementStateBehavior(() => ({
      __exception: 'Error: Not a checkbox or radio button\n    at x'
    }))
    await expect(hText.page.setChecked('e1', true, 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Not a checkbox or radio button'
    })
    expect(hText.inputEvents).toEqual([])
  })

  it('B5b1b typeChecked: allow gate, main-world PLACE_JS, OOPIF, all failure texts, timeout and secret redaction', async () => {
    const h = await setup()
    const seen: string[] = []
    const rejected = await h.page.typeChecked(
      'e1',
      'SECRET-VALUE',
      (url) => {
        seen.push(url)
        return false
      },
      { timeout: 5 }
    )
    expect(rejected).toBe('https://main.test/')
    expect(seen).toEqual(['https://main.test/'])
    expect(h.records.place).toEqual([])
    expect(h.inputEvents).toEqual([])
    expect(h.records.mainResolveNode[0]).toMatchObject({
      executionContextId: h.defaultContextIds.get('main')
    })
    const releasedObjects = h.records.releaseObject.map((params) => String(params.objectId))
    expect(releasedObjects.some((id) => id.startsWith('main-el:main:'))).toBe(true)
    expect(releasedObjects).toContain('el:main:e1')

    const ok = await setup()
    const url = await ok.page.typeChecked('e1', 'TOP-SECRET', () => true, { timeout: 5 })
    expect(url).toBe('https://main.test/')
    expect(ok.records.place).toEqual([
      expect.objectContaining({
        frame: 'main',
        text: 'TOP-SECRET',
        url: 'https://main.test/'
      })
    ])
    expect(ok.records.place[0].objectId.startsWith('main-el:main:')).toBe(true)
    expect(ok.inputEvents).toEqual([])

    const oopif = await setup({
      oopif: { frameId: 'oopif-root', url: 'https://other.example/' }
    })
    const ref = oopif.refForFrame('oopif-root')!
    const urls: string[] = []
    const oopifUrl = await oopif.page.typeChecked(
      ref,
      'SECRET-OOPIF',
      (u) => {
        urls.push(u)
        return true
      },
      { timeout: 5 }
    )
    expect(oopifUrl).toBe('https://other.example/')
    expect(urls).toEqual(['https://other.example/'])
    expect(oopif.records.place).toEqual([
      expect.objectContaining({
        frame: 'oopif-root',
        text: 'SECRET-OOPIF',
        url: 'https://other.example/',
        sessionId: 'S-oopif'
      })
    ])
    expect(oopif.records.mainResolveNode[0]).toMatchObject({
      executionContextId: oopif.defaultContextIds.get('oopif-root')
    })
    expect(oopif.records.releaseSessions).toContain('S-oopif')
    const placeCount = oopif.records.place.length
    const deniedUrls: string[] = []
    const denied = await oopif.page.typeChecked(
      ref,
      'SECRET-DENIED',
      (u) => {
        deniedUrls.push(u)
        return false
      },
      { timeout: 5 }
    )
    expect(denied).toBe('https://other.example/')
    expect(deniedUrls).toEqual(['https://other.example/'])
    expect(oopif.records.place.length).toBe(placeCount)
    expect(oopif.inputEvents).toEqual([])

    for (const outcome of [
      'moved',
      'editable',
      'not_text',
      'not_editable',
      'rejected',
      'unknown'
    ]) {
      const hOutcome = await setup()
      hOutcome.setPlaceBehavior(() => outcome)
      const secret = 'S3CRET-OUTCOME'
      const error = (await hOutcome.page
        .typeChecked('e1', secret, () => true, { timeout: 5 })
        .catch((reason: unknown) => reason)) as DriverError
      expect(error).toBeInstanceOf(DriverError)
      expect(error.message).toBe(PLACE_FAILURES[outcome] ?? 'the call failed')
      expect(error.detail).toBe('')
      expect(`${error.message} ${error.detail}`).not.toContain(secret)
    }

    const hZero = await setup()
    const beforeZero = hZero.transport.sent.length
    const zero = hZero.page.typeChecked('e1', 'SECRET', () => true, { timeout: 0 })
    await expect(zero).rejects.toBeInstanceOf(DriverTimeoutError)
    await expect(zero).rejects.toMatchObject({ message: 'timed out' })
    const negative = hZero.page.typeChecked('e1', 'SECRET', () => true, { timeout: -1 })
    await expect(negative).rejects.toMatchObject({ message: 'timed out' })
    expect(hZero.transport.sent.length).toBe(beforeZero)

    const hTimeout = await setup()
    const pendingDescribe = deferred<unknown>()
    hTimeout.transport.on('DOM.describeNode', () => pendingDescribe.promise)
    const timed = hTimeout.page.typeChecked('e1', 'SECRET-TIMEOUT', () => true, { timeout: 0.05 })
    const assertion = expect(timed).rejects.toMatchObject({ message: 'timed out' })
    await hTimeout.clock.advance(50)
    await assertion
    expect(hTimeout.inputEvents).toEqual([])

    const hLeak = await setup()
    hLeak.setPlaceBehavior(() => {
      throw new Error('leak SECRET-AT-REST')
    })
    const leakError = (await hLeak.page
      .typeChecked('e1', 'SECRET-AT-REST', () => true, { timeout: 5 })
      .catch((reason: unknown) => reason)) as DriverError
    expect(leakError).toBeInstanceOf(DriverError)
    expect(leakError.message).not.toContain('SECRET-AT-REST')
    expect(leakError.detail).not.toContain('SECRET-AT-REST')
    expect(leakError.detail).toContain('[redacted]')
  })

  it('B5b1b press: wait_for and Playwright-ms positive timeouts report timed out / Playwright timeout', async () => {
    const hNull = await setup()
    const pendingKey = deferred<unknown>()
    hNull.transport.on('Input.dispatchKeyEvent', () => pendingKey.promise)
    const pressNull = hNull.page.press(null, 'A', 0.05)
    const nullAssertion = expect(pressNull).rejects.toBeInstanceOf(DriverTimeoutError)
    await hNull.clock.advance(50)
    await nullAssertion
    await expect(pressNull).rejects.toMatchObject({ message: 'timed out' })

    const hRef = await setup()
    const pendingRefKey = deferred<unknown>()
    hRef.transport.on('Input.dispatchKeyEvent', () => pendingRefKey.promise)
    const pressRef = hRef.page.press('e1', 'A', 0.1)
    await expectPlaywrightTimeout(pressRef, hRef, 100, 'timed out after 0.1 s')
    expect(hRef.records.focus).toHaveLength(1)
  })

  it('B5b1b typeChecked: document replacement during the call reports moved without input', async () => {
    const h = await setup()
    h.setPlaceBehavior(() => 'moved')
    let allowUrl = ''
    const error = (await h.page
      .typeChecked(
        'e1',
        'SECRET-MOVED',
        (url) => {
          allowUrl = url
          h.transport.emit('Page.frameNavigated', {
            frame: { id: 'main', url: 'https://replaced.example/', loaderId: 'L9' }
          })
          return true
        },
        { timeout: 5 }
      )
      .catch((reason: unknown) => reason)) as DriverError
    expect(allowUrl).toBe('https://main.test/')
    expect(error.message).toBe(PLACE_FAILURES.moved)
    expect(h.records.place).toEqual([
      expect.objectContaining({ frame: 'main', url: 'https://main.test/' })
    ])
    expect(h.inputEvents).toEqual([])
  })

  it('R1-L6: missing sessionRootFrame returns null instead of falling back to the queried frame', async () => {
    const h = await setup()
    const actions = new BrowserCdpActions(h.session)
    const mainFrame = h.session.getFrame('main')!
    h.transport.emit('Page.frameDetached', { frameId: 'main', reason: 'remove' })
    const root = (
      actions as unknown as { sessionRootFrameFor(frame: unknown): unknown }
    ).sessionRootFrameFor(mainFrame)
    expect(root).toBeNull()
  })

  it('B5b2a-0 H1: old request loadingFailed cannot clear B pending or its barrier', async () => {
    const h = await setup()
    const barrier = h.session.createSignalBarrier('main')
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'A',
      requestId: 'A',
      type: 'Document'
    })
    h.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://b.test/',
      disposition: 'currentTab'
    })
    let done = false
    const wait = barrier.wait().then(() => {
      done = true
    })
    await h.clock.flush()
    expect(done).toBe(false)
    h.transport.emit('Network.loadingFailed', {
      requestId: 'A',
      type: 'Document',
      errorText: 'net::ERR_FAILED'
    })
    await h.clock.flush()
    expect(h.session.hasPendingNavigation('main')).toBe(true)
    expect(done).toBe(false)
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://b.test/', loaderId: 'B' }
    })
    await wait
    expect(done).toBe(true)
    expect(h.session.hasPendingNavigation('main')).toBe(false)
    barrier.dispose()
  })

  it('B5b2a-0 H2: requestId-only state clears cross-session and handles redirect reuse', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'oopif-root',
      loaderId: 'R9',
      requestId: 'R9',
      type: 'Document'
    })
    expect(h.session.hasPendingNavigation('oopif-root')).toBe(true)
    h.transport.emit('Network.loadingFailed', { requestId: 'R9', type: 'Document' }, 'S-oopif')
    expect(h.session.hasPendingNavigation('oopif-root')).toBe(false)
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'oopif-root',
      loaderId: 'R10',
      requestId: 'R10',
      type: 'Document'
    })
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'oopif-root',
      loaderId: 'R10',
      requestId: 'R10',
      type: 'Document',
      redirectResponse: { status: 302 }
    })
    expect(h.session.hasPendingNavigation('oopif-root')).toBe(true)
    h.transport.emit('Network.loadingFailed', { requestId: 'R10', type: 'Document' }, 'S-oopif')
    expect(h.session.hasPendingNavigation('oopif-root')).toBe(false)
  })

  it('B5b2a-0 M1/M2: requestWillBeSent does not retain barrier; download keeps pending/barrier', async () => {
    const h = await setup()
    const urls: string[] = []
    const barrier = h.session.createSignalBarrier('main', (url) => urls.push(url))
    h.transport.emit('Page.frameRequestedNavigation', {
      frameId: 'main',
      url: 'https://next.test/',
      disposition: 'currentTab'
    })
    h.transport.emit('Network.requestWillBeSent', {
      frameId: 'main',
      loaderId: 'L1',
      requestId: 'L1',
      type: 'Document'
    })
    const wait = barrier.wait()
    await h.clock.flush()
    let done = false
    void wait.then(() => {
      done = true
    })
    h.transport.emit('Page.downloadWillBegin', { frameId: 'main', url: 'https://dl.test/' })
    await h.clock.flush()
    expect(done).toBe(false)
    expect(h.session.hasPendingNavigation('main')).toBe(true)
    h.transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://next.test/', loaderId: 'L1' }
    })
    await wait
    expect(done).toBe(true)
    expect(urls).toEqual(['https://next.test/'])
    barrier.dispose()
  })

  it('B5b2a-0 M3: typeChecked adopt failure retries until success', async () => {
    const h = await setup()
    h.setResolveNodeFailures(1)
    const promise = h.page.typeChecked('e1', 'SECRET', () => true, { timeout: 5 })
    await h.clock.flush()
    await h.clock.advance(20)
    await expect(promise).resolves.toBe('https://main.test/')
    expect(h.records.describeNode.length).toBe(2)
    expect(h.records.place).toHaveLength(1)
  })

  it('B5b2a-0 M4: Could not find object maps to notconnected, detached log and KT hint', async () => {
    const fillHarness = await setup()
    fillHarness.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === FILL_DECLARATION) {
        throw new Error('Could not find object with given id')
      }
      return undefined
    })
    const fill = fillHarness.page.fill('e1', 'x', 0.1)
    await expectPlaywrightTimeout(
      fill,
      fillHarness,
      100,
      'timed out after 0.1 s: the element was replaced while acting; take a snapshot and retry'
    )
    const selectHarness = await setup()
    selectHarness.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === SELECT_OPTIONS_DECLARATION) {
        throw new Error('Could not find object with given id')
      }
      return undefined
    })
    const select = selectHarness.page.select('e1', ['A'], 0.1)
    await expectPlaywrightTimeout(
      select,
      selectHarness,
      100,
      'timed out after 0.1 s: the element was replaced while acting; take a snapshot and retry'
    )
    const raw =
      'Timeout 100ms exceeded.\nCall log:\n  - element was detached from the DOM, retrying'
    expect(firstLine(raw)).toBe(KT_ORACLE.m4Detached.first)
    expect(timeoutReason(raw)).toBe(KT_ORACLE.m4Detached.reason)
  })

  it('B5b2a-0 LOW: crashed targetId not found preserves main dialog; OOPIF detach/targetDestroyed clear', async () => {
    const main = await setup()
    main.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
    main.transport.emit('Target.targetCrashed', { targetId: 'does-not-exist' })
    expect(main.session.hasOpenJavascriptDialog()).toBe(true)
    const detached = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    detached.transport.emit(
      'Page.javascriptDialogOpening',
      { type: 'alert', message: 'x' },
      'S-oopif'
    )
    detached.transport.emit('Page.frameDetached', { frameId: 'oopif-root', reason: 'remove' })
    expect(detached.session.hasOpenJavascriptDialog()).toBe(false)
    const destroyed = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    destroyed.transport.emit(
      'Page.javascriptDialogOpening',
      { type: 'alert', message: 'x' },
      'S-oopif'
    )
    destroyed.transport.emit('Target.targetDestroyed', { targetId: 'oopif-root' })
    expect(destroyed.session.hasOpenJavascriptDialog()).toBe(false)
  })

  it('B5b2a-0 LOW: secret redaction covers line segments and JSON-escaped forms', async () => {
    const lineSecret = 'LINE-ONE\nLINE-TWO'
    const h = await setup()
    h.setPlaceBehavior(() => {
      throw new Error('leak LINE-ONE')
    })
    const lineError = (await h.page
      .typeChecked('e1', lineSecret, () => true, { timeout: 5 })
      .catch((reason: unknown) => reason)) as DriverError
    expect(lineError.message).not.toContain('LINE-ONE')
    expect(lineError.detail).not.toContain('LINE-ONE')
    expect(lineError.detail).toContain('[redacted]')
    const escapedSecret = 'A"B\nC'
    const escapedForm = JSON.stringify(escapedSecret).slice(1, -1)
    const h2 = await setup()
    h2.setPlaceBehavior(() => {
      throw new Error(`leak ${JSON.stringify('A"B').slice(1, -1)}`)
    })
    const escapedError = (await h2.page
      .typeChecked('e1', escapedSecret, () => true, { timeout: 5 })
      .catch((reason: unknown) => reason)) as DriverError
    expect(escapedError.message).not.toContain(JSON.stringify('A"B').slice(1, -1))
    expect(escapedError.detail).not.toContain(JSON.stringify('A"B').slice(1, -1))
    expect(escapedForm.length).toBeGreaterThan(0)
  })

  it('B5b2a-0 LOW: fake DOM describeNode/resolveNode reject unknown nodes', async () => {
    const h = await setup()
    await expect(
      h.transport.send('DOM.describeNode', { objectId: 'el:main:unknown' })
    ).rejects.toThrow('Could not find object')
    await expect(
      h.transport.send('DOM.resolveNode', { backendNodeId: 999999, executionContextId: 1 })
    ).rejects.toThrow('Could not find object')
  })

  it('B5b2a1 M-a: same-process child detach inside OOPIF keeps OOPIF dialog count; root detach clears', async () => {
    const h = await setup({
      oopif: {
        frameId: 'oopif-root',
        url: 'https://oopif.test/',
        childFrames: [{ id: 'oopif-inner', url: 'https://inner.test/' }]
      }
    })
    h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' }, 'S-oopif')
    h.transport.emit('Page.frameDetached', { frameId: 'oopif-inner', reason: 'remove' }, 'S-oopif')
    expect(h.session.hasOpenJavascriptDialog()).toBe(true)
    h.transport.emit('Page.frameDetached', { frameId: 'oopif-root', reason: 'remove' }, 'S-oopif')
    expect(h.session.hasOpenJavascriptDialog()).toBe(false)
  })

  it('B5b2a1 M-b: unknown evaluate errors retry as notconnected, JS evaluate errors throw immediately', async () => {
    const h = await setup()
    h.setCallFunctionOnHook((params) => {
      if (params.functionDeclaration === FILL_DECLARATION) {
        throw new Error('Cannot find context with specified id')
      }
      return undefined
    })
    const fill = h.page.fill('e1', 'x', 0.1)
    await expectPlaywrightTimeout(
      fill,
      h,
      100,
      'timed out after 0.1 s: the element was replaced while acting; take a snapshot and retry'
    )
    const hJs = await setup()
    hJs.setFillBehavior(() => ({ __exception: 'Error: boom\n    at x' }))
    await expect(hJs.page.fill('e1', 'x', 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'boom'
    })
  })

  it('B5b2a1 L: targetDestroyed with unknown targetId does not clear main dialog', async () => {
    const h = await setup()
    h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
    h.transport.emit('Target.targetDestroyed', { targetId: 'missing-target' })
    expect(h.session.hasOpenJavascriptDialog()).toBe(true)
  })

  it('B5b2a1 drag: refs use drag manager intercept/drag events, mouse up drops', async () => {
    const h = await setup()
    await h.page.scrollIntoView('e1', 5)
    h.armDrag({ items: [], dragOperationsMask: 1 })
    await h.page.drag('e1', 'e2', 5)
    expect(h.records.interceptDrags).toEqual([{ enabled: true }, { enabled: false }])
    expect(h.records.dragEvents.map((event) => event.type)).toEqual(['dragEnter', 'drop'])
    expect(
      h.input('Input.dispatchMouseEvent').some((params) => params.type === 'mouseReleased')
    ).toBe(false)
    expect(
      h.records.checkStates.some(
        (entry) => JSON.stringify(entry.states) === JSON.stringify(['visible', 'stable'])
      )
    ).toBe(true)
    expect(h.records.setup.map((call) => call.actionType)).toContain('drag')
  })

  it('B5b2a1 dragBetween: coordinates use steps=8 through DragManager; timeout<=0 sends zero CDP', async () => {
    const h = await setup()
    await h.page.scrollIntoView('e1', 5)
    h.armDrag({ items: [], dragOperationsMask: 1 })
    await h.page.dragBetween([10, 10], [100, 100], 5)
    const moves = h
      .input('Input.dispatchMouseEvent')
      .filter((params) => params.type === 'mouseMoved')
    expect(moves.length).toBe(2)
    expect(h.records.dragEvents.map((event) => event.type)).toEqual([
      'dragEnter',
      ...Array.from({ length: 7 }, () => 'dragOver'),
      'drop'
    ])
    expect(h.records.interceptDrags).toEqual([{ enabled: true }, { enabled: false }])

    const hZero = await setup()
    const before = hZero.transport.sent.length
    await expect(hZero.page.dragBetween([1, 1], [2, 2], 0)).rejects.toMatchObject({
      message: 'timed out'
    })
    expect(hZero.transport.sent.length).toBe(before)
  })

  it('B5b2a1 setInputFiles: retarget, local paths to DOM.setFileInputFiles, original errors', async () => {
    const h = await setup()
    await h.page.setInputFiles('e1', ['C:/tmp/a.txt', 'C:/tmp/b.txt'], 5)
    expect(h.records.setInputFiles).toEqual([
      { objectId: 'el:main:e1', files: ['C:/tmp/a.txt', 'C:/tmp/b.txt'] }
    ])

    const hNotInput = await setup()
    hNotInput.setInputBehavior(() => {
      throw new Error('Node is not an HTMLInputElement')
    })
    await expect(hNotInput.page.setInputFiles('e1', ['C:/x'], 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Node is not an HTMLInputElement'
    })
    const hDir = await setup()
    hDir.setInputBehavior(() => {
      throw new Error('[webkitdirectory] input requires passing a path to a directory')
    })
    await expect(hDir.page.setInputFiles('e1', ['C:/x'], 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: '[webkitdirectory] input requires passing a path to a directory'
    })
    const hMulti = await setup()
    hMulti.setInputBehavior(() => {
      throw new Error('Non-multiple file input can only accept single file')
    })
    await expect(hMulti.page.setInputFiles('e1', ['C:/a', 'C:/b'], 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Non-multiple file input can only accept single file'
    })
    const hDetached = await setup()
    hDetached.setCallFunctionOnHook((params) => {
      if (
        typeof params.functionDeclaration === 'string' &&
        params.functionDeclaration.startsWith('function(node, multiple')
      ) {
        hDetached.transport.emit('Page.frameDetached', { frameId: 'main', reason: 'remove' })
      }
      return undefined
    })
    await expect(hDetached.page.setInputFiles('e1', ['C:/x'], 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Cannot set input files to detached input element'
    })
    await expect(h.page.setInputFiles('e1', [], 5)).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'files must be a list of non-empty path strings'
    })
  })

  it('B5b2a1 chooseFiles: interception enabled at init, click chooser event -> same setInputFiles path', async () => {
    const h = await setup()
    expect(
      h.transport.sent.some((entry) => entry.method === 'Page.setInterceptFileChooserDialog')
    ).toBe(true)
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') {
        h.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
      }
      return {}
    })
    await h.page.chooseFiles('e1', ['C:/tmp/pick.txt'], 5)
    expect(h.records.setInputFiles).toEqual([
      { objectId: 'main-el:main:7000', files: ['C:/tmp/pick.txt'] }
    ])
  })

  it('B5b2a1 waitForText: Python escape oracle, selector shape, visible/gone and timeout', async () => {
    for (const sample of KT_ORACLE.escapes) {
      expect(escapeForTextSelectorPython(sample.input)).toBe(sample.escaped)
    }
    const text = KT_ORACLE.escapes[4].input
    expect(waitForTextSelector(text)).toBe(`internal:text=${KT_ORACLE.escapes[4].escaped} >> nth=0`)

    const h = await setup()
    await h.page.waitForText('Hello', { gone: false, timeout: 5 })
    expect(h.records.waitText).toEqual([
      { selector: waitForTextSelector('Hello'), state: 'visible' }
    ])

    const hGone = await setup()
    hGone.setWaitTextBehavior(() => ({ attached: false, visible: false, log: '' }))
    await hGone.page.waitForText('Bye', { gone: true, timeout: 5 })

    const hTimeout = await setup()
    hTimeout.setWaitTextBehavior(() => ({
      attached: true,
      visible: false,
      log: '  locator resolved to hidden <x>'
    }))
    const timed = hTimeout.page.waitForText('Hidden', { gone: false, timeout: 0.1 })
    await expectPlaywrightTimeout(timed, hTimeout, 100, 'timed out after 0.1 s')
  })

  it('B5b2a1 R1 H1: vm-executed drag listeners cover normal, prevented dragstart, and no dragstart', async () => {
    const normal = await setup()
    await normal.page.scrollIntoView('e1', 5)
    normal.armDrag({ items: [], dragOperationsMask: 1 })
    await normal.page.dragBetween([10, 10], [100, 100], 5)
    expect(normal.records.dragEvents.map((event) => event.type)).toEqual([
      'dragEnter',
      ...Array.from({ length: 7 }, () => 'dragOver'),
      'drop'
    ])
    expect(normal.input('Input.dispatchMouseEvent').some((p) => p.type === 'mouseReleased')).toBe(
      false
    )

    const cancelled = await setup()
    await cancelled.page.scrollIntoView('e1', 5)
    cancelled.armDrag({ startDrag: true, cancelled: true })
    await cancelled.page.dragBetween([10, 10], [100, 100], 5)
    expect(cancelled.records.dragEvents).toEqual([])
    expect(
      cancelled.input('Input.dispatchMouseEvent').some((p) => p.type === 'mouseReleased')
    ).toBe(true)

    const noDrag = await setup()
    await noDrag.page.scrollIntoView('e1', 5)
    noDrag.armDrag({ startDrag: false })
    await noDrag.page.dragBetween([10, 10], [100, 100], 5)
    expect(noDrag.records.dragEvents).toEqual([])
    expect(noDrag.input('Input.dispatchMouseEvent').some((p) => p.type === 'mouseReleased')).toBe(
      true
    )
  })

  it('B5b2a1 R1 M3: chooseFiles timeout uses Python float message', async () => {
    const h = await setup()
    const promise = h.page.chooseFiles('e1', ['C:/tmp/x.txt'], 5)
    const settled = promise.catch((reason: unknown) => reason)
    await h.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await h.clock.advance(5000)
    await h.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await h.clock.flush()
    const error = (await settled) as DriverError
    expect(error.message).toBe(KT_ORACLE.chooserTimeout5000.message)
    expect(error.detail).toBe(KT_ORACLE.chooserTimeout5000.detail)
  })

  it('B5b2a1 R1 H2: abort/timeout during intercepted move still sends cleanup and disable directly', async () => {
    const run = async (mode: 'abort' | 'timeout'): Promise<void> => {
      const h = await setup()
      await h.page.scrollIntoView('e1', 5)
      h.transport.on('Input.dispatchMouseEvent', (params) =>
        params.type === 'mouseMoved' && params.button === 'left' ? new Promise(() => {}) : {}
      )
      h.transport.on('Input.setInterceptDrags', (params) =>
        params.enabled === false ? new Promise(() => {}) : {}
      )
      h.transport.on('Runtime.callFunctionOn', (params) => {
        const declaration = String(params.functionDeclaration)
        if (declaration.startsWith('function() { return window.__cleanupDrag')) {
          return new Promise(() => {})
        }
        return { result: { type: 'boolean', value: true } }
      })
      const start = h.transport.sent.length
      const controller = new AbortController()
      const promise = h.page
        .dragBetween([10, 10], [100, 100], mode === 'abort' ? 5 : 0.1, {
          signal: controller.signal
        })
        .catch((error: unknown) => error)
      await h.clock.flush()
      await new Promise((resolve) => setImmediate(resolve))
      await h.clock.flush()
      let failureStart = h.clock.now()
      if (mode === 'abort') {
        failureStart = h.clock.now()
        controller.abort()
      } else {
        await h.clock.advance(100)
        failureStart = h.clock.now()
      }
      await h.clock.advance(5000)
      await h.clock.flush()
      await new Promise((resolve) => setImmediate(resolve))
      await h.clock.flush()
      await promise
      const sent = h.transport.sent.slice(start)
      const disableIndex = sent.findIndex(
        (entry) => entry.method === 'Input.setInterceptDrags' && entry.params.enabled === false
      )
      const cleanupIndex = sent.findIndex(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          String(entry.params.functionDeclaration).startsWith(
            'function() { return window.__cleanupDrag'
          )
      )
      expect(disableIndex).toBeGreaterThanOrEqual(0)
      expect(cleanupIndex).toBeGreaterThan(disableIndex)
      expect(h.clock.now() - failureStart).toBeLessThanOrEqual(5000)
    }
    await run('abort')
    await run('timeout')
  })

  it('B5b2a1 R1 H3: dragBetween ref success, display:none timeout with KT hint, box null', async () => {
    const ok = await setup()
    await ok.page.scrollIntoView('e1', 5)
    ok.armDrag({ items: [], dragOperationsMask: 1 })
    await ok.page.dragBetween('e1', 'e2', 5)
    expect(ok.records.dragEvents.map((event) => event.type)).toEqual([
      'dragEnter',
      ...Array.from({ length: 7 }, () => 'dragOver'),
      'drop'
    ])
    expect(
      ok.transport.sent.filter((entry) => entry.method === 'DOM.scrollIntoViewIfNeeded').length
    ).toBeGreaterThanOrEqual(2)

    const hidden = await setup()
    hidden.transport.on('DOM.scrollIntoViewIfNeeded', () => {
      throw new Error('Node does not have a layout object')
    })
    const hiddenPromise = hidden.page
      .dragBetween('e1', [1, 1], 0.5)
      .catch((error: unknown) => error as DriverError)
    await hidden.clock.flush()
    await hidden.clock.advance(500)
    await hidden.clock.flush()
    const hiddenError = (await hiddenPromise) as DriverError
    expect(hiddenError.message).toBe('timed out')
    expect(hiddenError.detail).toBe('')

    const noBox = await setup()
    noBox.transport.on('DOM.getBoxModel', () => ({ model: {} }))
    await expect(noBox.page.dragBetween('e1', [1, 1], 5)).rejects.toMatchObject({
      message: 'the element has no box on the page'
    })
  })

  it('B5b2a1 R1 M1: OOPIF session enables interception and its chooser event reaches chooseFiles', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    expect(
      h.transport.sent.some(
        (entry) =>
          entry.method === 'Page.setInterceptFileChooserDialog' &&
          entry.sessionId === 'S-oopif' &&
          entry.params.enabled === true
      )
    ).toBe(true)
    const ref = h.refForFrame('oopif-root')!
    const backend = h.backendFor(`el:oopif-root:${ref}`)!
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') {
        h.transport.emit(
          'Page.fileChooserOpened',
          { frameId: 'oopif-root', backendNodeId: backend },
          'S-oopif'
        )
      }
      return {}
    })
    await h.page.chooseFiles(ref, ['C:/tmp/oopif.txt'], 5)
    expect(h.records.setInputFiles).toEqual([
      {
        objectId: `main-el:oopif-root:${backend}`,
        files: ['C:/tmp/oopif.txt'],
        sessionId: 'S-oopif'
      }
    ])
  })

  it('B5b2a1 R1 M3: timeout=0 unlimited, close/crash text, missing objectId continues waiting', async () => {
    const unlimited = await setup()
    const promise = unlimited.page.chooseFiles('e1', ['C:/x'], 0)
    await unlimited.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await unlimited.clock.flush()
    await unlimited.clock.advance(100000)
    unlimited.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
    await unlimited.clock.advance(10)
    await promise
    expect(unlimited.records.setInputFiles).toHaveLength(1)

    const closed = await setup()
    const closedPromise = closed.page.chooseFiles('e1', ['C:/x'], 0).catch((e: unknown) => e)
    await closed.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    closed.session.dispose()
    await closed.clock.advance(10)
    await closed.clock.flush()
    expect(((await closedPromise) as DriverError).message).toBe(KT_ORACLE.pageClosed.message)

    const crashed = await setup()
    const crashedPromise = crashed.page.chooseFiles('e1', ['C:/x'], 0).catch((e: unknown) => e)
    await crashed.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    crashed.transport.emit('Inspector.targetCrashed', { targetId: 'main' })
    await crashed.clock.advance(10)
    await crashed.clock.flush()
    const crashErr = (await crashedPromise) as DriverError
    expect(crashErr.message).toBe(KT_ORACLE.pageCrashed.message)
    expect(crashErr.detail).toBe(KT_ORACLE.pageCrashed.detail)

    const retry = await setup()
    let resolveCount = 0
    retry.transport.on('DOM.resolveNode', () => {
      resolveCount += 1
      if (resolveCount === 1) return { object: {} }
      return { object: { objectId: 'main-el:main:7000' } }
    })
    retry.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') {
        retry.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
      }
      return {}
    })
    const retryPromise = retry.page.chooseFiles('e1', ['C:/x'], 5)
    await retry.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await retry.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    retry.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
    await retry.clock.advance(20)
    await retry.clock.flush()
    await retryPromise
    expect(retry.records.setInputFiles).toHaveLength(1)
  })

  it('B5b2a1 R1 M4: frame without utility world is skipped without waiting or creating a world', async () => {
    const h = await setup()
    const before = h.transport.sent.length
    h.armDrag({ items: [], dragOperationsMask: 1 })
    await h.page.dragBetween([10, 10], [100, 100], 5)
    expect(h.records.dragEvents).toEqual([])
    const after = h.transport.sent.slice(before)
    expect(
      after.some(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          /\.__cleanupDrag|\(function\(\) \{ let didStartDrag/.test(
            String(entry.params.functionDeclaration)
          )
      )
    ).toBe(false)
    expect(after.some((entry) => entry.method === 'Page.createIsolatedWorld')).toBe(false)
    expect(after.some((entry) => entry.method === 'Runtime.evaluate')).toBe(false)
  })

  it('B5b2a1 R1 LOW: throwing listener does not block later listeners/frame handling; Mouse.down updates buttons before dragging', async () => {
    const h = await setup()
    let called = false
    h.session.onEvent('Page.javascriptDialogOpening', () => {
      throw new Error('boom')
    })
    h.session.onEvent('Page.javascriptDialogOpening', () => {
      called = true
    })
    h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
    expect(called).toBe(true)
    expect(h.session.hasOpenJavascriptDialog()).toBe(true)

    const { BrowserMouse } = await import('./agentThreadBrowserCdpInput')
    const sent: Array<Record<string, unknown>> = []
    let dragging = false
    const keyboard = {
      modifiers: () => new Set<string>(),
      down: async () => {},
      up: async () => {},
      type: async () => {},
      insertText: async () => {}
    } as unknown as ConstructorParameters<typeof BrowserMouse>[0]
    const mouse = new BrowserMouse(keyboard)
    mouse.setDragManager({
      isDragging: () => dragging,
      interceptDragCausedByMove: async (_d, _x, _y, _b, _bt, _m, cb) => cb(),
      drop: async () => {}
    })
    const dispatch = async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, ...params })
      return {}
    }
    await mouse.move(1, 1, dispatch)
    dragging = true
    await mouse.down(dispatch)
    dragging = false
    await mouse.move(2, 2, dispatch)
    const moves = sent.filter((entry) => entry.type === 'mouseMoved')
    expect(moves[moves.length - 1]?.force).toBe(0.5)
  })

  it('B5b2a1 R2 H1: dragIntercepted wait settles on timeout, abort, and dispose', async () => {
    const run = async (mode: 'timeout' | 'abort' | 'dispose'): Promise<void> => {
      const h = await setup()
      await h.page.scrollIntoView('e1', 5)
      h.armDrag({ data: {}, suppressEvent: true })
      const controller = new AbortController()
      const promise = h.page
        .dragBetween([10, 10], [100, 100], mode === 'timeout' ? 0.1 : 5, {
          signal: controller.signal
        })
        .catch((error: unknown) => error)
      await h.clock.flush()
      await new Promise((resolve) => setImmediate(resolve))
      await h.clock.flush()
      await new Promise((resolve) => setImmediate(resolve))
      await h.clock.flush()
      if (mode === 'timeout') {
        await h.clock.advance(100)
        await h.clock.flush()
      } else if (mode === 'abort') {
        controller.abort()
        await h.clock.flush()
      } else {
        h.session.dispose()
        await h.clock.flush()
      }
      await new Promise((resolve) => setImmediate(resolve))
      await h.clock.flush()
      const settled = await Promise.race([
        promise,
        new Promise((resolve) => setTimeout(() => resolve('HANG'), 20))
      ])
      expect(settled).not.toBe('HANG')
    }
    await run('timeout')
    await run('abort')
    await run('dispose')
  })

  it('B5b2a1 R3 M3: aborted-message resolveNode error retries when caller not cancelled', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    let resolveCalls = 0
    h.transport.on('DOM.resolveNode', () => {
      resolveCalls += 1
      if (resolveCalls === 1) throw new Error('Request aborted by browser')
      return { object: { objectId: 'main-el:main:7000' } }
    })
    h.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') {
        h.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
      }
      return {}
    })
    const promise = h.page.chooseFiles('e1', ['C:/x'], 5)
    await h.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await h.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    h.transport.emit('Page.fileChooserOpened', { backendNodeId: 7000 })
    h.transport.emit('Page.fileChooserOpened', { frameId: 'main' })
    h.transport.emit('Page.fileChooserOpened', { frameId: 'unknown-frame', backendNodeId: 7000 })
    h.transport.emit('Target.targetCrashed', { targetId: 'oopif-root' }, 'S-oopif')
    await h.clock.advance(20)
    h.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
    await h.clock.advance(20)
    await h.clock.flush()
    await promise
    expect(h.records.setInputFiles).toHaveLength(1)
  })

  it('B5b2a1 R3 M4: isolated world drag works and evaluates on isolated objectId; main-world utility only is skipped', async () => {
    const h = await setup()
    await h.page.scrollIntoView('e1', 5)
    const before = h.transport.sent.length
    h.armDrag({ items: [], dragOperationsMask: 1 })
    await h.page.dragBetween([10, 10], [100, 100], 5)
    expect(h.records.dragEvents.map((event) => event.type)).toEqual([
      'dragEnter',
      ...Array.from({ length: 7 }, () => 'dragOver'),
      'drop'
    ])
    const evaluated = h.transport.sent
      .slice(before)
      .filter(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          /window\.__cleanupDrag/.test(String(entry.params.functionDeclaration ?? ''))
      )
    expect(evaluated.length).toBeGreaterThan(0)
    expect(evaluated.every((entry) => String(entry.params.objectId).startsWith('inst:main:'))).toBe(
      true
    )

    const mainOnly = await setup()
    await mainOnly.session.ensureUtilityScript('main')
    const beforeMain = mainOnly.transport.sent.length
    mainOnly.armDrag({ items: [], dragOperationsMask: 1 })
    await mainOnly.page.dragBetween([10, 10], [100, 100], 5)
    expect(mainOnly.records.dragEvents).toEqual([])
    expect(
      mainOnly.transport.sent
        .slice(beforeMain)
        .some((entry) =>
          /window\.__cleanupDrag/.test(String(entry.params.functionDeclaration ?? ''))
        )
    ).toBe(false)
  })

  it('B5b2a1 R3 crash: OOPIF Inspector.targetCrashed crashes page; root Target.targetCrashed does not', async () => {
    const oopif = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    const crashed = oopif.page.chooseFiles('e1', ['C:/x'], 5).catch((e: unknown) => e)
    await oopif.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await oopif.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await oopif.clock.flush()
    oopif.transport.emit('Inspector.targetCrashed', { targetId: 'oopif-root' }, 'S-oopif')
    await oopif.clock.advance(20)
    await oopif.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await oopif.clock.flush()
    const crashErr = (await crashed) as DriverError
    expect(crashErr.message).toBe(KT_ORACLE.pageCrashed.message)
    expect(crashErr.detail).toBe(KT_ORACLE.pageCrashed.detail)

    const root = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    root.transport.on('Input.dispatchMouseEvent', (params) => {
      if (params.type === 'mousePressed') {
        root.transport.emit('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 7000 })
      }
      return {}
    })
    const promise = root.page.chooseFiles('e1', ['C:/x'], 5)
    await root.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await root.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    root.transport.emit('Target.targetCrashed', { targetId: 'oopif-root' })
    await root.clock.advance(20)
    await root.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await root.clock.flush()
    await promise
    expect(root.records.setInputFiles).toHaveLength(1)
  })

  it('B5b2a1 R3 LOW: 100 deferred drag waits leave no dispose waiter or timer', async () => {
    const h = await setup()
    await h.page.scrollIntoView('e1', 5)
    for (let index = 0; index < 100; index += 1) {
      h.armDrag({ items: [], dragOperationsMask: 1, deferEvent: true })
      await h.page.dragBetween([10, 10], [100, 100], 5)
      expect((h.clock as unknown as { timers: unknown[] }).timers.length).toBe(0)
      expect((h.session as unknown as { disposeWaiters: Set<unknown> }).disposeWaiters.size).toBe(0)
    }
  })

  it('B5b2b step0: OOPIF destroying colliding context id keeps main isolated world and utility', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    await h.page.scrollIntoView('e1', 5)
    expect(h.session.existingIsolatedWorldRuntimeForFrame('main')).not.toBeNull()
    const isolatedId = (
      h.session as unknown as { framesMap: Map<string, { worldContextId: number }> }
    ).framesMap.get('main')!.worldContextId
    h.transport.emit(
      'Runtime.executionContextCreated',
      {
        context: {
          id: isolatedId,
          name: '',
          auxData: { frameId: 'oopif-root', isDefault: false }
        }
      },
      'S-oopif'
    )
    h.transport.emit(
      'Runtime.executionContextDestroyed',
      { executionContextId: isolatedId },
      'S-oopif'
    )
    expect(h.session.existingIsolatedWorldRuntimeForFrame('main')).not.toBeNull()
    h.armDrag({ items: [], dragOperationsMask: 1 })
    await h.page.dragBetween([10, 10], [100, 100], 5)
    expect(h.records.dragEvents.map((event) => event.type)).toEqual([
      'dragEnter',
      ...Array.from({ length: 7 }, () => 'dragOver'),
      'drop'
    ])

    await h.session.ensureUtilityScript('main')
    const mainDefault = h.session.defaultContextIdForFrame('main')
    expect(mainDefault).not.toBeNull()
    h.transport.emit(
      'Runtime.executionContextCreated',
      {
        context: {
          id: mainDefault,
          name: '',
          auxData: { frameId: 'oopif-root', isDefault: true }
        }
      },
      'S-oopif'
    )
    h.transport.emit(
      'Runtime.executionContextDestroyed',
      { executionContextId: mainDefault },
      'S-oopif'
    )
    expect(h.session.defaultContextIdForFrame('main')).toBe(mainDefault)
    const beforeEval = h.transport.sent.length
    await h.session.ensureUtilityScript('main')
    expect(
      h.transport.sent.slice(beforeEval).some((entry) => entry.method === 'Runtime.evaluate')
    ).toBe(false)
  })

  it('B5b2b dialog: accept/dismiss send Page.handleJavaScriptDialog on the dialog session', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    const dialogs: DialogDriver[] = []
    const off = h.page.onDialogOpened((dialog) => dialogs.push(dialog))
    h.transport.emit('Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Saved!',
      defaultPrompt: ''
    })
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0].kind).toBe('alert')
    expect(dialogs[0].message).toBe('Saved!')
    expect(dialogs[0].defaultValue).toBe('')
    await dialogs[0].accept()
    expect(h.transport.sent.at(-1)).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true }
    })
    expect(h.transport.sent.at(-1)?.params).not.toHaveProperty('promptText')
    await expect(dialogs[0].accept()).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Cannot accept dialog which is already handled!'
    })
    await expect(dialogs[0].dismiss()).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Cannot dismiss dialog which is already handled!'
    })

    h.transport.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' })
    await dialogs[1].accept('typed')
    expect(h.transport.sent.at(-1)).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true, promptText: 'typed' }
    })
    h.transport.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' })
    await dialogs[2].dismiss()
    expect(h.transport.sent.at(-1)).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: false }
    })

    h.transport.on('Page.handleJavaScriptDialog', () => ({}), 'S-oopif')
    h.transport.emit(
      'Page.javascriptDialogOpening',
      { type: 'confirm', message: 'OOPIF?' },
      'S-oopif'
    )
    await dialogs[3].accept()
    expect(h.transport.sent.at(-1)).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true },
      sessionId: 'S-oopif'
    })

    const beforePrompt = h.transport.sent.length
    h.transport.emit('Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Name?',
      defaultPrompt: 'x'
    })
    expect(dialogs[4].defaultValue).toBe('x')
    await expect(dialogs[4].accept('abc')).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'prompt() is not supported'
    })
    expect(h.transport.sent.length).toBe(beforePrompt)
    await dialogs[4].dismiss()
    expect(h.transport.sent.at(-1)).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: false }
    })
    await expect(dialogs[4].accept('x')).rejects.toMatchObject({
      detail: 'Cannot accept dialog which is already handled!'
    })
    off()
  })

  it('B5b2b dialog: CDP error when dialog already closed translates to DriverError', async () => {
    const h = await setup()
    const dialogs: DialogDriver[] = []
    h.page.onDialogOpened((dialog) => dialogs.push(dialog))
    h.transport.on('Page.handleJavaScriptDialog', () => {
      throw new Error('No dialog is showing')
    })
    h.transport.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' })
    await expect(dialogs[0].accept()).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'No dialog is showing'
    })
  })

  it('B5b2b D2: main session enables focus emulation at init; failure does not block start', async () => {
    const h = await setup()
    const focus = h.transport.sent.filter(
      (entry) => entry.method === 'Emulation.setFocusEmulationEnabled'
    )
    expect(focus).toHaveLength(1)
    expect(focus[0].params).toEqual({ enabled: true })
    expect(focus[0].sessionId).toBeUndefined()
    const failed = await setup({ focusEmulationFails: true })
    expect(failed.page.isClosed()).toBe(false)
    expect(
      failed.transport.sent.some((entry) => entry.method === 'Emulation.setFocusEmulationEnabled')
    ).toBe(true)
  })

  it('B5b2b D3/D4: bringToFront wait_for shell; close wait_for, port, closed state', async () => {
    let portCalls = 0
    let releasePort: (() => void) | undefined
    const h = await setup({
      closeTab: () => {
        portCalls += 1
        return new Promise<void>((resolve) => {
          releasePort = resolve
        })
      }
    })
    const before = h.transport.sent.length
    await h.page.bringToFront(5)
    expect(h.transport.sent.length).toBe(before)
    await expect(h.page.bringToFront(0)).rejects.toMatchObject({ message: 'timed out' })
    await expect(h.page.close(0)).rejects.toMatchObject({ message: 'timed out' })
    expect(portCalls).toBe(0)
    expect(h.page.isClosed()).toBe(false)

    const closing = h.page.close(5)
    await h.clock.flush()
    expect(portCalls).toBe(1)
    releasePort?.()
    await closing
    expect(h.page.isClosed()).toBe(true)
    await h.page.close(5)
    expect(portCalls).toBe(1)
    await expect(h.page.bringToFront(5)).rejects.toMatchObject({
      message: 'the tab was closed'
    })
    await expect(h.page.bringToFront(0)).rejects.toMatchObject({ message: 'timed out' })
    await expect(h.page.close(0)).rejects.toMatchObject({ message: 'timed out' })
  })

  it('B5b2b D4: close timeout reports timed out and pending calls fail with tab closed', async () => {
    let called = 0
    const h = await setup({
      closeTab: () => {
        called += 1
        return new Promise(() => {})
      }
    })
    const timed = h.page.close(0.1).catch((e: unknown) => e)
    await h.clock.flush()
    await h.clock.advance(100)
    await h.clock.flush()
    const timeoutErr = (await timed) as DriverError
    expect(timeoutErr.message).toBe('timed out')
    expect(called).toBe(1)
    expect(h.page.isClosed()).toBe(false)

    let release: (() => void) | undefined
    const h2 = await setup({
      closeTab: () => new Promise<void>((resolve) => (release = resolve))
    })
    h2.transport.on('Runtime.evaluate', () => new Promise(() => {}))
    const pending = h2.page.title(5).catch((e: unknown) => e)
    await h2.clock.flush()
    await h2.clock.advance(10)
    const closing = h2.page.close(5)
    await h2.clock.flush()
    release?.()
    await closing
    const pendingErr = (await pending) as DriverError
    expect(pendingErr.message).toBe('the tab was closed')
  })

  it('B5b2b R1: close rejects lifecycle/event waiters and closing-detach reports tab closed', async () => {
    let release: (() => void) | undefined
    const h = await setup({ closeTab: () => new Promise<void>((r) => (release = r)) })
    h.transport.on('Page.navigate', () => new Promise(() => {}))
    const nav = h.page.goto('https://x.test/', 5).catch((e: unknown) => e)
    await h.clock.flush()
    h.transport.on('Runtime.evaluate', () => new Promise(() => {}))
    const title = h.page.title(5).catch((e: unknown) => e)
    await h.clock.flush()
    const closing = h.page.close(5)
    await h.clock.flush()
    release?.()
    await closing
    expect(((await nav) as DriverError).message).toBe('the tab was closed')
    expect(((await title) as DriverError).message).toBe('the tab was closed')

    const h2 = await setup({ closeTab: () => new Promise<void>(() => {}) })
    const closing2 = h2.page.close(5).catch((e: unknown) => e)
    await h2.clock.flush()
    h2.transport.on('Runtime.evaluate', () => new Promise(() => {}))
    const pendingCall = h2.page.title(5).catch((e: unknown) => e)
    await h2.clock.flush()
    h2.session.dispose()
    const err = (await pendingCall) as DriverError
    expect(err.message).toBe('the tab was closed')
    expect(closing2).toBeDefined()
  })

  const installScreenshotRuntime = (
    h: Awaited<ReturnType<typeof setup>>,
    metrics: {
      innerWidth: number
      innerHeight: number
      scrollWidth: number
      scrollHeight: number
      dpr: number
      scrollX?: number
      scrollY?: number
    },
    hangCleanup = false
  ): void => {
    const state = {
      ...metrics,
      scrollX: metrics.scrollX ?? 0,
      scrollY: metrics.scrollY ?? 0
    }
    h.transport.on('Emulation.setDeviceMetricsOverride', (params) => {
      state.innerWidth = Number(params.width)
      state.innerHeight = Number(params.height)
      return {}
    })
    h.transport.on('Emulation.clearDeviceMetricsOverride', () => {
      state.innerWidth = metrics.innerWidth
      state.innerHeight = metrics.innerHeight
      return {}
    })
    h.setCallFunctionOnHook((params) => {
      const declaration = String(params.functionDeclaration)
      if (hangCleanup && declaration.includes('window.__pwCleanupScreenshot &&')) {
        return new Promise(() => {})
      }
      if (declaration.includes('window.scrollTo({')) {
        const args = params.arguments as Array<{ value?: unknown }> | undefined
        state.scrollX = Number(args?.[0]?.value ?? 0)
        state.scrollY = Number(args?.[1]?.value ?? 0)
        return { result: { type: 'undefined' } }
      }
      if (declaration.includes('scrollWidth: Math.max')) {
        return { result: { type: 'object', value: { ...state } } }
      }
      return undefined
    })
    h.transport.on('Runtime.evaluate', (params) => {
      const expression = String(params.expression)
      const scrollMatch = /^window\.scrollTo\((-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?)\)$/.exec(
        expression
      )
      if (scrollMatch !== null) {
        state.scrollX = Number(scrollMatch[1])
        state.scrollY = Number(scrollMatch[2])
        return { result: { type: 'undefined' } }
      }
      if (expression.includes('fonts.ready')) {
        return { result: { type: 'boolean', value: true } }
      }
      if (expression.includes('innerWidth')) {
        return { result: { type: 'object', value: { ...state } } }
      }
      if (expression.includes('window.scrollY')) {
        return { result: { type: 'object', value: [state.scrollX, state.scrollY] } }
      }
      if (expression.includes('scrollHeight')) {
        return { result: { type: 'number', value: state.scrollHeight } }
      }
      return { result: { type: 'undefined' } }
    })
  }

  it('B5b2b D1 screenshot: viewport png hides caret, waits fonts, resizes to CSS px, ignores quality', async () => {
    const calls = {
      captures: [] as Array<{ x: number; y: number; width: number; height: number }>,
      resizes: [] as Array<[number, number]>,
      pngs: 0,
      jpegs: 0
    }
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        calls.captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width * 2, height: rect.height * 2 }
      },
      imageCodec: {
        resize: (image, width, height) => {
          calls.resizes.push([width, height])
          return { bytes: image.bytes, width, height }
        },
        encodePng: () => {
          calls.pngs += 1
          return new Uint8Array([9])
        },
        encodeJpeg: () => {
          calls.jpegs += 1
          return new Uint8Array([8])
        }
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 2
    })
    const result = await h.page.screenshot({
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      quality: 42,
      timeout: 5
    })
    expect(Array.from(result)).toEqual([9])
    expect(calls.captures).toEqual([{ x: 0, y: 0, width: 400, height: 300 }])
    expect(calls.resizes).toEqual([[400, 300]])
    expect(calls.pngs).toBe(1)
    expect(calls.jpegs).toBe(0)
    expect(
      h.transport.sent.some(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          String(entry.params.functionDeclaration).includes('caret-color')
      )
    ).toBe(true)
    expect(
      h.transport.sent.some(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          String(entry.params.functionDeclaration).includes('__pwCleanupScreenshot')
      )
    ).toBe(true)
    expect(
      h.transport.sent.some(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          String(entry.params.functionDeclaration).includes('document.fonts')
      )
    ).toBe(true)
    expect(
      h.transport.sent.some((entry) => entry.method === 'Emulation.setDeviceMetricsOverride')
    ).toBe(false)
  })

  it('B5b2b D1 screenshot: jpeg defaults quality 80 and skips resize when already CSS size', async () => {
    const qualities: number[] = []
    let resizes = 0
    const h = await setup({
      viewportSize: { width: 120, height: 80 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([2]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, width, height) => {
          resizes += 1
          return { bytes: image.bytes, width, height }
        },
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: (_image, quality) => {
          qualities.push(quality)
          return new Uint8Array([8])
        }
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 120,
      innerHeight: 80,
      scrollWidth: 120,
      scrollHeight: 80,
      dpr: 1
    })
    const result = await h.page.screenshot({
      fullPage: false,
      maxHeight: 1000,
      imageType: 'jpeg',
      timeout: 5
    })
    expect(Array.from(result)).toEqual([8])
    expect(qualities).toEqual([80])
    expect(resizes).toBe(0)
  })

  it('B5b2b D1 screenshot: full_page over maxHeight overrides and clears; restores previous override', async () => {
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, width, height) => ({ bytes: image.bytes, width, height }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 500,
      scrollHeight: 2000,
      dpr: 1.5
    })
    await h.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 5 })
    const override = h.transport.sent.find(
      (entry) => entry.method === 'Emulation.setDeviceMetricsOverride'
    )
    expect(override?.params).toEqual({
      width: 400,
      height: 1000,
      deviceScaleFactor: 1.5,
      mobile: false
    })
    expect(
      h.transport.sent.some((entry) => entry.method === 'Emulation.clearDeviceMetricsOverride')
    ).toBe(true)
    const overrideIndex = h.transport.sent.indexOf(override!)
    const clearIndex = h.transport.sent.findIndex(
      (entry) => entry.method === 'Emulation.clearDeviceMetricsOverride'
    )
    expect(overrideIndex).toBeLessThan(clearIndex)

    const previous = { width: 800, height: 600, deviceScaleFactor: 1, mobile: false }
    const h2 = await setup({
      viewportSize: { width: 400, height: 300 },
      deviceMetricsOverride: previous,
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, width, height) => ({ bytes: image.bytes, width, height }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h2.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h2, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 500,
      scrollHeight: 2000,
      dpr: 1
    })
    await h2.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 5 })
    const overrideAfterRestore = h2.transport.sent
      .filter((entry) => entry.method === 'Emulation.setDeviceMetricsOverride')
      .at(-1)
    expect(overrideAfterRestore?.params).toEqual(previous)
    expect(h2.transport.sent.some((entry) => isScrollToCall(entry, 0, 0))).toBe(true)
  })

  it('B5b2b D1 screenshot: timeout table (Playwright ms vs wait_for scroll height)', async () => {
    let captureCalls = 0
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async () => {
        captureCalls += 1
        return new Promise(() => {})
      },
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2000,
      dpr: 1
    })
    const timed = h.page
      .screenshot({ fullPage: false, maxHeight: 1000, imageType: 'png', timeout: 0.1 })
      .catch((e: unknown) => e)
    await h.clock.flush()
    await h.clock.advance(100)
    await h.clock.flush()
    const error = (await timed) as DriverError
    expect(error.message).toBe('timed out after 0.1 s')
    expect(error.detail).toBe('Timeout 100ms exceeded.')
    expect(captureCalls).toBe(1)
    expect(
      h.transport.sent.some(
        (entry) =>
          entry.method === 'Runtime.callFunctionOn' &&
          String(entry.params.functionDeclaration).includes('__pwCleanupScreenshot')
      )
    ).toBe(true)

    const hZero = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async () => ({ bytes: new Uint8Array([1]), width: 400, height: 300 }),
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    installScreenshotRuntime(hZero, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2000,
      dpr: 1
    })
    await expect(
      hZero.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 0 })
    ).rejects.toMatchObject({ message: 'timed out' })
    expect(
      hZero.transport.sent.some((entry) => entry.method === 'Emulation.setDeviceMetricsOverride')
    ).toBe(false)
  })

  it('B5b2b D1 screenshot: caret hide and cleanup run on main and OOPIF frames', async () => {
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    await h.page.scrollIntoView(h.refForFrame('oopif-root')!, 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 1
    })
    await h.page.screenshot({ fullPage: false, maxHeight: 1000, imageType: 'png', timeout: 5 })
    const caret = h.transport.sent.filter(
      (entry) =>
        entry.method === 'Runtime.callFunctionOn' &&
        String(entry.params.functionDeclaration).includes('caret-color')
    )
    expect(caret.some((entry) => entry.sessionId === undefined)).toBe(true)
    expect(caret.some((entry) => entry.sessionId === 'S-oopif')).toBe(true)
    const cleanup = h.transport.sent.filter(
      (entry) =>
        entry.method === 'Runtime.callFunctionOn' &&
        String(entry.params.functionDeclaration).includes('__pwCleanupScreenshot')
    )
    expect(cleanup.some((entry) => entry.sessionId === undefined)).toBe(true)
    expect(cleanup.some((entry) => entry.sessionId === 'S-oopif')).toBe(true)
    const fonts = h.transport.sent.filter(
      (entry) =>
        entry.method === 'Runtime.callFunctionOn' &&
        String(entry.params.functionDeclaration).includes('document.fonts')
    )
    expect(fonts.some((entry) => entry.sessionId === undefined)).toBe(true)
    expect(fonts.some((entry) => entry.sessionId === 'S-oopif')).toBe(false)
  })

  it('B5b2b D1 _element_shot: small element uses locator screenshot path with bounding box', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width, height: rect.height }
      },
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 1
    })
    const result = await h.page.screenshot({
      ref: 'e1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(Array.from(result)).toEqual([9])
    expect(captures).toEqual([{ x: 0, y: 0, width: 100, height: 50 }])
    expect(h.transport.sent.some((entry) => entry.method === 'DOM.scrollIntoViewIfNeeded')).toBe(
      true
    )
  })

  it('B5b2b D1 _element_shot: tall element uses full_page clip with _SCROLL_JS and override', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const resizes: Array<[number, number]> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width * 2, height: rect.height * 2 }
      },
      imageCodec: {
        resize: (image, w, h) => {
          resizes.push([w, h])
          return { bytes: image.bytes, width: w, height: h }
        },
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    h.transport.on('DOM.getBoxModel', () => ({
      model: { border: [10, 20, 310, 20, 310, 2020, 10, 2020] }
    }))
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2500,
      dpr: 1,
      scrollX: 5,
      scrollY: 20
    })
    await h.page.screenshot({
      ref: 'e1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(captures).toEqual([{ x: 0, y: 0, width: 300, height: 1000 }])
    expect(resizes).toEqual([[300, 1000]])
    expect(
      h.transport.sent.some(
        (entry) =>
          entry.method === 'Runtime.evaluate' &&
          String(entry.params.expression).includes('window.scrollY')
      )
    ).toBe(true)
    const override = h.transport.sent.find(
      (entry) => entry.method === 'Emulation.setDeviceMetricsOverride'
    )
    expect(override?.params).toMatchObject({ width: 400, height: 1000 })
  })

  it('B5b2b D1 _element_shot: null box follows locator screenshot error path', async () => {
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 1
    })
    h.transport.on('DOM.getBoxModel', () => ({ model: {} }))
    await expect(
      h.page.screenshot({
        ref: 'e1',
        fullPage: false,
        maxHeight: 1000,
        imageType: 'png',
        timeout: 5
      })
    ).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'Node is either not visible or not an HTMLElement'
    })
  })

  it('B5b2b R4b: full_page clip at scrollY=500 captures document top and restores scroll last', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width, height: rect.height }
      },
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2000,
      dpr: 1,
      scrollX: 0,
      scrollY: 500
    })
    await h.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 5 })
    expect(captures).toEqual([{ x: 0, y: 0, width: 400, height: 1000 }])
    const sent = h.transport.sent
    const scrollTop = sent.findIndex((entry) => isScrollToCall(entry, 0, 0))
    expect(scrollTop).toBeGreaterThanOrEqual(0)
    const cleanupIndex = sent.findIndex(
      (entry) =>
        entry.method === 'Runtime.callFunctionOn' &&
        String(entry.params.functionDeclaration).includes('__pwCleanupScreenshot')
    )
    const clearIndex = sent.findIndex(
      (entry) => entry.method === 'Emulation.clearDeviceMetricsOverride'
    )
    const restoreIndex = sent.findIndex((entry) => isScrollToCall(entry, 0, 500))
    expect(cleanupIndex).toBeGreaterThanOrEqual(0)
    expect(clearIndex).toBeGreaterThan(cleanupIndex)
    expect(restoreIndex).toBeGreaterThan(clearIndex)
  })

  it('B5b2b R4b: tall element on scrolled page converts document rect to viewport rect and restores scroll', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width, height: rect.height }
      },
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    h.transport.on('DOM.getBoxModel', () => ({
      model: { border: [10, 20, 310, 20, 310, 2020, 10, 2020] }
    }))
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2500,
      dpr: 1,
      scrollX: 0,
      scrollY: 500
    })
    await h.page.screenshot({
      ref: 'e1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(captures).toEqual([{ x: 0, y: 0, width: 300, height: 1000 }])
    const sent = h.transport.sent
    const clearIndex = sent.findIndex(
      (entry) => entry.method === 'Emulation.clearDeviceMetricsOverride'
    )
    const restoreIndex = sent.findIndex((entry) => isScrollToCall(entry, 0, 500))
    expect(clearIndex).toBeGreaterThanOrEqual(0)
    expect(restoreIndex).toBeGreaterThan(clearIndex)
  })

  it('B5b2b: boundingBox sends DOM.getBoxModel to the owner frame session (OOPIF)', async () => {
    const h = await setup({ oopif: { frameId: 'oopif-root', url: 'https://oopif.test/' } })
    const ref = h.refForFrame('oopif-root')!
    const actions = (
      h.page as unknown as {
        actions: {
          boundingBox(
            ref: string,
            timeout: number,
            options: Record<string, unknown>
          ): Promise<{ x: number; y: number; width: number; height: number } | null>
        }
      }
    ).actions
    const box = await actions.boundingBox(ref, 5, {})
    expect(box).toEqual({ x: 50, y: 60, width: 100, height: 50 })
    const oopifCalls = h.records.boxModel.filter((entry) => entry.sessionId === 'S-oopif')
    expect(oopifCalls.length).toBeGreaterThan(0)
  })

  it('B5b2b R1: invisible element screenshot waits to timeout with KT hint', async () => {
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, w, h) => ({ bytes: image.bytes, width: w, height: h }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 1
    })
    h.setCheckBehavior(() => ({ missingState: 'visible' }))
    const promise = h.page
      .screenshot({ ref: 'e1', fullPage: false, maxHeight: 1000, imageType: 'png', timeout: 0.5 })
      .catch((e: unknown) => e)
    await h.clock.flush()
    await h.clock.advance(500)
    await h.clock.flush()
    const error = (await promise) as DriverError
    expect(error.message).toBe('timed out after 0.5 s: the element is not visible')
    expect(error.detail).toBe('Timeout 500ms exceeded.')
  })

  it('B5b2b R1: close timeout keeps closing until port resolves; port rejection clears it', async () => {
    let resolvePort: (() => void) | undefined
    const h = await setup({
      closeTab: () => new Promise<void>((resolve) => (resolvePort = resolve))
    })
    const timed = h.page.close(0.1).catch((e: unknown) => e)
    await h.clock.flush()
    await h.clock.advance(100)
    await h.clock.flush()
    expect(((await timed) as DriverError).message).toBe('timed out')
    expect(h.session.isClosing).toBe(true)
    resolvePort?.()
    await h.clock.flush()
    expect(h.page.isClosed()).toBe(true)
    expect(h.session.isClosing).toBe(false)

    let rejectPort: ((error: Error) => void) | undefined
    const h2 = await setup({
      closeTab: () => new Promise<void>((_resolve, reject) => (rejectPort = reject))
    })
    const timed2 = h2.page.close(0.1).catch((e: unknown) => e)
    await h2.clock.flush()
    await h2.clock.advance(100)
    await h2.clock.flush()
    expect(((await timed2) as DriverError).message).toBe('timed out')
    expect(h2.session.isClosing).toBe(true)
    rejectPort?.(new Error('host close failed'))
    await h2.clock.flush()
    expect(h2.session.isClosing).toBe(false)
    expect(h2.page.isClosed()).toBe(false)
    await expect(h2.page.bringToFront(5)).resolves.toBeUndefined()
  })

  it('B5b2b R2: direct markPageClosed without close maps pending calls to tab closed', async () => {
    const h = await setup()
    h.transport.on('Runtime.evaluate', () => new Promise(() => {}))
    const pending = h.page.title(5).catch((e: unknown) => e)
    await h.clock.flush()
    h.session.markPageClosed()
    const error = (await pending) as DriverError
    expect(error.message).toBe('the tab was closed')
  })

  it('B5b2b R2: overlapping closes share closing counter; abort keeps closing until port settles', async () => {
    const resolvers: Array<() => void> = []
    const rejecters: Array<(error: Error) => void> = []
    const h = await setup({
      closeTab: () =>
        new Promise<void>((resolve, reject) => {
          resolvers.push(resolve)
          rejecters.push(reject)
        })
    })
    const first = h.page.close(5).catch((e: unknown) => e)
    const second = h.page.close(5).catch((e: unknown) => e)
    await h.clock.flush()
    expect(resolvers.length).toBe(2)
    rejecters[0]?.(new Error('first close failed'))
    await h.clock.flush()
    expect(h.page.isClosed()).toBe(false)
    expect(h.session.isClosing).toBe(true)
    resolvers[1]?.()
    await h.clock.flush()
    await first
    await second
    expect(h.page.isClosed()).toBe(true)
    expect(h.session.isClosing).toBe(false)

    let releaseAbort: (() => void) | undefined
    const h2 = await setup({
      closeTab: () => new Promise<void>((resolve) => (releaseAbort = resolve))
    })
    const controller = new AbortController()
    const aborted = h2.page.close(5, { signal: controller.signal }).catch((e: unknown) => e)
    await h2.clock.flush()
    controller.abort()
    await h2.clock.flush()
    expect(((await aborted) as DriverError).message).toBe('the call was cancelled')
    expect(h2.session.isClosing).toBe(true)
    releaseAbort?.()
    await h2.clock.flush()
    expect(h2.page.isClosed()).toBe(true)
    expect(h2.session.isClosing).toBe(false)
  })

  it('B5b2b R1 coords: fractional box uses enclosingIntRect; int capture rect and CSS target size', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const resizes: Array<[number, number]> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return {
          bytes: new Uint8Array([1]),
          width: Math.round(rect.width * 1.5),
          height: Math.round(rect.height * 1.5)
        }
      },
      imageCodec: {
        resize: (image, w, hh) => {
          resizes.push([w, hh])
          return { bytes: image.bytes, width: w, height: hh }
        },
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    h.transport.on('DOM.getBoxModel', () => ({
      model: { border: [10.2, 20.4, 110.6, 20.4, 110.6, 70.8, 10.2, 70.8] }
    }))
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 1.5
    })
    await h.page.screenshot({
      ref: 'e1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(captures).toEqual([{ x: 10, y: 20, width: 101, height: 51 }])
    expect(resizes).toEqual([[101, 51]])
    for (const value of Object.values(captures[0])) expect(Number.isInteger(value)).toBe(true)
  })

  it('B5b2b R1 coords: wide viewport full_page clip trims to fullPageSize; override uses region size', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const h = await setup({
      viewportSize: { width: 800, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width, height: rect.height }
      },
      imageCodec: {
        resize: (image, w, hh) => ({ bytes: image.bytes, width: w, height: hh }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 800,
      innerHeight: 300,
      scrollWidth: 500,
      scrollHeight: 2000,
      dpr: 1
    })
    await h.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 5 })
    expect(captures).toEqual([{ x: 0, y: 0, width: 500, height: 1000 }])
    const override = h.transport.sent.find(
      (entry) => entry.method === 'Emulation.setDeviceMetricsOverride'
    )
    expect(override?.params).toMatchObject({ width: 800, height: 1000 })
  })

  it('B5b2b R1 coords: element above viewport and taller than viewport scrolls into view after override', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width, height: rect.height }
      },
      imageCodec: {
        resize: (image, w, hh) => ({ bytes: image.bytes, width: w, height: hh }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    h.transport.on('DOM.getBoxModel', () => ({
      model: { border: [10, -100, 310, -100, 310, 1900, 10, 1900] }
    }))
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2500,
      dpr: 1,
      scrollX: 0,
      scrollY: 300
    })
    await h.page.screenshot({
      ref: 'e1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(captures).toEqual([{ x: 0, y: 0, width: 300, height: 1000 }])
    const override = h.transport.sent.find(
      (entry) => entry.method === 'Emulation.setDeviceMetricsOverride'
    )
    expect(override?.params).toMatchObject({ height: 1000 })
  })

  it('B5b2b R1 coords: negative element x clamps capture rect and target without stretching', async () => {
    const captures: Array<{ x: number; y: number; width: number; height: number }> = []
    const resizes: Array<[number, number]> = []
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => {
        captures.push(rect)
        return { bytes: new Uint8Array([1]), width: rect.width, height: rect.height }
      },
      imageCodec: {
        resize: (image, w, hh) => {
          resizes.push([w, hh])
          return { bytes: image.bytes, width: w, height: hh }
        },
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    h.transport.on('DOM.getBoxModel', () => ({
      model: { border: [-20, 10, 80, 10, 80, 60, -20, 60] }
    }))
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      dpr: 1
    })
    await h.page.screenshot({
      ref: 'e1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(captures).toEqual([{ x: 0, y: 0, width: 80, height: 50 }])
    expect(resizes).toEqual([])
  })

  it('B5b2b R2: override not fully applied leaves area outside viewport and errors after scrollTo', async () => {
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, w, hh) => ({ bytes: image.bytes, width: w, height: hh }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2000,
      dpr: 1
    })
    h.transport.on('Emulation.setDeviceMetricsOverride', () => ({}))
    await expect(
      h.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 5 })
    ).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'the screenshot area could not be brought into view'
    })
  })

  it('B5b2b R1: screenshot creates main isolated world rather than falling back to main world', async () => {
    const h = await setup({
      viewportSize: { width: 200, height: 100 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, w, hh) => ({ bytes: image.bytes, width: w, height: hh }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    const before = h.transport.sent.length
    h.setCallFunctionOnHook((params) => {
      if (String(params.functionDeclaration).includes('scrollWidth: Math.max')) {
        return {
          result: {
            type: 'object',
            value: {
              innerWidth: 200,
              innerHeight: 100,
              scrollWidth: 200,
              scrollHeight: 100,
              dpr: 1,
              scrollX: 0,
              scrollY: 0
            }
          }
        }
      }
      return undefined
    })
    await h.page.screenshot({ fullPage: false, maxHeight: 1000, imageType: 'png', timeout: 5 })
    const after = h.transport.sent.slice(before)
    expect(after.some((entry) => entry.method === 'Page.createIsolatedWorld')).toBe(true)
    expect(
      after.some(
        (entry) =>
          entry.method === 'Runtime.evaluate' &&
          String(entry.params.expression).includes('innerWidth')
      )
    ).toBe(false)
  })

  it('B5b2b R2: invalid _SCROLL_JS result reports invalid scroll position', async () => {
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, w, hh) => ({ bytes: image.bytes, width: w, height: hh }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    h.transport.on('DOM.getBoxModel', () => ({
      model: { border: [10, 10, 310, 10, 310, 2010, 10, 2010] }
    }))
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 400,
      scrollHeight: 2500,
      dpr: 1
    })
    h.transport.on('Runtime.evaluate', (params) => {
      const expression = String(params.expression)
      if (expression.includes('window.scrollY')) return ['bad', null]
      if (expression.includes('scrollHeight')) return 2500
      return undefined
    })
    await expect(
      h.page.screenshot({
        ref: 'e1',
        fullPage: false,
        maxHeight: 1000,
        imageType: 'png',
        timeout: 5
      })
    ).rejects.toMatchObject({
      message: 'the call failed',
      detail: 'the page returned an invalid scroll position'
    })
  })

  const runRestoreScenario = async (mode: 'abort' | 'timeout'): Promise<void> => {
    let started = false
    const h = await setup({
      viewportSize: { width: 400, height: 300 },
      capturePage: async () => {
        started = true
        return new Promise(() => {})
      },
      imageCodec: {
        resize: (image, w, hh) => ({ bytes: image.bytes, width: w, height: hh }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(
      h,
      {
        innerWidth: 400,
        innerHeight: 300,
        scrollWidth: 400,
        scrollHeight: 2000,
        dpr: 1,
        scrollX: 0,
        scrollY: 500
      },
      true
    )
    const controller = new AbortController()
    const promise = h.page
      .screenshot({
        fullPage: true,
        maxHeight: 1000,
        imageType: 'png',
        timeout: mode === 'abort' ? 5 : 0.1,
        ...(mode === 'abort' ? { signal: controller.signal } : {})
      })
      .catch((e: unknown) => e)
    for (let i = 0; i < 20 && !started; i += 1) {
      await h.clock.flush()
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(started).toBe(true)
    if (mode === 'abort') {
      controller.abort()
      await h.clock.flush()
      await h.clock.advance(5000)
      await h.clock.flush()
    } else {
      await h.clock.advance(100)
      await h.clock.flush()
      await h.clock.advance(5000)
      await h.clock.flush()
    }
    await new Promise((resolve) => setImmediate(resolve))
    await h.clock.flush()
    await promise
    const sent = h.transport.sent
    const cleanup = sent.findIndex(
      (entry) =>
        entry.method === 'Runtime.callFunctionOn' &&
        String(entry.params.functionDeclaration).includes('__pwCleanupScreenshot')
    )
    const clear = sent.findIndex((entry) => entry.method === 'Emulation.clearDeviceMetricsOverride')
    const restore = sent.findIndex((entry) => isScrollToCall(entry, 0, 500))
    expect(cleanup).toBeGreaterThanOrEqual(0)
    expect(clear).toBeGreaterThan(cleanup)
    expect(restore).toBeGreaterThan(clear)
    expect(h.clock.now()).toBeLessThanOrEqual(5100)
  }

  it('B5b2b R1: abort during hanging capturePage restores caret, override, and scroll in order', async () => {
    await runRestoreScenario('abort')
  })

  it('B5b2b R1: timeout after override and scrollTo restores caret, override, and scroll in order', async () => {
    await runRestoreScenario('timeout')
  })

  type TypeCheckedActions = {
    typeCheckedBegin(
      ref: string,
      timeout: number,
      options?: { signal?: AbortSignal }
    ): Promise<{ token: string; frameUrl: string; remainingMs: number }>
    typeCheckedCommit(
      token: string,
      text: string,
      options?: { signal?: AbortSignal }
    ): Promise<string>
    typeCheckedAbort(token: string): Promise<string | undefined>
  }
  const typeCheckedActions = (h: Awaited<ReturnType<typeof setup>>): TypeCheckedActions =>
    (h.page as unknown as { actions: TypeCheckedActions }).actions

  it('B6b-1: typeCheckedBegin/Commit/Abort token once, unknown token, secret only at commit, moved', async () => {
    const h = await setup()
    const actions = typeCheckedActions(h)
    const begin = await actions.typeCheckedBegin('e1', 5)
    expect(begin.frameUrl).toBe('https://main.test/')
    expect(begin.remainingMs).toBeGreaterThan(0)
    expect(h.records.place).toEqual([])
    expect(JSON.stringify(h.transport.sent)).not.toContain('TOP-SECRET')
    const url = await actions.typeCheckedCommit(begin.token, 'TOP-SECRET')
    expect(url).toBe('https://main.test/')
    expect(h.records.place).toHaveLength(1)
    expect(h.records.place[0]?.text).toBe('TOP-SECRET')
    await expect(actions.typeCheckedCommit(begin.token, 'AGAIN')).rejects.toMatchObject({
      message: 'the call failed'
    })
    await expect(actions.typeCheckedCommit('unknown-token', 'X')).rejects.toMatchObject({
      message: 'the call failed'
    })
    await expect(actions.typeCheckedAbort('unknown-token')).resolves.toBeUndefined()

    const moved = await setup()
    moved.setPlaceBehavior(() => 'moved')
    const movedBegin = await typeCheckedActions(moved).typeCheckedBegin('e1', 5)
    await expect(
      typeCheckedActions(moved).typeCheckedCommit(movedBegin.token, 'SECRET')
    ).rejects.toMatchObject({ message: PLACE_FAILURES.moved })
  })

  it('B6b-1: typeCheckedAbort is idempotent and commit after expiry reports timed out and releases handle', async () => {
    const h = await setup()
    const actions = typeCheckedActions(h)
    const begin = await actions.typeCheckedBegin('e1', 5)
    await expect(actions.typeCheckedAbort(begin.token)).resolves.toBe('https://main.test/')
    await expect(actions.typeCheckedAbort(begin.token)).resolves.toBeUndefined()
    expect(
      h.records.releaseObject.some((p) => String(p.objectId).startsWith('main-el:main:'))
    ).toBe(true)

    const expired = await setup()
    const expiredActions = typeCheckedActions(expired)
    const expBegin = await expiredActions.typeCheckedBegin('e1', 0.05)
    const releaseBefore = expired.records.releaseObject.length
    await expired.clock.advance(50)
    expect(expired.records.releaseObject.length).toBeGreaterThan(releaseBefore)
    await expect(expiredActions.typeCheckedCommit(expBegin.token, 'SECRET')).rejects.toMatchObject({
      message: 'timed out'
    })
  })

  it('B6b-1: page close releases held typeChecked handle', async () => {
    const h = await setup({ closeTab: async () => undefined })
    const actions = typeCheckedActions(h)
    const begin = await actions.typeCheckedBegin('e1', 5)
    const releaseBefore = h.records.releaseObject.length
    await h.page.close(5)
    await h.clock.flush()
    expect(h.records.releaseObject.length).toBeGreaterThan(releaseBefore)
    await expect(actions.typeCheckedCommit(begin.token, 'SECRET')).rejects.toMatchObject({
      message: 'timed out'
    })
  })

  it('B6b-1 fix: aborting commit signal cancels in-flight PLACE and releases handle', async () => {
    const h = await setup()
    const actions = typeCheckedActions(h)
    const beginController = new AbortController()
    const begin = await actions.typeCheckedBegin('e1', 5, { signal: beginController.signal })
    let started = false
    h.setCallFunctionOnHook((params) => {
      if (String(params.functionDeclaration).includes('const textTypes = ["", "text"')) {
        started = true
        return new Promise(() => {})
      }
      return undefined
    })
    const commitController = new AbortController()
    const pending = actions
      .typeCheckedCommit(begin.token, 'SECRET', { signal: commitController.signal })
      .catch((error: unknown) => error)
    for (let i = 0; i < 20 && !started; i += 1) {
      await h.clock.flush()
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(started).toBe(true)
    const releaseBefore = h.records.releaseObject.length
    commitController.abort()
    await h.clock.flush()
    await new Promise((resolve) => setImmediate(resolve))
    await h.clock.flush()
    const error = (await pending) as DriverError
    expect(error.message).toBe('the call was cancelled')
    expect(h.records.releaseObject.length).toBeGreaterThan(releaseBefore)
  })

  it('B6b-1 fix: abort cancels the begin expiry sleep timer', async () => {
    const h = await setup()
    const actions = typeCheckedActions(h)
    const timerCount = (): number => {
      const value = Reflect.get(h.clock, 'timers')
      return Array.isArray(value) ? value.length : -1
    }
    const begin = await actions.typeCheckedBegin('e1', 5)
    expect(timerCount()).toBeGreaterThan(0)
    await actions.typeCheckedAbort(begin.token)
    expect(timerCount()).toBe(0)
  })
  it('B6b-1 R1: remainingMs is an integer (ceil) for fractional timeout', async () => {
    const h = await setup()
    const actions = typeCheckedActions(h)
    const begin = await actions.typeCheckedBegin('e1', 1.2345)
    expect(begin.remainingMs).toBe(1235)
    expect(Number.isInteger(begin.remainingMs)).toBe(true)
    await actions.typeCheckedAbort(begin.token)
  })

  it('B6b-1 R1: token tables bounded, expiry/close delete and remember reason', async () => {
    const tokenMap = (a: TypeCheckedActions): Map<string, unknown> =>
      Reflect.get(a, 'typeCheckedTokens') as Map<string, unknown>
    const expiredMap = (a: TypeCheckedActions): Map<string, string> =>
      Reflect.get(a, 'expiredTypeCheckedTokens') as Map<string, string>
    const h = await setup()
    const actions = typeCheckedActions(h)
    const b1 = await actions.typeCheckedBegin('e1', 0.05)
    await h.clock.advance(50)
    expect(tokenMap(actions).size).toBe(0)
    expect(expiredMap(actions).get(b1.token)).toBe('timed out')
    await expect(actions.typeCheckedCommit(b1.token, 'SECRET')).rejects.toMatchObject({
      message: 'timed out'
    })
    const closed = await setup({ closeTab: async () => undefined })
    const ca = typeCheckedActions(closed)
    const b2 = await ca.typeCheckedBegin('e1', 5)
    await closed.page.close(5)
    await closed.clock.flush()
    expect(tokenMap(ca).size).toBe(0)
    expect(expiredMap(ca).get(b2.token)).toBe('closed')
    await expect(ca.typeCheckedCommit(b2.token, 'SECRET')).rejects.toMatchObject({
      message: 'timed out'
    })
    for (let i = 0; i < 70; i += 1) {
      const b = await actions.typeCheckedBegin('e1', 0.01)
      await h.clock.advance(10)
      void b
    }
    expect(expiredMap(actions).size).toBeLessThanOrEqual(64)
    await expect(actions.typeCheckedCommit('never-known', 'X')).rejects.toMatchObject({
      message: 'the call failed'
    })
  })

  it('B6b-1 R1: aborted commit at expiry still sends Runtime.releaseObject (no signal)', async () => {
    const h = await setup()
    const actions = typeCheckedActions(h)
    const session = Reflect.get(actions, 'session') as {
      sleep: (...args: unknown[]) => unknown
      waitForEvent: (name: string, ...args: unknown[]) => unknown
    }
    session.sleep = () => new Promise(() => {})
    const originalWait = session.waitForEvent.bind(session)
    session.waitForEvent = (name: string, ...args: unknown[]) =>
      name === '__magicpot_typechecked_page_closed__'
        ? new Promise(() => {})
        : originalWait(name, ...args)
    const c = new AbortController()
    const begin = await actions.typeCheckedBegin('e1', 0.05, { signal: c.signal })
    c.abort()
    await h.clock.advance(50)
    const before = h.records.releaseObject.length
    await expect(
      actions.typeCheckedCommit(begin.token, 'SECRET', { signal: c.signal })
    ).rejects.toMatchObject({ message: 'timed out' })
    expect(h.records.releaseObject.length).toBeGreaterThan(before)
  })

  it('B6b-1 R1: commit takes token and clears timers immediately; begin allow/sync failures release', async () => {
    const timerCount = (h: Awaited<ReturnType<typeof setup>>): number => {
      const value = Reflect.get(h.clock, 'timers')
      return Array.isArray(value) ? value.length : -1
    }
    const h = await setup()
    const actions = typeCheckedActions(h)
    const begin = await actions.typeCheckedBegin('e1', 5)
    expect(timerCount(h)).toBeGreaterThan(0)
    await actions.typeCheckedCommit(begin.token, 'SECRET')
    expect(timerCount(h)).toBe(0)
    const tokenMap = (a: TypeCheckedActions): Map<string, unknown> =>
      Reflect.get(a, 'typeCheckedTokens') as Map<string, unknown>
    const hAllow = await setup()
    const actionsAllow = typeCheckedActions(hAllow)
    const releaseBefore = hAllow.records.releaseObject.length
    await expect(
      hAllow.page.typeChecked(
        'e1',
        'SECRET',
        () => {
          throw new Error('allow boom')
        },
        { timeout: 5 }
      )
    ).rejects.toThrow()
    expect(tokenMap(actionsAllow).size).toBe(0)
    expect(hAllow.records.releaseObject.length).toBeGreaterThan(releaseBefore)
    const hSync = await setup()
    const actionsSync = typeCheckedActions(hSync)
    const syncBefore = hSync.records.releaseObject.length
    const session = Reflect.get(actionsSync, 'session') as {
      waitForEvent: (...args: unknown[]) => unknown
    }
    const original = session.waitForEvent
    session.waitForEvent = () => {
      throw new Error('sync waitForEvent')
    }
    await expect(actionsSync.typeCheckedBegin('e1', 5)).rejects.toThrow()
    session.waitForEvent = original
    expect(tokenMap(actionsSync).size).toBe(0)
    expect(hSync.records.releaseObject.length).toBeGreaterThan(syncBefore)
  })
  it('B6b-2a screenshot restores the Chromium 7-field device metrics override', async () => {
    const previous = {
      mobile: false,
      width: 400,
      height: 300,
      screenWidth: 400,
      screenHeight: 300,
      deviceScaleFactor: 1,
      screenOrientation: { angle: 0, type: 'landscapePrimary' }
    }
    const h2 = await setup({
      viewportSize: { width: 400, height: 300 },
      deviceMetricsOverride: previous,
      capturePage: async (rect) => ({
        bytes: new Uint8Array([1]),
        width: rect.width,
        height: rect.height
      }),
      imageCodec: {
        resize: (image, width, height) => ({ bytes: image.bytes, width, height }),
        encodePng: () => new Uint8Array([9]),
        encodeJpeg: () => new Uint8Array([8])
      }
    })
    await h2.page.scrollIntoView('e1', 5)
    installScreenshotRuntime(h2, {
      innerWidth: 400,
      innerHeight: 300,
      scrollWidth: 500,
      scrollHeight: 2000,
      dpr: 1
    })
    await h2.page.screenshot({ fullPage: true, maxHeight: 1000, imageType: 'png', timeout: 5 })
    const overrideAfterRestore = h2.transport.sent
      .filter((entry) => entry.method === 'Emulation.setDeviceMetricsOverride')
      .at(-1)
    expect(overrideAfterRestore?.params).toEqual(previous)
  })
})
