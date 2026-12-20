/**
 * Browser-child-side named-pipe RPC client (B6a).
 *
 * - Connects to the pipe name from env, sends `{t:'hello', nonce}` as the first frame.
 * - Handles MAIN -> child requests with registered handlers (`ping` is the only child method
 *   in B6a), responds `{t:'res', id, ok, ...}` (optionally with binary body), and sends
 *   child -> MAIN notifications `{t:'ntf', event, params?}` (optionally with binary body).
 * - Protocol violations close the connection and notify `onDisconnected('protocol')`.
 * - This module never imports Electron, CDP or any aria/snapshot module.
 */

import { connect as netConnect } from 'node:net'
import {
  BROWSER_PIPE_DEFAULT_MAX_OUTBOUND_QUEUE_BYTES,
  BROWSER_PIPE_HANDSHAKE_TIMEOUT_MS,
  BROWSER_PIPE_NONCE_PATTERN,
  BROWSER_PIPE_NAME_SUFFIX,
  BROWSER_PIPE_PREFIX,
  encodePipeFrame,
  encodePipeMessageFrames,
  isPlainObject,
  pipeError,
  pipeMessageBytes,
  PipeChunkReassembler,
  PipeFrameDecoder,
  PipeOutboundQueue,
  PipeRpcError,
  PIPE_DEFAULT_MAX_MESSAGE_BYTES,
  PIPE_ERROR_MESSAGES,
  PIPE_MAX_FRAME_BYTES,
  type EncodeMessageOptions,
  type PipeJsonObject,
  type PipeLogicalMessage,
  type PipeSocketLike
} from './agentThreadBrowserPipeCodec'

export const BROWSER_PIPE_PING_METHOD = 'ping'
export const BROWSER_PIPE_PING_RESULT = 'pong'
export const BROWSER_PIPE_CLIENT_CONNECT_TIMEOUT_MS = BROWSER_PIPE_HANDSHAKE_TIMEOUT_MS
const MAX_SEEN_REQUEST_IDS = 4096

export type PipeClientDisconnectReason =
  'closed' | 'error' | 'protocol' | 'timeout' | 'connect-failed'

export type PipeHandlerContext = Readonly<{
  id: number
  body: Buffer
  signal: AbortSignal
  isCancelled(): boolean
}>

export type PipeHandlerResult = Readonly<{
  result?: unknown
  body?: Uint8Array
}>

export type PipeRequestHandler = (
  params: unknown,
  context: PipeHandlerContext
) => PipeHandlerResult | Promise<PipeHandlerResult>

export type BrowserPipeClientOptions = Readonly<{
  pipeName: string
  nonce: string
  handlers?: Readonly<Record<string, PipeRequestHandler>>
  maxFrameBytes?: number
  maxMessageBytes?: number
  methodLimits?: Readonly<Record<string, number>>
  maxOutboundQueueBytes?: number
  connectTimeoutMs?: number
  socket?: PipeSocketLike
  connect?: (pipeName: string) => PipeSocketLike
  onCancel?: (id: number) => void
  onDisconnected?: (reason: PipeClientDisconnectReason) => void
}>

export type BrowserPipeClientState = 'idle' | 'connecting' | 'ready' | 'dead' | 'closed'

export class BrowserPipeClient {
  private readonly options: BrowserPipeClientOptions
  private readonly handlers: Readonly<Record<string, PipeRequestHandler>>
  private readonly maxFrameBytes: number
  private readonly maxMessageBytes: number
  private readonly methodLimits: Readonly<Record<string, number>>
  private readonly maxOutboundQueueBytes: number
  private readonly connectTimeoutMs: number

  private stateValue: BrowserPipeClientState = 'idle'
  private failureValue: PipeRpcError | null = null
  private socket: PipeSocketLike | null = null
  private decoder: PipeFrameDecoder | null = null
  private reassembler: PipeChunkReassembler | null = null
  private writer: PipeOutboundQueue | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private connectResolve!: () => void
  private connectReject!: (error: PipeRpcError) => void
  private disconnectNotified = false
  private nextGroupId = 1
  private readonly seenRequestIds = new Set<number>()
  private readonly activeChunkRequestIds = new Set<number>()
  private readonly canceledIds = new Set<number>()
  private readonly activeControllers = new Map<number, AbortController>()
  private cancelCountValue = 0

  constructor(options: BrowserPipeClientOptions) {
    if (
      typeof options.pipeName !== 'string' ||
      !options.pipeName.startsWith(BROWSER_PIPE_PREFIX) ||
      !BROWSER_PIPE_NAME_SUFFIX.test(options.pipeName.slice(BROWSER_PIPE_PREFIX.length)) ||
      typeof options.nonce !== 'string' ||
      !BROWSER_PIPE_NONCE_PATTERN.test(options.nonce)
    )
      throw pipeError('protocol-error')
    this.options = options
    this.handlers = options.handlers ?? {}
    this.maxFrameBytes = options.maxFrameBytes ?? PIPE_MAX_FRAME_BYTES
    this.maxMessageBytes = options.maxMessageBytes ?? PIPE_DEFAULT_MAX_MESSAGE_BYTES
    const methodLimits = options.methodLimits ?? {}
    for (const limit of Object.values(methodLimits)) {
      if (
        typeof limit !== 'number' ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > this.maxMessageBytes
      )
        throw new Error('Invalid browser pipe method limit.')
    }
    this.methodLimits = methodLimits
    this.maxOutboundQueueBytes =
      options.maxOutboundQueueBytes ?? BROWSER_PIPE_DEFAULT_MAX_OUTBOUND_QUEUE_BYTES
    this.connectTimeoutMs = options.connectTimeoutMs ?? BROWSER_PIPE_CLIENT_CONNECT_TIMEOUT_MS
  }

  get state(): BrowserPipeClientState {
    return this.stateValue
  }

  get failure(): PipeRpcError | null {
    return this.failureValue
  }

  get canceledRequestCount(): number {
    return this.canceledIds.size
  }

  get cancelFrameCount(): number {
    return this.cancelCountValue
  }

  connect(): Promise<void> {
    if (this.stateValue !== 'idle') return Promise.reject(pipeError('protocol-error'))
    this.stateValue = 'connecting'
    const promise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
    })
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      this.failConnect('timeout', pipeError('handshake-failed'))
    }, this.connectTimeoutMs)
    let socket: PipeSocketLike
    try {
      if (this.options.socket !== undefined) {
        socket = this.options.socket
      } else {
        const connectFn =
          this.options.connect ??
          ((pipeName: string) => netConnect(pipeName) as unknown as PipeSocketLike)
        socket = connectFn(this.options.pipeName)
      }
    } catch {
      this.failConnect('connect-failed', pipeError('connection-closed'))
      return promise
    }
    this.socket = socket
    this.decoder = new PipeFrameDecoder(this.maxFrameBytes)
    this.reassembler = new PipeChunkReassembler({ maxMessageBytes: this.maxMessageBytes })
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('connect', () => this.onConnect())
    socket.on('close', () => this.handleDisconnect('closed', pipeError('connection-closed')))
    socket.on('end', () => this.handleDisconnect('closed', pipeError('connection-closed')))
    socket.on('error', () => this.handleDisconnect('error', pipeError('connection-closed')))
    return promise
  }

  notify(
    event: string,
    params?: unknown,
    body?: Uint8Array,
    options: { maxMessageBytes?: number } = {}
  ): Promise<void> {
    if (this.stateValue === 'dead' || this.stateValue === 'closed')
      return Promise.reject(pipeError('session-dead'))
    if (this.stateValue !== 'ready' || this.writer === null)
      return Promise.reject(pipeError('not-connected'))
    if (typeof event !== 'string' || event.length === 0 || event.length > 1024)
      return Promise.reject(pipeError('invalid-request'))
    const header: PipeJsonObject = { t: 'ntf', event }
    if (params !== undefined) header.params = params
    const limit = options.maxMessageBytes ?? this.maxMessageBytes
    let encoded: ReturnType<typeof encodePipeMessageFrames>
    try {
      encoded = encodePipeMessageFrames(header, body, {
        groupId: this.nextGroupId++,
        maxMessageBytes: limit,
        maxFrameBytes: this.maxFrameBytes
      })
    } catch (error) {
      const code = error instanceof PipeRpcError ? error.code : 'invalid-request'
      return Promise.reject(
        pipeError(
          code === 'message-too-large' || code === 'frame-too-large' ? code : 'invalid-request'
        )
      )
    }
    return this.writer.enqueue(encoded.frames).catch((error: unknown) => {
      const code = error instanceof PipeRpcError ? error.code : 'connection-closed'
      throw pipeError(
        code === 'outbound-backpressure' || code === 'connection-closed'
          ? code
          : 'connection-closed'
      )
    })
  }

  close(): void {
    if (this.stateValue === 'closed' || this.stateValue === 'dead') return
    this.stateValue = 'closed'
    this.failureValue = pipeError('connection-closed')
    this.disconnectNotified = true
    this.abortActiveHandlers()
    this.clearConnectTimer()
    this.writer?.fail(pipeError('connection-closed'))
    this.reassembler?.clear()
    try {
      this.socket?.destroy()
    } catch {
      /* ignored */
    }
    if (this.connectReject !== undefined) {
      this.connectReject(pipeError('connection-closed'))
      this.connectReject = undefined as unknown as (error: PipeRpcError) => void
    }
  }

  private onConnect(): void {
    if (this.stateValue !== 'connecting' || this.socket === null) return
    this.clearConnectTimer()
    let hello: Buffer
    try {
      hello = encodePipeFrame(
        { t: 'hello', nonce: this.options.nonce },
        undefined,
        this.maxFrameBytes
      )
    } catch {
      this.failConnect('connect-failed', pipeError('handshake-failed'))
      return
    }
    try {
      this.socket.write(hello)
    } catch {
      this.failConnect('connect-failed', pipeError('connection-closed'))
      return
    }
    this.stateValue = 'ready'
    this.writer = new PipeOutboundQueue(this.socket, { maxQueuedBytes: this.maxOutboundQueueBytes })
    const resolve = this.connectResolve
    this.connectResolve = undefined as unknown as () => void
    this.connectReject = undefined as unknown as (error: PipeRpcError) => void
    resolve()
  }

  private onData(chunk: Buffer): void {
    if (this.stateValue !== 'ready' || this.decoder === null) return
    let frames: PipeLogicalMessage[]
    try {
      frames = this.decoder.push(chunk)
    } catch (error) {
      this.protocolFailure(error instanceof PipeRpcError ? error : pipeError('protocol-error'))
      return
    }
    for (const frame of frames) {
      if (this.stateValue !== 'ready') return
      try {
        this.routeFrame(frame)
      } catch (error) {
        this.protocolFailure(error instanceof PipeRpcError ? error : pipeError('protocol-error'))
        return
      }
    }
  }

  private routeFrame(frame: PipeLogicalMessage): void {
    if (frame.header.t === 'chunk') {
      this.handleChunkFrame(frame)
      return
    }
    this.processLogicalMessage(frame.header, frame.body)
  }

  private processLogicalMessage(header: PipeJsonObject, body: Buffer): void {
    if (header.t === 'req') {
      this.handleRequestMessage(header, body)
      return
    }
    if (header.t === 'cancel') {
      this.handleCancel(header)
      return
    }
    throw pipeError('protocol-error')
  }

  private handleChunkFrame(frame: PipeLogicalMessage): void {
    const header = frame.header
    const routeId = header.r
    if (typeof routeId !== 'number' || !Number.isSafeInteger(routeId) || routeId <= 0)
      throw pipeError('protocol-error')
    if (header.m !== undefined && (typeof header.m !== 'string' || header.m.length === 0))
      throw pipeError('protocol-error')
    if (!this.activeChunkRequestIds.has(routeId)) {
      if (this.seenRequestIds.has(routeId)) throw pipeError('protocol-error')
      this.activeChunkRequestIds.add(routeId)
    }
    const methodHint = typeof header.m === 'string' ? header.m : undefined
    const limit = methodHint !== undefined ? this.limitForMethod(methodHint) : this.maxMessageBytes
    const result = this.reassembler!.accept(header, frame.body, limit)
    if (result.status === 'discarded') {
      if (result.started) {
        this.rememberRequestId(routeId)
        this.sendErrorResponse(routeId, 'message-too-large')
      }
      if (result.done === true) this.activeChunkRequestIds.delete(routeId)
      return
    }
    if (result.status === 'complete') {
      this.activeChunkRequestIds.delete(routeId)
      const id = result.message.header.id
      if (id !== routeId) throw pipeError('protocol-error')
      this.processLogicalMessage(result.message.header, result.message.body)
    }
  }

  private handleCancel(header: PipeJsonObject): void {
    const id = header.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
      throw pipeError('protocol-error')
    this.cancelCountValue += 1
    if (this.canceledIds.size >= MAX_SEEN_REQUEST_IDS) {
      const oldest = this.canceledIds.values().next()
      if (!oldest.done) this.canceledIds.delete(oldest.value)
    }
    this.canceledIds.add(id)
    this.activeControllers.get(id)?.abort()
    try {
      this.options.onCancel?.(id)
    } catch {
      /* callback errors are ignored */
    }
  }

  private handleRequestMessage(header: PipeJsonObject, body: Buffer): void {
    const id = header.id
    const method = header.method
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      typeof method !== 'string' ||
      method.length === 0 ||
      method.length > 1024
    )
      throw pipeError('protocol-error')
    if (this.seenRequestIds.has(id)) throw pipeError('protocol-error')
    this.rememberRequestId(id)
    const limit = this.limitForMethod(method)
    if (pipeMessageBytes(header, body) > limit) {
      this.sendErrorResponse(id, 'message-too-large')
      return
    }
    const handler = this.handlers[method]
    if (handler === undefined) {
      this.sendErrorResponse(id, 'method-not-found')
      return
    }
    void this.runHandler(handler, id, method, header.params, body)
  }

  private async runHandler(
    handler: PipeRequestHandler,
    id: number,
    method: string,
    params: unknown,
    body: Buffer
  ): Promise<void> {
    const controller = new AbortController()
    this.activeControllers.set(id, controller)
    const context: PipeHandlerContext = {
      id,
      body,
      signal: controller.signal,
      isCancelled: () => this.canceledIds.has(id)
    }
    let outcome: PipeHandlerResult
    try {
      outcome = await handler(params, context)
    } catch {
      this.activeControllers.delete(id)
      this.sendErrorResponse(id, 'handler-error')
      return
    }
    this.activeControllers.delete(id)
    let resultValue: unknown
    let responseBody: Buffer | undefined
    if (outcome !== undefined) {
      if (!isPlainObject(outcome)) {
        this.sendErrorResponse(id, 'handler-error')
        return
      }
      const keys = Object.keys(outcome)
      if (keys.some((key) => key !== 'result' && key !== 'body')) {
        this.sendErrorResponse(id, 'handler-error')
        return
      }
      resultValue = outcome.result
      if (outcome.body !== undefined) {
        if (!(outcome.body instanceof Uint8Array)) {
          this.sendErrorResponse(id, 'handler-error')
          return
        }
        responseBody = Buffer.from(outcome.body)
      }
    }
    if (this.stateValue !== 'ready' || this.writer === null) return
    const responseHeader: PipeJsonObject = { t: 'res', id, ok: true }
    if (resultValue !== undefined) responseHeader.result = resultValue
    let encoded: ReturnType<typeof encodePipeMessageFrames>
    try {
      encoded = encodePipeMessageFrames(responseHeader, responseBody, {
        groupId: this.nextGroupId++,
        routeId: id,
        maxMessageBytes: this.limitForMethod(method),
        maxFrameBytes: this.maxFrameBytes
      })
    } catch (error) {
      const code = error instanceof PipeRpcError ? error.code : 'internal-error'
      this.sendErrorResponse(
        id,
        code === 'message-too-large' ? 'message-too-large' : 'internal-error'
      )
      return
    }
    try {
      await this.writer.enqueue(encoded.frames)
    } catch (error) {
      if (this.stateValue !== 'ready') return
      const code = error instanceof PipeRpcError ? error.code : 'connection-closed'
      if (code === 'connection-closed') {
        this.handleDisconnect('closed', pipeError('connection-closed'))
        return
      }
      this.sendErrorResponse(id, 'outbound-backpressure')
    }
  }

  private sendErrorResponse(id: number, code: string): void {
    if (this.stateValue !== 'ready' || this.writer === null) return
    const message = PIPE_ERROR_MESSAGES[code] ?? PIPE_ERROR_MESSAGES['internal-error']
    const header: PipeJsonObject = { t: 'res', id, ok: false, error: { code, message } }
    let frames: Buffer[]
    try {
      frames = encodePipeMessageFrames(header, undefined, {
        maxMessageBytes: this.maxMessageBytes,
        maxFrameBytes: this.maxFrameBytes
      }).frames
    } catch {
      return
    }
    void this.writer.enqueue(frames).catch((error: unknown) => {
      const failure = error instanceof PipeRpcError ? error : pipeError('connection-closed')
      if (failure.code === 'connection-closed')
        this.handleDisconnect('closed', pipeError('connection-closed'))
    })
  }

  private limitForMethod(method: string): number {
    const configured = this.methodLimits[method]
    return configured !== undefined ? configured : this.maxMessageBytes
  }

  private rememberRequestId(id: number): void {
    if (this.seenRequestIds.size >= MAX_SEEN_REQUEST_IDS) {
      const oldest = this.seenRequestIds.values().next()
      if (!oldest.done) this.seenRequestIds.delete(oldest.value)
    }
    this.seenRequestIds.add(id)
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private failConnect(reason: PipeClientDisconnectReason, error: PipeRpcError): void {
    if (this.stateValue !== 'connecting') return
    this.stateValue = 'dead'
    this.failureValue = error
    this.abortActiveHandlers()
    this.clearConnectTimer()
    try {
      this.socket?.destroy()
    } catch {
      /* ignored */
    }
    if (this.connectReject !== undefined) {
      const reject = this.connectReject
      this.connectReject = undefined as unknown as (error: PipeRpcError) => void
      this.connectResolve = undefined as unknown as () => void
      reject(error)
    }
    this.fireDisconnected(reason)
  }

  private protocolFailure(error: PipeRpcError): void {
    if (this.stateValue === 'dead' || this.stateValue === 'closed') return
    this.failWith(error, 'protocol')
  }

  private handleDisconnect(reason: PipeClientDisconnectReason, error: PipeRpcError): void {
    if (this.stateValue === 'dead' || this.stateValue === 'closed') return
    if (this.stateValue === 'connecting') {
      this.failConnect(reason, error)
      return
    }
    this.failWith(error, reason)
  }

  private failWith(error: PipeRpcError, reason: PipeClientDisconnectReason): void {
    if (this.stateValue === 'dead' || this.stateValue === 'closed') return
    this.stateValue = 'dead'
    this.failureValue = error
    this.abortActiveHandlers()
    this.clearConnectTimer()
    this.writer?.fail(pipeError('connection-closed'))
    this.reassembler?.clear()
    try {
      this.socket?.destroy()
    } catch {
      /* ignored */
    }
    this.fireDisconnected(reason)
  }

  private abortActiveHandlers(): void {
    const controllers = [...this.activeControllers.values()]
    this.activeControllers.clear()
    for (const controller of controllers) controller.abort()
  }

  private fireDisconnected(reason: PipeClientDisconnectReason): void {
    if (this.disconnectNotified) return
    this.disconnectNotified = true
    try {
      this.options.onDisconnected?.(reason)
    } catch {
      /* callback errors are ignored */
    }
  }
}

export type { EncodeMessageOptions }
