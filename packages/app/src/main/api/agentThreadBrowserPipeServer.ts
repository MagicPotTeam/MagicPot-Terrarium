/**
 * MAIN-side named-pipe RPC server for the browser child (B6a).
 *
 * - Creates `\\.\pipe\magicpot-browser-<32hex>` (server creates/listens BEFORE the launcher
 *   spawns the child), accepts ONLY the first connection and immediately stops listening.
 * - First frame must be `{t:'hello', nonce}`; nonce is compared with crypto.timingSafeEqual.
 *   Handshake (connect + hello) has a 15s timeout. Any failure closes the connection and marks
 *   the session dead (fail-closed, no retry).
 * - MAIN -> child requests: `{t:'req', id, method, params?}` (+ optional binary body);
 *   child -> MAIN responses: `{t:'res', id, ok, result? | error:{code,message}}` (+ binary body);
 *   child -> MAIN notifications: `{t:'ntf', event, params?}` (+ optional binary body).
 * - Unknown / late responses are dropped and counted; in-flight requests are capped; every
 *   request requires a caller timeout (max 120s) and sends a cancel frame on timeout.
 * - Protocol violations (bad frame, frame-too-large, unknown type, duplicate id, bad chunk
 *   order) close the connection and reject all pending requests with the fixed `protocol-error`.
 */

import { timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:net'
import {
  encodePipeFrame,
  encodePipeMessageFrames,
  isPlainObject,
  pipeError,
  pipeMessageBytes,
  BROWSER_PIPE_DEFAULT_MAX_OUTBOUND_QUEUE_BYTES,
  BROWSER_PIPE_HANDSHAKE_TIMEOUT_MS,
  BROWSER_PIPE_NAME_SUFFIX,
  BROWSER_PIPE_NONCE_PATTERN,
  BROWSER_PIPE_PREFIX,
  PipeChunkReassembler,
  PipeFrameDecoder,
  PipeOutboundQueue,
  PipeRpcError,
  PIPE_DEFAULT_MAX_MESSAGE_BYTES,
  PIPE_MAX_FRAME_BYTES,
  type PipeJsonObject,
  type PipeLogicalMessage,
  type PipeSocketLike
} from './agentThreadBrowserPipeCodec'

export {
  BROWSER_PIPE_DEFAULT_MAX_OUTBOUND_QUEUE_BYTES,
  BROWSER_PIPE_HANDSHAKE_TIMEOUT_MS,
  BROWSER_PIPE_NAME_SUFFIX,
  BROWSER_PIPE_NONCE_PATTERN,
  BROWSER_PIPE_PREFIX
}

export const BROWSER_PIPE_DEFAULT_MAX_IN_FLIGHT = 8
export const BROWSER_PIPE_DEFAULT_NOTIFICATION_QUEUE = 64
export const BROWSER_PIPE_DEFAULT_MAX_NOTIFICATION_BYTES = 64 * 1024
export const BROWSER_PIPE_DEFAULT_MAX_NOTIFICATION_QUEUE_BYTES = 1024 * 1024
export const BROWSER_PIPE_MAX_NOTIFICATION_QUEUE_BYTES = 64 * 1024 * 1024
export const BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT = 'pipe-notification-overflow'

export type BrowserPipeServerState =
  'idle' | 'listening' | 'handshaking' | 'ready' | 'dead' | 'closed'

export type BrowserPipeServerOptions = Readonly<{
  pipeName: string
  nonce: string
  handshakeTimeoutMs?: number
  maxFrameBytes?: number
  maxMessageBytes?: number
  methodLimits?: Readonly<Record<string, number>>
  maxInFlight?: number
  maxReservedInFlight?: number
  maxOutboundQueueBytes?: number
  maxNotificationQueue?: number
  maxNotificationBytes?: number
  maxNotificationQueueBytes?: number
}>

export type BrowserPipeRequestOptions = Readonly<{
  timeoutMs: number | null
  body?: Uint8Array
  maxMessageBytes?: number
  signal?: AbortSignal
  cancelGraceMs?: number
  reserved?: boolean
}>

export type BrowserPipeResponse = Readonly<{
  result: unknown
  body: Buffer
}>

export type BrowserPipeNotification = Readonly<{
  event: string
  params?: unknown
  body: Buffer | null
}>

type PendingRequest = {
  method: string
  resolve: (value: BrowserPipeResponse) => void
  reject: (error: PipeRpcError) => void
  timer: ReturnType<typeof setTimeout> | null
  graceTimer: ReturnType<typeof setTimeout> | null
  limitBytes: number
  reserved: boolean
  signal?: AbortSignal
  abortListener?: () => void
  aborted?: boolean
}

const validateAttachment = (options: BrowserPipeServerOptions): void => {
  if (
    typeof options.pipeName !== 'string' ||
    !options.pipeName.startsWith(BROWSER_PIPE_PREFIX) ||
    !BROWSER_PIPE_NAME_SUFFIX.test(options.pipeName.slice(BROWSER_PIPE_PREFIX.length))
  )
    throw pipeError('protocol-error')
  if (typeof options.nonce !== 'string' || !BROWSER_PIPE_NONCE_PATTERN.test(options.nonce))
    throw pipeError('protocol-error')
}

export class BrowserPipeServer {
  private readonly options: BrowserPipeServerOptions
  private readonly handshakeTimeoutMs: number
  private readonly maxFrameBytes: number
  private readonly maxMessageBytes: number
  private readonly methodLimits: Readonly<Record<string, number>>
  private readonly maxInFlight: number
  private readonly maxReservedInFlight: number
  private readonly maxOutboundQueueBytes: number
  private readonly maxNotificationQueue: number
  private readonly maxNotificationBytes: number
  private readonly maxNotificationQueueBytes: number

  private stateValue: BrowserPipeServerState = 'idle'
  private failureValue: PipeRpcError | null = null
  private netServer: Server | null = null
  private acceptedSocket: PipeSocketLike | null = null
  private decoder: PipeFrameDecoder | null = null
  private reassembler: PipeChunkReassembler | null = null
  private writer: PipeOutboundQueue | null = null
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null
  private handshakeSettled = false
  private handshakeResolve!: () => void
  private handshakeReject!: (error: PipeRpcError) => void
  private readonly handshakePromise: Promise<void>
  private readonly pending = new Map<number, PendingRequest>()
  private nextRequestId = 1
  private nextGroupId = 1
  private notifications: BrowserPipeNotification[] = []
  private notificationBytes = 0
  private overflowNoticeQueued = false
  private droppedNotifications = 0
  private lateResponses = 0
  private timeouts = 0
  private cancelTimeouts = 0
  private notificationListener: ((notification: BrowserPipeNotification) => void) | null = null
  private terminationListener: ((failure: PipeRpcError) => void) | null = null

  constructor(options: BrowserPipeServerOptions) {
    validateAttachment(options)
    this.options = options
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? BROWSER_PIPE_HANDSHAKE_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? PIPE_MAX_FRAME_BYTES
    this.maxMessageBytes = options.maxMessageBytes ?? PIPE_DEFAULT_MAX_MESSAGE_BYTES
    if (!Number.isSafeInteger(this.maxMessageBytes) || this.maxMessageBytes < 1)
      throw new Error('Invalid browser pipe message limit.')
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
    const maxNotificationBytes =
      options.maxNotificationBytes ??
      Math.min(BROWSER_PIPE_DEFAULT_MAX_NOTIFICATION_BYTES, this.maxMessageBytes)
    if (
      !Number.isSafeInteger(maxNotificationBytes) ||
      maxNotificationBytes < 1 ||
      maxNotificationBytes > this.maxMessageBytes
    )
      throw new Error('Invalid browser pipe notification limit.')
    this.maxNotificationBytes = maxNotificationBytes
    const maxNotificationQueueBytes =
      options.maxNotificationQueueBytes ?? BROWSER_PIPE_DEFAULT_MAX_NOTIFICATION_QUEUE_BYTES
    if (
      !Number.isSafeInteger(maxNotificationQueueBytes) ||
      maxNotificationQueueBytes < 1 ||
      maxNotificationQueueBytes > BROWSER_PIPE_MAX_NOTIFICATION_QUEUE_BYTES
    )
      throw new Error('Invalid browser pipe notification queue bytes limit.')
    this.maxNotificationQueueBytes = maxNotificationQueueBytes
    this.maxInFlight = options.maxInFlight ?? BROWSER_PIPE_DEFAULT_MAX_IN_FLIGHT
    const maxReservedInFlight = options.maxReservedInFlight ?? 4
    if (
      !Number.isInteger(maxReservedInFlight) ||
      maxReservedInFlight < 0 ||
      maxReservedInFlight > 64
    )
      throw new Error('Invalid browser pipe max reserved in-flight.')
    this.maxReservedInFlight = maxReservedInFlight
    this.maxOutboundQueueBytes =
      options.maxOutboundQueueBytes ?? BROWSER_PIPE_DEFAULT_MAX_OUTBOUND_QUEUE_BYTES
    this.maxNotificationQueue = Math.max(
      2,
      options.maxNotificationQueue ?? BROWSER_PIPE_DEFAULT_NOTIFICATION_QUEUE
    )
    this.handshakePromise = new Promise<void>((resolve, reject) => {
      this.handshakeResolve = resolve
      this.handshakeReject = reject
    })
    void this.handshakePromise.catch(() => undefined)
  }

  get state(): BrowserPipeServerState {
    return this.stateValue
  }

  get failure(): PipeRpcError | null {
    return this.failureValue
  }

  get inFlightCount(): number {
    return this.pending.size
  }

  get lateResponseCount(): number {
    return this.lateResponses
  }

  get timeoutCount(): number {
    return this.timeouts
  }

  get cancelTimeoutCount(): number {
    return this.cancelTimeouts
  }

  get notificationOverflowCount(): number {
    return this.droppedNotifications
  }

  get pipeName(): string {
    return this.options.pipeName
  }

  /** Creates and listens on the named pipe. Rejects (fail-closed) if the name is taken. */
  listen(): Promise<void> {
    if (this.stateValue !== 'idle') return Promise.reject(pipeError('protocol-error'))
    this.stateValue = 'listening'
    return new Promise<void>((resolve, reject) => {
      let server: Server
      try {
        server = createServer((socket) => {
          this.acceptSocket(socket as unknown as PipeSocketLike)
        })
      } catch {
        this.stateValue = 'dead'
        this.failureValue = pipeError('pipe-unavailable')
        reject(pipeError('pipe-unavailable'))
        this.notifyTerminated(this.failureValue)
        return
      }
      this.netServer = server
      const onError = (): void => {
        if (this.stateValue === 'listening') {
          this.stateValue = 'dead'
          this.failureValue = pipeError('pipe-unavailable')
          try {
            server.close()
          } catch {
            /* not listening */
          }
          reject(pipeError('pipe-unavailable'))
          this.notifyTerminated(this.failureValue)
        }
      }
      server.once('error', onError)
      server.listen(this.options.pipeName, () => {
        server.removeListener('error', onError)
        server.on('error', () => undefined)
        if (this.stateValue !== 'listening') return
        this.startHandshakeTimer()
        resolve()
      })
    })
  }

  /** Test seam / duplex transport: attach an already-connected socket instead of listen(). */
  attachSocket(socket: PipeSocketLike): void {
    if (this.stateValue === 'idle') this.stateValue = 'listening'
    this.acceptSocket(socket)
  }

  waitForHandshake(): Promise<void> {
    return this.handshakePromise
  }

  request(
    method: string,
    params?: unknown,
    options: BrowserPipeRequestOptions = { timeoutMs: null }
  ): Promise<BrowserPipeResponse> {
    if (this.stateValue === 'dead' || this.stateValue === 'closed')
      return Promise.reject(pipeError('session-dead'))
    if (this.stateValue !== 'ready') return Promise.reject(pipeError('not-connected'))
    if (typeof method !== 'string' || method.length === 0 || method.length > 1024)
      return Promise.reject(pipeError('invalid-request'))
    const timeoutMs = options.timeoutMs
    if (timeoutMs !== null) {
      if (
        typeof timeoutMs !== 'number' ||
        !Number.isFinite(timeoutMs) ||
        Math.floor(timeoutMs) !== timeoutMs ||
        timeoutMs < 1 ||
        timeoutMs > 2_147_483_647
      )
        return Promise.reject(pipeError('invalid-timeout'))
    }
    const signal = options.signal
    if (signal !== undefined) {
      if (
        typeof (signal as { addEventListener?: unknown }).addEventListener !== 'function' ||
        typeof (signal as { removeEventListener?: unknown }).removeEventListener !== 'function'
      )
        return Promise.reject(pipeError('invalid-request'))
      if (signal.aborted) return Promise.reject(pipeError('cancelled'))
    }
    const cancelGraceMs = options.cancelGraceMs ?? 5500
    if (!Number.isInteger(cancelGraceMs) || cancelGraceMs < 1 || cancelGraceMs > 120000)
      return Promise.reject(pipeError('invalid-request'))
    if (options.reserved !== undefined && typeof options.reserved !== 'boolean')
      return Promise.reject(pipeError('invalid-request'))
    const reserved = options.reserved === true
    let reservedCount = 0
    for (const entry of this.pending.values()) if (entry.reserved) reservedCount += 1
    const normalCount = this.pending.size - reservedCount
    if (reserved) {
      if (
        reservedCount >= this.maxReservedInFlight ||
        this.pending.size >= this.maxInFlight + this.maxReservedInFlight
      )
        return Promise.reject(pipeError('in-flight-limit'))
    } else if (
      normalCount >= this.maxInFlight ||
      this.pending.size >= this.maxInFlight + this.maxReservedInFlight
    ) {
      return Promise.reject(pipeError('in-flight-limit'))
    }
    if (options.maxMessageBytes !== undefined) {
      if (
        typeof options.maxMessageBytes !== 'number' ||
        !Number.isSafeInteger(options.maxMessageBytes) ||
        options.maxMessageBytes < 1 ||
        options.maxMessageBytes > this.maxMessageBytes
      )
        return Promise.reject(pipeError('invalid-request'))
    }
    const limit = options.maxMessageBytes ?? this.limitForMethod(method)
    if (!Number.isSafeInteger(limit) || limit <= 0)
      return Promise.reject(pipeError('invalid-request'))
    const id = this.nextRequestId++
    const groupId = this.nextGroupId++
    const header: PipeJsonObject = { t: 'req', id, method }
    if (params !== undefined) header.params = params
    let encoded: ReturnType<typeof encodePipeMessageFrames>
    try {
      encoded = encodePipeMessageFrames(header, options.body, {
        groupId,
        routeId: id,
        method,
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
    return new Promise<BrowserPipeResponse>((resolve, reject) => {
      const entry: PendingRequest = {
        method,
        resolve,
        reject,
        timer: null,
        graceTimer: null,
        limitBytes: limit,
        reserved,
        ...(signal === undefined ? {} : { signal })
      }
      if (signal !== undefined) {
        const abortListener = (): void => {
          if (this.pending.get(id) !== entry || entry.aborted === true) return
          entry.aborted = true
          if (entry.timer !== null) {
            clearTimeout(entry.timer)
            entry.timer = null
          }
          this.sendCancel(id)
          entry.graceTimer = setTimeout(() => this.onCancelGraceTimeout(id, entry), cancelGraceMs)
        }
        entry.abortListener = abortListener
        signal.addEventListener('abort', abortListener, { once: true })
      }
      if (timeoutMs !== null) entry.timer = setTimeout(() => this.onRequestTimeout(id), timeoutMs)
      this.pending.set(id, entry)
      const writer = this.writer
      if (writer === null) {
        this.pending.delete(id)
        this.clearPending(entry)
        reject(pipeError('not-connected'))
        return
      }
      void writer.enqueue(encoded.frames).catch((error: unknown) => {
        const current = this.pending.get(id)
        if (current !== entry) return
        this.pending.delete(id)
        this.clearPending(entry)
        const code = error instanceof PipeRpcError ? error.code : 'connection-closed'
        reject(
          pipeError(
            code === 'outbound-backpressure' || code === 'connection-closed'
              ? code
              : 'connection-closed'
          )
        )
      })
    })
  }

  /** Attach the single notification listener; queued notifications are flushed synchronously first. */
  onNotification(listener: (notification: BrowserPipeNotification) => void): () => void {
    if (this.notificationListener !== null)
      throw new Error('A notification listener is already attached.')
    this.notificationListener = listener
    const queued = this.takeNotifications()
    for (const notification of queued) this.deliverNotification(listener, notification)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.notificationListener === listener) this.notificationListener = null
    }
  }

  /** Attach the single termination listener; called once synchronously when state first becomes dead/closed. */
  onTerminated(listener: (failure: PipeRpcError) => void): () => void {
    if (this.terminationListener !== null)
      throw new Error('A termination listener is already attached.')
    this.terminationListener = listener
    let active = true
    const unsubscribe = (): void => {
      if (!active) return
      active = false
      if (this.terminationListener === listener) this.terminationListener = null
    }
    if (this.stateValue === 'dead' || this.stateValue === 'closed') {
      const failure = this.failureValue
      if (failure !== null) {
        queueMicrotask(() => {
          if (!active) return
          this.deliverTermination(listener, failure)
        })
      }
    }
    return unsubscribe
  }

  /** Drain queued notifications (bounded queue; overflow emits one fixed overflow notice). */
  takeNotifications(): BrowserPipeNotification[] {
    const out = this.notifications
    this.notifications = []
    this.notificationBytes = 0
    this.overflowNoticeQueued = false
    return out
  }

  /** Close the session synchronously; pending requests reject with `connection-closed`. */
  close(): void {
    if (this.stateValue === 'closed' || this.stateValue === 'dead') return
    this.stateValue = 'closed'
    this.failureValue = pipeError('connection-closed')
    this.clearHandshakeTimer()
    if (!this.handshakeSettled) {
      this.handshakeSettled = true
      this.handshakeReject(pipeError('handshake-failed'))
    }
    this.rejectAllPending(pipeError('connection-closed'))
    this.writer?.fail(pipeError('connection-closed'))
    this.reassembler?.clear()
    try {
      this.acceptedSocket?.destroy()
    } catch {
      /* already gone */
    }
    try {
      this.netServer?.close()
    } catch {
      /* already closed */
    }
    this.notifyTerminated(this.failureValue ?? pipeError('connection-closed'))
  }

  private limitForMethod(method: string): number {
    const configured = this.methodLimits[method]
    return configured !== undefined ? configured : this.maxMessageBytes
  }

  private startHandshakeTimer(): void {
    if (this.handshakeTimer !== null || this.handshakeSettled) return
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null
      this.failHandshake()
    }, this.handshakeTimeoutMs)
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
  }

  private acceptSocket(socket: PipeSocketLike): void {
    if (
      this.acceptedSocket !== null ||
      (this.stateValue !== 'listening' && this.stateValue !== 'handshaking')
    ) {
      try {
        socket.destroy()
      } catch {
        /* ignored */
      }
      return
    }
    this.acceptedSocket = socket
    this.stateValue = 'handshaking'
    try {
      this.netServer?.close()
    } catch {
      /* already closed */
    }
    this.netServer = null
    this.startHandshakeTimer()
    this.decoder = new PipeFrameDecoder(this.maxFrameBytes)
    this.reassembler = new PipeChunkReassembler({ maxMessageBytes: this.maxMessageBytes })
    this.writer = new PipeOutboundQueue(socket, { maxQueuedBytes: this.maxOutboundQueueBytes })
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('close', () => this.onSocketClosed())
    socket.on('end', () => this.onSocketClosed())
    socket.on('error', () => this.onSocketClosed())
  }

  private onData(chunk: Buffer): void {
    if (this.stateValue !== 'handshaking' && this.stateValue !== 'ready') return
    let frames: PipeLogicalMessage[]
    try {
      frames = this.decoder!.push(chunk)
    } catch (error) {
      this.protocolFailure(error instanceof PipeRpcError ? error : pipeError('protocol-error'))
      return
    }
    for (const frame of frames) {
      if (this.stateValue === 'handshaking') {
        if (!this.completeHandshake(frame)) return
        continue
      }
      if (this.stateValue !== 'ready') return
      try {
        this.routeFrame(frame)
      } catch (error) {
        this.protocolFailure(error instanceof PipeRpcError ? error : pipeError('protocol-error'))
        return
      }
    }
  }

  private completeHandshake(frame: PipeLogicalMessage): boolean {
    const header = frame.header
    if (header.t !== 'hello' || typeof header.nonce !== 'string' || frame.body.length !== 0) {
      this.failHandshake()
      return false
    }
    const supplied = Buffer.from(header.nonce, 'utf8')
    const expected = Buffer.from(this.options.nonce, 'utf8')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      this.failHandshake()
      return false
    }
    this.clearHandshakeTimer()
    this.stateValue = 'ready'
    if (!this.handshakeSettled) {
      this.handshakeSettled = true
      this.handshakeResolve()
    }
    return true
  }

  private routeFrame(frame: PipeLogicalMessage): void {
    if (frame.header.t === 'chunk') {
      this.handleChunkFrame(frame)
      return
    }
    this.processLogicalMessage(frame.header, frame.body)
  }

  private processLogicalMessage(header: PipeJsonObject, body: Buffer): void {
    if (header.t === 'res') {
      this.handleResponse(header, body)
      return
    }
    if (header.t === 'ntf') {
      this.handleNotification(header, body)
      return
    }
    throw pipeError('protocol-error')
  }

  private handleChunkFrame(frame: PipeLogicalMessage): void {
    const header = frame.header
    const routeId = header.r
    const reassembler = this.reassembler!
    if (typeof routeId === 'number' && Number.isSafeInteger(routeId)) {
      const pending = this.pending.get(routeId)
      if (pending === undefined) {
        const result = reassembler.accept(header, frame.body, 0)
        if (result.status === 'discarded' && result.started) this.lateResponses += 1
        return
      }
      const result = reassembler.accept(header, frame.body, pending.limitBytes)
      if (result.status === 'discarded') {
        if (result.started) {
          const current = this.pending.get(routeId)
          if (current !== undefined) {
            this.pending.delete(routeId)
            this.clearPending(current)
            current.reject(pipeError('message-too-large'))
            this.sendCancel(routeId)
          }
        }
        return
      }
      if (result.status === 'complete') {
        this.processLogicalMessage(result.message.header, result.message.body)
      }
      return
    }
    if (routeId !== undefined) throw pipeError('protocol-error')
    const result = reassembler.accept(header, frame.body, this.maxNotificationBytes)
    if (result.status === 'discarded') {
      if (result.started) this.dropNotification()
      return
    }
    if (result.status === 'complete') {
      if (result.message.header.t !== 'ntf') throw pipeError('protocol-error')
      this.handleNotification(result.message.header, result.message.body)
    }
  }

  private handleResponse(header: PipeJsonObject, body: Buffer): void {
    const id = header.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
      throw pipeError('protocol-error')
    const ok = header.ok
    if (ok !== true && ok !== false) throw pipeError('protocol-error')
    let errorCode = ''
    let errorMessage = ''
    if (ok === false) {
      const error = header.error
      if (
        !isPlainObject(error) ||
        typeof error.code !== 'string' ||
        error.code.length === 0 ||
        typeof error.message !== 'string'
      )
        throw pipeError('protocol-error')
      errorCode = error.code
      errorMessage = error.message
    }
    const pending = this.pending.get(id)
    if (pending === undefined) {
      this.lateResponses += 1
      return
    }
    if (pipeMessageBytes(header, body) > pending.limitBytes) {
      this.pending.delete(id)
      this.clearPending(pending)
      pending.reject(pipeError('message-too-large'))
      this.sendCancel(id)
      return
    }
    this.pending.delete(id)
    this.clearPending(pending)
    if (ok === true) {
      pending.resolve({ result: header.result, body })
    } else {
      pending.reject(new PipeRpcError(errorCode, errorMessage))
    }
  }

  private handleNotification(header: PipeJsonObject, body: Buffer): void {
    if (typeof header.event !== 'string' || header.event.length === 0)
      throw pipeError('protocol-error')
    const bytes = pipeMessageBytes(header, body)
    if (bytes > this.maxNotificationBytes) {
      this.dropNotification()
      return
    }
    this.enqueueNotification(header.event, header.params, body.length > 0 ? body : null, bytes)
  }

  private enqueueNotification(
    event: string,
    params: unknown,
    body: Buffer | null,
    bytes: number
  ): void {
    const notification: BrowserPipeNotification = { event, body }
    const frozen =
      params !== undefined
        ? Object.freeze({ ...notification, params })
        : Object.freeze(notification)
    if (this.notificationListener !== null) {
      this.deliverNotification(this.notificationListener, frozen)
      return
    }
    if (
      this.notifications.length < this.maxNotificationQueue - 1 &&
      this.notificationBytes + bytes <= this.maxNotificationQueueBytes
    ) {
      this.notifications.push(frozen)
      this.notificationBytes += bytes
      return
    }
    this.dropNotification()
  }

  private dropNotification(): void {
    this.droppedNotifications += 1
    if (this.notificationListener !== null) {
      this.deliverNotification(
        this.notificationListener,
        Object.freeze({ event: BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT, body: null })
      )
      return
    }
    if (!this.overflowNoticeQueued && this.notifications.length < this.maxNotificationQueue) {
      this.overflowNoticeQueued = true
      const notice = Object.freeze({ event: BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT, body: null })
      if (this.notificationListener !== null)
        this.deliverNotification(this.notificationListener, notice)
      else this.notifications.push(notice)
    }
  }

  private onRequestTimeout(id: number): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    this.clearPending(pending)
    this.timeouts += 1
    pending.reject(pipeError('request-timeout'))
    this.sendCancel(id)
  }

  private onCancelGraceTimeout(id: number, entry: PendingRequest): void {
    if (this.pending.get(id) !== entry) return
    this.pending.delete(id)
    this.clearPending(entry)
    this.timeouts += 1
    this.cancelTimeouts += 1
    entry.reject(pipeError('cancel-timeout'))
  }

  private clearPending(entry: PendingRequest): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (entry.graceTimer !== null) {
      clearTimeout(entry.graceTimer)
      entry.graceTimer = null
    }
    if (entry.signal !== undefined && entry.abortListener !== undefined) {
      entry.signal.removeEventListener('abort', entry.abortListener)
      entry.abortListener = undefined
    }
  }

  private deliverNotification(
    listener: (notification: BrowserPipeNotification) => void,
    notification: BrowserPipeNotification
  ): void {
    try {
      listener(notification)
    } catch {
      /* listener errors are ignored */
    }
  }

  private sendCancel(id: number): void {
    if (this.stateValue !== 'ready' || this.writer === null) return
    try {
      const frame = encodePipeFrame({ t: 'cancel', id }, undefined, this.maxFrameBytes)
      void this.writer.enqueue([frame]).catch(() => undefined)
    } catch {
      /* cancel is best-effort */
    }
  }

  private onSocketClosed(): void {
    if (this.stateValue === 'handshaking' || this.stateValue === 'listening') {
      this.failHandshake()
      return
    }
    if (this.stateValue !== 'ready') return
    this.terminate(pipeError('connection-closed'), pipeError('connection-closed'))
  }

  private failHandshake(): void {
    if (this.stateValue === 'dead' || this.stateValue === 'closed') return
    const wasReady = this.stateValue === 'ready'
    this.stateValue = 'dead'
    this.failureValue = pipeError('handshake-failed')
    this.clearHandshakeTimer()
    if (!this.handshakeSettled) {
      this.handshakeSettled = true
      this.handshakeReject(pipeError('handshake-failed'))
    }
    this.rejectAllPending(pipeError(wasReady ? 'connection-closed' : 'handshake-failed'))
    this.writer?.fail(pipeError('connection-closed'))
    this.reassembler?.clear()
    try {
      this.acceptedSocket?.destroy()
    } catch {
      /* ignored */
    }
    try {
      this.netServer?.close()
    } catch {
      /* ignored */
    }
    this.notifyTerminated(this.failureValue ?? pipeError('handshake-failed'))
  }

  private protocolFailure(error: PipeRpcError): void {
    this.terminate(error, pipeError('protocol-error'))
  }

  private terminate(failure: PipeRpcError, pendingError: PipeRpcError): void {
    if (this.stateValue === 'dead' || this.stateValue === 'closed') return
    this.stateValue = 'dead'
    this.failureValue = failure
    this.clearHandshakeTimer()
    if (!this.handshakeSettled) {
      this.handshakeSettled = true
      this.handshakeReject(pipeError('handshake-failed'))
    }
    this.rejectAllPending(pendingError)
    this.writer?.fail(pipeError('connection-closed'))
    this.reassembler?.clear()
    try {
      this.acceptedSocket?.destroy()
    } catch {
      /* ignored */
    }
    try {
      this.netServer?.close()
    } catch {
      /* ignored */
    }
    this.notifyTerminated(failure)
  }

  private deliverTermination(
    listener: (failure: PipeRpcError) => void,
    failure: PipeRpcError
  ): void {
    try {
      listener(failure)
    } catch {
      /* listener errors are ignored */
    }
  }

  private notifyTerminated(failure: PipeRpcError): void {
    const listener = this.terminationListener
    if (listener === null) return
    this.deliverTermination(listener, failure)
  }

  private rejectAllPending(error: PipeRpcError): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      this.clearPending(entry)
      entry.reject(error)
    }
  }
}
