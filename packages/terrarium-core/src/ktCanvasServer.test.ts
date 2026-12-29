import { createHmac, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

const portQueue = vi.hoisted(() => {
  const queue: number[] = []
  return { queue }
})

vi.mock('./ktProcess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ktProcess')>()
  return {
    ...actual,
    pickKtLoopbackPort: async (): Promise<number> => {
      const next = portQueue.queue.shift()
      if (next !== undefined) return next
      return actual.pickKtLoopbackPort()
    }
  }
})

import { pickKtLoopbackPort } from './ktProcess'
import { startKtCanvasServer, type KtCanvasServer, type KtCanvasTool } from './ktCanvasServer'
import { startOnGoodPort } from './ktTestPorts'

const TOKEN = 'magicpot-canvas-test-token-123456'
const TICKET_KEY = 'magicpot-test-key'
const CONVERSATION = 'magicpot_test_conversation'
const TOOLS: readonly KtCanvasTool[] = [
  {
    name: 'canvas.status',
    description: 'Read canvas status',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'canvas.export',
    description: 'Export the current canvas',
    inputSchema: { type: 'object', properties: { format: { type: 'string' } } }
  }
]

const SAMPLE_BODY =
  '{"conversation": "magicpot_1a2b3c4d", "tool": "canvas.export", "args": {"path": "C:\\\\项目\\\\我的 画布.mpcanvas", "outputPath": "D:/导出/a b.json", "format": "json"}, "nonce": "308f0a353be5486599b331f5e3f2c3f4"}'
const SAMPLE_MAC = '8b9ee7132ec6ea0468997e2d2ad08daa090343aabebc659a0c79400191519a9d'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

const servers: KtCanvasServer[] = []
const clients: Client[] = []
const netServers: Server[] = []

function deferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null
  let rejectFn: ((error: unknown) => void) | null = null
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {
    promise,
    resolve: (value) => {
      if (resolveFn !== null) resolveFn(value)
    },
    reject: (error) => {
      if (rejectFn !== null) rejectFn(error)
    }
  }
}

async function startCanvas(
  options: {
    token?: string
    ticketKey?: string
    tools?: readonly KtCanvasTool[]
    maxBodyBytes?: number
  } = {}
): Promise<KtCanvasServer> {
  const config: {
    token: string
    ticketKey: string
    tools: readonly KtCanvasTool[]
    maxBodyBytes?: number
  } = {
    token: options.token ?? TOKEN,
    ticketKey: options.ticketKey ?? TICKET_KEY,
    tools: options.tools ?? TOOLS
  }
  if (options.maxBodyBytes !== undefined) config.maxBodyBytes = options.maxBodyBytes
  const server = await startOnGoodPort(
    () => startKtCanvasServer(config),
    (value) => Number(new URL(value.url).port),
    (value) => value.close()
  )
  servers.push(server)
  return server
}

async function connectClient(server: KtCanvasServer, token = TOKEN): Promise<Client> {
  const client = new Client({ name: 'kt-canvas-test', version: '1.0.0' })
  clients.push(client)
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  })
  await client.connect(transport)
  return client
}

function signBody(body: string, key = TICKET_KEY): { body: string; mac: string } {
  return {
    body,
    mac: createHmac('sha256', Buffer.from(key, 'utf8'))
      .update(Buffer.from(body, 'utf8'))
      .digest('hex')
  }
}

function ticket(
  conversation: string,
  tool: string,
  args: Record<string, unknown>,
  options: { key?: string; nonce?: string } = {}
): { body: string; mac: string } {
  const body = JSON.stringify({
    conversation,
    tool,
    args,
    nonce: options.nonce ?? randomUUID().replace(/-/g, '')
  })
  return signBody(body, options.key ?? TICKET_KEY)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resultText(result: unknown): string {
  if (!isRecord(result)) throw new Error('missing tool result')
  const content = result.content
  if (!Array.isArray(content)) throw new Error('missing tool result content')
  const first: unknown = content[0]
  if (!isRecord(first) || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('missing text tool result')
  }
  return first.text
}

async function expectInvalidCall(
  client: Client,
  toolName: string,
  args: Record<string, unknown>
): Promise<void> {
  const result = await client.callTool({ name: toolName, arguments: args })
  expect(result.isError).toBe(true)
  expect(resultText(result)).toBe('Invalid canvas call.')
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.close()
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const server of servers.splice(0)) {
    try {
      await server.close()
    } catch {
      // Best-effort cleanup.
    }
  }
  await Promise.all(
    netServers.splice(0).map(
      (netServer) =>
        new Promise<void>((resolve) => {
          netServer.close(() => resolve())
        })
    )
  )
})

describe('KtCanvasServer', () => {
  it('validates required start options and listens on 127.0.0.1 in the loopback range', async () => {
    await expect(
      startKtCanvasServer({ token: '', ticketKey: TICKET_KEY, tools: TOOLS })
    ).rejects.toThrow(/token/)
    await expect(
      startKtCanvasServer({ token: TOKEN, ticketKey: '', tools: TOOLS })
    ).rejects.toThrow(/ticketKey/)
    await expect(
      startKtCanvasServer({ token: TOKEN, ticketKey: TICKET_KEY, tools: TOOLS, maxBodyBytes: 0 })
    ).rejects.toThrow(/maxBodyBytes/)

    const server = await startCanvas()
    const parsed = new URL(server.url)
    expect(parsed.protocol).toBe('http:')
    expect(parsed.hostname).toBe('127.0.0.1')
    expect(parsed.pathname).toBe('/mcp')
    const port = Number(parsed.port)
    expect(port).toBeGreaterThanOrEqual(20000)
    expect(port).toBeLessThanOrEqual(59999)
  })

  it('retries when the picked port is occupied before listening', async () => {
    const occupiedPort = await pickKtLoopbackPort()
    const blocker = createServer()
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(occupiedPort, '127.0.0.1', () => resolve())
    })
    netServers.push(blocker)
    portQueue.queue.push(occupiedPort)

    const server = await startCanvas()
    const parsed = new URL(server.url)
    const selectedPort = Number(parsed.port)
    expect(selectedPort).toBeGreaterThanOrEqual(20000)
    expect(selectedPort).toBeLessThanOrEqual(59999)
    expect(selectedPort).not.toBe(occupiedPort)
  })

  it('enforces the bearer token, path and request body limit at the HTTP layer', async () => {
    const server = await startCanvas({ maxBodyBytes: 64 })
    const wrongAuth = await fetch(server.url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-token',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: '{}'
    })
    expect(wrongAuth.status).toBe(401)

    const wrongPathUrl = server.url.replace('/mcp', '/other')
    const wrongPath = await fetch(wrongPathUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: '{}'
    })
    expect(wrongPath.status).toBe(404)

    const tooLarge = await fetch(server.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ padding: 'x'.repeat(200) })
    })
    expect(tooLarge.status).toBe(413)
  })

  it('lists only the passed tools without requiring an open turn or ticket', async () => {
    const redactedTools: readonly KtCanvasTool[] = [
      ...TOOLS,
      {
        name: 'canvas.secret',
        description: `Description with ${TOKEN} and ${TICKET_KEY}`,
        inputSchema: { type: 'object' }
      }
    ]
    const server = await startCanvas({ tools: redactedTools })
    const client = await connectClient(server)
    const listed = await client.listTools()
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      'canvas.export',
      'canvas.secret',
      'canvas.status'
    ])
    const secretTool = listed.tools.find((tool) => tool.name === 'canvas.secret')
    if (secretTool === undefined) throw new Error('missing tool')
    expect(secretTool.description).toBe('Description with [REDACTED] and [REDACTED]')
    expect(secretTool.description ?? '').not.toContain(TOKEN)
    expect(secretTool.description ?? '').not.toContain(TICKET_KEY)
    const exportTool = listed.tools.find((tool) => tool.name === 'canvas.export')
    if (exportTool === undefined) throw new Error('missing export tool')
    expect(exportTool.inputSchema.type).toBe('object')
    expect(JSON.stringify(exportTool.inputSchema)).toContain('format')
  })

  it('says that a tool only reads for the ones marked so, and nothing of the others', async () => {
    const server = await startCanvas({
      tools: [
        { ...TOOLS[0]!, readOnly: true },
        TOOLS[1]!,
        { name: 'canvas.other', description: 'x', inputSchema: {}, readOnly: false }
      ]
    })
    const client = await connectClient(server)
    const listed = await client.listTools()
    expect(listed.tools.map((tool) => [tool.name, tool.annotations])).toEqual([
      ['canvas.status', { readOnlyHint: true }],
      ['canvas.export', undefined],
      ['canvas.other', undefined]
    ])
  })

  it.each([
    ['what the panel gives', 'THE-CALL-WAS-CUT', 'THE-CALL-WAS-CUT'],
    ['the plain words', undefined, 'Canvas call ended.']
  ])('tells a call that the end of the turn cuts off %s', async (_what, said, told) => {
    const server = await startCanvas()
    let began!: () => void
    const running = new Promise<void>((resolve) => (began = resolve))
    const endTurn = server.openTurn(
      'magicpot_1a2b3c4d',
      () => {
        began()
        return new Promise<string>(() => undefined)
      },
      said === undefined ? undefined : () => said
    )
    const client = await connectClient(server)
    const calling = client.callTool({
      name: 'canvas.export',
      arguments: { body: SAMPLE_BODY, mac: SAMPLE_MAC }
    })
    await running
    endTurn()
    const result = await calling
    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe(told)
  })

  it('accepts the fixed Python-signed sample ticket with Chinese text and spaces intact', async () => {
    const server = await startCanvas()
    const received: Array<{ name: string; args: Record<string, unknown> }> = []
    const endTurn = server.openTurn('magicpot_1a2b3c4d', async (name, args) => {
      received.push({ name, args })
      return 'exported'
    })
    const client = await connectClient(server)
    const result = await client.callTool({
      name: 'canvas.export',
      arguments: { body: SAMPLE_BODY, mac: SAMPLE_MAC }
    })
    expect(result.isError).not.toBe(true)
    expect(resultText(result)).toBe('exported')
    expect(received).toEqual([
      {
        name: 'canvas.export',
        args: {
          path: 'C:\\项目\\我的 画布.mpcanvas',
          outputPath: 'D:/导出/a b.json',
          format: 'json'
        }
      }
    ])
    endTurn()
  })

  it('rejects every malformed or unauthorized ticket without calling the handler', async () => {
    const server = await startCanvas()
    const callTool = vi.fn(async (): Promise<string> => 'should not run')
    server.openTurn(CONVERSATION, callTool)
    const client = await connectClient(server)

    const validForStatus = ticket(CONVERSATION, 'canvas.status', { value: 1 })
    const wrongTool = ticket(CONVERSATION, 'canvas.export', { format: 'json' })
    const changedConversationBody = validForStatus.body.replace(
      CONVERSATION,
      'magicpot_other_conversation'
    )

    await expectInvalidCall(client, 'unknown.tool', { body: 'x', mac: 'y' })
    await expectInvalidCall(client, 'canvas.status', {})
    await expectInvalidCall(client, 'canvas.status', { body: validForStatus.body })
    await expectInvalidCall(client, 'canvas.status', { body: 123, mac: 456 })
    await expectInvalidCall(client, 'canvas.status', {
      body: validForStatus.body,
      mac: '00'.repeat(32)
    })
    await expectInvalidCall(
      client,
      'canvas.status',
      ticket(CONVERSATION, 'canvas.status', {}, { key: 'wrong-key' })
    )
    await expectInvalidCall(client, 'canvas.status', wrongTool)
    await expectInvalidCall(client, 'canvas.status', {
      body: changedConversationBody,
      mac: validForStatus.mac
    })
    const noConversation = signBody(
      JSON.stringify({
        tool: 'canvas.status',
        args: {},
        nonce: randomUUID().replace(/-/g, '')
      })
    )
    await expectInvalidCall(client, 'canvas.status', noConversation)
    const badArgsBody = signBody(
      JSON.stringify({
        conversation: CONVERSATION,
        tool: 'canvas.status',
        args: ['not', 'an', 'object'],
        nonce: randomUUID().replace(/-/g, '')
      })
    )
    await expectInvalidCall(client, 'canvas.status', badArgsBody)
    const stringArgsBody = signBody(
      JSON.stringify({
        conversation: CONVERSATION,
        tool: 'canvas.status',
        args: 'not-an-object',
        nonce: randomUUID().replace(/-/g, '')
      })
    )
    await expectInvalidCall(client, 'canvas.status', stringArgsBody)
    const emptyNonceBody = signBody(
      JSON.stringify({
        conversation: CONVERSATION,
        tool: 'canvas.status',
        args: {},
        nonce: ''
      })
    )
    await expectInvalidCall(client, 'canvas.status', emptyNonceBody)
    const emptyToolBody = signBody(
      JSON.stringify({
        conversation: CONVERSATION,
        tool: '',
        args: {},
        nonce: randomUUID().replace(/-/g, '')
      })
    )
    await expectInvalidCall(client, 'canvas.status', emptyToolBody)
    await expectInvalidCall(client, 'canvas.status', signBody('{not-json'))

    expect(callTool).not.toHaveBeenCalled()
  })

  it('consumes a nonce once so replay and simultaneous reuse are rejected', async () => {
    const server = await startCanvas()
    const callTool = vi.fn(async (): Promise<string> => 'ok')
    server.openTurn(CONVERSATION, callTool)
    const client = await connectClient(server)
    const sealed = ticket(CONVERSATION, 'canvas.status', { check: true })

    const first = await client.callTool({ name: 'canvas.status', arguments: sealed })
    expect(first.isError).not.toBe(true)
    expect(resultText(first)).toBe('ok')
    expect(callTool).toHaveBeenCalledTimes(1)

    await expectInvalidCall(client, 'canvas.status', sealed)
    expect(callTool).toHaveBeenCalledTimes(1)

    const simultaneous = ticket(CONVERSATION, 'canvas.status', { check: 2 })
    const results = await Promise.all([
      client.callTool({ name: 'canvas.status', arguments: simultaneous }),
      client.callTool({ name: 'canvas.status', arguments: simultaneous })
    ])
    const succeeded = results.filter((result) => result.isError !== true)
    const rejected = results.filter((result) => result.isError === true)
    expect(succeeded).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const rejectedResult = rejected[0]
    if (rejectedResult === undefined) throw new Error('missing rejected result')
    expect(resultText(rejectedResult)).toBe('Invalid canvas call.')
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  it('rejects a call when the conversation has no open turn and after its turn is closed', async () => {
    const server = await startCanvas()
    const callTool = vi.fn(async (): Promise<string> => 'ok')
    const endTurn = server.openTurn(CONVERSATION, callTool)
    const client = await connectClient(server)

    await expectInvalidCall(
      client,
      'canvas.status',
      ticket('no_such_conversation', 'canvas.status', {})
    )
    endTurn()
    await expectInvalidCall(client, 'canvas.status', ticket(CONVERSATION, 'canvas.status', {}))

    expect(callTool).not.toHaveBeenCalled()
  })

  it('routes two conversations to their own handlers concurrently', async () => {
    const server = await startCanvas()
    const calls: string[] = []
    const endA = server.openTurn('conversation_a', async (name, args) => {
      calls.push(`a:${name}:${String(args.value)}`)
      return 'result-a'
    })
    const endB = server.openTurn('conversation_b', async (name, args) => {
      calls.push(`b:${name}:${String(args.value)}`)
      return 'result-b'
    })
    const client = await connectClient(server)
    const [resultA, resultB] = await Promise.all([
      client.callTool({
        name: 'canvas.status',
        arguments: ticket('conversation_a', 'canvas.status', { value: 1 })
      }),
      client.callTool({
        name: 'canvas.status',
        arguments: ticket('conversation_b', 'canvas.status', { value: 2 })
      })
    ])
    expect(resultText(resultA)).toBe('result-a')
    expect(resultText(resultB)).toBe('result-b')
    expect(calls.sort()).toEqual(['a:canvas.status:1', 'b:canvas.status:2'])
    endA()
    endB()
  })

  it('throws when a second turn is opened for the same conversation and ignores an old end function', async () => {
    const server = await startCanvas()
    const first = vi.fn(async (): Promise<string> => 'first')
    const second = vi.fn(async (): Promise<string> => 'second')
    const endFirst = server.openTurn(CONVERSATION, first)
    expect(() => server.openTurn(CONVERSATION, second)).toThrow(/already open/)
    endFirst()

    const endSecond = server.openTurn(CONVERSATION, second)
    endFirst()
    const client = await connectClient(server)
    const result = await client.callTool({
      name: 'canvas.status',
      arguments: ticket(CONVERSATION, 'canvas.status', {})
    })
    expect(resultText(result)).toBe('second')
    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
    endSecond()
  })

  it('aborts in-flight calls immediately when the turn ends and ignores late results and throws', async () => {
    const server = await startCanvas()
    const client = await connectClient(server)

    const gateA = deferred<string>()
    const startedA = deferred<void>()
    const abortedA = deferred<void>()
    const signalA: { value: AbortSignal | null } = { value: null }
    const endA = server.openTurn('conversation_gate_a', async (_name, _args, signal) => {
      signalA.value = signal
      signal.addEventListener('abort', () => abortedA.resolve(undefined), { once: true })
      startedA.resolve(undefined)
      return gateA.promise
    })
    const callA = client.callTool({
      name: 'canvas.status',
      arguments: ticket('conversation_gate_a', 'canvas.status', {})
    })
    await startedA.promise
    const capturedA = signalA.value
    if (capturedA === null) throw new Error('missing call signal')
    expect(capturedA.aborted).toBe(false)
    endA()
    await abortedA.promise
    expect(capturedA.aborted).toBe(true)
    const responseA = await callA
    expect(responseA.isError).toBe(true)
    expect(resultText(responseA)).toBe('Canvas call ended.')
    gateA.resolve('late value')
    await Promise.resolve()
    expect(resultText(responseA)).toBe('Canvas call ended.')

    const gateB = deferred<string>()
    const startedB = deferred<void>()
    const signalB: { value: AbortSignal | null } = { value: null }
    const endB = server.openTurn('conversation_gate_b', async (_name, _args, signal) => {
      signalB.value = signal
      startedB.resolve(undefined)
      return gateB.promise
    })
    const callB = client.callTool({
      name: 'canvas.status',
      arguments: ticket('conversation_gate_b', 'canvas.status', {})
    })
    await startedB.promise
    const capturedB = signalB.value
    if (capturedB === null) throw new Error('missing call signal')
    endB()
    const responseB = await callB
    expect(responseB.isError).toBe(true)
    expect(resultText(responseB)).toBe('Canvas call ended.')
    gateB.reject(new Error('late failure'))
    await Promise.resolve()
    expect(capturedB.aborted).toBe(true)
  })

  it('aborts a call signal when the caller disconnects', async () => {
    const server = await startCanvas()
    const gate = deferred<string>()
    const started = deferred<void>()
    const aborted = deferred<void>()
    const signalSeen: { value: AbortSignal | null } = { value: null }
    server.openTurn(CONVERSATION, async (_name, _args, signal) => {
      signalSeen.value = signal
      signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true })
      started.resolve(undefined)
      return gate.promise
    })
    const client = await connectClient(server)
    const pending = client.callTool({
      name: 'canvas.status',
      arguments: ticket(CONVERSATION, 'canvas.status', {})
    })
    void pending.catch(() => undefined)
    await started.promise
    await client.close()
    await aborted.promise
    const captured = signalSeen.value
    if (captured === null) throw new Error('missing call signal')
    expect(captured.aborted).toBe(true)
    gate.resolve('late')
    await Promise.resolve()
  })

  it('returns handler output and redacts the bearer token and ticket key from text', async () => {
    const server = await startCanvas()
    const endOk = server.openTurn('conversation_ok', async () => {
      return `value ${TOKEN} ${TICKET_KEY}`
    })
    const endError = server.openTurn('conversation_error', async () => {
      throw new Error(`failure ${TOKEN} ${TICKET_KEY}`)
    })
    const client = await connectClient(server)

    const okResult = await client.callTool({
      name: 'canvas.status',
      arguments: ticket('conversation_ok', 'canvas.status', {})
    })
    expect(okResult.isError).not.toBe(true)
    expect(resultText(okResult)).toBe('value [REDACTED] [REDACTED]')

    const errorResult = await client.callTool({
      name: 'canvas.status',
      arguments: ticket('conversation_error', 'canvas.status', {})
    })
    expect(errorResult.isError).toBe(true)
    expect(resultText(errorResult)).toBe('failure [REDACTED] [REDACTED]')
    expect(resultText(okResult)).not.toContain(TOKEN)
    expect(resultText(okResult)).not.toContain(TICKET_KEY)
    expect(resultText(errorResult)).not.toContain(TOKEN)
    expect(resultText(errorResult)).not.toContain(TICKET_KEY)
    endOk()
    endError()
  })

  it('closes idempotently, ends open turns and releases the loopback port', async () => {
    const server = await startCanvas()
    const started = deferred<void>()
    const aborted = deferred<void>()
    const signalSeen: { value: AbortSignal | null } = { value: null }
    server.openTurn(CONVERSATION, async (_name, _args, signal) => {
      signalSeen.value = signal
      signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true })
      started.resolve(undefined)
      return new Promise(() => undefined)
    })
    const client = await connectClient(server)
    const pending = client.callTool({
      name: 'canvas.status',
      arguments: ticket(CONVERSATION, 'canvas.status', {})
    })
    void pending.catch(() => undefined)
    await started.promise
    const port = Number(new URL(server.url).port)
    await server.close()
    await aborted.promise
    const captured = signalSeen.value
    if (captured === null) throw new Error('missing call signal')
    expect(captured.aborted).toBe(true)
    expect(() => server.openTurn(CONVERSATION, async () => 'late')).toThrow(/closed/)
    await server.close()

    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => resolve())
    })
    netServers.push(probe)
  })
})

describe('cancelling one call', () => {
  const named = (job: string | undefined, args: Record<string, unknown> = {}) =>
    signBody(
      JSON.stringify({
        conversation: CONVERSATION,
        tool: 'canvas.export',
        args,
        nonce: randomUUID(),
        ...(job === undefined ? {} : { job })
      })
    )
  const running = async () => {
    const server = await startCanvas()
    const signals: AbortSignal[] = []
    const ends: Array<(text: string) => void> = []
    const close = server.openTurn(
      CONVERSATION,
      (_name, _args, signal) => {
        signals.push(signal)
        return new Promise<string>((resolve) => ends.push(resolve))
      },
      (signal) => `told ${(signal.reason as { ktCancelled?: boolean }).ktCancelled === true}`
    )
    const client = await connectClient(server)
    /** Waits until the call has arrived, not until it is answered. */
    const open = async (job: string | undefined) => {
      const before = signals.length
      const answer = client
        .callTool({ name: 'canvas.export', arguments: named(job) })
        .then((result) => resultText(result))
      await vi.waitFor(() => expect(signals).toHaveLength(before + 1))
      return { answer }
    }
    return { server, client, signals, ends, open, close }
  }

  it('cuts off that call only and leaves the turn open', async () => {
    const t = await running()
    const first = await t.open('job_1')
    const second = await t.open('job_2')
    expect(t.server.cancelCall(CONVERSATION, 'job_2')).toBe('told true')
    expect(t.signals.map((signal) => signal.aborted)).toEqual([false, true])
    await expect(second.answer).resolves.toBe('told true')
    const third = await t.open('job_3')
    t.ends[0]!('first')
    t.ends[2]!('third')
    await expect(first.answer).resolves.toBe('first')
    await expect(third.answer).resolves.toBe('third')
  })

  it('knows none that has been answered, nor one of another conversation', async () => {
    const t = await running()
    const first = await t.open('job_1')
    expect(t.server.cancelCall('another', 'job_1')).toBeUndefined()
    t.ends[0]!('done')
    await first.answer
    expect(t.server.cancelCall(CONVERSATION, 'job_1')).toBeUndefined()
    expect(t.signals[0]!.aborted).toBe(false)
  })

  it('takes a ticket without the id of the call, and has nothing to cancel it by', async () => {
    const t = await running()
    const first = await t.open(undefined)
    t.ends[0]!('done')
    await expect(first.answer).resolves.toBe('done')
  })

  it('refuses a ticket whose id of the call was added or changed', async () => {
    const t = await running()
    const signed = named('job_1')
    const changed = { body: signed.body.replace('job_1', 'job_2'), mac: signed.mac }
    await expectInvalidCall(t.client, 'canvas.export', changed)
    const without = named(undefined)
    const added = { body: without.body.replace(/}$/, ',"job":"job_2"}'), mac: without.mac }
    await expectInvalidCall(t.client, 'canvas.export', added)
    expect(t.signals).toHaveLength(0)
  })
})
