/* eslint-disable @typescript-eslint/no-empty-function -- Fake event sinks ignore events these tests do not observe. */
import { describe, expect, it } from 'vitest'
import { BrowserLaunchError, DriverError } from './agentThreadBrowserErrors'
import { NETWORK_ARGS } from './agentThreadBrowserLaunch'
import type { ProfileLease } from './agentThreadBrowserManagedProfiles'
import { PipeRpcError } from './agentThreadBrowserPipeCodec'
import type {
  BrowserPipeNotification,
  BrowserPipeRequestOptions,
  BrowserPipeResponse,
  BrowserPipeServerOptions,
  BrowserPipeServerState
} from './agentThreadBrowserPipeServer'
import type {
  BrowserChildEnvInput,
  BrowserCloseResult,
  BrowserProcessLauncher,
  BrowserProcessSession
} from './agentThreadBrowserProcess'
import type {
  DialogDriver,
  DownloadDriver,
  EventSink,
  LaunchedProcesses,
  LaunchPlan,
  PageDriver
} from './agentThreadBrowserProtocol'
import type { ProxyRecordSource } from './agentThreadBrowserRemoteDriver'
import {
  createRemoteSessionDriver,
  REMOTE_LAUNCH_REASONS,
  type RemoteLaunchPipeServer,
  type RemoteSessionDriverDeps
} from './agentThreadBrowserRemoteLaunch'

class FakeClock {
  private nextId = 1
  private nowMs = 0
  private readonly timers = new Map<number, { at: number; fn: () => void }>()

  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId
    this.nextId += 1
    this.timers.set(id, { at: this.nowMs + ms, fn })
    return id
  }

  clearTimer = (handle: unknown): void => {
    if (typeof handle === 'number') this.timers.delete(handle)
  }

  advance(ms: number): void {
    const target = this.nowMs + ms
    for (;;) {
      let nextId: number | null = null
      let nextAt = 0
      for (const [id, timer] of this.timers) {
        if (timer.at > target) continue
        if (nextId === null || timer.at < nextAt) {
          nextId = id
          nextAt = timer.at
        }
      }
      if (nextId === null) break
      const timer = this.timers.get(nextId)
      this.timers.delete(nextId)
      this.nowMs = nextAt
      if (timer !== undefined) timer.fn()
    }
    this.nowMs = target
  }

  pendingTimers(): number {
    return this.timers.size
  }
}

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 30; index += 1) await Promise.resolve()
}

const closeResult = (): BrowserCloseResult => ({
  graceful: true,
  killed: false,
  exitCode: 0,
  signal: null,
  nativeEmpty: true,
  closeTimedOut: false,
  exitTimedOut: false,
  survivors: []
})

class FakeProcessSession implements BrowserProcessSession {
  readonly pid = 1234
  readonly events: string[]
  closeCalls = 0
  killCalls = 0
  exitedValue = false
  closeImpl: (() => Promise<BrowserCloseResult>) | null = null
  killImpl: (() => Promise<BrowserCloseResult>) | null = null

  constructor(events: string[]) {
    this.events = events
  }

  close(): Promise<BrowserCloseResult> {
    this.closeCalls += 1
    this.events.push('session.close')
    if (this.closeImpl !== null) return this.closeImpl()
    this.exitedValue = true
    return Promise.resolve(closeResult())
  }

  killNow(): Promise<BrowserCloseResult> {
    this.killCalls += 1
    this.events.push('session.killNow')
    if (this.killImpl !== null) return this.killImpl()
    this.exitedValue = true
    return Promise.resolve(closeResult())
  }

  exited(): boolean {
    return this.exitedValue
  }
}

type FakeHandler = (
  params: unknown,
  options: BrowserPipeRequestOptions | undefined
) => BrowserPipeResponse | Promise<BrowserPipeResponse>

type FakeServerHooks = Readonly<{
  listen?: () => Promise<void>
  handshake?: () => Promise<void>
  /** Like the real BrowserPipeServer.close() (PipeServer.ts:484-506): notify termination. */
  closeEmitsTermination?: boolean
}>

const okResponse = (value: unknown, body: Buffer = Buffer.alloc(0)): BrowserPipeResponse => ({
  result: { ok: true, value },
  body
})

const errorResponse = (tag: string, message: string): BrowserPipeResponse => ({
  result: { ok: false, error: { tag, message } },
  body: Buffer.alloc(0)
})

class FakeLaunchPipeServer implements RemoteLaunchPipeServer {
  readonly events: string[]
  readonly requests: Array<{
    method: string
    params: unknown
    options: BrowserPipeRequestOptions | undefined
  }> = []
  readonly hooks: FakeServerHooks
  stateValue: BrowserPipeServerState = 'idle'
  listenCalls = 0
  handshakeCalls = 0
  closeCalls = 0
  nextPageId = 0
  notificationListener: ((notification: BrowserPipeNotification) => void) | null = null
  terminationListener: ((failure: PipeRpcError) => void) | null = null
  private readonly handlers = new Map<string, FakeHandler>()

  constructor(events: string[], hooks: FakeServerHooks) {
    this.events = events
    this.hooks = hooks
  }

  get state(): BrowserPipeServerState {
    return this.stateValue
  }

  setHandler(method: string, handler: FakeHandler): void {
    this.handlers.set(method, handler)
  }

  listen(): Promise<void> {
    this.listenCalls += 1
    this.events.push('server.listen')
    const pending = this.hooks.listen === undefined ? Promise.resolve() : this.hooks.listen()
    return pending.then(() => {
      if (this.stateValue === 'idle') this.stateValue = 'handshaking'
    })
  }

  waitForHandshake(): Promise<void> {
    this.handshakeCalls += 1
    this.events.push('server.handshake')
    const pending = this.hooks.handshake === undefined ? Promise.resolve() : this.hooks.handshake()
    return pending.then(
      () => {
        this.stateValue = 'ready'
      },
      (error) => {
        this.stateValue = 'dead'
        throw error
      }
    )
  }

  request(
    method: string,
    params?: unknown,
    options?: BrowserPipeRequestOptions
  ): Promise<BrowserPipeResponse> {
    this.events.push(`request:${method}`)
    this.requests.push({ method, params, options })
    const handler = this.handlers.get(method)
    if (handler !== undefined) return Promise.resolve(handler(params, options))
    return this.defaultRequest(method)
  }

  private defaultRequest(method: string): Promise<BrowserPipeResponse> {
    if (method === 'browser.configure') return Promise.resolve(okResponse({ ok: true }))
    if (method === 'browser.newPage') {
      const pageId = `p${this.nextPageId}`
      this.nextPageId += 1
      const url = `https://${pageId}.test/`
      this.emitNotification({
        event: 'page.opened',
        params: { pageId, url },
        body: null
      })
      return Promise.resolve(okResponse({ pageId, url }))
    }
    if (method === 'image.downscale') return Promise.resolve(okResponse({ bytes: null }))
    return Promise.resolve(okResponse(null))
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
    this.events.push('server.close')
    const wasOpen = this.stateValue !== 'closed' && this.stateValue !== 'dead'
    this.stateValue = 'closed'
    if (wasOpen && this.hooks.closeEmitsTermination === true) {
      this.emitTerminated(new PipeRpcError('connection-closed'))
    }
  }
}

class LaunchTestSink implements EventSink {
  readonly events: string[]
  launchStartedCalls = 0
  launchStartedExited: boolean | null = null
  readonly pageOpenedPages: PageDriver[] = []
  pageClosedCalls = 0
  disconnectedCalls = 0

  constructor(events: string[]) {
    this.events = events
  }

  launchStarted(processes: LaunchedProcesses): void {
    this.launchStartedCalls += 1
    this.launchStartedExited = processes.exited()
    this.events.push('launchStarted')
  }

  pageOpened(page: PageDriver): void {
    this.pageOpenedPages.push(page)
    this.events.push('pageOpened')
  }

  pageClosed(_page: PageDriver): void {
    this.pageClosedCalls += 1
    this.events.push('pageClosed')
  }

  dialogOpened(_page: PageDriver, _dialog: DialogDriver): void {}
  downloadStarted(_page: PageDriver, _download: DownloadDriver): void {}
  navigationStarted(_page: PageDriver, _url?: string | null): void {}
  windowOpening(_page: PageDriver): void {}
  popupOpened(_opener: PageDriver, _page: PageDriver): void {}

  disconnected(): void {
    this.disconnectedCalls += 1
    this.events.push('disconnected')
  }
}

type HarnessOptions = Readonly<{
  events?: string[]
  listen?: () => Promise<void>
  handshake?: () => Promise<void>
  prepareProfile?: () => Promise<ProfileLease>
  proxyRecords?: (proxyServerUrl: string) => ProxyRecordSource | undefined
  launch?: (env: BrowserChildEnvInput, session: FakeProcessSession) => BrowserProcessSession
  session?: FakeProcessSession
  closeEmitsTermination?: boolean
}>

const validPlan = (): LaunchPlan => ({
  candidates: [{ label: 'bundled chromium', executablePath: null, channel: null }],
  headless: true,
  args: [...NETWORK_ARGS],
  proxyServer: 'http://127.0.0.1:4321',
  viewport: [800, 600],
  profileDir: null,
  deviceScaleFactor: 1,
  timeoutS: 2
})

const createHarness = (options: HarnessOptions = {}) => {
  const clock = new FakeClock()
  const events = options.events ?? []
  const servers: FakeLaunchPipeServer[] = []
  const serverOptions: BrowserPipeServerOptions[] = []
  const envs: BrowserChildEnvInput[] = []
  const perLaunch: Array<{ requestGracefulClose: () => void }> = []
  const sessions: FakeProcessSession[] = []
  let leaseReleases = 0
  let prepareCalls = 0
  const proxyUrls: string[] = []
  const randomCalls: number[] = []
  const records: ProxyRecordSource = { mark: () => 0, since: () => [] }
  const lease: ProfileLease = {
    dir: 'C:/profile/test',
    release: () => {
      leaseReleases += 1
      events.push('lease.release')
    }
  }
  const logger = {
    debug: (_message: string, ..._rest: unknown[]) => undefined,
    warning: (_message: string, ..._rest: unknown[]) => undefined
  }
  const sink = new LaunchTestSink(events)
  const deps: RemoteSessionDriverDeps = {
    createPipeServer: (serverOptionsValue: BrowserPipeServerOptions) => {
      events.push('createPipeServer')
      serverOptions.push(serverOptionsValue)
      const server = new FakeLaunchPipeServer(events, {
        listen: options.listen,
        handshake: options.handshake,
        closeEmitsTermination: options.closeEmitsTermination
      })
      servers.push(server)
      return server
    },
    makeLauncher: (perLaunchValue) => {
      events.push('makeLauncher')
      perLaunch.push(perLaunchValue)
      const session = options.session ?? new FakeProcessSession(events)
      sessions.push(session)
      const launcher: BrowserProcessLauncher = {
        launch: (env) => {
          events.push('spawn')
          envs.push(env)
          if (options.launch !== undefined) return options.launch(env, session)
          return session
        }
      }
      return launcher
    },
    prepareProfile: async () => {
      prepareCalls += 1
      events.push('prepareProfile')
      if (options.prepareProfile !== undefined) return await options.prepareProfile()
      return lease
    },
    proxyRecords: (proxyServerUrl) => {
      events.push('proxyRecords')
      proxyUrls.push(proxyServerUrl)
      if (options.proxyRecords !== undefined) return options.proxyRecords(proxyServerUrl)
      return records
    },
    logger,
    randomHex: (bytes) => {
      randomCalls.push(bytes)
      events.push(`randomHex:${bytes}`)
      if (bytes === 16) return 'a'.repeat(32)
      const count = randomCalls.filter((value) => value === 32).length
      return count === 1 ? 'b'.repeat(64) : 'c'.repeat(64)
    },
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (handle) => clock.clearTimer(handle)
  }
  const result = createRemoteSessionDriver(deps)
  return {
    result,
    deps,
    clock,
    events,
    servers,
    serverOptions,
    envs,
    perLaunch,
    sessions,
    sink,
    leaseReleases: () => leaseReleases,
    prepareCalls: () => prepareCalls,
    proxyUrls,
    randomCalls
  }
}

const outcomeOf = async <T>(promise: Promise<T>): Promise<unknown> =>
  await promise.then(
    () => null,
    (error: unknown) => error
  )

describe('B6b-3-3d RemoteLaunch', () => {
  it('success path follows the full launch order and passes env, configure, newPage and options', async () => {
    const h = createHarness()
    const controller = new AbortController()
    const launch = h.result.driver.launch(validPlan(), h.sink, { signal: controller.signal })
    const driver = await launch
    h.events.push('returned')
    expect(h.events).toEqual([
      'proxyRecords',
      'randomHex:16',
      'randomHex:32',
      'randomHex:32',
      'createPipeServer',
      'server.listen',
      'prepareProfile',
      'makeLauncher',
      'launchStarted',
      'spawn',
      'server.handshake',
      'request:browser.configure',
      'request:browser.newPage',
      'pageOpened',
      'returned'
    ])
    expect(h.leaseReleases()).toBe(0)
    expect(h.sink.launchStartedCalls).toBe(1)
    expect(h.sink.launchStartedExited).toBe(true)
    expect(driver.isConnected()).toBe(true)
    expect(driver.pages()).toHaveLength(1)
    expect(h.serverOptions[0]).toMatchObject({
      pipeName: `\\\\.\\pipe\\magicpot-browser-${'a'.repeat(32)}`,
      nonce: 'b'.repeat(64),
      handshakeTimeoutMs: 2000
    })
    expect(h.envs[0]).toEqual({
      pipe: `\\\\.\\pipe\\magicpot-browser-${'a'.repeat(32)}`,
      nonce: 'b'.repeat(64),
      profile: 'C:/profile/test',
      completionNonce: 'c'.repeat(64)
    })
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    const configure = server.requests.find((request) => request.method === 'browser.configure')
    expect(configure?.params).toEqual({
      proxyPort: 4321,
      viewport: { width: 800, height: 600 }
    })
    expect(configure?.options?.timeoutMs).toBe(10000)
    expect(configure?.options?.reserved).toBe(false)
    expect(configure?.options?.signal).toBe(controller.signal)
    const newPage = server.requests.find((request) => request.method === 'browser.newPage')
    expect(newPage?.params).toEqual({ timeout: 2 })
    expect(newPage?.options?.signal).toBe(controller.signal)
  })

  const invalidPlans: Array<{
    name: string
    make: (base: LaunchPlan) => LaunchPlan
    reason: string
  }> = [
    {
      name: 'empty candidates',
      make: (base) => ({ ...base, candidates: [] }),
      reason: REMOTE_LAUNCH_REASONS.candidates
    },
    {
      name: 'wrong candidate label',
      make: (base) => ({
        ...base,
        candidates: [{ label: 'system chrome', executablePath: null, channel: null }]
      }),
      reason: REMOTE_LAUNCH_REASONS.candidates
    },
    {
      name: 'candidate with executablePath',
      make: (base) => ({
        ...base,
        candidates: [{ label: 'bundled chromium', executablePath: 'C:/chrome.exe', channel: null }]
      }),
      reason: REMOTE_LAUNCH_REASONS.candidates
    },
    {
      name: 'candidate with channel',
      make: (base) => ({
        ...base,
        candidates: [{ label: 'bundled chromium', executablePath: null, channel: 'chrome' }]
      }),
      reason: REMOTE_LAUNCH_REASONS.candidates
    },
    {
      name: 'headless false',
      make: (base) => ({ ...base, headless: false }),
      reason: REMOTE_LAUNCH_REASONS.headless
    },
    {
      name: 'args mismatch',
      make: (base) => ({ ...base, args: ['--disable-quic'] }),
      reason: REMOTE_LAUNCH_REASONS.args
    },
    {
      name: 'proxyServer not exact localhost',
      make: (base) => ({ ...base, proxyServer: 'http://localhost:4321' }),
      reason: REMOTE_LAUNCH_REASONS.proxyServer
    },
    {
      name: 'proxyServer port zero',
      make: (base) => ({ ...base, proxyServer: 'http://127.0.0.1:0' }),
      reason: REMOTE_LAUNCH_REASONS.proxyServer
    },
    {
      name: 'viewport invalid',
      make: (base) => ({ ...base, viewport: [0, 600] }),
      reason: REMOTE_LAUNCH_REASONS.viewport
    },
    {
      name: 'profileDir set',
      make: (base) => ({ ...base, profileDir: 'C:/profile' }),
      reason: REMOTE_LAUNCH_REASONS.profileDir
    },
    {
      name: 'deviceScaleFactor 2',
      make: (base) => ({ ...base, deviceScaleFactor: 2 }),
      reason: REMOTE_LAUNCH_REASONS.deviceScaleFactor
    },
    {
      name: 'timeoutS zero',
      make: (base) => ({ ...base, timeoutS: 0 }),
      reason: REMOTE_LAUNCH_REASONS.timeout
    }
  ]
  it.each(invalidPlans)(
    'plan validation rejects $name before server/profile/spawn',
    async ({ make, reason }) => {
      const h = createHarness()
      const plan = make(validPlan())
      const error = await outcomeOf(h.result.driver.launch(plan, h.sink))
      expect(error).toBeInstanceOf(BrowserLaunchError)
      expect(error).toMatchObject({
        message: `the browser failed to start (tried bundled chromium: ${reason})`
      })
      expect(h.prepareCalls()).toBe(0)
      expect(h.servers).toHaveLength(0)
      expect(h.sink.launchStartedCalls).toBe(0)
    }
  )

  it('missing proxyRecords fails before prepareProfile/server/spawn/launchStarted', async () => {
    const h = createHarness({ proxyRecords: () => undefined })
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.proxyRecords})`
    })
    expect(h.proxyUrls).toEqual(['http://127.0.0.1:4321'])
    expect(h.prepareCalls()).toBe(0)
    expect(h.servers).toHaveLength(0)
    expect(h.sink.launchStartedCalls).toBe(0)
  })

  it('listen failure closes the server without prepareProfile or launchStarted', async () => {
    const h = createHarness({ listen: () => Promise.reject(new Error('listen boom')) })
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.listen})`
    })
    expect(h.servers[0]?.closeCalls).toBe(1)
    expect(h.prepareCalls()).toBe(0)
    expect(h.sink.launchStartedCalls).toBe(0)
  })

  it('prepareProfile failure closes the server without launchStarted', async () => {
    const h = createHarness({
      prepareProfile: () => Promise.reject(new Error('profile boom'))
    })
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.prepareProfile})`
    })
    expect(h.servers[0]?.closeCalls).toBe(1)
    expect(h.sink.launchStartedCalls).toBe(0)
    expect(h.perLaunch).toHaveLength(0)
  })

  it.each([
    ['listen', { listen: () => Promise.reject(new Error('listen boom')) }],
    ['prepareProfile', { prepareProfile: () => Promise.reject(new Error('profile boom')) }],
    [
      'spawn',
      {
        launch: (): BrowserProcessSession => {
          throw new Error('spawn boom')
        }
      }
    ],
    ['handshake', { handshake: () => Promise.reject(new Error('handshake boom')) }]
  ] satisfies ReadonlyArray<readonly [string, HarnessOptions]>)(
    'a %s failure closes its own pipe without reporting an unexpected disconnect',
    async (_step, failure) => {
      const h = createHarness({ ...failure, closeEmitsTermination: true })
      const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
      expect(error).toBeInstanceOf(BrowserLaunchError)
      expect(h.servers[0]?.closeCalls).toBeGreaterThanOrEqual(1)
      expect(h.sink.disconnectedCalls).toBe(0)
    }
  )

  it('spawn failure releases the lease once and abandons', async () => {
    const h = createHarness({
      launch: () => {
        throw new Error('spawn boom')
      }
    })
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.spawn})`
    })
    expect(h.sink.launchStartedCalls).toBe(1)
    expect(h.servers[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('handshake failure abandons and wraps the fixed reason', async () => {
    const h = createHarness({
      handshake: () => Promise.reject(new PipeRpcError('handshake-failed'))
    })
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.handshakeFailed})`
    })
    expect(h.sink.launchStartedCalls).toBe(1)
    expect(h.servers[0]?.closeCalls).toBe(1)
    expect(h.sessions[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('handshake timeout waits up to CLEANUP_TIMEOUT_S for the pending handshake then abandons', async () => {
    const h = createHarness({
      handshake: () => new Promise<void>(() => undefined)
    })
    const outcome = outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    await flushMicrotasks()
    expect(h.servers[0]?.handshakeCalls).toBe(1)
    h.clock.advance(2000)
    await flushMicrotasks()
    expect(h.sessions[0]?.closeCalls).toBe(0)
    h.clock.advance(9999)
    await flushMicrotasks()
    expect(h.sessions[0]?.closeCalls).toBe(0)
    h.clock.advance(1)
    await flushMicrotasks()
    const error = await outcome
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.handshakeTimeout})`
    })
    expect(h.sessions[0]?.closeCalls).toBe(1)
    expect(h.servers[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('configure failure abandons and wraps the fixed reason', async () => {
    const h = createHarness()
    const launch = h.result.driver.launch(validPlan(), h.sink)
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    server.setHandler('browser.configure', () => errorResponse('DriverError', 'configure failed'))
    const error = await outcomeOf(launch)
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.configure})`
    })
    expect(server.requests.map((request) => request.method)).toEqual([
      'browser.configure',
      'browser.closeContext',
      'browser.quit'
    ])
    expect(server.closeCalls).toBe(1)
    expect(h.sessions[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('newPage failure is rethrown unchanged after abandon', async () => {
    const h = createHarness()
    const launch = h.result.driver.launch(validPlan(), h.sink)
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    server.setHandler('browser.newPage', () => errorResponse('DriverError', 'new page failed'))
    const error = await outcomeOf(launch)
    expect(error).not.toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({ name: 'DriverError', message: 'new page failed' })
    expect(server.requests.map((request) => request.method)).toEqual([
      'browser.configure',
      'browser.newPage',
      'browser.closeContext',
      'browser.quit'
    ])
    expect(server.closeCalls).toBe(1)
    expect(h.sessions[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('abort during handshake abandons and throws the same signal.reason object', async () => {
    const h = createHarness({
      handshake: () => new Promise<void>(() => undefined)
    })
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    const outcome = outcomeOf(
      h.result.driver.launch(validPlan(), h.sink, { signal: controller.signal })
    )
    await flushMicrotasks()
    expect(h.servers[0]?.handshakeCalls).toBe(1)
    controller.abort(reason)
    await flushMicrotasks()
    expect(h.sessions[0]?.closeCalls).toBe(0)
    h.clock.advance(10000)
    await flushMicrotasks()
    expect(await outcome).toBe(reason)
    expect(h.sessions[0]?.closeCalls).toBe(1)
    expect(h.servers[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('another abort during abandon does not interrupt cleanup', async () => {
    const h = createHarness()
    const controller = new AbortController()
    const reason = new Error('cancelled during abandon')
    const launch = h.result.driver.launch(validPlan(), h.sink, {
      signal: controller.signal
    })
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    server.setHandler('browser.configure', () => errorResponse('DriverError', 'configure failed'))
    server.setHandler(
      'browser.closeContext',
      () => new Promise<BrowserPipeResponse>(() => undefined)
    )
    const outcome = outcomeOf(launch)
    await flushMicrotasks()
    expect(server.requests.some((request) => request.method === 'browser.closeContext')).toBe(true)
    controller.abort(reason)
    await flushMicrotasks()
    h.clock.advance(10000)
    await flushMicrotasks()
    expect(await outcome).toBe(reason)
    expect(server.closeCalls).toBe(1)
    expect(h.sessions[0]?.closeCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
  })

  it('a stuck abandon step is bounded by ABANDON_TIMEOUT_S', async () => {
    const events: string[] = []
    const session = new FakeProcessSession(events)
    session.closeImpl = () => new Promise<BrowserCloseResult>(() => undefined)
    const h = createHarness({ events, session })
    const launch = h.result.driver.launch(validPlan(), h.sink)
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    server.setHandler('browser.configure', () => errorResponse('DriverError', 'configure failed'))
    const outcome = outcomeOf(launch)
    await flushMicrotasks()
    await flushMicrotasks()
    expect(h.sessions[0]?.closeCalls).toBe(1)
    h.clock.advance(59999)
    await flushMicrotasks()
    expect(h.clock.pendingTimers()).toBeGreaterThan(0)
    h.clock.advance(1)
    await flushMicrotasks()
    const error = await outcome
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.configure})`
    })
    expect(server.closeCalls).toBe(1)
  })

  it('each launch gets its own launcher and per-launch graceful close only closes its own server', async () => {
    const h = createHarness()
    const driver1 = await h.result.driver.launch(validPlan(), h.sink)
    const driver2 = await h.result.driver.launch(validPlan(), h.sink)
    expect(driver1).not.toBe(driver2)
    expect(h.perLaunch).toHaveLength(2)
    expect(h.servers).toHaveLength(2)
    const first = h.perLaunch[0]
    const second = h.perLaunch[1]
    const server1 = h.servers[0]
    const server2 = h.servers[1]
    if (
      first === undefined ||
      second === undefined ||
      server1 === undefined ||
      server2 === undefined
    ) {
      throw new Error('missing launcher')
    }
    first.requestGracefulClose()
    expect(server1.closeCalls).toBe(1)
    expect(server2.closeCalls).toBe(0)
    second.requestGracefulClose()
    expect(server1.closeCalls).toBe(1)
    expect(server2.closeCalls).toBe(1)
  })

  it('skips newPage when the driver already has a page after configure', async () => {
    const h = createHarness()
    const launch = h.result.driver.launch(validPlan(), h.sink)
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    server.setHandler('browser.configure', () => {
      server.emitNotification({
        event: 'page.opened',
        params: { pageId: 'p-pre', url: 'https://pre.test/' },
        body: null
      })
      return okResponse({ ok: true })
    })
    const driver = await launch
    expect(server.requests.some((request) => request.method === 'browser.newPage')).toBe(false)
    expect(driver.pages()).toHaveLength(1)
    expect(driver.pages()[0]?.url).toBe('https://pre.test/')
  })

  it('currentDownscaler is null before launch, delegates to the launched driver, and becomes null after disconnect', async () => {
    const h = createHarness()
    expect(h.result.currentDownscaler()).toBeNull()
    const driver = await h.result.driver.launch(validPlan(), h.sink)
    expect(driver).toBeDefined()
    const delegate = h.result.currentDownscaler()
    if (delegate === null) throw new Error('missing downscaler')
    expect(await delegate(Uint8Array.from([1, 2, 3]), 10)).toBeNull()
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    expect(server.requests.map((request) => request.method)).toEqual([
      'browser.configure',
      'browser.newPage',
      'image.downscale'
    ])
    server.emitTerminated(new PipeRpcError('connection-closed'))
    await flushMicrotasks()
    expect(h.result.currentDownscaler()).toBeNull()
  })
  it('drops disconnected while handshake is pending when the server terminates, then fails handshake', async () => {
    let rejectHandshake: (reason?: unknown) => void = () => undefined
    const pendingHandshake = new Promise<void>((_resolve, reject) => {
      rejectHandshake = reject
    })
    const h = createHarness({ handshake: () => pendingHandshake })
    const outcome = outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    await flushMicrotasks()
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    expect(server.handshakeCalls).toBe(1)
    server.emitTerminated(new PipeRpcError('connection-closed'))
    rejectHandshake(new PipeRpcError('handshake-failed'))
    await flushMicrotasks()
    const error = await outcome
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.handshakeFailed})`
    })
    expect(h.sink.disconnectedCalls).toBe(0)
    expect(h.leaseReleases()).toBe(1)
  })

  it('forwards disconnected after handshake when the server terminates during configure', async () => {
    let finishConfigure: (response: BrowserPipeResponse) => void = () => undefined
    const configureResponse = new Promise<BrowserPipeResponse>((resolve) => {
      finishConfigure = resolve
    })
    const h = createHarness()
    const launch = h.result.driver.launch(validPlan(), h.sink)
    const server = h.servers[0]
    if (server === undefined) throw new Error('missing server')
    server.setHandler('browser.configure', () => configureResponse)
    await flushMicrotasks()
    expect(server.requests.some((request) => request.method === 'browser.configure')).toBe(true)
    server.emitTerminated(new PipeRpcError('connection-closed'))
    await flushMicrotasks()
    expect(h.sink.disconnectedCalls).toBe(1)
    finishConfigure({
      result: { ok: false, error: { tag: 'DriverError', message: 'configure failed' } },
      body: Buffer.alloc(0)
    })
    const error = await outcomeOf(launch)
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.configure})`
    })
    expect(h.sink.disconnectedCalls).toBe(1)
    expect(h.leaseReleases()).toBe(1)
    expect(server.closeCalls).toBeGreaterThanOrEqual(1)
  })
})
