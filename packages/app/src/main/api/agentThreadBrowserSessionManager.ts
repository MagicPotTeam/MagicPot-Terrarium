/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/builtins/plugins/browser/plugin.py` and
 * `src/kohakuterrarium/builtins/plugins/browser/retired.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the session option names
 * and the handling and log texts of retired sessions. Modified for MagicPot.
 */
import type { BrowserOptions } from './agentThreadBrowserOptions'
import type { Directory, WriteCheck } from './agentThreadBrowserDownloads'
import type { ExternalCheck } from './agentThreadBrowserPolicy'
import type { Driver } from './agentThreadBrowserProtocol'
import type { ManagedProfiles, ProfileLease } from './agentThreadBrowserManagedProfiles'
import type { DownscaleDelegate } from './agentThreadBrowserNodeCpuOffload'
import type { SessionConfig } from './agentThreadBrowserSession'
import {
  createSessionCpuOffload,
  type SharedCpuPoolHolder
} from './agentThreadBrowserSessionCpuOffload'
import type { ProxyFactory, SessionLogger } from './agentThreadBrowserSessionLifecycle'
import { createBrowserSessionLogger, type BrowserLogBase } from './agentThreadBrowserSessionLog'
import { CLOSED } from './agentThreadBrowserSessionTypes'

export type ManagedSession = Readonly<{
  readonly state: string
  readonly closeTimeout: number
  close(): Promise<void>
}>

export type SessionDriver = Readonly<{
  driver: Driver
  currentDownscaler(): DownscaleDelegate | null
}>

export type BrowserSessionManagerDeps<S extends ManagedSession> = Readonly<{
  createSession(options: BrowserOptions, config: SessionConfig): S
  createSessionDriver(input: {
    prepareProfile: () => Promise<ProfileLease>
    logger: SessionLogger
  }): SessionDriver
  profiles: ManagedProfiles
  proxyFactory: ProxyFactory
  cpuPool: SharedCpuPoolHolder
  logBase: BrowserLogBase
  downloadsDirFor(threadId: string): Directory
  externalCheckFor(threadId: string): ExternalCheck
  writeCheckFor(threadId: string): WriteCheck
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}>

export type BrowserSessionManager<S extends ManagedSession> = Readonly<{
  acquire(threadId: string, options: BrowserOptions): Promise<S>
  retire(threadId: string): void
  closeSession(threadId: string): Promise<void>
  closeAll(): Promise<void>
  dispose(): Promise<void>
}>

type SessionRecord<S> = {
  session: S
  leases: Set<ProfileLease>
  logger: SessionLogger
}

type RetiredEntry = {
  closeTimeout: number
  finished: boolean
  done: Promise<void>
}

const SETTLE_MARGIN_S = 1.0

const sameStringArray = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

const sameSecrets = (
  left: Readonly<Record<string, Readonly<{ env: string; origins: readonly string[] }>>>,
  right: Readonly<Record<string, Readonly<{ env: string; origins: readonly string[] }>>>
): boolean => {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false
    const a = left[key]
    const b = right[key]
    if (a === undefined || b === undefined) return false
    if (a.env !== b.env || !sameStringArray(a.origins, b.origins)) return false
  }
  return true
}

export const sameBrowserOptions = (left: BrowserOptions, right: BrowserOptions): boolean => {
  if (left === right) return true
  if (
    left.headless !== right.headless ||
    left.channel !== right.channel ||
    left.executablePath !== right.executablePath ||
    left.profileDir !== right.profileDir ||
    left.allowLoopback !== right.allowLoopback ||
    left.allowPrivate !== right.allowPrivate ||
    left.navTimeoutS !== right.navTimeoutS ||
    left.actionTimeoutS !== right.actionTimeoutS ||
    left.snapshotMaxChars !== right.snapshotMaxChars ||
    left.idleCloseS !== right.idleCloseS
  )
    return false
  if (left.viewport.length !== right.viewport.length) return false
  for (let index = 0; index < left.viewport.length; index += 1) {
    if (left.viewport[index] !== right.viewport[index]) return false
  }
  if (!sameStringArray(left.allowHosts, right.allowHosts)) return false
  if (!sameStringArray(left.blockHosts, right.blockHosts)) return false
  return sameSecrets(left.secrets, right.secrets)
}

export const createBrowserSessionManager = <S extends ManagedSession>(
  deps: BrowserSessionManagerDeps<S>
): BrowserSessionManager<S> => {
  const sessions = new Map<string, SessionRecord<S>>()
  const threadOptions = new Map<string, BrowserOptions>()
  const retired = new Map<string, Set<RetiredEntry>>()
  let nextScope = 1
  let disposed = false
  let disposePromise: Promise<void> | null = null
  const managerLogger = createBrowserSessionLogger(deps.logBase, 'manager')

  const releaseLeases = (record: SessionRecord<S>): void => {
    const leases = [...record.leases]
    record.leases.clear()
    for (const lease of leases) {
      try {
        lease.release()
      } catch {
        // lease release is best effort and idempotent
      }
    }
  }

  const startRetire = (threadId: string, record: SessionRecord<S>): RetiredEntry => {
    const entry: RetiredEntry = {
      closeTimeout: record.session.closeTimeout,
      finished: false,
      done: Promise.resolve()
    }
    const entries = retired.get(threadId) ?? new Set<RetiredEntry>()
    retired.set(threadId, entries)
    entries.add(entry)
    let closeCall: Promise<void>
    try {
      closeCall = Promise.resolve(record.session.close())
    } catch (error) {
      closeCall = Promise.reject(error)
    }
    entry.done = closeCall
      .then(
        () => undefined,
        (error: unknown) => {
          record.logger.warning('Closing a browser session failed', error)
        }
      )
      .then(() => {
        try {
          releaseLeases(record)
        } finally {
          entry.finished = true
          entries.delete(entry)
          if (entries.size === 0) retired.delete(threadId)
        }
      })
    return entry
  }

  const settleThread = async (threadId: string): Promise<void> => {
    const entries = retired.get(threadId)
    if (entries === undefined || entries.size === 0) return
    const snapshot = [...entries]
    const boundMs =
      (Math.max(...snapshot.map((entry) => entry.closeTimeout)) + SETTLE_MARGIN_S) * 1000
    let timedOut = false
    let timer: unknown = null
    const timeout = new Promise<void>((resolve) => {
      timer = deps.setTimer(() => {
        timedOut = true
        resolve()
      }, boundMs)
    })
    await Promise.race([Promise.all(snapshot.map((entry) => entry.done)), timeout])
    deps.clearTimer(timer)
    if (timedOut) {
      const pending = snapshot.filter((entry) => !entry.finished).length
      if (pending > 0)
        managerLogger.warning('A browser session did not finish closing in time', pending)
    }
  }

  const createNewSession = (threadId: string, options: BrowserOptions): SessionRecord<S> => {
    const leases = new Set<ProfileLease>()
    const scope = `session-${nextScope}`
    nextScope += 1
    const logger = createBrowserSessionLogger(deps.logBase, scope)
    const prepareProfile = async (): Promise<ProfileLease> => {
      const lease = await deps.profiles.prepareProfile()
      const wrapped: ProfileLease = Object.freeze({
        dir: lease.dir,
        release(): void {
          leases.delete(wrapped)
          lease.release()
        }
      })
      leases.add(wrapped)
      return wrapped
    }
    const sessionDriver = deps.createSessionDriver({ prepareProfile, logger })
    const cpuOffload = createSessionCpuOffload({
      shared: deps.cpuPool,
      currentDownscaler: sessionDriver.currentDownscaler
    })
    const config: SessionConfig = {
      driver: sessionDriver.driver,
      proxyFactory: deps.proxyFactory,
      downloadsDir: deps.downloadsDirFor(threadId),
      externalCheck: deps.externalCheckFor(threadId),
      writeCheck: deps.writeCheckFor(threadId),
      logger,
      cpuOffload
    }
    const session = deps.createSession(options, config)
    return { session, leases, logger }
  }

  const retire = (threadId: string): void => {
    const record = sessions.get(threadId)
    if (record === undefined || record.session.state === CLOSED) return
    sessions.delete(threadId)
    startRetire(threadId, record)
  }

  const acquire = async (threadId: string, options: BrowserOptions): Promise<S> => {
    if (disposed) throw new Error('the browser manager is disposed')
    const previous = threadOptions.get(threadId)
    if (previous === undefined) {
      threadOptions.set(threadId, options)
    } else if (!sameBrowserOptions(previous, options)) {
      retire(threadId)
      threadOptions.set(threadId, options)
    }
    await settleThread(threadId)
    // dispose() may have begun while we waited; a session made now would escape its closeAll.
    if (disposed) throw new Error('the browser manager is disposed')
    const existing = sessions.get(threadId)
    if (existing !== undefined && existing.session.state !== CLOSED) return existing.session
    const created = createNewSession(threadId, options)
    sessions.set(threadId, created)
    return created.session
  }

  const closeSession = async (threadId: string): Promise<void> => {
    const record = sessions.get(threadId)
    if (record !== undefined) {
      let failed = false
      let failure: unknown = null
      try {
        await record.session.close()
      } catch (error) {
        failed = true
        failure = error
      } finally {
        releaseLeases(record)
      }
      await settleThread(threadId)
      if (failed) throw failure
      return
    }
    await settleThread(threadId)
  }

  const closeAll = async (): Promise<void> => {
    const ids = new Set<string>()
    for (const id of sessions.keys()) ids.add(id)
    for (const id of retired.keys()) ids.add(id)
    await Promise.allSettled([...ids].map((id) => closeSession(id)))
  }

  const dispose = (): Promise<void> => {
    if (disposePromise !== null) return disposePromise
    disposed = true
    disposePromise = closeAll()
      .then(() => deps.cpuPool.terminate())
      .then(() => undefined)
    return disposePromise
  }

  return Object.freeze({ acquire, retire, closeSession, closeAll, dispose })
}
