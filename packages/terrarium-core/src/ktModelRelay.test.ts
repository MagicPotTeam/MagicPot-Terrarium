import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { startKtModelRelay, type KtModelRelay } from './ktModelRelay'
import { startOnGoodPort } from './ktTestPorts'

const relays: KtModelRelay[] = []
const servers: http.Server[] = []

const listen = (server: http.Server): Promise<number> =>
  new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('no address'))
        return
      }
      resolve(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })

const closeServer = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close(() => resolve())
    server.closeAllConnections()
  })

const startUpstream = async (
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void
): Promise<{ server: http.Server; port: number }> => {
  const started = await startOnGoodPort(
    async () => {
      const server = http.createServer((request, response) => {
        try {
          handler(request, response)
        } catch {
          if (!response.destroyed) response.destroy()
        }
      })
      const port = await listen(server)
      return { server, port }
    },
    (value) => value.port,
    (value) => closeServer(value.server)
  )
  servers.push(started.server)
  return started
}

const startRelay = async (
  token: string,
  options: { maxBodyBytes?: number; fetch?: typeof fetch } = {}
): Promise<KtModelRelay> => {
  const relay = await startOnGoodPort(
    () =>
      startKtModelRelay({
        token,
        fetch: options.fetch ?? fetch,
        ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes })
      }),
    (value) => Number(new URL(value.url).port),
    (value) => value.close()
  )
  relays.push(relay)
  return relay
}

afterEach(async () => {
  for (const relay of relays.splice(0)) await relay.close()
  for (const server of servers.splice(0)) await closeServer(server)
})

const readRequestBody = (request: http.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: unknown) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk)
      else chunks.push(Buffer.from(String(chunk)))
    })
    request.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.once('error', reject)
    request.once('aborted', () => reject(new Error('aborted')))
  })

const readResponseText = (response: http.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    response.on('data', (chunk: unknown) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk)
      else chunks.push(Buffer.from(String(chunk)))
    })
    response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    response.once('error', reject)
  })

const post = (
  relay: KtModelRelay,
  token: string,
  body: Record<string, unknown>
): Promise<Response> =>
  fetch(`${relay.url}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  })

const own = (value: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor === undefined ? undefined : descriptor.value
}

const errorMessage = (text: string): string => {
  const parsed: unknown = JSON.parse(text)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('not an object')
  }
  const error = own(parsed, 'error')
  if (error === null || typeof error !== 'object' || Array.isArray(error)) {
    throw new Error('missing error')
  }
  const message = own(error, 'message')
  if (typeof message !== 'string') throw new Error('missing message')
  return message
}

const deferred = <T>() => {
  let resolveValue: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolveValue = resolve
  })
  return { promise, resolve: (value: T) => resolveValue(value) }
}

describe('KtModelRelay basics', () => {
  it('listens on loopback, rejects bad tokens without reading the body, and only serves POST chat completions', async () => {
    let upstreamCalls = 0
    const upstream = await startUpstream((_request, response) => {
      upstreamCalls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"ok":true}')
    })
    const token = 'kt-token-1'
    const route = {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'sk-key',
      model: 'm1'
    }
    const relay = await startRelay(token)
    relay.setRoute('conv-1', route)

    expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)

    const wrong = await fetch(`${relay.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ prompt_cache_key: 'conv-1' })
    })
    expect(wrong.status).toBe(401)
    expect(await wrong.text()).not.toContain(token)
    expect(upstreamCalls).toBe(0)

    const missing = await post(relay, token, { model: 'x' })
    expect(missing.status).toBe(403)
    expect(upstreamCalls).toBe(0)

    const unknown = await post(relay, token, { prompt_cache_key: 'other' })
    expect(unknown.status).toBe(403)
    expect(upstreamCalls).toBe(0)

    const wrongPath = await fetch(`${relay.url}/models`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: '{}'
    })
    expect(wrongPath.status).toBe(404)
    expect(upstreamCalls).toBe(0)

    const wrongMethod = await fetch(`${relay.url}/chat/completions`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(wrongMethod.status).toBe(404)
    expect(upstreamCalls).toBe(0)

    relay.setRoute('conv-1', null)
    const removed = await post(relay, token, { prompt_cache_key: 'conv-1' })
    expect(removed.status).toBe(403)
    expect(upstreamCalls).toBe(0)
  })

  it('responds 401 before consuming a body that has not finished arriving', async () => {
    let upstreamCalls = 0
    const upstream = await startUpstream((_request, response) => {
      upstreamCalls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
    const relay = await startRelay('correct-token')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'sk-key',
      model: 'm1'
    })
    const url = new URL(relay.url)
    const request = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        authorization: 'Bearer wrong-token',
        'content-type': 'application/json',
        'content-length': '1000000'
      }
    })
    request.on('error', () => undefined)
    const responsePromise = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once('response', resolve)
      request.once('error', reject)
    })
    request.write('{"prompt_cache_key":"conv-1"')
    const response = await responsePromise
    expect(response.statusCode).toBe(401)
    expect(await readResponseText(response)).not.toContain('correct-token')
    request.destroy()
    expect(upstreamCalls).toBe(0)
  })

  it('enforces the body limit for both declared and streamed bodies and rejects invalid JSON objects', async () => {
    let upstreamCalls = 0
    const upstream = await startUpstream((_request, response) => {
      upstreamCalls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
    const token = 't'
    const relay = await startRelay(token, { maxBodyBytes: 32 })
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })

    const tooBig = await post(relay, token, { prompt_cache_key: 'conv-1', pad: 'x'.repeat(100) })
    expect(tooBig.status).toBe(413)

    const url = new URL(relay.url)
    const streamedTooBig = await new Promise<number>((resolve, reject) => {
      const request = http.request({
        hostname: url.hostname,
        port: Number(url.port),
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
      })
      request.on('error', reject)
      request.once('response', (response) => {
        response.resume()
        response.once('end', () => resolve(response.statusCode ?? 0))
      })
      request.write('{"prompt_cache_key":"conv-1",')
      request.write('"pad":"')
      request.end('x'.repeat(100) + '"}')
    })
    expect(streamedTooBig).toBe(413)

    const badJson = await fetch(`${relay.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{not json'
    })
    expect(badJson.status).toBe(400)

    const arrayBody = await fetch(`${relay.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '[]'
    })
    expect(arrayBody.status).toBe(400)

    const nullBody = await fetch(`${relay.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: 'null'
    })
    expect(nullBody.status).toBe(400)
    expect(upstreamCalls).toBe(0)
  })
})

describe('KtModelRelay forwarding', () => {
  it('rewrites model, uses the endpoint verbatim, and preserves every other field', async () => {
    const recorded: Array<{
      method: string
      url: string
      headers: http.IncomingHttpHeaders
      body: string
    }> = []
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        recorded.push({
          method: request.method ?? '',
          url: request.url ?? '',
          headers: request.headers,
          body
        })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"answer":"ok"}')
      })
    })
    const token = 'kt-only-token'
    const apiKey = 'sk-real-secret-123'
    const relay = await startRelay(token)
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey,
      model: 'real-model'
    })

    const input = {
      model: 'kt-local-model',
      prompt_cache_key: 'conv-1',
      messages: [
        { role: 'system', content: '规则' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请描述这张图' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' }
            }
          ]
        }
      ],
      stream: true,
      max_tokens: 65536,
      stream_options: { include_usage: true },
      temperature: 0.25,
      tools: [{ type: 'function', function: { name: 'mcp_list', parameters: {} } }],
      messagesWithTool: [
        { role: 'assistant', content: null },
        { role: 'tool', tool_call_id: 'call_1', content: 'tool result' }
      ],
      extra: { keep: [1, 2, 3] }
    }
    const response = await post(relay, token, input)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ answer: 'ok' })
    expect(recorded).toHaveLength(1)
    const seen = recorded[0]
    if (seen === undefined) throw new Error('missing upstream request')
    expect(seen.method).toBe('POST')
    expect(seen.url).toBe('/v1/chat/completions')
    expect(seen.headers.authorization).toBe(`Bearer ${apiKey}`)
    expect(JSON.stringify(seen.headers)).not.toContain(token)
    const forwarded: unknown = JSON.parse(seen.body)
    if (forwarded === null || typeof forwarded !== 'object' || Array.isArray(forwarded)) {
      throw new Error('upstream body is not an object')
    }
    const expected: Record<string, unknown> = { ...input, model: 'real-model' }
    delete expected.prompt_cache_key
    delete expected.max_tokens
    expect(forwarded).toEqual(expected)
    expect(own(forwarded, 'model')).toBe('real-model')
    expect(JSON.stringify(forwarded)).toContain('请描述这张图')
    expect(JSON.stringify(forwarded)).toContain('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==')
  })

  it('uses a custom endpoint with query parameters verbatim and does not append a path', async () => {
    const paths: string[] = []
    const upstream = await startUpstream((request, response) => {
      paths.push(request.url ?? '')
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/custom/chat?api-version=1`,
      apiKey: 'k',
      model: 'm'
    })
    const first = await post(relay, 't', { prompt_cache_key: 'conv-1' })
    expect(first.status).toBe(200)
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/gateway/v2/complete?x=1&y=2`,
      apiKey: 'k',
      model: 'm'
    })
    const second = await post(relay, 't', { prompt_cache_key: 'conv-1' })
    expect(second.status).toBe(200)
    expect(paths).toEqual(['/custom/chat?api-version=1', '/gateway/v2/complete?x=1&y=2'])
  })

  it('strict upstream rejects prompt_cache_key or max_tokens and receives all other fields unchanged', async () => {
    const recorded: string[] = []
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        recorded.push(body)
        const parsed: unknown = JSON.parse(body)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end('{"error":{"message":"not object"}}')
          return
        }
        if (
          own(parsed, 'prompt_cache_key') !== undefined ||
          own(parsed, 'max_tokens') !== undefined
        ) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end('{"error":{"message":"unexpected KT-only field"}}')
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"strict":"ok"}')
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'strict-model'
    })
    const input = {
      model: 'kt-model',
      prompt_cache_key: 'conv-1',
      max_tokens: 65536,
      stream: true,
      stream_options: { include_usage: true },
      tools: [
        {
          type: 'function',
          function: { name: 'mcp_call', description: 'call', parameters: { type: 'object' } }
        }
      ],
      messages: [
        { role: 'system', content: '系统' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '中文' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
          ]
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'mcp_call', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' }
      ]
    }
    const response = await post(relay, 't', input)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ strict: 'ok' })
    expect(recorded).toHaveLength(1)
    const forwarded: unknown = JSON.parse(recorded[0] ?? '{}')
    if (forwarded === null || typeof forwarded !== 'object' || Array.isArray(forwarded)) {
      throw new Error('not object')
    }
    const expected: Record<string, unknown> = { ...input, model: 'strict-model' }
    delete expected.prompt_cache_key
    delete expected.max_tokens
    expect(forwarded).toEqual(expected)
    expect(own(forwarded, 'prompt_cache_key')).toBeUndefined()
    expect(own(forwarded, 'max_tokens')).toBeUndefined()
  })

  it('keeps two conversations isolated while running concurrently', async () => {
    const oneRequests: string[] = []
    const twoRequests: string[] = []
    const upstreamOne = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        oneRequests.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"model":"one"}')
      })
    })
    const upstreamTwo = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        twoRequests.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"model":"two"}')
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-a', {
      endpoint: `http://127.0.0.1:${upstreamOne.port}/v1/chat/completions`,
      apiKey: 'key-a',
      model: 'model-a'
    })
    relay.setRoute('conv-b', {
      endpoint: `http://127.0.0.1:${upstreamTwo.port}/v1/chat/completions`,
      apiKey: 'key-b',
      model: 'model-b'
    })

    const [a, b] = await Promise.all([
      post(relay, 't', {
        prompt_cache_key: 'conv-a',
        messages: [{ role: 'user', content: 'from-a' }]
      }),
      post(relay, 't', {
        prompt_cache_key: 'conv-b',
        messages: [{ role: 'user', content: 'from-b' }]
      })
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(await a.json()).toEqual({ model: 'one' })
    expect(await b.json()).toEqual({ model: 'two' })
    expect(oneRequests).toHaveLength(1)
    expect(twoRequests).toHaveLength(1)
    expect(oneRequests[0]).toContain('from-a')
    expect(oneRequests[0]).toContain('"model":"model-a"')
    expect(oneRequests[0]).not.toContain('from-b')
    expect(twoRequests[0]).toContain('from-b')
    expect(twoRequests[0]).toContain('"model":"model-b"')
    expect(twoRequests[0]).not.toContain('from-a')
  })

  it('applies a route switch only to the next request and leaves an in-flight request on its old route', async () => {
    const firstSeen = deferred<void>()
    const releaseFirst = deferred<void>()
    const firstBodies: string[] = []
    const secondBodies: string[] = []
    const upstreamOne = await startUpstream((request, response) => {
      void readRequestBody(request).then(async (body) => {
        firstBodies.push(body)
        firstSeen.resolve()
        await releaseFirst.promise
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"route":"one"}')
      })
    })
    const upstreamTwo = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        secondBodies.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"route":"two"}')
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstreamOne.port}/v1/chat/completions`,
      apiKey: 'key-1',
      model: 'model-1'
    })
    const firstPromise = post(relay, 't', { prompt_cache_key: 'conv-1', marker: 'first' })
    await firstSeen.promise
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstreamTwo.port}/v1/chat/completions`,
      apiKey: 'key-2',
      model: 'model-2'
    })
    const second = await post(relay, 't', { prompt_cache_key: 'conv-1', marker: 'second' })
    expect(await second.json()).toEqual({ route: 'two' })
    expect(secondBodies).toHaveLength(1)
    expect(secondBodies[0]).toContain('"model":"model-2"')
    releaseFirst.resolve()
    const first = await firstPromise
    expect(await first.json()).toEqual({ route: 'one' })
    expect(firstBodies).toHaveLength(1)
    expect(firstBodies[0]).toContain('"model":"model-1"')
  })
})

describe('KtModelRelay streaming and failures', () => {
  it('forwards the first chunk before the upstream response has ended', async () => {
    const firstWritten = deferred<void>()
    const releaseSecond = deferred<void>()
    let upstreamFinished = false
    const upstream = await startUpstream((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: first\n\n')
      firstWritten.resolve()
      void releaseSecond.promise.then(() => {
        response.write('data: second\n\n')
        upstreamFinished = true
        response.end()
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const response = await post(relay, 't', { prompt_cache_key: 'conv-1', stream: true })
    expect(response.ok).toBe(true)
    if (response.body === null) throw new Error('missing response body')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const firstRead = await reader.read()
    await firstWritten.promise
    expect(firstRead.done).toBe(false)
    const firstText =
      firstRead.value === undefined ? '' : decoder.decode(firstRead.value, { stream: true })
    expect(firstText).toContain('data: first')
    expect(upstreamFinished).toBe(false)

    let all = firstText
    releaseSecond.resolve()
    while (true) {
      const read = await reader.read()
      if (read.done) break
      if (read.value !== undefined) all += decoder.decode(read.value, { stream: true })
    }
    all += decoder.decode()
    expect(all).toContain('data: second')
    expect(upstreamFinished).toBe(true)
  })

  it('propagates upstream error status and body while redacting the real key', async () => {
    const apiKey = 'sk-very-secret-key-xyz'
    const token = 'kt-relay-token-xyz'
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then(() => {
        response.writeHead(429, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { message: `upstream rejected ${apiKey} and Bearer ${apiKey}` }
          })
        )
      })
    })
    const relay = await startRelay(token)
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey,
      model: 'm'
    })
    const response = await post(relay, token, { prompt_cache_key: 'conv-1' })
    expect(response.status).toBe(429)
    const text = await response.text()
    const message = errorMessage(text)
    expect(message).toContain('[REDACTED]')
    expect(text).not.toContain(apiKey)
    expect(text).not.toContain(token)
  })

  it('caps an upstream error body at 64 KiB and aborts the rest of the upstream response', async () => {
    const limit = 64 * 1024
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then(() => {
        response.writeHead(500, { 'content-type': 'text/plain' })
        response.write('A'.repeat(limit))
        response.write('TAIL_BEYOND_LIMIT')
        response.once('close', () => upstreamClosed.resolve())
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const response = await post(relay, 't', { prompt_cache_key: 'conv-1' })
    expect(response.status).toBe(500)
    const text = await response.text()
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(limit)
    expect(text).not.toContain('TAIL_BEYOND_LIMIT')
    await upstreamClosed.promise
  })

  it('redacts the part of a secret that crosses the 64 KiB error-body truncation boundary', async () => {
    const limit = 64 * 1024
    const apiKey = 'sk-boundary-secret-12345'
    const keyPrefix = apiKey.slice(0, 10)
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then(() => {
        response.writeHead(401, { 'content-type': 'text/plain' })
        response.write('B'.repeat(limit - keyPrefix.length) + keyPrefix)
        response.write(apiKey.slice(keyPrefix.length) + 'AFTER_LIMIT_SECRET')
        response.once('close', () => upstreamClosed.resolve())
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey,
      model: 'm'
    })
    const response = await post(relay, 't', { prompt_cache_key: 'conv-1' })
    expect(response.status).toBe(401)
    const text = await response.text()
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(limit)
    expect(text).toContain('[REDACTED]')
    expect(text).not.toContain(keyPrefix)
    expect(text).not.toContain(apiKey)
    expect(text).not.toContain('AFTER_LIMIT_SECRET')
    await upstreamClosed.promise
  })

  it('returns a fixed 502 without lower-level details when upstream cannot be reached', async () => {
    const dead = await startUpstream((_request, response) => {
      response.end()
    })
    const deadPort = dead.port
    await closeServer(dead.server)
    servers.splice(servers.indexOf(dead.server), 1)
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${deadPort}/v1/chat/completions`,
      apiKey: 'sk-key',
      model: 'm'
    })
    const response = await post(relay, 't', { prompt_cache_key: 'conv-1' })
    expect(response.status).toBe(502)
    const text = await response.text()
    expect(errorMessage(text)).toBe('The model could not be reached.')
    expect(text).not.toContain('ECONNREFUSED')
    expect(text).not.toContain('fetch failed')
    expect(text).not.toContain('sk-key')
  })

  it('makes a mid-stream upstream disconnect visible instead of ending normally', async () => {
    const upstream = await startUpstream((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: partial\n\n', () => {
        response.destroy()
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const response = await post(relay, 't', { prompt_cache_key: 'conv-1', stream: true })
    let sawNormalEnd = false
    let sawError = false
    try {
      if (response.body === null) throw new Error('missing body')
      const reader = response.body.getReader()
      while (true) {
        const read = await reader.read()
        if (read.done) break
      }
      sawNormalEnd = true
    } catch {
      sawError = true
    }
    expect(sawError).toBe(true)
    expect(sawNormalEnd).toBe(false)
  })

  it('aborts the upstream wait for headers when the KT client disconnects', async () => {
    const upstreamStarted = deferred<void>()
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      response.once('close', () => upstreamClosed.resolve())
      upstreamStarted.resolve()
      request.on('error', () => undefined)
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const url = new URL(relay.url)
    const client = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' }
    })
    client.on('error', () => undefined)
    client.end(JSON.stringify({ prompt_cache_key: 'conv-1' }))
    await upstreamStarted.promise
    client.destroy()
    await upstreamClosed.promise
  })

  it('aborts upstream while streaming when the KT client disconnects', async () => {
    const firstChunk = deferred<void>()
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.once('close', () => upstreamClosed.resolve())
      response.write('data: first\n\n', () => firstChunk.resolve())
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const controller = new AbortController()
    const response = await fetch(`${relay.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ prompt_cache_key: 'conv-1', stream: true }),
      signal: controller.signal
    })
    if (response.body === null) throw new Error('missing body')
    const reader = response.body.getReader()
    const read = await reader.read()
    expect(read.done).toBe(false)
    controller.abort()
    await upstreamClosed.promise
  })
})

describe('KtModelRelay close', () => {
  it('is idempotent, aborts in-flight upstream requests, and releases the port', async () => {
    const upstreamStarted = deferred<void>()
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      response.once('close', () => upstreamClosed.resolve())
      upstreamStarted.resolve()
      request.on('error', () => undefined)
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const url = relay.url
    const pending = post(relay, 't', { prompt_cache_key: 'conv-1' }).catch(() => undefined)
    await upstreamStarted.promise
    const firstClose = relay.close()
    const secondClose = relay.close()
    expect(firstClose).toBe(secondClose)
    await firstClose
    await pending
    await upstreamClosed.promise
    await expect(fetch(`${url}/chat/completions`, { method: 'POST', body: '{}' })).rejects.toThrow()
  })
})

describe('KtModelRelay route removal interrupts active requests', () => {
  it('setRoute(null) interrupts an in-progress stream on both upstream and KT sides', async () => {
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      request.on('error', () => undefined)
      response.once('close', () => upstreamClosed.resolve())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: first\n\n')
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const response = await post(relay, 't', { prompt_cache_key: 'conv-1', stream: true })
    expect(response.ok).toBe(true)
    if (response.body === null) throw new Error('missing body')
    const reader = response.body.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)

    relay.setRoute('conv-1', null)
    await upstreamClosed.promise
    let clientSawAbnormalClose = false
    try {
      while (true) {
        const read = await reader.read()
        if (read.done) break
      }
    } catch {
      clientSawAbnormalClose = true
    }
    expect(clientSawAbnormalClose).toBe(true)
  })

  it('setRoute(null) interrupts a request still waiting for upstream response headers', async () => {
    const upstreamStarted = deferred<void>()
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      request.on('error', () => undefined)
      response.once('close', () => upstreamClosed.resolve())
      upstreamStarted.resolve()
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const pending = post(relay, 't', { prompt_cache_key: 'conv-1' })
    await upstreamStarted.promise
    relay.setRoute('conv-1', null)
    await expect(pending).rejects.toThrow()
    await upstreamClosed.promise
  })

  it('setRoute(null) only interrupts that conversation while another conversation completes', async () => {
    const upstreamAClosed = deferred<void>()
    const upstreamA = await startUpstream((request, response) => {
      request.on('error', () => undefined)
      response.once('close', () => upstreamAClosed.resolve())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: a-first\n\n')
    })
    const releaseB = deferred<void>()
    const upstreamB = await startUpstream((request, response) => {
      request.on('error', () => undefined)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: b-first\n\n')
      void releaseB.promise.then(() => {
        response.write('data: b-second\n\n')
        response.end()
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-a', {
      endpoint: `http://127.0.0.1:${upstreamA.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'ma'
    })
    relay.setRoute('conv-b', {
      endpoint: `http://127.0.0.1:${upstreamB.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'mb'
    })
    const responseA = await post(relay, 't', { prompt_cache_key: 'conv-a', stream: true })
    const responseB = await post(relay, 't', { prompt_cache_key: 'conv-b', stream: true })
    if (responseA.body === null || responseB.body === null) throw new Error('missing body')
    const readerA = responseA.body.getReader()
    const readerB = responseB.body.getReader()
    const firstA = await readerA.read()
    const firstB = await readerB.read()
    expect(firstA.done).toBe(false)
    expect(firstB.done).toBe(false)

    relay.setRoute('conv-a', null)
    await upstreamAClosed.promise
    let aFailed = false
    try {
      while (true) {
        const read = await readerA.read()
        if (read.done) break
      }
    } catch {
      aFailed = true
    }
    expect(aFailed).toBe(true)

    releaseB.resolve()
    const decoder = new TextDecoder()
    let bText = firstB.value === undefined ? '' : decoder.decode(firstB.value, { stream: true })
    while (true) {
      const read = await readerB.read()
      if (read.done) break
      if (read.value !== undefined) bText += decoder.decode(read.value, { stream: true })
    }
    bText += decoder.decode()
    expect(bText).toContain('data: b-first')
    expect(bText).toContain('data: b-second')
  })

  it('immediately re-setting a route does not revive the interrupted request', async () => {
    const upstreamOneClosed = deferred<void>()
    const upstreamOne = await startUpstream((request, response) => {
      request.on('error', () => undefined)
      response.once('close', () => upstreamOneClosed.resolve())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: old-first\n\n')
    })
    const secondBodies: string[] = []
    const upstreamTwo = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        secondBodies.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"new":true}')
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstreamOne.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'old'
    })
    const oldResponse = await post(relay, 't', { prompt_cache_key: 'conv-1', stream: true })
    if (oldResponse.body === null) throw new Error('missing body')
    const oldReader = oldResponse.body.getReader()
    const oldFirst = await oldReader.read()
    expect(oldFirst.done).toBe(false)

    relay.setRoute('conv-1', null)
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstreamTwo.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'new'
    })
    await upstreamOneClosed.promise
    const fresh = await post(relay, 't', { prompt_cache_key: 'conv-1' })
    expect(fresh.status).toBe(200)
    expect(await fresh.json()).toEqual({ new: true })
    expect(secondBodies).toHaveLength(1)
    expect(secondBodies[0]).toContain('"model":"new"')
    let oldFailed = false
    try {
      while (true) {
        const read = await oldReader.read()
        if (read.done) break
      }
    } catch {
      oldFailed = true
    }
    expect(oldFailed).toBe(true)
  })

  it('setRoute(null) on missing or repeated conversation is a no-op and a request still sending its body gets 403', async () => {
    let upstreamCalls = 0
    const upstream = await startUpstream((_request, response) => {
      upstreamCalls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    expect(() => relay.setRoute('missing', null)).not.toThrow()
    expect(() => relay.setRoute('conv-1', null)).not.toThrow()
    expect(() => relay.setRoute('conv-1', null)).not.toThrow()

    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const url = new URL(relay.url)
    const result = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const request = http.request(
        {
          hostname: url.hostname,
          port: Number(url.port),
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { authorization: 'Bearer t', 'content-type': 'application/json' }
        },
        (response) => {
          void readResponseText(response).then((text) =>
            resolve({ status: response.statusCode ?? 0, text })
          )
        }
      )
      request.on('error', reject)
      request.write('{"prompt_cache_key":"conv-1","messages":[')
      relay.setRoute('conv-1', null)
      request.end(']}')
    })
    expect(result.status).toBe(403)
    expect(result.text).toContain('MagicPot does not know this conversation.')
    expect(upstreamCalls).toBe(0)
  })
})

describe('KtModelRelay model-based conversation lookup', () => {
  it('asks the one admission for a named request and the other for a borrowed one', async () => {
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then(() => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
      })
    })
    const relay = await startRelay('t')
    const asked: string[] = []
    let refuse = false
    relay.setRoute(
      'conv-1',
      {
        endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
        apiKey: 'k',
        model: 'm'
      },
      {
        beforeRequest: async () => void asked.push('named'),
        beforeBorrowed: async () => {
          asked.push('borrowed')
          if (refuse) throw new Error('no')
        }
      }
    )
    const borrowed = () => post(relay, 't', { model: 'agent', prompt_cache_key: 'conv-1' })
    expect((await post(relay, 't', { model: 'conv-1' })).status).toBe(200)
    expect((await borrowed()).status).toBe(200)
    refuse = true
    expect((await borrowed()).status).toBe(403)
    expect(asked).toEqual(['named', 'borrowed', 'borrowed'])
  })

  it('accepts requests without prompt_cache_key when model names a known conversation', async () => {
    const recorded: Array<{ headers: http.IncomingHttpHeaders; body: string }> = []
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        recorded.push({ headers: request.headers, body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"ok":true}')
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'real-key',
      model: 'real-model'
    })
    const response = await post(relay, 't', {
      model: 'conv-1',
      max_tokens: 65536,
      stream: false,
      messages: [{ role: 'user', content: 'hello' }]
    })
    expect(response.status).toBe(200)
    expect(recorded).toHaveLength(1)
    const seen = recorded[0]
    if (seen === undefined) throw new Error('missing upstream request')
    expect(seen.headers.authorization).toBe('Bearer real-key')
    const forwarded: unknown = JSON.parse(seen.body)
    if (forwarded === null || typeof forwarded !== 'object' || Array.isArray(forwarded)) {
      throw new Error('not an object')
    }
    expect(forwarded).toEqual({
      model: 'real-model',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }]
    })
  })

  it('rejects a request that neither names a conversation nor belongs to a known session', async () => {
    let upstreamCalls = 0
    const upstream = await startUpstream((_request, response) => {
      upstreamCalls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const bodies: Array<Record<string, unknown>> = [
      { model: 'missing' },
      {},
      { model: '' },
      { model: 12 },
      { prompt_cache_key: 'missing', model: 'agent' },
      { prompt_cache_key: '', model: 'agent' },
      { prompt_cache_key: null, model: 'agent' }
    ]
    for (const body of bodies) {
      const response = await post(relay, 't', body)
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({
        error: {
          message: expect.stringMatching(
            /^MagicPot does not know this conversation\. .* \/ MagicPot 不认识这个对话。/
          )
        }
      })
    }
    expect(upstreamCalls).toBe(0)
  })

  it('takes a request for the conversation its model names, and admits it there only', async () => {
    const served: string[] = []
    const upstream = await startUpstream((request, response) => {
      void readRequestBody(request).then(() => {
        served.push(String(request.headers.authorization))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{}')
      })
    })
    const relay = await startRelay('t')
    const admitted: string[] = []
    for (const id of ['first', 'second'])
      relay.setRoute(
        id,
        {
          endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
          apiKey: `key-of-${id}`,
          model: 'm'
        },
        { beforeRequest: async () => void admitted.push(id) }
      )
    // A second agent of the session, or a fork: it sends the id of the first as its cache key.
    await post(relay, 't', { model: 'second', prompt_cache_key: 'first', messages: [] })
    expect(admitted).toEqual(['second'])
    expect(served).toEqual(['Bearer key-of-second'])
    // One that has no route of its own yet gets the model and opens no turn of the first.
    const early = await post(relay, 't', {
      model: 'agent',
      prompt_cache_key: 'first',
      messages: []
    })
    expect(early.status).toBe(200)
    expect(admitted).toEqual(['second'])
    expect(served).toEqual(['Bearer key-of-second', 'Bearer key-of-first'])
  })

  it('routes two conversations identified by model to their own upstreams', async () => {
    const bodiesA: string[] = []
    const bodiesB: string[] = []
    const upstreamA = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        bodiesA.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"upstream":"a"}')
      })
    })
    const upstreamB = await startUpstream((request, response) => {
      void readRequestBody(request).then((body) => {
        bodiesB.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"upstream":"b"}')
      })
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-a', {
      endpoint: `http://127.0.0.1:${upstreamA.port}/v1/chat/completions`,
      apiKey: 'key-a',
      model: 'model-a'
    })
    relay.setRoute('conv-b', {
      endpoint: `http://127.0.0.1:${upstreamB.port}/v1/chat/completions`,
      apiKey: 'key-b',
      model: 'model-b'
    })
    const [responseA, responseB] = await Promise.all([
      post(relay, 't', { model: 'conv-a', messages: [{ role: 'user', content: 'from-a' }] }),
      post(relay, 't', { model: 'conv-b', messages: [{ role: 'user', content: 'from-b' }] })
    ])
    expect(responseA.status).toBe(200)
    expect(responseB.status).toBe(200)
    expect(await responseA.json()).toEqual({ upstream: 'a' })
    expect(await responseB.json()).toEqual({ upstream: 'b' })
    expect(bodiesA).toHaveLength(1)
    expect(bodiesB).toHaveLength(1)
    expect(bodiesA[0]).toContain('"model":"model-a"')
    expect(bodiesA[0]).toContain('from-a')
    expect(bodiesA[0]).not.toContain('from-b')
    expect(bodiesB[0]).toContain('"model":"model-b"')
    expect(bodiesB[0]).toContain('from-b')
    expect(bodiesB[0]).not.toContain('from-a')
  })

  it('setRoute(null) interrupts a streaming request identified by model', async () => {
    const upstreamClosed = deferred<void>()
    const upstream = await startUpstream((request, response) => {
      request.on('error', () => undefined)
      response.once('close', () => upstreamClosed.resolve())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: first\n\n')
    })
    const relay = await startRelay('t')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: 'k',
      model: 'm'
    })
    const response = await post(relay, 't', { model: 'conv-1', stream: true })
    if (response.body === null) throw new Error('missing body')
    const reader = response.body.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    relay.setRoute('conv-1', null)
    await upstreamClosed.promise
    let failed = false
    try {
      while (true) {
        const read = await reader.read()
        if (read.done) break
      }
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
  })
})

describe('KtModelRelay empty API key', () => {
  it('omits authorization when apiKey is empty and preserves the upstream error body', async () => {
    let seenAuthorization: string | undefined = 'not-seen'
    const upstream = await startUpstream((request, response) => {
      seenAuthorization = request.headers.authorization
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end('{"error":{"message":"plain body"}}')
    })
    const relay = await startRelay('relay-token')
    relay.setRoute('conv-1', {
      endpoint: `http://127.0.0.1:${upstream.port}/v1/chat/completions`,
      apiKey: '',
      model: 'm'
    })
    const response = await post(relay, 'relay-token', {
      prompt_cache_key: 'conv-1',
      messages: []
    })
    expect(response.status).toBe(400)
    expect(seenAuthorization).toBeUndefined()
    expect(await response.text()).toBe('{"error":{"message":"plain body"}}')
  })
})
