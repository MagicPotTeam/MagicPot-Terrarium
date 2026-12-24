/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_proxy.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
import { createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createNetServer, Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { NetworkPolicy } from './agentThreadBrowserPolicy'
import { startBrowserNetworkProxy } from './agentThreadBrowserNetwork'
import {
  createProxyAdapterFactory,
  type ProxyAdapterDeps,
  type ProxyAdapterOptions
} from './agentThreadBrowserProxyAdapter'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'

const CRLF = String.fromCharCode(13, 10)
const PUBLIC = '93.184.216.34'
const PUBLIC_2 = '93.184.216.35'
const BLOCKED = 'x-kt-browser-blocked'
type RequestInfo = { line: string; headers: Record<string, string>; body: Buffer }
type Handler = (socket: Socket, server: OriginServer) => void | Promise<void>

const isIgnorableConnectionError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  if (error.message === 'incomplete request') return true
  if ('code' in error) {
    const code = error.code
    return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED'
  }
  return false
}

class OriginServer {
  connections = 0
  errors: unknown[] = []
  received: Buffer[] = []
  beforeByeWritableEnded: boolean | null = null
  afterByeWritableEnded: boolean | null = null
  byeWriteError: string | null = null
  lastRequest: RequestInfo | null = null
  private sockets = new Set<Socket>()
  private server: ReturnType<typeof createNetServer> | null = null
  port = 0
  closedByPeer: Promise<void>
  private resolveClosed: () => void = () => undefined
  constructor(private readonly handler: Handler) {
    this.closedByPeer = new Promise<void>((resolve) => {
      this.resolveClosed = resolve
    })
  }
  async start(): Promise<this> {
    const server = createNetServer({ allowHalfOpen: true }, (socket) => {
      this.connections += 1
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', (error: unknown) => {
        if (!isIgnorableConnectionError(error)) this.errors.push(error)
      })
      void Promise.resolve()
        .then(() => this.handler(socket, this))
        .catch((error: unknown) => {
          if (!isIgnorableConnectionError(error)) this.errors.push(error)
        })
        .finally(() => {
          if (!socket.destroyed) socket.end()
        })
    })
    this.server = server
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('origin has no port')
    this.port = address.port
    return this
  }
  async waitSocketsClosed(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.sockets.size > 0) {
      if (Date.now() >= deadline) return false
      await new Promise((r) => setTimeout(r, 10))
    }
    return true
  }
  markClosed(): void {
    this.resolveClosed()
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    await new Promise<void>((resolve) => {
      if (this.server) this.server.close(() => resolve())
      else resolve()
    })
  }
}

const readRequest = (socket: Socket): Promise<RequestInfo> =>
  new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onEnd)
      socket.removeListener('error', fail)
    }
    const fail = (e: Error) => {
      cleanup()
      reject(e)
    }
    const onEnd = () => fail(new Error('incomplete request'))
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const parsed = tryParse(buf)
      if (parsed) {
        cleanup()
        resolve(parsed)
      }
    }
    const tryParse = (data: Buffer): RequestInfo | null => {
      const sep = data.indexOf('\r\n\r\n')
      if (sep < 0) return null
      const lines = data.subarray(0, sep).toString('latin1').split('\r\n')
      const headers: Record<string, string> = {}
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':')
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
      }
      const rest = data.subarray(sep + 4)
      if (headers['content-length'] !== undefined) {
        const len = Number(headers['content-length'])
        if (!Number.isFinite(len) || rest.length < len) return null
        return { line: lines[0], headers, body: rest.subarray(0, len) }
      }
      if (headers['transfer-encoding'] === 'chunked') {
        let pos = 0
        const chunks: Buffer[] = []
        for (;;) {
          const eol = rest.indexOf('\r\n', pos)
          if (eol < 0) return null
          const sizeText = rest.subarray(pos, eol).toString('latin1').split(';')[0].trim()
          const size = Number.parseInt(sizeText, 16)
          if (!Number.isFinite(size)) return null
          pos = eol + 2
          if (size === 0) {
            if (rest.indexOf('\r\n\r\n', pos - 2) < 0) {
              if (rest.subarray(pos, pos + 2).toString('latin1') === '\r\n')
                return { line: lines[0], headers, body: Buffer.concat(chunks) }
              return null
            }
            return { line: lines[0], headers, body: Buffer.concat(chunks) }
          }
          if (rest.length < pos + size + 2) return null
          chunks.push(rest.subarray(pos, pos + size))
          pos += size + 2
        }
      }
      return { line: lines[0], headers, body: Buffer.alloc(0) }
    }
    socket.on('data', onData)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
    socket.once('error', fail)
  })

const httpEcho: Handler = async (socket, server) => {
  const req = await readRequest(socket)
  server.received.push(req.body)
  server.lastRequest = req
  const payload = Buffer.concat([
    Buffer.from(req.line + '\n', 'latin1'),
    Buffer.from(
      Object.keys(req.headers)
        .sort()
        .map((k) => `${k}: ${req.headers[k]}`)
        .join('\n') + '\n\n',
      'latin1'
    ),
    req.body
  ])
  socket.write(
    Buffer.concat([
      Buffer.from(
        `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nContent-Length: ${payload.length}\r\n\r\n`,
        'latin1'
      ),
      payload
    ])
  )
}

const tcpEcho: Handler = async (socket, server) => {
  socket.write(Buffer.from('greeting' + String.fromCharCode(10), 'latin1'))
  socket.on('data', (chunk: Buffer) => {
    server.received.push(chunk)
    socket.write(chunk)
  })
  await new Promise<void>((resolve) => socket.once('end', () => resolve()))
  server.markClosed()
  server.beforeByeWritableEnded = socket.writableEnded
  socket.write(Buffer.from('bye', 'latin1'), (error?: Error | null) => {
    if (error) server.byeWriteError = error.message
    server.afterByeWritableEnded = socket.writableEnded
  })
}

const openTunnel = async (proxy: SessionProxy, target: string) => {
  const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
  await new Promise<void>((resolve) => socket.once('connect', resolve))
  const reader = new SocketReader(socket)
  socket.write(
    Buffer.from([`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, '', ''].join(CRLF), 'latin1')
  )
  const head = await reader.readUntil(Buffer.from(CRLF + CRLF), 10000)
  return { head, reader, socket }
}

class Seams {
  resolved: string[] = []
  dialed: Array<[string, number]> = []
  constructor(
    private readonly names: Record<string, readonly string[] | (() => readonly string[])>,
    private readonly routes: Record<string, number>
  ) {}
  resolve: ProxyAdapterDeps['resolve'] = async (host) => {
    this.resolved.push(host)
    const raw = this.names[host]
    if (raw === undefined) throw new Error(`no such host ${host}`)
    const answer = typeof raw === 'function' ? raw() : raw
    const family = 4 as const
    return answer.map((address) => ({ address, family }))
  }
  dial: ProxyAdapterDeps['dial'] = (address, _family, port) => {
    this.dialed.push([address, port])
    const target = this.routes[address]
    if (target === undefined) throw new Error(`nothing at ${address}`)
    return netConnect({ host: '127.0.0.1', port: target })
  }
}

const origins: OriginServer[] = []
const proxies: Array<{ proxy: SessionProxy; port: number; activeTicks: () => number }> = []
const origin = async (handler: Handler = httpEcho): Promise<OriginServer> => {
  const o = await new OriginServer(handler).start()
  origins.push(o)
  return o
}
const makeProxy = async (
  seams: Seams,
  policy = new NetworkPolicy(),
  options?: ProxyAdapterOptions
): Promise<SessionProxy> => {
  let activeTicks = 0
  const recheck: ProxyAdapterDeps['recheck'] = () => {
    activeTicks += 1
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      activeTicks -= 1
    }
  }
  const factory = createProxyAdapterFactory(
    { resolve: seams.resolve, dial: seams.dial, recheck },
    options
  )
  const proxy = factory(policy)
  await proxy.start()
  proxies.push({ proxy, port: proxy.port, activeTicks: () => activeTicks })
  return proxy
}
const refused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = netConnect({ host: '127.0.0.1', port })
    s.once('connect', () => {
      s.destroy()
      resolve(false)
    })
    s.once('error', () => resolve(true))
  })
afterEach(async () => {
  const list = proxies.splice(0).reverse()
  for (const { proxy, port, activeTicks } of list) {
    await proxy.close()
    expect(activeTicks()).toBe(0)
    expect(await refused(port)).toBe(true)
  }
  const originList = origins.splice(0).reverse()
  for (const o of originList) {
    expect(await o.waitSocketsClosed(2000)).toBe(true)
    await o.close()
    expect(o.errors).toEqual([])
  }
})

const exchange = (port: number, raw: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const s = netConnect({ host: '127.0.0.1', port })
    const chunks: Buffer[] = []
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      s.destroy()
      if (error) reject(error)
      else resolve(Buffer.concat(chunks))
    }
    const timer = setTimeout(() => finish(new Error('exchange timed out')), 10000)
    timer.unref()
    s.on('data', (c) => chunks.push(c))
    s.once('close', () => finish())
    s.once('error', (e) => finish(e))
    s.once('connect', () => s.write(raw))
  })

const parseResponse = (data: Buffer) => {
  const marker = data.indexOf('\r\n\r\n')
  const head = (marker >= 0 ? data.subarray(0, marker) : data).toString('latin1')
  const lines = head ? head.split('\r\n') : []
  const status = Number(lines[0]?.split(' ')[1] ?? 0)
  const headers: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':')
    if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
  }
  return { status, headers, body: marker >= 0 ? data.subarray(marker + 4) : Buffer.alloc(0) }
}

const withTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('operation timed out')), timeoutMs)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
class SocketReader {
  private buffer = Buffer.alloc(0)
  private closed = false
  private ended = false
  private waiters: Array<() => void> = []
  constructor(private readonly socket: Socket) {
    socket.on('data', (c) => {
      this.buffer = Buffer.concat([this.buffer, c])
      this.wake()
    })
    socket.on('close', () => {
      this.closed = true
      this.wake()
    })
    socket.on('end', () => {
      this.ended = true
      this.wake()
    })
    socket.on('error', () => {
      this.closed = true
      this.wake()
    })
  }
  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const w of waiters) w()
  }
  private async waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!pred() && !this.closed && !this.ended) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('socket read timed out')
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          clearTimeout(timer)
          this.waiters = this.waiters.filter((w) => w !== wake)
          resolve()
        }
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== wake)
          reject(new Error('socket read timed out'))
        }, remaining)
        timer.unref()
        this.waiters.push(wake)
      })
    }
  }

  async readUntil(marker: Buffer, timeoutMs = 10000): Promise<Buffer> {
    await this.waitFor(() => this.closed || this.buffer.indexOf(marker) >= 0, timeoutMs)
    const idx = this.buffer.indexOf(marker)
    if (idx < 0) throw new Error('marker not found')
    const out = this.buffer.subarray(0, idx + marker.length)
    this.buffer = this.buffer.subarray(idx + marker.length)
    return out
  }
  async readExactly(n: number, timeoutMs = 10000): Promise<Buffer> {
    await this.waitFor(() => this.buffer.length >= n, timeoutMs)
    if (this.buffer.length < n) throw new Error('socket closed before n bytes')
    const out = this.buffer.subarray(0, n)
    this.buffer = this.buffer.subarray(n)
    return out
  }
  async readAll(timeoutMs = 10000): Promise<Buffer> {
    await this.waitFor(() => this.closed || this.ended, timeoutMs)
    if (!this.closed && !this.ended) throw new Error('socket did not close before timeout')
    const out = this.buffer
    this.buffer = Buffer.alloc(0)
    return out
  }
}
const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const get = (url: string, host: string, extra = ''): Buffer =>
  Buffer.from(
    `GET ${url} HTTP/1.1${CRLF}Host: ${host}${CRLF}Proxy-Connection: keep-alive${CRLF}${extra}${CRLF}`,
    'latin1'
  )

describe('B6b-4 KT test_proxy port (1-5)', () => {
  it('test_plain_get_is_forwarded_in_origin_form', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`)
    const { status, headers, body } = parseResponse(
      await exchange(
        proxy.port,
        get(
          'http://public.test:8080/hello?x=1',
          'public.test:8080',
          `Connection: X-Hop${CRLF}X-Hop: drop-me${CRLF}X-Keep: yes${CRLF}Proxy-Authorization: Basic abc${CRLF}`
        )
      )
    )
    expect(status).toBe(200)
    expect(upstream.lastRequest?.line).toBe('GET /hello?x=1 HTTP/1.1')
    const sent = upstream.lastRequest?.headers ?? {}
    expect(sent['host']).toBe('public.test:8080')
    expect(sent['connection']).toBe('close')
    expect(sent['x-keep']).toBe('yes')
    for (const hop of ['proxy-connection', 'x-hop', 'proxy-authorization', 'keep-alive'])
      expect(sent[hop]).toBeUndefined()
    expect(headers['connection']).toBe('close')
    expect(headers['keep-alive']).toBeUndefined()
    expect(body.toString('latin1').startsWith('GET /hello?x=1 HTTP/1.1\n')).toBe(true)
    expect(seams.dialed).toEqual([[PUBLIC, 8080]])
    expect(
      proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual([
      {
        host: 'public.test',
        port: 8080,
        method: 'GET',
        blocked: false,
        code: 'ok',
        address: PUBLIC
      }
    ])
    expect(proxy.drainBlocked()).toEqual([])
  })

  it('test_plain_get_is_forwarded_in_origin_form [D-host-case]', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const { status } = parseResponse(
      await exchange(proxy.port, get('http://Public.Test:8080/hello?x=1', 'Public.Test:8080'))
    )
    expect(status).toBe(200)
    expect(upstream.lastRequest?.headers['host']).toBe('public.test:8080')
  })

  it('test_plain_get_is_forwarded_in_origin_form [D-host-mismatch]', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const { status, headers, body } = parseResponse(
      await exchange(proxy.port, get('http://Public.Test:8080/hello?x=1', 'ignored.example'))
    )
    expect(status).toBe(400)
    expect(headers[BLOCKED]).toBe('malformed')
    expect(body.toString('utf8')).toBe('the URL cannot be parsed' + String.fromCharCode(10))
    expect(proxy.since(0)).toEqual([])
    expect(seams.dialed).toEqual([])
    expect(seams.resolved).toEqual([])
  })

  it('test_post_bodies_arrive_intact', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const body = Buffer.from(Array.from({ length: 300000 }, (_, i) => (i * 17 + 3) & 255))
    const first = Buffer.concat([
      Buffer.from(
        `POST http://public.test/form HTTP/1.1${CRLF}Host: public.test${CRLF}Content-Type: application/octet-stream${CRLF}Content-Length: ${body.length}${CRLF}${CRLF}`,
        'latin1'
      ),
      body
    ])
    const r1 = parseResponse(await exchange(proxy.port, first))
    expect(r1.status).toBe(200)
    expect(upstream.received).toHaveLength(1)
    expect(upstream.received[0].equals(body)).toBe(true)
    expect(r1.body.subarray(r1.body.length - body.length).equals(body)).toBe(true)
    const chunked = Buffer.from(
      `POST http://public.test/form HTTP/1.1${CRLF}Host: public.test${CRLF}Transfer-Encoding: chunked${CRLF}${CRLF}5;ext=1${CRLF}hello${CRLF}6${CRLF} world${CRLF}0${CRLF}X-Trailer: t${CRLF}${CRLF}`,
      'latin1'
    )
    const r2 = parseResponse(await exchange(proxy.port, chunked))
    expect(r2.status).toBe(200)
    expect(upstream.received[upstream.received.length - 1].toString()).toBe('hello world')
  })
  it('test_bytes_after_the_request_are_not_forwarded', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const smuggled = get('http://private.test/', 'private.test')
    const prefix = Buffer.from(
      `POST http://public.test/ HTTP/1.1${CRLF}Host: public.test${CRLF}Content-Length: 3${CRLF}${CRLF}abc`,
      'latin1'
    )
    const { status } = parseResponse(await exchange(proxy.port, Buffer.concat([prefix, smuggled])))
    expect(status).toBe(200)
    expect(upstream.received).toEqual([Buffer.from('abc')])
    expect(upstream.connections).toBe(1)
  })

  it('test_large_response_is_streamed_not_buffered', async () => {
    const chunk = Buffer.alloc(65536, 0x78)
    const count = 128
    const release = deferred<void>()
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 200 OK${CRLF}Content-Length: ${chunk.length * count}${CRLF}${CRLF}`,
            'latin1'
          ),
          chunk
        ])
      )
      await withTimeout(release.promise, 10000)
      for (let i = 0; i < count - 1; i++) socket.write(chunk)
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const client = netConnect({ host: '127.0.0.1', port: proxy.port })
    await new Promise<void>((resolve) => client.once('connect', resolve))
    const reader = new SocketReader(client)
    client.write(get('http://public.test/big', 'public.test'))
    const head = (await reader.readUntil(Buffer.from(CRLF + CRLF), 10000)).toString('latin1')
    expect(head).toContain(' 200 ')
    const first = await reader.readExactly(chunk.length, 10000)
    expect(first.equals(chunk)).toBe(true)
    release.resolve()
    const rest = await reader.readAll(20000)
    const digest = createHash('sha256')
      .update(Buffer.concat([first, rest]))
      .digest('hex')
    expect(digest).toBe(
      createHash('sha256')
        .update(Buffer.concat(Array.from({ length: count }, () => chunk)))
        .digest('hex')
    )
    client.destroy()
  })

  it('test_client_disconnect_ends_a_lingering_upstream', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.from(`HTTP/1.1 200 OK${CRLF}Content-Length: 1000${CRLF}${CRLF}partial`, 'latin1')
      )
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve()
        }
        socket.once('close', finish)
        socket.once('end', finish)
      })
      upstream.markClosed()
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const client = netConnect({ host: '127.0.0.1', port: proxy.port })
    await new Promise<void>((resolve) => client.once('connect', resolve))
    const reader = new SocketReader(client)
    client.write(get('http://public.test/', 'public.test'))
    await reader.readUntil(Buffer.from('partial'))
    client.destroy()
    await Promise.race([
      upstream.closedByPeer,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error('upstream did not close')), 5000)
      )
    ])
  })
  it('own: origin Date header is relayed unchanged', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.from(
          [
            'HTTP/1.1 200 OK',
            'Date: Mon, 01 Jan 2024 00:00:00 GMT',
            'Content-Length: 2',
            'Connection: close',
            '',
            'ok'
          ].join(CRLF),
          'latin1'
        )
      )
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const { status, headers, body } = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(status).toBe(200)
    expect(headers['date']).toBe('Mon, 01 Jan 2024 00:00:00 GMT')
    expect(body.toString()).toBe('ok')
  })

  it('test_oversized_upstream_response_head_is_502', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK' + CRLF + 'X-Big: ', 'latin1'),
          Buffer.alloc(200000, 0x61),
          Buffer.from(CRLF + CRLF, 'latin1')
        ])
      )
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const { status } = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(status).toBe(502)
  })
  it('test_response_without_head_is_relayed_as_is [D-no-head]', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(Buffer.from('not http at all', 'latin1'))
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const raw = await exchange(proxy.port, get('http://public.test/', 'public.test'))
    const actual = parseResponse(raw)
    expect(actual.status).toBe(502)
    expect(actual.body.toString()).toBe('Bad gateway.' + String.fromCharCode(10))
    expect(actual.headers[BLOCKED]).toBeUndefined()
    expect(raw.toString('latin1')).not.toContain('not http at all')
    expect(
      proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual([
      { host: 'public.test', port: 80, method: 'GET', blocked: false, code: 'ok', address: PUBLIC }
    ])
    expect(seams.dialed).toEqual([[PUBLIC, 80]])
    expect(seams.resolved).toEqual(['public.test'])
  })

  it('test_httpx_client_through_the_proxy', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams, new NetworkPolicy({ blockHosts: ['blocked.test'] }))
    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 })
    const call = (
      method: string,
      target: string,
      body?: string
    ): Promise<{
      status: number
      headers: Record<string, string | string[] | undefined>
      body: Buffer
    }> =>
      new Promise((resolve, reject) => {
        const targetUrl = new URL(target)
        const headers: Record<string, string> = { Host: targetUrl.host }
        if (body !== undefined) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded'
          headers['Content-Length'] = String(Buffer.byteLength(body))
        }
        const req = httpRequest(
          { host: '127.0.0.1', port: proxy.port, method, path: target, agent, headers },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks)
              })
            )
          }
        )
        req.on('error', reject)
        if (body !== undefined) req.write(body)
        req.end()
      })
    try {
      const ok = await call('GET', 'http://public.test/page')
      expect(ok.status).toBe(200)
      expect(ok.body.toString('utf8').startsWith('GET /page HTTP/1.1')).toBe(true)
      const posted = await call('POST', 'http://public.test/f', 'q=v+w')
      expect(posted.status).toBe(200)
      expect(upstream.received[upstream.received.length - 1].toString()).toBe('q=v+w')
      const again = await call('GET', 'http://public.test/again')
      expect(again.status).toBe(200)
      const blocked = await call('GET', 'http://blocked.test/')
      expect(blocked.status).toBe(403)
      expect(blocked.headers[BLOCKED]).toBe('blocked_host')
      expect(blocked.body.toString('utf8')).toContain('block_hosts')
      expect(upstream.connections).toBe(3)
    } finally {
      agent.destroy()
    }
  })
  it('test_connect_tunnel_relays_both_ways_with_half_close', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const { head, reader, socket } = await openTunnel(proxy, 'public.test:443')
    expect(head.toString('latin1').startsWith('HTTP/1.1 200')).toBe(true)
    expect((await reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    const payload = randomBytes(200000)
    socket.write(payload)
    expect((await reader.readExactly(payload.length, 10000)).equals(payload)).toBe(true)
    socket.end()
    await withTimeout(upstream.closedByPeer, 10000)
    const tail = (await reader.readAll(10000)).toString()
    if (tail !== 'bye') {
      throw new Error(
        'KT9_MISMATCH ' +
          JSON.stringify({
            tail,
            beforeByeWritableEnded: upstream.beforeByeWritableEnded,
            afterByeWritableEnded: upstream.afterByeWritableEnded,
            byeWriteError: upstream.byeWriteError
          })
      )
    }
    socket.destroy()
    expect(Buffer.concat(upstream.received).equals(payload)).toBe(true)
    expect(seams.dialed).toEqual([[PUBLIC, 443]])
    expect(proxy.since(0).at(-1)).toMatchObject({
      host: 'public.test',
      port: 443,
      method: 'CONNECT',
      blocked: false,
      code: 'ok',
      address: PUBLIC
    })
  })

  it('test_connect_bytes_sent_with_the_head_are_relayed', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(Buffer.from(`CONNECT public.test:443 HTTP/1.1${CRLF}${CRLF}early-bytes`, 'latin1'))
    await reader.readUntil(Buffer.from(CRLF + CRLF), 10000)
    expect((await reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    expect((await reader.readExactly(11, 10000)).toString()).toBe('early-bytes')
    socket.destroy()
  })

  it('test_connect_by_ip_literal_uses_default_dialer [D-allow-loopback]', async () => {
    const upstream = await origin(tcpEcho)
    const run = async (policy: NetworkPolicy) => {
      const seams = new Seams({}, {})
      const proxy = await makeProxy(seams, policy)
      const { head, reader, socket } = await openTunnel(proxy, `127.0.0.1:${upstream.port}`)
      const headText = head.toString('latin1')
      socket.end()
      const rest = await reader.readAll(10000)
      socket.destroy()
      const records = proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
      return {
        headText,
        rest: rest.toString('utf8'),
        records,
        dialed: seams.dialed,
        resolved: seams.resolved,
        upstreamConnections: upstream.connections
      }
    }
    const allow = await run(new NetworkPolicy({ allowLoopback: true }))
    const fallback = await run(new NetworkPolicy())
    for (const actual of [allow, fallback]) {
      expect(actual.headText).toContain(' 403 ')
      expect(actual.headText.toLowerCase()).toContain('x-kt-browser-blocked: loopback')
      expect(actual.rest).toContain(`address 127.0.0.1 is loopback (set allow_loopback to permit)`)
      expect(actual.dialed).toEqual([])
      expect(actual.resolved).toEqual([])
      expect(actual.upstreamConnections).toBe(0)
    }
    expect(allow.records).toEqual([
      {
        host: '127.0.0.1',
        port: upstream.port,
        method: 'CONNECT',
        blocked: true,
        code: 'loopback',
        address: null
      }
    ])
    expect(fallback.records).toEqual([
      {
        host: '127.0.0.1',
        port: upstream.port,
        method: 'CONNECT',
        blocked: true,
        code: 'loopback',
        address: '127.0.0.1'
      }
    ])
  })

  it('test_default_resolver_judges_localhost_by_its_address', async () => {
    const factory = createProxyAdapterFactory({
      resolve: async (hostname) => {
        const answers = await lookup(hostname, { all: true, verbatim: true })
        return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }))
      },
      dial: () => {
        throw new Error('unexpected dial')
      },
      recheck: () => () => undefined
    })
    const proxy = factory(new NetworkPolicy())
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => 0 })
    const { head, reader, socket } = await openTunnel(proxy, 'localhost:9')
    const headText = head.toString('latin1')
    expect(headText).toContain(' 403 ')
    expect(headText).toContain('X-KT-Browser-Blocked: loopback')
    socket.end()
    await reader.readAll(10000)
    socket.destroy()
  })
  it.each([
    'public.test',
    'public.test:',
    'public.test:0',
    'public.test:99999',
    '[::1',
    'http://public.test/',
    'bad/host.test:443'
  ])('test_bad_connect_targets_are_400 %s', async (target) => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams)
    const raw = await exchange(
      proxy.port,
      Buffer.from(['CONNECT ' + target + ' HTTP/1.1', '', ''].join(CRLF), 'latin1')
    )
    const { status } = parseResponse(raw)
    expect(status).toBe(400)
    expect(seams.dialed).toEqual([])
  })

  it('test_blocked_host_list_gets_403_with_reason', async () => {
    const seams = new Seams({ 'evil.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams, new NetworkPolicy({ blockHosts: ['evil.test'] }))
    const { status, headers, body } = parseResponse(
      await exchange(proxy.port, get('http://evil.test/x', 'evil.test'))
    )
    expect(status).toBe(403)
    expect(headers[BLOCKED]).toBe('blocked_host')
    expect(body.toString('utf8')).toContain('evil.test is in block_hosts')
    expect(Number(headers['content-length'])).toBe(body.length)
    expect(seams.resolved).toEqual([])
    expect(seams.dialed).toEqual([])
    const { head, reader, socket } = await openTunnel(proxy, 'EVIL.test.:443')
    socket.end()
    await reader.readAll(10000)
    socket.destroy()
    expect(head.toString('latin1')).toContain(' 403 ')
    const blocked = proxy.drainBlocked()
    expect(blocked.map((r) => [r.host, r.port, r.method, r.code])).toEqual([
      ['evil.test', 80, 'GET', 'blocked_host'],
      ['evil.test', 443, 'CONNECT', 'blocked_host']
    ])
    expect(blocked.every((r) => r.blocked)).toBe(true)
    expect(proxy.drainBlocked()).toEqual([])
    expect(proxy.since(0)).toHaveLength(2)
  })

  it.each([
    ['10.0.0.5', {}, 'private'],
    ['127.0.0.1', {}, 'loopback'],
    ['100.64.1.1', {}, 'cgnat'],
    ['fd00::1', {}, 'unique_local'],
    ['169.254.169.254', { allowLoopback: true, allowPrivate: true }, 'link_local'],
    ['fe80::1', { allowLoopback: true, allowPrivate: true }, 'link_local'],
    ['::ffff:169.254.169.254', { allowPrivate: true }, 'link_local']
  ])(
    'test_public_looking_name_resolving_to_special_address_is_blocked %s %s',
    async (address, flags, code) => {
      const upstream = await origin()
      const seams = new Seams({ 'public.test': [address] }, { [address]: upstream.port })
      const policy = new NetworkPolicy(flags)
      const proxy = await makeProxy(seams, policy)
      const { status, headers } = parseResponse(
        await exchange(proxy.port, get('http://public.test/', 'public.test'))
      )
      expect(status).toBe(403)
      expect(headers[BLOCKED]).toBe(code)
      expect(seams.dialed).toEqual([])
      expect(upstream.connections).toBe(0)
      expect(proxy.drainBlocked()[0].address).toBe(address)
    }
  )
  it('test_malformed_connect_host_is_recorded_as_sent [D-connect-slash-host]', async () => {
    const seams = new Seams({}, {})
    const proxy = await makeProxy(seams)
    const raw = await exchange(
      proxy.port,
      Buffer.from(['CONNECT Bad/Host.test:443 HTTP/1.1', '', ''].join(CRLF), 'latin1')
    )
    const parsed = parseResponse(raw)
    expect(parsed.status).toBe(400)
    expect(parsed.headers[BLOCKED]).toBe('malformed')
    expect(parsed.body.toString('utf8')).toBe('malformed CONNECT port' + String.fromCharCode(10))
    expect(proxy.drainBlocked()).toEqual([])
    expect(proxy.since(0)).toEqual([])
    expect(seams.dialed).toEqual([])
    expect(seams.resolved).toEqual([])
  })

  it('test_numeric_hostname_is_judged_after_resolution', async () => {
    const seams = new Seams({}, {})
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(await exchange(proxy.port, get('http://127.0.0.1/', '127.0.0.1')))
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('loopback')
    expect(seams.dialed).toEqual([])
    expect(
      proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual([
      { host: '127.0.0.1', port: 80, method: 'GET', blocked: true, code: 'loopback', address: null }
    ])
  })

  it('test_numeric_hostname_is_judged_after_resolution [D-numeric-host]', async () => {
    const seams = new Seams({ '2130706433': ['127.0.0.1'] }, {})
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://2130706433/', '2130706433'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('loopback')
    expect(parsed.body.toString('utf8')).toBe(
      'Blocked by the browser network policy: address 127.0.0.1 is loopback (set allow_loopback to permit)' +
        String.fromCharCode(10)
    )
    const expected = [
      {
        host: '2130706433',
        port: 80,
        method: 'GET',
        blocked: true,
        code: 'loopback',
        address: null
      }
    ]
    expect(
      proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual(expected)
    expect(
      proxy.drainBlocked().map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual(expected)
    expect(seams.dialed).toEqual([])
    expect(seams.resolved).toEqual([])
  })

  it('own: B1-only denial of an http IP literal is recorded', async () => {
    const seams = new Seams({}, {})
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://198.51.100.1/', '198.51.100.1'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('reserved')
    expect(parsed.body.toString('utf8')).toBe(
      'Blocked by the browser network policy: address 198.51.100.1 is reserved' +
        String.fromCharCode(10)
    )
    const records = proxy.since(0).map((r) => ({
      host: r.host,
      port: r.port,
      method: r.method,
      blocked: r.blocked,
      code: r.code,
      address: r.address
    }))
    expect(records).toEqual([
      {
        host: '198.51.100.1',
        port: 80,
        method: 'GET',
        blocked: true,
        code: 'reserved',
        address: null
      }
    ])
    expect(records[0].code).toBe(parsed.headers[BLOCKED])
    expect(
      proxy.drainBlocked().map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual(records)
    expect(seams.resolved).toEqual([])
    expect(seams.dialed).toEqual([])
  })
  it('test_dns_pinning_connects_to_the_checked_address', async () => {
    const good = await origin()
    const internal = await origin()
    const answers: readonly string[][] = [[PUBLIC], ['10.0.0.5']]
    let index = 0
    const seams = new Seams(
      { 'rebind.test': () => answers[index++] ?? [] },
      { [PUBLIC]: good.port, '10.0.0.5': internal.port }
    )
    const proxy = await makeProxy(seams)
    const { status } = parseResponse(
      await exchange(proxy.port, get('http://rebind.test/', 'rebind.test'))
    )
    expect(status).toBe(200)
    expect(seams.resolved).toEqual(['rebind.test'])
    expect(seams.dialed).toEqual([[PUBLIC, 80]])
    expect(good.connections).toBe(1)
    expect(internal.connections).toBe(0)
  })

  it('test_only_passing_addresses_are_dialed', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'multi.test': [PUBLIC_2, PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const { status } = parseResponse(
      await exchange(proxy.port, get('http://multi.test/', 'multi.test'))
    )
    expect(status).toBe(200)
    expect(seams.dialed).toEqual([
      [PUBLIC_2, 80],
      [PUBLIC, 80]
    ])
    expect(proxy.since(0).at(-1)?.address).toBe(PUBLIC)
  })

  it('test_only_passing_addresses_are_dialed [D-dns-any-blocked]', async () => {
    const upstream = await origin()
    const seams = new Seams(
      { 'multi.test': ['10.0.0.5', '127.0.0.1', '169.254.1.1', PUBLIC_2, PUBLIC] },
      { [PUBLIC_2]: upstream.port, [PUBLIC]: upstream.port }
    )
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://multi.test/', 'multi.test'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('private')
    expect(seams.dialed).toEqual([])
    expect(upstream.connections).toBe(0)
    expect(proxy.since(0).at(-1)).toMatchObject({
      host: 'multi.test',
      port: 80,
      method: 'GET',
      blocked: true,
      code: 'private',
      address: '10.0.0.5'
    })
  })

  it('test_ipv4_mapped_loopback_literal', async () => {
    const seams = new Seams({}, {})
    const proxy = await makeProxy(seams)
    const { head, reader, socket } = await openTunnel(proxy, '[::ffff:127.0.0.1]:443')
    expect(head.toString('latin1')).toContain(' 403 ')
    expect(head.toString('latin1')).toContain('loopback')
    socket.end()
    await reader.readAll(10000)
    socket.destroy()
    expect(seams.resolved).toEqual([])
    expect(seams.dialed).toEqual([])
  })

  it('test_ipv4_mapped_loopback_literal [D-allow-loopback]', async () => {
    const seams = new Seams({}, {})
    const proxy = await makeProxy(seams, new NetworkPolicy({ allowLoopback: true }))
    const { head, reader, socket } = await openTunnel(proxy, '[::FFFF:127.0.0.1]:443')
    expect(head.toString('latin1')).toContain(' 403 ')
    expect(head.toString('latin1').toLowerCase()).toContain('x-kt-browser-blocked: loopback')
    socket.end()
    const body = (await reader.readAll(10000)).toString('utf8')
    socket.destroy()
    expect(body).toContain('address ::ffff:127.0.0.1 is loopback')
    expect(seams.resolved).toEqual([])
    expect(seams.dialed).toEqual([])
    expect(
      proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual([
      {
        host: '::ffff:127.0.0.1',
        port: 443,
        method: 'CONNECT',
        blocked: true,
        code: 'loopback',
        address: null
      }
    ])
  })

  it('test_external_check_denial', async () => {
    const seen: Array<[string, number]> = []
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const policy = new NetworkPolicy({
      externalCheck: (host, port) => {
        seen.push([host, port])
        return 'network mode is deny'
      }
    })
    const proxy = await makeProxy(seams, policy)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('external')
    expect(parsed.body.toString('utf8')).toContain('network mode is deny')
    expect(seen).toEqual([['public.test', 80]])
    expect(seams.resolved).toEqual([])
  })
  it('test_forget_blocked_removes_only_the_records_given', async () => {
    const proxy = await makeProxy(
      new Seams({}, {}),
      new NetworkPolicy({ blockHosts: ['a.test', 'b.test'] })
    )
    for (const host of ['a.test', 'b.test', 'a.test']) {
      const { status } = parseResponse(await exchange(proxy.port, get(`http://${host}/`, host)))
      expect(status).toBe(403)
    }
    const firstA = proxy.since(0)[0]
    proxy.forgetBlocked([firstA])
    const left = proxy.drainBlocked()
    expect(left.map((r) => r.host)).toEqual(['b.test', 'a.test'])
    expect(left.every((r) => r !== firstA)).toBe(true)
    proxy.forgetBlocked([firstA])
    expect(proxy.drainBlocked()).toEqual([])
  })

  it('test_the_interval_is_a_couple_of_seconds', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const intervals: number[] = []
    const factory = createProxyAdapterFactory({
      resolve: seams.resolve,
      dial: seams.dial,
      recheck: (_fn, ms) => {
        intervals.push(ms)
        return () => undefined
      }
    })
    const proxy = factory(new NetworkPolicy())
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => 0 })
    const { reader, socket } = await openTunnel(proxy, 'public.test:443')
    await reader.readExactly(9, 10000)
    socket.destroy()
    expect(intervals).toEqual([2000])
  })

  it('test_rejudge_cuts_only_what_the_check_now_refuses', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams(
      { 'public.test': [PUBLIC], 'other.test': [PUBLIC] },
      { [PUBLIC]: upstream.port }
    )
    const refused = new Set<string>()
    const policy = new NetworkPolicy({
      externalCheck: (host) => (refused.has(host) ? 'gone' : null)
    })
    const proxy = await makeProxy(seams, policy, { recheckIntervalMs: 60000 })
    const kept = await openTunnel(proxy, 'public.test:443')
    const cut = await openTunnel(proxy, 'other.test:443')
    expect((await kept.reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    expect((await cut.reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    refused.add('other.test')
    expect(await proxy.rejudge()).toBe(1)
    expect((await cut.reader.readAll(10000)).toString()).toBe('')
    const dropped = proxy.drainBlocked()
    expect(dropped.map((r) => [r.host, r.port, r.code])).toEqual([['other.test', 443, 'external']])
    kept.socket.write(Buffer.from('alive', 'latin1'))
    expect((await kept.reader.readExactly(5, 10000)).toString()).toBe('alive')
    kept.socket.destroy()
    cut.socket.destroy()
  })
  it('test_rejudge_cuts_a_connection_whose_pinned_address_is_now_refused [D-allow-private]', async () => {
    const upstream = await origin(tcpEcho)
    const PRIVATE = '10.0.0.5'
    const seams = new Seams(
      { 'lan.test': [PRIVATE], 'public.test': [PUBLIC] },
      { [PRIVATE]: upstream.port, [PUBLIC]: upstream.port }
    )
    const proxy = await makeProxy(seams, new NetworkPolicy({ allowPrivate: true }), {
      recheckIntervalMs: 60000
    })
    const cut = await openTunnel(proxy, 'lan.test:443')
    expect(cut.head.toString('latin1')).toContain(' 403 ')
    expect(cut.head.toString('latin1').toLowerCase()).toContain('x-kt-browser-blocked: private')
    cut.socket.end()
    expect((await cut.reader.readAll(10000)).toString('utf8')).toBe(
      'Blocked by the browser network policy: address 10.0.0.5 is private (set allow_private to permit)' +
        String.fromCharCode(10)
    )
    expect(seams.dialed).not.toContainEqual([PRIVATE, 443])
    const kept = await openTunnel(proxy, 'public.test:443')
    expect((await kept.reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    expect(await proxy.rejudge()).toBe(0)
    kept.socket.write(Buffer.from('alive', 'latin1'))
    expect((await kept.reader.readExactly(5, 10000)).toString()).toBe('alive')
    const dropped = proxy.drainBlocked()
    expect(
      dropped.map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual([
      {
        host: 'lan.test',
        port: 443,
        method: 'CONNECT',
        blocked: true,
        code: 'private',
        address: '10.0.0.5'
      }
    ])
    expect(dropped[0].code).toBe(new NetworkPolicy().checkAddress(PRIVATE, 443).code)
    kept.socket.destroy()
    cut.socket.destroy()
  })

  it('test_open_connections_are_rejudged_on_the_interval', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const verdict: Array<string | null> = [null]
    const policy = new NetworkPolicy({ externalCheck: () => verdict[0] })
    const factory = createProxyAdapterFactory(
      {
        resolve: seams.resolve,
        dial: seams.dial,
        recheck: (fn, ms) => {
          const timer = setInterval(fn, ms)
          return () => clearInterval(timer)
        }
      },
      { recheckIntervalMs: 50 }
    )
    const proxy = factory(policy)
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => 0 })
    const { reader, socket } = await openTunnel(proxy, 'public.test:443')
    expect((await reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    await new Promise((r) => setTimeout(r, 250))
    socket.write(Buffer.from('ok', 'latin1'))
    expect((await reader.readExactly(2, 10000)).toString()).toBe('ok')
    verdict[0] = 'network access denied'
    expect((await reader.readAll(2000)).toString()).toBe('')
    socket.destroy()
  })

  it('test_a_refused_dial_lingering_on_its_answer_is_not_rejudged', async () => {
    const refusedDial = [false]
    const seams = new Seams({}, {})
    const policy = new NetworkPolicy({ externalCheck: () => (refusedDial[0] ? 'gone' : null) })
    let active = 0
    const factory = createProxyAdapterFactory(
      {
        resolve: seams.resolve,
        dial: seams.dial,
        recheck: (fn, ms) => {
          active += 1
          const timer = setInterval(fn, ms)
          return () => {
            active -= 1
            clearInterval(timer)
          }
        }
      },
      { recheckIntervalMs: 60000 }
    )
    const proxy = factory(policy)
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => active })
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(get('http://nowhere.test/', 'nowhere.test'))
    const head = (await reader.readUntil(Buffer.from(CRLF + CRLF), 10000)).toString('latin1')
    expect(head).toContain(' 502 ')
    expect(active).toBe(0)
    const mark = proxy.mark()
    refusedDial[0] = true
    expect(await proxy.rejudge()).toBe(0)
    expect(proxy.since(mark)).toEqual([])
    socket.destroy()
  })

  it('test_a_check_that_raises_cuts_the_connection', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const broken = [false]
    const policy = new NetworkPolicy({
      externalCheck: () => {
        if (broken[0]) throw new Error('policy gone')
        return null
      }
    })
    const proxy = await makeProxy(seams, policy, { recheckIntervalMs: 60000 })
    const { reader, socket } = await openTunnel(proxy, 'public.test:443')
    expect((await reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    broken[0] = true
    expect(await proxy.rejudge()).toBe(1)
    expect((await reader.readAll(10000)).toString()).toBe('')
    socket.destroy()
  })

  it('test_the_watch_runs_only_while_connections_are_open', async () => {
    const upstream = await origin()
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    let active = 0
    const factory = createProxyAdapterFactory(
      {
        resolve: seams.resolve,
        dial: seams.dial,
        recheck: () => {
          active += 1
          return () => {
            active -= 1
          }
        }
      },
      { recheckIntervalMs: 20 }
    )
    const proxy = factory(new NetworkPolicy())
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => active })
    expect(active).toBe(0)
    expect(
      parseResponse(await exchange(proxy.port, get('http://public.test/', 'public.test'))).status
    ).toBe(200)
    for (let i = 0; i < 100 && active !== 0; i++) await new Promise((r) => setTimeout(r, 20))
    expect(active).toBe(0)
    expect(
      parseResponse(await exchange(proxy.port, get('http://public.test/', 'public.test'))).status
    ).toBe(200)
  })

  it('test_close_ends_the_watch', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    let active = 0
    const factory = createProxyAdapterFactory(
      {
        resolve: seams.resolve,
        dial: seams.dial,
        recheck: () => {
          active += 1
          return () => {
            active -= 1
          }
        }
      },
      { recheckIntervalMs: 60000 }
    )
    const proxy = factory(new NetworkPolicy())
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => active })
    const { reader, socket } = await openTunnel(proxy, 'public.test:443')
    expect((await reader.readExactly(9, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10)
    )
    expect(active).toBe(1)
    await proxy.close()
    expect(active).toBe(0)
    socket.destroy()
  })

  it('[D-no-policy-api] test_policy_attribute_is_read_only', async () => {
    const proxy = await makeProxy(new Seams({}, {}))
    expect('policy' in proxy).toBe(false)
    expect(Object.getOwnPropertyDescriptor(proxy, 'policy')).toBeUndefined()
    expect('setPolicy' in proxy).toBe(false)
    expect('set_policy' in proxy).toBe(false)
  })
  it('test_drop_connections_cuts_tunnels_and_keeps_listening', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const tunnels: Array<Awaited<ReturnType<typeof openTunnel>>> = []
    for (let i = 0; i < 2; i++) {
      const t = await openTunnel(proxy, 'public.test:443')
      expect((await t.reader.readExactly(9, 10000)).toString()).toBe(
        'greeting' + String.fromCharCode(10)
      )
      tunnels.push(t)
    }
    await proxy.dropConnections()
    for (const t of tunnels) {
      expect((await t.reader.readAll(10000)).toString()).toBe('')
      t.socket.destroy()
    }
    await withTimeout(upstream.closedByPeer, 10000)
    const again = await openTunnel(proxy, 'public.test:443')
    expect(again.head.toString('latin1').startsWith('HTTP/1.1 200')).toBe(true)
    again.socket.write(Buffer.from('again', 'latin1'))
    expect((await again.reader.readExactly(14, 10000)).toString()).toBe(
      'greeting' + String.fromCharCode(10) + 'again'
    )
    again.socket.destroy()
  })

  it('test_https_absolute_form_is_refused', async () => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('https://public.test/', 'public.test'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('scheme')
  })

  it.each([
    'garbage' + CRLF + CRLF,
    ['GET / HTTP/1.1', 'Host: public.test', '', ''].join(CRLF),
    ['GET /?next=http://public.test/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://public.test:0/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://public.test/ HTTP/2.0', '', ''].join(CRLF),
    ['G@T http://public.test/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://public.test/ HTTP/1.1', 'Bad Header: x', '', ''].join(CRLF),
    ['GET http://public.test/ HTTP/1.1', 'NoColon', '', ''].join(CRLF),
    ['GET http://public.test/ HTTP/1.1', 'A: b', ' folded', '', ''].join(CRLF),
    ['GET http://public.test/ HTTP/1.1', 'Content-Length: x', '', ''].join(CRLF),
    ['GET http://public.test/ HTTP/1.1', 'Content-Length: 1', 'Content-Length: 2', '', ''].join(
      CRLF
    ),
    [
      'GET http://public.test/ HTTP/1.1',
      'Content-Length: 1',
      'Transfer-Encoding: chunked',
      '',
      ''
    ].join(CRLF),
    ['GET http://public.test/ HTTP/1.1', 'Transfer-Encoding: gzip', '', ''].join(CRLF),
    ['GET http://exa mple.test/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://user:pw@public.test/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://[::1/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://public.test:99999/ HTTP/1.1', '', ''].join(CRLF),
    ['GET ftp://public.test:99999/ HTTP/1.1', '', ''].join(CRLF),
    ['GET http://u@public.test:abc/ HTTP/1.1', '', ''].join(CRLF),
    Buffer.from([0xff, 0xfe, 0x0d, 0x0a, 0x0d, 0x0a]).toString('latin1')
  ])('test_malformed_requests_get_400 %#', async (raw) => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams)
    const rawOut = await exchange(proxy.port, Buffer.from(raw, 'latin1'))
    const parsed = parseResponse(rawOut)
    expect(parsed.status).toBe(400)
    expect(parsed.headers['connection']).toBe('close')
    expect(seams.dialed).toEqual([])
  })
  it('test_unexpected_dialer_error_closes_the_connection', async () => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    let active = 0
    const factory = createProxyAdapterFactory({
      resolve: seams.resolve,
      dial: () => {
        throw new Error('dialer bug')
      },
      recheck: (fn, ms) => {
        active += 1
        const timer = setInterval(fn, ms)
        return () => {
          active -= 1
          clearInterval(timer)
        }
      }
    })
    const proxy = factory(new NetworkPolicy())
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => active })
    const raw = await exchange(proxy.port, get('http://public.test/', 'public.test'))
    const parsed = parseResponse(raw)
    expect(parsed.status).toBe(502)
    expect(parsed.headers[BLOCKED]).toBe('upstream')
    expect(parsed.body.toString('utf8')).toBe(
      'cannot connect to public.test:80' + String.fromCharCode(10)
    )
    expect(
      proxy.since(0).map((r) => ({
        host: r.host,
        port: r.port,
        method: r.method,
        blocked: r.blocked,
        code: r.code,
        address: r.address
      }))
    ).toEqual([
      {
        host: 'public.test',
        port: 80,
        method: 'GET',
        blocked: false,
        code: 'upstream',
        address: PUBLIC
      }
    ])
  })

  it('test_head_timeout_closes', async () => {
    const proxy = await makeProxy(new Seams({}, {}), new NetworkPolicy(), { headerTimeoutMs: 200 })
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    expect((await reader.readAll(10000)).length).toBe(0)
    socket.destroy()
  })
  it.each([
    ['chunked bad size', 'Transfer-Encoding: chunked' + CRLF + CRLF + 'zz' + CRLF, true],
    ['chunked short', 'Transfer-Encoding: chunked' + CRLF + CRLF + '5' + CRLF + 'helloXX', false],
    ['chunked long', 'Transfer-Encoding: chunked' + CRLF + CRLF + '0'.repeat(8192) + CRLF, false],
    ['content length short', 'Content-Length: 100' + CRLF + CRLF + 'only-ten-b', false]
  ])(
    'test_broken_request_bodies_close_without_response [D-no-host] %s',
    async (_label, body, twoSegments) => {
      const upstream = await origin(() => undefined)
      const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
      const proxy = await makeProxy(seams, new NetworkPolicy(), { maxHeaderBytes: 4096 })
      const raw = await exchange(
        proxy.port,
        Buffer.from('POST http://public.test/ HTTP/1.1' + CRLF + body, 'latin1')
      )
      const text = raw.toString('latin1')
      expect(
        text.startsWith('HTTP/1.1 400 Bad Request' + CRLF + 'Connection: close' + CRLF + 'Date: ')
      ).toBe(true)
      expect(text.split(CRLF)[2].startsWith('Date: ')).toBe(true)
      expect(text.includes(CRLF + CRLF + '0' + CRLF + CRLF)).toBe(true)
      if (twoSegments) {
        expect(text).toContain(
          'HTTP/1.1 400 Bad Request' +
            CRLF +
            'Content-Type: text/plain; charset=utf-8' +
            CRLF +
            'Content-Length: 25' +
            CRLF +
            'Connection: close' +
            CRLF +
            'X-KT-Browser-Blocked: malformed' +
            CRLF +
            CRLF +
            'the URL cannot be parsed' +
            String.fromCharCode(10)
        )
      }
      expect(seams.dialed).toEqual([])
      expect(upstream.connections).toBe(0)
      expect(proxy.since(0)).toEqual([])
    }
  )

  it('test_idle_tunnel_is_closed', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams, new NetworkPolicy(), { idleTimeoutMs: 300 })
    const { reader, socket } = await openTunnel(proxy, 'public.test:443')
    expect((await reader.readAll(10000)).toString()).toBe('greeting' + String.fromCharCode(10))
    socket.destroy()
  })

  it('test_active_tunnel_survives_idle_timeout_in_one_direction', async () => {
    const ticker: Handler = async (socket) => {
      for (let i = 0; i < 8; i++) {
        socket.write('.')
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    const upstream = await origin(ticker)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams, new NetworkPolicy(), { idleTimeoutMs: 350 })
    const { reader, socket } = await openTunnel(proxy, 'public.test:443')
    expect((await reader.readAll(10000)).toString()).toBe('.'.repeat(8))
    socket.destroy()
  })

  it('test_log_is_bounded', async () => {
    const proxy = await makeProxy(
      new Seams({}, {}),
      new NetworkPolicy({ blockHosts: ['*.test'] }),
      { logSize: 3 }
    )
    for (let i = 0; i < 5; i++)
      await exchange(proxy.port, get('http://h' + i + '.test/', 'h' + i + '.test'))
    expect(proxy.since(0).map((r) => r.host)).toEqual(['h2.test', 'h3.test', 'h4.test'])
    expect(proxy.drainBlocked().map((r) => r.host)).toEqual(['h2.test', 'h3.test', 'h4.test'])
  })
  it.each([
    ['chunked bad size', 'Transfer-Encoding: chunked' + CRLF + CRLF + 'zz' + CRLF, 'chunked'],
    ['content length short', 'Content-Length: 100' + CRLF + CRLF + 'only-ten-b', 'cl']
  ])(
    'test_broken_request_bodies_close_without_response [D-early-abort] %s',
    async (_label, body, kind) => {
      const capture: Handler = async (socket, server) => {
        const chunks: Buffer[] = []
        socket.on('data', (c: Buffer) => chunks.push(c))
        await new Promise<void>((resolve) => socket.once('end', () => resolve()))
        server.received.push(Buffer.concat(chunks))
      }
      const upstream = await origin(capture)
      const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
      const proxy = await makeProxy(seams, new NetworkPolicy(), { maxHeaderBytes: 4096 })
      const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
      await new Promise<void>((resolve) => socket.once('connect', resolve))
      const reader = new SocketReader(socket)
      socket.write(
        Buffer.from(
          'POST http://public.test/ HTTP/1.1' + CRLF + 'Host: public.test' + CRLF + body,
          'latin1'
        )
      )
      socket.end()
      expect((await reader.readAll(10000)).length).toBe(0)
      socket.destroy()
      await upstream.waitSocketsClosed(2000)
      expect(upstream.connections <= 1).toBe(true)
      for (const up of upstream.received) {
        const text = up.toString('latin1')
        expect(text).not.toContain('helloXX')
        if (kind === 'chunked') expect(text.endsWith('0' + CRLF + CRLF)).toBe(false)
        else {
          const idx2 = text.indexOf(CRLF + CRLF)
          const bodyBytes = idx2 >= 0 ? Buffer.byteLength(text.slice(idx2 + 4), 'latin1') : 0
          expect(bodyBytes).toBeLessThan(100)
        }
      }
    }
  )

  it('test_close_with_open_tunnels_leaves_nothing_behind', async () => {
    const upstream = await origin(tcpEcho)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    let active = 0
    const factory = createProxyAdapterFactory({
      resolve: seams.resolve,
      dial: seams.dial,
      recheck: (fn, ms) => {
        active += 1
        return () => {
          active -= 1
        }
      }
    })
    const proxy = factory(new NetworkPolicy())
    expect(() => proxy.port).toThrow('the proxy is not started')
    await proxy.start()
    let already = ''
    try {
      await proxy.start()
    } catch (error) {
      already = error instanceof Error ? error.message : String(error)
    }
    expect(already).toBe('the proxy was already started')
    proxies.push({ proxy, port: proxy.port, activeTicks: () => active })
    const port = proxy.port
    const clients: Array<Awaited<ReturnType<typeof openTunnel>>> = []
    for (let i = 0; i < 2; i++) {
      const t = await openTunnel(proxy, 'public.test:443')
      expect((await t.reader.readExactly(9, 10000)).toString()).toBe(
        'greeting' + String.fromCharCode(10)
      )
      clients.push(t)
    }
    const idle = netConnect({ host: '127.0.0.1', port, allowHalfOpen: true })
    await new Promise<void>((resolve) => idle.once('connect', resolve))
    const idleReader = new SocketReader(idle)
    const unaccepted = netConnect({ host: '127.0.0.1', port, allowHalfOpen: true })
    await new Promise<void>((resolve) => unaccepted.once('connect', resolve))
    const unacceptedReader = new SocketReader(unaccepted)
    await withTimeout(proxy.close(), 10000)
    await proxy.close()
    unaccepted.write(Buffer.from('CONNECT public.test:443 HTTP/1.1' + CRLF + CRLF, 'latin1'))
    expect((await unacceptedReader.readAll(10000)).length).toBe(0)
    for (const t of clients) {
      expect((await t.reader.readAll(10000)).length).toBe(0)
      t.socket.destroy()
    }
    expect((await idleReader.readAll(10000)).length).toBe(0)
    idle.destroy()
    unaccepted.destroy()
    await withTimeout(upstream.closedByPeer, 10000)
    expect(await refused(port)).toBe(true)
  })
  it('test_oversized_head_gets_431', async () => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams, new NetworkPolicy(), { maxHeaderBytes: 4096 })
    const parsed = parseResponse(
      await exchange(
        proxy.port,
        Buffer.concat([
          Buffer.from('GET http://public.test/ HTTP/1.1' + CRLF + 'X-Big: ', 'latin1'),
          Buffer.alloc(8000, 'a'),
          Buffer.from(CRLF + CRLF, 'latin1')
        ])
      )
    )
    expect(parsed.status).toBe(431)
    expect(parsed.headers[BLOCKED]).toBe('head_too_large')
    expect(parsed.body.toString('utf8')).toBe('request head too large' + String.fromCharCode(10))
    expect(proxy.since(0)).toEqual([])
    expect(seams.dialed).toEqual([])
  })

  it('own: B1 mode oversized head keeps old 431 response', async () => {
    const proxy = await startBrowserNetworkProxy({ maxHeaderBytes: 4096 })
    try {
      const raw = await exchange(
        proxy.port,
        Buffer.concat([
          Buffer.from('GET http://public.test/ HTTP/1.1' + CRLF + 'X-Big: ', 'latin1'),
          Buffer.alloc(8000, 'a'),
          Buffer.from(CRLF + CRLF, 'latin1')
        ])
      )
      const parsed = parseResponse(raw)
      expect(parsed.status).toBe(431)
      expect(parsed.headers[BLOCKED]).toBeUndefined()
      expect(parsed.body.toString('utf8')).toBe('Request headers too large.' + CRLF)
    } finally {
      await proxy.close()
    }
  })

  it('test_truncated_head_closes_quietly', async () => {
    const proxy = await makeProxy(new Seams({}, {}))
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(Buffer.from('GET http://public.test/ HTT', 'latin1'))
    socket.end()
    expect((await reader.readAll(10000)).length).toBe(0)
    expect(proxy.since(0)).toEqual([])
    socket.destroy()
  })

  it('own: KT mode bad request line still gets 400 malformed', async () => {
    const proxy = await makeProxy(new Seams({ 'public.test': [PUBLIC] }, {}))
    const parsed = parseResponse(
      await exchange(
        proxy.port,
        Buffer.from('G@T http://public.test/ HTTP/1.1' + CRLF + CRLF, 'latin1')
      )
    )
    expect(parsed.status).toBe(400)
    expect(parsed.headers[BLOCKED]).toBe('malformed')
    expect(parsed.body.toString('utf8')).toBe('the URL cannot be parsed' + String.fromCharCode(10))
  })

  it('own: incomplete body still closes without response', async () => {
    const upstream = await origin(() => undefined)
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams, new NetworkPolicy(), { maxHeaderBytes: 4096 })
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(
      Buffer.from(
        'POST http://public.test/ HTTP/1.1' +
          CRLF +
          'Host: public.test' +
          CRLF +
          'Content-Length: 100' +
          CRLF +
          CRLF +
          'only-ten-b',
        'latin1'
      )
    )
    socket.end()
    expect((await reader.readAll(10000)).length).toBe(0)
    socket.destroy()
  })

  it.each([false])('test_error_response_lingers_boundedly chatty=%s', async (chatty) => {
    const proxy = await makeProxy(
      new Seams({}, {}),
      new NetworkPolicy({ blockHosts: ['evil.test'] })
    )
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(get('http://evil.test/', 'evil.test'))
    if (chatty) socket.write(Buffer.alloc(100, 'x'))
    const data = await reader.readAll(10000)
    expect(parseResponse(data).status).toBe(403)
    socket.destroy()
  })
  it('[D-chatty-early] test_error_response_lingers_boundedly chatty=true', async () => {
    const proxy = await makeProxy(
      new Seams({}, {}),
      new NetworkPolicy({ blockHosts: ['evil.test'] })
    )
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(get('http://evil.test/', 'evil.test'))
    socket.write(Buffer.alloc(100, 'x'))
    expect((await reader.readAll(10000)).length).toBe(0)
    expect(socket.destroyed || socket.readableEnded).toBe(true)
    socket.destroy()
  })
  it('test_upstream_connect_failure_is_502', async () => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(parsed.status).toBe(502)
    expect(parsed.headers[BLOCKED]).toBe('upstream')
    expect(parsed.body.toString('utf8')).toBe(
      'cannot connect to public.test:80' + String.fromCharCode(10)
    )
    expect(seams.dialed).toEqual([[PUBLIC, 80]])
    expect(proxy.since(0).at(-1)).toMatchObject({ blocked: false, code: 'upstream' })
    expect(proxy.since(0).at(-1)?.code).toBe(parsed.headers[BLOCKED])
    expect(proxy.drainBlocked()).toEqual([])
  })

  it('test_resolve_failure_is_502', async () => {
    const names: Record<string, readonly string[]> = {}
    const seams = new Seams(names, {})
    const proxy = await makeProxy(seams)
    let parsed = parseResponse(
      await exchange(proxy.port, get('http://nowhere.test/', 'nowhere.test'))
    )
    expect(parsed.status).toBe(502)
    expect(parsed.headers[BLOCKED]).toBe('resolve_failed')
    expect(parsed.body.toString('utf8')).toBe(
      'cannot resolve nowhere.test' + String.fromCharCode(10)
    )
    expect(proxy.since(0).at(-1)?.code).toBe(parsed.headers[BLOCKED])
    names['empty.test'] = []
    parsed = parseResponse(await exchange(proxy.port, get('http://empty.test/', 'empty.test')))
    expect(parsed.status).toBe(502)
    expect(parsed.headers[BLOCKED]).toBe('resolve_failed')
    expect(parsed.body.toString('utf8')).toBe('cannot resolve empty.test' + String.fromCharCode(10))
    expect(proxy.since(0).at(-1)?.code).toBe(parsed.headers[BLOCKED])
  })

  it('own: CONNECT resolve_failed and connect_failed use KT replies', async () => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    const proxy = await makeProxy(seams)
    const r1 = await openTunnel(proxy, 'nowhere.test:443')
    r1.socket.end()
    const b1 = (await r1.reader.readAll(10000)).toString('utf8')
    expect(r1.head.toString('latin1')).toContain(' 502 ')
    expect(r1.head.toString('latin1').toLowerCase()).toContain(
      'x-kt-browser-blocked: resolve_failed'
    )
    expect(b1).toBe('cannot resolve nowhere.test' + String.fromCharCode(10))
    r1.socket.destroy()
    const r2 = await openTunnel(proxy, 'public.test:443')
    r2.socket.end()
    const b2 = (await r2.reader.readAll(10000)).toString('utf8')
    expect(r2.head.toString('latin1')).toContain(' 502 ')
    expect(r2.head.toString('latin1').toLowerCase()).toContain('x-kt-browser-blocked: upstream')
    expect(b2).toBe('cannot connect to public.test:443' + String.fromCharCode(10))
    expect(proxy.since(0).at(-1)?.code).toBe('upstream')
    r2.socket.destroy()
  })

  it('own: invalid describeFailure falls back to Bad gateway', async () => {
    const raw = await (async () => {
      const proxy = await startBrowserNetworkProxy({
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        dial: () => {
          throw new Error('refused')
        },
        describeFailure: () => ({ status: 503, code: 'bad', text: 'bad' })
      })
      try {
        return await exchange(proxy.port, get('http://public.test/', 'public.test'))
      } finally {
        await proxy.close()
      }
    })()
    const parsed = parseResponse(raw)
    expect(parsed.status).toBe(502)
    expect(parsed.headers[BLOCKED]).toBeUndefined()
    expect(parsed.body.toString('utf8')).toBe('Bad gateway.' + String.fromCharCode(10))
  })

  it('own: [D-hook-timeout] hook timeout keeps Bad gateway without record', async () => {
    const events: unknown[] = []
    const proxy = await startBrowserNetworkProxy({
      judgeUrl: () => new Promise(() => undefined),
      describeFailure: (kind, info) => ({
        status: kind === 'head-too-large' ? 431 : 502,
        code: 'resolve_failed',
        text: 'cannot resolve ' + info.host
      }),
      connectTimeoutMs: 50,
      event: (e) => events.push(e)
    })
    try {
      const parsed = parseResponse(
        await exchange(proxy.port, get('http://public.test/', 'public.test'))
      )
      expect(parsed.status).toBe(502)
      expect(parsed.headers[BLOCKED]).toBeUndefined()
      expect(parsed.body.toString('utf8')).toBe('Bad gateway.' + String.fromCharCode(10))
      expect(
        events.filter(
          (e) => typeof e === 'object' && e !== null && 'kind' in e && e.kind === 'decision'
        )
      ).toEqual([])
    } finally {
      await proxy.close()
    }
  })

  it('own: connect timeout path replies connect-failed and record code matches', async () => {
    const seams = new Seams({ 'public.test': [PUBLIC] }, {})
    let active = 0
    const factory = createProxyAdapterFactory(
      {
        resolve: async () => [{ address: PUBLIC, family: 4 }],
        dial: () => new Socket(),
        recheck: (fn, ms) => {
          active += 1
          return () => {
            active -= 1
          }
        }
      },
      { connectTimeoutMs: 50 }
    )
    const proxy = factory(new NetworkPolicy())
    await proxy.start()
    proxies.push({ proxy, port: proxy.port, activeTicks: () => active })
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(parsed.status).toBe(502)
    expect(parsed.headers[BLOCKED]).toBe('upstream')
    expect(parsed.body.toString('utf8')).toBe(
      'cannot connect to public.test:80' + String.fromCharCode(10)
    )
    expect(proxy.since(0).at(-1)?.code).toBe(parsed.headers[BLOCKED])
  })
  it('own: busy resolve is recorded and replied resolve_failed', async () => {
    const d1 = deferred<readonly { address: string; family: 4 }[]>()
    const d2 = deferred<readonly { address: string; family: 4 }[]>()
    let calls = 0
    const events: unknown[] = []
    const proxy = await startBrowserNetworkProxy({
      maxConnections: 2,
      resolve: () => {
        calls += 1
        if (calls === 1) return d1.promise
        if (calls === 2) return d2.promise
        return Promise.resolve([])
      },
      dial: () => {
        throw new Error('should not dial')
      },
      describeFailure: (kind, info) => {
        if (kind === 'head-too-large')
          return { status: 431, code: 'head_too_large', text: 'request head too large' }
        if (kind === 'resolve-failed')
          return { status: 502, code: 'resolve_failed', text: 'cannot resolve ' + info.host }
        if (kind === 'connect-failed')
          return {
            status: 502,
            code: 'upstream',
            text: 'cannot connect to ' + info.host + ':' + info.port
          }
        return { status: 502, code: 'upstream', text: 'the upstream response head is too large' }
      },
      event: (e) => events.push(e)
    })
    try {
      const open = async (target: string) => {
        const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
        await new Promise<void>((resolve) => socket.once('connect', resolve))
        socket.write(
          Buffer.from(
            'CONNECT ' + target + ':443 HTTP/1.1' + CRLF + 'Host: ' + target + ':443' + CRLF + CRLF,
            'latin1'
          )
        )
        return socket
      }
      const a = await open('a.test')
      for (let i = 0; i < 100 && calls < 1; i++) await new Promise((r) => setTimeout(r, 10))
      const b = await open('b.test')
      for (let i = 0; i < 100 && calls < 2; i++) await new Promise((r) => setTimeout(r, 10))
      a.destroy()
      b.destroy()
      await new Promise((r) => setTimeout(r, 30))
      const c = await open('c.test')
      const reader = new SocketReader(c)
      const raw = (await reader.readAll(10000)).toString('latin1')
      c.destroy()
      expect(raw).toContain('HTTP/1.1 502')
      expect(raw.toLowerCase()).toContain('x-kt-browser-blocked: resolve_failed')
      expect(raw).toContain('cannot resolve c.test' + String.fromCharCode(10))
      const decisions = events.filter(
        (e): e is { kind: string; host: string; code: string } =>
          typeof e === 'object' &&
          e !== null &&
          'kind' in e &&
          e.kind === 'decision' &&
          'host' in e &&
          e.host === 'c.test'
      )
      expect(decisions.length).toBeGreaterThan(0)
      expect(decisions[0].code).toBe('resolve_failed')
    } finally {
      await proxy.close()
    }
  })
  it('test_upstream_cannot_forge_the_blocked_header', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      const body = 'fake'
      socket.write(
        Buffer.from(
          'HTTP/1.1 403 Forbidden' +
            CRLF +
            'X-KT-Browser-Blocked: loopback' +
            CRLF +
            'x-kt-browser-blocked: twice' +
            CRLF +
            'X-Other: kept' +
            CRLF +
            'Content-Length: ' +
            Buffer.byteLength(body) +
            CRLF +
            CRLF +
            body,
          'latin1'
        )
      )
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.body.toString('utf8')).toBe('fake')
    expect(parsed.headers[BLOCKED]).toBeUndefined()
    expect(parsed.headers['x-other']).toBe('kept')
    expect(proxy.drainBlocked()).toEqual([])
  })

  it('own: KT upstream response head 32KiB is accepted', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.from(
          'HTTP/1.1 200 OK' +
            CRLF +
            'X-Big: ' +
            'a'.repeat(32768) +
            CRLF +
            'Content-Length: 2' +
            CRLF +
            CRLF +
            'ok',
          'latin1'
        )
      )
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const parsed = parseResponse(
      await exchange(proxy.port, get('http://public.test/', 'public.test'))
    )
    expect(parsed.status).toBe(200)
    expect(parsed.body.toString('utf8')).toBe('ok')
  })

  it('own: KT upstream response head 70KiB gets 502 upstream and recorded:false event', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.from(
          'HTTP/1.1 200 OK' +
            CRLF +
            'X-Big: ' +
            'a'.repeat(70000) +
            CRLF +
            'Content-Length: 2' +
            CRLF +
            CRLF +
            'ok',
          'latin1'
        )
      )
    })
    const events: unknown[] = []
    const proxy = await startBrowserNetworkProxy({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: () => netConnect({ host: '127.0.0.1', port: upstream.port }),
      describeFailure: (kind, info) => {
        if (kind === 'head-too-large')
          return { status: 431, code: 'head_too_large', text: 'request head too large' }
        if (kind === 'resolve-failed')
          return { status: 502, code: 'resolve_failed', text: 'cannot resolve ' + info.host }
        if (kind === 'connect-failed')
          return {
            status: 502,
            code: 'upstream',
            text: 'cannot connect to ' + info.host + ':' + info.port
          }
        return { status: 502, code: 'upstream', text: 'the upstream response head is too large' }
      },
      event: (e) => events.push(e)
    })
    try {
      const parsed = parseResponse(
        await exchange(proxy.port, get('http://public.test/', 'public.test'))
      )
      expect(parsed.status).toBe(502)
      expect(parsed.headers[BLOCKED]).toBe('upstream')
      expect(parsed.body.toString('utf8')).toBe(
        'the upstream response head is too large' + String.fromCharCode(10)
      )
      const decision = events.find(
        (
          e
        ): e is {
          kind: string
          phase: string
          allowed: boolean
          code: string
          recorded: boolean
        } =>
          typeof e === 'object' &&
          e !== null &&
          'kind' in e &&
          e.kind === 'decision' &&
          'phase' in e &&
          e.phase === 'upstream'
      )
      expect(decision).toMatchObject({
        kind: 'decision',
        phase: 'upstream',
        allowed: false,
        code: 'upstream',
        recorded: false
      })
    } finally {
      await proxy.close()
    }
  })

  it('own: B1 mode 20KiB upstream head keeps Bad gateway behavior', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.from(
          'HTTP/1.1 200 OK' +
            CRLF +
            'X-Big: ' +
            'a'.repeat(20480) +
            CRLF +
            'Content-Length: 2' +
            CRLF +
            CRLF +
            'ok',
          'latin1'
        )
      )
    })
    const proxy = await startBrowserNetworkProxy({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: () => netConnect({ host: '127.0.0.1', port: upstream.port })
    })
    try {
      const parsed = parseResponse(
        await exchange(proxy.port, get('http://public.test/', 'public.test'))
      )
      expect(parsed.status).toBe(502)
      expect(parsed.headers[BLOCKED]).toBeUndefined()
      expect(parsed.body.toString('utf8')).toBe('Bad gateway.' + String.fromCharCode(10))
    } finally {
      await proxy.close()
    }
  })

  it('own: KT Upgrade reply strips forged blocked header', async () => {
    const upstream = await origin(async (socket) => {
      await readRequest(socket)
      socket.write(
        Buffer.from(
          'HTTP/1.1 101 Switching Protocols' +
            CRLF +
            'Upgrade: test' +
            CRLF +
            'Connection: Upgrade' +
            CRLF +
            'X-KT-Browser-Blocked: forged' +
            CRLF +
            'X-Other: kept' +
            CRLF +
            CRLF,
          'latin1'
        )
      )
    })
    const seams = new Seams({ 'public.test': [PUBLIC] }, { [PUBLIC]: upstream.port })
    const proxy = await makeProxy(seams)
    const socket = netConnect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true })
    await new Promise<void>((resolve) => socket.once('connect', resolve))
    const reader = new SocketReader(socket)
    socket.write(
      Buffer.from(
        'GET http://public.test/ HTTP/1.1' +
          CRLF +
          'Host: public.test' +
          CRLF +
          'Connection: Upgrade' +
          CRLF +
          'Upgrade: test' +
          CRLF +
          CRLF,
        'latin1'
      )
    )
    const head = (await reader.readUntil(Buffer.from(CRLF + CRLF), 10000)).toString('latin1')
    expect(head).toContain(' 101 ')
    expect(head).toContain('X-Other: kept')
    expect(head.toLowerCase()).not.toContain('x-kt-browser-blocked')
    socket.destroy()
  })
  it('test_mark_and_since_return_only_later_decisions', async () => {
    const proxy = await makeProxy(
      new Seams({}, {}),
      new NetworkPolicy({ blockHosts: ['*.test'] }),
      { logSize: 3 }
    )
    await exchange(proxy.port, get('http://early.test/', 'early.test'))
    const mark = proxy.mark()
    expect(proxy.since(mark)).toEqual([])
    for (let index = 0; index < 2; index++)
      await exchange(proxy.port, get('http://h' + index + '.test/', 'h' + index + '.test'))
    expect(proxy.since(mark).map((r) => r.host)).toEqual(['h0.test', 'h1.test'])
    for (let index = 2; index < 5; index++)
      await exchange(proxy.port, get('http://h' + index + '.test/', 'h' + index + '.test'))
    expect(proxy.since(mark).map((r) => r.host)).toEqual(['h2.test', 'h3.test', 'h4.test'])
    expect(proxy.since(proxy.mark())).toEqual([])
  })

  it('test_ip_block_pattern_refuses_any_name_resolving_to_it', async () => {
    const upstream = await origin()
    const seams = new Seams(
      { 'localhost.test': [PUBLIC], 'other.test': [PUBLIC] },
      { [PUBLIC]: upstream.port }
    )
    const policy = new NetworkPolicy({ blockHosts: [PUBLIC + ':8001'] })
    const proxy = await makeProxy(seams, policy)
    let parsed = parseResponse(
      await exchange(proxy.port, get('http://localhost.test:8001/', 'localhost.test:8001'))
    )
    expect(parsed.status).toBe(403)
    expect(parsed.headers[BLOCKED]).toBe('blocked_host')
    expect(seams.dialed).toEqual([])
    parsed = parseResponse(
      await exchange(proxy.port, get('http://other.test:8002/', 'other.test:8002'))
    )
    expect(parsed.status).toBe(200)
    expect(proxy.since(0).map((r) => [r.host, r.port, r.blocked, r.code])).toEqual([
      ['localhost.test', 8001, true, 'blocked_host'],
      ['other.test', 8002, false, 'ok']
    ])
  })

  it('test_ip_block_pattern_refuses_any_name_resolving_to_it [D-allow-loopback]', async () => {
    const upstream = await origin()
    const seams = new Seams(
      { 'localhost.test': ['127.0.0.1'], 'other.test': ['127.0.0.1'] },
      { '127.0.0.1': upstream.port }
    )
    const policy = new NetworkPolicy({ blockHosts: ['127.0.0.1:8001'], allowLoopback: true })
    const proxy = await makeProxy(seams, policy)
    const first = parseResponse(
      await exchange(proxy.port, get('http://localhost.test:8001/', 'localhost.test:8001'))
    )
    const second = parseResponse(
      await exchange(proxy.port, get('http://other.test:8002/', 'other.test:8002'))
    )
    expect(first.status).toBe(403)
    expect(first.headers[BLOCKED]).toBe('blocked_host')
    expect(first.body.toString('utf8')).toBe(
      'Blocked by the browser network policy: address 127.0.0.1 is in block_hosts (127.0.0.1:8001)' +
        String.fromCharCode(10)
    )
    expect(second.status).toBe(403)
    expect(second.headers[BLOCKED]).toBe('loopback')
    expect(second.body.toString('utf8')).toBe(
      'Blocked by the browser network policy: address 127.0.0.1 is loopback (set allow_loopback to permit)' +
        String.fromCharCode(10)
    )
    expect(proxy.since(0).map((r) => [r.host, r.port, r.blocked, r.code, r.address])).toEqual([
      ['localhost.test', 8001, true, 'blocked_host', '127.0.0.1'],
      ['other.test', 8002, true, 'loopback', '127.0.0.1']
    ])
    expect(seams.dialed).toEqual([])
  })
})
