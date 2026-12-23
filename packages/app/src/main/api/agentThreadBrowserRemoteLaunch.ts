/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/driver.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the launch failure handling and its error texts. Modified for
 * MagicPot.
 */
/**
 * B6b-3 segment 3d: RemoteLaunch — turns the MAIN session driver seam into one
 * RemoteBrowserDriver per launch (pipe, launcher, handshake, configure, first page, abandon).
 */
import { randomBytes } from 'node:crypto'
import { BrowserLaunchError } from './agentThreadBrowserErrors'
import { NETWORK_ARGS } from './agentThreadBrowserLaunch'
import type { ProfileLease } from './agentThreadBrowserManagedProfiles'
import type { DownscaleDelegate } from './agentThreadBrowserNodeCpuOffload'
import {
  BROWSER_PIPE_PREFIX,
  BrowserPipeServer,
  type BrowserPipeServerOptions
} from './agentThreadBrowserPipeServer'
import type { BrowserProcessLauncher, BrowserProcessSession } from './agentThreadBrowserProcess'
import type { Driver, DriverCallOptions, EventSink, LaunchPlan } from './agentThreadBrowserProtocol'
import { remotePipeServerOptions, type RemoteRpcServer } from './agentThreadBrowserRemoteRpc'
import {
  RemoteBrowserDriver,
  type ProxyRecordSource,
  type RemoteLaunchedProcess
} from './agentThreadBrowserRemoteDriver'

export type RemoteLaunchPipeServer = RemoteRpcServer & {
  listen(): Promise<void>
  waitForHandshake(): Promise<void>
}

export type RemoteLaunchLogger = Readonly<{
  debug(message: string, ...rest: unknown[]): void
  warning(message: string, ...rest: unknown[]): void
}>

export type RemoteSessionDriverDeps = Readonly<{
  createPipeServer?: (options: BrowserPipeServerOptions) => RemoteLaunchPipeServer
  makeLauncher: (perLaunch: { requestGracefulClose: () => void }) => BrowserProcessLauncher
  prepareProfile: () => Promise<ProfileLease>
  proxyRecords: (proxyServerUrl: string) => ProxyRecordSource | undefined
  logger: RemoteLaunchLogger
  randomHex?: (bytes: number) => string
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}>

export type RemoteSessionDriverResult = Readonly<{
  driver: Driver
  currentDownscaler(): DownscaleDelegate | null
}>

export const REMOTE_LAUNCH_REASONS = Object.freeze({
  candidates: 'no bundled chromium',
  headless: 'headless mode is required',
  args: 'network arguments do not match',
  proxyServer: 'proxy server is invalid',
  viewport: 'viewport is invalid',
  profileDir: 'persistent profiles are not supported',
  deviceScaleFactor: 'device scale factor is invalid',
  timeout: 'launch timeout is invalid',
  proxyRecords: 'proxy records are not registered',
  listen: 'browser pipe could not listen',
  prepareProfile: 'browser profile could not be prepared',
  spawn: 'browser process could not start',
  handshakeFailed: 'browser connection failed',
  handshakeTimeout: 'browser connection timed out',
  configure: 'browser could not be configured'
})

const CLEANUP_TIMEOUT_MS = 10_000
const ABANDON_TIMEOUT_MS = 60_000
const PIPE_RANDOM_BYTES = 16
const NONCE_RANDOM_BYTES = 32

const defaultRandomHex = (bytes: number): string => randomBytes(bytes).toString('hex')

const launchFailure = (reason: string): BrowserLaunchError =>
  new BrowserLaunchError(`the browser failed to start (tried bundled chromium: ${reason})`)

type ParsedPlan = Readonly<{
  proxyPort: number
  viewport: readonly [number, number]
  timeoutS: number
  timeoutMs: number
}>

const parseLaunchPlan = (plan: LaunchPlan): ParsedPlan => {
  const candidates = plan.candidates
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.candidates)
  }
  const first = candidates[0]
  if (
    first === undefined ||
    first.label !== 'bundled chromium' ||
    (first.executablePath !== null && first.executablePath !== undefined) ||
    (first.channel !== null && first.channel !== undefined)
  ) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.candidates)
  }
  if (plan.headless !== true) throw launchFailure(REMOTE_LAUNCH_REASONS.headless)
  if (!Array.isArray(plan.args) || plan.args.length !== NETWORK_ARGS.length) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.args)
  }
  for (let index = 0; index < NETWORK_ARGS.length; index += 1) {
    if (plan.args[index] !== NETWORK_ARGS[index]) {
      throw launchFailure(REMOTE_LAUNCH_REASONS.args)
    }
  }
  const proxyMatch =
    typeof plan.proxyServer === 'string'
      ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(plan.proxyServer)
      : null
  if (proxyMatch === null || proxyMatch[1] === undefined) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.proxyServer)
  }
  const proxyPort = Number(proxyMatch[1])
  if (!Number.isSafeInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.proxyServer)
  }
  const viewport = plan.viewport
  if (!Array.isArray(viewport) || viewport.length !== 2) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.viewport)
  }
  const width = viewport[0]
  const height = viewport[1]
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.viewport)
  }
  if (plan.profileDir !== null && plan.profileDir !== undefined) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.profileDir)
  }
  if (plan.deviceScaleFactor !== 1) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.deviceScaleFactor)
  }
  const timeoutS = plan.timeoutS
  if (typeof timeoutS !== 'number' || !Number.isFinite(timeoutS) || timeoutS <= 0) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.timeout)
  }
  const timeoutMs = Math.ceil(timeoutS * 1000)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw launchFailure(REMOTE_LAUNCH_REASONS.timeout)
  }
  const parsedViewport: readonly [number, number] = [width, height]
  return Object.freeze({
    proxyPort,
    viewport: parsedViewport,
    timeoutS,
    timeoutMs
  })
}

type HandshakeOutcome = 'ready' | 'failed' | 'timeout' | 'aborted'

export const createRemoteSessionDriver = (
  deps: RemoteSessionDriverDeps
): RemoteSessionDriverResult => {
  const createPipeServer =
    deps.createPipeServer ?? ((options: BrowserPipeServerOptions) => new BrowserPipeServer(options))
  const randomHex = deps.randomHex ?? defaultRandomHex
  let currentDriver: RemoteBrowserDriver | null = null
  let currentDownscale: DownscaleDelegate | null = null

  const launch = async (
    plan: LaunchPlan,
    sink: EventSink,
    options?: DriverCallOptions
  ): Promise<RemoteBrowserDriver> => {
    const parsed = parseLaunchPlan(plan)
    let records: ProxyRecordSource | undefined
    try {
      records = deps.proxyRecords(plan.proxyServer)
    } catch {
      records = undefined
    }
    if (records === undefined) throw launchFailure(REMOTE_LAUNCH_REASONS.proxyRecords)
    const signal = options?.signal
    if (signal?.aborted) throw signal.reason

    const pipeName = `${BROWSER_PIPE_PREFIX}${randomHex(PIPE_RANDOM_BYTES)}`
    const nonce = randomHex(NONCE_RANDOM_BYTES)
    const completionNonce = randomHex(NONCE_RANDOM_BYTES)
    let server: RemoteLaunchPipeServer
    try {
      server = createPipeServer(remotePipeServerOptions(pipeName, nonce, parsed.timeoutMs))
    } catch {
      throw launchFailure(REMOTE_LAUNCH_REASONS.listen)
    }

    let session: BrowserProcessSession | null = null
    let lease: ProfileLease | null = null
    let leaseReleased = false
    const releaseLease = (): void => {
      if (leaseReleased) return
      leaseReleased = true
      const active = lease
      lease = null
      if (active !== null) {
        try {
          active.release()
        } catch {
          /* profile release is best effort */
        }
      }
    }
    const closeWithLease = (): Promise<unknown> => {
      const active = session
      if (active === null) return Promise.resolve()
      let pending: Promise<unknown>
      try {
        pending = Promise.resolve(active.close())
      } catch (error) {
        releaseLease()
        return Promise.reject(error)
      }
      return pending.then(
        (value) => {
          releaseLease()
          return value
        },
        (error) => {
          releaseLease()
          throw error
        }
      )
    }
    const killWithLease = (): Promise<void> => {
      const active = session
      if (active === null) return Promise.resolve()
      let pending: Promise<unknown>
      try {
        pending = Promise.resolve(active.killNow())
      } catch (error) {
        releaseLease()
        return Promise.reject(error)
      }
      return pending.then(
        (_value) => {
          releaseLease()
        },
        (error) => {
          releaseLease()
          throw error
        }
      )
    }
    const processes: RemoteLaunchedProcess = {
      exited: () => (session === null ? true : session.exited()),
      kill: killWithLease,
      close: closeWithLease
    }
    // KT attaches its context close listener only once launch has a browser/context
    // (driver.py:626-632, :930-939). Before that, failures are launch errors only and must not
    // reach sink.disconnected(); after the handshake, forward it as the attached driver does.
    let handshakeReady = false
    const gatedSink: EventSink = {
      launchStarted: (processes) => {
        sink.launchStarted(processes)
      },
      pageOpened: (page) => {
        sink.pageOpened(page)
      },
      pageClosed: (page) => {
        sink.pageClosed(page)
      },
      dialogOpened: (page, dialog) => {
        sink.dialogOpened(page, dialog)
      },
      downloadStarted: (page, download) => {
        sink.downloadStarted(page, download)
      },
      navigationStarted: (page, url) => {
        sink.navigationStarted(page, url)
      },
      windowOpening: (page) => {
        sink.windowOpening(page)
      },
      popupOpened: (opener, page) => {
        sink.popupOpened(opener, page)
      },
      disconnected: () => {
        if (handshakeReady) sink.disconnected()
      }
    }
    const driver = new RemoteBrowserDriver({
      server,
      sink: gatedSink,
      records,
      processes,
      logger: deps.logger
    })

    // Close through the driver so it is marked closing first: the real PipeServer.close()
    // notifies termination synchronously (PipeServer.ts:484-506), and a pipe we close ourselves
    // must not reach the sink as an unexpected disconnect (design §7 D13). stop()'s synchronous
    // part (beginClosing, server.close) runs before this returns; before spawn it waits on nothing.
    const closeServerQuietly = (): void => {
      try {
        void driver.stop().catch(() => undefined)
      } catch {
        /* closing a half-built pipe is best effort */
      }
    }

    let handshakePromise: Promise<void> | null = null
    let handshakeSettled = false

    const withTimeout = (promise: Promise<unknown>, timeoutMs: number): Promise<void> =>
      new Promise<void>((resolve) => {
        let settled = false
        let timerSet = false
        let timer: unknown = null
        const finish = (): void => {
          if (settled) return
          settled = true
          if (timerSet) {
            deps.clearTimer(timer)
            timerSet = false
          }
          resolve()
        }
        timer = deps.setTimer(finish, timeoutMs)
        timerSet = true
        promise.then(
          () => finish(),
          () => finish()
        )
      })

    const quietly = async (operation: () => Promise<unknown>): Promise<void> => {
      try {
        await operation()
      } catch {
        /* cleanup steps are best effort */
      }
    }

    const abandonSteps = async (): Promise<void> => {
      if (handshakePromise !== null && !handshakeSettled) {
        await withTimeout(handshakePromise, CLEANUP_TIMEOUT_MS)
      }
      if (server.state === 'ready') {
        let closingContext: Promise<unknown>
        try {
          closingContext = driver.closeContext()
        } catch {
          closingContext = Promise.resolve()
        }
        await withTimeout(closingContext, CLEANUP_TIMEOUT_MS)
      }
      await quietly(() => driver.closeBrowser())
      await quietly(() => driver.stop())
      if (!processes.exited()) {
        await quietly(() => driver.kill())
      }
    }

    const runAbandon = async (): Promise<void> => {
      const steps = abandonSteps()
      void steps.catch(() => undefined)
      await withTimeout(steps, ABANDON_TIMEOUT_MS)
    }

    const waitForHandshake = (): Promise<HandshakeOutcome> => {
      let handshake: Promise<void>
      try {
        handshake = server.waitForHandshake()
      } catch {
        handshakeSettled = true
        return Promise.resolve('failed')
      }
      handshakePromise = handshake
      handshake.then(
        () => {
          handshakeSettled = true
        },
        () => {
          handshakeSettled = true
        }
      )
      return new Promise<HandshakeOutcome>((resolve) => {
        let settled = false
        let timerSet = false
        let timer: unknown = null
        const onAbort = (): void => {
          finish('aborted')
        }
        const finish = (outcome: HandshakeOutcome): void => {
          if (settled) return
          settled = true
          if (timerSet) {
            deps.clearTimer(timer)
            timerSet = false
          }
          signal?.removeEventListener('abort', onAbort)
          resolve(outcome)
        }
        if (signal?.aborted) {
          finish('aborted')
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        timer = deps.setTimer(() => finish('timeout'), parsed.timeoutMs)
        timerSet = true
        handshake.then(
          () => finish('ready'),
          () => finish('failed')
        )
      })
    }

    try {
      await server.listen()
    } catch {
      closeServerQuietly()
      if (signal?.aborted) throw signal.reason
      throw launchFailure(REMOTE_LAUNCH_REASONS.listen)
    }

    let profile: ProfileLease
    try {
      profile = await deps.prepareProfile()
      lease = profile
    } catch {
      closeServerQuietly()
      if (signal?.aborted) throw signal.reason
      throw launchFailure(REMOTE_LAUNCH_REASONS.prepareProfile)
    }
    if (signal?.aborted) {
      releaseLease()
      closeServerQuietly()
      throw signal.reason
    }

    let launcher: BrowserProcessLauncher
    try {
      launcher = deps.makeLauncher({
        requestGracefulClose: () => {
          server.close()
        }
      })
    } catch {
      releaseLease()
      closeServerQuietly()
      throw launchFailure(REMOTE_LAUNCH_REASONS.spawn)
    }

    try {
      sink.launchStarted(processes)
      session = launcher.launch({
        pipe: pipeName,
        nonce,
        profile: profile.dir,
        completionNonce
      })
    } catch {
      releaseLease()
      await runAbandon()
      if (signal?.aborted) throw signal.reason
      throw launchFailure(REMOTE_LAUNCH_REASONS.spawn)
    }

    const handshakeOutcome = await waitForHandshake()
    if (handshakeOutcome !== 'ready') {
      await runAbandon()
      if (signal?.aborted) throw signal.reason
      if (handshakeOutcome === 'failed') {
        throw launchFailure(REMOTE_LAUNCH_REASONS.handshakeFailed)
      }
      throw launchFailure(REMOTE_LAUNCH_REASONS.handshakeTimeout)
    }
    handshakeReady = true
    if (signal?.aborted) {
      await runAbandon()
      throw signal.reason
    }

    try {
      await driver.configure({ proxyPort: parsed.proxyPort, viewport: parsed.viewport }, { signal })
    } catch {
      await runAbandon()
      if (signal?.aborted) throw signal.reason
      throw launchFailure(REMOTE_LAUNCH_REASONS.configure)
    }
    if (signal?.aborted) {
      await runAbandon()
      throw signal.reason
    }

    if (driver.pages().length === 0) {
      try {
        await driver.newPage(parsed.timeoutS, { signal })
      } catch (error) {
        await runAbandon()
        if (signal?.aborted) throw signal.reason
        throw error
      }
    }
    if (signal?.aborted) {
      await runAbandon()
      throw signal.reason
    }

    currentDriver = driver
    currentDownscale = driver.downscale.bind(driver)
    return driver
  }

  const driver: Driver = {
    launch
  }

  return {
    driver,
    currentDownscaler(): DownscaleDelegate | null {
      if (currentDriver === null || currentDownscale === null) return null
      if (!currentDriver.isConnected()) return null
      return currentDownscale
    }
  }
}
