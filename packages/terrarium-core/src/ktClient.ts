import http, { type IncomingMessage } from 'node:http'
import { WebSocket } from 'ws'
import { isKtPluginRefusal } from './ktPluginGuard'

export type KtConversation = { sessionId: string; creatureId: string }

export type KtContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

export type KtTurnEvent =
  | { type: 'text'; text: string }
  | { type: 'tool-start'; jobId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool-done'; jobId: string; name: string; output: string }
  | { type: 'tool-error'; jobId: string; name: string; error: string }

export type KtConfirmRequest = { id: string; prompt: string; detail: string }

/**
 * KohakuTerrarium runs a single text part that begins with a slash as a command
 * (`terrarium/creature/typed_input.py`, `typed_text`), also `/workspace`, which leaves the project.
 * With a space before it, it stays a message.
 */
const asMessage = (content: KtContentPart[]): KtContentPart[] => {
  const [part] = content
  return content.length === 1 && part?.type === 'text' && part.text.startsWith('/')
    ? [{ type: 'text', text: ` ${part.text}` }]
    : content
}

type KtClientOptions = {
  baseUrl: string
  hostToken: string
  stopTimeoutMs?: number
  /** How long a turn waits for the one before it to be let go of. */
  busyWaitMs?: number
}

type KtRunTurnOptions = {
  conversation: KtConversation
  content: KtContentPart[]
  signal: AbortSignal
  onEvent(event: KtTurnEvent): void
  confirm(request: KtConfirmRequest, signal: AbortSignal): Promise<boolean>
  onAccepted?(): void
}

export type KtTransportResponse = {
  status: number
  contentType?: string
  contentLength?: string
  /** Of an answer that holds a part of a file. */
  contentRange?: string
  acceptRanges?: string
  /** The name under which a download is kept. */
  contentDisposition?: string
  body: IncomingMessage
  /** The whole answer as text, without the token of KohakuTerrarium. */
  text(): Promise<string>
}

export type KtTransportSocket = {
  onOpen(listener: () => void): void
  onMessage(listener: (text: string) => void): void
  onClose(listener: () => void): void
  send(text: string): void
  close(): void
}

export type KtTransport = {
  /** Waits as long as KohakuTerrarium takes: some answers come only after a whole turn. */
  request(
    method: string,
    path: string,
    /** `range` is the part of a file that is asked for, as the header of that name says it. */
    options?: { body?: unknown; signal?: AbortSignal; range?: string }
  ): Promise<KtTransportResponse>
  openSocket(path: string): KtTransportSocket
  /** Whether the plugin that asks the user is there and switched on. Throws when unknown. */
  gateEnabled(conversation: KtConversation): Promise<boolean>
  /** Throws when unknown. */
  isProcessing(conversation: KtConversation): Promise<boolean>
}

// Weak ownership keeps connection credentials out of the transport's properties and exports.
const transports = new WeakMap<KtClient, KtTransport>()

function transportUrl(baseUrl: string, route: string, socket: boolean): URL {
  const prefix = socket ? '/ws/' : '/api/'
  // eslint-disable-next-line no-control-regex
  if (!route.startsWith(prefix) || /[\\\\\u0000-\u0020#]/.test(route)) {
    throw new Error('Invalid KT transport path.')
  }
  let base: URL
  let target: URL
  try {
    base = new URL(baseUrl)
    target = new URL(route, base)
  } catch {
    throw new Error('Invalid KT transport address.')
  }
  if (
    base.protocol !== 'http:' ||
    target.origin !== base.origin ||
    target.host !== base.host ||
    target.username !== '' ||
    target.password !== '' ||
    !target.pathname.startsWith(prefix)
  ) {
    throw new Error('Invalid KT transport address.')
  }
  if (socket) target.protocol = 'ws:'
  return target
}

/** Internal to terrarium-core; the package entry does not export this factory. */
export function createKtTransport(client: KtClient): KtTransport {
  const transport = transports.get(client)
  if (transport === undefined) throw new Error('KT transport is unavailable.')
  return transport
}

const DEFAULT_STOP_TIMEOUT_MS = 10_000
const DEFAULT_BUSY_WAIT_MS = 5000
const BUSY_ASK_MS = 200
const GATE_PLUGIN = 'magicpot_gate'
/**
 * KohakuTerrarium's server (uvicorn) closes a connection that lay idle for five seconds and does
 * not say so in its answer. Node keeps an idle connection of its own for just as long, so one that
 * is reused may have been closed the moment the request was written to it, and the request fails
 * with "socket hang up". On the loopback a new connection for every request costs nothing that is
 * noticed, so connections are not reused.
 */
const NO_KEEP_ALIVE = new http.Agent({ keepAlive: false })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const ownValue = (record: Record<string, unknown>, key: string): unknown => {
  if (!Object.hasOwn(record, key)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  return descriptor === undefined ? undefined : descriptor.value
}

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const stringValue = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const conversationKey = (conversation: KtConversation): string =>
  `${conversation.sessionId}\u0000${conversation.creatureId}`

const toolName = (raw: string): string => raw.replace(/\[[^\]]+\]$/, '')

const rawMessageText = (data: unknown): string | null => {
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

/**
 * What the user is told of a request that KohakuTerrarium refused. Why a plugin was refused it says
 * itself (`ktPluginGuard`), and the user needs that to act; of anything else only the status is told.
 */
async function whyNot(response: Response): Promise<string> {
  const failed = `KT request failed (${response.status}).`
  try {
    const told: unknown = JSON.parse(await response.text())
    if (isRecord(told) && typeof told.detail === 'string' && isKtPluginRefusal(told.detail))
      return told.detail
  } catch {
    // What cannot be read says nothing.
  }
  return failed
}

export class KtClient {
  private readonly baseUrl: string
  private readonly hostToken: string
  private readonly stopTimeoutMs: number
  private readonly busyWaitMs: number
  private readonly active = new Set<string>()

  constructor(options: KtClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.hostToken = options.hostToken
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
    this.busyWaitMs = options.busyWaitMs ?? DEFAULT_BUSY_WAIT_MS
    const { baseUrl, hostToken } = this
    const limited = <T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      ask(AbortSignal.timeout(this.stopTimeoutMs))
    transports.set(this, {
      request: (method, route, { body, signal, range } = {}) =>
        new Promise((resolve, reject) => {
          const failed = (): void => reject(new Error('KT request failed.'))
          // Bytes, such as an attached file, are sent as they are.
          const raw = Buffer.isBuffer(body)
          const payload =
            body === undefined ? undefined : raw ? body : Buffer.from(JSON.stringify(body))
          const request = http.request(
            transportUrl(baseUrl, route, false),
            {
              method,
              agent: NO_KEEP_ALIVE,
              headers: {
                'X-KT-Host-Token': hostToken,
                ...(range === undefined ? {} : { range }),
                ...(payload === undefined
                  ? {}
                  : {
                      'content-type': raw ? 'application/octet-stream' : 'application/json',
                      'content-length': payload.length
                    })
              },
              ...(signal === undefined ? {} : { signal })
            },
            (response) =>
              resolve({
                status: response.statusCode ?? 502,
                contentType: response.headers['content-type'],
                contentLength: response.headers['content-length'],
                contentRange: response.headers['content-range'],
                acceptRanges: response.headers['accept-ranges'],
                contentDisposition: response.headers['content-disposition'],
                body: response,
                text: async () => {
                  const chunks: Buffer[] = []
                  for await (const chunk of response) chunks.push(chunk as Buffer)
                  return this.sanitize(Buffer.concat(chunks).toString('utf8'))
                }
              })
          )
          request.on('error', failed)
          request.end(payload)
        }),
      openSocket: (route) => {
        const socket = new WebSocket(
          transportUrl(baseUrl, route, true),
          [`kt-token.${hostToken}`],
          { followRedirects: false, handshakeTimeout: this.stopTimeoutMs }
        )
        // A failure is followed by the close.
        socket.on('error', () => undefined)
        return {
          onOpen: (listener) => void socket.on('open', listener),
          onMessage: (listener) =>
            void socket.on('message', (data: unknown) => {
              const text = rawMessageText(data)
              if (text !== null) listener(this.sanitize(text))
            }),
          onClose: (listener) => void socket.on('close', () => listener()),
          send: (text) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(text, () => undefined)
          },
          close: () => socket.terminate()
        }
      },
      gateEnabled: (conversation) =>
        limited((signal) => this.checkPluginsEnabled(conversation, signal)),
      isProcessing: (conversation) =>
        limited((signal) => this.checkIsProcessing(conversation, signal))
    })
  }

  private sanitize(text: string): string {
    if (!this.hostToken) return text
    return text.split(this.hostToken).join('[REDACTED]')
  }

  private errorFrom(error: unknown, fallback: string): Error {
    if (error instanceof Error) return new Error(this.sanitize(error.message || fallback))
    if (typeof error === 'string' && error.length > 0) return new Error(this.sanitize(error))
    return new Error(fallback)
  }

  private httpHeaders(body: unknown): Record<string, string> {
    const headers: Record<string, string> = {
      'X-KT-Host-Token': this.hostToken
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    return headers
  }

  private async fetchResponse(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.httpHeaders(body),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal })
      })
    } catch {
      throw new Error('KT request failed.')
    }
    return response
  }

  private async requestJson(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchResponse(method, path, body, signal)
    if (!response.ok) throw new Error(await whyNot(response))
    let parsed: unknown
    try {
      parsed = JSON.parse(await response.text())
    } catch {
      throw new Error('KT response was invalid.')
    }
    if (!isRecord(parsed)) throw new Error('KT response was invalid.')
    return parsed
  }

  private async requestOk(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<void> {
    const response = await this.fetchResponse(method, path, body, signal)
    if (!response.ok) throw new Error(`KT request failed (${response.status}).`)
  }

  private sessionPath(conversation: KtConversation, suffix: string): string {
    return `/api/sessions/${encodeURIComponent(conversation.sessionId)}/creatures/${encodeURIComponent(
      conversation.creatureId
    )}/${suffix}`
  }

  private async checkPluginsEnabled(
    conversation: KtConversation,
    signal: AbortSignal
  ): Promise<boolean> {
    const response = await this.fetchResponse(
      'GET',
      this.sessionPath(conversation, 'plugins'),
      undefined,
      signal
    )
    if (!response.ok) throw new Error(`KT plugin check failed (${response.status}).`)
    let parsed: unknown
    try {
      parsed = JSON.parse(await response.text())
    } catch {
      throw new Error('KT plugin check failed.')
    }
    if (!Array.isArray(parsed)) throw new Error('KT plugin check failed.')
    let foundGate = false
    for (const item of parsed) {
      if (!isRecord(item)) throw new Error('KT plugin check failed.')
      const name = ownValue(item, 'name')
      const enabled = ownValue(item, 'enabled')
      if (typeof name !== 'string' || typeof enabled !== 'boolean') {
        throw new Error('KT plugin check failed.')
      }
      if (name === GATE_PLUGIN) {
        if (!enabled) return false
        foundGate = true
      }
    }
    return foundGate
  }

  private async checkIsProcessing(
    conversation: KtConversation,
    signal: AbortSignal
  ): Promise<boolean> {
    const response = await this.fetchResponse(
      'GET',
      `/api/sessions/active/${encodeURIComponent(conversation.sessionId)}`,
      undefined,
      signal
    )
    if (!response.ok) throw new Error(`KT status check failed (${response.status}).`)
    let parsed: unknown
    try {
      parsed = JSON.parse(await response.text())
    } catch {
      throw new Error('KT status check failed.')
    }
    if (!isRecord(parsed)) throw new Error('KT status check failed.')
    const creatures = ownValue(parsed, 'creatures')
    if (!Array.isArray(creatures)) throw new Error('KT status check failed.')
    for (const item of creatures) {
      if (!isRecord(item)) continue
      if (ownValue(item, 'creature_id') !== conversation.creatureId) continue
      const processing = ownValue(item, 'is_processing')
      if (typeof processing !== 'boolean') throw new Error('KT status check failed.')
      return processing
    }
    throw new Error('KT status check failed.')
  }

  private async stopConversation(
    conversation: KtConversation,
    signal?: AbortSignal
  ): Promise<void> {
    await this.requestOk('POST', this.sessionPath(conversation, 'interrupt'), undefined, signal)
  }

  private async stopSafely(conversation: KtConversation): Promise<void> {
    const controller = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort()
        resolve()
      }, this.stopTimeoutMs)
    })
    try {
      await Promise.race([
        this.stopConversation(conversation, controller.signal).catch(() => undefined),
        deadline
      ])
    } finally {
      if (timeout !== null) clearTimeout(timeout)
    }
  }

  /**
   * KohakuTerrarium can still count a turn that has just said it ended. Asks again for a while,
   * and nothing else: nothing is sent twice and nothing is stopped. Ends at once when `signal`
   * aborts. True when the turn is still not over.
   */
  private async staysBusy(conversation: KtConversation, signal: AbortSignal): Promise<boolean> {
    for (let waited = 0; waited < this.busyWaitMs; waited += BUSY_ASK_MS) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, BUSY_ASK_MS)
        signal.addEventListener('abort', done, { once: true })
      })
      if (signal.aborted) return true
      if (!(await this.checkIsProcessing(conversation, signal))) return false
    }
    return true
  }

  private async preflight(conversation: KtConversation, signal: AbortSignal): Promise<void> {
    const [pluginResult, stateResult] = await Promise.allSettled([
      this.checkPluginsEnabled(conversation, signal),
      this.checkIsProcessing(conversation, signal)
    ])
    if (signal.aborted) return
    let processing = stateResult.status === 'fulfilled' ? stateResult.value : null
    if (processing === true && pluginResult.status === 'fulfilled' && pluginResult.value)
      processing = await this.staysBusy(conversation, signal)
    if (signal.aborted) return
    if (processing === true) await this.stopSafely(conversation)
    if (pluginResult.status === 'rejected') throw pluginResult.reason
    if (!pluginResult.value) throw new Error('KT magicpot_gate plugin is not enabled.')
    if (stateResult.status === 'rejected') throw stateResult.reason
    if (processing === true) {
      throw new Error('KT is still processing the previous turn.')
    }
  }

  async create(options: { configPath: string; workDir: string }): Promise<KtConversation> {
    const body = await this.requestJson('POST', '/api/sessions/active/creature', {
      config_path: options.configPath,
      pwd: options.workDir
    })
    const sessionId = nonEmptyString(ownValue(body, 'session_id'))
    const creatures = ownValue(body, 'creatures')
    if (sessionId === null || !Array.isArray(creatures) || creatures.length === 0) {
      throw new Error('KT response was invalid.')
    }
    const first = creatures[0]
    if (!isRecord(first)) throw new Error('KT response was invalid.')
    const creatureId = nonEmptyString(ownValue(first, 'creature_id'))
    if (creatureId === null) throw new Error('KT response was invalid.')
    return { sessionId, creatureId }
  }

  async resume(creatureId: string): Promise<KtConversation> {
    const body = await this.requestJson(
      'POST',
      `/api/sessions/${encodeURIComponent(creatureId)}/resume`,
      {}
    )
    const session = ownValue(body, 'session')
    if (!isRecord(session)) throw new Error('KT response was invalid.')
    const sessionId = nonEmptyString(ownValue(session, 'session_id'))
    const creatures = ownValue(session, 'creatures')
    if (sessionId === null || !Array.isArray(creatures)) {
      throw new Error('KT response was invalid.')
    }
    for (const item of creatures) {
      if (!isRecord(item)) continue
      if (ownValue(item, 'creature_id') !== creatureId) continue
      return { sessionId, creatureId }
    }
    throw new Error('KT response was invalid.')
  }

  async setModel(conversation: KtConversation, selector: string): Promise<void> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.stopTimeoutMs)
    let body: Record<string, unknown>
    try {
      body = await this.requestJson(
        'POST',
        this.sessionPath(conversation, 'model'),
        { model: selector },
        controller.signal
      )
    } catch (error) {
      if (timedOut) throw new Error('KT model switch timed out.')
      throw this.errorFrom(error, 'KT model switch failed.')
    } finally {
      clearTimeout(timer)
    }
    if (timedOut) throw new Error('KT model switch timed out.')
    if (ownValue(body, 'status') !== 'switched' || ownValue(body, 'model') !== selector) {
      throw new Error('KT model switch was not confirmed.')
    }
  }

  private websocketUrl(conversation: KtConversation): string {
    let url: URL
    try {
      url = new URL(this.baseUrl)
    } catch {
      throw new Error('KT base URL is invalid.')
    }
    if (url.protocol === 'http:') url.protocol = 'ws:'
    else if (url.protocol === 'https:') url.protocol = 'wss:'
    else throw new Error('KT base URL is invalid.')
    url.pathname = `/ws/sessions/${encodeURIComponent(
      conversation.sessionId
    )}/creatures/${encodeURIComponent(conversation.creatureId)}/chat`
    url.search = ''
    url.hash = ''
    return url.toString()
  }

  async runTurn(options: KtRunTurnOptions): Promise<'completed' | 'cancelled'> {
    const key = conversationKey(options.conversation)
    if (this.active.has(key)) {
      throw new Error('A KT turn is already running for this conversation.')
    }
    if (options.signal.aborted) return 'cancelled'
    this.active.add(key)
    try {
      return await this.runTurnInternal(options)
    } finally {
      this.active.delete(key)
    }
  }

  private async runTurnInternal(options: KtRunTurnOptions): Promise<'completed' | 'cancelled'> {
    let preflightTimedOut = false
    const preflightController = new AbortController()
    const onPreflightAbort = (): void => {
      preflightController.abort()
    }
    options.signal.addEventListener('abort', onPreflightAbort, { once: true })
    const preflightTimer = setTimeout(() => {
      preflightTimedOut = true
      preflightController.abort()
    }, this.stopTimeoutMs)
    try {
      await this.preflight(options.conversation, preflightController.signal)
    } catch (error) {
      if (preflightTimedOut) throw new Error('KT preflight timed out.')
      if (options.signal.aborted) return 'cancelled'
      throw this.errorFrom(error, 'KT preflight failed.')
    } finally {
      clearTimeout(preflightTimer)
      options.signal.removeEventListener('abort', onPreflightAbort)
    }
    if (preflightTimedOut) throw new Error('KT preflight timed out.')
    if (options.signal.aborted) return 'cancelled'

    const wsUrl = this.websocketUrl(options.conversation)
    const protocol = `kt-token.${this.hostToken}`

    return await new Promise<'completed' | 'cancelled'>((resolve, reject) => {
      let settled = false
      let inputSent = false
      let processingStarted = false
      let acceptedNotified = false
      let cancelRequested = false
      let stopNeedsRepeat = false
      let processingError: string | null = null
      let stopTimer: ReturnType<typeof setTimeout> | null = null
      let handshakeTimer: ReturnType<typeof setTimeout> | null = null
      const pendingConfirms = new Map<string, AbortController>()
      let ws: WebSocket

      try {
        ws = new WebSocket(wsUrl, [protocol])
      } catch {
        void this.stopSafely(options.conversation).finally(() => {
          reject(new Error('KT connection failed.'))
        })
        return
      }

      const clearStopTimer = (): void => {
        if (stopTimer !== null) {
          clearTimeout(stopTimer)
          stopTimer = null
        }
      }

      const clearHandshakeTimer = (): void => {
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer)
          handshakeTimer = null
        }
      }

      const abortPendingConfirms = (): void => {
        const controllers = [...pendingConfirms.values()]
        pendingConfirms.clear()
        for (const controller of controllers) {
          if (!controller.signal.aborted) controller.abort()
        }
      }

      const closeSocket = (): void => {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.terminate()
          }
        } catch {
          /* socket already gone */
        }
      }

      const cleanup = (): void => {
        clearStopTimer()
        clearHandshakeTimer()
        options.signal.removeEventListener('abort', onAbort)
        abortPendingConfirms()
      }

      const sendReply = (eventId: string, actionId: 'allow_once' | 'deny'): void => {
        if (settled || ws.readyState !== WebSocket.OPEN) return
        try {
          ws.send(JSON.stringify({ type: 'ui_reply', event_id: eventId, action_id: actionId }))
        } catch {
          /* a closed socket is handled by the close event */
        }
      }

      const startStopTimer = (): void => {
        if (stopTimer !== null || settled) return
        stopTimer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          closeSocket()
          reject(new Error('KT did not become idle after stop.'))
        }, this.stopTimeoutMs)
      }

      const finishIdle = (): void => {
        if (settled) return
        settled = true
        cleanup()
        closeSocket()
        if (cancelRequested) resolve('cancelled')
        else if (processingError !== null) reject(new Error(this.sanitize(processingError)))
        else resolve('completed')
      }

      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        closeSocket()
        const safeError = this.errorFrom(error, 'KT turn failed.')
        void this.stopSafely(options.conversation).finally(() => reject(safeError))
      }

      const cancelBeforeInput = (): void => {
        if (settled) return
        settled = true
        cleanup()
        closeSocket()
        void this.stopSafely(options.conversation).finally(() => resolve('cancelled'))
      }

      const handleAbort = (): void => {
        if (settled) return
        cancelRequested = true
        abortPendingConfirms()
        if (!inputSent) {
          cancelBeforeInput()
          return
        }
        stopNeedsRepeat = !processingStarted
        startStopTimer()
        void this.stopSafely(options.conversation)
      }

      function onAbort(): void {
        handleAbort()
      }

      const handleConfirmWidget = (eventId: string, payload: Record<string, unknown>): void => {
        if (cancelRequested) {
          return
        }
        const spec = ownValue(payload, 'spec')
        if (
          ownValue(payload, 'renderer') === 'kt.confirm' &&
          isRecord(spec) &&
          typeof ownValue(spec, 'prompt') === 'string' &&
          typeof ownValue(spec, 'detail') === 'string'
        ) {
          const controller = new AbortController()
          const promptValue = ownValue(spec, 'prompt')
          const detailValue = ownValue(spec, 'detail')
          if (typeof promptValue !== 'string' || typeof detailValue !== 'string') {
            sendReply(eventId, 'deny')
            return
          }
          pendingConfirms.set(eventId, controller)
          const confirmRequest: KtConfirmRequest = {
            id: eventId,
            prompt: promptValue,
            detail: detailValue
          }
          void Promise.resolve()
            .then(() => options.confirm(confirmRequest, controller.signal))
            .then(
              (allowed) => {
                const pending = pendingConfirms.get(eventId)
                if (pending !== controller) return
                pendingConfirms.delete(eventId)
                if (controller.signal.aborted || settled) return
                sendReply(eventId, allowed === true ? 'allow_once' : 'deny')
              },
              () => {
                const pending = pendingConfirms.get(eventId)
                if (pending !== controller) return
                pendingConfirms.delete(eventId)
                if (controller.signal.aborted || settled) return
                sendReply(eventId, 'deny')
              }
            )
          return
        }
        sendReply(eventId, 'deny')
      }

      const handleMessage = (raw: unknown): void => {
        if (settled) return
        const text = rawMessageText(raw)
        if (text === null) return
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          return
        }
        if (!isRecord(parsed)) return
        const type = ownValue(parsed, 'type')
        if (type === 'text') {
          const content = stringValue(ownValue(parsed, 'content'))
          if (content === null) return
          try {
            options.onEvent({ type: 'text', text: content })
          } catch (error) {
            fail(error)
          }
          return
        }
        if (type === 'processing_start') {
          processingStarted = true
          if (!acceptedNotified) {
            acceptedNotified = true
            if (options.onAccepted !== undefined) {
              try {
                options.onAccepted()
              } catch (error) {
                fail(error)
                return
              }
            }
          }
          if (cancelRequested && stopNeedsRepeat) {
            stopNeedsRepeat = false
            void this.stopSafely(options.conversation)
          }
          return
        }
        if (type === 'idle') {
          finishIdle()
          return
        }
        if (type === 'tool_start' || type === 'tool_done' || type === 'tool_error') {
          const jobId = nonEmptyString(ownValue(parsed, 'job_id'))
          const rawName = nonEmptyString(ownValue(parsed, 'name'))
          if (jobId === null || rawName === null) return
          const name = toolName(rawName)
          if (type === 'tool_start') {
            const args = ownValue(parsed, 'args')
            if (!isRecord(args)) return
            try {
              options.onEvent({ type: 'tool-start', jobId, name, args })
            } catch (error) {
              fail(error)
            }
            return
          }
          if (type === 'tool_done') {
            const output = stringValue(ownValue(parsed, 'output'))
            if (output === null) return
            try {
              options.onEvent({ type: 'tool-done', jobId, name, output })
            } catch (error) {
              fail(error)
            }
            return
          }
          const errorText = stringValue(ownValue(parsed, 'error'))
          if (errorText === null) return
          try {
            options.onEvent({ type: 'tool-error', jobId, name, error: errorText })
          } catch (error) {
            fail(error)
          }
          return
        }
        if (type === 'widget') {
          const eventId = nonEmptyString(ownValue(parsed, 'event_id'))
          const interactive = ownValue(parsed, 'interactive')
          const payload = ownValue(parsed, 'payload')
          if (eventId === null || interactive !== true || !isRecord(payload)) return
          handleConfirmWidget(eventId, payload)
          return
        }
        if (type === 'widget_close') {
          const eventId = nonEmptyString(ownValue(parsed, 'event_id'))
          if (eventId === null) return
          const controller = pendingConfirms.get(eventId)
          if (controller === undefined) return
          pendingConfirms.delete(eventId)
          if (!controller.signal.aborted) controller.abort()
          return
        }
        const activityType = ownValue(parsed, 'activity_type')
        if (type === 'activity' && activityType === 'processing_error') {
          if (ownValue(parsed, 'error_type') === 'CompactError') return
          const errorText =
            stringValue(ownValue(parsed, 'error')) ?? stringValue(ownValue(parsed, 'detail'))
          if (errorText !== null) processingError = errorText
          return
        }
        if (type === 'processing_error') {
          if (ownValue(parsed, 'error_type') === 'CompactError') return
          const errorText =
            stringValue(ownValue(parsed, 'error')) ?? stringValue(ownValue(parsed, 'detail'))
          if (errorText !== null) processingError = errorText
        }
      }

      handshakeTimer = setTimeout(() => {
        fail(new Error('KT connection failed.'))
      }, this.stopTimeoutMs)
      ws.on('open', () => {
        if (settled) return
        clearHandshakeTimer()
        if (options.signal.aborted) {
          cancelBeforeInput()
          return
        }
        try {
          ws.send(JSON.stringify({ type: 'input', content: asMessage(options.content) }))
          inputSent = true
        } catch {
          fail(new Error('KT connection failed.'))
          return
        }
        if (options.signal.aborted) handleAbort()
      })
      ws.on('message', (data: unknown) => {
        handleMessage(data)
      })
      ws.on('error', () => {
        fail(new Error('KT connection failed.'))
      })
      ws.on('close', () => {
        if (!settled) fail(new Error('KT connection closed before idle.'))
      })

      options.signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}
