import { createServer as createHttpServer, type ServerResponse } from 'node:http'
import {
  connect as netConnect,
  createServer as createNetServer,
  Socket,
  type Server as NetServer
} from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkBrowserConnectAuthority,
  checkBrowserHttpTarget,
  classifyBrowserAddress,
  createBrowserNetworkPolicy,
  normalizeBrowserHost,
  startBrowserNetworkProxy,
  type BrowserNetworkPolicy,
  type BrowserNetworkPolicyOptions,
  type BrowserNetworkProxy,
  type BrowserNetworkProxyOptions
} from './agentThreadBrowserNetwork'

const PUBLIC_V4 = '93.184.216.34'
const PUBLIC_V6 = '2606:2800:220:1:248:1893:25c8:1946'
const LARGE_BODY = Buffer.alloc(1536 * 1024, 0x61)

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

const listen = (server: NetServer | ReturnType<typeof createHttpServer>) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })

type Address = { address: string; family: 4 | 6 }
type ProbeOptions = {
  policy?: BrowserNetworkPolicy | (() => BrowserNetworkPolicy)
  addresses?: readonly Address[]
  resolve?: (hostname: string) => Promise<readonly Address[]>
  dial?: (address: string, family: 4 | 6, port: number) => Socket
  headerTimeoutMs?: number
  connectTimeoutMs?: number
  recheck?: (fn: () => void, ms: number) => () => void
  maxConnections?: number
  idleTimeoutMs?: number
  describeDenial?: (
    reason: import('./agentThreadBrowserNetwork').BrowserBlockedReason,
    ctx: { host: string; port: number; address: string | null; target: string }
  ) => { status: number; code: string; text: string }
  event?: (event: import('./agentThreadBrowserNetwork').BrowserNetworkProxyEvent) => void
  judgeHost?: (
    input: Parameters<NonNullable<BrowserNetworkProxyOptions['judgeHost']>>[0]
  ) => unknown
  judgeUrl?: (input: Parameters<NonNullable<BrowserNetworkProxyOptions['judgeUrl']>>[0]) => unknown
  judgeAddress?: (address: string, port: number) => unknown
}
type Probe = {
  proxy: BrowserNetworkProxy
  resolve: ReturnType<typeof vi.fn<(hostname: string) => Promise<readonly Address[]>>>
  dial: ReturnType<typeof vi.fn<(address: string, family: 4 | 6, port: number) => Socket>>
}
const start = async (fixturePort: number, options: ProbeOptions = {}): Promise<Probe> => {
  const resolve = vi.fn(
    options.resolve ??
      (async () => options.addresses ?? [{ address: PUBLIC_V4, family: 4 as const }])
  )
  const dial = vi.fn(
    options.dial ??
      ((_address: string, _family: 4 | 6, _port: number) =>
        netConnect({ host: '127.0.0.1', port: fixturePort }))
  )
  const proxy = await startBrowserNetworkProxy({
    ...(options.policy ? { policy: options.policy } : {}),
    resolve,
    dial,
    ...(options.headerTimeoutMs ? { headerTimeoutMs: options.headerTimeoutMs } : {}),
    ...(options.connectTimeoutMs ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
    ...(options.recheck ? { recheck: options.recheck } : {}),
    ...(options.maxConnections ? { maxConnections: options.maxConnections } : {}),
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    ...(options.describeDenial ? { describeDenial: options.describeDenial } : {}),
    ...(options.event ? { event: options.event } : {}),
    ...(options.judgeHost ? { judgeHost: options.judgeHost } : {}),
    ...(options.judgeUrl ? { judgeUrl: options.judgeUrl } : {}),
    ...(options.judgeAddress ? { judgeAddress: options.judgeAddress } : {})
  } as BrowserNetworkProxyOptions)
  cleanup.push(() => proxy.close())
  return { proxy, resolve, dial }
}

const connectProxy = async (port: number): Promise<Socket> => {
  const socket = netConnect({ host: '127.0.0.1', port })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  return socket
}

const readUntil = (
  socket: Socket,
  predicate: (buffer: Buffer) => boolean,
  timeoutMs = 2000
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('readUntil timed out'))
    }, timeoutMs)
    const finish = (error?: Error) => {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('close', onClose)
      socket.removeListener('error', onError)
      if (error) reject(error)
      else resolve(buffer)
    }
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (predicate(buffer)) finish()
    }
    const onClose = () => finish()
    const onError = (error: Error) => finish(error)
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.once('error', onError)
  })

const readAll = (socket: Socket, timeoutMs = 2000) => readUntil(socket, () => false, timeoutMs)

const waitClose = (socket: Socket, timeoutMs = 1500): Promise<void> =>
  new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve()
    const timer = setTimeout(() => reject(new Error('socket did not close')), timeoutMs)
    socket.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const until = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('until timed out')
    await sleep(5)
  }
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const splitRawResponse = (data: Buffer) => {
  const marker = data.indexOf('\r\n\r\n')
  if (marker < 0) throw new Error('response has no header terminator')
  return { headerText: data.subarray(0, marker).toString('utf8'), body: data.subarray(marker + 4) }
}

/** Pause the client for pauseMs, then read; optionally throttle one data event per slowReadMs. */
const collectPaused = (socket: Socket, pauseMs: number, slowReadMs = 0): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      socket.destroy()
      reject(new Error('collect timed out'))
    }, 12000)
    const finish = (error?: Error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.removeListener('end', onEnd)
      socket.removeListener('error', onError)
      if (error) reject(error)
      else resolve(Buffer.concat(chunks))
    }
    const onEnd = () => finish()
    const onError = (error: Error) => finish(error)
    socket.once('end', onEnd)
    socket.once('error', onError)
    socket.pause()
    if (slowReadMs > 0) {
      setTimeout(() => {
        socket.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          socket.pause()
          setTimeout(() => {
            if (!socket.destroyed) socket.resume()
          }, slowReadMs)
        })
        if (!socket.destroyed) socket.resume()
      }, pauseMs)
    } else {
      socket.on('data', (chunk: Buffer) => chunks.push(chunk))
      setTimeout(() => {
        if (!socket.destroyed) socket.resume()
      }, pauseMs)
    }
  })

const echoFixture = async (): Promise<number> => {
  const server = createNetServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('error', () => undefined)
  })
  const port = await listen(server)
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return port
}

const httpFixture = async () => {
  const sockets = new Set<Socket>()
  const slow: ServerResponse[] = []
  let slowClosed = 0
  const seen: Array<{
    method?: string
    url?: string
    headers: Record<string, string | string[] | undefined>
    body: string
  }> = []
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body })
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://blocked.test/next', 'content-length': 0 })
        res.end()
        return
      }
      if (req.url === '/slow') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        slow.push(res)
        res.on('close', () => {
          slowClosed += 1
        })
        return
      }
      if (req.url === '/chunked-response') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('he')
        setTimeout(() => res.end('llo'), 10)
        return
      }
      if (req.url === '/large') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': LARGE_BODY.length
        })
        res.end(LARGE_BODY)
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain', 'x-fixture': 'yes' })
      res.end(`fixture:${req.method}:${req.url}:${body}`)
    })
  })
  server.on('upgrade', (req, socket) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body: '' })
    if (req.url === '/ws-denied') {
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nnope\r\n0\r\n\r\n'
      )
      socket.end()
      return
    }
    if (req.url === '/ws-large') {
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/octet-stream\r\nContent-Length: ${LARGE_BODY.length}\r\n\r\n`
      )
      socket.write(LARGE_BODY)
      socket.end()
      return
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
    )
    socket.on('data', (chunk: Buffer) => socket.write(chunk))
    socket.on('error', () => undefined)
  })
  const port = await listen(server)
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.closeAllConnections()
        server.close(() => resolve())
      })
  )
  return { port, seen, slow, slowClosed: () => slowClosed }
}

describe('browser network policy', () => {
  it('classifies IPv4 special-use ranges and public addresses', () => {
    const cases: Array<[string, string | undefined]> = [
      ['93.184.216.34', undefined],
      ['8.8.8.8', undefined],
      ['127.0.0.1', 'loopback'],
      ['127.255.255.254', 'loopback'],
      ['10.0.0.1', 'private'],
      ['172.16.0.1', 'private'],
      ['172.31.255.255', 'private'],
      ['172.32.0.1', undefined],
      ['192.168.1.1', 'private'],
      ['100.64.0.1', 'cgnat'],
      ['100.127.255.254', 'cgnat'],
      ['100.128.0.1', undefined],
      ['169.254.169.254', 'metadata'],
      ['169.254.0.1', 'link-local'],
      ['0.0.0.0', 'unspecified'],
      ['0.1.2.3', 'unspecified'],
      ['224.0.0.1', 'multicast'],
      ['239.255.255.250', 'multicast'],
      ['240.0.0.1', 'reserved'],
      ['255.255.255.255', 'reserved'],
      ['192.0.0.8', 'reserved'],
      ['192.0.2.1', 'reserved'],
      ['192.88.99.1', 'reserved'],
      ['198.18.0.1', 'reserved'],
      ['198.51.100.7', 'reserved'],
      ['203.0.113.9', 'reserved'],
      ['not-an-ip', 'malformed'],
      ['010.0.0.1', 'malformed']
    ]
    for (const [address, expected] of cases)
      expect(classifyBrowserAddress(address), address).toBe(expected)
  })

  it('classifies IPv6 special-use ranges, embedded IPv4 forms and global unicast', () => {
    const cases: Array<[string, string | undefined]> = [
      [PUBLIC_V6, undefined],
      ['2001:4860:4860::8888', undefined],
      ['::', 'unspecified'],
      ['::1', 'loopback'],
      ['fc00::1', 'ula'],
      ['fd12:3456:789a::1', 'ula'],
      ['fe80::1', 'link-local'],
      ['fec0::1', 'private'],
      ['ff02::1', 'multicast'],
      ['100::1', 'reserved'],
      ['2001::1', 'reserved'],
      ['2001:db8::1', 'reserved'],
      ['2001:2::1', 'reserved'],
      ['2001:10::1', 'reserved'],
      ['64:ff9b:1::1', 'reserved'],
      ['4000::1', 'ipv6-scope'],
      ['::ffff:127.0.0.1', 'loopback'],
      ['::ffff:10.0.0.1', 'private'],
      ['::ffff:169.254.169.254', 'metadata'],
      ['::ffff:93.184.216.34', undefined],
      ['::ffff:5db8:d822', undefined],
      ['::10.0.0.1', 'ipv6-scope'],
      ['::93.184.216.34', 'ipv6-scope'],
      ['64:ff9b::a00:1', 'ipv6-scope'],
      ['64:ff9b::5db8:d822', 'ipv6-scope'],
      ['2002:0a00:0001::1', 'private'],
      ['2002:5db8:d822::1', undefined],
      ['2002:7f00:0001::1', 'loopback'],
      ['2002:c000:0201::1', 'reserved'],
      ['2002:a9fe:a9fe::1', 'metadata'],
      ['2001:db8::ffff:10.0.0.1', 'reserved'],
      ['zz::1', 'malformed']
    ]
    for (const [address, expected] of cases)
      expect(classifyBrowserAddress(address), address).toBe(expected)
  })

  it('normalizes hosts and rejects malformed, control and whitespace hosts', () => {
    expect(normalizeBrowserHost('Example.COM.')).toEqual({
      ok: true,
      host: 'example.com',
      kind: 'domain'
    })
    expect(normalizeBrowserHost('BÜCHER.example')).toEqual({
      ok: true,
      host: 'xn--bcher-kva.example',
      kind: 'domain'
    })
    expect(normalizeBrowserHost('93.184.216.34')).toEqual({
      ok: true,
      host: '93.184.216.34',
      kind: 'ipv4'
    })
    expect(normalizeBrowserHost('[2606:4700::1111]')).toEqual({
      ok: true,
      host: '2606:4700::1111',
      kind: 'ipv6'
    })
    expect(normalizeBrowserHost('::ffff:127.0.0.1')).toEqual({
      ok: true,
      host: '::ffff:7f00:1',
      kind: 'ipv6'
    })
    for (const bad of [
      '',
      'a b',
      'a\x00b',
      'a\x7fb',
      'a..b',
      '-a.com',
      'a-.com',
      '[::1',
      'a/b',
      'user@host',
      `${'a'.repeat(300)}.com`
    ])
      expect(normalizeBrowserHost(bad).ok, JSON.stringify(bad.slice(0, 20))).toBe(false)
  })

  it('validates host patterns, normalizes IDNA and applies block precedence', () => {
    const invalid = [
      '',
      '*',
      '*.',
      '*.[2606:4700::1111]',
      '*.1.2.3.4',
      'example.com:0',
      'example.com:65536',
      'example.com:abc',
      'http://example.com',
      'user@example.com',
      'a/b',
      'a b',
      'exa*mple.com',
      '2606:4700::1111'
    ]
    for (const pattern of invalid)
      expect(
        () => createBrowserNetworkPolicy({ allowHosts: [pattern] }),
        JSON.stringify(pattern)
      ).toThrow()
    expect(() => createBrowserNetworkPolicy({ allowPrivate: true } as never)).toThrow()
    expect(() => createBrowserNetworkPolicy({ allowLoopback: true } as never)).toThrow()
    const policy = createBrowserNetworkPolicy({
      allowHosts: ['*.example.com', 'exact.test', 'bücher.example', 'host.test:8443'],
      blockHosts: ['bad.example.com', 'host.test']
    })
    expect(policy.checkHost('a.b.example.com', 443)).toBeUndefined()
    expect(policy.checkHost('example.com', 443)).toBe('host-not-allowed')
    expect(policy.checkHost('bad.example.com', 443)).toBe('blocked-host')
    expect(policy.checkHost('exact.test', 80)).toBeUndefined()
    expect(policy.checkHost('EXACT.TEST.', 80)).toBeUndefined()
    expect(policy.checkHost('xn--bcher-kva.example', 443)).toBeUndefined()
    expect(policy.checkHost('host.test', 8443)).toBe('blocked-host')
    expect(policy.checkHost('other.test', 443)).toBe('host-not-allowed')
    const portScoped = createBrowserNetworkPolicy({ allowHosts: ['host.test:8443'] })
    expect(portScoped.checkHost('host.test', 8443)).toBeUndefined()
    expect(portScoped.checkHost('host.test', 443)).toBe('host-not-allowed')
    const open = createBrowserNetworkPolicy()
    expect(open.checkHost('anything.test', 443)).toBeUndefined()
    expect(open.checkHost('anything.test', 443)).toBeUndefined()
    expect(open.checkAddress('127.0.0.1', 80)).toBe('loopback')
    const ipBlock = createBrowserNetworkPolicy({
      blockHosts: ['93.184.216.34', '[2606:4700::1111]:443']
    })
    expect(ipBlock.checkAddress('93.184.216.34')).toBe('blocked-host')
    expect(ipBlock.checkAddress('2606:4700::1111', 443)).toBe('blocked-host')
    expect(ipBlock.checkAddress('2606:4700::1111', 80)).toBeUndefined()
  })

  it('checks http URLs and CONNECT authorities: scheme, credentials, port, control, host', () => {
    const policy = createBrowserNetworkPolicy()
    expect(checkBrowserHttpTarget(policy, 'http://example.test:8080/a/b?c=1#frag')).toEqual({
      ok: true,
      host: 'example.test',
      hostKind: 'domain',
      port: 8080,
      hostHeader: 'example.test:8080',
      path: '/a/b?c=1'
    })
    expect(checkBrowserHttpTarget(policy, 'http://example.test')).toMatchObject({
      ok: true,
      port: 80,
      hostHeader: 'example.test',
      path: '/'
    })
    expect(checkBrowserHttpTarget(policy, 'http://[2606:4700::1111]/x')).toMatchObject({
      ok: true,
      host: '2606:4700::1111',
      hostKind: 'ipv6',
      hostHeader: '[2606:4700::1111]',
      path: '/x'
    })
    expect(checkBrowserHttpTarget(policy, 'http://[2606:4700::1111]:8080/')).toMatchObject({
      hostHeader: '[2606:4700::1111]:8080'
    })
    expect(checkBrowserHttpTarget(policy, 'https://example.test/')).toMatchObject({
      ok: false,
      reason: 'scheme',
      host: 'example.test'
    })
    expect(checkBrowserHttpTarget(policy, 'ftp://example.test/')).toMatchObject({
      ok: false,
      reason: 'scheme'
    })
    expect(checkBrowserHttpTarget(policy, '/just/a/path')).toMatchObject({
      ok: false,
      reason: 'malformed'
    })
    expect(checkBrowserHttpTarget(policy, 'http://user:pw@example.test/')).toMatchObject({
      ok: false,
      reason: 'credentials',
      host: 'example.test'
    })
    expect(checkBrowserHttpTarget(policy, 'http://example.test:0/')).toMatchObject({
      ok: false,
      reason: 'port'
    })
    for (const raw of ['http://example.test:65536/', 'http://example.test:abc/'])
      expect(checkBrowserHttpTarget(policy, raw)).toMatchObject({ ok: false, reason: 'malformed' })
    expect(checkBrowserHttpTarget(policy, 'http://exa\x01mple.test/')).toMatchObject({
      ok: false,
      reason: 'control-char'
    })
    expect(checkBrowserHttpTarget(policy, 'http://127.0.0.1/')).toMatchObject({
      ok: false,
      reason: 'loopback'
    })
    expect(checkBrowserHttpTarget(policy, 'http://169.254.169.254/latest')).toMatchObject({
      ok: false,
      reason: 'metadata'
    })
    expect(checkBrowserHttpTarget(policy, 'http://[::ffff:10.0.0.1]/')).toMatchObject({
      ok: false,
      reason: 'private'
    })
    expect(checkBrowserHttpTarget(policy, 'http://[fe80::1]/')).toMatchObject({
      ok: false,
      reason: 'link-local'
    })
    expect(checkBrowserConnectAuthority(policy, 'example.test:443')).toEqual({
      ok: true,
      host: 'example.test',
      hostKind: 'domain',
      port: 443
    })
    expect(checkBrowserConnectAuthority(policy, '[2606:4700::1111]:443')).toEqual({
      ok: true,
      host: '2606:4700::1111',
      hostKind: 'ipv6',
      port: 443
    })
    expect(checkBrowserConnectAuthority(policy, 'example.test:0')).toMatchObject({
      ok: false,
      reason: 'port'
    })
    expect(checkBrowserConnectAuthority(policy, 'example.test:70000')).toMatchObject({
      ok: false,
      reason: 'port'
    })
    expect(checkBrowserConnectAuthority(policy, 'example.test')).toMatchObject({
      ok: false,
      reason: 'malformed'
    })
    expect(checkBrowserConnectAuthority(policy, 'user@example.test:443')).toMatchObject({
      ok: false,
      reason: 'credentials'
    })
    for (const authority of ['example.test:443/path', 'example.test:443?q=1', 'example.test:443#x'])
      expect(checkBrowserConnectAuthority(policy, authority)).toMatchObject({
        ok: false,
        reason: 'malformed'
      })
    expect(checkBrowserConnectAuthority(policy, '127.0.0.1:443')).toMatchObject({
      ok: false,
      reason: 'loopback'
    })
    expect(checkBrowserConnectAuthority(policy, '169.254.169.254:80')).toMatchObject({
      ok: false,
      reason: 'metadata'
    })
    // Only IPv4-mapped ::ffff/96 is judged as IPv4; NAT64/compatible public targets are scope-denied.
    expect(checkBrowserConnectAuthority(policy, '[64:ff9b::5db8:d822]:443')).toMatchObject({
      ok: false,
      reason: 'ipv6-scope'
    })
    expect(checkBrowserConnectAuthority(policy, '[::93.184.216.34]:443')).toMatchObject({
      ok: false,
      reason: 'ipv6-scope'
    })
  })
})

describe('browser network proxy', () => {
  it('tunnels CONNECT through one judged DNS lookup and dials only the approved numeric address', async () => {
    const fixturePort = await echoFixture()
    const { proxy, resolve, dial } = await start(fixturePort)
    const socket = await connectProxy(proxy.port)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const head = await readUntil(socket, (buffer) => buffer.includes('\r\n\r\n'))
    expect(head.toString('utf8')).toBe('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.write('ping-one')
    expect((await readUntil(socket, (b) => b.length >= 8)).toString('utf8')).toBe('ping-one')
    socket.write('ping-two')
    expect((await readUntil(socket, (b) => b.length >= 8)).toString('utf8')).toBe('ping-two')
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith('example.test')
    expect(dial).toHaveBeenCalledTimes(1)
    expect(dial).toHaveBeenCalledWith(PUBLIC_V4, 4, 443)
    socket.destroy()
  })

  it('forwards absolute-form HTTP as origin-form, strips proxy/hop/forwarded headers and keeps origin headers', async () => {
    const fixture = await httpFixture()
    const { proxy, resolve, dial } = await start(fixture.port)
    const socket = await connectProxy(proxy.port)
    socket.write(
      [
        'GET http://example.test/hello?x=1 HTTP/1.1',
        'Host: EXAMPLE.TEST.',
        'Proxy-Authorization: Basic c2VjcmV0',
        'Proxy-Connection: keep-alive',
        'Forwarded: for=1.2.3.4',
        'X-Forwarded-For: 9.9.9.9',
        'Via: 1.1 someone',
        'Keep-Alive: timeout=5',
        'TE: trailers',
        'Connection: close, X-Hop',
        'X-Hop: secret',
        'X-Keep: yes',
        'Cookie: a=b',
        'Authorization: Bearer origin-token',
        'User-Agent: fixture-agent',
        '',
        ''
      ].join('\r\n')
    )
    const response = (await readAll(socket)).toString('utf8')
    expect(response).toContain('HTTP/1.1 200 OK')
    expect(response).toContain('fixture:GET:/hello?x=1:')
    expect(fixture.seen).toHaveLength(1)
    const seen = fixture.seen[0]
    expect(seen.method).toBe('GET')
    expect(seen.url).toBe('/hello?x=1')
    expect(seen.headers.host).toBe('example.test')
    expect(seen.headers['x-keep']).toBe('yes')
    expect(seen.headers.cookie).toBe('a=b')
    expect(seen.headers.authorization).toBe('Bearer origin-token')
    expect(seen.headers['user-agent']).toBe('fixture-agent')
    for (const stripped of [
      'proxy-authorization',
      'proxy-connection',
      'forwarded',
      'x-forwarded-for',
      'via',
      'keep-alive',
      'te',
      'x-hop'
    ])
      expect(seen.headers[stripped], stripped).toBeUndefined()
    expect(seen.headers.connection).toBe('close')
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith('example.test')
    expect(dial).toHaveBeenCalledWith(PUBLIC_V4, 4, 80)
  })

  it('streams request and response bodies, including chunked framing', async () => {
    const fixture = await httpFixture()
    const { proxy } = await start(fixture.port)
    const withLength = await connectProxy(proxy.port)
    withLength.write(
      'POST http://example.test/echo HTTP/1.1\r\nHost: example.test\r\nContent-Length: 5\r\n\r\nhello'
    )
    expect((await readAll(withLength)).toString('utf8')).toContain('fixture:POST:/echo:hello')
    const chunked = await connectProxy(proxy.port)
    chunked.write(
      'POST http://example.test/echo HTTP/1.1\r\nHost: example.test\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nworld\r\n0\r\n\r\n'
    )
    expect((await readAll(chunked)).toString('utf8')).toContain('fixture:POST:/echo:world')
    const chunkedResponse = await connectProxy(proxy.port)
    chunkedResponse.write(
      'GET http://example.test/chunked-response HTTP/1.1\r\nHost: example.test\r\n\r\n'
    )
    const response = (await readAll(chunkedResponse)).toString('utf8')
    // The raw client socket sees the upstream chunked framing preserved by the proxy.
    expect(response).toContain('Transfer-Encoding: chunked')
    expect(response).toContain('2\r\nhe\r\n3\r\nllo\r\n0\r\n')
    expect(fixture.seen.map((entry) => entry.url)).toEqual(['/echo', '/echo', '/chunked-response'])
  })

  it('tunnels an absolute-form WebSocket upgrade and then passes bytes in both directions', async () => {
    const fixture = await httpFixture()
    const { proxy, dial } = await start(fixture.port)
    const socket = await connectProxy(proxy.port)
    socket.write(
      'GET http://example.test/ws HTTP/1.1\r\nHost: example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    )
    const head = await readUntil(socket, (buffer) => buffer.includes('\r\n\r\n'))
    expect(head.toString('utf8')).toContain('HTTP/1.1 101 Switching Protocols')
    socket.write('ws-frame')
    expect((await readUntil(socket, (b) => b.length >= 8)).toString('utf8')).toBe('ws-frame')
    expect(dial).toHaveBeenCalledWith(PUBLIC_V4, 4, 80)
    const refused = await connectProxy(proxy.port)
    refused.write(
      'GET http://example.test/ws-denied HTTP/1.1\r\nHost: example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    )
    const refusedResponse = (await readAll(refused)).toString('utf8')
    expect(refusedResponse).toContain('HTTP/1.1 403 Forbidden')
    expect(refusedResponse).toContain('nope')
    expect(refusedResponse).toContain('connection: close')
    expect(refusedResponse).not.toContain('chunked')
  })

  it('denies blocked hosts, allowlist misses and private or special DNS answers before dialling', async () => {
    const fixture = await echoFixture()
    const blocked = await start(fixture, {
      policy: createBrowserNetworkPolicy({ blockHosts: ['blocked.test'] })
    })
    const denied = await connectProxy(blocked.proxy.port)
    denied.write('CONNECT blocked.test:443 HTTP/1.1\r\nHost: blocked.test:443\r\n\r\n')
    const deniedHead = (await readAll(denied)).toString('utf8')
    expect(deniedHead).toContain('HTTP/1.1 403 Forbidden')
    expect(deniedHead).toContain('Blocked: blocked-host')
    expect(blocked.resolve).not.toHaveBeenCalled()
    expect(blocked.dial).not.toHaveBeenCalled()
    expect(blocked.proxy.drainBlockedRequests()).toEqual([
      { host: 'blocked.test', reason: 'blocked-host' }
    ])

    const allowlisted = await start(fixture, {
      policy: createBrowserNetworkPolicy({ allowHosts: ['only.test'] })
    })
    const notAllowed = await connectProxy(allowlisted.proxy.port)
    notAllowed.write('CONNECT other.test:443 HTTP/1.1\r\nHost: other.test:443\r\n\r\n')
    expect((await readAll(notAllowed)).toString('utf8')).toContain('Blocked: host-not-allowed')
    expect(allowlisted.dial).not.toHaveBeenCalled()

    for (const [addresses, reason] of [
      [[{ address: '127.0.0.1', family: 4 }], 'loopback'],
      [[{ address: '10.0.0.5', family: 4 }], 'private'],
      [[{ address: '169.254.169.254', family: 4 }], 'metadata'],
      [[{ address: 'fe80::1', family: 6 }], 'link-local'],
      [[{ address: 'fd00::5', family: 6 }], 'ula']
    ] as const) {
      const probe = await start(fixture, { addresses })
      const socket = await connectProxy(probe.proxy.port)
      socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
      const response = (await readAll(socket)).toString('utf8')
      expect(response).toContain('HTTP/1.1 403 Forbidden')
      expect(response).toContain(`Blocked: ${reason}`)
      expect(probe.dial).not.toHaveBeenCalled()
      expect(probe.proxy.drainBlockedRequests()).toEqual([{ host: 'example.test', reason }])
    }
  })

  it('refuses a request when any DNS answer is special (mixed answers fail whole request)', async () => {
    const fixture = await echoFixture()
    const probe = await start(fixture, {
      addresses: [
        { address: PUBLIC_V4, family: 4 },
        { address: '10.1.2.3', family: 4 }
      ]
    })
    const socket = await connectProxy(probe.proxy.port)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const response = (await readAll(socket)).toString('utf8')
    expect(response).toContain('HTTP/1.1 403 Forbidden')
    expect(response).toContain('Blocked: private')
    expect(probe.resolve).toHaveBeenCalledTimes(1)
    expect(probe.dial).not.toHaveBeenCalled()
    expect(probe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'private' }
    ])
  })

  it('refuses IP-literal loopback, metadata and IPv6 local targets without DNS', async () => {
    const fixture = await echoFixture()
    const probe = await start(fixture)
    for (const [url, reason] of [
      ['http://127.0.0.1:9999/', 'loopback'],
      ['http://169.254.169.254/latest/meta-data', 'metadata'],
      ['http://[::1]/', 'loopback'],
      ['http://[::ffff:10.0.0.1]/', 'private'],
      ['http://[fe80::1]/', 'link-local']
    ] as const) {
      const socket = await connectProxy(probe.proxy.port)
      socket.write(`GET ${url} HTTP/1.1\r\nHost: x\r\n\r\n`)
      const response = (await readAll(socket)).toString('utf8')
      expect(response).toContain('HTTP/1.1 403 Forbidden')
      expect(response).toContain(`Blocked: ${reason}`)
    }
    const metadata = await connectProxy(probe.proxy.port)
    metadata.write('CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n')
    expect((await readAll(metadata)).toString('utf8')).toContain('Blocked: metadata')
    expect(probe.resolve).not.toHaveBeenCalled()
    expect(probe.dial).not.toHaveBeenCalled()
  })

  it('records at most 64 bounded blocked events and drain returns them once', async () => {
    const fixture = await echoFixture()
    const probe = await start(fixture, {
      policy: createBrowserNetworkPolicy({ blockHosts: ['blocked.test'] })
    })
    for (let index = 0; index < 70; index += 1) {
      const socket = await connectProxy(probe.proxy.port)
      socket.write(`CONNECT blocked.test:${index + 1} HTTP/1.1\r\nHost: blocked.test\r\n\r\n`)
      await readAll(socket)
    }
    const events = probe.proxy.drainBlockedRequests()
    expect(events).toHaveLength(64)
    expect(
      events.every((event) => event.host === 'blocked.test' && event.reason === 'blocked-host')
    ).toBe(true)
    expect(probe.proxy.drainBlockedRequests()).toEqual([])
  })

  it('judges a redirect target as a new request', async () => {
    const fixture = await httpFixture()
    const { proxy, dial } = await start(fixture.port, {
      policy: createBrowserNetworkPolicy({ blockHosts: ['blocked.test'] })
    })
    const first = await connectProxy(proxy.port)
    first.write('GET http://example.test/redirect HTTP/1.1\r\nHost: example.test\r\n\r\n')
    const redirect = (await readAll(first)).toString('utf8')
    expect(redirect).toContain('HTTP/1.1 302 Found')
    expect(redirect).toContain('location: http://blocked.test/next')
    expect(dial).toHaveBeenCalledTimes(1)
    const second = await connectProxy(proxy.port)
    second.write('GET http://blocked.test/next HTTP/1.1\r\nHost: blocked.test\r\n\r\n')
    expect((await readAll(second)).toString('utf8')).toContain('Blocked: blocked-host')
    expect(dial).toHaveBeenCalledTimes(1)
    expect(proxy.drainBlockedRequests()).toEqual([{ host: 'blocked.test', reason: 'blocked-host' }])
  })

  it('serves one absolute-form request per connection and never forwards a pipelined second request', async () => {
    const fixture = await httpFixture()
    const { proxy, dial } = await start(fixture.port)
    const socket = await connectProxy(proxy.port)
    socket.write(
      'GET http://example.test/one HTTP/1.1\r\nHost: example.test\r\n\r\nGET http://blocked.test/two HTTP/1.1\r\nHost: blocked.test\r\n\r\n'
    )
    const response = (await readAll(socket)).toString('utf8')
    expect(response).toContain('fixture:GET:/one:')
    expect(response).not.toContain('fixture:GET:/two')
    expect(dial).toHaveBeenCalledTimes(1)
    expect(dial).toHaveBeenCalledWith(PUBLIC_V4, 4, 80)
    expect(fixture.seen.map((entry) => entry.url)).toEqual(['/one'])
    expect(response.split('HTTP/1.1').length - 1).toBeLessThanOrEqual(1)
  })

  it('re-checks open connections every 2s and kills revoked hosts and revoked numeric addresses', async () => {
    const fixturePort = await echoFixture()
    let tick: (() => void) | undefined
    let intervalMs = 0
    let stopped = false
    const recheck = (fn: () => void, ms: number) => {
      tick = fn
      intervalMs = ms
      return () => {
        stopped = true
      }
    }
    let current = createBrowserNetworkPolicy()
    const hostProbe = await start(fixturePort, { policy: () => current, recheck })
    expect(intervalMs).toBe(2000)
    const tunnel = await connectProxy(hostProbe.proxy.port)
    tunnel.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(tunnel, (buffer) => buffer.includes('\r\n\r\n'))
    current = createBrowserNetworkPolicy({ blockHosts: ['example.test'] })
    tick!()
    await waitClose(tunnel)
    expect(hostProbe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'blocked-host' }
    ])

    const base = createBrowserNetworkPolicy()
    let revokeAddress = false
    const wrapped: BrowserNetworkPolicy = {
      allowHosts: base.allowHosts,
      blockHosts: base.blockHosts,
      checkHost: (host, port) => base.checkHost(host, port),
      checkAddress: (address, port) =>
        revokeAddress ? 'reserved' : base.checkAddress(address, port),
      checkTarget: (host, port) => base.checkTarget(host, port)
    }
    const addressProbe = await start(fixturePort, { policy: wrapped, recheck })
    const second = await connectProxy(addressProbe.proxy.port)
    second.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(second, (buffer) => buffer.includes('\r\n\r\n'))
    revokeAddress = true
    tick!()
    await waitClose(second)
    expect(addressProbe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'reserved' }
    ])
    await hostProbe.proxy.close()
    await addressProbe.proxy.close()
    expect(stopped).toBe(true)
  })

  it('fails closed when the policy provider throws on a request and on re-check', async () => {
    const fixturePort = await echoFixture()
    const broken = await start(fixturePort, {
      policy: () => {
        throw new Error('policy offline')
      }
    })
    const denied = await connectProxy(broken.proxy.port)
    denied.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const head = (await readAll(denied)).toString('utf8')
    expect(head).toContain('HTTP/1.1 403 Forbidden')
    expect(head).toContain('Blocked: policy-error')
    expect(broken.dial).not.toHaveBeenCalled()
    expect(broken.proxy.drainBlockedRequests()).toEqual([{ host: '', reason: 'policy-error' }])

    let tick: (() => void) | undefined
    let brokenNow = false
    const base = createBrowserNetworkPolicy()
    const policy: BrowserNetworkPolicy = {
      allowHosts: base.allowHosts,
      blockHosts: base.blockHosts,
      checkHost: (host, port) => base.checkHost(host, port),
      checkAddress: (address, port) => base.checkAddress(address, port),
      checkTarget: (host, port) => base.checkTarget(host, port)
    }
    const probe = await start(fixturePort, {
      policy: () => {
        if (brokenNow) throw new Error('policy offline')
        return policy
      },
      recheck: (fn) => {
        tick = fn
        return () => undefined
      }
    })
    const tunnel = await connectProxy(probe.proxy.port)
    tunnel.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(tunnel, (b) => b.includes('\r\n\r\n'))
    brokenNow = true
    tick!()
    await waitClose(tunnel)
    expect(probe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'policy-error' }
    ])
  })

  it('enforces the header byte cap, header timeout, connect timeout and connection cap', async () => {
    const fixturePort = await echoFixture()
    const big = await start(fixturePort)
    const huge = await connectProxy(big.proxy.port)
    huge.write(
      `GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\nX-Big: ${'a'.repeat(20 * 1024)}\r\n\r\n`
    )
    expect((await readAll(huge)).toString('utf8')).toContain('HTTP/1.1 431')
    expect(big.dial).not.toHaveBeenCalled()

    const slow = await start(fixturePort, { headerTimeoutMs: 60 })
    const silent = await connectProxy(slow.proxy.port)
    silent.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n')
    await waitClose(silent)
    expect(slow.dial).not.toHaveBeenCalled()

    const hung = await start(fixturePort, {
      connectTimeoutMs: 80,
      dial: () => new Socket()
    })
    const timeout = await connectProxy(hung.proxy.port)
    timeout.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    expect((await readAll(timeout)).toString('utf8')).toContain('HTTP/1.1 502')
    expect(hung.proxy.drainBlockedRequests()).toEqual([])

    const capped = await start(fixturePort, { maxConnections: 2 })
    const first = await connectProxy(capped.proxy.port)
    const second = await connectProxy(capped.proxy.port)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const third = netConnect({ host: '127.0.0.1', port: capped.proxy.port })
    await new Promise<void>((resolve) => {
      third.once('close', () => resolve())
      third.once('error', () => resolve())
    })
    expect(third.destroyed).toBe(true)
    first.destroy()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const fourth = await connectProxy(capped.proxy.port)
    fourth.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const fourthHead = await readUntil(fourth, (b) => b.includes('\r\n\r\n'))
    expect(fourthHead.toString('utf8')).toContain('HTTP/1.1 200')
    second.destroy()
    fourth.destroy()
  })

  it('close is idempotent, tears down active tunnels and refuses new connections', async () => {
    const fixturePort = await echoFixture()
    const { proxy } = await start(fixturePort)
    const tunnel = await connectProxy(proxy.port)
    tunnel.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(tunnel, (buffer) => buffer.includes('\r\n\r\n'))
    const idle = await connectProxy(proxy.port)
    const first = proxy.close()
    const second = proxy.close()
    expect(second).toBe(first)
    await first
    await waitClose(tunnel)
    await waitClose(idle)
    await expect(connectProxy(proxy.port)).rejects.toThrow()
  })

  it('rejects malformed CONNECT authorities, absolute-form https, mismatched Host and smuggling framing', async () => {
    const fixture = await httpFixture()
    const { proxy, resolve, dial } = await start(fixture.port)
    const requests: Array<[string, string]> = [
      ['CONNECT example.test:0 HTTP/1.1\r\nHost: example.test:0\r\n\r\n', 'HTTP/1.1 400'],
      ['CONNECT example.test:70000 HTTP/1.1\r\nHost: example.test\r\n\r\n', 'HTTP/1.1 400'],
      ['CONNECT user@example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n', 'HTTP/1.1 400'],
      ['CONNECT example.test:443/path HTTP/1.1\r\nHost: example.test:443\r\n\r\n', 'HTTP/1.1 400'],
      ['GET https://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n', 'HTTP/1.1 400'],
      ['GET http://example.test/ HTTP/1.1\r\nHost: other.test\r\n\r\n', 'HTTP/1.1 400'],
      [
        'POST http://example.test/ HTTP/1.1\r\nHost: example.test\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
        'HTTP/1.1 400'
      ],
      [
        'POST http://example.test/ HTTP/1.1\r\nHost: example.test\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello',
        'HTTP/1.1 400'
      ],
      [
        'POST http://example.test/ HTTP/1.1\r\nHost: example.test\r\nTransfer-Encoding: gzip\r\n\r\nhello',
        'HTTP/1.1 400'
      ],
      [
        'POST http://example.test/ HTTP/1.1\r\nHost: example.test\r\nExpect: 100-continue\r\nContent-Length: 0\r\n\r\n',
        'HTTP/1.1 400'
      ],
      ['DELETE /origin-form-only HTTP/1.1\r\nHost: example.test\r\n\r\n', 'HTTP/1.1 400']
    ]
    for (const [raw, expectedStatus] of requests) {
      const socket = await connectProxy(proxy.port)
      socket.write(raw)
      const response = (await readAll(socket)).toString('utf8')
      expect(response.split('\r\n')[0], raw.slice(0, 60)).toContain(expectedStatus)
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(dial).not.toHaveBeenCalled()
    expect(fixture.seen).toEqual([])
  })
})

describe('b1 review regressions', () => {
  it('re-check revokes a pending DNS admission irreversibly (allow -> deny -> allow never dials)', async () => {
    const fixturePort = await echoFixture()
    const d = deferred<readonly Address[]>()
    let tick: (() => void) | undefined
    let current = createBrowserNetworkPolicy()
    const probe = await start(fixturePort, {
      policy: () => current,
      resolve: () => d.promise,
      recheck: (fn) => {
        tick = fn
        return () => undefined
      }
    })
    const socket = await connectProxy(probe.proxy.port)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => probe.resolve.mock.calls.length === 1)
    current = createBrowserNetworkPolicy({ blockHosts: ['example.test'] })
    tick!()
    await waitClose(socket)
    current = createBrowserNetworkPolicy()
    d.resolve([{ address: PUBLIC_V4, family: 4 }])
    await sleep(30)
    expect(probe.dial).not.toHaveBeenCalled()
    expect(probe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'blocked-host' }
    ])
  })

  it('re-check revokes a pending dial admission and a late connect cannot revive it', async () => {
    const fixturePort = await echoFixture()
    let tick: (() => void) | undefined
    let current = createBrowserNetworkPolicy()
    let dialSocket: Socket | undefined
    const probe = await start(fixturePort, {
      policy: () => current,
      recheck: (fn) => {
        tick = fn
        return () => undefined
      },
      dial: () => {
        dialSocket = new Socket()
        return dialSocket
      }
    })
    const socket = await connectProxy(probe.proxy.port)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => probe.dial.mock.calls.length === 1)
    current = createBrowserNetworkPolicy({ blockHosts: ['example.test'] })
    tick!()
    await waitClose(socket)
    await sleep(20)
    expect(dialSocket!.destroyed).toBe(true)
    current = createBrowserNetworkPolicy()
    try {
      dialSocket!.connect(fixturePort, '127.0.0.1')
    } catch {
      /* The revoked candidate is already destroyed. */
    }
    dialSocket!.on('error', () => undefined)
    await sleep(30)
    expect(probe.dial).toHaveBeenCalledTimes(1)
    expect(probe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'blocked-host' }
    ])
    dialSocket!.destroy()
  })

  it('current-policy checkpoints deny after resolve, before dial and after connect without a re-check tick', async () => {
    const fixturePort = await echoFixture()
    const denyFrom = async (threshold: number) => {
      const base = createBrowserNetworkPolicy()
      let calls = 0
      const policy: BrowserNetworkPolicy = {
        allowHosts: base.allowHosts,
        blockHosts: base.blockHosts,
        checkHost: (host, port) => base.checkHost(host, port),
        checkAddress: (address, port) => base.checkAddress(address, port),
        checkTarget: (host, port) => {
          calls += 1
          return calls >= threshold ? 'blocked-host' : base.checkTarget(host, port)
        }
      }
      const probe = await start(fixturePort, { policy })
      const socket = await connectProxy(probe.proxy.port)
      socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
      return { probe, response: (await readAll(socket)).toString('utf8') }
    }
    // Call 1 = handler target parse; call 2 = post-resolve checkpoint.
    const afterResolve = await denyFrom(2)
    expect(afterResolve.response).toContain('HTTP/1.1 403 Forbidden')
    expect(afterResolve.response).toContain('Blocked: blocked-host')
    expect(afterResolve.probe.resolve).toHaveBeenCalledTimes(1)
    expect(afterResolve.probe.dial).not.toHaveBeenCalled()
    // Call 3 = pre-dial checkpoint (after all addresses were judged once).
    const beforeDial = await denyFrom(3)
    expect(beforeDial.response).toContain('HTTP/1.1 403 Forbidden')
    expect(beforeDial.probe.resolve).toHaveBeenCalledTimes(1)
    expect(beforeDial.probe.dial).not.toHaveBeenCalled()
    // Call 4 = post-connect checkpoint: the dial happened but nothing is handed off.
    const afterConnect = await denyFrom(4)
    expect(afterConnect.response).toContain('HTTP/1.1 403 Forbidden')
    expect(afterConnect.response).not.toContain('200 Connection Established')
    expect(afterConnect.probe.dial).toHaveBeenCalledTimes(1)
    expect(afterConnect.probe.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'blocked-host' }
    ])
  })

  it('throwing policy methods fail closed before and after DNS resolution', async () => {
    const fixturePort = await echoFixture()
    const base = createBrowserNetworkPolicy()
    const throwsInTarget: BrowserNetworkPolicy = {
      allowHosts: base.allowHosts,
      blockHosts: base.blockHosts,
      checkHost: (host, port) => base.checkHost(host, port),
      checkAddress: (address, port) => base.checkAddress(address, port),
      checkTarget: () => {
        throw new Error('target check offline')
      }
    }
    const before = await start(fixturePort, { policy: throwsInTarget })
    const first = await connectProxy(before.proxy.port)
    first.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const beforeResponse = (await readAll(first)).toString('utf8')
    expect(beforeResponse).toContain('HTTP/1.1 403 Forbidden')
    expect(beforeResponse).toContain('Blocked: policy-error')
    expect(before.resolve).not.toHaveBeenCalled()
    expect(before.dial).not.toHaveBeenCalled()
    expect(before.proxy.drainBlockedRequests()).toEqual([{ host: '', reason: 'policy-error' }])

    const throwsInAddress: BrowserNetworkPolicy = {
      allowHosts: base.allowHosts,
      blockHosts: base.blockHosts,
      checkHost: (host, port) => base.checkHost(host, port),
      checkAddress: () => {
        throw new Error('address check offline')
      },
      checkTarget: (host, port) => base.checkTarget(host, port)
    }
    const after = await start(fixturePort, { policy: throwsInAddress })
    const second = await connectProxy(after.proxy.port)
    second.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const afterResponse = (await readAll(second)).toString('utf8')
    expect(afterResponse).toContain('HTTP/1.1 403 Forbidden')
    expect(afterResponse).toContain('Blocked: policy-error')
    expect(after.resolve).toHaveBeenCalledTimes(1)
    expect(after.dial).not.toHaveBeenCalled()
    expect(after.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'policy-error' }
    ])
  })

  it('throwing policy methods fail closed after dial and on re-check', async () => {
    const fixturePort = await echoFixture()
    const base = createBrowserNetworkPolicy()
    let throwTarget = false
    const policy: BrowserNetworkPolicy = {
      allowHosts: base.allowHosts,
      blockHosts: base.blockHosts,
      checkHost: (host, port) => base.checkHost(host, port),
      checkAddress: (address, port) => base.checkAddress(address, port),
      checkTarget: (host, port) => {
        if (throwTarget) throw new Error('target check offline')
        return base.checkTarget(host, port)
      }
    }
    let tick: (() => void) | undefined
    const afterDial = await start(fixturePort, {
      policy,
      dial: () => {
        throwTarget = true
        return netConnect({ host: '127.0.0.1', port: fixturePort })
      }
    })
    const first = await connectProxy(afterDial.proxy.port)
    first.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const firstResponse = (await readAll(first)).toString('utf8')
    expect(firstResponse).toContain('HTTP/1.1 403 Forbidden')
    expect(firstResponse).toContain('Blocked: policy-error')
    expect(firstResponse).not.toContain('200 Connection Established')
    expect(afterDial.dial).toHaveBeenCalledTimes(1)
    expect(afterDial.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'policy-error' }
    ])

    throwTarget = false
    const rechecked = await start(fixturePort, {
      policy,
      recheck: (fn) => {
        tick = fn
        return () => undefined
      }
    })
    const tunnel = await connectProxy(rechecked.proxy.port)
    tunnel.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(tunnel, (b) => b.includes('\r\n\r\n'))
    throwTarget = true
    tick!()
    await waitClose(tunnel)
    expect(rechecked.proxy.drainBlockedRequests()).toEqual([
      { host: 'example.test', reason: 'policy-error' }
    ])
  })

  it('bounds resolution and connect by the admission deadline and ignores late DNS answers', async () => {
    const fixturePort = await echoFixture()
    const d = deferred<readonly Address[]>()
    const probe = await start(fixturePort, {
      resolve: () => d.promise,
      connectTimeoutMs: 80
    })
    const socket = await connectProxy(probe.proxy.port)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const response = (await readAll(socket)).toString('utf8')
    expect(response).toContain('HTTP/1.1 502')
    d.resolve([{ address: PUBLIC_V4, family: 4 }])
    await sleep(30)
    expect(probe.resolve).toHaveBeenCalledTimes(1)
    expect(probe.dial).not.toHaveBeenCalled()
    expect(probe.proxy.drainBlockedRequests()).toEqual([])
  })

  it('client disconnect during pending DNS cancels the admission and releases its slot', async () => {
    const fixturePort = await echoFixture()
    const d = deferred<readonly Address[]>()
    const resolve = vi.fn((_host: string) =>
      resolve.mock.calls.length === 1
        ? d.promise
        : Promise.resolve([{ address: PUBLIC_V4, family: 4 as const }])
    )
    const probe = await start(fixturePort, { resolve, maxConnections: 1 })
    const first = await connectProxy(probe.proxy.port)
    first.write('CONNECT slow.test:443 HTTP/1.1\r\nHost: slow.test:443\r\n\r\n')
    await until(() => resolve.mock.calls.length === 1)
    first.destroy()
    await sleep(20)
    // The cancelled lookup still occupies a resolver slot until it truly settles; its late
    // rejection is consumed, frees the slot, and never dials.
    d.reject(new Error('late cancelled lookup'))
    await sleep(20)
    expect(probe.dial).not.toHaveBeenCalled()
    const second = await connectProxy(probe.proxy.port)
    second.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const head = await readUntil(second, (b) => b.includes('\r\n\r\n'), 1000)
    expect(head.toString('utf8')).toContain('HTTP/1.1 200')
    expect(probe.dial).toHaveBeenCalledTimes(1)
    second.destroy()
  })

  it('rejects a pipelined CONNECT or Upgrade after a pending GET before any DNS or dial for it', async () => {
    for (const secondRequest of [
      'CONNECT blocked.test:443 HTTP/1.1\r\nHost: blocked.test:443\r\n\r\n',
      'GET http://blocked.test/ws HTTP/1.1\r\nHost: blocked.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    ]) {
      const fixture = await httpFixture()
      const probe = await start(fixture.port)
      const socket = await connectProxy(probe.proxy.port)
      socket.write('GET http://example.test/slow HTTP/1.1\r\nHost: example.test\r\n\r\n')
      await until(() => fixture.slow.length === 1)
      socket.write(secondRequest)
      await waitClose(socket, 1000)
      await until(() => fixture.slowClosed() === 1, 1000)
      expect(probe.resolve).toHaveBeenCalledTimes(1)
      expect(probe.resolve).toHaveBeenCalledWith('example.test')
      expect(probe.dial).toHaveBeenCalledTimes(1)
      expect(probe.dial).toHaveBeenCalledWith(PUBLIC_V4, 4, 80)
      expect(probe.proxy.drainBlockedRequests()).toEqual([{ host: '', reason: 'malformed' }])
    }
  })

  it('never forwards a second pipelined GET while the first request is pending', async () => {
    const fixture = await httpFixture()
    const probe = await start(fixture.port)
    const socket = await connectProxy(probe.proxy.port)
    socket.write(
      'GET http://example.test/slow HTTP/1.1\r\nHost: example.test\r\n\r\nGET http://blocked.test/two HTTP/1.1\r\nHost: blocked.test\r\n\r\n'
    )
    await until(() => fixture.slow.length === 1)
    fixture.slow[0].end('first-done')
    const response = (await readAll(socket, 1500)).toString('utf8')
    expect(response).toContain('first-done')
    expect(probe.resolve).toHaveBeenCalledTimes(1)
    expect(probe.resolve).toHaveBeenCalledWith('example.test')
    expect(probe.dial).toHaveBeenCalledTimes(1)
    expect(fixture.seen.map((entry) => entry.url)).toEqual(['/slow'])
  })

  it('destroys half-open clients after a bounded error flush so rejected slots are recovered', async () => {
    const fixturePort = await echoFixture()
    const probe = await start(fixturePort, {
      policy: createBrowserNetworkPolicy({ blockHosts: ['blocked.test'] }),
      maxConnections: 1
    })
    const socket = netConnect({ host: '127.0.0.1', port: probe.proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write('CONNECT blocked.test:443 HTTP/1.1\r\nHost: blocked.test:443\r\n\r\n')
    let received = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no error response')), 1000)
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('utf8')
      })
      socket.once('end', () => {
        clearTimeout(timer)
        resolve()
      })
      socket.once('error', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    expect(received).toContain('Blocked: blocked-host')
    // The client keeps its writable half open on purpose; the proxy must still free the slot.
    await sleep(150)
    const second = await connectProxy(probe.proxy.port)
    second.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const head = await readUntil(second, (b) => b.includes('\r\n\r\n'), 1000)
    expect(head.toString('utf8')).toContain('HTTP/1.1 200')
    socket.destroy()
    second.destroy()
  })

  it('enforces the header timeout as an absolute deadline despite slow trickle bytes', async () => {
    const fixturePort = await echoFixture()
    const probe = await start(fixturePort, { headerTimeoutMs: 120 })
    const socket = await connectProxy(probe.proxy.port)
    const started = Date.now()
    const closed = waitClose(socket, 900)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nX-Pad: ')
    for (let index = 0; index < 40; index += 1) {
      await sleep(25)
      if (socket.destroyed) break
      socket.write('a')
    }
    await closed
    expect(Date.now() - started).toBeLessThan(700)
    expect(probe.dial).not.toHaveBeenCalled()
  })

  it('denies NAT64 and IPv4-compatible IPv6 CONNECT targets before dial', async () => {
    const fixturePort = await echoFixture()
    const probe = await start(fixturePort)
    for (const authority of ['[64:ff9b::5db8:d822]:443', '[::93.184.216.34]:443']) {
      const socket = await connectProxy(probe.proxy.port)
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
      const response = (await readAll(socket)).toString('utf8')
      expect(response).toContain('HTTP/1.1 403 Forbidden')
      expect(response).toContain('Blocked: ipv6-scope')
    }
    expect(probe.resolve).not.toHaveBeenCalled()
    expect(probe.dial).not.toHaveBeenCalled()
  })
})

describe('b1 review2 regressions', () => {
  it('bounds outstanding OS-style lookups per proxy even after admissions are cancelled and settled late', async () => {
    const fixturePort = await echoFixture()
    const d1 = deferred<readonly Address[]>()
    const d2 = deferred<readonly Address[]>()
    let calls = 0
    const resolve = vi.fn((_host: string) => {
      calls += 1
      if (calls === 1) return d1.promise
      if (calls === 2) return d2.promise
      return Promise.resolve([{ address: PUBLIC_V4, family: 4 as const }])
    })
    const probe = await start(fixturePort, { resolve, maxConnections: 2 })
    const first = await connectProxy(probe.proxy.port)
    first.write('CONNECT a.test:443 HTTP/1.1\r\nHost: a.test:443\r\n\r\n')
    await until(() => resolve.mock.calls.length === 1)
    const second = await connectProxy(probe.proxy.port)
    second.write('CONNECT b.test:443 HTTP/1.1\r\nHost: b.test:443\r\n\r\n')
    await until(() => resolve.mock.calls.length === 2)
    first.destroy()
    second.destroy()
    await sleep(25)
    // Client/admission slots are released, but the two underlying lookups are still outstanding.
    const third = await connectProxy(probe.proxy.port)
    third.write('CONNECT c.test:443 HTTP/1.1\r\nHost: c.test:443\r\n\r\n')
    const thirdResponse = (await readAll(third)).toString('utf8')
    expect(thirdResponse).toContain('HTTP/1.1 502')
    expect(probe.resolve).toHaveBeenCalledTimes(2)
    expect(probe.dial).not.toHaveBeenCalled()
    // A late rejection is consumed, frees one resolver slot and never dials.
    d1.reject(new Error('late lookup failure'))
    await sleep(25)
    expect(probe.dial).not.toHaveBeenCalled()
    const fourth = await connectProxy(probe.proxy.port)
    fourth.write('CONNECT d.test:443 HTTP/1.1\r\nHost: d.test:443\r\n\r\n')
    const fourthHead = await readUntil(fourth, (buffer) => buffer.includes('\r\n\r\n'), 1000)
    expect(fourthHead.toString('utf8')).toContain('HTTP/1.1 200')
    expect(probe.resolve).toHaveBeenCalledTimes(3)
    // A late success for the other cancelled admission dials nothing.
    d2.resolve([{ address: PUBLIC_V4, family: 4 }])
    await sleep(30)
    expect(probe.dial).toHaveBeenCalledTimes(1)
    fourth.destroy()
  })

  it('close lets outstanding lookups settle without new resolves or dials', async () => {
    const fixturePort = await echoFixture()
    const d = deferred<readonly Address[]>()
    const probe = await start(fixturePort, { resolve: () => d.promise, maxConnections: 1 })
    const socket = await connectProxy(probe.proxy.port)
    socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => probe.resolve.mock.calls.length === 1)
    await probe.proxy.close()
    await expect(connectProxy(probe.proxy.port)).rejects.toThrow()
    expect(probe.resolve).toHaveBeenCalledTimes(1)
    d.resolve([{ address: PUBLIC_V4, family: 4 }])
    await sleep(25)
    expect(probe.dial).not.toHaveBeenCalled()
    expect(probe.proxy.drainBlockedRequests()).toEqual([])
  })

  it('streams a large normal HTTP response to a paused client without truncation', async () => {
    const fixture = await httpFixture()
    const probe = await start(fixture.port)
    const socket = await connectProxy(probe.proxy.port)
    socket.write('GET http://example.test/large HTTP/1.1\r\nHost: example.test\r\n\r\n')
    const data = await collectPaused(socket, 400)
    const { headerText, body } = splitRawResponse(data)
    expect(headerText.toLowerCase()).toContain(`content-length: ${LARGE_BODY.length}`)
    expect(body.length).toBe(LARGE_BODY.length)
    expect(body.equals(LARGE_BODY)).toBe(true)
  })

  it('streams a large non-101 upgrade response body to EOF and then frees the half-open slot', async () => {
    const fixture = await httpFixture()
    const probe = await start(fixture.port, { maxConnections: 1 })
    const socket = netConnect({ host: '127.0.0.1', port: probe.proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write(
      'GET http://example.test/ws-large HTTP/1.1\r\nHost: example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    )
    const data = await collectPaused(socket, 400)
    const { headerText, body } = splitRawResponse(data)
    expect(headerText.toLowerCase()).toContain(`content-length: ${LARGE_BODY.length}`)
    expect(body.length).toBe(LARGE_BODY.length)
    expect(body.equals(LARGE_BODY)).toBe(true)
    // Readable EOF arrived; the client keeps its writable half open on purpose.
    await sleep(150)
    expect(socket.destroyed).toBe(false)
    const second = await connectProxy(probe.proxy.port)
    second.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const secondHead = await readUntil(second, (buffer) => buffer.includes('\r\n\r\n'), 1000)
    expect(secondHead.toString('utf8')).toContain('HTTP/1.1 200')
    socket.destroy()
    second.destroy()
  })

  it('fails with 502 when the admission deadline passed before the connect event fired', async () => {
    const fixturePort = await echoFixture()
    const controlled = new Socket()
    const probe = await start(fixturePort, {
      dial: () => controlled,
      connectTimeoutMs: 5000
    })
    const realNow = Date.now()
    let fakeNow = realNow
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    try {
      const socket = await connectProxy(probe.proxy.port)
      socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
      await until(() => probe.dial.mock.calls.length === 1)
      fakeNow = realNow + 60_000
      controlled.emit('connect')
      const response = (await readAll(socket)).toString('utf8')
      expect(response).toContain('HTTP/1.1 502')
      expect(response).not.toContain('200 Connection Established')
      expect(controlled.destroyed).toBe(true)
      expect(probe.dial).toHaveBeenCalledTimes(1)
      expect(probe.proxy.drainBlockedRequests()).toEqual([])
    } finally {
      nowSpy.mockRestore()
      controlled.destroy()
    }
  })

  it('judge hooks reject HTTP, CONNECT and address with KT responses and no dial', async () => {
    const fixturePort = await echoFixture()
    const urlProbe = await start(fixturePort, {
      judgeUrl: () => ({
        allowed: false as const,
        code: 'blocked_host',
        reason: 'example.test is in block_hosts'
      })
    })
    const h = await connectProxy(urlProbe.proxy.port)
    h.write('GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n')
    const hr = (await readAll(h)).toString('utf8')
    expect(hr).toContain('403')
    expect(hr.toLowerCase()).toContain('x-kt-browser-blocked: blocked_host')
    expect(hr).toContain('Blocked by the browser network policy: example.test is in block_hosts')
    expect(urlProbe.dial).not.toHaveBeenCalled()
    const hostProbe = await start(fixturePort, {
      judgeHost: () => ({
        allowed: false as const,
        code: 'not_allowed_host',
        reason: 'example.test is not in allow_hosts'
      })
    })
    const c = await connectProxy(hostProbe.proxy.port)
    c.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const cr = (await readAll(c)).toString('utf8')
    expect(cr).toContain('403')
    expect(cr.toLowerCase()).toContain('x-kt-browser-blocked: not_allowed_host')
    expect(hostProbe.dial).not.toHaveBeenCalled()
    const addrProbe = await start(fixturePort, {
      judgeAddress: () => ({
        allowed: false as const,
        code: 'reserved',
        reason: 'address 93.184.216.34 is reserved'
      })
    })
    const a = await connectProxy(addrProbe.proxy.port)
    a.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    const ar = (await readAll(a)).toString('utf8')
    expect(ar).toContain('403')
    expect(ar.toLowerCase()).toContain('x-kt-browser-blocked: reserved')
    expect(addrProbe.dial).not.toHaveBeenCalled()
  })

  it('async judge waits respect deadline, throw, cancel and close without dialing', async () => {
    const fixturePort = await echoFixture()
    const tp = await start(fixturePort, {
      connectTimeoutMs: 25,
      judgeAddress: () => new Promise(() => undefined)
    })
    const ts = await connectProxy(tp.proxy.port)
    ts.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    expect((await readAll(ts)).toString('utf8')).toContain('HTTP/1.1 502')
    expect(tp.dial).not.toHaveBeenCalled()
    const ep = await start(fixturePort, {
      judgeUrl: () => {
        throw new Error('boom')
      }
    })
    const es = await connectProxy(ep.proxy.port)
    es.write('GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n')
    const er = (await readAll(es)).toString('utf8')
    expect(er.toLowerCase()).toContain('x-kt-browser-blocked: policy-error')
    expect(ep.dial).not.toHaveBeenCalled()
    const pending = deferred<void>()
    const cp = await start(fixturePort, {
      judgeAddress: () => pending.promise.then(() => ({ allowed: true as const }))
    })
    const cs = await connectProxy(cp.proxy.port)
    cs.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => cp.resolve.mock.calls.length === 1)
    cs.destroy()
    await sleep(20)
    pending.resolve()
    await sleep(20)
    expect(cp.dial).not.toHaveBeenCalled()
    let currentPolicy = createBrowserNetworkPolicy()
    let runRecheck: (() => void) | undefined
    const pending2 = deferred<void>()
    const rp = await start(fixturePort, {
      policy: () => currentPolicy,
      recheck: (fn) => {
        runRecheck = fn
        return () => undefined
      },
      judgeAddress: () => pending2.promise.then(() => ({ allowed: true as const }))
    })
    const rs = await connectProxy(rp.proxy.port)
    rs.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => rp.resolve.mock.calls.length === 1)
    currentPolicy = createBrowserNetworkPolicy({ blockHosts: ['example.test'] })
    runRecheck?.()
    await sleep(20)
    pending2.resolve()
    await sleep(20)
    expect(rp.dial).not.toHaveBeenCalled()
    rs.destroy()
    const pending3 = deferred<void>()
    const clp = await start(fixturePort, {
      judgeAddress: () => pending3.promise.then(() => ({ allowed: true as const }))
    })
    const cls = await connectProxy(clp.proxy.port)
    cls.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => clp.resolve.mock.calls.length === 1)
    await clp.proxy.close()
    pending3.resolve()
    await sleep(20)
    expect(clp.dial).not.toHaveBeenCalled()
    cls.destroy()
  })

  it('intersects judge approvals in order and hooks cannot override B1 rejection', async () => {
    const fixturePort = await echoFixture()
    const addresses = [
      { address: '93.184.216.34', family: 4 as const },
      { address: '8.8.8.8', family: 4 as const },
      { address: '1.1.1.1', family: 4 as const }
    ]
    const probe = await start(fixturePort, {
      addresses,
      judgeAddress: (address) =>
        address === '8.8.8.8'
          ? { allowed: false as const, code: 'blocked_host', reason: 'address blocked' }
          : { allowed: true as const }
    })
    const dialed: string[] = []
    const original = probe.dial.getMockImplementation()!
    probe.dial.mockImplementation((address, family, port) => {
      dialed.push(address)
      return original(address, family, port)
    })
    const sock = await connectProxy(probe.proxy.port)
    sock.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    expect(
      (
        await readUntil(sock, (b) => b.includes(Buffer.from('200 Connection Established')))
      ).toString('utf8')
    ).toContain('200 Connection Established')
    expect(dialed).toEqual(['93.184.216.34'])
    sock.destroy()
    const floor = await start(fixturePort, {
      policy: createBrowserNetworkPolicy({ blockHosts: ['blocked.test'] }),
      judgeHost: () => ({ allowed: true as const })
    })
    const fs = await connectProxy(floor.proxy.port)
    fs.write('CONNECT blocked.test:443 HTTP/1.1\r\nHost: blocked.test:443\r\n\r\n')
    expect((await readAll(fs)).toString('utf8')).toContain('403')
    expect(floor.dial).not.toHaveBeenCalled()
  })

  it('emits registered, pinned, decision and closed events; observer throws are contained', async () => {
    const fixturePort = await echoFixture()
    const events: import('./agentThreadBrowserNetwork').BrowserNetworkProxyEvent[] = []
    const probe = await start(fixturePort, {
      event: (e) => {
        events.push(e)
        if (e.kind === 'registered') throw new Error('observer boom')
      }
    })
    const sock = await connectProxy(probe.proxy.port)
    sock.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    expect(
      (
        await readUntil(sock, (b) => b.includes(Buffer.from('200 Connection Established')))
      ).toString('utf8')
    ).toContain('200 Connection Established')
    sock.destroy()
    await until(() => events.some((e) => e.kind === 'closed'))
    expect(events[0]).toMatchObject({
      kind: 'registered',
      host: 'example.test',
      port: 443,
      method: 'CONNECT'
    })
    expect(events.some((e) => e.kind === 'pinned' && e.address === '93.184.216.34')).toBe(true)
    expect(
      events.some(
        (e) => e.kind === 'decision' && e.allowed && e.code === 'ok' && e.phase === 'dial'
      )
    ).toBe(true)
    expect(events.some((e) => e.kind === 'closed')).toBe(true)
  })

  it('connections() reports pending and pinned established connections and removes them on close', async () => {
    const fixturePort = await echoFixture()
    const pending = deferred<void>()
    const probe = await start(fixturePort, {
      judgeAddress: () => pending.promise.then(() => ({ allowed: true as const }))
    })
    const sock = await connectProxy(probe.proxy.port)
    sock.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await until(() => probe.resolve.mock.calls.length === 1)
    expect(probe.proxy.connections()).toEqual([
      {
        id: expect.any(String),
        host: 'example.test',
        port: 443,
        method: 'CONNECT',
        kind: 'connect',
        address: null,
        established: false
      }
    ])
    pending.resolve()
    await readUntil(sock, (b) => b.includes(Buffer.from('200 Connection Established')))
    await until(() => probe.proxy.connections()[0]?.established === true)
    expect(probe.proxy.connections()[0]).toMatchObject({
      address: '93.184.216.34',
      established: true
    })
    sock.destroy()
    await until(() => probe.proxy.connections().length === 0)
  })

  it('decision events report target, phase, address and code for all KT record branches', async () => {
    const fixturePort = await echoFixture()
    const collect = async (options: Parameters<typeof start>[1], request: string) => {
      const events: import('./agentThreadBrowserNetwork').BrowserNetworkProxyEvent[] = []
      const probe = await start(fixturePort, { ...options, event: (e) => events.push(e) })
      const s = await connectProxy(probe.proxy.port)
      s.write(request)
      const response = (await readAll(s).catch(() => Buffer.alloc(0))).toString('utf8')
      const decisions = events.filter(
        (e): e is Extract<typeof e, { kind: 'decision' }> => e.kind === 'decision'
      )
      return { probe, decisions, events, response }
    }
    // 1. HTTP request-stage hook rejection: real host/port + raw target
    let r = await collect(
      {
        judgeUrl: () => ({
          allowed: false as const,
          code: 'blocked_host',
          reason: 'example.test is in block_hosts'
        })
      },
      'GET http://example.test:8080/x HTTP/1.1\r\nHost: example.test:8080\r\n\r\n'
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'request',
      host: 'example.test',
      port: 8080,
      target: 'http://example.test:8080/x',
      allowed: false,
      code: 'blocked_host'
    })
    // 2. CONNECT host hook rejection
    r = await collect(
      {
        judgeHost: () => ({
          allowed: false as const,
          code: 'not_allowed_host',
          reason: 'example.test is not in allow_hosts'
        })
      },
      'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n'
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'host',
      host: 'example.test',
      port: 443,
      target: 'example.test:443',
      code: 'not_allowed_host'
    })
    // 3. resolve failure -> resolve_failed/address null
    r = await collect(
      {
        resolve: async () => {
          throw new Error('dns')
        }
      },
      'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n'
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'resolve',
      address: null,
      allowed: false,
      code: 'resolve_failed'
    })
    const cr = ['CONNECT example.test:443 HTTP/1.1', 'Host: example.test:443', '', ''].join(
      String.fromCharCode(13, 10)
    )
    // 4. all answers rejected by KT -> first rejected address/decision
    r = await collect(
      {
        addresses: [
          { address: '93.184.216.34', family: 4 },
          { address: '8.8.8.8', family: 4 }
        ],
        judgeAddress: (a) =>
          a === '93.184.216.34'
            ? { allowed: false as const, code: 'reserved', reason: 'first deny' }
            : { allowed: false as const, code: 'blocked_host', reason: 'last deny' }
      },
      cr
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'address',
      address: '93.184.216.34',
      allowed: false,
      code: 'reserved',
      text: 'first deny'
    })
    expect(r.response.toLowerCase()).toContain('x-kt-browser-blocked: reserved')
    // 5. KT rejects subset only -> no denied decision, dials remaining
    r = await collect(
      {
        addresses: [
          { address: '93.184.216.34', family: 4 },
          { address: '8.8.8.8', family: 4 }
        ],
        judgeAddress: (a) =>
          a === '8.8.8.8'
            ? { allowed: false as const, code: 'reserved', reason: 'address reserved' }
            : { allowed: true as const }
      },
      cr
    )
    expect(r.decisions.some((d) => d.allowed === false)).toBe(false)
    expect(r.events.some((e) => e.kind === 'pinned' && e.address === '93.184.216.34')).toBe(true)
    // 6. upstream failure -> last attempted address
    r = await collect(
      {
        dial: () => {
          const s = new Socket()
          setImmediate(() => s.emit('error', new Error('fail')))
          return s
        }
      },
      cr
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'upstream',
      address: '93.184.216.34',
      allowed: false,
      code: 'upstream'
    })
    // 7. only-B1 denial uses describeDenial mapping; B1 decision/record retains block reason
    const denialCalls: Array<{
      reason: string
      ctx: { host: string; port: number; address: string | null; target: string }
    }> = []
    r = await collect(
      {
        addresses: [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 }
        ],
        judgeAddress: () => ({ allowed: true as const }),
        describeDenial: (reason, ctx) => {
          denialCalls.push({ reason, ctx })
          return { status: 451, code: 'mapped-code', text: 'mapped text without enum' }
        }
      },
      cr
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'address',
      address: '127.0.0.1',
      allowed: false,
      code: 'loopback'
    })
    expect(r.probe.dial).not.toHaveBeenCalled()
    expect(r.response).toContain('HTTP/1.1 451')
    expect(r.response.toLowerCase()).toContain('x-kt-browser-blocked: mapped-code')
    expect(r.response).toContain('mapped text without enum')
    expect(r.response).not.toContain('loopback')
    expect(denialCalls[0]).toMatchObject({
      reason: 'loopback',
      ctx: { host: 'example.test', port: 443, address: '127.0.0.1', target: 'example.test:443' }
    })
    expect(r.probe.proxy.drainBlockedRequests().at(-1)?.reason).toBe('loopback')
    // 8. both reject: KT first decision wins, B1 reason still recorded, address is first KT-denied
    r = await collect(
      {
        addresses: [
          { address: '127.0.0.1', family: 4 },
          { address: '93.184.216.34', family: 4 }
        ],
        judgeAddress: (a) =>
          a === '127.0.0.1'
            ? { allowed: false as const, code: 'reserved', reason: 'first deny' }
            : { allowed: false as const, code: 'blocked_host', reason: 'last KT deny' }
      },
      cr
    )
    expect(r.decisions.at(-1)).toMatchObject({
      phase: 'address',
      address: '127.0.0.1',
      allowed: false,
      code: 'reserved',
      text: 'first deny'
    })
    expect(r.response.toLowerCase()).toContain('x-kt-browser-blocked: reserved')
    expect(r.response).toContain('Blocked by the browser network policy: first deny')
    expect(r.probe.dial).not.toHaveBeenCalled()
    expect(r.probe.proxy.drainBlockedRequests().at(-1)?.reason).toBe('loopback')
    // 9. describeDenial throws -> fixed fallback
    r = await collect(
      {
        addresses: [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 }
        ],
        judgeAddress: () => ({ allowed: true as const }),
        describeDenial: () => {
          throw new Error('mapper boom')
        }
      },
      cr
    )
    expect(r.response).toContain('HTTP/1.1 403')
    expect(r.response.toLowerCase()).toContain('x-kt-browser-blocked: external')
    expect(r.response).toContain('the external network check failed: policy error')
    expect(r.response).not.toContain('loopback')
    expect(r.probe.proxy.drainBlockedRequests().at(-1)?.reason).toBe('loopback')
  })
})

describe('B6b-4 KT adapter hooks', () => {
  it('cut(ids?) closes selected connections once, keeps listeners, and ignores closed ids', async () => {
    const fixturePort = await echoFixture()
    const events: import('./agentThreadBrowserNetwork').BrowserNetworkProxyEvent[] = []
    const probe = await start(fixturePort, { event: (e) => events.push(e) })
    const s1 = await connectProxy(probe.proxy.port)
    const s2 = await connectProxy(probe.proxy.port)
    s1.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    s2.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(s1, (b) => b.includes(Buffer.from('200 Connection Established')))
    await readUntil(s2, (b) => b.includes(Buffer.from('200 Connection Established')))
    await until(() => probe.proxy.connections().length === 2)
    const [id1, id2] = probe.proxy.connections().map((c) => c.id)
    await probe.proxy.cut([id1])
    expect(probe.proxy.connections().map((c) => c.id)).toEqual([id2])
    await probe.proxy.cut([id1])
    expect(probe.proxy.connections().map((c) => c.id)).toEqual([id2])
    await probe.proxy.cut()
    expect(probe.proxy.connections()).toEqual([])
    expect(
      events
        .filter((e) => e.kind === 'decision' && e.phase === 'cut' && e.allowed === false)
        .map((e) => e.id)
        .sort()
    ).toEqual([id1, id2].sort())
    expect(
      events
        .filter((e) => e.kind === 'closed')
        .map((e) => e.id)
        .sort()
    ).toEqual([id1, id2].sort())
    const s3 = await connectProxy(probe.proxy.port)
    s3.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    expect(
      (await readUntil(s3, (b) => b.includes(Buffer.from('200 Connection Established')))).toString(
        'utf8'
      )
    ).toContain('200 Connection Established')
    s3.destroy()
  })

  it('idleTimeoutMs keeps a connection alive while one direction has data', async () => {
    const server = createNetServer((s) => {
      s.on('error', () => undefined)
    })
    const port = await listen(server)
    const serverSockets = new Set<Socket>()
    server.on('connection', (ss) => {
      serverSockets.add(ss)
      ss.on('close', () => serverSockets.delete(ss))
    })
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ss of serverSockets) ss.destroy()
          server.close(() => resolve())
        })
    )
    const probe = await start(port, { idleTimeoutMs: 60 })
    const s = await connectProxy(probe.proxy.port)
    s.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(s, (b) => b.includes(Buffer.from('200 Connection Established')))
    for (let i = 0; i < 5; i++) {
      await sleep(25)
      s.write('ping')
    }
    await sleep(25)
    expect(s.destroyed).toBe(false)
    expect(probe.proxy.connections().length).toBe(1)
    s.destroy()
  })

  it('idleTimeoutMs closes after both directions are silent', async () => {
    const server = createNetServer((s) => {
      s.on('error', () => undefined)
    })
    const port = await listen(server)
    const serverSockets = new Set<Socket>()
    server.on('connection', (ss) => {
      serverSockets.add(ss)
      ss.on('close', () => serverSockets.delete(ss))
    })
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ss of serverSockets) ss.destroy()
          server.close(() => resolve())
        })
    )
    const probe = await start(port, { idleTimeoutMs: 50 })
    const s = await connectProxy(probe.proxy.port)
    const startAt = Date.now()
    s.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(s, (b) => b.includes(Buffer.from('200 Connection Established')))
    await until(() => probe.proxy.connections().length === 0, 1000)
    expect(Date.now() - startAt).toBeGreaterThanOrEqual(45)
    await until(() => s.destroyed, 1000)
    expect(s.destroyed).toBe(true)
  })

  it('idleTimeoutMs resets on data from the other direction after a half-close', async () => {
    const server = createNetServer({ allowHalfOpen: true }, (sock) => {
      sock.on('error', () => undefined)
      let n = 0
      const timer = setInterval(() => {
        if (!sock.destroyed) sock.write('x')
        if (++n >= 8) clearInterval(timer)
      }, 25)
      sock.on('close', () => clearInterval(timer))
    })
    const port = await listen(server)
    const serverSockets = new Set<Socket>()
    server.on('connection', (ss) => {
      serverSockets.add(ss)
      ss.on('close', () => serverSockets.delete(ss))
    })
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ss of serverSockets) ss.destroy()
          server.close(() => resolve())
        })
    )
    const probe = await start(port, { idleTimeoutMs: 70 })
    const s = await connectProxy(probe.proxy.port)
    s.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(s, (b) => b.includes(Buffer.from('200 Connection Established')))
    let received = 0
    s.on('data', () => {
      received += 1
    })
    s.end()
    await sleep(140)
    expect(received).toBeGreaterThan(0)
    expect(probe.proxy.connections().length).toBe(1)
    await until(() => probe.proxy.connections().length === 0, 1000)
  })

  it('idle timer is cleared on close, cut, revoke or proxy close', async () => {
    const server = createNetServer((s) => {
      s.on('error', () => undefined)
    })
    const port = await listen(server)
    const serverSockets = new Set<Socket>()
    server.on('connection', (ss) => {
      serverSockets.add(ss)
      ss.on('close', () => serverSockets.delete(ss))
    })
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ss of serverSockets) ss.destroy()
          server.close(() => resolve())
        })
    )
    const realSetTimeout = globalThis.setTimeout.bind(globalThis)
    const handles: Array<ReturnType<typeof setTimeout>> = []
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...a: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const h = realSetTimeout(fn, ms, ...args)
      if (ms === 555) handles.push(h)
      return h
    }) as typeof setTimeout)
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    try {
      const probe = await start(port, { idleTimeoutMs: 555 })
      const s = await connectProxy(probe.proxy.port)
      s.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
      await readUntil(s, (b) => b.includes(Buffer.from('200 Connection Established')))
      await until(() => handles.length > 0)
      s.destroy()
      await until(() =>
        clearSpy.mock.calls.some((call) =>
          handles.includes(call[0] as ReturnType<typeof setTimeout>)
        )
      )
      const s2 = await connectProxy(probe.proxy.port)
      s2.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
      await readUntil(s2, (b) => b.includes(Buffer.from('200 Connection Established')))
      await until(() => handles.length > 1)
      const latest = handles[handles.length - 1]
      await probe.proxy.cut()
      expect(clearSpy.mock.calls.some((call) => call[0] === latest)).toBe(true)
      await probe.proxy.close()
    } finally {
      setSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })
  it.each([
    ['[::1]:443', '::1'],
    ['127.0.0.1:443', '127.0.0.1']
  ] as const)(
    'judge-mode CONNECT literal %s: judgeHost/judgeAddress called, no dial, KT decision+text',
    async (authority, literal) => {
      const events: import('./agentThreadBrowserNetwork').BrowserNetworkProxyEvent[] = []
      const judgeHost = vi.fn(() => ({ allowed: true as const }))
      const judgeAddress = vi.fn((address: string) => ({
        allowed: false as const,
        code: 'loopback',
        reason: `address ${address} is loopback (set allow_loopback to permit)`
      }))
      const probe = await start(await echoFixture(), {
        judgeHost,
        judgeAddress,
        event: (e) => events.push(e)
      })
      const s = await connectProxy(probe.proxy.port)
      s.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n')
      const resp = (await readAll(s)).toString('utf8')
      expect(judgeHost).toHaveBeenCalled()
      expect(judgeAddress).toHaveBeenCalledWith(literal, 443)
      expect(probe.dial).not.toHaveBeenCalled()
      const decisions = events.filter((e) => e.kind === 'decision' && e.recorded === true)
      expect(decisions.at(-1)).toMatchObject({ address: literal, code: 'loopback' })
      expect(resp).toContain(`address ${literal} is loopback (set allow_loopback to permit)`)
    }
  )
  it('CONNECT registered and connectTarget decision events carry raw authority as target', async () => {
    const events: import('./agentThreadBrowserNetwork').BrowserNetworkProxyEvent[] = []
    const probe = await start(await echoFixture(), { event: (e) => events.push(e) })
    const s = await connectProxy(probe.proxy.port)
    s.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    await readUntil(s, (b) => b.includes(Buffer.from('200 Connection Established')))
    expect(events.find((e) => e.kind === 'registered')).toMatchObject({
      target: 'example.test:443'
    })
    expect(events.find((e) => e.kind === 'decision' && e.phase === 'dial')).toMatchObject({
      target: 'example.test:443'
    })
    s.destroy()
  })
  const bodyServer = async () => {
    const received: Buffer[] = []
    const srv = createHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        received.push(Buffer.concat(chunks))
        res.writeHead(200, { 'content-length': 2 })
        res.end('ok')
      })
    })
    const port = await listen(srv)
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections?.()
          srv.close(() => resolve())
        })
    )
    return { port, received }
  }
  const CRLF = String.fromCharCode(13, 10)
  it('idleTimeoutMs keeps large Content-Length POST intact', async () => {
    const { port, received } = await bodyServer()
    const probe = await start(port, { idleTimeoutMs: 5000 })
    const body = Buffer.alloc(300000, 0x61)
    const head = Buffer.from(
      `POST http://example.test/upload HTTP/1.1${CRLF}Host: example.test${CRLF}Content-Length: ${body.length}${CRLF}Connection: close${CRLF}${CRLF}`
    )
    const s = await connectProxy(probe.proxy.port)
    const response = readAll(s)
    s.write(Buffer.concat([head, body]))
    expect((await response).toString('utf8')).toContain('200 OK')
    expect(received).toHaveLength(1)
    expect(received[0].equals(body)).toBe(true)
  })
  it('idleTimeoutMs keeps large chunked POST intact', async () => {
    const { port, received } = await bodyServer()
    const probe = await start(port, { idleTimeoutMs: 5000 })
    const part = Buffer.alloc(150000, 0x62)
    const chunk = Buffer.concat([
      Buffer.from(part.length.toString(16) + CRLF),
      part,
      Buffer.from(CRLF)
    ])
    const head = Buffer.from(
      `POST http://example.test/upload HTTP/1.1${CRLF}Host: example.test${CRLF}Transfer-Encoding: chunked${CRLF}Connection: close${CRLF}${CRLF}`
    )
    const s = await connectProxy(probe.proxy.port)
    const response = readAll(s)
    s.write(Buffer.concat([head, chunk, chunk, Buffer.from('0' + CRLF + CRLF)]))
    expect((await response).toString('utf8')).toContain('200 OK')
    expect(received[0].length).toBe(300000)
    expect(received[0].equals(Buffer.concat([part, part]))).toBe(true)
  })
  it('idleTimeoutMs keeps bidirectional 300000-byte CONNECT tunnel intact', async () => {
    const server = createNetServer((sock) => {
      sock.on('error', () => undefined)
      sock.on('data', (c) => sock.write(c))
    })
    const port = await listen(server)
    const serverSockets = new Set<Socket>()
    server.on('connection', (ss) => {
      serverSockets.add(ss)
      ss.on('close', () => serverSockets.delete(ss))
    })
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ss of serverSockets) ss.destroy()
          server.close(() => resolve())
        })
    )
    const probe = await start(port, { idleTimeoutMs: 5000 })
    const s = await connectProxy(probe.proxy.port)
    s.write(`CONNECT example.test:443 HTTP/1.1${CRLF}Host: example.test:443${CRLF}${CRLF}`)
    await readUntil(s, (b) => b.includes(Buffer.from('200 Connection Established')))
    const payload = Buffer.alloc(300000, 0x63)
    const echoed = await new Promise<Buffer>((resolve, reject) => {
      let buf = Buffer.alloc(0)
      const timer = setTimeout(() => reject(new Error('echo timeout')), 5000)
      const onData = (c: Buffer) => {
        buf = Buffer.concat([buf, c])
        if (buf.length >= payload.length) {
          clearTimeout(timer)
          s.removeListener('data', onData)
          resolve(buf.subarray(0, payload.length))
        }
      }
      s.on('data', onData)
      s.write(payload)
    })
    expect(echoed.equals(payload)).toBe(true)
    s.destroy()
  })
  it('forwarded response omits Date when origin did not send one', async () => {
    const crlf = String.fromCharCode(13, 10)
    const server = createNetServer((sock) => {
      sock.on('error', () => undefined)
      sock.once('data', () => {
        if (!sock.destroyed)
          sock.end(
            ['HTTP/1.1 200 OK', 'Content-Length: 2', 'Connection: close', '', 'ok'].join(crlf)
          )
      })
    })
    const port = await listen(server)
    const sockets = new Set<Socket>()
    server.on('connection', (ss) => {
      sockets.add(ss)
      ss.on('close', () => sockets.delete(ss))
    })
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          for (const ss of sockets) ss.destroy()
          server.close(() => resolve())
        })
    )
    const probe = await start(port)
    const s = await connectProxy(probe.proxy.port)
    s.write(
      ['GET http://example.test/ HTTP/1.1', 'Host: example.test', 'Connection: close', '', ''].join(
        crlf
      )
    )
    const resp = (await readAll(s)).toString('utf8')
    expect(resp).toContain('200 OK')
    expect(resp.toLowerCase()).not.toContain(crlf + 'date:')
  })
  it('KT-style rejection response omits Date', async () => {
    const crlf = String.fromCharCode(13, 10)
    const probe = await start(await echoFixture(), {
      judgeUrl: () => ({
        allowed: false as const,
        code: 'blocked_host',
        reason: 'example.test is in block_hosts'
      })
    })
    const s = await connectProxy(probe.proxy.port)
    s.write(
      ['GET http://example.test/ HTTP/1.1', 'Host: example.test', 'Connection: close', '', ''].join(
        crlf
      )
    )
    const resp = (await readAll(s)).toString('utf8')
    expect(resp).toContain('403')
    expect(resp.toLowerCase()).toContain('x-kt-browser-blocked: blocked_host')
    expect(resp.toLowerCase()).not.toContain(crlf + 'date:')
  })
})
