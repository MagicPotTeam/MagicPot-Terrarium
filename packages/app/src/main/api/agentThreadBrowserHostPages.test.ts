import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError
} from './agentThreadBrowserErrors'
import { createHostPageRegistry, type HostPageHandle } from './agentThreadBrowserHostPages'
import { parseRpcEvent } from './agentThreadBrowserRpc'

type FakePage = {
  opened: HostPageHandle & { window: { destroy(): void } }
  state: { destroyed: number; marked: number; disposed: number; unsubs: number }
  fireDestroyed(): void
  fireGone(): void
  fireDetach(): void
}

const makeFakePage = (): FakePage => {
  const state = { destroyed: 0, marked: 0, disposed: 0, unsubs: 0 }
  let destroyedCb: (() => void) | undefined
  let goneCb: ((details: unknown) => void) | undefined
  let detachCb: ((reason: string) => void) | undefined
  const opened = {
    window: {
      isVisible: () => false,
      isFocused: () => false,
      destroy: () => {
        state.destroyed += 1
      }
    },
    webContents: {
      onDestroyed: (cb: () => void) => {
        destroyedCb = cb
        return () => {
          state.unsubs += 1
        }
      },
      onRenderProcessGone: (cb: (details: unknown) => void) => {
        goneCb = cb
        return () => {
          state.unsubs += 1
        }
      },
      debugger: {
        onDetach: (cb: (reason: string) => void) => {
          detachCb = cb
          return () => {
            state.unsubs += 1
          }
        }
      }
    },
    cdpSession: {
      mainFrameId: 'main',
      onEvent: () => {
        state.unsubs += 1
        return () => undefined
      },
      markPageClosed: () => {
        state.marked += 1
      },
      dispose: () => {
        state.disposed += 1
      }
    }
  }
  return {
    opened,
    state,
    fireDestroyed: () => destroyedCb?.(),
    fireGone: () => goneCb?.({}),
    fireDetach: () => detachCb?.('target closed')
  }
}

const ctxSignal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal })

afterEach(() => {
  vi.useRealTimers()
})

describe('B6b-2b-1 HostPages', () => {
  it('success: openPage options, page.opened before resolve, parseRpcEvent valid, p-1/p-2', async () => {
    const log: string[] = []
    const calls: Array<{
      viewport: { width: number; height: number }
      timeoutMs: number
      signal: AbortSignal
    }> = []
    const fake = makeFakePage()
    const registry = createHostPageRegistry({
      notify: (event, params) => {
        log.push('notify')
        expect(parseRpcEvent(event, params).event).toBe(event)
      },
      openPage: async (options) => {
        calls.push(options)
        log.push('openPage')
        return fake.opened
      }
    })
    const p1 = registry.open({ timeout: 5 }, ctxSignal(), { width: 800, height: 600 })
    const v1 = await p1
    log.push('resolved')
    expect(v1).toEqual({ pageId: 'p-1', url: 'about:blank' })
    const p2 = await registry.open({ timeout: 5 }, ctxSignal(), { width: 800, height: 600 })
    expect(p2).toEqual({ pageId: 'p-2', url: 'about:blank' })
    expect(calls[0]?.viewport).toEqual({ width: 800, height: 600 })
    expect(calls[0]?.timeoutMs).toBe(5000)
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal)
    expect(log.indexOf('openPage')).toBeLessThan(log.indexOf('notify'))
    expect(log.indexOf('notify')).toBeLessThan(log.indexOf('resolved'))
    expect(registry.get('p-1')?.pageId).toBe('p-1')
  })

  it.each([
    [{ timeout: 5, aborted: true }, 'the call was cancelled'],
    [{ timeout: 0 }, 'timed out'],
    [{ timeout: 0, aborted: true }, 'the call was cancelled']
  ])('check order %j rejects %s without openPage', async (params, message) => {
    let called = 0
    const registry = createHostPageRegistry({
      notify: () => undefined,
      openPage: async () => {
        called += 1
        return makeFakePage().opened
      }
    })
    await expect(registry.open(params, ctxSignal(), { width: 1, height: 1 })).rejects.toMatchObject(
      {
        message
      }
    )
    expect(called).toBe(0)
  })

  it('ctx cancel aborts openPage signal, waits for settlement, no page.opened', async () => {
    const fake = makeFakePage()
    const controller = new AbortController()
    let received: AbortSignal | undefined
    let openedCount = 0
    const registry = createHostPageRegistry({
      notify: () => {
        openedCount += 1
      },
      openPage: (options) => {
        received = options.signal
        return new Promise<ReturnType<typeof makeFakePage>['opened']>((resolve) => {
          options.signal.addEventListener('abort', () => resolve(fake.opened), { once: true })
        })
      }
    })
    const p = registry.open({ timeout: 5 }, { signal: controller.signal }, { width: 1, height: 1 })
    await Promise.resolve()
    await Promise.resolve()
    controller.abort()
    await expect(p).rejects.toMatchObject({ message: 'the call was cancelled' })
    expect(received?.aborted).toBe(true)
    expect(openedCount).toBe(0)
  })

  it('timeout aborts signal, waits for openPage settlement, throws timed out and cleans timer/abort listener', async () => {
    vi.useFakeTimers()
    const fake = makeFakePage()
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')
    let resolveOpen: (value: ReturnType<typeof makeFakePage>['opened']) => void = () => {}
    let aborted = false
    const registry = createHostPageRegistry({
      notify: () => {
        throw new Error('must not notify')
      },
      openPage: (options) => {
        options.signal.addEventListener('abort', () => {
          aborted = true
        })
        return new Promise<ReturnType<typeof makeFakePage>['opened']>((resolve) => {
          resolveOpen = resolve
        })
      }
    })
    const p = registry.open(
      { timeout: 0.05 },
      { signal: controller.signal },
      { width: 1, height: 1 }
    )
    await Promise.resolve()
    vi.advanceTimersByTime(50)
    expect(aborted).toBe(true)
    resolveOpen(fake.opened)
    await expect(p).rejects.toBeInstanceOf(DriverTimeoutError)
    expect(vi.getTimerCount()).toBe(0)
    expect(removeSpy.mock.calls.some((c) => c[0] === 'abort')).toBe(true)
  })

  it('success then abort race destroys window and does not notify page.opened', async () => {
    const fake = makeFakePage()
    const controller = new AbortController()
    let notified = 0
    const registry = createHostPageRegistry({
      notify: () => {
        notified += 1
      },
      openPage: async () => {
        queueMicrotask(() => controller.abort())
        return Promise.resolve(fake.opened)
      }
    })
    await expect(
      registry.open({ timeout: 5 }, { signal: controller.signal }, { width: 1, height: 1 })
    ).rejects.toMatchObject({ message: 'the call was cancelled' })
    expect(fake.state.destroyed).toBe(1)
    expect(notified).toBe(0)
  })

  it.each(['driver', 'plain'])('openPage reject %s propagates', async (kind) => {
    const error = kind === 'driver' ? new DriverError('the call failed') : new Error('plain')
    const registry = createHostPageRegistry({
      notify: () => undefined,
      openPage: async () => Promise.reject(error)
    })
    await expect(registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })).rejects.toBe(
      error
    )
  })

  it('destroyed sends page.closed once, marks/disposes/unsubscribes; render-process-gone does nothing; detach destroys', async () => {
    const events: string[] = []
    const fake = makeFakePage()
    const registry = createHostPageRegistry({
      notify: (event, params) => {
        events.push(`${event}:${JSON.stringify(params)}`)
      },
      openPage: async () => fake.opened
    })
    await registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    fake.fireGone()
    expect(fake.state.destroyed).toBe(0)
    expect(events).toEqual(['page.opened:{"pageId":"p-1","url":"about:blank"}'])
    fake.fireDetach()
    expect(fake.state.destroyed).toBe(1)
    fake.fireDestroyed()
    fake.fireDestroyed()
    expect(fake.state.marked).toBe(1)
    expect(fake.state.disposed).toBe(1)
    expect(fake.state.unsubs).toBe(5)
    expect(registry.get('p-1')).toBeUndefined()
    expect(events).toEqual([
      'page.opened:{"pageId":"p-1","url":"about:blank"}',
      'page.closed:{"pageId":"p-1"}'
    ])
  })

  it('serializes opens; second waits for first settlement', async () => {
    const log: string[] = []
    let resolveFirst: (value: ReturnType<typeof makeFakePage>['opened']) => void = () => {}
    let calls = 0
    const registry = createHostPageRegistry({
      notify: () => undefined,
      openPage: () => {
        calls += 1
        const n = calls
        log.push(`start${n}`)
        if (n === 1) {
          return new Promise<ReturnType<typeof makeFakePage>['opened']>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve(makeFakePage().opened)
      }
    })
    const p1 = registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    const p2 = registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    await Promise.resolve()
    expect(log).toEqual(['start1'])
    resolveFirst(makeFakePage().opened)
    await expect(p1).resolves.toEqual({ pageId: 'p-1', url: 'about:blank' })
    await expect(p2).resolves.toEqual({ pageId: 'p-2', url: 'about:blank' })
    expect(log).toEqual(['start1', 'start2'])
  })

  it('queued timeout rejects immediately without waiting for first open', async () => {
    vi.useFakeTimers()
    let calls = 0
    const registry = createHostPageRegistry({
      notify: () => undefined,
      openPage: () => {
        calls += 1
        return new Promise<ReturnType<typeof makeFakePage>['opened']>(() => {})
      }
    })
    const p1 = registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    const p2 = registry.open({ timeout: 0.05 }, ctxSignal(), { width: 1, height: 1 })
    await Promise.resolve()
    vi.advanceTimersByTime(50)
    await expect(p2).rejects.toBeInstanceOf(DriverTimeoutError)
    expect(calls).toBe(1)
    void p1
  })

  it('releaseOpened runs dispose and destroy on abort race, subscription throw and notify throw', async () => {
    const race = makeFakePage()
    const c = new AbortController()
    const r1 = createHostPageRegistry({
      notify: () => undefined,
      openPage: async () => {
        queueMicrotask(() => c.abort())
        return race.opened
      }
    })
    await expect(
      r1.open({ timeout: 5 }, { signal: c.signal }, { width: 1, height: 1 })
    ).rejects.toMatchObject({ message: 'the call was cancelled' })
    expect(race.state.destroyed).toBe(1)
    expect(race.state.disposed).toBe(1)

    const r2Page = makeFakePage()
    const r2 = createHostPageRegistry({
      notify: () => undefined,
      openPage: async () => ({
        window: r2Page.opened.window,
        webContents: {
          onDestroyed: () => {
            throw new Error('subscribe failed')
          },
          debugger: r2Page.opened.webContents.debugger
        },
        cdpSession: r2Page.opened.cdpSession
      })
    })
    await expect(r2.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })).rejects.toThrow()
    expect(r2Page.state.disposed).toBe(1)
    expect(r2Page.state.destroyed).toBe(1)

    const r3Page = makeFakePage()
    const r3 = createHostPageRegistry({
      notify: () => {
        throw new Error('notify failed')
      },
      openPage: async () => r3Page.opened
    })
    await expect(r3.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })).rejects.toThrow()
    expect(r3Page.state.disposed).toBe(1)
    expect(r3Page.state.destroyed).toBe(1)
  })
  it('shutdown rejects queued/open requests, cleans opening window, waits open then returns records', async () => {
    const fake = makeFakePage()
    let resolveOpen: (value: ReturnType<typeof makeFakePage>['opened']) => void = () => {}
    let openCalls = 0
    const events: string[] = []
    const registry = createHostPageRegistry({
      notify: (event) => {
        events.push(event)
      },
      openPage: () => {
        openCalls += 1
        return new Promise<ReturnType<typeof makeFakePage>['opened']>((resolve) => {
          resolveOpen = resolve
        })
      }
    })
    const p1 = registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    const p2 = registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    await Promise.resolve()
    await Promise.resolve()
    let shutdownDone = false
    const sd = registry.shutdown().then((records) => {
      shutdownDone = true
      return records
    })
    await expect(p2).rejects.toBeInstanceOf(DriverDisconnectedError)
    expect(openCalls).toBe(1)
    await Promise.resolve()
    expect(shutdownDone).toBe(false)
    resolveOpen(fake.opened)
    await expect(p1).rejects.toBeInstanceOf(DriverDisconnectedError)
    const records = await sd
    expect(records).toEqual([])
    expect(fake.state.destroyed).toBe(1)
    expect(events).toEqual([])
    await expect(
      registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    ).rejects.toBeInstanceOf(DriverDisconnectedError)
  })

  it('whenClosed resolves after page.closed and immediately for missing page', async () => {
    const fake = makeFakePage()
    const events: string[] = []
    const registry = createHostPageRegistry({
      notify: (event) => {
        events.push(event)
      },
      openPage: async () => fake.opened
    })
    await expect(registry.whenClosed('missing')).resolves.toBeUndefined()
    const page = await registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    let resolved = false
    const waiting = registry.whenClosed(page.pageId).then(() => {
      resolved = true
      events.push('whenClosed')
    })
    await Promise.resolve()
    expect(resolved).toBe(false)
    fake.fireDestroyed()
    await waiting
    expect(events).toEqual(['page.opened', 'page.closed', 'whenClosed'])
  })
  it('onRegistered unsubscribe is called on page cleanup', async () => {
    const fake = makeFakePage()
    const unsubscribe = vi.fn()
    const registry = createHostPageRegistry({
      notify: () => undefined,
      openPage: async () => fake.opened,
      onRegistered: () => unsubscribe
    })
    await registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    expect(unsubscribe).not.toHaveBeenCalled()
    fake.fireDestroyed()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('onRegistered throw fails open, emits no page.opened, destroys window', async () => {
    const fake = makeFakePage()
    const events: string[] = []
    const registry = createHostPageRegistry({
      notify: (event) => events.push(event),
      openPage: async () => fake.opened,
      onRegistered: () => {
        throw new Error('hook failed')
      }
    })
    await expect(
      registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    ).rejects.toThrow('hook failed')
    expect(events).toEqual([])
    expect(fake.state.destroyed).toBe(1)
  })
  it('page.opened includes openerId exactly when provided', async () => {
    const fake = makeFakePage()
    const events: Array<{ event: string; params: unknown }> = []
    const registry = createHostPageRegistry({
      notify: (event, params) => events.push({ event, params }),
      openPage: async () => fake.opened
    })
    const opened = await registry.open(
      { timeout: 5 },
      ctxSignal(),
      { width: 1, height: 1 },
      { openerId: 'p-9' }
    )
    expect(events).toEqual([
      {
        event: 'page.opened',
        params: { pageId: opened.pageId, openerId: 'p-9', url: 'about:blank' }
      }
    ])
  })

  it('page.opened has no openerId key when option omitted', async () => {
    const fake = makeFakePage()
    const events: Array<{ event: string; params: unknown }> = []
    const registry = createHostPageRegistry({
      notify: (event, params) => events.push({ event, params }),
      openPage: async () => fake.opened
    })
    const opened = await registry.open({ timeout: 5 }, ctxSignal(), { width: 1, height: 1 })
    expect(events).toEqual([
      { event: 'page.opened', params: { pageId: opened.pageId, url: 'about:blank' } }
    ])
  })
})
