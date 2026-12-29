import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import {
  createKtTransport,
  KtClient,
  type KtConfirmRequest,
  type KtContentPart,
  type KtConversation,
  type KtTurnEvent
} from './ktClient'
import { startOnGoodPort } from './ktTestPorts'

type HttpReply = { status: number; body?: unknown; text?: string }

type HttpRecord = {
  method: string
  url: string
  token: string | undefined
  body: string
}

type ClientMessageRecord = {
  creatureId: string
  value: Record<string, unknown>
}

type WsRecord = {
  url: string
  protocol: string | undefined
}

type FakeKt = {
  baseUrl: string
  replies: {
    create?: HttpReply
    resume?: HttpReply
    plugins?: HttpReply
    state?: HttpReply
    interrupt?: HttpReply
    model?: HttpReply
  }
  rejectUpgrade: boolean
  hang: { plugins: boolean; state: boolean; interrupt: boolean; handshake: boolean; model: boolean }
  httpRequests: HttpRecord[]
  wsRequests: WsRecord[]
  clientMessages: ClientMessageRecord[]
  stopRequests: number
  waitForInput(creatureId: string, count?: number): Promise<void>
  waitForMessage(
    creatureId: string,
    predicate: (value: Record<string, unknown>) => boolean
  ): Promise<void>
  waitForHttp(predicate: (item: HttpRecord) => boolean): Promise<void>
  waitForStop(count?: number): Promise<void>
  waitForWsRequest(count?: number): Promise<void>
  send(creatureId: string, frame: unknown): void
  sendRaw(creatureId: string, text: string): void
  closeSocket(creatureId: string): void
  terminateSocket(creatureId: string): void
  close(): Promise<void>
}

const clients: KtClient[] = []
const fakes: FakeKt[] = []
const servers: http.Server[] = []

afterEach(async () => {
  for (const fake of fakes.splice(0).reverse()) await fake.close()
  for (const server of servers.splice(0)) {
    if (!server.listening) continue
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
  clients.splice(0)
})

const deferred = <T>() => {
  let resolveValue: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolveValue = resolve
  })
  return { promise, resolve: (value: T) => resolveValue(value) }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const own = (record: Record<string, unknown>, key: string): unknown => {
  if (!Object.hasOwn(record, key)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  return descriptor === undefined ? undefined : descriptor.value
}

const readBody = (request: http.IncomingMessage): Promise<string> =>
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

const dataToText = (data: unknown): string | null => {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) {
    const chunks: Buffer[] = []
    for (const item of data) {
      if (!Buffer.isBuffer(item)) return null
      chunks.push(item)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  }
  return null
}

const startFakeKt = async (hostToken: string): Promise<FakeKt> => {
  const httpRequests: HttpRecord[] = []
  const wsRequests: WsRecord[] = []
  const clientMessages: ClientMessageRecord[] = []
  const sockets = new Map<string, WebSocket>()
  const waiters = new Set<{ predicate: () => boolean; resolve: () => void }>()
  let stopRequests = 0
  let rejectUpgrade = false
  const hang = { plugins: false, state: false, interrupt: false, handshake: false, model: false }
  const hungUpgradeSockets: Array<{ destroy(): void }> = []

  const notify = (): void => {
    for (const waiter of [...waiters]) {
      if (waiter.predicate()) {
        waiters.delete(waiter)
        waiter.resolve()
      }
    }
  }
  const waitFor = (predicate: () => boolean): Promise<void> => {
    if (predicate()) return Promise.resolve()
    return new Promise((resolve) => {
      const waiter = {
        predicate,
        resolve: () => resolve()
      }
      waiters.add(waiter)
      if (predicate()) {
        waiters.delete(waiter)
        resolve()
      }
    })
  }

  const fake: FakeKt = {
    baseUrl: '',
    replies: {},
    get rejectUpgrade() {
      return rejectUpgrade
    },
    set rejectUpgrade(value: boolean) {
      rejectUpgrade = value
    },
    hang,
    httpRequests,
    wsRequests,
    clientMessages,
    get stopRequests() {
      return stopRequests
    },
    waitForInput(creatureId: string, count = 1): Promise<void> {
      return waitFor(
        () =>
          clientMessages.filter(
            (item) => item.creatureId === creatureId && own(item.value, 'type') === 'input'
          ).length >= count
      )
    },
    waitForMessage(creatureId, predicate): Promise<void> {
      return waitFor(() =>
        clientMessages.some((item) => item.creatureId === creatureId && predicate(item.value))
      )
    },
    waitForHttp(predicate): Promise<void> {
      return waitFor(() => httpRequests.some(predicate))
    },
    waitForStop(count = 1): Promise<void> {
      return waitFor(() => stopRequests >= count)
    },
    waitForWsRequest(count = 1): Promise<void> {
      return waitFor(() => wsRequests.length >= count)
    },
    send(creatureId: string, frame: unknown): void {
      const socket = sockets.get(creatureId)
      if (socket === undefined) throw new Error('no socket for creature')
      socket.send(JSON.stringify(frame))
    },
    sendRaw(creatureId: string, text: string): void {
      const socket = sockets.get(creatureId)
      if (socket === undefined) throw new Error('no socket for creature')
      socket.send(text)
    },
    closeSocket(creatureId: string): void {
      const socket = sockets.get(creatureId)
      if (socket !== undefined) socket.close()
    },
    terminateSocket(creatureId: string): void {
      const socket = sockets.get(creatureId)
      if (socket !== undefined) socket.terminate()
    },
    async close(): Promise<void> {
      for (const socket of sockets.values()) socket.terminate()
      sockets.clear()
      for (const socket of hungUpgradeSockets.splice(0)) socket.destroy()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  }

  const defaultCreatureState = (): unknown => ({
    creatures: [
      { creature_id: 'c1', is_processing: false },
      { creature_id: 'c2', is_processing: false }
    ]
  })

  const replyFor = (url: string, method: string, body: string): HttpReply | null => {
    if (method === 'POST' && url === '/api/sessions/active/creature') {
      return (
        fake.replies.create ?? {
          status: 200,
          body: { session_id: 's1', creatures: [{ creature_id: 'c1' }] }
        }
      )
    }
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/resume$/.test(url)) {
      if (fake.replies.resume !== undefined) return fake.replies.resume
      const parts = url.split('/')
      const creatureId = decodeURIComponent(parts[3] ?? '')
      return {
        status: 200,
        body: { session: { session_id: 's1', creatures: [{ creature_id: creatureId }] } }
      }
    }
    if (method === 'GET' && /^\/api\/sessions\/[^/]+\/creatures\/[^/]+\/plugins$/.test(url)) {
      return (
        fake.replies.plugins ?? {
          status: 200,
          body: [{ name: 'magicpot_gate', enabled: true }]
        }
      )
    }
    if (method === 'GET' && /^\/api\/sessions\/active\/[^/]+$/.test(url)) {
      return fake.replies.state ?? { status: 200, body: defaultCreatureState() }
    }
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/creatures\/[^/]+\/model$/.test(url)) {
      return fake.replies.model ?? { status: 200, body: { status: 'switched', model: '' } }
    }
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/creatures\/[^/]+\/interrupt$/.test(url)) {
      return fake.replies.interrupt ?? { status: 200, body: { status: 'interrupted' } }
    }
    if (body === '') return null
    return null
  }

  const wss = new WebSocketServer({ noServer: true })
  const createServer = (): http.Server => {
    const server = http.createServer((request, response) => {
      void readBody(request)
        .then((body) => {
          const url = request.url ?? ''
          const method = request.method ?? ''
          const tokenHeader = request.headers['x-kt-host-token']
          httpRequests.push({
            method,
            url,
            token: typeof tokenHeader === 'string' ? tokenHeader : undefined,
            body
          })
          notify()
          const isInterrupt =
            method === 'POST' && /^\/api\/sessions\/[^/]+\/creatures\/[^/]+\/interrupt$/.test(url)
          if (isInterrupt) {
            stopRequests += 1
            notify()
          }
          if (
            (hang.interrupt && isInterrupt) ||
            (hang.plugins && /\/plugins$/.test(url)) ||
            (hang.state && /^\/api\/sessions\/active\/[^/]+$/.test(url)) ||
            (hang.model && /\/model$/.test(url))
          ) {
            return
          }
          const reply = replyFor(url, method, body)
          if (reply === null) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end('{"error":"not found"}')
            return
          }
          const text = reply.text ?? JSON.stringify(reply.body ?? {})
          response.writeHead(reply.status, { 'content-type': 'application/json' })
          response.end(text)
        })
        .catch(() => {
          if (!response.destroyed) response.destroy()
        })
    })

    server.on('upgrade', (request, socket, head) => {
      const url = request.url ?? ''
      const protocol = request.headers['sec-websocket-protocol']
      wsRequests.push({
        url,
        protocol: typeof protocol === 'string' ? protocol : undefined
      })
      notify()
      if (rejectUpgrade) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      if (hang.handshake) {
        hungUpgradeSockets.push(socket)
        socket.on('error', () => undefined)
        return
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request)
      })
    })
    return server
  }

  wss.on('connection', (ws, request) => {
    const url = request.url ?? ''
    const match = /\/creatures\/([^/]+)\/chat$/.exec(url)
    const creatureId = match === null ? '' : decodeURIComponent(match[1] ?? '')
    sockets.set(creatureId, ws)
    ws.on('error', () => undefined)
    ws.on('close', () => {
      if (sockets.get(creatureId) === ws) sockets.delete(creatureId)
      notify()
    })
    ws.on('message', (data: unknown) => {
      const text = dataToText(data)
      if (text === null) return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      if (!isRecord(parsed)) return
      clientMessages.push({ creatureId, value: parsed })
      notify()
    })
  })

  const started = await startOnGoodPort(
    async () => {
      const server = createServer()
      const port = await new Promise<number>((resolve, reject) => {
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
      return { server, port }
    },
    (value) => value.port,
    (value) =>
      new Promise<void>((resolve) => {
        if (!value.server.listening) {
          resolve()
          return
        }
        value.server.close(() => resolve())
        value.server.closeAllConnections()
      })
  )
  fake.baseUrl = `http://127.0.0.1:${started.port}`
  fakes.push(fake)
  servers.push(started.server)
  return fake
}

const makeClient = (
  fake: FakeKt,
  token: string,
  stopTimeoutMs?: number,
  busyWaitMs = 250
): KtClient => {
  const client = new KtClient({
    baseUrl: fake.baseUrl,
    hostToken: token,
    busyWaitMs,
    ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs })
  })
  clients.push(client)
  return client
}

const frameTypes = (events: KtTurnEvent[]): string[] => events.map((event) => event.type)

const confirmWidget = (
  eventId: string,
  prompt: string,
  detail: string,
  interactive = true,
  renderer = 'kt.confirm'
): Record<string, unknown> => ({
  type: 'widget',
  event_id: eventId,
  surface: 'chat',
  interactive,
  payload: {
    renderer,
    version: 1,
    title: '',
    spec: {
      prompt,
      detail,
      options: [
        { id: 'allow_once', label: 'Allow once', style: 'primary' },
        { id: 'deny', label: 'Deny', style: 'danger' }
      ],
      default: 'deny'
    },
    state: {},
    fallback: prompt,
    routing: 'drop'
  }
})

describe('KtClient HTTP and WebSocket basics', () => {
  it('creates and resumes conversations with the KT routes body shape and host-token header', async () => {
    const token = 'host-secret-token-create'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)

    const created = await client.create({ configPath: '/cfg/creature', workDir: '/work/dir' })
    expect(created).toEqual({ sessionId: 's1', creatureId: 'c1' })
    const createRequest = fake.httpRequests.find(
      (item) => item.method === 'POST' && item.url === '/api/sessions/active/creature'
    )
    if (createRequest === undefined) throw new Error('missing create request')
    expect(JSON.parse(createRequest.body)).toEqual({
      config_path: '/cfg/creature',
      pwd: '/work/dir'
    })
    expect(createRequest.token).toBe(token)
    expect(createRequest.url).not.toContain(token)

    fake.replies.resume = {
      status: 200,
      body: {
        session: {
          session_id: 's1',
          creatures: [{ creature_id: 'other' }, { creature_id: 'c1' }]
        }
      }
    }
    const resumed = await client.resume('c1')
    expect(resumed).toEqual({ sessionId: 's1', creatureId: 'c1' })
    const resumeRequest = fake.httpRequests.find((item) => item.url.includes('/resume'))
    if (resumeRequest === undefined) throw new Error('missing resume request')
    expect(resumeRequest.url).toBe('/api/sessions/c1/resume')
    expect(resumeRequest.body).toBe('{}')
    expect(resumeRequest.token).toBe(token)

    fake.replies.resume = {
      status: 200,
      body: { session: { session_id: 's1', creatures: [{ creature_id: 'other' }] } }
    }
    await expect(client.resume('c1')).rejects.toThrow('KT response was invalid.')

    fake.replies.resume = { status: 404, body: { detail: 'not found' } }
    await expect(client.resume('c1')).rejects.toThrow('KT request failed (404).')

    // Why a plugin was refused reaches the user; nothing else that KT says does.
    const refusal =
      'MagicPot 没有启动这个智能体：原因。 / MagicPot did not start this agent: the reason.'
    fake.replies.resume = { status: 400, body: { detail: refusal } }
    await expect(client.resume('c1')).rejects.toThrow(refusal)
    fake.replies.resume = { status: 400, body: { detail: `C:\\secret ${refusal}` } }
    await expect(client.resume('c1')).rejects.toThrow('KT request failed (400).')

    fake.replies.create = { status: 200, body: { session_id: 's1', creatures: [] } }
    await expect(client.create({ configPath: '/c', workDir: '/w' })).rejects.toThrow(
      'KT response was invalid.'
    )
  })

  it('uses kt-token subprotocol, X-KT-Host-Token header, and never puts the token in URLs or errors', async () => {
    const token = 'host-secret-token-url'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const abort = new AbortController()
    const events: KtTurnEvent[] = []
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'hi' }],
      signal: abort.signal,
      onEvent: (event) => events.push(event),
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    expect(fake.wsRequests.length).toBe(1)
    const wsRequest = fake.wsRequests[0]
    if (wsRequest === undefined) throw new Error('missing ws request')
    expect(wsRequest.url).toBe('/ws/sessions/s1/creatures/c1/chat')
    expect(wsRequest.url).not.toContain(token)
    expect(wsRequest.protocol).toBe(`kt-token.${token}`)
    for (const request of fake.httpRequests) {
      expect(request.token).toBe(token)
      expect(request.url).not.toContain(token)
    }
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(events).toEqual([])
  })
})

describe('KtClient what the user types', () => {
  const run = async (content: KtContentPart[]): Promise<unknown> => {
    const token = 'host-token-slash'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const turn = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content,
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'idle' })
    await turn
    const sent = fake.clientMessages.find((item) => own(item.value, 'type') === 'input')
    return sent === undefined ? undefined : own(sent.value, 'content')
  }

  it.each(['/workspace C:\\other', '/goal do it', '/plugin disable magicpot_gate', '//help'])(
    'is never sent in the form that KohakuTerrarium runs as a command: %s',
    async (text) => {
      expect(await run([{ type: 'text', text }])).toEqual([{ type: 'text', text: ` ${text}` }])
    }
  )

  it('is sent as it is otherwise', async () => {
    const plain: KtContentPart[] = [{ type: 'text', text: 'see /workspace' }]
    expect(await run(plain)).toEqual(plain)
    const two: KtContentPart[] = [
      { type: 'text', text: '/workspace x' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ]
    expect(await run(two)).toEqual(two)
  })
})

describe('KtClient transport', () => {
  it('sends bytes as they are and everything else as JSON', async () => {
    const received: { type?: string; body: Buffer }[] = []
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        received.push({ type: request.headers['content-type'], body: Buffer.concat(chunks) })
        response.end('{}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      const client = new KtClient({ baseUrl: `http://127.0.0.1:${port}`, hostToken: 't' })
      const transport = createKtTransport(client)
      const bytes = Buffer.from([0, 255, 13, 10])
      await (await transport.request('POST', '/api/a', { body: bytes })).text()
      await (await transport.request('POST', '/api/b', { body: { a: 'b' } })).text()
      expect(received).toEqual([
        { type: 'application/octet-stream', body: bytes },
        { type: 'application/json', body: Buffer.from('{"a":"b"}') }
      ])
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('does not reuse a connection: each request comes on one of its own', async () => {
    let connections = 0
    const seen: { connection: string | undefined }[] = []
    const server = http.createServer((request, response) => {
      seen.push({ connection: request.headers.connection })
      request.resume()
      request.on('end', () => response.end('{}'))
    })
    server.on('connection', () => (connections += 1))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      const client = new KtClient({ baseUrl: `http://127.0.0.1:${port}`, hostToken: 't' })
      const transport = createKtTransport(client)
      await (await transport.request('GET', '/api/a')).text()
      await (await transport.request('GET', '/api/b')).text()
      // KohakuTerrarium closes an idle connection after five seconds without saying so. One that
      // is reused may be closed already, and the request fails with "socket hang up".
      expect(seen).toEqual([{ connection: 'close' }, { connection: 'close' }])
      expect(connections).toBe(2)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('KtClient preflight checks', () => {
  it('rejects before sending anything when magicpot_gate is missing, disabled, malformed, or the query fails', async () => {
    const token = 'host-token-plugins'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const cases: HttpReply[] = [
      { status: 200, body: [{ name: 'other', enabled: true }] },
      { status: 200, body: [{ name: 'magicpot_gate', enabled: false }] },
      { status: 200, body: [{ name: 'magicpot_gate', enabled: 'true' }] },
      { status: 200, body: { name: 'magicpot_gate', enabled: true } },
      { status: 500, body: { error: 'boom' } },
      { status: 200, body: [{ name: 'magicpot_gate', enabled: true }, null] }
    ]
    for (const reply of cases) {
      fake.replies.plugins = reply
      const run = client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'should not send' }],
        signal: new AbortController().signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
      await expect(run).rejects.toThrow()
      expect(fake.wsRequests).toHaveLength(0)
      expect(fake.clientMessages).toHaveLength(0)
      expect(fake.stopRequests).toBe(0)
    }
  })

  it('stops and throws without sending a message when the previous turn is still processing', async () => {
    const token = 'host-token-processing'
    const fake = await startFakeKt(token)
    fake.replies.state = {
      status: 200,
      body: {
        creatures: [
          { creature_id: 'c1', is_processing: true },
          { creature_id: 'c2', is_processing: false }
        ]
      }
    }
    const client = makeClient(fake, token)
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'do not send' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await expect(run).rejects.toThrow('KT is still processing the previous turn.')
    expect(fake.stopRequests).toBe(1)
    expect(fake.wsRequests).toHaveLength(0)
    expect(fake.clientMessages).toHaveLength(0)
    const stopRequest = fake.httpRequests.find((item) => item.url.endsWith('/interrupt'))
    expect(stopRequest?.token).toBe(token)
  })

  const busyState: HttpReply = {
    status: 200,
    body: { creatures: [{ creature_id: 'c1', is_processing: true }] }
  }
  const freeState: HttpReply = {
    status: 200,
    body: { creatures: [{ creature_id: 'c1', is_processing: false }] }
  }
  const stateAsked = (fake: FakeKt): number =>
    fake.httpRequests.filter((item) => item.url === '/api/sessions/active/s1').length

  it('waits for a turn that KT still counts, and then sends once', async () => {
    const token = 'host-token-late'
    const fake = await startFakeKt(token)
    fake.replies.state = busyState
    const client = makeClient(fake, token, undefined, 3000)
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'next' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForHttp((item) => item.url === '/api/sessions/active/s1')
    await new Promise((resolve) => setTimeout(resolve, 450))
    expect(fake.wsRequests).toHaveLength(0)
    fake.replies.state = freeState
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(fake.clientMessages).toHaveLength(1)
    expect(fake.stopRequests).toBe(0)
    expect(stateAsked(fake)).toBeGreaterThanOrEqual(3)
  })

  it('ends the wait at once when the user stops', async () => {
    const token = 'host-token-stop-waiting'
    const fake = await startFakeKt(token)
    fake.replies.state = busyState
    const client = makeClient(fake, token, undefined, 60_000)
    const abort = new AbortController()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'never' }],
      signal: abort.signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForHttp((item) => item.url === '/api/sessions/active/s1')
    const from = Date.now()
    abort.abort()
    await expect(run).resolves.toBe('cancelled')
    expect(Date.now() - from).toBeLessThan(1000)
    expect(fake.clientMessages).toHaveLength(0)
    expect(fake.stopRequests).toBe(0)
  })

  it('fails closed when the state response is malformed or the state query fails', async () => {
    const token = 'host-token-state'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const replies: HttpReply[] = [
      { status: 200, body: { creatures: [{ creature_id: 'c1', is_processing: 'no' }] } },
      { status: 200, body: { creatures: [{ creature_id: 'other', is_processing: false }] } },
      { status: 200, body: {} },
      { status: 500, body: {} }
    ]
    for (const reply of replies) {
      fake.replies.state = reply
      await expect(
        client.runTurn({
          conversation: { sessionId: 's1', creatureId: 'c1' },
          content: [{ type: 'text', text: 'nope' }],
          signal: new AbortController().signal,
          onEvent: () => undefined,
          confirm: async () => false
        })
      ).rejects.toThrow()
      expect(fake.wsRequests).toHaveLength(0)
      expect(fake.clientMessages).toHaveLength(0)
    }
  })
})

describe('KtClient events and confirmations', () => {
  it('maps real KT frames, drops duplicate activity tool events, strips tool suffix, and ignores unknown/malformed frames', async () => {
    const token = 'host-token-events'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const events: KtTurnEvent[] = []
    const abort = new AbortController()
    const content: KtContentPart[] = [
      { type: 'text', text: '中文描述' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
    ]
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content,
      signal: abort.signal,
      onEvent: (event) => events.push(event),
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    const input = fake.clientMessages.find(
      (item) => item.creatureId === 'c1' && own(item.value, 'type') === 'input'
    )
    expect(input === undefined ? undefined : own(input.value, 'content')).toEqual(content)

    fake.send('c1', { type: 'activity', activity_type: 'session_info', model: 'm' })
    fake.send('c1', { type: 'user_input', content: '中文描述' })
    fake.send('c1', { type: 'processing_start', turn_index: 1 })
    fake.send('c1', { type: 'text', content: '你好' })
    fake.send('c1', {
      type: 'tool_start',
      job_id: 'job-1',
      name: 'read[b71c7e]',
      args: { path: 'a.txt' },
      detail: 'reading'
    })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'tool_start',
      job_id: 'job-1',
      name: 'read[b71c7e]',
      args: { path: 'a.txt' }
    })
    fake.send('c1', { type: 'tool_args_progress', index: 0, name: 'read', chars: 3 })
    fake.send('c1', {
      type: 'tool_done',
      job_id: 'job-1',
      name: 'read[b71c7e]',
      detail: 'OK',
      output: 'file body'
    })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'tool_done',
      job_id: 'job-1',
      name: 'read[b71c7e]',
      output: 'file body'
    })
    fake.send('c1', {
      type: 'tool_error',
      job_id: 'job-2',
      name: 'mcp_call[abc123]',
      detail: 'ERROR: denied',
      error: 'denied by gate',
      interrupted: false,
      final_state: 'error'
    })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'tool_error',
      job_id: 'job-2',
      name: 'mcp_call[abc123]',
      error: 'denied by gate'
    })
    fake.send('c1', { type: 'unknown_type', payload: 1 })
    fake.send('c1', { type: 'text' })
    fake.send('c1', { type: 'text', content: 42 })
    fake.sendRaw('c1', 'not json at all')
    fake.sendRaw('c1', '[]')
    fake.send('c1', { type: 'activity', activity_type: 'token_usage', total_tokens: 3 })
    fake.send('c1', { type: 'processing_end' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(events).toEqual([
      { type: 'text', text: '你好' },
      { type: 'tool-start', jobId: 'job-1', name: 'read', args: { path: 'a.txt' } },
      { type: 'tool-done', jobId: 'job-1', name: 'read', output: 'file body' },
      { type: 'tool-error', jobId: 'job-2', name: 'mcp_call', error: 'denied by gate' }
    ])
    expect(frameTypes(events)).toEqual(['text', 'tool-start', 'tool-done', 'tool-error'])
  })

  it('answers kt.confirm widgets with allow_once/deny and denies other interactive widgets', async () => {
    const token = 'host-token-confirm'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const asks: KtConfirmRequest[] = []
    const confirm = async (request: KtConfirmRequest): Promise<boolean> => {
      asks.push(request)
      if (request.id === 'w-throw') throw new Error('user closed dialog')
      return request.id === 'w-allow'
    }
    const events: KtTurnEvent[] = []
    const sawAfterIgnore = deferred<void>()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'confirm test' }],
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'text' && event.text === 'after-ignore') sawAfterIgnore.resolve()
      },
      confirm
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', confirmWidget('w-allow', 'Allow tool: read?', 'path=a.txt'))
    await fake.waitForMessage(
      'c1',
      (value) =>
        own(value, 'type') === 'ui_reply' &&
        own(value, 'event_id') === 'w-allow' &&
        own(value, 'action_id') === 'allow_once'
    )
    fake.send('c1', confirmWidget('w-deny', 'Allow tool: write?', 'path=b.txt'))
    await fake.waitForMessage(
      'c1',
      (value) =>
        own(value, 'type') === 'ui_reply' &&
        own(value, 'event_id') === 'w-deny' &&
        own(value, 'action_id') === 'deny'
    )
    fake.send('c1', confirmWidget('w-throw', 'Allow tool: mcp?', 'server=x'))
    await fake.waitForMessage(
      'c1',
      (value) =>
        own(value, 'type') === 'ui_reply' &&
        own(value, 'event_id') === 'w-throw' &&
        own(value, 'action_id') === 'deny'
    )
    fake.send('c1', confirmWidget('w-other', 'Pick one', 'choose', true, 'show_card'))
    await fake.waitForMessage(
      'c1',
      (value) =>
        own(value, 'type') === 'ui_reply' &&
        own(value, 'event_id') === 'w-other' &&
        own(value, 'action_id') === 'deny'
    )
    fake.send('c1', confirmWidget('w-ignore', 'Ignored', 'not interactive', false))
    fake.send('c1', { type: 'text', content: 'after-ignore' })
    await sawAfterIgnore.promise
    expect(asks.map((item) => item.id)).toEqual(['w-allow', 'w-deny', 'w-throw'])
    expect(asks[0]).toEqual({
      id: 'w-allow',
      prompt: 'Allow tool: read?',
      detail: 'path=a.txt'
    })
    const replies = fake.clientMessages
      .filter((item) => own(item.value, 'type') === 'ui_reply')
      .map((item) => own(item.value, 'event_id'))
    expect(replies).toEqual(['w-allow', 'w-deny', 'w-throw', 'w-other'])
    expect(events.some((event) => event.type === 'text' && event.text === 'after-ignore')).toBe(
      true
    )
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
  })

  it('aborts a pending confirm on widget_close and never replies after it', async () => {
    const token = 'host-token-widget-close'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const confirmStarted = deferred<void>()
    const confirmSignalAborted = deferred<void>()
    const pendingConfirm = deferred<boolean>()
    const events: KtTurnEvent[] = []
    const sawAfterClose = deferred<void>()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'close widget' }],
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'text' && event.text === 'seen-after-close') sawAfterClose.resolve()
      },
      confirm: async (_request, signal) => {
        confirmStarted.resolve()
        signal.addEventListener('abort', () => confirmSignalAborted.resolve())
        return pendingConfirm.promise
      }
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', confirmWidget('w-close', 'Allow?', 'detail'))
    await confirmStarted.promise
    fake.send('c1', {
      type: 'widget_close',
      event_id: 'w-close',
      payload: { reason: 'interrupted' }
    })
    await confirmSignalAborted.promise
    pendingConfirm.resolve(true)
    fake.send('c1', { type: 'text', content: 'seen-after-close' })
    await sawAfterClose.promise
    expect(
      fake.clientMessages.some(
        (item) =>
          own(item.value, 'type') === 'ui_reply' && own(item.value, 'event_id') === 'w-close'
      )
    ).toBe(false)
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(events.some((event) => event.type === 'text' && event.text === 'seen-after-close')).toBe(
      true
    )
  })

  it('aborts a pending confirm when the turn stops and never sends allow_once after the late true', async () => {
    const token = 'host-token-confirm-stop'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const confirmStarted = deferred<void>()
    const aborted = deferred<void>()
    const pending = deferred<boolean>()
    const abort = new AbortController()
    const events: KtTurnEvent[] = []
    const sawAfterStop = deferred<void>()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'stop during confirm' }],
      signal: abort.signal,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'text' && event.text === 'after-stop') sawAfterStop.resolve()
      },
      confirm: async (_request, signal) => {
        confirmStarted.resolve()
        signal.addEventListener('abort', () => aborted.resolve())
        return pending.promise
      }
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', confirmWidget('w-stop', 'Allow?', 'detail'))
    await confirmStarted.promise
    abort.abort()
    await aborted.promise
    await fake.waitForStop(1)
    pending.resolve(true)
    fake.send('c1', { type: 'text', content: 'after-stop' })
    await sawAfterStop.promise
    expect(
      fake.clientMessages.some(
        (item) => own(item.value, 'type') === 'ui_reply' && own(item.value, 'event_id') === 'w-stop'
      )
    ).toBe(false)
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('cancelled')
    expect(fake.stopRequests).toBe(1)
    expect(events.some((event) => event.type === 'text' && event.text === 'after-stop')).toBe(true)
  })
})

describe('KtClient stopping and failures', () => {
  it('busy same conversation rejects immediately before sending anything, while other conversations can run', async () => {
    const token = 'host-token-busy'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const conversation = { sessionId: 's1', creatureId: 'c1' }
    const first = client.runTurn({
      conversation,
      content: [{ type: 'text', text: 'first' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    const second = client.runTurn({
      conversation,
      content: [{ type: 'text', text: 'second' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await expect(second).rejects.toThrow('A KT turn is already running for this conversation.')
    await fake.waitForInput('c1')
    expect(
      fake.clientMessages.filter(
        (item) => own(item.value, 'type') === 'input' && own(item.value, 'content') !== undefined
      )
    ).toHaveLength(1)
    expect(fake.wsRequests).toHaveLength(1)

    const other = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c2' },
      content: [{ type: 'text', text: 'other' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c2')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'idle' })
    fake.send('c2', { type: 'processing_start' })
    fake.send('c2', { type: 'idle' })
    await expect(first).resolves.toBe('completed')
    await expect(other).resolves.toBe('completed')
  })

  it('on signal abort sends stop, waits for idle, and returns cancelled', async () => {
    const token = 'host-token-abort'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const abort = new AbortController()
    const events: KtTurnEvent[] = []
    const sawBeforeStop = deferred<void>()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'cancel me' }],
      signal: abort.signal,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'text' && event.text === 'before stop') sawBeforeStop.resolve()
      },
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'text', content: 'before stop' })
    await sawBeforeStop.promise
    abort.abort()
    await fake.waitForStop(1)
    expect(fake.stopRequests).toBe(1)
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('cancelled')
    expect(events).toEqual([{ type: 'text', text: 'before stop' }])
  })

  it('repeats stop after processing_start when abort happened before processing_start', async () => {
    const token = 'host-token-abort-early'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const abort = new AbortController()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'early abort' }],
      signal: abort.signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    abort.abort()
    await fake.waitForStop(1)
    expect(fake.stopRequests).toBe(1)
    fake.send('c1', { type: 'processing_start' })
    await fake.waitForStop(2)
    expect(fake.stopRequests).toBe(2)
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('cancelled')
  })

  it('calls onAccepted once on the first processing_start', async () => {
    const token = 'host-token-on-accepted'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    let accepted = 0
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'accepted once' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false,
      onAccepted: () => {
        accepted += 1
      }
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(accepted).toBe(1)
  })

  it('still calls onAccepted when processing_start arrives after abort while waiting idle', async () => {
    const token = 'host-token-on-accepted-abort'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const abort = new AbortController()
    let accepted = 0
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'accepted after abort' }],
      signal: abort.signal,
      onEvent: () => undefined,
      confirm: async () => false,
      onAccepted: () => {
        accepted += 1
      }
    })
    await fake.waitForInput('c1')
    abort.abort()
    await fake.waitForStop(1)
    expect(accepted).toBe(0)
    fake.send('c1', { type: 'processing_start' })
    await fake.waitForStop(2)
    expect(accepted).toBe(1)
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('cancelled')
    expect(accepted).toBe(1)
  })

  it('sends stop and throws when onAccepted throws, without leaking the host token', async () => {
    const token = 'host-token-on-accepted-throw'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'onAccepted throws' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false,
      onAccepted: () => {
        throw new Error(`accepted exploded ${token}`)
      }
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    await expect(run).rejects.toThrow('accepted exploded [REDACTED]')
    expect(fake.stopRequests).toBe(1)
  })

  it('returns cancelled without connecting when signal is already aborted', async () => {
    const token = 'host-token-preaborted'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const abort = new AbortController()
    abort.abort()
    await expect(
      client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'never' }],
        signal: abort.signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
    ).resolves.toBe('cancelled')
    expect(fake.httpRequests).toHaveLength(0)
    expect(fake.wsRequests).toHaveLength(0)
  })

  it('throws and closes the connection when stop does not produce idle within stopTimeoutMs', async () => {
    const token = 'host-token-stop-timeout'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token, 100)
    const abort = new AbortController()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'timeout stop' }],
      signal: abort.signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    abort.abort()
    await fake.waitForStop(1)
    await expect(run).rejects.toThrow('KT did not become idle after stop.')
    expect(fake.stopRequests).toBeGreaterThanOrEqual(1)
  })

  it('sends stop and throws when the connection closes before idle', async () => {
    const token = 'host-token-disconnect'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'disconnect' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.closeSocket('c1')
    await expect(run).rejects.toThrow('KT connection closed before idle.')
    expect(fake.stopRequests).toBe(1)
  })

  it('sends stop and throws when onEvent throws, without leaking the host token', async () => {
    const token = 'host-token-on-event'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'callback throws' }],
      signal: new AbortController().signal,
      onEvent: () => {
        throw new Error(`callback exploded ${token}`)
      },
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', { type: 'text', content: 'trigger' })
    await expect(run).rejects.toThrow('callback exploded [REDACTED]')
    expect(fake.stopRequests).toBe(1)
  })

  it('waits for idle after processing_error and then throws its text without leaking token', async () => {
    const token = 'host-token-processing-error'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const events: KtTurnEvent[] = []
    let caught: unknown = null
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'error' }],
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      confirm: async () => false
    })
    const settled = run.then(
      () => {
        caught = null
      },
      (error: unknown) => {
        caught = error
      }
    )
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'processing_error',
      error_type: 'ConnectError',
      error: `模型连接失败 ${token}`,
      detail: `模型连接失败 ${token}`
    })
    fake.send('c1', { type: 'processing_end' })
    fake.send('c1', { type: 'idle' })
    await settled
    expect(caught).toBeInstanceOf(Error)
    if (caught instanceof Error) {
      expect(caught.message).toContain('模型连接失败')
      expect(caught.message).not.toContain(token)
      expect(caught.message).toContain('[REDACTED]')
    }
    expect(events).toEqual([])
    expect(fake.stopRequests).toBe(0)
  })

  it('ignores a CompactError activity and completes the turn normally', async () => {
    const token = 'host-token-compact-activity'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const events: KtTurnEvent[] = []
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'compact then answer' }],
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'processing_error',
      error_type: 'CompactError',
      error: 'Summarization failed',
      detail: 'Context preserved unchanged'
    })
    fake.send('c1', { type: 'text', content: 'still working' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(events).toEqual([{ type: 'text', text: 'still working' }])
    expect(fake.stopRequests).toBe(0)
  })

  it('ignores a CompactError processing_error frame and completes the turn normally', async () => {
    const token = 'host-token-compact-direct'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const events: KtTurnEvent[] = []
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'compact then answer' }],
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', {
      type: 'processing_error',
      error_type: 'CompactError',
      error: 'Summarization failed',
      detail: 'Context preserved unchanged'
    })
    fake.send('c1', { type: 'text', content: 'answer after compact' })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('completed')
    expect(events).toEqual([{ type: 'text', text: 'answer after compact' }])
    expect(fake.stopRequests).toBe(0)
  })

  it('still throws the real error when a CompactError arrives first or after it', async () => {
    const token = 'host-token-compact-order'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const compactFirst = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'compact first' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'processing_error',
      error_type: 'CompactError',
      error: 'Summarization failed'
    })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'processing_error',
      error_type: 'ConnectError',
      error: `real failure ${token}`
    })
    fake.send('c1', { type: 'idle' })
    await expect(compactFirst).rejects.toThrow('real failure [REDACTED]')

    const compactLast = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c2' },
      content: [{ type: 'text', text: 'real first' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c2')
    fake.send('c2', { type: 'processing_start' })
    fake.send('c2', {
      type: 'processing_error',
      error_type: 'ConnectError',
      error: `real failure ${token}`
    })
    fake.send('c2', {
      type: 'processing_error',
      error_type: 'CompactError',
      error: 'Summarization failed'
    })
    fake.send('c2', { type: 'idle' })
    await expect(compactLast).rejects.toThrow('real failure [REDACTED]')
    expect(fake.stopRequests).toBe(0)
  })

  it('keeps the turn open until idle after a real activity error', async () => {
    const token = 'host-token-error-then-idle'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const events: KtTurnEvent[] = []
    let result: string | null = 'unsettled'
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'error then idle' }],
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      confirm: async () => false
    })
    const settled = run.then(
      (value: string) => {
        result = value
      },
      (error: unknown) => {
        result = error instanceof Error ? `rejected:${error.message}` : 'rejected'
      }
    )
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.send('c1', {
      type: 'activity',
      activity_type: 'processing_error',
      error_type: 'ConnectError',
      error: `real failure ${token}`
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(result).toBe('unsettled')
    fake.send('c1', { type: 'text', content: 'text after error still delivered' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(events).toEqual([{ type: 'text', text: 'text after error still delivered' }])
    expect(result).toBe('unsettled')
    fake.send('c1', { type: 'idle' })
    await settled
    expect(result).toBe(`rejected:real failure [REDACTED]`)
    expect(fake.stopRequests).toBe(0)
  })

  it('returns cancelled when a real error arrives after the user stops', async () => {
    const token = 'host-token-stop-then-error'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    const controller = new AbortController()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'stop then error' }],
      signal: controller.signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    controller.abort()
    await fake.waitForStop(1)
    const stopRequestsAfterStop = fake.stopRequests
    fake.send('c1', {
      type: 'activity',
      activity_type: 'processing_error',
      error_type: 'ConnectError',
      error: `real failure ${token}`
    })
    fake.send('c1', { type: 'idle' })
    await expect(run).resolves.toBe('cancelled')
    expect(stopRequestsAfterStop).toBe(1)
  })

  it('sends stop and throws when the WebSocket handshake is rejected', async () => {
    const token = 'host-token-handshake'
    const fake = await startFakeKt(token)
    fake.rejectUpgrade = true
    const client = makeClient(fake, token)
    await expect(
      client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'handshake' }],
        signal: new AbortController().signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
    ).rejects.toThrow('KT connection failed.')
    expect(fake.stopRequests).toBe(1)
  })
})

describe('KtClient request and handshake timeouts', () => {
  it('bounds a hung stop request when the connection closes before idle', async () => {
    const token = 'host-token-stop-hang-fail'
    const fake = await startFakeKt(token)
    fake.hang.interrupt = true
    const client = makeClient(fake, token, 150)
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'disconnect with hung stop' }],
      signal: new AbortController().signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForInput('c1')
    fake.send('c1', { type: 'processing_start' })
    fake.terminateSocket('c1')
    await expect(run).rejects.toThrow('KT connection closed before idle.')
    expect(fake.stopRequests).toBe(1)
  })

  it('bounds a hung stop request when aborting before input is sent', async () => {
    const token = 'host-token-stop-hang-cancel'
    const fake = await startFakeKt(token)
    fake.hang.handshake = true
    fake.hang.interrupt = true
    const client = makeClient(fake, token, 150)
    const abort = new AbortController()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'cancel before input' }],
      signal: abort.signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForWsRequest(1)
    abort.abort()
    await expect(run).resolves.toBe('cancelled')
    expect(fake.stopRequests).toBe(1)
  })

  it('bounds a hung stop request after a synchronous WebSocket construction failure', async () => {
    const token = 'bad:token'
    const fake = await startFakeKt(token)
    fake.hang.interrupt = true
    const client = makeClient(fake, token, 150)
    await expect(
      client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'constructor failure' }],
        signal: new AbortController().signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
    ).rejects.toThrow('KT connection failed.')
    expect(fake.stopRequests).toBe(1)
  })

  it('times out preflight when the plugins endpoint never responds and does not send a message', async () => {
    const token = 'host-token-plugins-hang'
    const fake = await startFakeKt(token)
    fake.hang.plugins = true
    const client = makeClient(fake, token, 150)
    await expect(
      client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'plugins hang' }],
        signal: new AbortController().signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
    ).rejects.toThrow('KT preflight timed out.')
    expect(fake.wsRequests).toHaveLength(0)
    expect(fake.clientMessages).toHaveLength(0)
    expect(fake.stopRequests).toBe(0)
  })

  it('times out preflight when the state endpoint never responds and does not send a message', async () => {
    const token = 'host-token-state-hang'
    const fake = await startFakeKt(token)
    fake.hang.state = true
    const client = makeClient(fake, token, 150)
    await expect(
      client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'state hang' }],
        signal: new AbortController().signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
    ).rejects.toThrow('KT preflight timed out.')
    expect(fake.wsRequests).toHaveLength(0)
    expect(fake.clientMessages).toHaveLength(0)
    expect(fake.stopRequests).toBe(0)
  })

  it('returns cancelled, not a timeout error, when the user stops while preflight is hung', async () => {
    const token = 'host-token-preflight-user-stop'
    const fake = await startFakeKt(token)
    fake.hang.plugins = true
    const client = makeClient(fake, token, 500)
    const abort = new AbortController()
    const run = client.runTurn({
      conversation: { sessionId: 's1', creatureId: 'c1' },
      content: [{ type: 'text', text: 'user stops preflight' }],
      signal: abort.signal,
      onEvent: () => undefined,
      confirm: async () => false
    })
    await fake.waitForHttp((item) => item.url.endsWith('/plugins'))
    abort.abort()
    await expect(run).resolves.toBe('cancelled')
    expect(fake.wsRequests).toHaveLength(0)
    expect(fake.stopRequests).toBe(0)
  })

  it('times out a WebSocket handshake that never completes and treats it as a connection failure', async () => {
    const token = 'host-token-handshake-hang'
    const fake = await startFakeKt(token)
    fake.hang.handshake = true
    const client = makeClient(fake, token, 150)
    await expect(
      client.runTurn({
        conversation: { sessionId: 's1', creatureId: 'c1' },
        content: [{ type: 'text', text: 'handshake hang' }],
        signal: new AbortController().signal,
        onEvent: () => undefined,
        confirm: async () => false
      })
    ).rejects.toThrow('KT connection failed.')
    expect(fake.stopRequests).toBe(1)
  })
})

describe('KtClient setModel', () => {
  it('posts the selector and accepts a matching switched response', async () => {
    const token = 'host-token-set-model'
    const fake = await startFakeKt(token)
    const selector = 'magicpot/magicpot_7ac6afa8'
    fake.replies.model = { status: 200, body: { status: 'switched', model: selector } }
    const client = makeClient(fake, token)
    await client.setModel({ sessionId: 's1', creatureId: 'c1' }, selector)
    const request = fake.httpRequests.find((item) => item.url.endsWith('/model'))
    if (request === undefined) throw new Error('missing model request')
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/api/sessions/s1/creatures/c1/model')
    expect(request.token).toBe(token)
    expect(JSON.parse(request.body)).toEqual({ model: selector })
  })

  it('rejects a non-200 model response without leaking the host token', async () => {
    const token = 'host-token-set-model-500'
    const fake = await startFakeKt(token)
    fake.replies.model = { status: 500, body: { detail: `bad ${token}` } }
    const client = makeClient(fake, token)
    let caught: unknown = null
    try {
      await client.setModel({ sessionId: 's1', creatureId: 'c1' }, 'magicpot/m1')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    if (caught instanceof Error) {
      expect(caught.message).toBe('KT request failed (500).')
      expect(caught.message).not.toContain(token)
    }
  })

  it('rejects a response whose model differs or whose status is not switched', async () => {
    const token = 'host-token-set-model-mismatch'
    const fake = await startFakeKt(token)
    const client = makeClient(fake, token)
    fake.replies.model = { status: 200, body: { status: 'switched', model: 'magicpot/other' } }
    await expect(
      client.setModel({ sessionId: 's1', creatureId: 'c1' }, 'magicpot/m1')
    ).rejects.toThrow('KT model switch was not confirmed.')
    fake.replies.model = { status: 200, body: { status: 'kept', model: 'magicpot/m1' } }
    await expect(
      client.setModel({ sessionId: 's1', creatureId: 'c1' }, 'magicpot/m1')
    ).rejects.toThrow('KT model switch was not confirmed.')
  })

  it('times out and aborts when the model endpoint never responds', async () => {
    const token = 'host-token-set-model-hang'
    const fake = await startFakeKt(token)
    fake.hang.model = true
    const client = makeClient(fake, token, 150)
    let caught: unknown = null
    try {
      await client.setModel({ sessionId: 's1', creatureId: 'c1' }, 'magicpot/m1')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    if (caught instanceof Error) {
      expect(caught.message).toBe('KT model switch timed out.')
      expect(caught.message).not.toContain(token)
    }
    expect(fake.httpRequests.some((item) => item.url.endsWith('/model'))).toBe(true)
  })
})
