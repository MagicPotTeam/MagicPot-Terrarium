/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/proxy.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0: the expected error texts. Modified for MagicPot.
 */
import { createServer as createNetServer, connect as netConnect, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { EgressRecord } from './agentThreadBrowserEgress'
import { HostPattern, NetworkPolicy } from './agentThreadBrowserPolicy'
import {
  createProxyAdapterFactory,
  mergeTickEvents,
  normalizeKtHost,
  pyIpString
} from './agentThreadBrowserProxyAdapter'
import { PY_IP_ORACLE } from './agentThreadBrowserProxyAdapter.pyIp.generated'
import type { BrowserNetworkAddress } from './agentThreadBrowserNetwork'

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

const listen = (server: ReturnType<typeof createNetServer>) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
const fixture = async () => {
  const server = createNetServer((socket) => {
    socket.once('data', () => {
      if (!socket.destroyed)
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')
    })
    socket.on('error', () => undefined)
  })
  const port = await listen(server)
  const sockets = new Set<Socket>()
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy()
        server.close(() => resolve())
      })
  )
  return port
}
const readAll = (socket: Socket): Promise<Buffer> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = []
    socket.on('data', (c) => chunks.push(c))
    socket.once('close', () => resolve(Buffer.concat(chunks)))
    socket.once('error', () => resolve(Buffer.concat(chunks)))
    setTimeout(() => {
      socket.destroy()
      resolve(Buffer.concat(chunks))
    }, 400).unref()
  })
const sendRaw = async (proxyUrl: string, payload: string): Promise<string> => {
  const u = new URL(proxyUrl)
  const s = netConnect({ host: u.hostname, port: Number(u.port) })
  await new Promise<void>((resolve, reject) => {
    s.once('connect', resolve)
    s.once('error', reject)
  })
  s.write(payload)
  return (await readAll(s)).toString('utf8')
}
const untilTrue = async (p: () => boolean, ms = 1000): Promise<void> => {
  const end = Date.now() + ms
  while (!p()) {
    if (Date.now() > end) throw new Error('untilTrue timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}
const connectReq = 'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n'
const httpReq =
  'GET http://blocked.test/x HTTP/1.1\r\nHost: blocked.test\r\nConnection: close\r\n\r\n'
type Opts = {
  addresses?: readonly BrowserNetworkAddress[]
  failResolve?: boolean
  failDial?: boolean
  recheck?: (fn: () => void, ms: number) => () => void
}
const open = async (fixturePort: number, policy = new NetworkPolicy(), opts: Opts = {}) => {
  const factory = createProxyAdapterFactory({
    resolve: async () => {
      if (opts.failResolve) throw new Error('dns fail')
      return opts.addresses ?? [{ address: '93.184.216.34', family: 4 as const }]
    },
    dial: () => {
      const s = netConnect({ host: '127.0.0.1', port: fixturePort })
      if (opts.failDial) setImmediate(() => s.destroy(new Error('dial fail')))
      return s
    },
    recheck: opts.recheck ?? (() => () => undefined)
  })
  const proxy = factory(policy)
  await proxy.start()
  cleanup.push(() => proxy.close())
  return proxy
}

describe('agentThreadBrowserProxyAdapter (B6b-4 2a-R1)', () => {
  it('port before start throws KT message', () => {
    const proxy = createProxyAdapterFactory({
      resolve: async () => [],
      dial: () => netConnect({ host: '127.0.0.1', port: 1 }),
      recheck: () => () => undefined
    })(new NetworkPolicy())
    expect(() => proxy.port).toThrow('the proxy is not started')
  })
  it('url uses loopback ephemeral port', async () => {
    const proxy = await open(await fixture())
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`)
  })
  it('duplicate start throws KT message', async () => {
    const proxy = await open(await fixture())
    await expect(proxy.start()).rejects.toThrow('the proxy was already started')
  })
  it('close before start is a no-op and start still works', async () => {
    const f = await fixture()
    const proxy = createProxyAdapterFactory({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: () => netConnect({ host: '127.0.0.1', port: f }),
      recheck: () => () => undefined
    })(new NetworkPolicy())
    await proxy.close()
    await proxy.start()
    expect(proxy.url).toContain('http://127.0.0.1:')
    await proxy.close()
  })
  it('start after close throws already started', async () => {
    const proxy = await open(await fixture())
    await proxy.close()
    await expect(proxy.start()).rejects.toThrow('the proxy was already started')
  })
  it('port after close returns original port', async () => {
    const proxy = await open(await fixture())
    const p = proxy.port
    await proxy.close()
    expect(proxy.port).toBe(p)
  })
  it('https absolute-form is rejected as scheme with KT text', async () => {
    const proxy = await open(await fixture())
    const resp = await sendRaw(
      proxy.url,
      'GET https://example.test/x HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n'
    )
    expect(resp).toContain('HTTP/1.1 403')
    expect(resp).toContain('only http:// is forwarded; https uses CONNECT')
    expect(proxy.since(0).at(-1)).toMatchObject({ blocked: true, code: 'scheme', address: null })
  })
  it('host normalization keeps tab like KT _CONTROL', () => {
    expect(normalizeKtHost('bad\thost.example')).toContain('\t')
  })
  it('records KT request rejection with normalized host and KT response text', async () => {
    const proxy = await open(await fixture(), new NetworkPolicy({ blockHosts: ['blocked.test'] }))
    const resp = await sendRaw(proxy.url, httpReq)
    expect(resp.toLowerCase()).toContain('x-kt-browser-blocked: blocked_host')
    expect(resp).toContain('blocked.test is in block_hosts')
    const rec = proxy.since(0)
    expect(rec).toHaveLength(1)
    expect(rec[0]).toBeInstanceOf(EgressRecord)
    expect(rec[0]).toMatchObject({
      host: 'blocked.test',
      port: 80,
      method: 'GET',
      blocked: true,
      code: 'blocked_host',
      address: null
    })
  })
  it('maps B1-only floor rejection to KT text without raw B1 response', async () => {
    const proxy = await open(await fixture(), new NetworkPolicy(), {
      addresses: [{ address: '127.0.0.1', family: 4 }]
    })
    const resp = await sendRaw(
      proxy.url,
      'GET http://example.test/x HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n'
    )
    expect(resp).toContain('address 127.0.0.1 is loopback (set allow_loopback to permit)')
    expect(resp).not.toContain('Blocked: loopback')
    expect(proxy.since(0).at(-1)).toMatchObject({
      host: 'example.test',
      port: 80,
      method: 'GET',
      blocked: true,
      code: 'loopback',
      address: '127.0.0.1'
    })
  })
  it.each([
    [
      'resolve_failed',
      { failResolve: true },
      () => new NetworkPolicy(),
      {
        host: 'example.test',
        port: 443,
        method: 'CONNECT',
        blocked: false,
        code: 'resolve_failed',
        address: null
      }
    ],
    [
      'address reject',
      {},
      () => new NetworkPolicy({ blockHosts: ['93.184.216.34'] }),
      {
        host: 'example.test',
        port: 443,
        method: 'CONNECT',
        blocked: true,
        code: 'blocked_host',
        address: '93.184.216.34'
      }
    ],
    [
      'dial ok',
      {},
      () => new NetworkPolicy(),
      {
        host: 'example.test',
        port: 443,
        method: 'CONNECT',
        blocked: false,
        code: 'ok',
        address: '93.184.216.34'
      }
    ],
    [
      'upstream',
      { failDial: true },
      () => new NetworkPolicy(),
      {
        host: 'example.test',
        port: 443,
        method: 'CONNECT',
        blocked: false,
        code: 'upstream',
        address: '93.184.216.34'
      }
    ]
  ] as const)('records %s', async (_name, opts, policyFactory, expected) => {
    const proxy = await open(await fixture(), policyFactory(), opts)
    await sendRaw(proxy.url, connectReq)
    expect(proxy.since(0).at(-1)).toMatchObject(expected)
  })
  it('caps log and blocked at 256 and implements mark/since', async () => {
    const proxy = await open(await fixture(), new NetworkPolicy({ blockHosts: ['blocked.test'] }))
    for (let i = 0; i < 260; i++) await sendRaw(proxy.url, httpReq)
    expect(proxy.mark()).toBe(260)
    expect(proxy.since(0)).toHaveLength(256)
    expect(proxy.since(255)).toHaveLength(5)
    expect(proxy.since(260)).toEqual([])
    expect(proxy.drainBlocked()).toHaveLength(256)
  })
  it('forgetBlocked compares by reference and drainBlocked returns originals', async () => {
    const proxy = await open(await fixture(), new NetworkPolicy({ blockHosts: ['blocked.test'] }))
    for (let i = 0; i < 2; i++) await sendRaw(proxy.url, httpReq)
    const recs = proxy.since(0)
    const copy = new EgressRecord(
      recs[0].host,
      recs[0].port,
      recs[0].method,
      recs[0].blocked,
      recs[0].code,
      recs[0].address
    )
    proxy.forgetBlocked([copy])
    const kept = proxy.drainBlocked()
    expect(kept).toHaveLength(2)
    expect(kept[0]).toBe(recs[0])
    expect(kept[1]).toBe(recs[1])
    await sendRaw(proxy.url, httpReq)
    await sendRaw(proxy.url, httpReq)
    const recs2 = proxy.since(2)
    proxy.forgetBlocked([recs2[0]])
    const left = proxy.drainBlocked()
    expect(left).toHaveLength(1)
    expect(left[0]).toBe(recs2[1])
  })
  it('aborting start leaves no listener behind', async () => {
    const f = await fixture()
    const proxy = createProxyAdapterFactory({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: () => netConnect({ host: '127.0.0.1', port: f }),
      recheck: () => () => undefined
    })(new NetworkPolicy())
    const c = new AbortController()
    const p = proxy.start({ signal: c.signal })
    c.abort()
    await expect(p).rejects.toThrow()
    expect(() => proxy.port).toThrow('the proxy is not started')
  })
  it('rejudge checks host, records rejudge decision with pinned address and cuts, returning count', async () => {
    let deny: string | null = null
    const policy = new NetworkPolicy({ externalCheck: () => deny })
    const proxy = await open(await fixture(), policy)
    await sendRaw(proxy.url, connectReq)
    deny = 'blocked by policy'
    expect(await proxy.rejudge()).toBe(1)
    expect(proxy.since(0).at(-1)).toMatchObject({
      host: 'example.test',
      port: 443,
      method: 'CONNECT',
      blocked: true,
      code: 'external',
      address: '93.184.216.34'
    })
  })
  it('rejudge checks pinned address with checkAddress', async () => {
    const policy = new NetworkPolicy()
    const proxy = await open(await fixture(), policy)
    await sendRaw(proxy.url, connectReq)
    ;(policy.blockHosts as unknown as HostPattern[]).push(HostPattern.parse('93.184.216.34'))
    expect(await proxy.rejudge()).toBe(1)
    expect(proxy.since(0).at(-1)).toMatchObject({
      blocked: true,
      code: 'blocked_host',
      address: '93.184.216.34'
    })
  })
  it('uses one manual timer only while connections exist, runs fn then rejudge', async () => {
    let scheduled: (() => void) | null = null
    let schedules = 0
    let stops = 0
    const intervals: number[] = []
    const recheck = (fn: () => void, ms: number) => {
      scheduled = fn
      schedules += 1
      intervals.push(ms)
      return () => {
        stops += 1
        if (scheduled === fn) scheduled = null
      }
    }
    let deny: string | null = null
    const proxy = await open(await fixture(), new NetworkPolicy({ externalCheck: () => deny }), {
      recheck
    })
    expect(schedules).toBe(0)
    const s = await sendRaw(proxy.url, connectReq)
    expect(s).toContain('200 Connection Established')
    expect(schedules).toBe(1)
    expect(intervals).toEqual([2000])
    deny = 'tick deny'
    ;(scheduled as (() => void) | null)?.()
    await untilTrue(() => proxy.since(0).some((r) => r.code === 'external'))
    const recs = proxy.since(0).filter((r) => r.blocked)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ code: 'external', address: '93.184.216.34' })
    await untilTrue(() => stops >= 1)
    expect(schedules).toBe(1)
  })
  it.each([
    [
      'KT cut wins over B1 decision',
      [
        {
          kind: 'decision',
          id: 'c1',
          host: 'h',
          port: 80,
          method: 'GET',
          target: 'http://h/',
          address: null,
          phase: 'address',
          allowed: false,
          code: 'blocked_host',
          recorded: true
        }
      ],
      ['c1'],
      0,
      ['c1']
    ],
    [
      'B1 decision kept when id not cut',
      [
        {
          kind: 'decision',
          id: 'c2',
          host: 'h',
          port: 80,
          method: 'GET',
          target: 'http://h/',
          address: null,
          phase: 'address',
          allowed: false,
          code: 'blocked_host',
          recorded: true
        }
      ],
      ['c1'],
      1,
      ['c1']
    ],
    [
      'recorded false decision not recorded',
      [
        {
          kind: 'decision',
          id: 'c1',
          host: 'h',
          port: 80,
          method: 'GET',
          target: 'http://h/',
          address: null,
          phase: 'early',
          allowed: false,
          code: 'framing',
          recorded: false
        }
      ],
      ['c1'],
      0,
      ['c1']
    ],
    ['closed event removes id', [{ kind: 'closed', id: 'c3' }], ['c1'], 0, ['c1', 'c3']],
    [
      'decision without id is kept',
      [
        {
          kind: 'decision',
          host: 'h',
          port: 80,
          method: 'GET',
          target: 'http://h/',
          address: null,
          phase: 'request',
          allowed: false,
          code: 'blocked_host',
          recorded: true
        }
      ],
      ['c1'],
      1,
      ['c1']
    ]
  ] as const)('mergeTickEvents: %s', (_name, buffered, cutIds, decisionCount, removeIds) => {
    const merged = mergeTickEvents(buffered as never, cutIds)
    expect(merged.decisions).toHaveLength(decisionCount)
    expect(merged.removeIds.sort()).toEqual([...removeIds].sort())
  })
  it('close during starting waits for the start, then closes the listener', async () => {
    const f = await fixture()
    const proxy = createProxyAdapterFactory({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: () => netConnect({ host: '127.0.0.1', port: f }),
      recheck: () => () => undefined
    })(new NetworkPolicy())
    const starting = proxy.start()
    await proxy.close()
    await starting
    const p = proxy.port
    const probeConnect = () =>
      new Promise<boolean>((resolve) => {
        const s = netConnect({ host: '127.0.0.1', port: p })
        s.once('connect', () => {
          s.destroy()
          resolve(true)
        })
        s.once('error', () => resolve(false))
      })
    expect(await probeConnect()).toBe(false)
    await proxy.close()
    expect(await probeConnect()).toBe(false)
  })
  it.each(PY_IP_ORACLE.map((c) => [c.input, c.expected] as const))(
    'pyIpString(%s)',
    (input, expected) => {
      expect(pyIpString(input)).toBe(expected)
    }
  )
  it('validates optional adapter numeric limits', () => {
    const deps = {
      resolve: async () => [],
      dial: () => netConnect({ host: '127.0.0.1', port: 1 }),
      recheck: () => () => undefined
    }
    expect(() => createProxyAdapterFactory(deps, { logSize: 1.5 })).toThrow(
      'Invalid adapter option logSize'
    )
    expect(() => createProxyAdapterFactory(deps, { maxHeaderBytes: 0 })).toThrow(
      'Invalid adapter option maxHeaderBytes'
    )
    expect(() => createProxyAdapterFactory(deps, { connectTimeoutMs: -1 })).toThrow(
      'Invalid adapter option connectTimeoutMs'
    )
  })
})
