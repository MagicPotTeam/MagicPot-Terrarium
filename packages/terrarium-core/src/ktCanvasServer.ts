import { createHmac, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { pickKtLoopbackPort } from './ktProcess'

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_LISTEN_ATTEMPTS = 5
const INVALID_CANVAS_CALL_TEXT = 'Invalid canvas call.'
const TURN_ENDED_TEXT = 'Canvas call ended.'

export type KtCanvasTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /**
   * Set for a tool that changes nothing. It is told to KohakuTerrarium, which then asks nothing of
   * its own before a call. Only for a tool that MagicPot runs without asking too.
   */
  readOnly?: boolean
}

export type KtCanvasCall = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal
) => Promise<string>

export type KtCanvasServer = {
  /** 例如 http://127.0.0.1:34567/mcp */
  url: string
  /** 开始一轮。返回的函数结束这一轮，可重复调用。 */
  /** `cutOffSaid` is asked what a call is told that the end of the turn cuts off. */
  openTurn(
    conversationId: string,
    callTool: KtCanvasCall,
    cutOffSaid?: (callSignal: AbortSignal) => string | undefined
  ): () => void
  /**
   * Cuts off the one call that KohakuTerrarium knows by this id, and leaves the turn open. Returns
   * what KohakuTerrarium is told of it; undefined where no such call waits for an answer.
   */
  cancelCall(conversationId: string, job: string): string | undefined
  close(): Promise<void>
}

type Turn = {
  conversationId: string
  callTool: KtCanvasCall
  cutOffSaid?: (callSignal: AbortSignal) => string | undefined
  controller: AbortController
  open: boolean
  /** By KohakuTerrarium's id of the call, how to cancel one that has not been answered. */
  calls: Map<string, () => string>
}

type CanvasContext = {
  token: string
  ticketKey: string
  secrets: readonly string[]
  tools: readonly KtCanvasTool[]
  toolNames: ReadonlySet<string>
  maxBodyBytes: number
  usedNonces: Set<string>
  turns: Map<string, Turn>
  activeRequests: Set<AbortController>
  closed: boolean
}

type Ticket = Readonly<{
  conversation: string
  args: Record<string, unknown>
  /** KohakuTerrarium's id of the call. A gate that does not sign it leaves it out. */
  job?: string
}>

type CanvasToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

type BodyReadResult = { kind: 'ok'; body: Buffer } | { kind: 'too-large' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function requireText(value: string, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required.`)
  }
  return value
}

function positiveIntegerOr(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`)
  }
  return value
}

function redact(text: string, secrets: readonly string[]): string {
  let output = text
  for (const secret of secrets) {
    if (secret !== '') {
      output = output.split(secret).join('[REDACTED]')
    }
  }
  return output
}

function invalidCanvasCall(): CanvasToolResult {
  return {
    content: [{ type: 'text', text: INVALID_CANVAS_CALL_TEXT }],
    isError: true
  }
}

function turnEndedResult(said?: string): CanvasToolResult {
  return {
    content: [{ type: 'text', text: said ?? TURN_ENDED_TEXT }],
    isError: true
  }
}

function errorResult(context: CanvasContext, error: unknown): CanvasToolResult {
  const raw = error instanceof Error ? error.message : String(error)
  return {
    content: [{ type: 'text', text: redact(raw, context.secrets) }],
    isError: true
  }
}

function hasValidAuthorization(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const given = Buffer.from(header, 'utf8')
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function getRequestPathname(url: string | undefined): string | null {
  if (typeof url !== 'string' || url === '') return null
  try {
    return new URL(url, 'http://127.0.0.1').pathname
  } catch {
    return null
  }
}

function readRequestBody(request: IncomingMessage, maxBodyBytes: number): Promise<BodyReadResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let tooLarge = false

    const cleanup = (): void => {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
      request.off('aborted', onAborted)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buffer.length
      if (tooLarge) return
      if (total > maxBodyBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      cleanup()
      if (tooLarge) resolve({ kind: 'too-large' })
      else resolve({ kind: 'ok', body: Buffer.concat(chunks) })
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onAborted = (): void => {
      cleanup()
      reject(new Error('Request was aborted.'))
    }

    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
    request.on('aborted', onAborted)
  })
}

function respond(response: ServerResponse, statusCode: number, body?: string): void {
  if (response.headersSent || response.writableEnded || response.destroyed) return
  if (body === undefined) {
    response.writeHead(statusCode)
    response.end()
    return
  }
  response.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' })
  response.end(body)
}

function openTicket(context: CanvasContext, toolName: string, sealed: unknown): Ticket | null {
  if (!isRecord(sealed)) return null
  const body = sealed.body
  const mac = sealed.mac
  if (typeof body !== 'string' || typeof mac !== 'string') return null

  const expected = createHmac('sha256', Buffer.from(context.ticketKey, 'utf8'))
    .update(Buffer.from(body, 'utf8'))
    .digest()
  const given = Buffer.from(mac, 'hex')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const conversation = parsed.conversation
  const tool = parsed.tool
  const args = parsed.args
  const nonce = parsed.nonce
  if (
    !nonEmptyString(conversation) ||
    !nonEmptyString(tool) ||
    !nonEmptyString(nonce) ||
    !isRecord(args)
  ) {
    return null
  }
  if (tool !== toolName) return null
  if (context.usedNonces.has(nonce)) return null
  context.usedNonces.add(nonce)
  return { conversation, args, ...(nonEmptyString(parsed.job) ? { job: parsed.job } : {}) }
}

function endTurn(context: CanvasContext, turn: Turn): void {
  if (!turn.open) return
  turn.open = false
  if (context.turns.get(turn.conversationId) === turn) {
    context.turns.delete(turn.conversationId)
  }
  turn.controller.abort()
}

function invokeTurnCall(
  context: CanvasContext,
  turn: Turn,
  name: string,
  args: Record<string, unknown>,
  httpSignal: AbortSignal,
  job?: string
): Promise<CanvasToolResult> {
  const callController = new AbortController()
  const turnSignal = turn.controller.signal

  return new Promise<CanvasToolResult>((resolve) => {
    let settled = false
    const abortCall = (): void => {
      if (!callController.signal.aborted) callController.abort()
    }
    const finish = (result: CanvasToolResult): void => {
      if (settled) return
      settled = true
      if (job !== undefined && turn.calls.get(job) === onCancelled) turn.calls.delete(job)
      turnSignal.removeEventListener('abort', onTurnEnded)
      httpSignal.removeEventListener('abort', onHttpAborted)
      resolve(result)
    }
    const onTurnEnded = (): void => {
      abortCall()
      finish(turnEndedResult(turn.cutOffSaid?.(callController.signal)))
    }
    const onHttpAborted = (): void => {
      abortCall()
      finish(turnEndedResult())
    }
    const onCancelled = (): string => {
      // The reason tells the handler that this is neither a failure nor the end of the turn.
      callController.abort(
        Object.assign(new Error('The user cancelled this call.'), { ktCancelled: true })
      )
      const said = turn.cutOffSaid?.(callController.signal) ?? TURN_ENDED_TEXT
      finish(turnEndedResult(said))
      return said
    }

    if (httpSignal.aborted) {
      onHttpAborted()
      return
    }
    if (turnSignal.aborted || !turn.open) {
      onTurnEnded()
      return
    }
    turnSignal.addEventListener('abort', onTurnEnded, { once: true })
    httpSignal.addEventListener('abort', onHttpAborted, { once: true })
    if (job !== undefined) turn.calls.set(job, onCancelled)

    let callPromise: Promise<string>
    try {
      callPromise = Promise.resolve(turn.callTool(name, args, callController.signal))
    } catch (error) {
      finish(errorResult(context, error))
      return
    }
    callPromise.then(
      (text) => {
        const output = typeof text === 'string' ? text : String(text)
        finish({
          content: [{ type: 'text', text: redact(output, context.secrets) }]
        })
      },
      (error: unknown) => {
        finish(errorResult(context, error))
      }
    )
  })
}

function handleToolCall(
  context: CanvasContext,
  name: string,
  receivedArguments: unknown,
  httpSignal: AbortSignal
): Promise<CanvasToolResult> | CanvasToolResult {
  if (!context.toolNames.has(name)) return invalidCanvasCall()
  const ticket = openTicket(context, name, receivedArguments)
  if (ticket === null) return invalidCanvasCall()
  const turn = context.turns.get(ticket.conversation)
  if (turn === undefined || !turn.open || turn.controller.signal.aborted) {
    return invalidCanvasCall()
  }
  return invokeTurnCall(context, turn, name, ticket.args, httpSignal, ticket.job)
}

function createMcpServer(context: CanvasContext, httpSignal: AbortSignal): Server {
  const server = new Server(
    { name: 'magicpot-kt-canvas', version: '0.0.0' },
    { capabilities: { tools: {} } }
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: context.tools.map((tool) => ({
      name: tool.name,
      description: redact(tool.description, context.secrets),
      inputSchema: { ...tool.inputSchema, type: 'object' as const },
      ...(tool.readOnly === true ? { annotations: { readOnlyHint: true } } : {})
    }))
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return handleToolCall(context, request.params.name, request.params.arguments, httpSignal)
  })
  return server
}

async function handleHttpRequest(
  context: CanvasContext,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  if (getRequestPathname(request.url) !== '/mcp') {
    respond(response, 404)
    return
  }
  if (!hasValidAuthorization(request.headers.authorization, context.token)) {
    respond(response, 401)
    return
  }

  let parsedBody: unknown = undefined
  if (request.method === 'POST') {
    const bodyResult = await readRequestBody(request, context.maxBodyBytes)
    if (bodyResult.kind === 'too-large') {
      respond(response, 413, 'Request body too large.')
      return
    }
    try {
      parsedBody = JSON.parse(bodyResult.body.toString('utf8'))
    } catch {
      if (!response.headersSent && !response.writableEnded && !response.destroyed) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error: Invalid JSON' },
            id: null
          })
        )
      }
      return
    }
  }

  const httpAbort = new AbortController()
  context.activeRequests.add(httpAbort)
  const server = createMcpServer(context, httpAbort.signal)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  let closePromise: Promise<void> | null = null
  const closeResources = (): Promise<void> => {
    if (closePromise !== null) return closePromise
    closePromise = (async () => {
      context.activeRequests.delete(httpAbort)
      try {
        await transport.close()
      } catch {
        // The request may already have ended.
      }
      try {
        await server.close()
      } catch {
        // The request may already have ended.
      }
    })()
    return closePromise
  }
  const abortIfDisconnected = (): void => {
    if (response.writableFinished) return
    httpAbort.abort()
    void closeResources()
  }
  request.on('aborted', abortIfDisconnected)
  response.on('close', abortIfDisconnected)

  try {
    await server.connect(transport)
    await transport.handleRequest(request, response, parsedBody)
  } finally {
    request.off('aborted', abortIfDisconnected)
    response.off('close', abortIfDisconnected)
    await closeResources()
  }
}

function listenOn(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

export async function startKtCanvasServer(options: {
  token: string
  ticketKey: string
  tools: readonly KtCanvasTool[]
  maxBodyBytes?: number
}): Promise<KtCanvasServer> {
  const token = requireText(options.token, 'token')
  const ticketKey = requireText(options.ticketKey, 'ticketKey')
  if (!Array.isArray(options.tools)) {
    throw new Error('tools must be an array.')
  }
  const maxBodyBytes = positiveIntegerOr(
    options.maxBodyBytes,
    DEFAULT_MAX_BODY_BYTES,
    'maxBodyBytes'
  )
  const tools = [...options.tools]
  const context: CanvasContext = {
    token,
    ticketKey,
    secrets: [token, ticketKey],
    tools,
    toolNames: new Set(tools.map((tool) => tool.name)),
    maxBodyBytes,
    usedNonces: new Set(),
    turns: new Map(),
    activeRequests: new Set(),
    closed: false
  }

  const sockets = new Set<Socket>()
  let httpServer: http.Server | null = null
  let lastListenError: unknown = null
  for (let attempt = 0; attempt < MAX_LISTEN_ATTEMPTS; attempt += 1) {
    const port = await pickKtLoopbackPort()
    const candidate = http.createServer((request, response) => {
      void handleHttpRequest(context, request, response).catch(() => {
        try {
          respond(response, 500)
        } catch {
          // The client may already have disconnected.
        }
      })
    })
    candidate.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    try {
      await listenOn(candidate, port)
      candidate.on('error', () => undefined)
      httpServer = candidate
      break
    } catch (error) {
      lastListenError = error
      try {
        candidate.close()
      } catch {
        // The candidate never started listening.
      }
    }
  }
  if (httpServer === null) {
    throw lastListenError instanceof Error
      ? lastListenError
      : new Error('Failed to listen for the KT canvas server.')
  }

  const address = httpServer.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
    })
    throw new Error('Failed to read the KT canvas server address.')
  }
  const url = `http://127.0.0.1:${address.port}/mcp`

  let closePromise: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise
    const serverToClose = httpServer
    if (serverToClose === null) {
      closePromise = Promise.resolve()
      return closePromise
    }
    closePromise = (async () => {
      context.closed = true
      for (const turn of [...context.turns.values()]) {
        endTurn(context, turn)
      }
      for (const requestAbort of [...context.activeRequests]) {
        requestAbort.abort()
      }
      await new Promise<void>((resolve) => {
        serverToClose.close(() => resolve())
        for (const socket of [...sockets]) {
          socket.destroy()
        }
      })
    })()
    return closePromise
  }

  const openTurn = (
    conversationId: string,
    callTool: KtCanvasCall,
    cutOffSaid?: (callSignal: AbortSignal) => string | undefined
  ): (() => void) => {
    if (context.closed) {
      throw new Error('KT canvas server is closed.')
    }
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      throw new Error('conversationId is required.')
    }
    if (typeof callTool !== 'function') {
      throw new Error('callTool is required.')
    }
    if (context.turns.has(conversationId)) {
      throw new Error('A canvas turn is already open for this conversation.')
    }
    const turn: Turn = {
      conversationId,
      callTool,
      cutOffSaid,
      controller: new AbortController(),
      open: true,
      calls: new Map()
    }
    context.turns.set(conversationId, turn)
    return () => {
      endTurn(context, turn)
    }
  }

  return {
    url,
    openTurn,
    cancelCall: (conversationId, job) => context.turns.get(conversationId)?.calls.get(job)?.(),
    close
  }
}
