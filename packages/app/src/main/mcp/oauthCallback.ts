/* eslint-disable no-control-regex -- Reject control characters in untrusted OAuth callback input. */
// Main-only loopback OAuth callback foundation for a future MCP OAuthClientProvider.
// No Electron import, no browser launch: the caller injects `openAuthorized(url)` and is responsible
// for the user-approved browser open. No OAuth/PKCE/refresh/crypto algorithm lives here; the SDK
// generates `state`/PKCE and builds the authorization URL that is validated and opened here.
//
// Contract:
// - listener binds lazily inside createMcpOAuthCallback() (never at module import), on 127.0.0.1 only,
//   fresh port 0 by default or the exact port of a validated `savedRedirectUri` (never switched silently);
//   redirectUri is only returned after the reserved listen succeeded;
// - one-shot: redirectAndWait() may be called once. A matching callback (valid code XOR OAuth error) is
//   staged as at most one candidate (with its socket) without yielding code/state, without writing the
//   success response and without stopping the session timer until the pre-gate, openAuthorized, the
//   post-gate and a fresh commit gate all pass; a later callback can never overwrite the candidate.
//   Only commit writes the fixed 200/denied response and settles; failures/abort/timeout/close win
//   first, reject once and tear the staged socket down. All errors are generic strings that never
//   contain the authorization URL, code, state or query;
// - assertAuthorized (optional, injected-caller responsibility when omitted) must resolve to exact
//   `true`; any other value or a throw fails closed. The create-time gate shares the same absolute
//   deadline (from entry, <= timeoutMs) and AbortSignal as the rest of the session;
// - authorization URL: https, or http only for literal loopback (127.0.0.1 / [::1]); no userinfo,
//   fragment or control/whitespace; <=16 KiB and <=20 params; single exact redirect_uri == own URI,
//   single state 1..512 bytes, optional single response_type=code;
// - openAuthorized is called at most once, only after URL validation and assertAuthorized pass, and is
//   re-checked after every await (signal/assert changes prevent opening);
// - callback requests: GET origin-form exact `/callback`, exact Host `127.0.0.1:<port>`, <=16 KiB head,
//   absolute 5 s header deadline (test seam `headerTimeoutMs`), <=20 query params / <=16 KiB query,
//   single constant-time matching state, single non-empty code <=4096 bytes XOR generic error, no
//   body/CL/TE/Expect/pipelining/fragment; bad/unsolicited requests get bounded plain generic 4xx
//   responses and do not consume the grant; at most 8 simultaneous sockets;
// - success/denial/timeout/abort/open failure/close all settle exactly once and idempotently tear down
//   own sockets, server, timers and listeners; close() settles a pending wait and is idempotent.
import { timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { performance } from 'node:perf_hooks'

const LOOPBACK_HOST = '127.0.0.1'
const CALLBACK_PATH = '/callback'
const DEFAULT_TIMEOUT_MS = 300_000
const MAX_TIMEOUT_MS = 300_000
const DEFAULT_HEADER_TIMEOUT_MS = 5_000
const MAX_HEADER_TIMEOUT_MS = 5_000
const MAX_HEAD_BYTES = 16 * 1024
const MAX_QUERY_BYTES = 16 * 1024
const MAX_QUERY_PARAMS = 20
const MAX_AUTHORIZE_URL_BYTES = 16 * 1024
const MAX_AUTHORIZE_PARAMS = 20
const MAX_STATE_BYTES = 512
const MAX_CODE_BYTES = 4096
const MAX_ERROR_PARAM_BYTES = 1024
const MAX_SOCKETS = 8
const FLUSH_GRACE_MS = 150
const HAS_CONTROL = /[\x00-\x1f\x7f]/
const HAS_WHITESPACE = /\s/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const METHOD_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
const SAVED_REDIRECT = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/callback$/

const RESPONSE_HEADERS =
  'Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n'

export type McpOAuthCallbackOptions = {
  signal?: AbortSignal
  savedRedirectUri?: string
  /** Absolute session timeout (default 300 000 ms, max 300 000 ms). */
  timeoutMs?: number
  /** Main-only test seam for the absolute per-connection header deadline (default 5 000 ms, max 5 000 ms). */
  headerTimeoutMs?: number
  /** Authorization gate re-checked at create, before open and after the open await. */
  assertAuthorized?: () => boolean | Promise<boolean>
}

export type McpOAuthCallbackResult = Readonly<{ code: string; state: string }>

export type McpOAuthOpenAuthorized = (authorizationUrl: string) => void | Promise<void>

export type McpOAuthCallback = {
  readonly redirectUri: string
  redirectAndWait(
    authorizationUrl: string,
    openAuthorized: McpOAuthOpenAuthorized
  ): Promise<McpOAuthCallbackResult>
  close(): Promise<void>
}

const genericError = (message: string): Error => new Error(message)

const invalidOptions = () => genericError('Invalid MCP OAuth callback options.')

const validateLimit = (value: unknown, fallback: number, max: number, name: string): number => {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw invalidOptions()
  return value
}

const parseSavedRedirectUri = (value: unknown): number => {
  if (typeof value !== 'string') throw genericError('Invalid saved MCP redirect URI.')
  const match = SAVED_REDIRECT.exec(value)
  if (!match) throw genericError('Invalid saved MCP redirect URI.')
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw genericError('Invalid saved MCP redirect URI.')
  return port
}

type ValidatedAuthorizationUrl = {
  rawUrl: string
  state: string
  stateBytes: Buffer
}

const invalidAuthorizationUrl = () => genericError('Invalid MCP authorization URL.')

const validateAuthorizationUrl = (
  raw: unknown,
  ownRedirectUri: string
): ValidatedAuthorizationUrl => {
  if (typeof raw !== 'string' || raw.length === 0) throw invalidAuthorizationUrl()
  if (Buffer.byteLength(raw, 'utf8') > MAX_AUTHORIZE_URL_BYTES) throw invalidAuthorizationUrl()
  if (HAS_CONTROL.test(raw) || HAS_WHITESPACE.test(raw)) throw invalidAuthorizationUrl()
  if (!/^https?:\/\//i.test(raw)) throw invalidAuthorizationUrl()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalidAuthorizationUrl()
  }
  const scheme = url.protocol.toLowerCase()
  if (scheme !== 'https:' && scheme !== 'http:') throw invalidAuthorizationUrl()
  if (scheme === 'http:') {
    // Only literal loopback hostnames; never localhost/DNS names.
    if (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') throw invalidAuthorizationUrl()
  }
  if (url.hostname === '') throw invalidAuthorizationUrl()
  if (url.username !== '' || url.password !== '') throw invalidAuthorizationUrl()
  if (url.hash !== '' || raw.includes('#')) throw invalidAuthorizationUrl()
  if (url.port === '0') throw invalidAuthorizationUrl()
  const search = url.search.startsWith('?') ? url.search.slice(1) : ''
  if (search !== '' && search.split('&').length > MAX_AUTHORIZE_PARAMS)
    throw invalidAuthorizationUrl()
  const redirects = url.searchParams.getAll('redirect_uri')
  if (redirects.length !== 1 || redirects[0] !== ownRedirectUri) throw invalidAuthorizationUrl()
  const states = url.searchParams.getAll('state')
  if (states.length !== 1) throw invalidAuthorizationUrl()
  const state = states[0]
  if (state.length === 0 || HAS_CONTROL.test(state)) throw invalidAuthorizationUrl()
  const stateBytes = Buffer.from(state, 'utf8')
  if (stateBytes.length < 1 || stateBytes.length > MAX_STATE_BYTES) throw invalidAuthorizationUrl()
  const responseTypes = url.searchParams.getAll('response_type')
  if (responseTypes.length > 1) throw invalidAuthorizationUrl()
  if (responseTypes.length === 1 && responseTypes[0] !== 'code') throw invalidAuthorizationUrl()
  return { rawUrl: raw, state, stateBytes }
}

type QueryResult = { ok: true; values: Map<string, string[]> } | { ok: false }

const decodeQueryComponent = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return undefined
  }
}

const parseCallbackQuery = (rawQuery: string): QueryResult => {
  if (rawQuery.length === 0) return { ok: false }
  if (Buffer.byteLength(rawQuery, 'utf8') > MAX_QUERY_BYTES) return { ok: false }
  const parts = rawQuery.split('&')
  if (parts.length > MAX_QUERY_PARAMS) return { ok: false }
  const values = new Map<string, string[]>()
  for (const part of parts) {
    if (part.length === 0) return { ok: false }
    const equal = part.indexOf('=')
    const rawKey = equal < 0 ? part : part.slice(0, equal)
    const rawValue = equal < 0 ? '' : part.slice(equal + 1)
    const key = decodeQueryComponent(rawKey)
    const value = decodeQueryComponent(rawValue)
    if (key === undefined || value === undefined || key.length === 0) return { ok: false }
    if (HAS_CONTROL.test(key) || HAS_CONTROL.test(value)) return { ok: false }
    const list = values.get(key)
    if (list) list.push(value)
    else values.set(key, [value])
  }
  return { ok: true, values }
}

const singleParam = (values: Map<string, string[]>, name: string): string | undefined => {
  const list = values.get(name)
  if (!list) return undefined
  return list.length === 1 ? list[0] : undefined
}

const constantTimeEquals = (expected: Buffer, received: Buffer): boolean =>
  expected.length === received.length && timingSafeEqual(expected, received)

type ParsedHead = {
  method: string
  path: string
  rawQuery: string
  host: string
}

const parseHead = (
  head: string,
  expectedHost: string
): { ok: true; request: ParsedHead } | { ok: false; status: string } => {
  const lines = head.split('\r\n')
  const requestLine = lines[0]
  if (!requestLine || !PRINTABLE_ASCII.test(requestLine))
    return { ok: false, status: '400 Bad Request' }
  const parts = requestLine.split(' ')
  if (parts.length !== 3 || !parts[0] || !parts[1] || parts[2] !== 'HTTP/1.1')
    return { ok: false, status: '400 Bad Request' }
  const [method, target] = parts
  if (!METHOD_TOKEN.test(method)) return { ok: false, status: '400 Bad Request' }
  if (method !== 'GET') return { ok: false, status: '405 Method Not Allowed' }
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('#'))
    return { ok: false, status: '400 Bad Request' }
  const queryIndex = target.indexOf('?')
  const path = queryIndex < 0 ? target : target.slice(0, queryIndex)
  const rawQuery = queryIndex < 0 ? '' : target.slice(queryIndex + 1)
  let hostValue: string | undefined
  let headerCount = 0
  for (const line of lines.slice(1)) {
    if (line.length === 0 || !PRINTABLE_ASCII.test(line))
      return { ok: false, status: '400 Bad Request' }
    headerCount += 1
    if (headerCount > 64) return { ok: false, status: '400 Bad Request' }
    const colon = line.indexOf(':')
    if (colon <= 0) return { ok: false, status: '400 Bad Request' }
    const name = line.slice(0, colon)
    if (!HEADER_NAME.test(name)) return { ok: false, status: '400 Bad Request' }
    const value = line.slice(colon + 1).trim()
    if (HAS_CONTROL.test(value)) return { ok: false, status: '400 Bad Request' }
    const lower = name.toLowerCase()
    if (
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'expect' ||
      lower === 'upgrade'
    )
      return { ok: false, status: '400 Bad Request' }
    if (lower === 'host') {
      if (hostValue !== undefined) return { ok: false, status: '400 Bad Request' }
      hostValue = value
    }
  }
  if (hostValue !== expectedHost) return { ok: false, status: '400 Bad Request' }
  if (path !== CALLBACK_PATH) return { ok: false, status: '404 Not Found' }
  return { ok: true, request: { method, path, rawQuery, host: hostValue } }
}

export async function createMcpOAuthCallback(
  options: McpOAuthCallbackOptions = {}
): Promise<McpOAuthCallback> {
  if (!options || typeof options !== 'object') throw invalidOptions()
  const timeoutMs = validateLimit(
    options.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
    'timeoutMs'
  )
  const headerTimeoutMs = validateLimit(
    options.headerTimeoutMs,
    DEFAULT_HEADER_TIMEOUT_MS,
    MAX_HEADER_TIMEOUT_MS,
    'headerTimeoutMs'
  )
  const requestedPort =
    options.savedRedirectUri === undefined ? 0 : parseSavedRedirectUri(options.savedRedirectUri)
  const signal = options.signal
  if (
    signal !== undefined &&
    (typeof signal !== 'object' ||
      signal === null ||
      typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function')
  )
    throw invalidOptions()
  if (options.assertAuthorized !== undefined && typeof options.assertAuthorized !== 'function')
    throw invalidOptions()

  // Capture the gate once: later option mutation/deletion must not change authorization decisions.
  const gate = options.assertAuthorized
  const authorized = async (): Promise<boolean> => {
    if (!gate) return true
    try {
      return (await gate()) === true
    } catch {
      return false
    }
  }

  // Absolute monotonic deadline for the whole session, counted from function entry (including
  // the create gate). Monotonic time cannot be extended by a backwards system clock jump.
  const deadline = performance.now() + timeoutMs
  // Internal abort used by settle() so pending gate waits stop promptly on close/timeout/abort.
  const sessionAbort = new AbortController()
  type GateOutcome = 'ok' | 'false' | 'aborted' | 'timeout'
  /** Await the authorization gate raced against the abort signal and the absolute deadline. */
  const gateWithLimits = (): Promise<GateOutcome> =>
    new Promise((resolveGate) => {
      if (signal?.aborted || sessionAbort.signal.aborted) {
        resolveGate('aborted')
        return
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        resolveGate('timeout')
        return
      }
      let done = false
      const finish = (result: GateOutcome) => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        sessionAbort.signal.removeEventListener('abort', onAbort)
        resolveGate(result)
      }
      const onAbort = () => finish('aborted')
      const timer = setTimeout(() => finish('timeout'), remaining)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      sessionAbort.signal.addEventListener('abort', onAbort, { once: true })
      let gate: Promise<boolean>
      try {
        gate = Promise.resolve(authorized())
      } catch {
        finish('false')
        return
      }
      gate.then(
        (value) => finish(value === true ? 'ok' : 'false'),
        () => finish('false')
      )
    })

  if (signal?.aborted) throw genericError('MCP authorization was aborted.')
  const createGate = await gateWithLimits()
  if (createGate === 'aborted') throw genericError('MCP authorization was aborted.')
  if (createGate === 'timeout') throw genericError('MCP authorization callback timed out.')
  if (createGate !== 'ok') throw genericError('MCP authorization is not available.')
  if (signal?.aborted) throw genericError('MCP authorization was aborted.')
  if (performance.now() >= deadline) throw genericError('MCP authorization callback timed out.')

  const server: Server = createServer({ allowHalfOpen: false })
  const sockets = new Set<Socket>()
  const headerTimers = new WeakMap<Socket, NodeJS.Timeout>()

  let boundPort = 0
  let redirectUri = ''
  let used = false
  let outcome: { ok: true; value: McpOAuthCallbackResult } | { ok: false; error: Error } | undefined
  let expectedState: Buffer | undefined
  let pending:
    { resolve: (value: McpOAuthCallbackResult) => void; reject: (error: Error) => void } | undefined
  let teardownPromise: Promise<void> | undefined
  let closePromise: Promise<void> | undefined
  let sessionTimer: NodeJS.Timeout | undefined
  let candidate:
    | { kind: 'code'; code: string; state: string; socket: Socket }
    | { kind: 'error'; socket: Socket }
    | undefined
  let flowReady = false
  let commitStarted = false

  const clearHeaderTimer = (socket: Socket) => {
    const timer = headerTimers.get(socket)
    if (timer) {
      clearTimeout(timer)
      headerTimers.delete(socket)
    }
  }

  const disposeSocketSoon = (socket: Socket) => {
    if (socket.destroyed) return
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.removeListener('finish', finish)
      socket.removeListener('error', finish)
      socket.removeListener('close', finish)
      if (!socket.destroyed) socket.destroy()
    }
    const timer = setTimeout(finish, FLUSH_GRACE_MS)
    socket.once('finish', finish)
    socket.once('error', finish)
    socket.once('close', finish)
  }

  const respond = (socket: Socket, status: string, body: string) => {
    clearHeaderTimer(socket)
    if (socket.destroyed) return
    const payload = `HTTP/1.1 ${status}\r\n${RESPONSE_HEADERS}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    try {
      socket.end(payload)
    } catch {
      socket.destroy()
      return
    }
    disposeSocketSoon(socket)
  }

  const teardown = (keepSocket?: Socket): Promise<void> => {
    if (teardownPromise) return teardownPromise
    teardownPromise = (async () => {
      if (sessionTimer) {
        clearTimeout(sessionTimer)
        sessionTimer = undefined
      }
      if (signal && abortListener) signal.removeEventListener('abort', abortListener)
      for (const socket of [...sockets]) {
        clearHeaderTimer(socket)
        if (socket !== keepSocket) socket.destroy()
      }
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    })()
    return teardownPromise
  }

  const settle = (
    next: { ok: true; value: McpOAuthCallbackResult } | { ok: false; error: Error },
    keepSocket?: Socket
  ) => {
    if (outcome) return
    outcome = next
    if (sessionTimer) {
      clearTimeout(sessionTimer)
      sessionTimer = undefined
    }
    if (signal && abortListener) signal.removeEventListener('abort', abortListener)
    const waiter = pending
    pending = undefined
    sessionAbort.abort()
    if (next.ok) waiter?.resolve(next.value)
    else waiter?.reject(next.error)
    void teardown(keepSocket)
  }

  const abortListener = signal
    ? () => settle({ ok: false, error: genericError('MCP authorization was aborted.') })
    : undefined

  const liveState = (): 'ok' | 'aborted' | 'timeout' => {
    if (signal?.aborted) return 'aborted'
    if (performance.now() >= deadline) return 'timeout'
    return 'ok'
  }
  const settleIfNotLive = (): boolean => {
    if (outcome) return true
    const state = liveState()
    if (state === 'aborted') {
      settle({ ok: false, error: genericError('MCP authorization was aborted.') })
      return true
    }
    if (state === 'timeout') {
      settle({ ok: false, error: genericError('MCP authorization callback timed out.') })
      return true
    }
    return false
  }
  /**
   * Commit the single staged candidate only once the flow (pre-gate, open, post-gate) is ready AND a
   * fresh commit-time gate resolves to exact true within the absolute deadline/abort limits.
   */
  const maybeCommit = () => {
    if (outcome || commitStarted || !flowReady || !candidate) return
    commitStarted = true
    const commit = (async () => {
      const finalGate = await gateWithLimits()
      if (settleIfNotLive()) return
      if (finalGate === 'aborted') {
        settle({ ok: false, error: genericError('MCP authorization was aborted.') })
        return
      }
      if (finalGate === 'timeout') {
        settle({ ok: false, error: genericError('MCP authorization callback timed out.') })
        return
      }
      if (finalGate !== 'ok') {
        settle({ ok: false, error: genericError('MCP authorization is not available.') })
        return
      }
      if (settleIfNotLive()) return
      const staged = candidate
      if (!staged || outcome) return
      if (staged.kind === 'code') {
        respond(staged.socket, '200 OK', 'MCP authorization complete.\n')
        settle({ ok: true, value: { code: staged.code, state: staged.state } }, staged.socket)
      } else {
        respond(staged.socket, '400 Bad Request', 'MCP authorization was denied.\n')
        settle({ ok: false, error: genericError('MCP authorization was denied.') }, staged.socket)
      }
    })()
    void commit.catch(() => {
      if (!outcome)
        settle({ ok: false, error: genericError('MCP authorization is not available.') })
    })
  }

  const handleHead = (socket: Socket, head: string) => {
    const parsed = parseHead(head, `${LOOPBACK_HOST}:${boundPort}`)
    if (!parsed.ok) {
      respond(
        socket,
        parsed.status,
        parsed.status.startsWith('404')
          ? 'Not found.\n'
          : parsed.status.startsWith('405')
            ? 'Method not allowed.\n'
            : 'Bad request.\n'
      )
      return
    }
    if (!expectedState) {
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    const query = parseCallbackQuery(parsed.request.rawQuery)
    if (!query.ok) {
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    const state = singleParam(query.values, 'state')
    if (state === undefined || state.length === 0 || HAS_CONTROL.test(state)) {
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    const stateBytes = Buffer.from(state, 'utf8')
    if (
      query.values.get('state')?.length !== 1 ||
      stateBytes.length > MAX_STATE_BYTES ||
      !constantTimeEquals(expectedState, stateBytes)
    ) {
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    const errorList = query.values.get('error')
    const codeList = query.values.get('code')
    if (outcome) {
      socket.destroy()
      return
    }
    if (candidate) {
      // Only one candidate is staged; a later callback can never overwrite or settle it.
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    if (errorList && errorList.length > 0) {
      if (errorList.length !== 1 || (codeList && codeList.length > 0)) {
        respond(socket, '400 Bad Request', 'Bad request.\n')
        return
      }
      const errorValue = errorList[0]
      if (
        errorValue.length === 0 ||
        Buffer.byteLength(errorValue, 'utf8') > MAX_ERROR_PARAM_BYTES ||
        HAS_CONTROL.test(errorValue)
      ) {
        respond(socket, '400 Bad Request', 'Bad request.\n')
        return
      }
      // Stage only: no response, no settlement, timer/abort keep running until commit.
      candidate = { kind: 'error', socket }
      maybeCommit()
      return
    }
    if (!codeList || codeList.length !== 1) {
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    const code = codeList[0]
    const codeBytes = Buffer.byteLength(code, 'utf8')
    if (codeBytes < 1 || codeBytes > MAX_CODE_BYTES || HAS_CONTROL.test(code)) {
      respond(socket, '400 Bad Request', 'Bad request.\n')
      return
    }
    // Stage only: the code is not yielded and no success response is written until commit.
    candidate = { kind: 'code', code, state, socket }
    maybeCommit()
  }

  server.on('connection', (socket: Socket) => {
    if (outcome || teardownPromise || sockets.size >= MAX_SOCKETS) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => {
      sockets.delete(socket)
      clearHeaderTimer(socket)
    })
    // Absolute header deadline from accept: trickled bytes never extend it.
    const timer = setTimeout(() => {
      headerTimers.delete(socket)
      socket.destroy()
    }, headerTimeoutMs)
    timer.unref?.()
    headerTimers.set(socket, timer)
    let buffer = Buffer.alloc(0)
    let handled = false
    socket.on('data', (chunk: Buffer) => {
      if (handled || socket.destroyed) return
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_HEAD_BYTES) {
        handled = true
        respond(socket, '431 Request Header Fields Too Large', 'Request headers too large.\n')
        return
      }
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      handled = true
      clearHeaderTimer(socket)
      if (end + 4 !== buffer.length) {
        respond(socket, '400 Bad Request', 'Bad request.\n')
        return
      }
      handleHead(socket, buffer.subarray(0, end).toString('latin1'))
    })
    socket.once('end', () => {
      if (!handled) socket.destroy()
    })
  })

  const listenOutcome = await new Promise<'ok' | 'error' | 'aborted' | 'timeout'>((resolve) => {
    if (signal?.aborted) {
      resolve('aborted')
      return
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      resolve('timeout')
      return
    }
    let done = false
    const finish = (result: 'ok' | 'error' | 'aborted' | 'timeout') => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      server.removeListener('error', onError)
      resolve(result)
    }
    const onError = () => finish('error')
    const onAbort = () => finish('aborted')
    const timer = setTimeout(() => finish('timeout'), remaining)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    server.once('error', onError)
    try {
      server.listen({ host: LOOPBACK_HOST, port: requestedPort, exclusive: true }, () => {
        if (done) {
          // Aborted/timed out while the reserved listen was completing: never leak the listener.
          try {
            server.close()
          } catch {
            /* Ignore. */
          }
          return
        }
        finish('ok')
      })
    } catch {
      finish('error')
    }
  })
  if (listenOutcome !== 'ok') {
    try {
      server.close()
    } catch {
      /* Never bound. */
    }
    if (listenOutcome === 'aborted') throw genericError('MCP authorization was aborted.')
    if (listenOutcome === 'timeout') throw genericError('MCP authorization callback timed out.')
    throw genericError('MCP authorization callback could not bind.')
  }
  const address = server.address()
  if (
    !address ||
    typeof address === 'string' ||
    address.address !== LOOPBACK_HOST ||
    !Number.isInteger(address.port) ||
    address.port < 1 ||
    address.port > 65535 ||
    (requestedPort !== 0 && address.port !== requestedPort)
  ) {
    try {
      server.close()
    } catch {
      /* Ignore. */
    }
    throw genericError('MCP authorization callback could not bind.')
  }
  boundPort = address.port
  redirectUri = `http://${LOOPBACK_HOST}:${boundPort}${CALLBACK_PATH}`
  server.on('error', () => {
    settle({ ok: false, error: genericError('MCP authorization callback failed.') })
  })
  if (signal?.aborted) {
    await teardown()
    throw genericError('MCP authorization was aborted.')
  }
  const sessionRemaining = deadline - performance.now()
  if (sessionRemaining <= 0) {
    await teardown()
    throw genericError('MCP authorization callback timed out.')
  }
  if (signal && abortListener) signal.addEventListener('abort', abortListener, { once: true })
  sessionTimer = setTimeout(() => {
    settle({ ok: false, error: genericError('MCP authorization callback timed out.') })
  }, sessionRemaining)
  sessionTimer.unref?.()

  const redirectAndWait = async (
    authorizationUrl: string,
    openAuthorized: McpOAuthOpenAuthorized
  ): Promise<McpOAuthCallbackResult> => {
    if (used) throw genericError('MCP authorization callback is already in use.')
    used = true
    const failEarly = (error: Error): never => {
      settle({ ok: false, error })
      throw error
    }
    if (outcome || closePromise)
      return failEarly(genericError('MCP authorization callback is not available.'))
    if (signal?.aborted) return failEarly(genericError('MCP authorization was aborted.'))
    if (typeof openAuthorized !== 'function')
      return failEarly(genericError('Invalid MCP authorization opener.'))
    let validated: ValidatedAuthorizationUrl
    try {
      validated = validateAuthorizationUrl(authorizationUrl, redirectUri)
    } catch {
      return failEarly(genericError('Invalid MCP authorization URL.'))
    }
    expectedState = validated.stateBytes
    // Register the waiter before any await: timeout/abort/close can settle it promptly even while
    // assertAuthorized or openAuthorized are still pending, and a callback can arrive during open.
    const resultPromise = new Promise<McpOAuthCallbackResult>((resolve, reject) => {
      pending = { resolve, reject }
    })
    const flow = (async () => {
      const pre = await gateWithLimits()
      if (settleIfNotLive()) return
      if (pre === 'aborted') {
        settle({ ok: false, error: genericError('MCP authorization was aborted.') })
        return
      }
      if (pre === 'timeout') {
        settle({ ok: false, error: genericError('MCP authorization callback timed out.') })
        return
      }
      if (pre !== 'ok') {
        settle({ ok: false, error: genericError('MCP authorization is not available.') })
        return
      }
      try {
        await openAuthorized(validated.rawUrl)
      } catch {
        if (!outcome)
          settle({ ok: false, error: genericError('MCP authorization browser open failed.') })
        return
      }
      if (settleIfNotLive()) return
      const post = await gateWithLimits()
      if (settleIfNotLive()) return
      if (post === 'aborted') {
        settle({ ok: false, error: genericError('MCP authorization was aborted.') })
        return
      }
      if (post === 'timeout') {
        settle({ ok: false, error: genericError('MCP authorization callback timed out.') })
        return
      }
      if (post !== 'ok') {
        settle({ ok: false, error: genericError('MCP authorization is not available.') })
        return
      }
      // The flow is ready; any staged candidate is committed (with a fresh gate) via maybeCommit.
      flowReady = true
      maybeCommit()
    })()
    void flow.catch(() => {
      if (!outcome)
        settle({ ok: false, error: genericError('MCP authorization is not available.') })
    })
    return await resultPromise
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      if (!outcome)
        settle({ ok: false, error: genericError('MCP authorization callback was closed.') })
      await teardown()
    })()
    return closePromise
  }

  return { redirectUri, redirectAndWait, close }
}
