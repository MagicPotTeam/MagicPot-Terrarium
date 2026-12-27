import http from 'node:http'
import net from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LlmKeyRelayRefusal,
  startLlmKeyRelay,
  type LlmKeyRelay,
  type LlmKeyRelayRefusalReason
} from './llmKeyRelay'

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
type Answer = (seen: Seen, response: http.ServerResponse) => void

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// Ports that `fetch` refuses, which this computer does hand out: a server of a test must not get one.
const REFUSED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080
])
const listen = async (server: http.Server): Promise<number> => {
  for (;;) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no address')
    if (!REFUSED_PORTS.has(address.port)) return address.port
    await new Promise((resolve) => server.close(resolve))
  }
}

const upstream = async (
  answer: Answer = (_seen, response) => response.end('{"ok":true}')
): Promise<{ url: string; seen: Seen[] }> => {
  const seen: Seen[] = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      const one = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body
      }
      seen.push(one)
      answer(one, response)
    })
  })
  const port = await listen(server)
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      })
  )
  return { url: `http://127.0.0.1:${port}/v1`, seen }
}

const relay = async (
  options: Partial<Parameters<typeof startLlmKeyRelay>[0]> = {}
): Promise<LlmKeyRelay> => {
  const started = await startLlmKeyRelay({ fetch, ...options })
  cleanups.push(() => started.close())
  return started
}

/** A relay with one model registered for one task. */
const ready = async (answer?: Answer, options: Parameters<typeof relay>[0] = {}) => {
  const model = await upstream(answer)
  const started = await relay(options)
  const grant = started.grant({ baseUrl: model.url, apiKey: KEY, lifetime: 'task' })
  const { port, pathname } = new URL(grant.baseUrl)
  return { model, started, grant, port: Number(port), path: `${pathname}/` }
}

type Sent = {
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

// Not `fetch`, which adds headers of a browser and keeps its own Host.
const open = (port: number, { path, method = 'POST', headers = {}, body }: Sent) =>
  new Promise<{ request: http.ClientRequest; response: http.IncomingMessage }>(
    (resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers, agent: false },
        (response) => resolve({ request, response })
      )
      request.on('error', reject)
      request.end(body)
    }
  )

const send = async (port: number, sent: Sent): Promise<{ status: number; text: string }> => {
  const { response } = await open(port, sent)
  let text = ''
  response.setEncoding('utf8')
  for await (const chunk of response) text += chunk
  return { status: response.statusCode ?? 0, text }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

/** A call as the node in ComfyUI makes it. */
const call = (f: Awaited<ReturnType<typeof ready>>, more: Partial<Sent> = {}) =>
  send(f.port, {
    path: `${f.path}chat/completions`,
    headers: bearer(f.grant.token),
    body: '{"model":"m"}',
    ...more
  })

describe('the relay that keeps model keys out of workflows', () => {
  it('gives an address on this computer and a passphrase, neither holding the key', async () => {
    const { grant } = await ready()
    expect(grant.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}\/v1$/)
    expect(grant.token).toMatch(/^mp-relay-[\w-]{32}$/)
    expect(JSON.stringify(grant)).not.toContain(KEY)
  })

  it('listens on 127.0.0.1 alone', async () => {
    const { port } = await ready()
    // Another address of this computer: answered only by a server that listens on all of them.
    const reached = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.2', port })
      socket.on('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.on('error', () => resolve(false))
    })
    expect(reached).toBe(false)
  })

  it.each([
    ['authorization', (token: string) => `Bearer ${token}`, `Bearer ${KEY}`],
    ['x-api-key', (token: string) => token, KEY],
    ['api-key', (token: string) => token, KEY],
    ['x-goog-api-key', (token: string) => token, KEY]
  ])('puts the key back where %s carries the passphrase', async (name, carry, expected) => {
    const f = await ready()
    const reply = await call(f, { headers: { [name]: carry(f.grant.token) } })
    expect([reply.status, reply.text]).toEqual([200, '{"ok":true}'])
    expect(f.model.seen.map((one) => [one.url, one.headers[name], one.body])).toEqual([
      ['/v1/chat/completions', expected, '{"model":"m"}']
    ])
    expect(JSON.stringify(f.model.seen)).not.toContain(f.grant.token)
  })

  it('puts the key back in ?key=, and takes a GET', async () => {
    const f = await ready()
    const reply = await send(f.port, {
      method: 'GET',
      path: `${f.path}models?key=${f.grant.token}&alt=sse`
    })
    expect(reply.status).toBe(200)
    expect(f.model.seen.map((one) => [one.method, one.url])).toEqual([
      ['GET', `/v1/models?key=${KEY}&alt=sse`]
    ])
  })

  it('takes nothing without the passphrase of that address', async () => {
    const f = await ready()
    const other = f.started.grant({
      baseUrl: f.model.url,
      apiKey: `${KEY}-other`,
      lifetime: 'task'
    })
    const refused: Array<Record<string, string>> = [
      {},
      bearer('mp-relay-wrong'),
      bearer(KEY),
      bearer(other.token),
      { cookie: f.grant.token }
    ]
    for (const headers of refused) expect((await call(f, { headers })).status).toBe(401)
    const wrong = { path: `${f.path}chat/completions?key=wrong`, headers: {} }
    expect((await call(f, wrong)).status).toBe(401)
    const unknown = { path: `/r/${'0'.repeat(32)}/chat/completions` }
    expect((await call(f, unknown)).status).toBe(401)
    expect(f.model.seen).toEqual([])
  })

  it.each([
    ['Origin', { origin: 'http://127.0.0.1:8188' }],
    ['an Origin of null', { origin: 'null' }],
    ['Sec-Fetch-Mode', { 'sec-fetch-mode': 'cors' }],
    ['Sec-Fetch-Site', { 'sec-fetch-site': 'same-origin' }],
    ['another Sec-Fetch header', { 'sec-fetch-anything': '1' }]
  ])('refuses a call of a web page, told by %s', async (_name, more) => {
    const f = await ready()
    const headers: Record<string, string> = { ...bearer(f.grant.token), ...more }
    expect((await call(f, { headers })).status).toBe(403)
    expect(f.model.seen).toEqual([])
  })

  it.each(['localhost', 'evil.example', '127.0.0.1', '127.0.0.1:1'])(
    'refuses a Host of %s',
    async (name) => {
      const f = await ready()
      const headers = { ...bearer(f.grant.token), host: name }
      expect((await call(f, { headers })).status).toBe(403)
      expect(f.model.seen).toEqual([])
    }
  )

  it('relays reading and sending only', async () => {
    const f = await ready()
    for (const method of ['DELETE', 'PUT', 'PATCH', 'OPTIONS'])
      expect((await call(f, { method, body: undefined })).status).toBe(405)
    expect(f.model.seen).toEqual([])
  })

  it.each([
    '../admin',
    '../../x',
    '%2e%2e/admin',
    '.%2E/admin',
    '%2e%2e%2fadmin',
    '..%5cadmin',
    '..\\admin',
    '%252e%252e%252fadmin',
    'a/./b',
    'a%00',
    'a%09b',
    'a%0ab',
    'a%0d%0aHost:x',
    '..%20',
    'a%20b',
    '%250a',
    'a%c2%a0',
    '..;/admin',
    'http://evil.example/x',
    'http%3a%2f%2fevil.example/x',
    '%zz'
  ])('does not leave the model’s address by %s', async (rest) => {
    const f = await ready()
    expect((await call(f, { path: `${f.path}${rest}` })).status).toBe(404)
    expect(f.model.seen).toEqual([])
  })

  it('goes to no other server, however the request line names one', async () => {
    const other = await upstream()
    const host = new URL(other.url).host
    const f = await ready()
    expect((await call(f, { path: `${other.url}/chat/completions` })).status).toBe(401)
    for (const rest of [`/${host}/x`, `\\${host}\\x`, `%2f${host}/x`])
      expect((await call(f, { path: `${f.path}${rest}` })).status).toBe(200)
    expect(other.seen).toEqual([])
    expect(f.model.seen.map((one) => one.url)).toEqual([
      `/v1/${host}/x`,
      `/v1/${host}/x`,
      `/v1/%2f${host}/x`
    ])
  })

  it.each([
    ['/v1', '', '/chat/completions', '/v1/chat/completions'],
    ['/v1', '', '', '/v1'],
    ['/v1', '', '?alt=sse', '/v1?alt=sse'],
    ['/v1/', '/', 'chat/completions', '/v1/chat/completions'],
    ['/v1/', '/', '', '/v1/'],
    ['/v1/', '/', '/chat/completions', '/v1/chat/completions'],
    ['/v1', '', '//chat/completions', '/v1/chat/completions'],
    ['/v1/chat/completions', '', '', '/v1/chat/completions'],
    ['', '', '/chat', '/chat']
  ])(
    'stands for %j with what ends in %j, so that adding %j reaches %s',
    async (path, slash, added, reached) => {
      const model = await upstream()
      const origin = new URL(model.url).origin
      const started = await relay()
      const grant = started.grant({ baseUrl: origin + path, apiKey: KEY, lifetime: 'task' })
      expect(grant.baseUrl.endsWith('/') ? '/' : '').toBe(slash)
      const url = new URL(grant.baseUrl)
      // As a node puts them together: by writing one after the other.
      const sent = { path: url.pathname + added, headers: bearer(grant.token) }
      expect((await send(Number(url.port), sent)).status).toBe(200)
      expect(model.seen.map((one) => one.url)).toEqual([reached])
    }
  )

  it('passes on only what carried the passphrase, and no key that came along', async () => {
    const f = await ready()
    const headers = {
      'x-api-key': f.grant.token,
      authorization: 'Bearer someone-elses-key',
      'api-key': 'another',
      'x-goog-api-key': 'and-another'
    }
    const path = `${f.path}x?key=a-third&alt=sse`
    expect((await call(f, { headers, path })).status).toBe(200)
    const [seen] = f.model.seen
    expect(seen?.url).toBe('/v1/x?alt=sse')
    expect([seen?.headers['x-api-key'], seen?.headers.authorization]).toEqual([KEY, undefined])
    expect(JSON.stringify(seen?.headers)).not.toMatch(/another|someone/)
    const second = { path: `${f.path}x?key=${f.grant.token}&key=b`, headers: {} }
    expect((await call(f, second)).status).toBe(200)
    expect(f.model.seen[1]?.url).toBe(`/v1/x?key=${KEY}`)
  })

  it('follows no redirect', async () => {
    const other = await upstream()
    const f = await ready((_seen, response) => {
      response.writeHead(307, { location: `${other.url}/chat/completions` })
      response.end()
    })
    const reply = await call(f)
    expect([reply.status, reply.text]).toEqual([
      502,
      '{"error":{"message":"The model answered with a redirect, which is not followed."}}'
    ])
    expect(other.seen).toEqual([])
  })

  it.each([200, 401])('takes the key out of an answer of status %d', async (status) => {
    const f = await ready((_seen, response) => {
      response.writeHead(status, { 'content-type': `text/plain; note=${KEY}` })
      response.end(`Incorrect key: ${KEY}. Again: ${KEY}`)
    })
    const { response } = await open(f.port, {
      path: `${f.path}chat/completions`,
      headers: bearer(f.grant.token)
    })
    let text = ''
    for await (const chunk of response) text += chunk
    expect([response.statusCode, text]).toEqual([
      status,
      'Incorrect key: [REDACTED]. Again: [REDACTED]'
    ])
    expect(response.headers['content-type']).toBe('text/plain; note=[REDACTED]')
  })

  it('takes the key out where it is cut across two pieces', async () => {
    const f = await ready((_seen, response) => {
      response.write(`data: ${KEY.slice(0, 9)}`)
      setTimeout(() => response.end(`${KEY.slice(9)} and sk-fa`), 50)
    })
    expect((await call(f)).text).toBe('data: [REDACTED] and sk-fa')
  })

  // Such a key is found again in what is put in its place.
  it.each(['REDACTED', 'EDACTED]', '[REDACTE'])(
    'is done with an answer that holds the key %s',
    async (key) => {
      const model = await upstream((_seen, response) => response.end(`a ${key} and ${key} b`))
      const started = await relay()
      const grant = started.grant({ baseUrl: model.url, apiKey: key, lifetime: 'task' })
      const { port, pathname } = new URL(grant.baseUrl)
      const sent = { path: `${pathname}/x`, headers: bearer(grant.token) }
      expect((await send(Number(port), sent)).text).toBe('a [REDACTED] and [REDACTED] b')
    }
  )

  const slashed = 'fake/key&<part>+0123456789'
  it.each([
    ['JSON with an escaped slash', slashed.replaceAll('/', '\\/')],
    ['JSON made safe for a web page', 'fake/key\\u0026\\u003cpart\\u003e+0123456789'],
    ['the same in capitals', 'fake/key\\u0026\\u003Cpart\\u003E+0123456789'],
    ['both ways at once', 'fake\\/key\\u0026\\u003cpart\\u003e+0123456789'],
    ['an address', encodeURIComponent(slashed)],
    ['an address in small letters', 'fake%2fkey%26%3cpart%3e%2b0123456789']
  ])('takes out a key written as %s, also across two pieces', async (_name, written) => {
    for (const cut of [undefined, 7, written.length - 2]) {
      const model = await upstream((_seen, response) => {
        if (cut === undefined) return void response.end(`[${written}]`)
        response.write(`[${written.slice(0, cut)}`)
        setTimeout(() => response.end(`${written.slice(cut)}]`), 30)
      })
      const started = await relay()
      const grant = started.grant({ baseUrl: model.url, apiKey: slashed, lifetime: 'task' })
      const { port, pathname } = new URL(grant.baseUrl)
      const sent = { path: `${pathname}/x`, headers: bearer(grant.token) }
      expect((await send(Number(port), sent)).text).toBe('[[REDACTED]]')
    }
  })

  it('asks the model without any cookie of its own', async () => {
    const asked: unknown[] = []
    const f = await ready(undefined, {
      fetch: async (address, init) => {
        asked.push([init?.credentials, init?.redirect])
        return fetch(address, init)
      }
    })
    expect((await call(f)).status).toBe(200)
    expect(asked).toEqual([['omit', 'manual']])
  })

  it('says of a redirect that Electron refused to follow that it was one', async () => {
    const f = await ready(undefined, {
      fetch: async () => {
        throw new Error('Redirect was cancelled')
      }
    })
    expect((await call(f)).text).toContain('redirect, which is not followed')
  })

  // Node's own `fetch` keeps no answers and undoes what it asks for itself, so neither shows in
  // what a model gets here. Electron's does both: what it is told is what counts.
  it('has no answer kept, and asks for no compression of its own', async () => {
    const asked: unknown[] = []
    const f = await ready(undefined, {
      fetch: async (address, init) => {
        asked.push([init?.method, init?.cache, new Headers(init?.headers).has('accept-encoding')])
        return fetch(address, init)
      }
    })
    const headers = { ...bearer(f.grant.token), 'accept-encoding': 'identity' }
    expect((await call(f, { headers })).status).toBe(200)
    expect((await call(f, { headers, method: 'GET', body: undefined })).status).toBe(200)
    expect(asked).toEqual([
      ['POST', 'no-store', false],
      ['GET', 'no-store', false]
    ])
  })

  /** A model whose answer says `coding`, and arrives here as the text given. */
  const coded = async (coding: string, text: string, header = 'content-encoding') => {
    const signals: AbortSignal[] = []
    const f = await ready(undefined, {
      fetch: async (_address, init) => {
        if (init?.signal) signals.push(init.signal)
        return new Response(text, {
          headers: {
            'content-type': 'text/plain',
            [header]: coding,
            'content-length': '7'
          }
        })
      }
    })
    const { response } = await open(f.port, {
      path: `${f.path}chat/completions`,
      headers: bearer(f.grant.token),
      body: '{}'
    })
    let body = ''
    response.setEncoding('utf8')
    for await (const chunk of response) body += chunk
    return { status: response.statusCode, headers: response.headers, body, signals }
  }

  it.each([
    'compress',
    'snappy',
    'gzip, compress',
    'compress, gzip',
    // Electron undoes none of a list with `identity` in it.
    'identity, gzip',
    'gzip, identity',
    'gzip,',
    'none, gzip',
    'utf-8, gzip',
    'none, none',
    // A blank that HTTP does not count as one: Electron takes this for a coding it does not know.
    'gzip\u00a0'
  ])('passes on nothing of an answer whose compression is "%s"', async (coding) => {
    const reply = await coded(coding, `bytes that hold ${KEY}`)
    expect([reply.status, JSON.parse(reply.body).error.message]).toEqual([
      502,
      'The model answered in a compression that MagicPot cannot read, so its answer is not passed on.'
    ])
    expect(reply.body).not.toContain('bytes that hold')
    expect(reply.signals.map((signal) => signal.aborted)).toEqual([true])
  })

  it.each([
    'gzip',
    'x-gzip',
    'deflate',
    'br',
    'zstd',
    'identity',
    'GZIP',
    'gzip, br',
    'gzip ,\tbr'
  ])(
    'passes on an answer that was in "%s", without saying so or how long it was',
    async (coding) => {
      const reply = await coded(coding, `the key is ${KEY}`)
      expect([reply.status, reply.body]).toEqual([200, 'the key is [REDACTED]'])
      expect(reply.headers['content-encoding']).toBeUndefined()
      expect(reply.headers['content-length']).toBeUndefined()
    }
  )

  it.each(['', 'none', 'utf-8', 'UTF8'])(
    'takes "%s", written for no compression, as none',
    async (coding) => {
      const reply = await coded(coding, `the key is ${KEY}`)
      expect([reply.status, reply.body]).toEqual([200, 'the key is [REDACTED]'])
      expect(reply.headers['content-encoding']).toBeUndefined()
    }
  )

  it.each(['gzip, chunked', 'compress', 'gzip'])(
    'passes on nothing of an answer that was transferred as "%s"',
    async (transfer) => {
      const reply = await coded(transfer, `bytes that hold ${KEY}`, 'transfer-encoding')
      expect(reply.status).toBe(502)
      expect(reply.body).not.toContain('bytes that hold')
    }
  )

  it.each(['chunked', 'identity', 'Identity, chunked'])(
    'passes on an answer that was transferred as "%s", which leaves the text as it is',
    async (transfer) => {
      const reply = await coded(transfer, `the key is ${KEY}`, 'transfer-encoding')
      expect([reply.status, reply.body]).toEqual([200, 'the key is [REDACTED]'])
    }
  )

  it('takes the key out of an answer that the model compressed', async () => {
    const f = await ready((_seen, response) => {
      response.writeHead(200, { 'content-encoding': 'gzip' })
      response.end(gzipSync(`a ${KEY} b`))
    })
    expect((await call(f)).text).toBe('a [REDACTED] b')
  })

  it('says of an answer that could not be unpacked that it was that', async () => {
    const f = await ready(undefined, {
      fetch: async () => {
        throw new Error('net::ERR_CONTENT_DECODING_FAILED')
      }
    })
    expect(JSON.parse((await call(f)).text).error.message).toBe(
      'MagicPot could not undo the compression of the answer of the model service.'
    )
  })

  it('takes out a key as JSON writes it', async () => {
    const key = 'fake"key\\0123456789'
    const model = await upstream((_seen, response) => response.end(JSON.stringify({ e: key })))
    const started = await relay()
    const grant = started.grant({ baseUrl: model.url, apiKey: key, lifetime: 'task' })
    const { port, pathname } = new URL(grant.baseUrl)
    const reply = await send(Number(port), { path: `${pathname}/x`, headers: bearer(grant.token) })
    expect(reply.text).toBe('{"e":"[REDACTED]"}')
  })

  it('passes a stream on as it arrives', async () => {
    let finish = (): void => undefined
    const f = await ready((_seen, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: one\n\n')
      finish = () => response.end('data: two\n\n')
    })
    const { response } = await open(f.port, {
      path: `${f.path}chat/completions`,
      headers: bearer(f.grant.token)
    })
    response.setEncoding('utf8')
    const first = await new Promise<string>((resolve, reject) => {
      response.once('data', resolve)
      setTimeout(() => reject(new Error('nothing before the end of the answer')), 5000)
    })
    expect(first).toBe('data: one\n\n')
    const rest = new Promise<string>((resolve) => response.once('data', resolve))
    finish()
    expect(await rest).toBe('data: two\n\n')
  })

  it('breaks off a stream that the model broke off', async () => {
    const f = await ready((_seen, response) => {
      response.write('data: one\n\n')
      setTimeout(() => response.socket?.destroy(), 50)
    })
    await expect(call(f)).rejects.toThrow()
  })

  it('stops asking the model when the caller has gone', async () => {
    let gone = false
    const f = await ready((_seen, response) => {
      response.on('close', () => (gone = true))
      response.write('data: one\n\n')
    })
    const { request, response } = await open(f.port, {
      path: `${f.path}chat/completions`,
      headers: bearer(f.grant.token)
    })
    await new Promise((resolve) => response.once('data', resolve))
    request.destroy()
    await expect.poll(() => gone).toBe(true)
  })

  it('refuses a body over 64 MB by its stated length, before it is sent', async () => {
    const f = await ready()
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: f.port,
          path: `${f.path}chat/completions`,
          method: 'POST',
          headers: { ...bearer(f.grant.token), 'content-length': String(64 * 1024 * 1024 + 1) },
          agent: false
        },
        (response) => {
          resolve(response.statusCode ?? 0)
          request.destroy()
        }
      )
      request.on('error', reject)
      request.flushHeaders()
      setTimeout(() => reject(new Error('no answer')), 5000)
    })
    expect(status).toBe(413)
    expect(f.model.seen).toEqual([])
  })

  it('refuses a body that grows too large without saying so', async () => {
    const f = await ready(undefined, { maxBodyBytes: 1000 })
    const headers = { ...bearer(f.grant.token), 'transfer-encoding': 'chunked' }
    expect((await call(f, { headers, body: 'x'.repeat(1001) })).status).toBe(413)
    expect((await call(f, { headers, body: 'x'.repeat(1000) })).status).toBe(200)
    expect(f.model.seen.map((one) => one.body.length)).toEqual([1000])
  })

  it('says nothing of why the model could not be reached, and logs nothing', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level)
    )
    cleanups.push(() => vi.restoreAllMocks())
    const f = await ready(undefined, {
      fetch: async (address) => {
        throw new Error(`cannot reach ${String(address)} with ${KEY}`)
      }
    })
    const reply = await call(f)
    expect([reply.status, reply.text]).toEqual([
      502,
      '{"error":{"message":"MagicPot could not reach the model service."}}'
    ])
    for (const log of logs) expect(log).not.toHaveBeenCalled()
  })

  it.each([
    ['ERR_NAME_NOT_RESOLVED', ': its host name was not found'],
    ['ERR_CONNECTION_REFUSED', ': the connection was refused'],
    ['ERR_CONNECTION_TIMED_OUT', ': the connection timed out'],
    ['ERR_PROXY_CONNECTION_FAILED', ': the proxy did not answer'],
    ['ERR_TUNNEL_CONNECTION_FAILED', ': the proxy could not connect to it'],
    ['ERR_CERT_AUTHORITY_INVALID', ': its certificate was not accepted'],
    ['ERR_EMPTY_RESPONSE', ''],
    ['ERR_CONNECTION_REFUSED_AT_https://api.example.test', '']
  ])('says of %s what kind of failure it was, and nothing of the error', async (code, why) => {
    const f = await ready(undefined, {
      fetch: async () => {
        throw new Error(`net::${code}`)
      }
    })
    const reply = await call(f)
    expect([reply.status, JSON.parse(reply.text)]).toEqual([
      502,
      { error: { message: `MagicPot could not reach the model service${why}.` } }
    ])
  })

  it('passes on whether to try again and the id of the request, without the key', async () => {
    const f = await ready(undefined, {
      fetch: async () =>
        new Response('{}', {
          status: 429,
          headers: { 'x-should-retry': 'false', 'x-request-id': `req-${KEY}`, 'x-other': 'no' }
        })
    })
    const { response } = await open(f.port, {
      path: `${f.path}chat/completions`,
      headers: bearer(f.grant.token),
      body: '{}'
    })
    response.resume()
    expect(response.headers['x-should-retry']).toBe('false')
    expect(response.headers['x-request-id']).toMatch(/^req-/)
    expect(response.headers['x-request-id']).not.toContain(KEY)
    expect(response.headers['x-other']).toBeUndefined()
  })
})

describe('how long a passphrase works', () => {
  const setup = async () => {
    let time = 1_000_000
    const model = await upstream()
    const started = await relay({ now: () => time })
    const status = async (grant: { baseUrl: string; token: string }) => {
      const { port, pathname } = new URL(grant.baseUrl)
      return (await send(Number(port), { path: `${pathname}/x`, headers: bearer(grant.token) }))
        .status
    }
    const grant = (lifetime: 'run' | 'task') =>
      started.grant({ baseUrl: model.url, apiKey: KEY, lifetime })
    return { model, grant, status, pass: (ms: number) => (time += ms) }
  }

  it('of a task: its own, and gone with it', async () => {
    const s = await setup()
    const first = s.grant('task')
    const second = s.grant('task')
    expect(second.token).not.toBe(first.token)
    expect(second.baseUrl).not.toBe(first.baseUrl)
    expect(await s.status(first)).toBe(200)
    first.release()
    expect([await s.status(first), await s.status(second)]).toEqual([401, 200])
  })

  it('of a run: the same again, open while any task holds it and 30 seconds after', async () => {
    const s = await setup()
    const first = s.grant('run')
    const second = s.grant('run')
    expect([second.token, second.baseUrl]).toEqual([first.token, first.baseUrl])
    first.release()
    // Twice the same task is once.
    first.release()
    s.pass(3_600_000)
    expect(await s.status(second)).toBe(200)
    second.release()
    s.pass(29_999)
    expect(await s.status(first)).toBe(200)
    s.pass(1)
    expect(await s.status(first)).toBe(401)
    const third = s.grant('run')
    expect(third.token).toBe(first.token)
    expect(await s.status(third)).toBe(200)
  })

  it.each([
    ['task', 0],
    ['run', 30_000]
  ] as const)(
    'of a %s: not for a request begun in time and finished after it',
    async (lifetime, after) => {
      const s = await setup()
      const grant = s.grant(lifetime)
      const { port, pathname } = new URL(grant.baseUrl)
      const status = await new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            path: `${pathname}/x`,
            method: 'POST',
            headers: { ...bearer(grant.token), 'content-length': '10', expect: '100-continue' },
            agent: false
          },
          (response) => {
            response.resume()
            resolve(response.statusCode ?? 0)
          }
        )
        request.on('error', reject)
        // Node says "continue" as it hands the request to the relay, which judges the headers at
        // once: what follows comes after that judgement, however busy the computer is.
        request.on('continue', () => {
          request.write('{')
          grant.release()
          s.pass(after)
          request.end('"a":12345')
        })
      })
      expect(status).toBe(401)
      expect(s.model.seen).toEqual([])
    }
  )

  it.each(['run', 'task'] as const)(
    'of a %s: as long as asked for a task that may still run',
    async (lifetime) => {
      const s = await setup()
      const grant = s.grant(lifetime)
      grant.release(24 * 3_600_000)
      s.pass(24 * 3_600_000 - 1)
      expect(await s.status(grant)).toBe(200)
      s.pass(1)
      expect(await s.status(grant)).toBe(401)
    }
  )

  it.each<[string, LlmKeyRelayRefusalReason, string]>([
    ['ftp://host/v1', 'scheme', 'Only http and https model addresses can be relayed.'],
    ['file:///C:/x', 'scheme', 'Only http and https model addresses can be relayed.'],
    [
      'http://user:secretpw@host/v1',
      'credentials',
      'A model address with a user name or password cannot be relayed.'
    ],
    [
      'https://host/v1?api-version=1',
      'query',
      'A model address with a ? or # part cannot be relayed.'
    ],
    ['https://host/v1?', 'query', 'A model address with a ? or # part cannot be relayed.'],
    ['https://host/v1#part', 'query', 'A model address with a ? or # part cannot be relayed.'],
    ['http://user:secretpw@', 'not-web', 'The model address is not a web address.']
  ])('is given for no address like %s, and says why', async (baseUrl, reason, why) => {
    const started = await relay()
    const failed = (): unknown => started.grant({ baseUrl, apiKey: KEY, lifetime: 'task' })
    expect(failed).toThrow(new LlmKeyRelayRefusal(reason, why))
    try {
      failed()
    } catch (error) {
      expect(JSON.stringify(Object.entries(Object(error)))).not.toMatch(/secretpw|sk-fake/)
    }
  })

  it.each(['', 'E', 'ollama', '1234567'])('is given for no key like %j', async (apiKey) => {
    const started = await relay()
    const target = { baseUrl: 'http://127.0.0.1:1/v1', apiKey, lifetime: 'task' as const }
    expect(() => started.grant(target)).toThrow(
      new LlmKeyRelayRefusal('short-key', 'A key of fewer than 8 characters is not relayed.')
    )
    expect(() => started.grant({ ...target, apiKey: '12345678' })).not.toThrow()
  })
})

describe('the address of a model as the nodes of ComfyUI read it', () => {
  // comfyui_LLM_party, llm.py:380-396.
  const ensureVersionSuffix = (baseUrl: string): string => {
    if (baseUrl.includes('api.perplexity.ai')) return 'https://api.perplexity.ai'
    if (/\/v(.+)\/$/.test(baseUrl)) return baseUrl
    return `${baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`}v1/`
  }
  const slashed = (url: string): string => (url.endsWith('/') ? url : `${url}/`)
  // The openai client puts the operation after its base address, with a slash between.
  const asked = (base: string): string => new URL('chat/completions', slashed(base)).href
  const nodes = {
    // llm.py:1255-1257 and 1283-1285, then 517.
    'the LLM_party loader': (url: string) =>
      asked(
        ensureVersionSuffix(
          url.includes('api.perplexity.ai') ? ensureVersionSuffix(url) : slashed(url)
        )
      ),
    'a node that uses the client as it is': asked
  }

  const addresses = [
    'https://api.example.test',
    'https://api.example.test/',
    'https://api.example.test/openai',
    'https://api.example.test/v1',
    'https://api.example.test/v1/',
    'https://api.example.test/v1beta',
    'https://api.example.test/api/paas/v4',
    'https://api.example.test/compatible-mode/v1',
    'https://api.example.test/v1/账户/网关/openai',
    // The node takes the `v` of the host name for a version.
    'https://vendor.example.test',
    'https://vendor.example.test/openai',
    'https://Vendor.example.test',
    'https://api.perplexity.ai',
    'https://api.perplexity.ai/v1'
  ]

  /** A relay whose calls go nowhere but into `reached`. */
  const recording = async () => {
    const reached: string[] = []
    const started = await relay({
      fetch: async (url) => {
        reached.push(String(url))
        return new Response('{}')
      }
    })
    const post = async (url: string, token: string): Promise<number> => {
      const { port, pathname } = new URL(url)
      return (await send(Number(port), { path: pathname, headers: bearer(token), body: '{}' }))
        .status
    }
    return { started, reached, post }
  }

  describe.each(Object.entries(nodes))('for %s', (name, node) => {
    it.each(addresses)('reaches through the relay what %s reaches without', async (address) => {
      const { started, reached, post } = await recording()
      const grant = started.grant({ baseUrl: address, apiKey: KEY, lifetime: 'task' })
      expect(await post(node(grant.baseUrl), grant.token)).toBe(200)
      // Perplexity is asked at its root, which is where the loader of LLM_party goes. A node that
      // uses the client as it is would have asked under `/v1`.
      const toRoot = address.includes('api.perplexity.ai') && name !== 'the LLM_party loader'
      expect(reached).toEqual([
        toRoot ? 'https://api.perplexity.ai/chat/completions' : node(address)
      ])
    })
  })

  it('shows of the path only the version', async () => {
    const { started } = await recording()
    const shown = (address: string) =>
      new URL(started.grant({ baseUrl: address, apiKey: KEY, lifetime: 'task' }).baseUrl).pathname
    expect(shown('https://api.example.test/compatible-mode/v4')).toMatch(/^\/r\/[0-9a-f]{32}\/v4$/)
    expect(shown('https://api.example.test/v1/account/openai/')).toMatch(
      /^\/r\/[0-9a-f]{32}\/v1\/$/
    )
    expect(shown('https://api.example.test/openai')).toMatch(/^\/r\/[0-9a-f]{32}$/)
  })

  it('answers only under the version that it gave, and still not above it', async () => {
    const { started, reached, post } = await recording()
    const grant = started.grant({
      baseUrl: 'https://api.example.test/api/v4',
      apiKey: KEY,
      lifetime: 'task'
    })
    const route = grant.baseUrl.slice(0, -'/v4'.length)
    for (const wrong of [
      route,
      `${route}/chat/completions`,
      `${route}/v1/chat/completions`,
      `${route}/v44/chat/completions`,
      `${route}/v4/%252e%252e/other`
    ])
      expect(await post(wrong, grant.token)).toBe(404)
    expect(reached).toEqual([])
    expect(await post(`${grant.baseUrl}`, grant.token)).toBe(200)
    expect(reached).toEqual(['https://api.example.test/api/v4'])
  })

  it('keeps apart two lasting passphrases whose nodes read the address differently', async () => {
    const { started } = await recording()
    const shown = (address: string) =>
      new URL(started.grant({ baseUrl: address, apiKey: KEY, lifetime: 'run' }).baseUrl).pathname
    expect(shown('https://vendor.example.test')).toMatch(/\/v1$/)
    expect(shown('https://Vendor.example.test')).not.toMatch(/\/v1$/)
  })
})
