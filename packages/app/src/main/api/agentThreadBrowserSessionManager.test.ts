import { describe, expect, it, vi } from 'vitest'
import { BrowserOptions } from './agentThreadBrowserOptions'
import { DriverDisconnectedError } from './agentThreadBrowserErrors'
import type { ManagedProfiles, ProfileLease } from './agentThreadBrowserManagedProfiles'
import type { DownscaleDelegate } from './agentThreadBrowserNodeCpuOffload'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'
import type { SessionConfig } from './agentThreadBrowserSession'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'
import { CLOSED } from './agentThreadBrowserSessionTypes'
import { BrowserSession } from './agentThreadBrowserSession'
import { ScriptedDriver } from './agentThreadBrowserSessionTestUtils'
import {
  createBrowserSessionManager,
  type BrowserSessionManagerDeps,
  type ManagedSession
} from './agentThreadBrowserSessionManager'
import type { CpuOffload } from './agentThreadBrowserCpuOffload'
import type { Directory, WriteCheck } from './agentThreadBrowserDownloads'
import type { ExternalCheck } from './agentThreadBrowserPolicy'

const SETTLE_MARGIN_S = 1.0

class FakeSession implements ManagedSession {
  state = 'new'
  closeCalls = 0
  closeImpl: () => Promise<void> = async () => undefined
  closeTimeout: number
  constructor(closeTimeout = 5) {
    this.closeTimeout = closeTimeout
  }
  async close(): Promise<void> {
    this.closeCalls += 1
    this.state = CLOSED
    await this.closeImpl()
  }
}

class FakePool implements CpuOffload {
  terminateCalls = 0
  downscaleCalls = 0
  async run<T>(): Promise<T> {
    throw new Error('shared run unused')
  }
  async downscale(): Promise<Uint8Array | null> {
    this.downscaleCalls += 1
    throw new Error('shared downscale must not be called')
  }
  async terminate(): Promise<void> {
    this.terminateCalls += 1
  }
}

class FakeClock {
  time = 0
  timers = new Map<number, { at: number; fn: () => void }>()
  nextId = 1
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId
    this.nextId += 1
    this.timers.set(id, { at: this.time + ms, fn })
    return id
  }
  clearTimer = (handle: unknown): void => {
    if (typeof handle === 'number') this.timers.delete(handle)
  }
  async flush(): Promise<void> {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
  }
  async advance(ms: number): Promise<void> {
    const target = this.time + ms
    for (;;) {
      await this.flush()
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0]
      if (due === undefined) break
      this.timers.delete(due[0])
      this.time = due[1].at
      due[1].fn()
      await this.flush()
    }
    this.time = target
    await this.flush()
  }
}

const fake = (session: ManagedSession): FakeSession => {
  if (!(session instanceof FakeSession)) throw new Error('expected FakeSession')
  return session
}

const deferred = () => {
  let resolve = (): void => undefined
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve: () => resolve() }
}

const fakeProxy = (): SessionProxy => ({
  url: 'http://127.0.0.1:1',
  port: 1,
  start: async () => undefined,
  close: async () => undefined,
  mark: () => 0,
  since: () => [],
  drainBlocked: () => [],
  forgetBlocked: () => undefined,
  dropConnections: async () => undefined,
  rejudge: async () => 0
})

const setup = (
  options: {
    closeTimeout?: number
    downscalers?: Array<() => DownscaleDelegate | null>
    createSession?: (options: BrowserOptions, config: SessionConfig) => ManagedSession
  } = {}
) => {
  const clock = new FakeClock()
  const pool = new FakePool()
  const leases: Array<ProfileLease & { released: number }> = []
  const profiles: ManagedProfiles = {
    prepareProfile: vi.fn(async () => {
      let released = 0
      const lease: ProfileLease & { released: number } = {
        dir: `/profiles/${leases.length}`,
        released: 0,
        release: () => {
          released += 1
          lease.released = released
        }
      }
      leases.push(lease)
      return lease
    }),
    sweep: async () => undefined,
    settled: async () => undefined
  }
  const logs: string[] = []
  const logBase = {
    debug: (msg: string) => logs.push(msg),
    warn: (msg: string) => logs.push(msg)
  }
  const created: Array<{
    session: ManagedSession
    config: SessionConfig
    options: BrowserOptions
  }> = []
  const driverInputs: Array<{
    prepareProfile: () => Promise<ProfileLease>
    logger: SessionConfig['logger']
  }> = []
  let sessionIndex = 0
  const createSessionDriver = vi.fn(
    (input: { prepareProfile: () => Promise<ProfileLease>; logger: SessionConfig['logger'] }) => {
      driverInputs.push(input)
      const index = sessionIndex
      sessionIndex += 1
      const delegate = options.downscalers?.[index] ?? (() => null)
      return { driver: new ScriptedDriver(null), currentDownscaler: delegate }
    }
  )
  const createSession = vi.fn(
    (sessionOptions: BrowserOptions, config: SessionConfig): ManagedSession => {
      const session =
        options.createSession?.(sessionOptions, config) ??
        new FakeSession(options.closeTimeout ?? 5)
      created.push({ session, config, options: sessionOptions })
      return session
    }
  )
  const proxyFactory: ProxyFactory = () => fakeProxy()
  const downloadsDirFor = vi.fn(
    (threadId: string): Directory =>
      () =>
        `/ws/${threadId}/downloads`
  )
  const externalCheckFor = vi.fn(
    (threadId: string): ExternalCheck =>
      () =>
        null
  )
  const writeCheckFor = vi.fn(
    (_threadId: string): WriteCheck =>
      () =>
        null
  )
  const deps: BrowserSessionManagerDeps<ManagedSession> = {
    createSession,
    createSessionDriver,
    profiles,
    proxyFactory,
    cpuPool: { get: () => pool, terminate: async () => pool.terminate() },
    logBase,
    downloadsDirFor,
    externalCheckFor,
    writeCheckFor,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  }
  const manager = createBrowserSessionManager(deps)
  return {
    clock,
    pool,
    leases,
    profiles,
    logs,
    logBase,
    created,
    driverInputs,
    createSession,
    createSessionDriver,
    downloadsDirFor,
    externalCheckFor,
    writeCheckFor,
    manager
  }
}

const optionsA = (): BrowserOptions =>
  new BrowserOptions({
    allowHosts: ['a.test', 'b.test'],
    secrets: { token: { env: 'TOKEN_ENV', origins: ['http://a.test', 'http://b.test'] } },
    viewport: [100, 200]
  })

describe('browser session manager', () => {
  it('reuses the session when deeply equal options are supplied again', async () => {
    const h = setup()
    const options = optionsA()
    const same = optionsA()
    const session = await h.manager.acquire('thread-a', options)
    const again = await h.manager.acquire('thread-a', same)
    expect(again).toBe(session)
    expect(h.createSession).toHaveBeenCalledTimes(1)
    const config = h.created[0]?.config
    expect(typeof config?.downloadsDir).toBe('function')
    if (typeof config?.downloadsDir === 'function')
      expect(config.downloadsDir()).toBe('/ws/thread-a/downloads')
    expect(h.externalCheckFor).toHaveBeenCalledWith('thread-a')
    expect(h.writeCheckFor).toHaveBeenCalledWith('thread-a')
    expect(typeof config?.externalCheck).toBe('function')
    expect(typeof config?.writeCheck).toBe('function')
  })

  it('retires the old session when options change and waits for its close before returning a new one', async () => {
    const h = setup()
    const old = await h.manager.acquire('thread-a', optionsA())
    const closeGate = deferred()
    if (old instanceof FakeSession) old.closeImpl = () => closeGate.promise
    let resolved = false
    const pending = h.manager
      .acquire('thread-a', new BrowserOptions({ blockHosts: ['c.test'] }))
      .then((session) => {
        resolved = true
        return session
      })
    await h.clock.flush()
    expect(fake(old).closeCalls).toBe(1)
    expect(resolved).toBe(false)
    closeGate.resolve()
    const next = await pending
    expect(next).not.toBe(old)
    expect(h.createSession).toHaveBeenCalledTimes(2)
  })

  it('settles with max(closeTimeout)+1s bound, warns with only the pending count, and clears the timer', async () => {
    const h = setup({ closeTimeout: 5 })
    const old = await h.manager.acquire('thread-secret-id', optionsA())
    const gate = deferred()
    if (old instanceof FakeSession) old.closeImpl = () => gate.promise
    const pending = h.manager.acquire('thread-secret-id', new BrowserOptions({ headless: false }))
    await h.clock.flush()
    await h.clock.advance((5 + SETTLE_MARGIN_S) * 1000 - 1)
    let resolved = false
    void pending.then(() => {
      resolved = true
    })
    await h.clock.flush()
    expect(resolved).toBe(false)
    await h.clock.advance(1)
    await pending
    expect(resolved).toBe(true)
    expect(h.logs.join('\n')).toContain('A browser session did not finish closing in time 1')
    expect(h.logs.join('\n')).not.toContain('thread-secret-id')
    expect(h.clock.timers.size).toBe(0)
    gate.resolve()
  })

  it('rebuilds the session after it reaches CLOSED', async () => {
    const h = setup()
    const old = await h.manager.acquire('thread-a', optionsA())
    if (old instanceof FakeSession) old.state = CLOSED
    const next = await h.manager.acquire('thread-a', optionsA())
    expect(next).not.toBe(old)
    expect(h.createSession).toHaveBeenCalledTimes(2)
  })

  it('retire starts close without waiting and the next acquire waits for settle', async () => {
    const h = setup()
    const old = await h.manager.acquire('thread-a', optionsA())
    const gate = deferred()
    if (old instanceof FakeSession) old.closeImpl = () => gate.promise
    h.manager.retire('thread-a')
    expect(fake(old).closeCalls).toBe(1)
    let resolved = false
    const pending = h.manager.acquire('thread-a', optionsA()).then((session) => {
      resolved = true
      return session
    })
    await h.clock.flush()
    expect(resolved).toBe(false)
    gate.resolve()
    const next = await pending
    expect(next).not.toBe(old)
    expect(h.createSession).toHaveBeenCalledTimes(2)
  })

  it('closeSession waits for the current session and all retired sessions', async () => {
    const h = setup({ closeTimeout: 5 })
    const old = await h.manager.acquire('thread-a', optionsA())
    const oldGate = deferred()
    if (old instanceof FakeSession) old.closeImpl = () => oldGate.promise
    const pendingNext = h.manager.acquire('thread-a', new BrowserOptions({ headless: false }))
    await h.clock.flush()
    await h.clock.advance((5 + SETTLE_MARGIN_S) * 1000)
    const current = await pendingNext
    const currentGate = deferred()
    if (current instanceof FakeSession) current.closeImpl = () => currentGate.promise
    let done = false
    const closing = h.manager.closeSession('thread-a').then(() => {
      done = true
    })
    await h.clock.flush()
    expect(fake(current).closeCalls).toBe(1)
    expect(done).toBe(false)
    currentGate.resolve()
    await h.clock.flush()
    expect(done).toBe(false)
    oldGate.resolve()
    await closing
    expect(done).toBe(true)
  })

  it('closeAll leaves the shared pool alive while dispose terminates it and blocks new acquires', async () => {
    const h = setup()
    await h.manager.acquire('t1', optionsA())
    await h.manager.acquire('t2', optionsA())
    await h.manager.closeAll()
    expect(h.pool.terminateCalls).toBe(0)
    const d1 = h.manager.dispose()
    const d2 = h.manager.dispose()
    expect(d2).toBe(d1)
    await d1
    expect(h.pool.terminateCalls).toBe(1)
    await expect(h.manager.acquire('t3', optionsA())).rejects.toThrow(
      'the browser manager is disposed'
    )
  })

  it('an acquire still waiting for a retired close when dispose starts creates no session', async () => {
    const h = setup()
    const old = await h.manager.acquire('thread-a', optionsA())
    const gate = deferred()
    if (old instanceof FakeSession) old.closeImpl = () => gate.promise
    const pending = h.manager.acquire('thread-a', new BrowserOptions({ headless: false }))
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'other')
    )
    await h.clock.flush()
    const disposing = h.manager.dispose()
    gate.resolve()
    await disposing
    expect(await outcome).toBe('the browser manager is disposed')
    expect(h.createSession).toHaveBeenCalledTimes(1)
  })

  it('releases all session leases after close succeeds or fails and reports close failures', async () => {
    const h = setup()
    const ok = await h.manager.acquire('thread-ok', optionsA())
    const okInput = h.driverInputs[0]
    if (okInput === undefined) throw new Error('missing driver input')
    await okInput.prepareProfile()
    await okInput.prepareProfile()
    await h.manager.closeSession('thread-ok')
    expect(h.leases[0]?.released).toBe(1)
    expect(h.leases[1]?.released).toBe(1)

    const failing = await h.manager.acquire('thread-fail', optionsA())
    const failInput = h.driverInputs[1]
    if (failInput === undefined) throw new Error('missing driver input')
    await failInput.prepareProfile()
    await failInput.prepareProfile()
    if (failing instanceof FakeSession)
      failing.closeImpl = async () => {
        throw new Error('https://secret.test/fail')
      }
    await expect(h.manager.closeSession('thread-fail')).rejects.toThrow('https://secret.test/fail')
    expect(h.leases[2]?.released).toBe(1)
    expect(h.leases[3]?.released).toBe(1)

    const retireFail = await h.manager.acquire('thread-retire-fail', optionsA())
    const retireInput = h.driverInputs[2]
    if (retireInput === undefined) throw new Error('missing driver input')
    await retireInput.prepareProfile()
    if (retireFail instanceof FakeSession)
      retireFail.closeImpl = async () => {
        throw new TypeError('retire failure https://secret.test')
      }
    h.manager.retire('thread-retire-fail')
    await h.clock.flush()
    expect(h.leases[4]?.released).toBe(1)
    const lines = h.logs.join('\n')
    expect(lines).toContain('Closing a browser session failed TypeError')
    expect(lines).not.toContain('https://')
    expect(lines).not.toContain('thread-retire-fail')
  })

  it('gives each session its own cpuOffload wrapper using that session downscaler', async () => {
    const firstDelegate: DownscaleDelegate = async () => new Uint8Array([7, 8])
    const secondDelegate: DownscaleDelegate = async () => new Uint8Array([9])
    const h = setup({
      downscalers: [() => firstDelegate, () => secondDelegate]
    })
    await h.manager.acquire('t1', optionsA())
    await h.manager.acquire('t2', optionsA())
    const first = h.created[0]?.config.cpuOffload
    const second = h.created[1]?.config.cpuOffload
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    if (first === undefined || second === undefined) return
    expect(first).not.toBe(second)
    expect(await first.downscale(new Uint8Array([1]), 2)).toEqual(new Uint8Array([7, 8]))
    expect(await second.downscale(new Uint8Array([1]), 1)).toEqual(new Uint8Array([9]))
    expect(h.pool.downscaleCalls).toBe(0)

    const h2 = setup({ downscalers: [() => null] })
    await h2.manager.acquire('t-none', optionsA())
    const offload = h2.created[0]?.config.cpuOffload
    if (offload === undefined) return
    const error = await offload.downscale(new Uint8Array([1]), 1).catch((e) => e)
    expect(error).toBeInstanceOf(DriverDisconnectedError)
    expect(h2.pool.downscaleCalls).toBe(0)
  })

  it('uses session-N log scopes that never contain the thread id', async () => {
    const h = setup()
    const threadId = 'thread-secret-name'
    const session = await h.manager.acquire(threadId, optionsA())
    if (session instanceof FakeSession)
      session.closeImpl = async () => {
        throw new Error('close failure')
      }
    h.manager.retire(threadId)
    await h.clock.flush()
    expect(h.logs.length).toBeGreaterThan(0)
    expect(h.logs.every((line) => !line.includes(threadId))).toBe(true)
    expect(h.logs.some((line) => line.startsWith('[browser:session-1] '))).toBe(true)
    expect(h.logs.some((line) => line.includes('Closing a browser session failed Error'))).toBe(
      true
    )
  })

  it('works with a real BrowserSession and rebuilds after close', async () => {
    const h = setup({
      createSession: (options, config) =>
        new BrowserSession(options, {
          ...config,
          closeTimeout: 0.1,
          settleGrace: 0.001,
          closeStageTimeout: 0.1
        })
    })
    const first = await h.manager.acquire('thread-real', optionsA())
    expect(first).toBeInstanceOf(BrowserSession)
    await h.manager.closeSession('thread-real')
    expect(first.state).toBe(CLOSED)
    const second = await h.manager.acquire('thread-real', optionsA())
    expect(second).toBeInstanceOf(BrowserSession)
    expect(second).not.toBe(first)
  })
})
