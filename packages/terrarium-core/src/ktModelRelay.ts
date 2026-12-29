import http from 'node:http'
import type { Socket } from 'node:net'
import { createHash, timingSafeEqual } from 'node:crypto'

export type KtModelRoute = { endpoint: string; apiKey: string; model: string }

type RouteAdmission = {
  /** Asked for a request that names this conversation as its model. */
  beforeRequest?(info: { hasTools: boolean; signal: AbortSignal }): Promise<void>
  /**
   * Asked for a request that was only found by its cache key: one of this conversation before it
   * has its own model name, or of another agent in it. So only what must stop everything is asked.
   */
  beforeBorrowed?(): Promise<void>
}

export type KtModelRelay = {
  url: string
  setRoute(conversationId: string, route: KtModelRoute | null, admission?: RouteAdmission): void
  /**
   * Is asked about a request that no route is known for, which may be one of an agent that asks
   * before anything has readied it, and can give it its route. Returns how to stop being asked.
   */
  onUnknown?(resolve: (ids: readonly string[]) => Promise<void>): () => void
  close(): Promise<void>
}

/** How long a request waits for its route to be laid. */
const RESOLVE_WAIT_MS = 15_000
/**
 * KohakuTerrarium shows this to the user, mostly for a Gem of a project whose panel was not
 * opened. It names no id, folder or other project.
 */
const UNKNOWN_CONVERSATION =
  "MagicPot does not know this conversation. If it belongs to another project, open that project's Agent panel first. / MagicPot 不认识这个对话。如果它属于别的项目，请先打开那个项目的 Agent 面板。"

type StoredRoute = Readonly<KtModelRoute & RouteAdmission>
type ActiveRequest = Readonly<{ abort: AbortController; response: http.ServerResponse }>
type BodyReadResult = { kind: 'ok'; bytes: Buffer } | { kind: 'too-large' } | { kind: 'aborted' }

const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024
const ERROR_BODY_MAX_BYTES = 64 * 1024
const RELAY_PATH = '/v1/chat/completions'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const sendJson = (response: http.ServerResponse, status: number, message: string): void => {
  if (response.headersSent || response.destroyed || response.writableEnded) return
  const payload = JSON.stringify({ error: { message } })
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

const secretVariants = (secrets: readonly string[]): string[] => {
  const variants: string[] = []
  for (const secret of secrets) {
    if (!secret) continue
    variants.push(secret)
    const escaped = JSON.stringify(secret).slice(1, -1)
    if (escaped && escaped !== secret) variants.push(escaped)
  }
  return variants.sort((left, right) => right.length - left.length)
}

const redactSecrets = (text: string, secrets: readonly string[], truncated: boolean): string => {
  const variants = secretVariants(secrets)
  let result = text
  for (const variant of variants) {
    result = result.split(variant).join('[REDACTED]')
  }
  if (truncated) {
    for (const variant of variants) {
      const max = Math.min(variant.length - 1, result.length)
      let matched = 0
      for (let length = max; length > 0; length -= 1) {
        if (result.endsWith(variant.slice(0, length))) {
          matched = length
          break
        }
      }
      if (matched > 0) {
        const replacement = '[REDACTED]'
        const extra = Math.max(0, replacement.length - matched)
        const cut = Math.max(0, result.length - matched - extra)
        result = result.slice(0, cut) + replacement
      }
    }
  }
  return result
}

const truncateUtf8Bytes = (text: string, maxBytes: number): string => {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  return bytes.subarray(0, maxBytes).toString('utf8')
}

const readLimitedErrorBody = async (
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  abort: AbortController
): Promise<{ text: string; truncated: boolean } | null> => {
  if (body === null) return { text: '', truncated: false }
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const read = await reader.read()
      if (read.done) break
      const value = read.value
      if (value === undefined) continue
      const chunk = Buffer.from(value)
      if (chunk.length === 0) continue
      const remaining = maxBytes - total
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
        total = maxBytes
        truncated = true
        abort.abort()
        void reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(chunk)
      total += chunk.length
    }
  } catch {
    try {
      reader.releaseLock()
    } catch {
      /* the stream is already unusable */
    }
    return null
  }
  try {
    reader.releaseLock()
  } catch {
    /* the stream is already unusable */
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

const readRequestBody = (
  request: http.IncomingMessage,
  maxBytes: number
): Promise<BodyReadResult> =>
  new Promise((resolve) => {
    let total = 0
    let settled = false
    const chunks: Buffer[] = []

    const cleanup = (): void => {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('aborted', onAborted)
      request.off('error', onError)
    }
    const finish = (result: BodyReadResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onData = (chunk: unknown): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      total += bytes.length
      if (total > maxBytes) {
        request.pause()
        finish({ kind: 'too-large' })
        return
      }
      chunks.push(bytes)
    }
    const onEnd = (): void => finish({ kind: 'ok', bytes: Buffer.concat(chunks) })
    const onAborted = (): void => finish({ kind: 'aborted' })
    const onError = (): void => finish({ kind: 'aborted' })

    request.on('data', onData)
    request.once('end', onEnd)
    request.once('aborted', onAborted)
    request.once('error', onError)
  })

const waitForDrain = (response: http.ServerResponse, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    let settled = false
    const cleanup = (): void => {
      response.off('drain', onDrain)
      response.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onDrain = (): void => finish()
    const onClose = (): void => finish()
    const onAbort = (): void => finish()
    if (signal.aborted || response.destroyed) {
      finish()
      return
    }
    response.once('drain', onDrain)
    response.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })

export const startKtModelRelay = async (options: {
  token: string
  fetch: typeof fetch
  maxBodyBytes?: number
}): Promise<KtModelRelay> => {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError('maxBodyBytes must be a positive integer')
  }

  const expectedAuthHash = createHash('sha256')
    .update(Buffer.from(`Bearer ${options.token}`, 'utf8'))
    .digest()
  const hasValidToken = (authorization: string | undefined): boolean => {
    if (typeof authorization !== 'string') return false
    const actual = createHash('sha256').update(Buffer.from(authorization, 'utf8')).digest()
    return timingSafeEqual(actual, expectedAuthHash)
  }

  const resolvers = new Set<(ids: readonly string[]) => Promise<void>>()
  const routes = new Map<string, StoredRoute>()
  const active = new Set<ActiveRequest>()
  const activeByConversation = new Map<string, Set<ActiveRequest>>()
  const sockets = new Set<Socket>()
  let closing = false

  const handle = async (
    request: http.IncomingMessage,
    response: http.ServerResponse
  ): Promise<void> => {
    if (closing) {
      sendJson(response, 503, 'Relay is closing.')
      return
    }
    if (!hasValidToken(request.headers.authorization)) {
      sendJson(response, 401, 'Not MagicPot.')
      return
    }
    if (request.method !== 'POST' || request.url !== RELAY_PATH) {
      sendJson(response, 404, 'Only chat completions are relayed.')
      return
    }

    const declaredLength = request.headers['content-length']
    if (typeof declaredLength === 'string') {
      const length = Number(declaredLength)
      if (Number.isFinite(length) && length > maxBodyBytes) {
        sendJson(response, 413, 'Request body too large.')
        request.resume()
        return
      }
    }

    const bodyResult = await readRequestBody(request, maxBodyBytes)
    if (bodyResult.kind === 'aborted') return
    if (bodyResult.kind === 'too-large') {
      sendJson(response, 413, 'Request body too large.')
      request.resume()
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyResult.bytes.toString('utf8'))
    } catch {
      sendJson(response, 400, 'Invalid request body.')
      return
    }
    if (!isRecord(parsed)) {
      sendJson(response, 400, 'Invalid request body.')
      return
    }

    // The model of a request names its conversation: each one is given its own. What has none with
    // a route is found by the id of its session, which is that of the first agent in it. That can
    // be another agent of the session or a fork of the conversation, so such a request gets the
    // model, and is not admitted as a turn of the one whose route it uses.
    const { model } = parsed
    const ids = [model, parsed.prompt_cache_key].filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    )
    if (resolvers.size > 0 && !ids.some((id) => routes.has(id))) {
      let done!: () => void
      const waited = new Promise<void>((resolve) => (done = resolve))
      const timer = setTimeout(done, RESOLVE_WAIT_MS)
      await Promise.race([Promise.allSettled([...resolvers].map((ask) => ask(ids))), waited])
      clearTimeout(timer)
      if (closing || response.destroyed) return
    }
    const named = typeof model === 'string' && routes.has(model)
    const borrowed = !named && Object.hasOwn(parsed, 'prompt_cache_key')
    const conversationId: unknown = borrowed ? parsed.prompt_cache_key : model
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      sendJson(response, 403, UNKNOWN_CONVERSATION)
      return
    }
    let route = routes.get(conversationId)
    if (route === undefined) {
      sendJson(response, 403, UNKNOWN_CONVERSATION)
      return
    }

    const abort = new AbortController()
    const tracked: ActiveRequest = { abort, response }
    active.add(tracked)
    let conversationActive = activeByConversation.get(conversationId)
    if (conversationActive === undefined) {
      conversationActive = new Set<ActiveRequest>()
      activeByConversation.set(conversationId, conversationActive)
    }
    conversationActive.add(tracked)
    let clientClosed = false
    const onClientGone = (): void => {
      clientClosed = true
      if (!abort.signal.aborted) abort.abort()
    }
    request.once('aborted', onClientGone)
    response.once('close', onClientGone)

    try {
      if (abort.signal.aborted || response.destroyed) return
      const admit = borrowed ? route.beforeBorrowed : route.beforeRequest
      if (admit !== undefined) {
        try {
          await new Promise<void>((resolve, reject) => {
            const onAbort = (): void => resolve()
            abort.signal.addEventListener('abort', onAbort, { once: true })
            const admission = Promise.resolve().then(() =>
              admit({
                hasTools: Array.isArray(parsed.tools) && parsed.tools.length > 0,
                signal: abort.signal
              })
            )
            void admission.then(
              () => {
                abort.signal.removeEventListener('abort', onAbort)
                resolve()
              },
              () => {
                abort.signal.removeEventListener('abort', onAbort)
                reject(new Error('Model request was not permitted.'))
              }
            )
          })
        } catch {
          if (!abort.signal.aborted && !clientClosed && !closing) {
            sendJson(response, 403, 'Model request was not permitted.')
          }
          return
        }
        if (abort.signal.aborted || clientClosed || closing || response.destroyed) return
        route = routes.get(conversationId)
        if (route === undefined) {
          sendJson(response, 403, UNKNOWN_CONVERSATION)
          return
        }
      }
      if (abort.signal.aborted || clientClosed || closing || response.destroyed) return
      const forwarded: Record<string, unknown> = { ...parsed, model: route.model }
      delete forwarded.prompt_cache_key
      delete forwarded.max_tokens
      const forwardedBody = JSON.stringify(forwarded)
      let upstream: Response
      try {
        upstream = await options.fetch(route.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(route.apiKey === '' ? {} : { authorization: `Bearer ${route.apiKey}` })
          },
          body: forwardedBody,
          redirect: 'manual',
          signal: abort.signal
        })
      } catch {
        if (clientClosed || abort.signal.aborted) return
        sendJson(response, 502, 'The model could not be reached.')
        return
      }

      if (clientClosed || abort.signal.aborted) {
        abort.abort()
        return
      }

      const upstreamContentType = upstream.headers.get('content-type')
      if (!upstream.ok) {
        const errorBody = await readLimitedErrorBody(upstream.body, ERROR_BODY_MAX_BYTES, abort)
        if (errorBody === null) {
          if (!clientClosed && !response.destroyed) {
            sendJson(response, 502, 'The model could not be reached.')
          }
          return
        }
        if (clientClosed || response.destroyed || response.headersSent) return
        const safeText = redactSecrets(
          errorBody.text,
          [route.apiKey, options.token],
          errorBody.truncated
        )
        const finalText = errorBody.truncated
          ? truncateUtf8Bytes(safeText, ERROR_BODY_MAX_BYTES)
          : safeText
        const payload = Buffer.from(finalText, 'utf8')
        response.writeHead(upstream.status, {
          'content-type': upstreamContentType ?? 'text/plain; charset=utf-8',
          'content-length': payload.length
        })
        response.end(payload)
        return
      }

      response.writeHead(upstream.status, {
        'content-type': upstreamContentType ?? 'application/json'
      })
      if (upstream.body === null) {
        response.end()
        return
      }

      const reader = upstream.body.getReader()
      try {
        while (true) {
          const read = await reader.read()
          if (read.done) break
          if (clientClosed || response.destroyed || abort.signal.aborted) {
            abort.abort()
            return
          }
          const value = read.value
          if (value === undefined) continue
          const chunk = Buffer.from(value)
          if (chunk.length === 0) continue
          if (!response.write(chunk)) {
            await waitForDrain(response, abort.signal)
          }
          if (clientClosed || response.destroyed || abort.signal.aborted) {
            abort.abort()
            return
          }
        }
        if (!clientClosed && !response.destroyed && !abort.signal.aborted) {
          response.end()
        } else {
          abort.abort()
        }
      } catch {
        if (!response.headersSent) {
          if (!clientClosed && !abort.signal.aborted) {
            sendJson(response, 502, 'The model could not be reached.')
          }
        } else if (!response.destroyed) {
          response.destroy()
        }
      } finally {
        reader.releaseLock()
      }
    } finally {
      active.delete(tracked)
      const group = activeByConversation.get(conversationId)
      if (group !== undefined) {
        group.delete(tracked)
        if (group.size === 0) activeByConversation.delete(conversationId)
      }
      request.off('aborted', onClientGone)
      response.off('close', onClientGone)
    }
  }

  const server = http.createServer((request, response) => {
    void handle(request, response).catch(() => {
      sendJson(response, 500, 'Relay failed.')
      if (!response.destroyed) response.destroy()
    })
  })

  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  try {
    await new Promise<void>((resolve, reject) => {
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
      server.listen(0, '127.0.0.1')
    })
  } catch (error) {
    server.removeAllListeners()
    throw error
  }

  server.on('error', () => undefined)

  const address = server.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error('Unable to determine relay address.')
  }

  let closePromise: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise
    closePromise = (async () => {
      closing = true
      for (const entry of active) entry.abort.abort()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    })()
    return closePromise
  }

  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    onUnknown(resolve): () => void {
      resolvers.add(resolve)
      return () => {
        resolvers.delete(resolve)
      }
    },

    setRoute(conversationId: string, route: KtModelRoute | null, admission?: RouteAdmission): void {
      if (route === null) {
        routes.delete(conversationId)
        const requests = activeByConversation.get(conversationId)
        if (requests !== undefined) {
          activeByConversation.delete(conversationId)
          for (const entry of [...requests]) {
            entry.abort.abort()
            if (!entry.response.destroyed) entry.response.destroy()
          }
        }
        return
      }
      routes.set(conversationId, {
        endpoint: route.endpoint,
        apiKey: route.apiKey,
        model: route.model,
        ...(admission?.beforeRequest === undefined
          ? {}
          : { beforeRequest: admission.beforeRequest }),
        ...(admission?.beforeBorrowed === undefined
          ? {}
          : { beforeBorrowed: admission.beforeBorrowed })
      })
    },
    close
  }
}
