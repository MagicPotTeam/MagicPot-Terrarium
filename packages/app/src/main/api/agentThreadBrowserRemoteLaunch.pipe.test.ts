/* eslint-disable @typescript-eslint/no-empty-function -- Fake event sinks ignore events these tests do not observe. */
import { connect as netConnect } from 'node:net'
import { describe, expect, it } from 'vitest'
import { BrowserLaunchError } from './agentThreadBrowserErrors'
import { DriverError } from './agentThreadBrowserErrors'
import { BROWSER_RPC_MAX_MESSAGE_BYTES, BROWSER_RPC_METHOD_LIMITS } from './agentThreadBrowserRpc'
import { NETWORK_ARGS } from './agentThreadBrowserLaunch'
import type { ProfileLease } from './agentThreadBrowserManagedProfiles'
import { BrowserPipeClient, type PipeRequestHandler } from './agentThreadBrowserPipeClient'
import type { PipeSocketLike } from './agentThreadBrowserPipeCodec'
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

  pendingTimers(): number {
    return this.timers.size
  }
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

class PipeTestSink implements EventSink {
  readonly pages: PageDriver[] = []
  launchStartedCalls = 0
  disconnectedCalls = 0

  launchStarted(_processes: LaunchedProcesses): void {
    this.launchStartedCalls += 1
  }

  pageOpened(page: PageDriver): void {
    this.pages.push(page)
  }

  pageClosed(_page: PageDriver): void {}
  dialogOpened(_page: PageDriver, _dialog: DialogDriver): void {}
  downloadStarted(_page: PageDriver, _download: DownloadDriver): void {}
  navigationStarted(_page: PageDriver, _url?: string | null): void {}
  windowOpening(_page: PageDriver): void {}
  popupOpened(_opener: PageDriver, _page: PageDriver): void {}

  disconnected(): void {
    this.disconnectedCalls += 1
  }
}

type FakePipeBrowserOptions = Readonly<{
  wrongNonce?: boolean
  disconnectBeforeHandshake?: boolean
}>

type FakePipeBrowser = Readonly<{
  session: BrowserProcessSession
  client: BrowserPipeClient
  connected: Promise<void>
  quitReceived(): boolean
  titleCalls(): number
  closeCalls(): number
  configureParams(): unknown
}>

const createFakePipeBrowser = (
  env: BrowserChildEnvInput,
  options: FakePipeBrowserOptions = {}
): FakePipeBrowser => {
  let quit = false
  let titles = 0
  let closes = 0
  let exited = false
  let configure: unknown = null
  let clientRef: BrowserPipeClient | null = null
  const pageId = 'p1'
  const url = 'https://pipe.test/'
  const handlers: Record<string, PipeRequestHandler> = {
    'browser.configure': (params) => {
      configure = params
      return { result: { ok: true, value: { ok: true } } }
    },
    'browser.newPage': async () => {
      const active = clientRef
      if (active === null)
        return { result: { ok: false, error: { code: 'handler-error', message: 'no client' } } }
      await active.notify('page.opened', { pageId, url })
      return { result: { ok: true, value: { pageId, url } } }
    },
    'browser.quit': () => {
      quit = true
      return { result: { ok: true, value: null } }
    },
    'page.title': () => {
      titles += 1
      return { result: { ok: true, value: { title: 'Pipe title' } } }
    }
  }
  let connectOption: ((pipeName: string) => PipeSocketLike) | undefined
  if (options.disconnectBeforeHandshake === true) {
    connectOption = (pipeName: string): PipeSocketLike => {
      const socket = netConnect(pipeName)
      socket.once('connect', () => {
        socket.destroy()
      })
      return socket
    }
  }
  const client = new BrowserPipeClient({
    pipeName: env.pipe,
    nonce: options.wrongNonce === true ? 'f'.repeat(64) : env.nonce,
    handlers,
    ...(connectOption === undefined ? {} : { connect: connectOption }),
    onDisconnected: () => {
      exited = true
    }
  })
  clientRef = client
  const connected = client.connect().catch(() => undefined)
  const session: BrowserProcessSession = {
    pid: 1234,
    exited: () => exited,
    close: async () => {
      closes += 1
      exited = true
      client.close()
      return closeResult()
    },
    killNow: async () => {
      exited = true
      client.close()
      return closeResult()
    }
  }
  return {
    session,
    client,
    connected,
    quitReceived: () => quit,
    titleCalls: () => titles,
    closeCalls: () => closes,
    configureParams: () => configure
  }
}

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

const setupPipeDriver = (browserOptions: FakePipeBrowserOptions = {}) => {
  const clock = new FakeClock()
  const sink = new PipeTestSink()
  const browsers: FakePipeBrowser[] = []
  let leaseReleases = 0
  const lease: ProfileLease = {
    dir: 'C:/profile/pipe-test',
    release: () => {
      leaseReleases += 1
    }
  }
  const records: ProxyRecordSource = { mark: () => 0, since: () => [] }
  const launcher: BrowserProcessLauncher = {
    launch: (env) => {
      const browser = createFakePipeBrowser(env, browserOptions)
      browsers.push(browser)
      return browser.session
    }
  }
  const deps: RemoteSessionDriverDeps = {
    makeLauncher: () => launcher,
    prepareProfile: async () => lease,
    proxyRecords: () => records,
    logger: { debug: () => undefined, warning: () => undefined },
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (handle) => clock.clearTimer(handle)
  }
  const result = createRemoteSessionDriver(deps)
  return { result, clock, sink, browsers, leaseReleases: () => leaseReleases }
}

const outcomeOf = async <T>(promise: Promise<T>): Promise<unknown> =>
  await promise.then(
    () => null,
    (error: unknown) => error
  )

describe('B6b-3-3e RemoteLaunch real pipe integration', () => {
  it('succeeds through a real named pipe, calls title, and closes cleanly with no disconnected', async () => {
    const h = setupPipeDriver()
    const driver = await h.result.driver.launch(validPlan(), h.sink)
    expect(driver.pages()).toHaveLength(1)
    const page = driver.pages()[0]
    if (page === undefined) throw new Error('missing page')
    expect(page.url).toBe('https://pipe.test/')
    expect(await page.title(1)).toBe('Pipe title')
    const browser = h.browsers[0]
    if (browser === undefined) throw new Error('missing browser')
    expect(browser.titleCalls()).toBe(1)
    expect(browser.configureParams()).toEqual({
      proxyPort: 4321,
      viewport: { width: 800, height: 600 }
    })
    await driver.closeBrowser()
    expect(browser.quitReceived()).toBe(true)
    expect(browser.client.state).toBe('closed')
    expect(driver.exited()).toBe(true)
    expect(driver.isConnected()).toBe(false)
    expect(h.sink.disconnectedCalls).toBe(0)
    expect(h.clock.pendingTimers()).toBe(0)
    expect(h.leaseReleases()).toBe(1)
  })

  it('fails with the handshake reason when the nonce is wrong and releases the lease once', async () => {
    const h = setupPipeDriver({ wrongNonce: true })
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.handshakeFailed})`
    })
    expect(h.leaseReleases()).toBe(1)
    expect(h.sink.disconnectedCalls).toBe(0)
    expect(h.clock.pendingTimers()).toBe(0)
  })

  it('handles a client that disconnects right after connecting before handshake, abandoning without leftover timers', async () => {
    const h = setupPipeDriver({ disconnectBeforeHandshake: true })
    const started = Date.now()
    const error = await outcomeOf(h.result.driver.launch(validPlan(), h.sink))
    const elapsed = Date.now() - started
    expect(error).toBeInstanceOf(BrowserLaunchError)
    expect(error).toMatchObject({
      message: `the browser failed to start (tried bundled chromium: ${REMOTE_LAUNCH_REASONS.handshakeFailed})`
    })
    expect(h.browsers[0]?.closeCalls()).toBeGreaterThanOrEqual(1)
    expect(h.sink.disconnectedCalls).toBe(0)
    expect(h.leaseReleases()).toBe(1)
    expect(h.clock.pendingTimers()).toBe(0)
    expect(elapsed).toBeLessThan(5000)
  })
})

const setupOversizeReplyDriver = () => {
  const clock = new FakeClock()
  const sink = new PipeTestSink()
  let leaseReleases = 0
  const lease: ProfileLease = {
    dir: 'C:/profile/pipe-oversize',
    release: () => {
      leaseReleases += 1
    }
  }
  const records: ProxyRecordSource = { mark: () => 0, since: () => [] }
  let titleCalls = 0
  let screenshotCalls = 0
  const launcher: BrowserProcessLauncher = {
    launch: (env) => {
      let clientRef: BrowserPipeClient | null = null
      let exited = false
      const pageId = 'p1'
      const url = 'https://pipe.test/'
      const handlers: Record<string, PipeRequestHandler> = {
        'browser.configure': () => ({ result: { ok: true, value: { ok: true } } }),
        'browser.newPage': async () => {
          const active = clientRef
          if (active === null) {
            return { result: { ok: false, error: { code: 'handler-error', message: 'no client' } } }
          }
          await active.notify('page.opened', { pageId, url })
          return { result: { ok: true, value: { pageId, url } } }
        },
        'page.screenshot': () => {
          screenshotCalls += 1
          const body = Buffer.alloc(BROWSER_RPC_METHOD_LIMITS['page.screenshot'] + 1)
          return {
            result: { ok: true, value: { bytes: body.length } },
            body
          }
        },
        'page.title': () => {
          titleCalls += 1
          return { result: { ok: true, value: { title: 'Still alive' } } }
        },
        'browser.quit': () => ({ result: { ok: true, value: null } })
      }
      const client = new BrowserPipeClient({
        pipeName: env.pipe,
        nonce: env.nonce,
        handlers,
        maxMessageBytes: BROWSER_RPC_MAX_MESSAGE_BYTES,
        methodLimits: BROWSER_RPC_METHOD_LIMITS,
        maxOutboundQueueBytes: 2 * BROWSER_RPC_MAX_MESSAGE_BYTES + 16 * 1024 * 1024,
        onDisconnected: () => {
          exited = true
        }
      })
      clientRef = client
      void client.connect().catch(() => undefined)
      return {
        pid: 1234,
        exited: () => exited,
        close: async () => {
          exited = true
          client.close()
          return closeResult()
        },
        killNow: async () => {
          exited = true
          client.close()
          return closeResult()
        }
      }
    }
  }
  const deps: RemoteSessionDriverDeps = {
    makeLauncher: () => launcher,
    prepareProfile: async () => lease,
    proxyRecords: () => records,
    logger: { debug: () => undefined, warning: () => undefined },
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (handle) => clock.clearTimer(handle)
  }
  const result = createRemoteSessionDriver(deps)
  return {
    result,
    clock,
    sink,
    leaseReleases: () => leaseReleases,
    titleCalls: () => titleCalls,
    screenshotCalls: () => screenshotCalls
  }
}

describe('B6b-3 C1 child oversize reply over real pipe', () => {
  it('turns an oversized screenshot reply into message too large while keeping the pipe alive', async () => {
    const h = setupOversizeReplyDriver()
    const driver = await h.result.driver.launch(validPlan(), h.sink)
    const page = driver.pages()[0]
    if (page === undefined) throw new Error('missing page')
    const error = await outcomeOf(
      page.screenshot({
        fullPage: false,
        maxHeight: 1000,
        imageType: 'png',
        timeout: 1
      })
    )
    expect(error).toBeInstanceOf(DriverError)
    expect(error).toMatchObject({
      name: 'DriverError',
      message: 'the call failed',
      detail: 'message too large'
    })
    expect(h.screenshotCalls()).toBe(1)
    expect(await page.title(1)).toBe('Still alive')
    expect(h.titleCalls()).toBe(1)
    expect(h.sink.disconnectedCalls).toBe(0)
    expect(driver.isConnected()).toBe(true)
    await driver.stop()
    expect(h.leaseReleases()).toBe(1)
    expect(h.clock.pendingTimers()).toBe(0)
  })
})
