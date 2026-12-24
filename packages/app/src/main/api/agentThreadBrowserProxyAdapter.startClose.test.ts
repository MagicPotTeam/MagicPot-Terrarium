/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/proxy.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the expected error texts. Modified for MagicPot.
 */
import { connect as netConnect } from 'node:net'
import { describe, expect, it } from 'vitest'
import { NetworkPolicy } from './agentThreadBrowserPolicy'
import { createProxyAdapterFactory } from './agentThreadBrowserProxyAdapter'
import { createProxyRecordRegistry } from './agentThreadBrowserProxyRegistry'

const canConnect = (port: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (result: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    setTimeout(() => finish(false), 1000).unref()
  })

const makeFactory = () =>
  createProxyAdapterFactory({
    resolve: async () => [],
    dial: () => netConnect({ host: '127.0.0.1', port: 1 }),
    recheck: () => () => undefined
  })

describe('C1-6 proxy start/close race', () => {
  it('close during start waits for start and does not leave the proxy port listening', async () => {
    const proxy = makeFactory()(new NetworkPolicy())
    const starting = proxy.start()
    const closing = proxy.close()
    const closingAgain = proxy.close()
    await starting
    await closing
    let port: number | null = null
    try {
      port = proxy.port
    } catch {
      port = null
    }
    expect(port).not.toBeNull()
    if (port === null) throw new Error('missing proxy port after startup')
    const listening = await canConnect(port)
    expect(listening).toBe(false)
    expect(closingAgain).toBe(closing)
  })

  it('close during a failing start resolves and leaves the proxy closed', async () => {
    const proxy = makeFactory()(new NetworkPolicy())
    const controller = new AbortController()
    const starting = proxy.start({ signal: controller.signal })
    const closing = proxy.close()
    const closingAgain = proxy.close()
    controller.abort()
    await expect(starting).rejects.toBeDefined()
    await expect(closing).resolves.toBeUndefined()
    expect(() => proxy.port).toThrow('the proxy is not started')
    expect(closingAgain).toBe(closing)
    await expect(proxy.close()).resolves.toBeUndefined()
    expect(() => proxy.port).toThrow('the proxy is not started')
  })

  it('a rejected second start does not replace the start that close waits for', async () => {
    const proxy = makeFactory()(new NetworkPolicy())
    const starting = proxy.start()
    await expect(proxy.start()).rejects.toThrow('the proxy was already started')
    const closing = proxy.close()
    await starting
    await closing
    let port: number | null = null
    try {
      port = proxy.port
    } catch {
      port = null
    }
    if (port === null) throw new Error('missing proxy port after startup')
    expect(await canConnect(port)).toBe(false)
  })

  it('ProxyRegistry.wrap closes during start without port listening or proxyRecords', async () => {
    const registry = createProxyRecordRegistry()
    const proxy = registry.wrap(makeFactory())(new NetworkPolicy())
    const starting = proxy.start()
    const closing = proxy.close()
    await starting
    await closing
    let port: number | null = null
    try {
      port = proxy.port
    } catch {
      port = null
    }
    if (port === null) throw new Error('missing proxy port after startup')
    expect(await canConnect(port)).toBe(false)
    expect(registry.proxyRecords(proxy.url)).toBeUndefined()
    await proxy.close()
  })
})
