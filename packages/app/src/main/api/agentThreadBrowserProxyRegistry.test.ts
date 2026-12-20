import { describe, expect, it, vi } from 'vitest'
import { NetworkPolicy } from './agentThreadBrowserPolicy'
import type { EgressRecord } from './agentThreadBrowserEgress'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'
import { createProxyAdapterFactory } from './agentThreadBrowserProxyAdapter'
import { createProxyRecordRegistry } from './agentThreadBrowserProxyRegistry'

class FakeSessionProxy implements SessionProxy {
  urlValue = 'http://127.0.0.1:1111'
  portValue = 1111
  startImpl: (options?: { signal?: AbortSignal }) => Promise<void> = async () => undefined
  closeImpl: () => Promise<void> = async () => undefined
  startCalls = 0
  closeCalls = 0
  markCalls = 0
  sinceCalls: number[] = []
  drainCalls = 0
  forgetCalls = 0
  dropCalls = 0
  rejudgeCalls = 0
  lastSignal: AbortSignal | undefined
  get url(): string {
    return this.urlValue
  }
  get port(): number {
    return this.portValue
  }
  async start(options?: { signal?: AbortSignal }): Promise<void> {
    this.startCalls += 1
    this.lastSignal = options?.signal
    await this.startImpl(options)
  }
  async close(): Promise<void> {
    this.closeCalls += 1
    await this.closeImpl()
  }
  mark(): number {
    this.markCalls += 1
    return 7
  }
  since(mark: number): EgressRecord[] {
    this.sinceCalls.push(mark)
    return []
  }
  drainBlocked(): EgressRecord[] {
    this.drainCalls += 1
    return []
  }
  forgetBlocked(_records: readonly EgressRecord[]): void {
    this.forgetCalls += 1
  }
  async dropConnections(): Promise<void> {
    this.dropCalls += 1
  }
  async rejudge(): Promise<number> {
    this.rejudgeCalls += 1
    return 2
  }
}

const policy = new NetworkPolicy()

describe('proxy record registry', () => {
  it('calls the wrapped factory once per proxy and forwards all ten members', async () => {
    const inner = new FakeSessionProxy()
    const factory = vi.fn((_: NetworkPolicy): SessionProxy => inner)
    const registry = createProxyRecordRegistry()
    const wrapped = registry.wrap(factory)(policy)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(wrapped.url).toBe('http://127.0.0.1:1111')
    expect(wrapped.port).toBe(1111)
    inner.urlValue = 'http://127.0.0.1:2222'
    inner.portValue = 2222
    expect(wrapped.url).toBe('http://127.0.0.1:2222')
    expect(wrapped.port).toBe(2222)
    const signal = new AbortController().signal
    await wrapped.start({ signal })
    expect(inner.startCalls).toBe(1)
    expect(inner.lastSignal).toBe(signal)
    expect(wrapped.mark()).toBe(7)
    expect(inner.markCalls).toBe(1)
    expect(wrapped.since(3)).toEqual([])
    expect(inner.sinceCalls).toEqual([3])
    expect(wrapped.drainBlocked()).toEqual([])
    expect(inner.drainCalls).toBe(1)
    wrapped.forgetBlocked([])
    expect(inner.forgetCalls).toBe(1)
    await wrapped.dropConnections()
    expect(inner.dropCalls).toBe(1)
    expect(await wrapped.rejudge()).toBe(2)
    expect(inner.rejudgeCalls).toBe(1)
    await wrapped.close()
    expect(inner.closeCalls).toBe(1)
  })

  it('registers only after start succeeds and exposes only mark and since', async () => {
    const inner = new FakeSessionProxy()
    const factory = (): SessionProxy => inner
    const registry = createProxyRecordRegistry()
    const wrapped = registry.wrap(factory)(policy)
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
    await wrapped.start()
    const source = registry.proxyRecords(inner.url)
    expect(source).toBeDefined()
    if (source === undefined) return
    expect(Object.isFrozen(source)).toBe(true)
    expect(Object.keys(source)).toEqual(['mark', 'since'])
    expect(source.since(source.mark())).toEqual([])
    await wrapped.close()
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
  })

  it('does not register when start fails or is aborted and propagates the error', async () => {
    const inner = new FakeSessionProxy()
    const failure = new Error('start failed')
    inner.startImpl = async () => {
      throw failure
    }
    const registry = createProxyRecordRegistry()
    const wrapped = registry.wrap(() => inner)(policy)
    await expect(wrapped.start()).rejects.toBe(failure)
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
    inner.startImpl = async (options) => {
      if (options?.signal?.aborted) throw options.signal.reason
    }
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(wrapped.start({ signal: controller.signal })).rejects.toThrow('cancelled')
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
  })

  it('does not register twice when start succeeds twice on the same proxy', async () => {
    const inner = new FakeSessionProxy()
    const registry = createProxyRecordRegistry()
    const wrapped = registry.wrap(() => inner)(policy)
    await wrapped.start()
    const first = registry.proxyRecords(inner.url)
    expect(first).toBeDefined()
    await wrapped.start()
    expect(registry.proxyRecords(inner.url)).toBe(first)
    await wrapped.close()
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
  })

  it('rejects a duplicate live url without replacing or deleting the original', async () => {
    const first = new FakeSessionProxy()
    const second = new FakeSessionProxy()
    const registry = createProxyRecordRegistry()
    const firstProxy = registry.wrap(() => first)(policy)
    const secondProxy = registry.wrap(() => second)(policy)
    await firstProxy.start()
    const source = registry.proxyRecords(first.url)
    await expect(secondProxy.start()).rejects.toThrow(
      'the proxy record source is already registered'
    )
    expect(second.closeCalls).toBe(1)
    expect(registry.proxyRecords(first.url)).toBe(source)
    await secondProxy.close()
    expect(registry.proxyRecords(first.url)).toBe(source)
    await firstProxy.close()
    expect(registry.proxyRecords(first.url)).toBeUndefined()
  })

  it('unregisters in finally when close fails', async () => {
    const inner = new FakeSessionProxy()
    const failure = new Error('close failed')
    inner.closeImpl = async () => {
      throw failure
    }
    const registry = createProxyRecordRegistry()
    const wrapped = registry.wrap(() => inner)(policy)
    await wrapped.start()
    expect(registry.proxyRecords(inner.url)).toBeDefined()
    await expect(wrapped.close()).rejects.toBe(failure)
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
  })

  it('never registers a start that settles after close began', async () => {
    const inner = new FakeSessionProxy()
    let finishStart: () => void = () => undefined
    inner.startImpl = () =>
      new Promise<void>((resolve) => {
        finishStart = resolve
      })
    const registry = createProxyRecordRegistry()
    const wrapped = registry.wrap(() => inner)(policy)
    const starting = wrapped.start()
    await wrapped.close()
    finishStart()
    await starting
    expect(inner.startCalls).toBe(1)
    expect(inner.closeCalls).toBe(1)
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
    inner.startImpl = async () => undefined
    await wrapped.start()
    expect(inner.startCalls).toBe(2)
    expect(registry.proxyRecords(inner.url)).toBeUndefined()
  })

  it('works with a real ProxyAdapter on loopback from start to close', async () => {
    const registry = createProxyRecordRegistry()
    const factory = createProxyAdapterFactory({
      resolve: async () => [],
      dial: () => {
        throw new Error('dial should not be called')
      },
      recheck: () => () => undefined
    })
    const proxy = registry.wrap(factory)(policy)
    await proxy.start()
    try {
      const url = proxy.url
      const source = registry.proxyRecords(url)
      expect(source).toBeDefined()
      if (source === undefined) return
      expect(source.since(source.mark())).toEqual([])
      expect(Object.keys(source)).toEqual(['mark', 'since'])
    } finally {
      await proxy.close()
    }
    expect(registry.proxyRecords(proxy.url)).toBeUndefined()
  })
})
