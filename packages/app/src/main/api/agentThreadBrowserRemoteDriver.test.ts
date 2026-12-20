/* eslint-disable @typescript-eslint/no-empty-function -- Fake event sinks ignore events these tests do not observe. */
import { describe, expect, it } from 'vitest'
import { EgressRecord } from './agentThreadBrowserEgress'
import { WaitCancelledError } from './agentThreadBrowserPyAsync'
import type {
  DialogDriver,
  DownloadDriver,
  EventSink,
  LaunchedProcesses,
  PageDriver
} from './agentThreadBrowserProtocol'
import {
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  NotFileInputError,
  PageClosedError
} from './agentThreadBrowserErrors'
import {
  decodeDriverError,
  encodeDriverError,
  type BrowserRpcMethod,
  type BrowserRpcParams,
  type BrowserRpcResult,
  type DialogOpenedEvent,
  type DownloadStartedEvent
} from './agentThreadBrowserRpc'
import { PipeRpcError } from './agentThreadBrowserPipeCodec'
import type {
  BrowserPipeNotification,
  BrowserPipeRequestOptions,
  BrowserPipeResponse,
  BrowserPipeServerState
} from './agentThreadBrowserPipeServer'
import {
  createRemoteRpc,
  type RemoteRpc,
  type RemoteRpcCallOptions,
  type RemoteRpcCallResult,
  type RemoteRpcLogger,
  type RemoteRpcServer
} from './agentThreadBrowserRemoteRpc'
import {
  RemoteBrowserDriver,
  RemoteDialogDriver,
  RemoteDownloadDriver,
  RemotePageDriver,
  type ProxyRecordSource,
  type RemoteLaunchedProcess
} from './agentThreadBrowserRemoteDriver'

type FakeCall = {
  method: string
  params: unknown
  options: RemoteRpcCallOptions | undefined
}

const makeFakeRpc = () => {
  const calls: FakeCall[] = []
  const responses: { [M in BrowserRpcMethod]?: BrowserRpcResult[M] } = {}
  const bodies: { [M in BrowserRpcMethod]?: Buffer } = {}
  const methodFailures = new Map<BrowserRpcMethod, unknown>()
  let failure: unknown
  let hasFailure = false
  let onCall:
    | ((
        method: BrowserRpcMethod,
        params: unknown,
        options: RemoteRpcCallOptions | undefined
      ) => void)
    | null = null

  const setResponse = <M extends BrowserRpcMethod>(method: M, value: BrowserRpcResult[M]): void => {
    responses[method] = value
  }
  const failNext = (error: unknown): void => {
    failure = error
    hasFailure = true
  }
  const setBody = <M extends BrowserRpcMethod>(method: M, body: Buffer): void => {
    bodies[method] = body
  }
  const failFor = (method: BrowserRpcMethod, error: unknown): void => {
    methodFailures.set(method, error)
  }
  let failProtocolCount = 0
  const setOnCall = (
    fn: (
      method: BrowserRpcMethod,
      params: unknown,
      options: RemoteRpcCallOptions | undefined
    ) => void
  ): void => {
    onCall = fn
  }

  const call: RemoteRpc['call'] = async <M extends BrowserRpcMethod>(
    method: M,
    params: BrowserRpcParams[M],
    options?: RemoteRpcCallOptions
  ): Promise<RemoteRpcCallResult<M>> => {
    calls.push({ method, params, options })
    if (onCall !== null) onCall(method, params, options)
    if (hasFailure) {
      hasFailure = false
      const error = failure
      failure = undefined
      throw error
    }
    if (methodFailures.has(method)) {
      const error = methodFailures.get(method)
      methodFailures.delete(method)
      throw error
    }
    const value = responses[method]
    if (value === undefined) throw new Error(`missing fake response for ${method}`)
    return { value, body: bodies[method] ?? Buffer.alloc(0) }
  }

  const rpc: RemoteRpc = {
    call,
    beginClosing: () => undefined,
    failProtocol: () => {
      failProtocolCount += 1
      return new DriverDisconnectedError('the browser closed unexpectedly')
    }
  }
  return {
    rpc,
    calls,
    setResponse,
    setBody,
    failNext,
    failFor,
    setOnCall,
    failProtocolCalls: () => failProtocolCount
  }
}

const makeRecords = (initial: readonly EgressRecord[] = []) => {
  const records: EgressRecord[] = [...initial]
  const calls: Array<{ kind: 'mark' | 'since'; mark?: number }> = []
  const source: ProxyRecordSource = {
    mark: () => {
      calls.push({ kind: 'mark' })
      return records.length
    },
    since: (mark: number) => {
      calls.push({ kind: 'since', mark })
      return records.slice(mark)
    }
  }
  return {
    source,
    calls,
    append: (record: EgressRecord): void => {
      records.push(record)
    }
  }
}

class FakeRpcPipeServer implements RemoteRpcServer {
  stateValue: BrowserPipeServerState = 'ready'
  readonly requests: Array<{
    method: string
    params: unknown
    options: BrowserPipeRequestOptions | undefined
  }> = []
  closeCalls = 0
  notificationListener: ((notification: BrowserPipeNotification) => void) | null = null
  terminationListener: ((failure: PipeRpcError) => void) | null = null
  handler: (method: string, params: unknown) => BrowserPipeResponse | Promise<BrowserPipeResponse> =
    () => ({
      result: { ok: true, value: {} },
      body: Buffer.alloc(0)
    })

  get state(): BrowserPipeServerState {
    return this.stateValue
  }

  request(
    method: string,
    params?: unknown,
    options?: BrowserPipeRequestOptions
  ): Promise<BrowserPipeResponse> {
    this.requests.push({ method, params, options })
    return Promise.resolve(this.handler(method, params))
  }

  onNotification(listener: (notification: BrowserPipeNotification) => void): () => void {
    this.notificationListener = listener
    return () => {
      if (this.notificationListener === listener) this.notificationListener = null
    }
  }

  onTerminated(listener: (failure: PipeRpcError) => void): () => void {
    this.terminationListener = listener
    return () => {
      if (this.terminationListener === listener) this.terminationListener = null
    }
  }

  emitNotification(notification: BrowserPipeNotification): void {
    this.notificationListener?.(notification)
  }

  emitTerminated(failure: PipeRpcError): void {
    this.terminationListener?.(failure)
  }

  close(): void {
    this.closeCalls += 1
    this.stateValue = 'closed'
  }
}

type SinkRecord =
  | { kind: 'pageOpened'; page: PageDriver }
  | { kind: 'pageClosed'; page: PageDriver }
  | { kind: 'dialogOpened'; page: PageDriver; dialog: DialogDriver }
  | { kind: 'downloadStarted'; page: PageDriver; download: DownloadDriver }
  | { kind: 'navigationStarted'; page: PageDriver; url?: string | null }
  | { kind: 'windowOpening'; page: PageDriver }
  | { kind: 'popupOpened'; opener: PageDriver; page: PageDriver }
  | { kind: 'disconnected' }

class RecordingSink implements EventSink {
  readonly events: SinkRecord[] = []
  throwOnPageOpened = false
  pageClosedHook: ((page: PageDriver) => void) | null = null

  launchStarted(_processes: LaunchedProcesses): void {}

  pageOpened(page: PageDriver): void {
    this.events.push({ kind: 'pageOpened', page })
    if (this.throwOnPageOpened) throw new Error('sink pageOpened boom')
  }

  pageClosed(page: PageDriver): void {
    this.events.push({ kind: 'pageClosed', page })
    if (this.pageClosedHook !== null) this.pageClosedHook(page)
  }

  dialogOpened(page: PageDriver, dialog: DialogDriver): void {
    this.events.push({ kind: 'dialogOpened', page, dialog })
  }

  downloadStarted(page: PageDriver, download: DownloadDriver): void {
    this.events.push({ kind: 'downloadStarted', page, download })
  }

  navigationStarted(page: PageDriver, url?: string | null): void {
    this.events.push({ kind: 'navigationStarted', page, url })
  }

  windowOpening(page: PageDriver): void {
    this.events.push({ kind: 'windowOpening', page })
  }

  popupOpened(opener: PageDriver, page: PageDriver): void {
    this.events.push({ kind: 'popupOpened', opener, page })
  }

  disconnected(): void {
    this.events.push({ kind: 'disconnected' })
  }
}

class LiveOnlySink implements EventSink {
  live = true
  readonly pageClosedPages: PageDriver[] = []
  disconnectedCalls = 0

  launchStarted(_processes: LaunchedProcesses): void {}
  pageOpened(_page: PageDriver): void {}
  pageClosed(page: PageDriver): void {
    if (this.live) this.pageClosedPages.push(page)
  }
  dialogOpened(_page: PageDriver, _dialog: DialogDriver): void {}
  downloadStarted(_page: PageDriver, _download: DownloadDriver): void {}
  navigationStarted(_page: PageDriver, _url?: string | null): void {}
  windowOpening(_page: PageDriver): void {}
  popupOpened(_opener: PageDriver, _page: PageDriver): void {}
  disconnected(): void {
    if (this.live) this.disconnectedCalls += 1
  }
}

const makeBrowserDriver = () => {
  const server = new FakeRpcPipeServer()
  const sink = new RecordingSink()
  const records = makeRecords()
  let processCloseCalls = 0
  let processCloseError: Error | null = null
  let closeImpl: (() => Promise<unknown>) | null = null
  let killCalls = 0
  let killImpl: (() => Promise<void>) | null = null
  let exitedValue = true
  const processes: RemoteLaunchedProcess = {
    exited: () => exitedValue,
    kill: () => {
      killCalls += 1
      if (killImpl !== null) return killImpl()
      return Promise.resolve()
    },
    close: () => {
      processCloseCalls += 1
      if (processCloseError !== null) return Promise.reject(processCloseError)
      if (closeImpl !== null) return closeImpl()
      return Promise.resolve()
    }
  }
  const warnings: string[] = []
  const logger: RemoteRpcLogger = {
    debug: () => undefined,
    warning: (message: string, ..._rest: unknown[]) => {
      warnings.push(message)
    }
  }
  const driver = new RemoteBrowserDriver({
    server,
    sink,
    records: records.source,
    processes,
    logger
  })
  return {
    server,
    sink,
    records,
    driver,
    warnings,
    processCloseCalls: () => processCloseCalls,
    setProcessCloseError: (error: Error | null) => {
      processCloseError = error
    },
    setCloseImpl: (impl: (() => Promise<unknown>) | null) => {
      closeImpl = impl
    },
    killCalls: () => killCalls,
    setKillImpl: (impl: (() => Promise<void>) | null) => {
      killImpl = impl
    },
    setExited: (value: boolean) => {
      exitedValue = value
    }
  }
}

describe('B6b-3-2a RemotePageDriver navigation methods', () => {
  it('sends the right method, params, signal and timeoutS for all five methods', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const controller = new AbortController()
    const signal = controller.signal
    fake.setResponse('page.title', { title: 'T' })
    fake.setResponse('page.goto', { url: 'https://a.test/', status: 200 })
    fake.setResponse('page.history', null)
    fake.setResponse('page.waitForLoad', {})
    fake.setResponse('page.snapshot', { snapshot: 'S' })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })

    expect(await driver.title(4, { signal })).toBe('T')
    const goto = await driver.goto('https://a.test/', 5, { signal })
    expect(goto.url).toBe('https://a.test/')
    expect(await driver.history('back', 6, { signal })).toBeNull()
    await driver.waitForLoad(7, { signal })
    expect(await driver.snapshot(8, undefined, { signal })).toBe('S')
    expect(await driver.snapshot(9, true, { signal })).toBe('S')

    expect(fake.calls.map((call) => call.method)).toEqual([
      'page.title',
      'page.goto',
      'page.history',
      'page.waitForLoad',
      'page.snapshot',
      'page.snapshot'
    ])
    expect(fake.calls[0]?.params).toEqual({ pageId: 'p1', timeout: 4 })
    expect(fake.calls[0]?.options).toEqual({ signal, timeoutS: 4 })
    expect(fake.calls[1]?.params).toEqual({
      pageId: 'p1',
      url: 'https://a.test/',
      timeout: 5
    })
    expect(fake.calls[1]?.options).toEqual({ signal, timeoutS: 5 })
    expect(fake.calls[2]?.params).toEqual({
      pageId: 'p1',
      step: 'back',
      timeout: 6
    })
    expect(fake.calls[2]?.options).toEqual({ signal, timeoutS: 6 })
    expect(fake.calls[3]?.params).toEqual({ pageId: 'p1', timeout: 7 })
    expect(fake.calls[3]?.options).toEqual({ signal, timeoutS: 7 })
    expect(fake.calls[4]?.params).toEqual({ pageId: 'p1', timeout: 8 })
    expect(fake.calls[4]?.options).toEqual({ signal, timeoutS: 8 })
    expect(fake.calls[5]?.params).toEqual({ pageId: 'p1', boxes: true, timeout: 9 })
    expect(fake.calls[5]?.options).toEqual({ signal, timeoutS: 9 })
  })

  it('goto success constructs NavResponse from fields and updates url', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.goto', {
      url: 'https://final.test/x',
      status: 403,
      blocked: 'spoofed-rpc-blocked',
      download: false
    })
    fake.setOnCall(() => {
      rec.append(new EgressRecord('final.test', 443, 'GET', true, 'blocked_host'))
    })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const result = await driver.goto('https://start.test/', 5)
    expect(result).toEqual({
      url: 'https://final.test/x',
      status: 403,
      blocked: 'blocked_host',
      download: false
    })
    expect(driver.url).toBe('https://final.test/x')
    expect(rec.calls).toEqual([{ kind: 'mark' }, { kind: 'since', mark: 0 }])
  })

  it('history null keeps url unchanged, and history non-null constructs NavResponse', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.history', null)
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    expect(await driver.history('back', 5)).toBeNull()
    expect(driver.url).toBe('https://start.test/')
    expect(rec.calls).toEqual([{ kind: 'mark' }, { kind: 'since', mark: 0 }])

    fake.setResponse('page.history', {
      url: 'https://history.test/page',
      status: 403,
      download: false
    })
    fake.setOnCall(() => {
      rec.append(new EgressRecord('history.test', 443, 'GET', true, 'blocked_host'))
    })
    const forward = await driver.history('forward', 6)
    expect(forward).toEqual({
      url: 'https://history.test/page',
      status: 403,
      blocked: 'blocked_host',
      download: false
    })
    expect(driver.url).toBe('https://history.test/page')
  })

  const blockedCases: Array<{
    name: string
    initial: readonly EgressRecord[]
    during: readonly EgressRecord[]
    target: string
    status: number | null
    download?: boolean
    expected: string | null
  }> = [
    {
      name: 'ignores records from before mark',
      initial: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      during: [],
      target: 'http://example.test/a',
      status: 403,
      expected: null
    },
    {
      name: 'takes the last matching record for the same endpoint',
      initial: [],
      during: [
        new EgressRecord('example.test', 80, 'GET', false, 'ok'),
        new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')
      ],
      target: 'http://example.test/a',
      status: 403,
      expected: 'blocked_host'
    },
    {
      name: 'returns a policy blocked code on 403',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      target: 'http://example.test/a',
      status: 403,
      expected: 'blocked_host'
    },
    {
      name: 'returns upstream on 502',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', false, 'upstream')],
      target: 'http://example.test/a',
      status: 502,
      expected: 'upstream'
    },
    {
      name: 'returns resolve_failed on 502',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', false, 'resolve_failed')],
      target: 'http://example.test/a',
      status: 502,
      expected: 'resolve_failed'
    },
    {
      name: 'returns null when the last record is allowed',
      initial: [],
      during: [
        new EgressRecord('example.test', 80, 'GET', true, 'blocked_host'),
        new EgressRecord('example.test', 80, 'GET', false, 'ok')
      ],
      target: 'http://example.test/a',
      status: 403,
      expected: null
    },
    {
      name: 'ignores records for another endpoint',
      initial: [],
      during: [new EgressRecord('other.test', 80, 'GET', true, 'blocked_host')],
      target: 'http://example.test/a',
      status: 403,
      expected: null
    },
    {
      name: 'matches the default http port 80',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      target: 'http://example.test/a',
      status: 403,
      expected: 'blocked_host'
    },
    {
      name: 'matches the default https port 443',
      initial: [],
      during: [new EgressRecord('example.test', 443, 'GET', true, 'blocked_host')],
      target: 'https://example.test/a',
      status: 403,
      expected: 'blocked_host'
    },
    {
      name: 'returns null when the final url has no endpoint',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      target: 'about:blank',
      status: 403,
      expected: null
    },
    {
      name: 'returns null for status 200 with a blocked record',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      target: 'http://example.test/a',
      status: 200,
      expected: null
    },
    {
      name: 'returns null for status 200 with upstream',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', false, 'upstream')],
      target: 'http://example.test/a',
      status: 200,
      expected: null
    },
    {
      name: 'returns null for status 403 with upstream',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', false, 'upstream')],
      target: 'http://example.test/a',
      status: 403,
      expected: null
    },
    {
      name: 'returns credentials on 400',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'credentials')],
      target: 'http://example.test/a',
      status: 400,
      expected: 'credentials'
    },
    {
      name: 'returns null when download is true',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      target: 'http://example.test/a',
      status: 403,
      download: true,
      expected: null
    },
    {
      name: 'returns null when status is null',
      initial: [],
      during: [new EgressRecord('example.test', 80, 'GET', true, 'blocked_host')],
      target: 'http://example.test/a',
      status: null,
      expected: null
    }
  ]
  it.each(blockedCases)(
    'blocked derivation: $name',
    async ({ initial, during, target, status, download, expected }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords(initial)
      fake.setResponse('page.goto', {
        url: target,
        status,
        ...(download === true ? { download: true } : {})
      })
      fake.setOnCall(() => {
        for (const record of during) rec.append(record)
      })
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'about:blank',
        records: rec.source
      })
      const result = await driver.goto('https://start.test/', 5)
      expect(result.blocked).toBe(expected)
      expect(rec.calls).toHaveLength(2)
      expect(rec.calls[0]).toEqual({ kind: 'mark' })
      expect(rec.calls[1]?.kind).toBe('since')
    }
  )

  it('rethrows RPC errors unchanged and does not call since', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const error = new DriverError('boom')
    fake.failNext(error)
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    await expect(driver.goto('https://a.test/', 5)).rejects.toBe(error)
    expect(rec.calls).toEqual([{ kind: 'mark' }])
    expect(driver.url).toBe('https://start.test/')
  })

  it('applyUrl and markClosed change local state', () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    expect(driver.url).toBe('https://start.test/')
    expect(driver.isClosed()).toBe(false)
    driver.applyUrl('https://changed.test/')
    expect(driver.url).toBe('https://changed.test/')
    driver.markClosed()
    expect(driver.isClosed()).toBe(true)
  })
  it('sends probe, frameViews, refCount, evaluate and content params/options correctly', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const controller = new AbortController()
    const signal = controller.signal
    fake.setResponse('page.probe', { results: [1, 'a'], failed: 2 })
    fake.setResponse('page.frameViews', {
      e1: { url: 'https://frame.test/', doc: 42 }
    })
    fake.setResponse('page.refCount', { count: 7 })
    fake.setResponse('page.evaluate', { v: 'ok' })
    fake.setResponse('page.content', {
      html: '<p>x</p>',
      text: 'x',
      htmlChars: 8,
      textChars: 1,
      passwords: ['pw']
    })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })

    expect(await driver.probe('() => 1', 5, { signal })).toEqual({ results: [1, 'a'], failed: 2 })
    const views = await driver.frameViews(['e1', 'e2'], 6, { signal })
    expect(views).toEqual({ e1: { url: 'https://frame.test/', doc: 42 } })
    expect(Object.keys(views)).toEqual(['e1'])
    expect(await driver.refCount('e1', 7, { signal })).toBe(7)
    expect(await driver.evaluate('() => 1', { a: 1 }, { ref: null, timeout: 8, signal })).toBe('ok')
    expect(await driver.content(100, 9, { signal })).toEqual({
      html: '<p>x</p>',
      text: 'x',
      htmlChars: 8,
      textChars: 1,
      passwords: ['pw']
    })
    expect(fake.calls.map((call) => call.method)).toEqual([
      'page.probe',
      'page.frameViews',
      'page.refCount',
      'page.evaluate',
      'page.content'
    ])
    expect(fake.calls[0]?.params).toEqual({ pageId: 'p1', script: '() => 1', timeout: 5 })
    expect(fake.calls[0]?.options).toEqual({ signal, timeoutS: 5 })
    expect(fake.calls[1]?.params).toEqual({
      pageId: 'p1',
      refs: ['e1', 'e2'],
      timeout: 6
    })
    expect(fake.calls[1]?.options).toEqual({ signal, timeoutS: 6 })
    expect(fake.calls[2]?.params).toEqual({ pageId: 'p1', ref: 'e1', timeout: 7 })
    expect(fake.calls[2]?.options).toEqual({ signal, timeoutS: 7 })
    expect(fake.calls[3]?.params).toEqual({
      pageId: 'p1',
      expression: '() => 1',
      arg: { a: 1 },
      timeout: 8
    })
    expect(fake.calls[3]?.options).toEqual({ signal, timeoutS: 8 })
    expect(fake.calls[4]?.params).toEqual({ pageId: 'p1', maxChars: 100, timeout: 9 })
    expect(fake.calls[4]?.options).toEqual({ signal, timeoutS: 9 })
  })

  it('evaluate omits ref when undefined/null and includes string ref', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.evaluate', { v: 'ok' })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    await driver.evaluate('expr', null, { timeout: 1 })
    await driver.evaluate('expr', null, { ref: null, timeout: 2 })
    await driver.evaluate('expr', null, { ref: 'e1', timeout: 3 })
    expect(fake.calls[0]?.params).toEqual({
      pageId: 'p1',
      expression: 'expr',
      arg: null,
      timeout: 1
    })
    expect(fake.calls[1]?.params).toEqual({
      pageId: 'p1',
      expression: 'expr',
      arg: null,
      timeout: 2
    })
    expect(fake.calls[2]?.params).toEqual({
      pageId: 'p1',
      expression: 'expr',
      arg: null,
      ref: 'e1',
      timeout: 3
    })
  })

  const circular: { self?: unknown } = {}
  circular.self = circular
  const invalidArgs: unknown[] = [
    1n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    undefined,
    () => undefined,
    Symbol('s'),
    new Date(),
    new Map([['a', 1]]),
    circular
  ]
  it.each(invalidArgs)('evaluate rejects invalid arg %# without sending a request', async (arg) => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.evaluate', { v: 'ok' })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    await expect(driver.evaluate('expr', arg, { timeout: 1 })).rejects.toMatchObject({
      name: 'DriverError',
      message: 'the call failed'
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('evaluate sends valid null, number array and nested plain object unchanged', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.evaluate', { v: 'ok' })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const validArgs: unknown[] = [null, [1, 2], { a: 1, b: [true, 'x', { c: null }] }]
    for (const arg of validArgs) {
      await driver.evaluate('expr', arg, { timeout: 3 })
      expect(fake.calls[fake.calls.length - 1]?.params).toEqual({
        pageId: 'p1',
        expression: 'expr',
        arg,
        timeout: 3
      })
    }
  })

  const deepValue = (() => {
    let value: unknown = 0
    for (let index = 0; index < 70; index += 1) value = [value]
    return value
  })()
  const overlimitCases: Array<{ name: string; value: unknown; detail: string }> = [
    {
      name: 'depth',
      value: deepValue,
      detail: 'invalid serialized value: too deeply nested'
    },
    {
      name: 'nodes',
      value: new Array(20_001).fill(0),
      detail: 'invalid serialized value: too many nodes'
    },
    {
      name: 'strings',
      value: { v: 'x'.repeat(4 * 1024 * 1024 + 1) },
      detail: 'invalid serialized value: strings too large'
    }
  ]
  it.each(overlimitCases)(
    'evaluate wraps PlaywrightValueError for $name overlimit as DriverError',
    async ({ value, detail }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords()
      fake.setResponse('page.evaluate', value)
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'https://start.test/',
        records: rec.source
      })
      const error = await driver.evaluate('expr', null, { timeout: 1 }).then(
        () => null,
        (caught: unknown) => caught
      )
      expect(error).toBeInstanceOf(DriverError)
      expect(error).toMatchObject({
        name: 'DriverError',
        message: 'the call failed',
        detail
      })
    }
  )

  it.each([
    { name: 'htmlChars', result: { html: 'x', text: 'y', textChars: 1, passwords: [] } },
    { name: 'textChars', result: { html: 'x', text: 'y', htmlChars: 1, passwords: [] } },
    { name: 'passwords', result: { html: 'x', text: 'y', htmlChars: 1, textChars: 1 } },
    { name: 'all counts', result: { html: 'x', text: 'y' } }
  ])(
    'content missing $name triggers failProtocol and throws DriverDisconnectedError',
    async ({ result }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords()
      fake.setResponse('page.content', result)
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'https://start.test/',
        records: rec.source
      })
      await expect(driver.content(100, 5)).rejects.toBeInstanceOf(DriverDisconnectedError)
      expect(fake.failProtocolCalls()).toBe(1)
      expect(fake.calls).toHaveLength(1)
    }
  )
  const inputCases: Array<{
    name: string
    method: string
    run: (driver: RemotePageDriver, signal: AbortSignal) => Promise<unknown>
    params: Record<string, unknown>
    timeoutS: number
  }> = [
    {
      name: 'click',
      method: 'page.click',
      run: async (driver, signal) =>
        await driver.click('e1', {
          button: 'right',
          clickCount: 2,
          modifiers: ['Alt', 'Control'],
          timeout: 5,
          signal
        }),
      params: {
        pageId: 'p1',
        ref: 'e1',
        button: 'right',
        clickCount: 2,
        modifiers: ['Alt', 'Control'],
        timeout: 5
      },
      timeoutS: 5
    },
    {
      name: 'clickAt',
      method: 'page.clickAt',
      run: async (driver, signal) =>
        await driver.clickAt(12.5, 34.5, {
          button: 'middle',
          clickCount: 1,
          modifiers: [],
          timeout: 6,
          signal
        }),
      params: {
        pageId: 'p1',
        x: 12.5,
        y: 34.5,
        button: 'middle',
        clickCount: 1,
        modifiers: [],
        timeout: 6
      },
      timeoutS: 6
    },
    {
      name: 'hover',
      method: 'page.hover',
      run: async (driver, signal) => await driver.hover('e2', 7, { signal }),
      params: { pageId: 'p1', ref: 'e2', timeout: 7 },
      timeoutS: 7
    },
    {
      name: 'hoverAt',
      method: 'page.hoverAt',
      run: async (driver, signal) => await driver.hoverAt(10, 20, 8, { signal }),
      params: { pageId: 'p1', x: 10, y: 20, timeout: 8 },
      timeoutS: 8
    },
    {
      name: 'fill',
      method: 'page.fill',
      run: async (driver, signal) => await driver.fill('e3', 'secret', 9, { signal }),
      params: { pageId: 'p1', ref: 'e3', text: 'secret', timeout: 9 },
      timeoutS: 9
    },
    {
      name: 'typeText',
      method: 'page.typeText',
      run: async (driver, signal) => await driver.typeText('e4', 'typed', 10, { signal }),
      params: { pageId: 'p1', ref: 'e4', text: 'typed', timeout: 10 },
      timeoutS: 10
    },
    {
      name: 'press',
      method: 'page.press',
      run: async (driver, signal) => await driver.press(null, 'Enter', 11, { signal }),
      params: { pageId: 'p1', ref: null, key: 'Enter', timeout: 11 },
      timeoutS: 11
    },
    {
      name: 'select',
      method: 'page.select',
      run: async (driver, signal) => await driver.select('e5', ['A', 'B'], 12, { signal }),
      params: { pageId: 'p1', ref: 'e5', labels: ['A', 'B'], timeout: 12 },
      timeoutS: 12
    }
  ]

  it.each(inputCases)(
    'input method $name sends method, params and options',
    async ({ method, run, params, timeoutS }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords()
      fake.setResponse('page.click', {})
      fake.setResponse('page.clickAt', {})
      fake.setResponse('page.hover', {})
      fake.setResponse('page.hoverAt', {})
      fake.setResponse('page.fill', {})
      fake.setResponse('page.typeText', {})
      fake.setResponse('page.press', {})
      fake.setResponse('page.select', { selected: ['A', 'B'] })
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'https://start.test/',
        records: rec.source
      })
      const controller = new AbortController()
      const signal = controller.signal
      await run(driver, signal)
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0]?.method).toBe(method)
      expect(fake.calls[0]?.params).toEqual(params)
      expect(fake.calls[0]?.options).toEqual({ signal, timeoutS })
    }
  )

  it('copies click/clickAt modifiers before sending', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.click', {})
    fake.setResponse('page.clickAt', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const clickModifiers = ['Alt']
    const clickPending = driver.click('e1', {
      button: 'left',
      clickCount: 1,
      modifiers: clickModifiers,
      timeout: 3
    })
    clickModifiers.push('Shift')
    await clickPending
    expect(fake.calls[0]?.params).toEqual({
      pageId: 'p1',
      ref: 'e1',
      button: 'left',
      clickCount: 1,
      modifiers: ['Alt'],
      timeout: 3
    })

    const atModifiers = ['Control']
    const clickAtPending = driver.clickAt(1, 2, {
      button: 'left',
      clickCount: 1,
      modifiers: atModifiers,
      timeout: 4
    })
    atModifiers.push('Meta')
    await clickAtPending
    expect(fake.calls[1]?.params).toEqual({
      pageId: 'p1',
      x: 1,
      y: 2,
      button: 'left',
      clickCount: 1,
      modifiers: ['Control'],
      timeout: 4
    })
  })

  it('select returns a fresh array and does not mutate the RPC result', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const selected = ['A', 'B']
    fake.setResponse('page.select', { selected })
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const first = await driver.select('e1', ['A', 'B'], 3)
    first.push('C')
    const second = await driver.select('e1', ['A', 'B'], 3)
    expect(second).toEqual(['A', 'B'])
    expect(selected).toEqual(['A', 'B'])
  })

  const rpcErrors: Error[] = [
    new DriverTimeoutError('timed out', { detail: 'typed secret value' }),
    new PageClosedError('the tab was closed')
  ]
  it.each(rpcErrors)('propagates RPC error unchanged: $name', async (error) => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.failNext(error)
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    await expect(driver.fill('e1', 'secret', 5)).rejects.toBe(error)
  })
  const method2dCases: Array<{
    name: string
    method: string
    run: (driver: RemotePageDriver, signal: AbortSignal) => Promise<unknown>
    params: Record<string, unknown>
    timeoutS: number
  }> = [
    {
      name: 'setChecked',
      method: 'page.setChecked',
      run: async (driver, signal) => await driver.setChecked('e1', true, 5, { signal }),
      params: { pageId: 'p1', ref: 'e1', checked: true, timeout: 5 },
      timeoutS: 5
    },
    {
      name: 'scrollIntoView',
      method: 'page.scrollIntoView',
      run: async (driver, signal) => await driver.scrollIntoView('e2', 6, { signal }),
      params: { pageId: 'p1', ref: 'e2', timeout: 6 },
      timeoutS: 6
    },
    {
      name: 'wheel',
      method: 'page.wheel',
      run: async (driver, signal) => await driver.wheel(10, -20, 7, { signal }),
      params: { pageId: 'p1', dx: 10, dy: -20, timeout: 7 },
      timeoutS: 7
    },
    {
      name: 'drag',
      method: 'page.drag',
      run: async (driver, signal) => await driver.drag('e3', 'e4', 8, { signal }),
      params: { pageId: 'p1', ref: 'e3', toRef: 'e4', timeout: 8 },
      timeoutS: 8
    },
    {
      name: 'dragBetween',
      method: 'page.dragBetween',
      run: async (driver, signal) => await driver.dragBetween('e5', 'e6', 9, { signal }),
      params: { pageId: 'p1', start: 'e5', end: 'e6', timeout: 9 },
      timeoutS: 9
    },
    {
      name: 'chooseFiles',
      method: 'page.chooseFiles',
      run: async (driver, signal) => await driver.chooseFiles('e7', ['C:/a.txt'], 10, { signal }),
      params: { pageId: 'p1', ref: 'e7', files: ['C:/a.txt'], timeout: 10 },
      timeoutS: 10
    },
    {
      name: 'setInputFiles',
      method: 'page.setInputFiles',
      run: async (driver, signal) => await driver.setInputFiles('e8', ['C:/b.txt'], 11, { signal }),
      params: { pageId: 'p1', ref: 'e8', files: ['C:/b.txt'], timeout: 11 },
      timeoutS: 11
    }
  ]
  it.each(method2dCases)(
    '2d method $name sends method, params and options',
    async ({ method, run, params, timeoutS }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords()
      fake.setResponse('page.setChecked', {})
      fake.setResponse('page.scrollIntoView', {})
      fake.setResponse('page.wheel', {})
      fake.setResponse('page.drag', {})
      fake.setResponse('page.dragBetween', {})
      fake.setResponse('page.chooseFiles', {})
      fake.setResponse('page.setInputFiles', {})
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'https://start.test/',
        records: rec.source
      })
      const controller = new AbortController()
      const signal = controller.signal
      await run(driver, signal)
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0]?.method).toBe(method)
      expect(fake.calls[0]?.params).toEqual(params)
      expect(fake.calls[0]?.options).toEqual({ signal, timeoutS })
    }
  )

  const dragCases: Array<{
    name: string
    start: string | readonly [number, number]
    end: string | readonly [number, number]
  }> = [
    { name: 'ref to ref', start: 'e1', end: 'e2' },
    { name: 'ref to point', start: 'e1', end: [10, 20] },
    { name: 'point to ref', start: [30, 40], end: 'e2' },
    { name: 'point to point', start: [1, 2], end: [3, 4] }
  ]
  it.each(dragCases)('dragBetween $name copies point arrays', async ({ start, end }) => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.dragBetween', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const startArg: string | [number, number] =
      typeof start === 'string' ? start : [start[0], start[1]]
    const endArg: string | [number, number] = typeof end === 'string' ? end : [end[0], end[1]]
    const pending = driver.dragBetween(startArg, endArg, 12)
    if (typeof startArg !== 'string') startArg[0] = 99
    if (typeof endArg !== 'string') endArg[1] = 99
    await pending
    expect(fake.calls[0]?.params).toEqual({
      pageId: 'p1',
      start: typeof start === 'string' ? start : [start[0], start[1]],
      end: typeof end === 'string' ? end : [end[0], end[1]],
      timeout: 12
    })
  })

  it('chooseFiles and setInputFiles copy the files array before sending', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.chooseFiles', {})
    fake.setResponse('page.setInputFiles', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const chooseFiles = ['C:/a.txt']
    const choosePending = driver.chooseFiles('e1', chooseFiles, 3)
    chooseFiles.push('C:/b.txt')
    await choosePending
    expect(fake.calls[0]?.params).toEqual({
      pageId: 'p1',
      ref: 'e1',
      files: ['C:/a.txt'],
      timeout: 3
    })
    const inputFiles = ['C:/c.txt']
    const inputPending = driver.setInputFiles('e2', inputFiles, 4)
    inputFiles.push('C:/d.txt')
    await inputPending
    expect(fake.calls[1]?.params).toEqual({
      pageId: 'p1',
      ref: 'e2',
      files: ['C:/c.txt'],
      timeout: 4
    })
  })

  const setInputErrorCases: Array<{
    name: string
    error: DriverError
    mapped: boolean
  }> = [
    {
      name: 'Node is not an HTMLInputElement detail',
      error: new DriverError('the call failed', {
        detail: 'Node is not an HTMLInputElement'
      }),
      mapped: true
    },
    {
      name: 'mixed-case not an input detail',
      error: new DriverError('the call failed', {
        detail: 'element is NOT AN INPUT field'
      }),
      mapped: true
    },
    {
      name: 'phrase only in message',
      error: new DriverError('Node is not an HTMLInputElement', { detail: '' }),
      mapped: false
    },
    {
      name: 'DriverTimeoutError',
      error: new DriverTimeoutError('timed out'),
      mapped: false
    },
    {
      name: 'PageClosedError',
      error: new PageClosedError('the tab was closed'),
      mapped: false
    }
  ]
  it.each(setInputErrorCases)('setInputFiles error handling: $name', async ({ error, mapped }) => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.failNext(error)
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const caught = await driver.setInputFiles('e5', ['C:/a.txt'], 5).then(
      () => null,
      (reason: unknown) => reason
    )
    if (mapped) {
      expect(caught).toBeInstanceOf(NotFileInputError)
      expect(caught).toMatchObject({ message: 'e5 is not a file input' })
    } else {
      expect(caught).toBe(error)
    }
  })

  it('setInputFiles maps detail after a real encodeDriverError/decodeDriverError round trip', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const original = new DriverError('the call failed', {
      detail: 'Node is not an HTMLInputElement'
    })
    const serialized = encodeDriverError(original)
    const decoded = decodeDriverError(serialized)
    expect(decoded).toBeInstanceOf(DriverError)
    expect(decoded.detail).toBe('Node is not an HTMLInputElement')
    fake.failNext(decoded)
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const caught = await driver.setInputFiles('e5', ['C:/a.txt'], 5).then(
      () => null,
      (reason: unknown) => reason
    )
    expect(caught).toBeInstanceOf(NotFileInputError)
    expect(caught).toMatchObject({ message: 'e5 is not a file input' })
  })
  const method2eCases: Array<{
    name: string
    method: string
    run: (driver: RemotePageDriver, signal: AbortSignal) => Promise<unknown>
    params: Record<string, unknown>
    timeoutS: number
  }> = [
    {
      name: 'waitForText gone=false',
      method: 'page.waitForText',
      run: async (driver, signal) =>
        await driver.waitForText('hello', { gone: false, timeout: 5, signal }),
      params: { pageId: 'p1', text: 'hello', gone: false, timeout: 5 },
      timeoutS: 5
    },
    {
      name: 'waitForText gone=true',
      method: 'page.waitForText',
      run: async (driver, signal) =>
        await driver.waitForText('hello', { gone: true, timeout: 6, signal }),
      params: { pageId: 'p1', text: 'hello', gone: true, timeout: 6 },
      timeoutS: 6
    },
    {
      name: 'screenshot without ref/quality',
      method: 'page.screenshot',
      run: async (driver, signal) =>
        await driver.screenshot({
          fullPage: false,
          maxHeight: 1000,
          imageType: 'png',
          timeout: 7,
          signal
        }),
      params: {
        pageId: 'p1',
        fullPage: false,
        maxHeight: 1000,
        imageType: 'png',
        timeout: 7
      },
      timeoutS: 7
    },
    {
      name: 'screenshot with ref only',
      method: 'page.screenshot',
      run: async (driver, signal) =>
        await driver.screenshot({
          ref: 'e1',
          fullPage: true,
          maxHeight: 500,
          imageType: 'jpeg',
          timeout: 8,
          signal
        }),
      params: {
        pageId: 'p1',
        ref: 'e1',
        fullPage: true,
        maxHeight: 500,
        imageType: 'jpeg',
        timeout: 8
      },
      timeoutS: 8
    },
    {
      name: 'screenshot with quality only',
      method: 'page.screenshot',
      run: async (driver, signal) =>
        await driver.screenshot({
          fullPage: false,
          maxHeight: 1000,
          imageType: 'jpeg',
          quality: 80,
          timeout: 9,
          signal
        }),
      params: {
        pageId: 'p1',
        fullPage: false,
        maxHeight: 1000,
        imageType: 'jpeg',
        quality: 80,
        timeout: 9
      },
      timeoutS: 9
    },
    {
      name: 'screenshot with ref and quality',
      method: 'page.screenshot',
      run: async (driver, signal) =>
        await driver.screenshot({
          ref: 'e2',
          fullPage: true,
          maxHeight: 700,
          imageType: 'jpeg',
          quality: 60,
          timeout: 10,
          signal
        }),
      params: {
        pageId: 'p1',
        ref: 'e2',
        fullPage: true,
        maxHeight: 700,
        imageType: 'jpeg',
        quality: 60,
        timeout: 10
      },
      timeoutS: 10
    },
    {
      name: 'bringToFront',
      method: 'page.bringToFront',
      run: async (driver, signal) => await driver.bringToFront(11, { signal }),
      params: { pageId: 'p1', timeout: 11 },
      timeoutS: 11
    },
    {
      name: 'close',
      method: 'page.close',
      run: async (driver, signal) => await driver.close(12, { signal }),
      params: { pageId: 'p1', timeout: 12 },
      timeoutS: 12
    }
  ]
  it.each(method2eCases)(
    '2e method $name sends method, params and options',
    async ({ method, run, params, timeoutS }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords()
      fake.setResponse('page.waitForText', {})
      fake.setResponse('page.screenshot', { bytes: 4 })
      fake.setBody('page.screenshot', Buffer.from([1, 2, 3, 4]))
      fake.setResponse('page.bringToFront', {})
      fake.setResponse('page.close', {})
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'https://start.test/',
        records: rec.source
      })
      const controller = new AbortController()
      const signal = controller.signal
      await run(driver, signal)
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0]?.method).toBe(method)
      expect(fake.calls[0]?.params).toEqual(params)
      expect(fake.calls[0]?.options).toEqual({ signal, timeoutS })
    }
  )

  it('screenshot returns a copied Uint8Array and does not share the pipe body buffer', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    const body = Buffer.from([1, 2, 3, 4])
    fake.setResponse('page.screenshot', { bytes: body.length })
    fake.setBody('page.screenshot', body)
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const result = await driver.screenshot({
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 5
    })
    expect(result).toBeInstanceOf(Uint8Array)
    expect(Array.from(result)).toEqual([1, 2, 3, 4])
    result[0] = 99
    expect(body[0]).toBe(1)
    body[1] = 88
    expect(result[1]).toBe(2)

    await driver.screenshot({
      ref: null,
      quality: null,
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 6
    })
    expect(fake.calls[1]?.params).toEqual({
      pageId: 'p1',
      fullPage: false,
      maxHeight: 1000,
      imageType: 'png',
      timeout: 6
    })
  })

  it('close marks closed only on success and propagates failures unchanged', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('page.close', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    expect(driver.isClosed()).toBe(false)
    await driver.close(5)
    expect(driver.isClosed()).toBe(true)

    const failingFake = makeFakeRpc()
    const failingRec = makeRecords()
    const error = new DriverTimeoutError('timed out')
    failingFake.failNext(error)
    const failingDriver = new RemotePageDriver({
      rpc: failingFake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: failingRec.source
    })
    await expect(failingDriver.close(5)).rejects.toBe(error)
    expect(failingDriver.isClosed()).toBe(false)
  })
  it.each([
    { remainingMs: 4000, timeout: 10, commitTimeoutS: 4 },
    { remainingMs: 9000, timeout: 2, commitTimeoutS: 2 }
  ])(
    'typeChecked begin/allow/commit uses expected params and timeoutS ($commitTimeoutS)',
    async ({ remainingMs, timeout, commitTimeoutS }) => {
      const fake = makeFakeRpc()
      const rec = makeRecords()
      fake.setResponse('typeChecked.begin', {
        token: 'tok-1',
        frameUrl: 'https://frame.test/',
        remainingMs
      })
      fake.setResponse('typeChecked.commit', { url: 'https://committed.test/' })
      const driver = new RemotePageDriver({
        rpc: fake.rpc,
        pageId: 'p1',
        initialUrl: 'https://start.test/',
        records: rec.source
      })
      const controller = new AbortController()
      const signal = controller.signal
      const allowCalls: string[] = []
      const result = await driver.typeChecked(
        'e1',
        'secret',
        (url) => {
          allowCalls.push(url)
          return true
        },
        { timeout, signal }
      )
      expect(result).toBe('https://committed.test/')
      expect(driver.url).toBe('https://start.test/')
      expect(allowCalls).toEqual(['https://frame.test/'])
      expect(fake.calls.map((call) => call.method)).toEqual([
        'typeChecked.begin',
        'typeChecked.commit'
      ])
      expect(fake.calls[0]?.params).toEqual({ pageId: 'p1', ref: 'e1', timeout })
      expect(fake.calls[0]?.options).toEqual({ signal, timeoutS: timeout })
      expect(fake.calls[1]?.params).toEqual({
        pageId: 'p1',
        token: 'tok-1',
        text: 'secret'
      })
      expect(fake.calls[1]?.options).toEqual({ signal, timeoutS: commitTimeoutS })
    }
  )

  it('typeChecked allow=false aborts once and returns frameUrl without commit', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('typeChecked.begin', {
      token: 'tok-1',
      frameUrl: 'https://frame.test/',
      remainingMs: 5000
    })
    fake.setResponse('typeChecked.abort', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const allowCalls: string[] = []
    const result = await driver.typeChecked(
      'e1',
      'secret',
      (url) => {
        allowCalls.push(url)
        return false
      },
      { timeout: 5 }
    )
    expect(result).toBe('https://frame.test/')
    expect(allowCalls).toEqual(['https://frame.test/'])
    expect(fake.calls.map((call) => call.method)).toEqual([
      'typeChecked.begin',
      'typeChecked.abort'
    ])
    expect(fake.calls[1]?.params).toEqual({ pageId: 'p1', token: 'tok-1' })
    expect(fake.calls[1]?.params).not.toHaveProperty('aborted')
    expect(fake.calls[1]?.options).toBeUndefined()
  })

  it('typeChecked allow throws aborts and rethrows the original error', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('typeChecked.begin', {
      token: 'tok-1',
      frameUrl: 'https://frame.test/',
      remainingMs: 5000
    })
    fake.setResponse('typeChecked.abort', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const error = new Error('allow failed')
    const allowCalls: string[] = []
    const caught = await driver
      .typeChecked(
        'e1',
        'secret',
        (url) => {
          allowCalls.push(url)
          throw error
        },
        { timeout: 5 }
      )
      .then(
        () => null,
        (reason: unknown) => reason
      )
    expect(caught).toBe(error)
    expect(allowCalls).toEqual(['https://frame.test/'])
    expect(fake.calls.map((call) => call.method)).toEqual([
      'typeChecked.begin',
      'typeChecked.abort'
    ])
  })

  const commitErrors: Error[] = [
    new DriverTimeoutError('timed out'),
    new DriverError('the call was cancelled'),
    new PageClosedError('the tab was closed')
  ]
  it.each(commitErrors)('typeChecked commit failure aborts then rethrows: $name', async (error) => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('typeChecked.begin', {
      token: 'tok-1',
      frameUrl: 'https://frame.test/',
      remainingMs: 5000
    })
    fake.failFor('typeChecked.commit', error)
    fake.setResponse('typeChecked.abort', {})
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const caught = await driver
      .typeChecked('e1', 'secret', () => true, { timeout: 5 })
      .then(
        () => null,
        (reason: unknown) => reason
      )
    expect(caught).toBe(error)
    expect(fake.calls.map((call) => call.method)).toEqual([
      'typeChecked.begin',
      'typeChecked.commit',
      'typeChecked.abort'
    ])
    expect(fake.calls[2]?.params).toEqual({ pageId: 'p1', token: 'tok-1' })
    expect(fake.calls[2]?.options).toBeUndefined()
  })

  it('typeChecked swallows abort failure after commit failure and keeps original error', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('typeChecked.begin', {
      token: 'tok-1',
      frameUrl: 'https://frame.test/',
      remainingMs: 5000
    })
    const error = new DriverTimeoutError('timed out')
    fake.failFor('typeChecked.commit', error)
    fake.failFor('typeChecked.abort', new DriverError('abort failed'))
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const caught = await driver
      .typeChecked('e1', 'secret', () => true, { timeout: 5 })
      .then(
        () => null,
        (reason: unknown) => reason
      )
    expect(caught).toBe(error)
    expect(fake.calls.map((call) => call.method)).toEqual([
      'typeChecked.begin',
      'typeChecked.commit',
      'typeChecked.abort'
    ])
  })

  it('typeChecked swallows abort failure when allow=false and still returns frameUrl', async () => {
    const fake = makeFakeRpc()
    const rec = makeRecords()
    fake.setResponse('typeChecked.begin', {
      token: 'tok-1',
      frameUrl: 'https://frame.test/',
      remainingMs: 5000
    })
    fake.failFor('typeChecked.abort', new DriverError('abort failed'))
    const driver = new RemotePageDriver({
      rpc: fake.rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    expect(await driver.typeChecked('e1', 'secret', () => false, { timeout: 5 })).toBe(
      'https://frame.test/'
    )
    expect(fake.calls.map((call) => call.method)).toEqual([
      'typeChecked.begin',
      'typeChecked.abort'
    ])
  })

  it('typeChecked with an already-aborted signal passes aborted:true to begin/commit and no aborted/signal to abort', async () => {
    const server = new FakeRpcPipeServer()
    server.handler = (method) => {
      if (method === 'typeChecked.begin') {
        return {
          result: {
            ok: true,
            value: { token: 'tc-1', frameUrl: 'https://frame.test/', remainingMs: 5000 }
          },
          body: Buffer.alloc(0)
        }
      }
      if (method === 'typeChecked.commit') {
        return {
          result: { ok: false, error: { tag: 'DriverError', message: 'the call was cancelled' } },
          body: Buffer.alloc(0)
        }
      }
      if (method === 'typeChecked.abort') {
        return { result: { ok: true, value: {} }, body: Buffer.alloc(0) }
      }
      throw new Error(`unexpected method ${method}`)
    }
    const rpc = createRemoteRpc(server, {
      onEvent: () => undefined,
      onDead: () => undefined,
      logger: { debug: () => undefined, warning: () => undefined }
    })
    const rec = makeRecords()
    const driver = new RemotePageDriver({
      rpc,
      pageId: 'p1',
      initialUrl: 'https://start.test/',
      records: rec.source
    })
    const controller = new AbortController()
    controller.abort()
    const caught = await driver
      .typeChecked('e1', 'secret', () => true, { timeout: 5, signal: controller.signal })
      .then(
        () => null,
        (reason: unknown) => reason
      )
    expect(caught).toMatchObject({
      name: 'DriverError',
      message: 'the call was cancelled'
    })
    expect(server.requests.map((request) => request.method)).toEqual([
      'typeChecked.begin',
      'typeChecked.commit',
      'typeChecked.abort'
    ])
    expect(server.requests[0]?.params).toEqual({
      pageId: 'p1',
      ref: 'e1',
      timeout: 5,
      aborted: true
    })
    expect(server.requests[0]?.options?.signal).toBeUndefined()
    expect(server.requests[1]?.params).toEqual({
      pageId: 'p1',
      token: 'tc-1',
      text: 'secret',
      aborted: true
    })
    expect(server.requests[1]?.options?.signal).toBeUndefined()
    expect(server.requests[2]?.params).toEqual({ pageId: 'p1', token: 'tc-1' })
    expect(server.requests[2]?.params).not.toHaveProperty('aborted')
    expect(server.requests[2]?.options?.signal).toBeUndefined()
    expect(server.requests[2]?.options?.timeoutMs).toBe(5000)
    expect(server.requests[2]?.options?.reserved).toBe(true)
  })
  it('RemoteDialogDriver and RemoteDownloadDriver map nullable fields', () => {
    const fake = makeFakeRpc()
    const dialogEvent: DialogOpenedEvent = {
      pageId: 'p1',
      dialogId: 'd1',
      kind: 'confirm',
      message: 'hello',
      defaultValue: 'seed'
    }
    const dialog = new RemoteDialogDriver({ rpc: fake.rpc, event: dialogEvent })
    expect(dialog.kind).toBe('confirm')
    expect(dialog.message).toBe('hello')
    expect(dialog.defaultValue).toBe('seed')

    const oversizedDialog: DialogOpenedEvent = {
      pageId: 'p1',
      dialogId: 'd2',
      kind: 'prompt',
      message: null,
      defaultValue: null,
      oversized: true
    }
    const dialog2 = new RemoteDialogDriver({ rpc: fake.rpc, event: oversizedDialog })
    expect(dialog2.kind).toBe('prompt')
    expect(dialog2.message).toBe('[dialog message too long to display]')
    expect(dialog2.defaultValue).toBe('')

    const downloadEvent: DownloadStartedEvent = {
      pageId: 'p1',
      downloadId: 'dl1',
      suggestedFilename: 'a.txt',
      url: 'https://a.test/file'
    }
    const download = new RemoteDownloadDriver({ rpc: fake.rpc, event: downloadEvent })
    expect(download.suggestedFilename).toBe('a.txt')
    expect(download.url).toBe('https://a.test/file')

    const oversizedDownload: DownloadStartedEvent = {
      pageId: 'p1',
      downloadId: 'dl2',
      suggestedFilename: null,
      url: null,
      oversized: true
    }
    const download2 = new RemoteDownloadDriver({ rpc: fake.rpc, event: oversizedDownload })
    expect(download2.suggestedFilename).toBe('')
    expect(download2.url).toBe('')
  })

  const acceptTextCases: Array<{
    name: string
    text: string | null | undefined
    expected: Record<string, unknown>
  }> = [
    { name: 'undefined', text: undefined, expected: { dialogId: 'd1' } },
    { name: 'null', text: null, expected: { dialogId: 'd1' } },
    { name: 'empty string', text: '', expected: { dialogId: 'd1', text: '' } },
    { name: 'text', text: 'abc', expected: { dialogId: 'd1', text: 'abc' } }
  ]
  it.each(acceptTextCases)(
    'RemoteDialogDriver.accept sends expected text for $name',
    async ({ text, expected }) => {
      const fake = makeFakeRpc()
      fake.setResponse('dialog.accept', {})
      const dialog = new RemoteDialogDriver({
        rpc: fake.rpc,
        event: {
          pageId: 'p1',
          dialogId: 'd1',
          kind: 'prompt',
          message: 'm',
          defaultValue: 'd'
        }
      })
      const controller = new AbortController()
      const signal = controller.signal
      await dialog.accept(text, { signal })
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0]?.method).toBe('dialog.accept')
      expect(fake.calls[0]?.params).toEqual(expected)
      expect(fake.calls[0]?.options).toEqual({ signal })
    }
  )

  it('RemoteDialogDriver.dismiss and RemoteDownloadDriver saveAs/cancel send params and options', async () => {
    const fake = makeFakeRpc()
    fake.setResponse('dialog.dismiss', {})
    fake.setResponse('download.saveAs', {})
    fake.setResponse('download.cancel', {})
    const dialog = new RemoteDialogDriver({
      rpc: fake.rpc,
      event: {
        pageId: 'p1',
        dialogId: 'd1',
        kind: 'alert',
        message: 'm',
        defaultValue: ''
      }
    })
    const download = new RemoteDownloadDriver({
      rpc: fake.rpc,
      event: {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: 'a.txt',
        url: 'https://a.test/x'
      }
    })
    const controller = new AbortController()
    const signal = controller.signal
    await dialog.dismiss({ signal })
    await download.saveAs('C:/tmp/out.bin', { signal })
    await download.cancel({ signal })
    expect(fake.calls.map((call) => call.method)).toEqual([
      'dialog.dismiss',
      'download.saveAs',
      'download.cancel'
    ])
    expect(fake.calls[0]?.params).toEqual({ dialogId: 'd1' })
    expect(fake.calls[0]?.options).toEqual({ signal })
    expect(fake.calls[1]?.params).toEqual({ downloadId: 'dl1', path: 'C:/tmp/out.bin' })
    expect(fake.calls[1]?.options).toEqual({ signal })
    expect(fake.calls[1]?.options).not.toHaveProperty('timeoutS')
    expect(fake.calls[2]?.params).toEqual({ downloadId: 'dl1' })
    expect(fake.calls[2]?.options).toEqual({ signal })
  })

  it('propagates dialog/download DriverErrors unchanged', async () => {
    const fake = makeFakeRpc()
    const dialog = new RemoteDialogDriver({
      rpc: fake.rpc,
      event: {
        pageId: 'p1',
        dialogId: 'd1',
        kind: 'prompt',
        message: 'm',
        defaultValue: ''
      }
    })
    const download = new RemoteDownloadDriver({
      rpc: fake.rpc,
      event: {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: 'a.txt',
        url: 'https://a.test/x'
      }
    })
    const duplicateAccept = new DriverError('the call failed', {
      detail: 'Cannot accept dialog which is already handled!'
    })
    fake.failNext(duplicateAccept)
    await expect(dialog.accept('x')).rejects.toBe(duplicateAccept)
    const canceled = new DriverError('Download.save_as: canceled')
    fake.failNext(canceled)
    await expect(download.saveAs('C:/tmp/x')).rejects.toBe(canceled)
    const dismissError = new DriverError('dismiss failed')
    fake.failNext(dismissError)
    await expect(dialog.dismiss()).rejects.toBe(dismissError)
    const cancelError = new DriverError('cancel failed')
    fake.failNext(cancelError)
    await expect(download.cancel()).rejects.toBe(cancelError)
  })

  it('dialog/download via real RemoteRpc: accept aborted flag and saveAs timeoutMs null', async () => {
    const server = new FakeRpcPipeServer()
    server.handler = (method) => {
      if (method === 'dialog.accept' || method === 'download.saveAs') {
        return { result: { ok: true, value: {} }, body: Buffer.alloc(0) }
      }
      throw new Error(`unexpected method ${method}`)
    }
    const rpc = createRemoteRpc(server, {
      onEvent: () => undefined,
      onDead: () => undefined,
      logger: { debug: () => undefined, warning: () => undefined }
    })
    const dialog = new RemoteDialogDriver({
      rpc,
      event: {
        pageId: 'p1',
        dialogId: 'd1',
        kind: 'alert',
        message: 'm',
        defaultValue: ''
      }
    })
    const download = new RemoteDownloadDriver({
      rpc,
      event: {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: 'a.txt',
        url: 'https://a.test/x'
      }
    })
    const controller = new AbortController()
    controller.abort()
    await dialog.accept('yes', { signal: controller.signal })
    await download.saveAs('C:/tmp/out.bin', {})
    expect(server.requests.map((request) => request.method)).toEqual([
      'dialog.accept',
      'download.saveAs'
    ])
    expect(server.requests[0]?.params).toEqual({
      dialogId: 'd1',
      text: 'yes',
      aborted: true
    })
    expect(server.requests[0]?.options?.signal).toBeUndefined()
    expect(server.requests[1]?.params).toEqual({
      downloadId: 'dl1',
      path: 'C:/tmp/out.bin'
    })
    expect(server.requests[1]?.options?.timeoutMs).toBeNull()
    expect(server.requests[1]?.options?.reserved).toBe(false)
    expect(server.requests[1]?.options?.signal).toBeUndefined()
  })
  it('RemoteBrowserDriver dispatches all 10 events to sink with expected params', async () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://start.test/' },
      body: null
    })
    const page = h.driver.pages()[0]
    if (page === undefined) throw new Error('missing page')
    h.server.emitNotification({
      event: 'navigation.started',
      params: { pageId: 'p1', url: 'https://nav.test/' },
      body: null
    })
    expect(page.url).toBe('https://start.test/')
    h.server.emitNotification({
      event: 'window.opening',
      params: { pageId: 'p1' },
      body: null
    })
    h.server.emitNotification({
      event: 'dialog.opened',
      params: {
        pageId: 'p1',
        dialogId: 'd1',
        kind: 'alert',
        message: 'hello',
        defaultValue: 'seed'
      },
      body: null
    })
    h.server.emitNotification({
      event: 'download.started',
      params: {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: 'a.txt',
        url: 'https://dl.test/a'
      },
      body: null
    })
    h.server.emitNotification({
      event: 'download.progress',
      params: { downloadId: 'dl1', receivedBytes: 10, totalBytes: 100 },
      body: null
    })
    h.server.emitNotification({
      event: 'download.finished',
      params: { downloadId: 'dl1', state: 'completed', receivedBytes: 100 },
      body: null
    })
    h.server.emitNotification({
      event: 'page.url',
      params: { pageId: 'p1', url: 'https://after.test/' },
      body: null
    })
    expect(page.url).toBe('https://after.test/')
    h.server.emitNotification({ event: 'page.closed', params: { pageId: 'p1' }, body: null })
    h.server.emitNotification({
      event: 'browser.disconnected',
      params: { reason: 'pipe' },
      body: null
    })
    expect(h.sink.events.map((event) => event.kind)).toEqual([
      'pageOpened',
      'navigationStarted',
      'windowOpening',
      'dialogOpened',
      'downloadStarted',
      'pageClosed'
    ])
    const nav = h.sink.events[1]
    expect(nav?.kind === 'navigationStarted' ? nav.url : null).toBe('https://nav.test/')
    const dialogEvent = h.sink.events[3]
    if (dialogEvent?.kind !== 'dialogOpened') throw new Error('missing dialog event')
    expect(dialogEvent.page).toBe(page)
    expect(dialogEvent.dialog.kind).toBe('alert')
    expect(dialogEvent.dialog.message).toBe('hello')
    expect(dialogEvent.dialog.defaultValue).toBe('seed')
    const downloadEvent = h.sink.events[4]
    if (downloadEvent?.kind !== 'downloadStarted') throw new Error('missing download event')
    expect(downloadEvent.page).toBe(page)
    expect(downloadEvent.download.suggestedFilename).toBe('a.txt')
    expect(downloadEvent.download.url).toBe('https://dl.test/a')
    expect(page.isClosed()).toBe(true)
    expect(h.driver.pages()).toEqual([])
    expect(h.sink.events.some((event) => event.kind === 'disconnected')).toBe(false)
    expect(h.warnings.some((warning) => warning.includes('browser.disconnected'))).toBe(true)
    await Promise.resolve()
  })

  it('page.opened with opener emits popupOpened immediately after pageOpened; missing opener warns', () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://one.test/' },
      body: null
    })
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p2', openerId: 'p1', url: 'https://two.test/' },
      body: null
    })
    expect(h.sink.events.map((event) => event.kind)).toEqual([
      'pageOpened',
      'pageOpened',
      'popupOpened'
    ])
    const [first, second, popup] = h.sink.events
    if (
      first?.kind !== 'pageOpened' ||
      second?.kind !== 'pageOpened' ||
      popup?.kind !== 'popupOpened'
    ) {
      throw new Error('unexpected sink sequence')
    }
    expect(popup.opener).toBe(first.page)
    expect(popup.page).toBe(second.page)

    const h2 = makeBrowserDriver()
    h2.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p3', openerId: 'missing', url: 'https://three.test/' },
      body: null
    })
    expect(h2.sink.events.map((event) => event.kind)).toEqual(['pageOpened'])
    expect(h2.warnings.length).toBeGreaterThan(0)
  })

  it('duplicate pageId, dialogId, and downloadId each fail protocol and disconnect once', async () => {
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://start.test/' },
        body: null
      })
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://dup.test/' },
        body: null
      })
      expect(h.server.closeCalls).toBe(1)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
      expect(h.sink.events.filter((event) => event.kind === 'pageClosed')).toHaveLength(1)
      expect(h.driver.pages()).toHaveLength(0)
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p2', url: 'https://ignored.test/' },
        body: null
      })
      expect(h.sink.events).toHaveLength(3)
    }
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://start.test/' },
        body: null
      })
      const dialog = {
        pageId: 'p1',
        dialogId: 'd1',
        kind: 'alert',
        message: 'm',
        defaultValue: ''
      }
      h.server.emitNotification({ event: 'dialog.opened', params: dialog, body: null })
      h.server.emitNotification({ event: 'dialog.opened', params: dialog, body: null })
      expect(h.server.closeCalls).toBe(1)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
      expect(h.sink.events.filter((event) => event.kind === 'dialogOpened')).toHaveLength(1)
      expect(h.sink.events.filter((event) => event.kind === 'pageClosed')).toHaveLength(1)
    }
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://start.test/' },
        body: null
      })
      const download = {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: 'a.txt',
        url: 'https://a.test/a'
      }
      h.server.emitNotification({ event: 'download.started', params: download, body: null })
      h.server.emitNotification({ event: 'download.started', params: download, body: null })
      expect(h.server.closeCalls).toBe(1)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
      expect(h.sink.events.filter((event) => event.kind === 'downloadStarted')).toHaveLength(1)
      expect(h.sink.events.filter((event) => event.kind === 'pageClosed')).toHaveLength(1)
    }
    await Promise.resolve()
  })

  it('unknown page: dialog dismisses, download cancels, other events warn only', async () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'dialog.opened',
      params: {
        pageId: 'missing',
        dialogId: 'd-x',
        kind: 'alert',
        message: 'm',
        defaultValue: ''
      },
      body: null
    })
    h.server.emitNotification({
      event: 'download.started',
      params: {
        pageId: 'missing',
        downloadId: 'dl-x',
        suggestedFilename: 'a.txt',
        url: 'https://a.test/a'
      },
      body: null
    })
    h.server.emitNotification({ event: 'page.closed', params: { pageId: 'missing' }, body: null })
    h.server.emitNotification({
      event: 'page.url',
      params: { pageId: 'missing', url: 'https://x.test/' },
      body: null
    })
    h.server.emitNotification({
      event: 'navigation.started',
      params: { pageId: 'missing', url: 'https://x.test/' },
      body: null
    })
    h.server.emitNotification({
      event: 'window.opening',
      params: { pageId: 'missing' },
      body: null
    })
    await Promise.resolve()
    expect(h.server.requests.map((request) => request.method)).toEqual([
      'dialog.dismiss',
      'download.cancel'
    ])
    expect(h.server.requests[0]?.params).toEqual({ dialogId: 'd-x' })
    expect(h.server.requests[1]?.params).toEqual({ downloadId: 'dl-x' })
    expect(h.sink.events).toEqual([])
    expect(h.warnings).toHaveLength(6)
  })

  it('page.url null sets empty string and logs warning without sink callback', () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://start.test/' },
      body: null
    })
    const page = h.driver.pages()[0]
    if (page === undefined) throw new Error('missing page')
    h.server.emitNotification({
      event: 'page.url',
      params: { pageId: 'p1', url: null, oversized: true },
      body: null
    })
    expect(page.url).toBe('')
    expect(h.warnings).toHaveLength(1)
    expect(h.sink.events.map((event) => event.kind)).toEqual(['pageOpened'])
  })

  it('sink throws are swallowed and later events still dispatch', () => {
    const h = makeBrowserDriver()
    h.sink.throwOnPageOpened = true
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://one.test/' },
      body: null
    })
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p2', openerId: 'p1', url: 'https://two.test/' },
      body: null
    })
    h.server.emitNotification({ event: 'window.opening', params: { pageId: 'p1' }, body: null })
    expect(h.sink.events.map((event) => event.kind)).toEqual([
      'pageOpened',
      'pageOpened',
      'popupOpened',
      'windowOpening'
    ])
    expect(h.warnings.length).toBeGreaterThanOrEqual(2)
  })

  it('onTerminated disconnects: ordered pageClosed callbacks, close once, disconnected once, later events ignored', async () => {
    const h = makeBrowserDriver()
    for (const id of ['p1', 'p2', 'p3']) {
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: id, url: `https://${id}.test/` },
        body: null
      })
    }
    const pages = h.driver.pages()
    if (pages.length !== 3) throw new Error('missing pages')
    const p1 = pages[0]
    const p2 = pages[1]
    const p3 = pages[2]
    if (p1 === undefined || p2 === undefined || p3 === undefined) throw new Error('missing pages')
    const states: boolean[][] = []
    const sizes: number[] = []
    h.sink.pageClosedHook = (page) => {
      states.push([p1.isClosed(), p2.isClosed(), p3.isClosed()])
      sizes.push(h.driver.pages().length)
      expect(page.isClosed()).toBe(true)
    }
    expect(h.driver.isConnected()).toBe(true)
    h.server.emitTerminated(new PipeRpcError('connection-closed'))
    expect(states).toEqual([
      [true, false, false],
      [true, true, false],
      [true, true, true]
    ])
    expect(sizes).toEqual([2, 1, 0])
    expect(h.processCloseCalls()).toBe(1)
    expect(h.driver.pages()).toEqual([])
    expect(h.driver.isConnected()).toBe(false)
    const kinds = h.sink.events.map((event) => event.kind)
    expect(kinds.slice(0, 3)).toEqual(['pageOpened', 'pageOpened', 'pageOpened'])
    expect(kinds.slice(3)).toEqual(['pageClosed', 'pageClosed', 'pageClosed', 'disconnected'])
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p4', url: 'https://ignored.test/' },
      body: null
    })
    h.server.emitTerminated(new PipeRpcError('connection-closed'))
    await Promise.resolve()
    expect(h.driver.pages()).toEqual([])
    expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
    expect(h.processCloseCalls()).toBe(1)
    expect(h.sink.events).toHaveLength(7)
  })

  it('onTerminated swallows processes.close errors and still notifies all pages', async () => {
    const h = makeBrowserDriver()
    h.setProcessCloseError(new Error('close failed'))
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://one.test/' },
      body: null
    })
    h.server.emitTerminated(new PipeRpcError('connection-closed'))
    await Promise.resolve()
    expect(h.processCloseCalls()).toBe(1)
    expect(h.sink.events.map((event) => event.kind)).toEqual([
      'pageOpened',
      'pageClosed',
      'disconnected'
    ])
  })

  it('pages returns a new array in opening order', () => {
    const h = makeBrowserDriver()
    for (const id of ['p1', 'p2']) {
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: id, url: `https://${id}.test/` },
        body: null
      })
    }
    const copy = h.driver.pages()
    expect(copy.map((page) => page.url)).toEqual(['https://p1.test/', 'https://p2.test/'])
    copy.pop()
    expect(h.driver.pages()).toHaveLength(2)
    expect(h.driver.pages()).not.toBe(copy)
  })
  it('responsive returns false without RPC when disconnected, true/false on success, and false on three errors', async () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://start.test/' },
      body: null
    })
    h.server.emitTerminated(new PipeRpcError('connection-closed'))
    expect(await h.driver.responsive(1)).toBe(false)
    expect(h.server.requests).toHaveLength(0)

    const h2 = makeBrowserDriver()
    h2.server.handler = () => ({
      result: { ok: true, value: { responsive: true } },
      body: Buffer.alloc(0)
    })
    expect(await h2.driver.responsive(2)).toBe(true)
    expect(h2.server.requests[0]?.method).toBe('browser.responsive')
    expect(h2.server.requests[0]?.params).toEqual({ timeout: 2 })
    expect(h2.server.requests[0]?.options?.timeoutMs).toBe(17000)
    expect(h2.server.requests[0]?.options?.reserved).toBe(true)
    h2.server.handler = () => ({
      result: { ok: true, value: { responsive: false } },
      body: Buffer.alloc(0)
    })
    expect(await h2.driver.responsive(3)).toBe(false)

    const errorTags = ['DriverTimeoutError', 'DriverDisconnectedError', 'DriverError']
    for (const tag of errorTags) {
      const h3 = makeBrowserDriver()
      h3.server.handler = () => ({
        result: { ok: false, error: { tag, message: 'failed' } },
        body: Buffer.alloc(0)
      })
      expect(await h3.driver.responsive(1)).toBe(false)
    }

    const h4 = makeBrowserDriver()
    h4.server.handler = () => ({
      result: { ok: false, error: { tag: 'DriverError', message: 'the call was cancelled' } },
      body: Buffer.alloc(0)
    })
    const controller = new AbortController()
    controller.abort()
    const caught = await h4.driver.responsive(1, { signal: controller.signal }).then(
      () => null,
      (reason: unknown) => reason
    )
    expect(caught).toMatchObject({ name: 'DriverError', message: 'the call was cancelled' })
    expect(h4.server.requests[0]?.params).toEqual({ timeout: 1, aborted: true })
    await Promise.resolve()
  })

  it('responsive answers false when the child sends cancellation text but our signal is not aborted', async () => {
    const h = makeBrowserDriver()
    h.server.handler = () => ({
      result: { ok: false, error: { tag: 'DriverError', message: 'the call was cancelled' } },
      body: Buffer.alloc(0)
    })
    expect(await h.driver.responsive(1)).toBe(false)
    const controller = new AbortController()
    expect(await h.driver.responsive(1, { signal: controller.signal })).toBe(false)
  })

  it('processIds sends browser.processIds {}, returns a copy, and propagates errors', async () => {
    const h = makeBrowserDriver()
    const pids = [10, 20, 30]
    h.server.handler = () => ({
      result: { ok: true, value: { pids } },
      body: Buffer.alloc(0)
    })
    const result = await h.driver.processIds()
    expect(result).toEqual([10, 20, 30])
    result.push(40)
    expect(pids).toEqual([10, 20, 30])
    expect(h.server.requests[0]?.method).toBe('browser.processIds')
    expect(h.server.requests[0]?.params).toEqual({})
    expect(h.server.requests[0]?.options?.timeoutMs).toBe(10000)
    expect(h.server.requests[0]?.options?.reserved).toBe(false)
    expect(h.server.requests[0]?.options?.signal).toBeUndefined()

    const h2 = makeBrowserDriver()
    h2.server.handler = () => ({
      result: { ok: false, error: { tag: 'DriverError', message: 'processIds failed' } },
      body: Buffer.alloc(0)
    })
    await expect(h2.driver.processIds()).rejects.toMatchObject({
      name: 'DriverError',
      message: 'processIds failed'
    })
  })

  it('newPage returns the same live page, same recently closed page, or fails protocol for unseen pageId', async () => {
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://start.test/' },
        body: null
      })
      const page = h.driver.pages()[0]
      if (page === undefined) throw new Error('missing page')
      h.server.handler = () => ({
        result: { ok: true, value: { pageId: 'p1', url: 'https://start.test/' } },
        body: Buffer.alloc(0)
      })
      expect(await h.driver.newPage(5)).toBe(page)
      expect(h.sink.events.map((event) => event.kind)).toEqual(['pageOpened'])
    }
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p2', url: 'https://closed.test/' },
        body: null
      })
      const page = h.driver.pages()[0]
      if (page === undefined) throw new Error('missing page')
      h.server.emitNotification({ event: 'page.closed', params: { pageId: 'p2' }, body: null })
      h.server.handler = () => ({
        result: { ok: true, value: { pageId: 'p2', url: 'https://closed.test/' } },
        body: Buffer.alloc(0)
      })
      const returned = await h.driver.newPage(5)
      expect(returned).toBe(page)
      expect(returned.isClosed()).toBe(true)
      expect(h.sink.events.map((event) => event.kind)).toEqual(['pageOpened', 'pageClosed'])
    }
    {
      const h = makeBrowserDriver()
      h.server.handler = () => ({
        result: { ok: true, value: { pageId: 'ghost', url: 'https://ghost.test/' } },
        body: Buffer.alloc(0)
      })
      await expect(h.driver.newPage(5)).rejects.toMatchObject({
        name: 'DriverDisconnectedError',
        message: 'the browser closed unexpectedly'
      })
      expect(h.server.closeCalls).toBe(1)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
    }
  })

  it('downscale handles null, copies result, rejects oversize body via failProtocol, and sends request body', async () => {
    const h = makeBrowserDriver()
    h.server.handler = () => ({
      result: { ok: true, value: { bytes: null } },
      body: Buffer.alloc(0)
    })
    expect(await h.driver.downscale(new Uint8Array([1]), 10)).toBeNull()

    const data = Uint8Array.from([1, 2, 3])
    const responseBody = Buffer.from([4, 5, 6, 7])
    h.server.handler = () => ({
      result: { ok: true, value: { bytes: responseBody.length } },
      body: responseBody
    })
    const result = await h.driver.downscale(data, 10, {})
    expect(result).toEqual(Uint8Array.from([4, 5, 6, 7]))
    if (result === null) throw new Error('expected bytes')
    expect(h.server.requests[1]?.method).toBe('image.downscale')
    expect(h.server.requests[1]?.params).toEqual({ maxBytes: 10 })
    expect(h.server.requests[1]?.options?.body).toBe(data)
    result[0] = 99
    expect(responseBody[0]).toBe(4)

    const h2 = makeBrowserDriver()
    const tooBig = Buffer.from([1, 2, 3, 4])
    h2.server.handler = () => ({
      result: { ok: true, value: { bytes: tooBig.length } },
      body: tooBig
    })
    await expect(h2.driver.downscale(new Uint8Array([1]), 3)).rejects.toMatchObject({
      name: 'DriverDisconnectedError',
      message: 'the browser closed unexpectedly'
    })
    expect(h2.server.closeCalls).toBe(1)
    expect(h2.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
  })

  it('table cleanup: closed page removes dialogs and finished removes downloads; duplicate dialog while open still fails', async () => {
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://one.test/' },
        body: null
      })
      const dialog = { pageId: 'p1', dialogId: 'd1', kind: 'alert', message: 'm', defaultValue: '' }
      h.server.emitNotification({ event: 'dialog.opened', params: dialog, body: null })
      h.server.emitNotification({ event: 'page.closed', params: { pageId: 'p1' }, body: null })
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p2', url: 'https://two.test/' },
        body: null
      })
      h.server.emitNotification({
        event: 'dialog.opened',
        params: { ...dialog, pageId: 'p2' },
        body: null
      })
      expect(h.server.closeCalls).toBe(0)
      expect(h.sink.events.filter((event) => event.kind === 'dialogOpened')).toHaveLength(2)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(0)
    }
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://one.test/' },
        body: null
      })
      const download = {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: 'a.txt',
        url: 'https://a.test/a'
      }
      h.server.emitNotification({ event: 'download.started', params: download, body: null })
      h.server.emitNotification({
        event: 'download.finished',
        params: { downloadId: 'dl1', state: 'completed', receivedBytes: 4 },
        body: null
      })
      h.server.emitNotification({ event: 'download.started', params: download, body: null })
      expect(h.server.closeCalls).toBe(0)
      expect(h.sink.events.filter((event) => event.kind === 'downloadStarted')).toHaveLength(2)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(0)
    }
    {
      const h = makeBrowserDriver()
      h.server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p1', url: 'https://one.test/' },
        body: null
      })
      const dialog = { pageId: 'p1', dialogId: 'd1', kind: 'alert', message: 'm', defaultValue: '' }
      h.server.emitNotification({ event: 'dialog.opened', params: dialog, body: null })
      h.server.emitNotification({ event: 'dialog.opened', params: dialog, body: null })
      expect(h.server.closeCalls).toBe(1)
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(1)
    }
    await Promise.resolve()
  })
  it('each closing method starts closing once and suppresses disconnected on later pipe termination', async () => {
    const methods = [
      {
        name: 'closeContext',
        run: async (h: ReturnType<typeof makeBrowserDriver>) => {
          await h.driver.closeContext()
        }
      },
      {
        name: 'closeBrowser',
        run: async (h: ReturnType<typeof makeBrowserDriver>) => {
          await h.driver.closeBrowser()
        }
      },
      {
        name: 'stop',
        run: async (h: ReturnType<typeof makeBrowserDriver>) => {
          await h.driver.stop()
        }
      },
      {
        name: 'kill',
        run: async (h: ReturnType<typeof makeBrowserDriver>) => {
          await h.driver.kill()
        }
      }
    ]
    for (const method of methods) {
      const h = makeBrowserDriver()
      await method.run(h)
      h.server.emitTerminated(new PipeRpcError('connection-closed'))
      expect(h.sink.events.filter((event) => event.kind === 'disconnected')).toHaveLength(0)
    }
  })

  it('closeContext marks context closed, resolves on disconnected error, rethrows other errors, and cleans remaining pages in reverse', async () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://p1.test/' },
      body: null
    })
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p2', url: 'https://p2.test/' },
      body: null
    })
    const pages = h.driver.pages()
    if (pages.length !== 2) throw new Error('missing pages')
    const p1 = pages[0]
    const p2 = pages[1]
    if (p1 === undefined || p2 === undefined) throw new Error('missing pages')
    await h.driver.closeContext()
    expect(h.server.requests[0]?.method).toBe('browser.closeContext')
    expect(h.server.requests[0]?.params).toEqual({})
    expect(h.server.requests[0]?.options?.timeoutMs).toBe(30000)
    expect(h.server.requests[0]?.options?.reserved).toBe(true)
    expect(h.driver.pages()).toEqual([])
    expect(p1.isClosed()).toBe(true)
    expect(p2.isClosed()).toBe(true)
    expect(
      h.sink.events
        .filter(
          (event): event is Extract<SinkRecord, { kind: 'pageClosed' }> =>
            event.kind === 'pageClosed'
        )
        .map((event) => event.page)
    ).toEqual([p2, p1])
    expect(h.driver.isConnected()).toBe(false)
    expect(h.warnings.length).toBeGreaterThan(0)

    const h2 = makeBrowserDriver()
    h2.server.handler = () => ({
      result: {
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      },
      body: Buffer.alloc(0)
    })
    h2.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p3', url: 'https://p3.test/' },
      body: null
    })
    await expect(h2.driver.closeContext()).resolves.toBeUndefined()
    expect(h2.driver.pages()).toEqual([])
    expect(h2.driver.isConnected()).toBe(false)

    const h3 = makeBrowserDriver()
    h3.server.handler = () => ({
      result: { ok: false, error: { tag: 'DriverError', message: 'context failed' } },
      body: Buffer.alloc(0)
    })
    h3.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p4', url: 'https://p4.test/' },
      body: null
    })
    await expect(h3.driver.closeContext()).rejects.toMatchObject({
      name: 'DriverError',
      message: 'context failed'
    })
    expect(h3.driver.pages()).toHaveLength(1)
    expect(h3.driver.isConnected()).toBe(true)
    expect(h3.server.closeCalls).toBe(0)
  })

  it('closeBrowser runs quit then server.close then processes.close, treats disconnected as normal, and leaves server untouched on quit error', async () => {
    const h = makeBrowserDriver()
    const controller = new AbortController()
    const signal = controller.signal
    h.setCloseImpl(() => {
      expect(h.server.closeCalls).toBe(1)
      return Promise.resolve()
    })
    await h.driver.closeBrowser({ signal })
    expect(h.server.requests.map((request) => request.method)).toEqual(['browser.quit'])
    expect(h.server.requests[0]?.params).toEqual({})
    expect(h.server.requests[0]?.options?.timeoutMs).toBe(30000)
    expect(h.server.requests[0]?.options?.reserved).toBe(true)
    expect(h.server.requests[0]?.options?.signal).toBe(signal)
    expect(h.server.closeCalls).toBe(1)
    expect(h.processCloseCalls()).toBe(1)

    const h2 = makeBrowserDriver()
    h2.server.handler = () => ({
      result: {
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      },
      body: Buffer.alloc(0)
    })
    await expect(h2.driver.closeBrowser()).resolves.toBeUndefined()
    expect(h2.server.requests.map((request) => request.method)).toEqual(['browser.quit'])
    expect(h2.server.closeCalls).toBe(1)
    expect(h2.processCloseCalls()).toBe(1)

    const h3 = makeBrowserDriver()
    h3.server.handler = () => ({
      result: { ok: false, error: { tag: 'DriverError', message: 'quit failed' } },
      body: Buffer.alloc(0)
    })
    h3.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://p1.test/' },
      body: null
    })
    await expect(h3.driver.closeBrowser()).rejects.toMatchObject({
      name: 'DriverError',
      message: 'quit failed'
    })
    expect(h3.server.closeCalls).toBe(0)
    expect(h3.processCloseCalls()).toBe(0)
    expect(h3.driver.pages()).toHaveLength(1)
    expect(h3.driver.isConnected()).toBe(true)

    const h4 = makeBrowserDriver()
    h4.setExited(false)
    await expect(h4.driver.closeBrowser()).rejects.toMatchObject({
      name: 'DriverError',
      message: 'the call failed',
      detail: 'the browser processes did not exit'
    })
    expect(h4.server.closeCalls).toBe(1)
    expect(h4.processCloseCalls()).toBe(1)
  })

  it('closeBrowser rejects with cancellation on abort while processes.close keeps running', async () => {
    const h = makeBrowserDriver()
    let resolveClose: (value?: unknown) => void = () => undefined
    const deferred = new Promise<unknown>((resolve) => {
      resolveClose = resolve
    })
    let closeStartedResolve: () => void = () => undefined
    const closeStarted = new Promise<void>((resolve) => {
      closeStartedResolve = resolve
    })
    let closeFinished = false
    deferred.then(() => {
      closeFinished = true
    })
    h.setCloseImpl(() => {
      closeStartedResolve()
      return deferred
    })
    const controller = new AbortController()
    const cancel = new WaitCancelledError()
    const closing = h.driver.closeBrowser({ signal: controller.signal })
    await closeStarted
    controller.abort(cancel)
    await expect(closing).rejects.toBe(cancel)
    expect(h.processCloseCalls()).toBe(1)
    expect(closeFinished).toBe(false)
    resolveClose()
    await deferred
    expect(closeFinished).toBe(true)
  })

  it('stop sends no RPC, closes server and processes once, and rejects when processes did not exit', async () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://p1.test/' },
      body: null
    })
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p2', url: 'https://p2.test/' },
      body: null
    })
    const pages = h.driver.pages()
    if (pages.length !== 2) throw new Error('missing pages')
    const p1 = pages[0]
    const p2 = pages[1]
    if (p1 === undefined || p2 === undefined) throw new Error('missing pages')
    await h.driver.stop()
    expect(h.server.requests).toHaveLength(0)
    expect(h.server.closeCalls).toBe(1)
    expect(h.processCloseCalls()).toBe(1)
    expect(
      h.sink.events
        .filter(
          (event): event is Extract<SinkRecord, { kind: 'pageClosed' }> =>
            event.kind === 'pageClosed'
        )
        .map((event) => event.page)
    ).toEqual([p2, p1])
    expect(h.driver.pages()).toEqual([])
    await h.driver.stop()
    expect(h.server.closeCalls).toBe(1)
    expect(h.processCloseCalls()).toBe(1)

    const h2 = makeBrowserDriver()
    h2.setExited(false)
    await expect(h2.driver.stop()).rejects.toMatchObject({
      name: 'DriverError',
      message: 'the call failed',
      detail: 'the browser processes did not exit'
    })
  })

  it('kill returns the same promise, runs once, resolves on kill failure with warning, and follows exited()', async () => {
    const h = makeBrowserDriver()
    h.server.emitNotification({
      event: 'page.opened',
      params: { pageId: 'p1', url: 'https://p1.test/' },
      body: null
    })
    const p1 = h.driver.kill()
    const p2 = h.driver.kill()
    expect(p2).toBe(p1)
    await expect(p1).resolves.toBeUndefined()
    expect(h.killCalls()).toBe(1)
    expect(h.server.closeCalls).toBe(1)
    expect(h.driver.pages()).toEqual([])

    const h2 = makeBrowserDriver()
    h2.setKillImpl(() => {
      throw new Error('kill boom')
    })
    await expect(h2.driver.kill()).resolves.toBeUndefined()
    expect(h2.killCalls()).toBe(1)
    expect(h2.server.closeCalls).toBe(1)
    expect(h2.warnings.some((warning) => warning.includes('kill'))).toBe(true)

    const h3 = makeBrowserDriver()
    h3.setExited(false)
    expect(h3.driver.exited()).toBe(false)
    h3.setExited(true)
    expect(h3.driver.exited()).toBe(true)
  })

  it('closing still sends live-only pageClosed callbacks but never disconnected', async () => {
    const server = new FakeRpcPipeServer()
    const sink = new LiveOnlySink()
    let resolveClose: (response: BrowserPipeResponse) => void = () => undefined
    server.handler = () =>
      new Promise<BrowserPipeResponse>((resolve) => {
        resolveClose = resolve
      })
    let closeCalls = 0
    const processes: RemoteLaunchedProcess = {
      exited: () => true,
      kill: async () => undefined,
      close: () => {
        closeCalls += 1
        return Promise.resolve()
      }
    }
    const warnings: string[] = []
    const logger: RemoteRpcLogger = {
      debug: () => undefined,
      warning: (message: string, ..._rest: unknown[]) => {
        warnings.push(message)
      }
    }
    const records = makeRecords()
    const driver = new RemoteBrowserDriver({
      server,
      sink,
      records: records.source,
      processes,
      logger
    })
    for (const id of ['p1', 'p2', 'p3']) {
      server.emitNotification({
        event: 'page.opened',
        params: { pageId: id, url: `https://${id}.test/` },
        body: null
      })
    }
    const pages = driver.pages()
    if (pages.length !== 3) throw new Error('missing pages')
    const p1 = pages[0]
    const p2 = pages[1]
    const p3 = pages[2]
    if (p1 === undefined || p2 === undefined || p3 === undefined) {
      throw new Error('missing pages')
    }
    const closing = driver.closeContext()
    server.emitNotification({
      event: 'page.closed',
      params: { pageId: 'p1' },
      body: null
    })
    expect(sink.pageClosedPages).toEqual([p1])
    resolveClose({ result: { ok: true, value: {} }, body: Buffer.alloc(0) })
    await closing
    expect(sink.pageClosedPages).toEqual([p1, p3, p2])
    server.emitTerminated(new PipeRpcError('connection-closed'))
    expect(sink.disconnectedCalls).toBe(0)
    expect(closeCalls).toBe(0)
    expect(warnings.length).toBeGreaterThan(0)
  })
  it('configure sends browser.configure with viewport and signal and rejects ok=false', async () => {
    const h = makeBrowserDriver()
    h.server.handler = () => ({
      result: { ok: true, value: { ok: true } },
      body: Buffer.alloc(0)
    })
    const controller = new AbortController()
    await h.driver.configure(
      { proxyPort: 4321, viewport: [800, 600] },
      { signal: controller.signal }
    )
    expect(h.server.requests[0]?.method).toBe('browser.configure')
    expect(h.server.requests[0]?.params).toEqual({
      proxyPort: 4321,
      viewport: { width: 800, height: 600 }
    })
    expect(h.server.requests[0]?.options?.timeoutMs).toBe(10000)
    expect(h.server.requests[0]?.options?.reserved).toBe(false)
    expect(h.server.requests[0]?.options?.signal).toBe(controller.signal)

    h.server.handler = () => ({
      result: { ok: true, value: { ok: false } },
      body: Buffer.alloc(0)
    })
    await expect(
      h.driver.configure({ proxyPort: 4321, viewport: { width: 800, height: 600 } })
    ).rejects.toMatchObject({ name: 'DriverError', message: 'the call failed' })
  })
})
