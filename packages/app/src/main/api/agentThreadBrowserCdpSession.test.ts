import { describe, expect, it, vi } from 'vitest'
import {
  BrowserCdpAbortedError,
  BrowserCdpDisconnectedError,
  BrowserCdpSession,
  BrowserCdpTimeoutError,
  type CdpMessage,
  type CdpTransport
} from './agentThreadBrowserCdpSession'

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
  async flush(rounds = 20): Promise<void> {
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

  commands(method: string, sessionId?: string): Array<Record<string, unknown>> {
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

const installBaseHandlers = (
  transport: FakeTransport,
  frameTree: unknown = {
    frameTree: { frame: { id: 'main', url: 'https://main.test/', loaderId: 'L1' } }
  }
) => {
  transport.on('Page.enable', () => ({}))
  transport.on('Page.setLifecycleEventsEnabled', () => ({}))
  transport.on('Runtime.enable', () => ({}))
  transport.on('Network.enable', () => ({}))
  transport.on('Target.setAutoAttach', () => ({}))
  transport.on('Page.getFrameTree', () => frameTree)
}

const installChildHandlers = (transport: FakeTransport, sessionId: string, frameTree: unknown) => {
  transport.on('Runtime.enable', () => ({}), sessionId)
  transport.on('Page.enable', () => ({}), sessionId)
  transport.on('Page.setLifecycleEventsEnabled', () => ({}), sessionId)
  transport.on('Target.setAutoAttach', () => ({}), sessionId)
  transport.on('Page.getFrameTree', () => frameTree, sessionId)
}

const setup = async (frameTree?: unknown) => {
  const transport = new FakeTransport()
  const clock = new FakeClock()
  installBaseHandlers(transport, frameTree)
  const session = new BrowserCdpSession({
    transport,
    timers: { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    defaultCommandTimeoutMs: 1000
  })
  await session.start()
  return { transport, clock, session }
}

describe('BrowserCdpSession (B5a review1)', () => {
  it('enables lifecycle events, tracks OOPIF session tree and resumes waiting targets', async () => {
    const { transport, session } = await setup()
    expect(transport.commands('Page.setLifecycleEventsEnabled')).toEqual([{ enabled: true }])
    expect(transport.commands('Target.setAutoAttach')).toEqual([
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }
    ])
    installChildHandlers(transport, 'S-child', {
      frameTree: {
        frame: { id: 'child-frame', parentId: 'main', url: 'https://frame.test/', loaderId: 'LC' },
        childFrames: [{ frame: { id: 'grand', parentId: 'child-frame', url: 'https://g.test/' } }]
      }
    })
    transport.emit('Target.attachedToTarget', {
      sessionId: 'S-child',
      targetInfo: { targetId: 'child-frame', type: 'iframe', url: '' },
      waitingForDebugger: false
    })
    await session.waitForPendingSessions()
    expect(transport.commands('Page.setLifecycleEventsEnabled', 'S-child')).toEqual([
      { enabled: true }
    ])
    const frames = session.framesInOrder()
    expect(frames.map((frame) => frame.frameId)).toEqual(['main', 'child-frame', 'grand'])
    expect(frames[1]).toMatchObject({
      frameId: 'child-frame',
      parentFrameId: 'main',
      sessionId: 'S-child',
      sessionRoot: true,
      frameSeq: 1
    })

    const order: string[] = []
    transport.on(
      'Runtime.runIfWaitingForDebugger',
      () => {
        order.push('resume')
        return {}
      },
      'S2'
    )
    transport.on(
      'Runtime.enable',
      () => {
        order.push('runtime')
        return {}
      },
      'S2'
    )
    transport.on(
      'Page.enable',
      () => {
        order.push('page')
        return {}
      },
      'S2'
    )
    transport.on(
      'Page.setLifecycleEventsEnabled',
      () => {
        order.push('lifecycle')
        return {}
      },
      'S2'
    )
    transport.on('Target.setAutoAttach', () => ({}), 'S2')
    transport.on(
      'Page.getFrameTree',
      () => ({
        frameTree: {
          frame: { id: 'f2', parentId: 'main', url: 'https://f2.test/', loaderId: 'L2' }
        }
      }),
      'S2'
    )
    transport.emit('Target.attachedToTarget', {
      sessionId: 'S2',
      targetInfo: { targetId: 'f2', type: 'iframe', url: '' },
      waitingForDebugger: true
    })
    await session.waitForPendingSessions()
    expect(order).toEqual(['resume', 'runtime', 'page', 'lifecycle'])
    transport.emit('Target.detachedFromTarget', { sessionId: 'S-child', targetId: 'child-frame' })
    expect(session.framesInOrder().map((frame) => frame.frameId)).toEqual(['main', 'f2'])
  })

  it('installs isolated world once per context and lets one caller abort without cancelling the shared install', async () => {
    const { transport, clock, session } = await setup()
    transport.on('Page.createIsolatedWorld', () => ({ executionContextId: 101 }))
    const install = deferred<unknown>()
    let installCalls = 0
    transport.on('Runtime.evaluate', (params) => {
      expect(String(params.expression)).toContain('InjectedScript')
      expect(params.returnByValue).toBe(false)
      installCalls += 1
      return install.promise
    })
    const controller = new AbortController()
    const firstCaller = session.ensureFrameWorldForCaller('main', {
      timeoutMs: null,
      signal: controller.signal
    })
    let secondSettled = false
    const secondCaller = session
      .ensureFrameWorldForCaller('main', { timeoutMs: null })
      .then((value) => {
        secondSettled = true
        return value
      })
    await clock.flush()
    expect(installCalls).toBe(1)
    controller.abort()
    await expect(firstCaller).rejects.toBeInstanceOf(BrowserCdpAbortedError)
    await clock.flush()
    expect(secondSettled).toBe(false)
    install.resolve({ result: { objectId: 'instance-1' } })
    const runtime = await secondCaller
    expect(runtime).toEqual({
      frameId: 'main',
      sessionId: undefined,
      executionContextId: 101,
      objectId: 'instance-1',
      frameSeq: 0
    })
    expect(transport.commands('Page.createIsolatedWorld')).toHaveLength(1)
    expect(installCalls).toBe(1)
    expect((await session.ensureFrameWorld('main')).objectId).toBe('instance-1')
    expect(installCalls).toBe(1)
    transport.emit('Runtime.executionContextDestroyed', { executionContextId: 101 })
    transport.on('Runtime.evaluate', () => ({ result: { objectId: 'instance-2' } }))
    const reinstalled = await session.ensureFrameWorld('main')
    expect(reinstalled.objectId).toBe('instance-2')
  })

  it('waits for default context before installing UtilityScript and shares one installation across callers', async () => {
    const { transport, clock, session } = await setup()
    const utilityInstall = deferred<unknown>()
    let utilityCalls = 0
    transport.on('Runtime.evaluate', (params) => {
      expect(String(params.expression)).toContain('UtilityScript')
      expect(params.returnByValue).toBe(false)
      utilityCalls += 1
      return utilityInstall.promise
    })
    const controller = new AbortController()
    const abortedCaller = session.ensureUtilityScriptForCaller('main', {
      timeoutMs: null,
      signal: controller.signal
    })
    let otherSettled = false
    const otherCaller = session
      .ensureUtilityScriptForCaller('main', { timeoutMs: 5 })
      .then((value) => {
        otherSettled = true
        return value
      })
    await clock.flush()
    expect(utilityCalls).toBe(0)
    controller.abort()
    await expect(abortedCaller).rejects.toBeInstanceOf(BrowserCdpAbortedError)
    transport.emit('Runtime.executionContextCreated', {
      context: { id: 1000, auxData: { frameId: 'main', isDefault: true }, name: '' }
    })
    await clock.flush()
    expect(utilityCalls).toBe(1)
    expect(otherSettled).toBe(false)
    utilityInstall.resolve({ result: { objectId: 'utility-1' } })
    const runtime = await otherCaller
    expect(runtime).toEqual({
      frameId: 'main',
      sessionId: undefined,
      executionContextId: 1000,
      objectId: 'utility-1',
      frameSeq: 0
    })
    expect(utilityCalls).toBe(1)
    expect(transport.commands('Runtime.evaluate')).toHaveLength(1)
    transport.emit('Runtime.executionContextDestroyed', { executionContextId: 1000 })
    transport.emit('Runtime.executionContextCreated', {
      context: { id: 1001, auxData: { frameId: 'main', isDefault: true }, name: '' }
    })
    transport.on('Runtime.evaluate', () => ({ result: { objectId: 'utility-2' } }))
    const next = await session.ensureUtilityScript('main')
    expect(next.objectId).toBe('utility-2')
    expect(next.executionContextId).toBe(1001)
  })

  it('preserves frameSeq across OOPIF swap frameDetached and reattach', async () => {
    const { transport, session } = await setup()
    installChildHandlers(transport, 'S1', {
      frameTree: {
        frame: { id: 'f-child', parentId: 'main', url: 'https://f.test/', loaderId: 'L1' }
      }
    })
    transport.emit('Target.attachedToTarget', {
      sessionId: 'S1',
      targetInfo: { targetId: 'f-child', type: 'iframe', url: '' },
      waitingForDebugger: false
    })
    await session.waitForPendingSessions()
    const before = session.getFrame('f-child')
    expect(before?.frameSeq).toBe(1)
    expect(before?.sessionId).toBe('S1')

    transport.emit('Page.frameDetached', { frameId: 'f-child', reason: 'swap' })
    const swapped = session.getFrame('f-child')
    expect(swapped).toBeDefined()
    expect(swapped?.frameSeq).toBe(1)
    expect(swapped?.sessionId).toBeUndefined()
    transport.emit('Target.detachedFromTarget', { sessionId: 'S1', targetId: 'f-child' })
    expect(session.getFrame('f-child')?.frameSeq).toBe(1)

    installChildHandlers(transport, 'S2', {
      frameTree: {
        frame: { id: 'f-child', parentId: 'main', url: 'https://f.test/', loaderId: 'L1' }
      }
    })
    transport.emit('Target.attachedToTarget', {
      sessionId: 'S2',
      targetInfo: { targetId: 'f-child', type: 'iframe', url: '' },
      waitingForDebugger: false
    })
    await session.waitForPendingSessions()
    const after = session.getFrame('f-child')
    expect(after).toMatchObject({
      frameId: 'f-child',
      frameSeq: 1,
      sessionId: 'S2',
      sessionRoot: true
    })
    expect(session.frameBySeq(1)?.frameId).toBe('f-child')
  })

  it('tracks DOMContentLoaded per loaderId, waits for new DCL, and marks BFCache restore satisfied', async () => {
    const { transport, clock, session } = await setup()
    transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L1',
      name: 'DOMContentLoaded',
      timestamp: 1
    })
    expect(session.isDomContentLoaded('main', 'L1')).toBe(true)
    expect(session.isDomContentLoaded('main', 'L2')).toBe(false)
    const waiting = session.waitForDomContentLoaded('main', 'L2', { timeoutMs: 5000 })
    await clock.flush()
    transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L1',
      name: 'DOMContentLoaded',
      timestamp: 2
    })
    await clock.flush()
    let settled = false
    void waiting.then(() => {
      settled = true
    })
    await clock.flush()
    expect(settled).toBe(false)
    transport.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId: 'L2',
      name: 'DOMContentLoaded',
      timestamp: 3
    })
    await expect(waiting).resolves.toBeUndefined()

    transport.emit('Page.frameNavigated', {
      type: 'BackForwardCacheRestore',
      frame: { id: 'main', url: 'https://restored.test/', loaderId: 'LB' }
    })
    expect(session.isDomContentLoaded('main', 'LB')).toBe(true)
    expect(session.frameNavigation('main')).toMatchObject({
      type: 'BackForwardCacheRestore',
      loaderId: 'LB',
      url: 'https://restored.test/'
    })
    transport.emit('Page.navigatedWithinDocument', {
      frameId: 'main',
      url: 'https://restored.test/#hash'
    })
    expect(session.navigatedWithin('main')).toMatchObject({
      frameId: 'main',
      url: 'https://restored.test/#hash'
    })
    expect(session.getFrame('main')?.url).toBe('https://restored.test/#hash')
  })

  it('supports no-timeout CDP commands and aborts callers without cancelling shared work', async () => {
    const { transport, clock, session } = await setup()
    const pending = deferred<unknown>()
    transport.on('Slow.command', () => pending.promise)
    const controller = new AbortController()
    const call = session.send('Slow.command', {}, { timeoutMs: null, signal: controller.signal })
    await clock.advance(20000)
    let settled = false
    void call.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await clock.flush()
    expect(settled).toBe(false)
    controller.abort()
    await expect(call).rejects.toBeInstanceOf(BrowserCdpAbortedError)
    pending.resolve({})

    const shared = deferred<number>()
    const firstController = new AbortController()
    const first = session.raceWithCaller(shared.promise, {
      timeoutMs: null,
      signal: firstController.signal
    })
    const second = session.raceWithCaller(shared.promise, { timeoutMs: 100 })
    firstController.abort()
    await expect(first).rejects.toBeInstanceOf(BrowserCdpAbortedError)
    shared.resolve(7)
    await expect(second).resolves.toBe(7)

    const timedPending = deferred<unknown>()
    transport.on('Slow.second', () => timedPending.promise)
    const timed = session.send('Slow.second', {}, { timeoutMs: 50 })
    const assertion = expect(timed).rejects.toBeInstanceOf(BrowserCdpTimeoutError)
    await clock.advance(50)
    await assertion

    const disposedPending = deferred<unknown>()
    transport.on('Slow.third', () => disposedPending.promise)
    const waiting = session.send('Slow.third', {}, { timeoutMs: 1000 })
    session.dispose()
    await expect(waiting).rejects.toBeInstanceOf(BrowserCdpDisconnectedError)
    await expect(session.send('After.dispose')).rejects.toBeInstanceOf(BrowserCdpDisconnectedError)
    expect(transport.sent.some((entry) => entry.method === 'After.dispose')).toBe(false)
  })

  it('waits for frames/contexts and resolves event waiters per session', async () => {
    const { transport, clock, session } = await setup()
    const contextWait = session.waitForDefaultContext('main', { timeoutMs: 100 })
    const frameWait = session.waitForFrame('later-frame', { timeoutMs: 100 })
    transport.emit('Runtime.executionContextCreated', {
      context: { id: 7, auxData: { frameId: 'main', isDefault: true }, name: '' }
    })
    await expect(contextWait).resolves.toBe(7)
    transport.emit('Page.frameAttached', { frameId: 'later-frame', parentFrameId: 'main' })
    await expect(frameWait).resolves.toMatchObject({
      frameId: 'later-frame',
      parentFrameId: 'main'
    })

    const timed = session.waitForEvent('Page.lifecycleEvent', { timeoutMs: 30 })
    const assertion = expect(timed).rejects.toBeInstanceOf(BrowserCdpTimeoutError)
    await clock.advance(30)
    await assertion
    void vi
  })
})
