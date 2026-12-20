import * as dns from 'node:dns'
import { createServer, Socket, connect as netConnect } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import {
  createSystemDialer,
  createSystemResolver,
  systemDialer,
  systemRecheck,
  systemLookupAll,
  type SystemConnectOptions,
  type SystemLookupAddress
} from './agentThreadBrowserSystemNet'

const entries = (items: readonly SystemLookupAddress[]): Promise<readonly SystemLookupAddress[]> =>
  Promise.resolve(items)

describe('system resolver', () => {
  it('filters family 4/6, preserves order, and dedupes by address and family', async () => {
    const lookup = vi.fn((hostname: string) => {
      expect(hostname).toBe('example.test')
      return entries([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: '0.0.0.0', family: 0 },
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.34', family: 6 },
        { address: '93.184.216.35', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
      ])
    })
    const resolve = createSystemResolver(lookup)
    expect(await resolve('example.test')).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      { address: '93.184.216.34', family: 6 },
      { address: '93.184.216.35', family: 4 }
    ])
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('uses all addresses with verbatim order when looking up localhost', async () => {
    const spy = vi.spyOn(dns.promises, 'lookup')
    try {
      const result = await systemLookupAll('localhost')
      expect(spy).toHaveBeenCalledWith('localhost', { all: true, order: 'verbatim' })
      expect(result.length).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('returns an empty list unchanged and propagates lookup errors as-is', async () => {
    expect(await createSystemResolver(async () => [])('empty.test')).toEqual([])
    const failure = Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' })
    const resolve = createSystemResolver(async () => {
      throw failure
    })
    await expect(resolve('missing.test')).rejects.toBe(failure)
  })
})

describe('system dialer', () => {
  it('connects with the audited address and a refusing lookup function', () => {
    const received: SystemConnectOptions[] = []
    const fakeConnect = vi.fn((options: SystemConnectOptions): Socket => {
      received.push(options)
      return new Socket()
    })
    const dialer = createSystemDialer(fakeConnect)
    const socket = dialer('127.0.0.1', 4, 8080)
    expect(socket).toBeInstanceOf(Socket)
    expect(fakeConnect).toHaveBeenCalledTimes(1)
    const options = received.at(-1)
    if (options === undefined) throw new Error('connect was not called')
    expect(options.host).toBe('127.0.0.1')
    expect(options.port).toBe(8080)
    expect(options.family).toBe(4)
    expect(options.autoSelectFamily).toBe(false)
    const callback = vi.fn()
    options.lookup('rebind.test', {}, callback)
    expect(callback).toHaveBeenCalledTimes(1)
    const firstCall = callback.mock.calls[0]
    expect(firstCall).toBeDefined()
    if (firstCall === undefined) return
    expect(firstCall[0]).toBeInstanceOf(Error)
    expect(String(firstCall[0].message)).toContain('refuses DNS resolution')
  })

  it('throws synchronously when the address family does not match', () => {
    const fakeConnect = vi.fn((_options: SystemConnectOptions): Socket => new Socket())
    const dialer = createSystemDialer(fakeConnect)
    expect(() => dialer('example.test', 4, 80)).toThrow(
      'the dial address does not match the address family'
    )
    expect(() => dialer('127.0.0.1', 6, 80)).toThrow(
      'the dial address does not match the address family'
    )
    expect(() => dialer('::1', 4, 80)).toThrow('the dial address does not match the address family')
    expect(fakeConnect).not.toHaveBeenCalled()
  })

  it('connects to a local loopback echo server with the production binding', async () => {
    const echo = createServer((socket) => {
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => socket.write(chunk))
    })
    const port = await new Promise<number>((resolve, reject) => {
      echo.once('error', reject)
      echo.listen(0, '127.0.0.1', () => {
        const address = echo.address()
        if (address !== null && typeof address === 'object') resolve(address.port)
        else reject(new Error('echo server did not bind'))
      })
    })
    let socket: Socket | null = null
    try {
      socket = systemDialer('127.0.0.1', 4, port)
      const active = socket
      await new Promise<void>((resolve, reject) => {
        active.once('connect', resolve)
        active.once('error', reject)
      })
      active.write(Buffer.from('ping'))
      const reply = await new Promise<Buffer>((resolve, reject) => {
        active.once('data', resolve)
        active.once('error', reject)
      })
      expect(reply.toString()).toBe('ping')
    } finally {
      if (socket !== null) socket.destroy()
      await new Promise<void>((resolve) => echo.close(() => resolve()))
    }
  })
})

describe('system recheck timer', () => {
  it('fires on the interval and stops after the returned disposer runs', () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const stop = systemRecheck(() => {
        calls += 1
      }, 100)
      vi.advanceTimersByTime(250)
      expect(calls).toBe(2)
      stop()
      vi.advanceTimersByTime(500)
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
