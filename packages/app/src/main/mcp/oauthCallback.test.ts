import {
  connect as netConnect,
  createServer as createNetServer,
  type Server,
  type Socket
} from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMcpOAuthCallback, type McpOAuthCallback } from './oauthCallback'

const CLOSERS: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const closer of CLOSERS.splice(0).reverse()) await closer()
})

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const trackCallback = (callback: McpOAuthCallback) => {
  CLOSERS.push(() => callback.close())
  return callback
}

const scriptedGate = () => {
  const pending: Array<ReturnType<typeof deferred<boolean>>> = []
  const fn = (): Promise<boolean> => {
    const entry = deferred<boolean>()
    pending.push(entry)
    return entry.promise
  }
  const resolve = (index: number, value: boolean) => pending[index].resolve(value)
  const reject = (index: number, error: unknown) => pending[index].reject(error)
  return { fn, resolve, reject, count: () => pending.length }
}

const startScriptedCallback = async (
  gate: ReturnType<typeof scriptedGate>,
  extra: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<McpOAuthCallback> => {
  const createPromise = createMcpOAuthCallback({
    assertAuthorized: gate.fn,
    ...(extra.signal ? { signal: extra.signal } : {}),
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {})
  })
  await vi.waitFor(() => expect(gate.count()).toBe(1))
  gate.resolve(0, true)
  return trackCallback(await createPromise)
}

const openRawSocket = async (port: number): Promise<Socket> => {
  const socket = netConnect({ host: '127.0.0.1', port })
  socket.on('error', () => undefined)
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()))
  return socket
}

const captureSocket = (socket: Socket, timeoutMs = 2500) => {
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  const done = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket response timed out')), timeoutMs)
    socket.once('close', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
  return { text: () => Buffer.concat(chunks).toString('utf8'), done }
}

const callbackRequest = (port: number, code: string, state: string) =>
  `GET ${callbackQuery(code, state)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`

const trackSettled = (promise: Promise<unknown>) => {
  const state = {
    settled: false,
    error: undefined as Error | undefined,
    value: undefined as unknown
  }
  promise.then(
    (value) => {
      state.settled = true
      state.value = value
    },
    (error) => {
      state.settled = true
      state.error = error as Error
    }
  )
  return state
}

const listenNet = (server: Server, host = '127.0.0.1', port = 0): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve((server.address() as { port: number }).port))
  })

const closeNet = (server: Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()))

const httpExchange = (port: number, payload: string | Buffer, timeoutMs = 2000): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    const chunks: Buffer[] = []
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('httpExchange timed out'))
    }, timeoutMs)
    const finish = (error?: Error) => {
      clearTimeout(timer)
      if (error && chunks.length === 0) reject(error)
      else resolve(Buffer.concat(chunks).toString('utf8'))
    }
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('error', (error) => finish(error))
    socket.once('close', () => finish())
  })

const rawGet = (port: number, target: string, headers: Record<string, string> = {}) =>
  httpExchange(
    port,
    [
      `GET ${target} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      'Connection: close',
      '',
      ''
    ].join('\r\n')
  )

const callbackQuery = (code: string, state: string) =>
  `/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`

const authorizeUrl = (
  redirectUri: string,
  state: string,
  overrides: Record<string, string | string[]> = {}
): string => {
  const url = new URL('https://auth.example.test/authorize')
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', 'test-client')
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  url.searchParams.set('code_challenge_method', 'S256')
  for (const [name, value] of Object.entries(overrides)) {
    url.searchParams.delete(name)
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, item)
  }
  return url.toString()
}

const portFromRedirectUri = (redirectUri: string): number => {
  const url = new URL(redirectUri)
  expect(url.protocol).toBe('http:')
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.pathname).toBe('/callback')
  expect(url.search).toBe('')
  expect(url.hash).toBe('')
  expect(url.username).toBe('')
  expect(url.password).toBe('')
  return Number(url.port)
}

const expectGenericError = async (
  promise: Promise<unknown>,
  forbidden: string[] = []
): Promise<string> => {
  let message = ''
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    message = (error as Error).message
    for (const item of forbidden) expect(message).not.toContain(item)
    expect(message.length).toBeLessThanOrEqual(160)
    return message
  }
  throw new Error('expected promise to reject')
}

const portIsFree = async (port: number): Promise<boolean> => {
  const server = createNetServer()
  try {
    await listenNet(server, '127.0.0.1', port)
    await closeNet(server)
    return true
  } catch {
    return false
  }
}

const waitPortFree = async (port: number, timeoutMs = 1500): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await portIsFree(port)) return
    await sleep(10)
  }
  throw new Error('callback port was not released')
}

const STATUS_200 = 'HTTP/1.1 200 OK'
const statusOf = (response: string): string => response.split('\r\n')[0] ?? ''

describe('mcp oauth callback', () => {
  it('happy path: captures the authorization URL, matches state, returns code internally and closes its port', async () => {
    const callback = trackCallback(await createMcpOAuthCallback())
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-happy-1234567890'
    const authUrl = authorizeUrl(callback.redirectUri, state)
    const openAuthorized = vi.fn(async () => undefined)
    const pending = callback.redirectAndWait(authUrl, openAuthorized)
    await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
    expect(openAuthorized).toHaveBeenCalledWith(authUrl)
    const response = await rawGet(port, callbackQuery('AUTH-CODE-secret-1', state))
    expect(statusOf(response)).toBe(STATUS_200)
    expect(response.toLowerCase()).toContain('content-type: text/plain; charset=utf-8')
    expect(response.toLowerCase()).toContain('cache-control: no-store')
    expect(response.toLowerCase()).toContain('referrer-policy: no-referrer')
    expect(response.toLowerCase()).toContain('connection: close')
    expect(response).not.toContain('AUTH-CODE-secret-1')
    expect(response).not.toContain(state)
    const result = await pending
    expect(result).toEqual({ code: 'AUTH-CODE-secret-1', state })
    await callback.close()
    await waitPortFree(port)
    expect(await portIsFree(port)).toBe(true)
  })

  it('rejects each invalid authorization URL on a fresh callback with the exact generic error', async () => {
    const state = 'state-invalid-target-xyz'
    type InvalidCase = readonly [
      name: string,
      build: (redirectUri: string, state: string) => string
    ]
    // Each case starts from the valid template built with that callback's own redirectUri and
    // introduces exactly one defect.
    const cases: readonly InvalidCase[] = [
      [
        'non-loopback http',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s).replace(
            'https://auth.example.test',
            'http://auth.example.test'
          )
      ],
      [
        'http localhost',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s).replace('https://auth.example.test', 'http://localhost:8080')
      ],
      [
        'http 127.0.0.2',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s).replace('https://auth.example.test', 'http://127.0.0.2:8080')
      ],
      [
        'javascript scheme',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s).replace(
            'https://auth.example.test',
            'javascript://auth.example.test'
          )
      ],
      [
        'invalid port',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s).replace('auth.example.test', 'auth.example.test:99999')
      ],
      [
        'userinfo',
        (redirectUri, s) => authorizeUrl(redirectUri, s).replace('https://', 'https://user:pass@')
      ],
      ['fragment', (redirectUri, s) => `${authorizeUrl(redirectUri, s)}#fragment`],
      [
        'foreign redirect_uri',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s, { redirect_uri: 'http://127.0.0.1:1/callback' })
      ],
      [
        'duplicate redirect_uri',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s, { redirect_uri: [redirectUri, redirectUri] })
      ],
      [
        'missing redirect_uri',
        (redirectUri, s) => authorizeUrl(redirectUri, s, { redirect_uri: [] })
      ],
      ['missing state', (redirectUri, s) => authorizeUrl(redirectUri, s, { state: [] })],
      ['empty state', (redirectUri, s) => authorizeUrl(redirectUri, s, { state: '' })],
      ['duplicate state', (redirectUri, s) => authorizeUrl(redirectUri, s, { state: [s, s] })],
      [
        'oversized state',
        (redirectUri, s) => authorizeUrl(redirectUri, s, { state: 'x'.repeat(600) })
      ],
      [
        'response_type token',
        (redirectUri, s) => authorizeUrl(redirectUri, s, { response_type: 'token' })
      ],
      [
        'duplicate response_type',
        (redirectUri, s) => authorizeUrl(redirectUri, s, { response_type: ['code', 'code'] })
      ],
      [
        'oversized URL',
        (redirectUri, s) => `${authorizeUrl(redirectUri, s)}&pad=${'b'.repeat(17000)}`
      ],
      [
        'too many params',
        (redirectUri, s) =>
          authorizeUrl(redirectUri, s, {
            ...Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`extra${index}`, '1']))
          })
      ],
      ['trailing space', (redirectUri, s) => `${authorizeUrl(redirectUri, s)} `],
      ['control char 01', (redirectUri, s) => `${authorizeUrl(redirectUri, s)}\u0001`],
      ['control char 07', (redirectUri, s) => `${authorizeUrl(redirectUri, s)}\u0007`],
      ['not a URL', () => 'not-a-url']
    ]
    for (const [name, build] of cases) {
      const callback = await createMcpOAuthCallback()
      const invalid = build(callback.redirectUri, state)
      const openAuthorized = vi.fn(async () => undefined)
      const message = await expectGenericError(callback.redirectAndWait(invalid, openAuthorized), [
        state,
        'auth.example.test',
        'user:pass'
      ])
      expect(message, name).toBe('Invalid MCP authorization URL.')
      expect(openAuthorized, name).not.toHaveBeenCalled()
      await callback.close()
    }
    // One-shot stays independent of URL validation.
    const used = trackCallback(await createMcpOAuthCallback())
    await expectGenericError(
      used.redirectAndWait('ftp://example.test/authorize', async () => undefined)
    )
    const usedMessage = await expectGenericError(
      used.redirectAndWait(
        authorizeUrl(used.redirectUri, 'state-after-used'),
        async () => undefined
      )
    )
    expect(usedMessage).toBe('MCP authorization callback is already in use.')
    await used.close()
  })

  it('accepts the valid template built from a fresh callback redirect URI (positive control)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const callback = await createMcpOAuthCallback()
      const state = 'state-positive-control'
      const validUrl = authorizeUrl(callback.redirectUri, state)
      const openAuthorized = vi.fn(async () => undefined)
      const pending = callback.redirectAndWait(validUrl, openAuthorized)
      const expectation = expectGenericError(pending, [state, 'auth.example.test'])
      await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
      expect(openAuthorized).toHaveBeenCalledWith(validUrl)
      await callback.close()
      const message = await expectation
      expect(message).toContain('closed')
      await sleep(20)
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('keeps waiting after invalid callbacks and resolves only on the first valid state + code', async () => {
    const callback = trackCallback(await createMcpOAuthCallback())
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-keep-waiting'
    const openAuthorized = vi.fn(async () => undefined)
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      openAuthorized
    )
    let settled = false
    void pending.then(
      () => (settled = true),
      () => (settled = true)
    )
    const wrongState = await rawGet(port, callbackQuery('CODE-WRONG-STATE', 'other-state'))
    expect(statusOf(wrongState)).toContain('400')
    expect(wrongState).not.toContain('CODE-WRONG-STATE')
    expect(wrongState).not.toContain('other-state')
    const duplicateState = await rawGet(port, `/callback?code=C1&state=${state}&state=${state}`)
    expect(statusOf(duplicateState)).toContain('400')
    const missingCode = await rawGet(port, `/callback?state=${state}`)
    expect(statusOf(missingCode)).toContain('400')
    const codeAndError = await rawGet(port, `/callback?code=C1&error=denied&state=${state}`)
    expect(statusOf(codeAndError)).toContain('400')
    const oversizedCode = await rawGet(port, `/callback?code=${'c'.repeat(4097)}&state=${state}`)
    expect(statusOf(oversizedCode)).toContain('400')
    await sleep(30)
    expect(settled).toBe(false)
    const valid = await rawGet(port, callbackQuery('CODE-AFTER-BAD', state))
    expect(statusOf(valid)).toBe(STATUS_200)
    await expect(pending).resolves.toEqual({ code: 'CODE-AFTER-BAD', state })
    await callback.close()
  })

  it('maps OAuth error responses to a generic denial without echoing the error', async () => {
    const callback = trackCallback(await createMcpOAuthCallback())
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-denied'
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      async () => undefined
    )
    const denialExpectation = expectGenericError(pending, ['access_denied', 'SECRET-DETAIL', state])
    const response = await rawGet(
      port,
      `/callback?error=access_denied&error_description=SECRET-DETAIL&state=${state}`
    )
    expect(statusOf(response)).toContain('400')
    expect(response).not.toContain('access_denied')
    expect(response).not.toContain('SECRET-DETAIL')
    expect(response).not.toContain(state)
    const message = await denialExpectation
    expect(message).toContain('denied')
    await callback.close()
    await waitPortFree(port)
  })

  it('saved redirect URIs bind exactly, fail closed when occupied and reject non-127 loopback forms', async () => {
    const occupied = createNetServer()
    const fixedPort = await listenNet(occupied)
    try {
      await expectGenericError(
        createMcpOAuthCallback({ savedRedirectUri: `http://127.0.0.1:${fixedPort}/callback` })
      )
    } finally {
      await closeNet(occupied)
    }
    await waitPortFree(fixedPort)
    // Grab a free port for the saved URI.
    const probe = createNetServer()
    const savedPort = await listenNet(probe)
    await closeNet(probe)
    const savedUri = `http://127.0.0.1:${savedPort}/callback`
    const callback = trackCallback(await createMcpOAuthCallback({ savedRedirectUri: savedUri }))
    expect(callback.redirectUri).toBe(savedUri)
    await callback.close()
    await waitPortFree(savedPort)

    for (const saved of [
      `http://localhost:${savedPort}/callback`,
      `http://[::1]:${savedPort}/callback`,
      `https://127.0.0.1:${savedPort}/callback`,
      `http://127.0.0.1:${savedPort}/callback?x=1`,
      `http://127.0.0.1:${savedPort}/callback#frag`,
      `http://user@127.0.0.1:${savedPort}/callback`,
      'http://127.0.0.1:0/callback',
      `http://127.0.0.1:${savedPort}/other`,
      `http://127.0.0.1:${savedPort}/callback/`,
      `http://127.0.0.1:${savedPort}`
    ])
      await expectGenericError(createMcpOAuthCallback({ savedRedirectUri: saved }), [saved])
  })

  it('is one-shot: concurrent and subsequent redirectAndWait calls reject while keeping the first alive', async () => {
    const callback = trackCallback(await createMcpOAuthCallback())
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-one-shot'
    const openAuthorized = vi.fn(async () => undefined)
    const first = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      openAuthorized
    )
    await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
    await expectGenericError(
      callback.redirectAndWait(authorizeUrl(callback.redirectUri, state), openAuthorized)
    )
    expect(openAuthorized).toHaveBeenCalledTimes(1)
    // Two callbacks racing: only the first valid one succeeds.
    const firstSocket = rawGet(port, callbackQuery('CODE-FIRST', state))
    await firstSocket
    await expect(first).resolves.toEqual({ code: 'CODE-FIRST', state })
    await expectGenericError(
      callback.redirectAndWait(authorizeUrl(callback.redirectUri, state), vi.fn())
    )
    await callback.close()
  })

  it('never opens when signal aborts, assertAuthorized fails, or openAuthorized throws', async () => {
    const aborted = new AbortController()
    aborted.abort()
    await expectGenericError(createMcpOAuthCallback({ signal: aborted.signal }))

    const preAborted = new AbortController()
    const callbackA = trackCallback(await createMcpOAuthCallback({ signal: preAborted.signal }))
    preAborted.abort()
    const openA = vi.fn(async () => undefined)
    await expectGenericError(
      callbackA.redirectAndWait(authorizeUrl(callbackA.redirectUri, 'state-pre-aborted'), openA)
    )
    expect(openA).not.toHaveBeenCalled()
    await callbackA.close()

    const controller = new AbortController()
    const callbackB = trackCallback(await createMcpOAuthCallback({ signal: controller.signal }))
    const openB = vi.fn(async () => undefined)
    const pendingB = callbackB.redirectAndWait(
      authorizeUrl(callbackB.redirectUri, 'state-mid-abort'),
      openB
    )
    await vi.waitFor(() => expect(openB).toHaveBeenCalledTimes(1))
    controller.abort()
    await expectGenericError(pendingB, ['state-mid-abort'])
    await callbackB.close()

    const gate = deferred<boolean>()
    let assertCalls = 0
    const callbackC = trackCallback(
      await createMcpOAuthCallback({
        assertAuthorized: () => {
          assertCalls += 1
          return assertCalls === 1 ? true : gate.promise
        }
      })
    )
    const openC = vi.fn(async () => undefined)
    const pendingC = callbackC.redirectAndWait(
      authorizeUrl(callbackC.redirectUri, 'state-assert-gate'),
      openC
    )
    await vi.waitFor(() => expect(assertCalls).toBeGreaterThanOrEqual(2))
    gate.resolve(false)
    await expectGenericError(pendingC, ['state-assert-gate'])
    expect(openC).not.toHaveBeenCalled()
    await callbackC.close()

    await expectGenericError(createMcpOAuthCallback({ assertAuthorized: () => false }))
    await expectGenericError(
      createMcpOAuthCallback({
        assertAuthorized: async () => {
          throw new Error('create-time SECRET-REASON')
        }
      }),
      ['SECRET-REASON']
    )
    let assertThrowCalls = 0
    const callbackD = trackCallback(
      await createMcpOAuthCallback({
        assertAuthorized: () => {
          assertThrowCalls += 1
          if (assertThrowCalls >= 2) throw new Error('authorization revoked SECRET-REASON')
          return true
        }
      })
    )
    const openD = vi.fn(async () => undefined)
    const messageD = await expectGenericError(
      callbackD.redirectAndWait(authorizeUrl(callbackD.redirectUri, 'state-assert-throw'), openD),
      ['SECRET-REASON', 'state-assert-throw']
    )
    expect(openD).not.toHaveBeenCalled()
    expect(messageD.length).toBeGreaterThan(0)
    await callbackD.close()

    // assertAuthorized flips false after openAuthorized resolves: re-checked before waiting.
    let assertValue = true
    const callbackE = trackCallback(
      await createMcpOAuthCallback({ assertAuthorized: () => assertValue })
    )
    const openE = vi.fn(async () => {
      assertValue = false
    })
    await expectGenericError(
      callbackE.redirectAndWait(authorizeUrl(callbackE.redirectUri, 'state-after-open'), openE),
      ['state-after-open']
    )
    expect(openE).toHaveBeenCalledTimes(1)
    await callbackE.close()

    const callbackF = trackCallback(await createMcpOAuthCallback())
    const openF = vi.fn(async () => {
      throw new Error('browser failed SECRET-URL')
    })
    const messageF = await expectGenericError(
      callbackF.redirectAndWait(authorizeUrl(callbackF.redirectUri, 'state-open-fail'), openF),
      ['SECRET-URL', 'state-open-fail', 'auth.example.test']
    )
    expect(messageF.length).toBeGreaterThan(0)
    await callbackF.close()
  })

  it('times out the whole session, settles pending waits on close and consumes late rejections', async () => {
    const timeoutCallback = trackCallback(await createMcpOAuthCallback({ timeoutMs: 80 }))
    const port = portFromRedirectUri(timeoutCallback.redirectUri)
    const pending = timeoutCallback.redirectAndWait(
      authorizeUrl(timeoutCallback.redirectUri, 'state-timeout'),
      async () => undefined
    )
    const message = await expectGenericError(pending, ['state-timeout'])
    expect(message).toContain('timed out')
    await timeoutCallback.close()
    await waitPortFree(port)
    await expect(httpExchange(port, 'GET / HTTP/1.1\r\n\r\n', 200)).rejects.toThrow()

    const lateCallback = trackCallback(await createMcpOAuthCallback({ timeoutMs: 60 }))
    await sleep(120)
    await expectGenericError(
      lateCallback.redirectAndWait(
        authorizeUrl(lateCallback.redirectUri, 'state-late'),
        async () => undefined
      ),
      ['state-late']
    )

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const lateReject = deferred<void>()
      const cb = trackCallback(await createMcpOAuthCallback({ timeoutMs: 60 }))
      const wait = cb.redirectAndWait(
        authorizeUrl(cb.redirectUri, 'state-late-reject'),
        () => lateReject.promise
      )
      const outcome = expectGenericError(wait, ['state-late-reject'])
      await outcome
      lateReject.reject(new Error('late open failure SECRET'))
      await sleep(30)
      expect(unhandled).toEqual([])
      await cb.close()
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }

    const closeCallback = trackCallback(await createMcpOAuthCallback())
    const closePort = portFromRedirectUri(closeCallback.redirectUri)
    const closePending = closeCallback.redirectAndWait(
      authorizeUrl(closeCallback.redirectUri, 'state-close'),
      async () => undefined
    )
    const firstClose = closeCallback.close()
    const secondClose = closeCallback.close()
    expect(secondClose).toBe(firstClose)
    await expectGenericError(closePending, ['state-close'])
    await firstClose
    await waitPortFree(closePort)
  })

  it('enforces the absolute header deadline despite trickled bytes and caps header/query bytes', async () => {
    const callback = trackCallback(await createMcpOAuthCallback({ headerTimeoutMs: 80 }))
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-header-drip'
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      async () => undefined
    )
    const started = Date.now()
    const socket = netConnect({ host: '127.0.0.1', port })
    socket.on('error', () => undefined)
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()))
    socket.write('GET /callback?x=')
    for (let index = 0; index < 40; index += 1) {
      await sleep(20)
      if (socket.destroyed) break
      socket.write('a')
    }
    await closed
    expect(Date.now() - started).toBeLessThan(500)

    const oversizedHeader = await httpExchange(
      port,
      `GET /callback?${'a'.repeat(17000)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`
    )
    expect(statusOf(oversizedHeader)).toContain('431')
    const manyParams = await rawGet(
      port,
      `/callback?${Array.from({ length: 21 }, (_, index) => `p${index}=1`).join('&')}`
    )
    expect(statusOf(manyParams)).toContain('400')
    const valid = await rawGet(port, callbackQuery('CODE-AFTER-HEADER', state))
    expect(statusOf(valid)).toBe(STATUS_200)
    await expect(pending).resolves.toEqual({ code: 'CODE-AFTER-HEADER', state })
    await callback.close()
  })

  it('rejects unknown routes, hosts, methods, bodies and pipelined bytes while keeping the watch alive', async () => {
    const callback = trackCallback(await createMcpOAuthCallback())
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-request-matrix'
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      async () => undefined
    )
    const query = `?code=CODE-MATRIX&state=${state}`
    const cases: Array<[string | Buffer, string]> = [
      [`GET /other${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`, '404'],
      [`GET /callback${query} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`, '400'],
      [`GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n`, '400'],
      [`POST /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`, '405'],
      [`HEAD /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`, '405'],
      [`GET /callback${query} HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`, '400'],
      [
        `GET http://127.0.0.1:${port}/callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
        '400'
      ],
      [`GET /callback${query}#frag HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`, '400'],
      [
        `GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
        '400'
      ],
      [
        `GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 4\r\n\r\nbody`,
        '400'
      ],
      [
        `GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
        '400'
      ],
      [
        `GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nExpect: 100-continue\r\n\r\n`,
        '400'
      ],
      [
        `GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\nGET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
        '400'
      ],
      [
        `GET /callback${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Bad: a\u0002b\r\n\r\n`,
        '400'
      ]
    ]
    for (const [payload, expected] of cases) {
      const response = await httpExchange(port, payload)
      expect(statusOf(response), JSON.stringify(payload).slice(0, 60)).toContain(expected)
      expect(response.length).toBeLessThan(256)
      expect(response).not.toContain('CODE-MATRIX')
      expect(response).not.toContain(state)
    }
    await sleep(20)
    const valid = await rawGet(port, callbackQuery('CODE-AFTER-MATRIX', state))
    expect(statusOf(valid)).toBe(STATUS_200)
    await expect(pending).resolves.toEqual({ code: 'CODE-AFTER-MATRIX', state })
    await callback.close()
    await waitPortFree(port)
  })

  it('caps concurrent callback sockets at 8, destroys excess and releases the port afterwards', async () => {
    const callback = trackCallback(await createMcpOAuthCallback())
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-sockets'
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      async () => undefined
    )
    const sockets: Socket[] = []
    for (let index = 0; index < 8; index += 1) {
      const socket = netConnect({ host: '127.0.0.1', port })
      socket.on('error', () => undefined)
      await new Promise<void>((resolve) => socket.once('connect', () => resolve()))
      sockets.push(socket)
    }
    const excess = netConnect({ host: '127.0.0.1', port })
    await new Promise<void>((resolve) => {
      excess.once('close', () => resolve())
      excess.once('error', () => resolve())
    })
    expect(excess.destroyed).toBe(true)
    const responsePromise = new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      const timer = setTimeout(() => reject(new Error('cap response timeout')), 1500)
      sockets[0].on('data', (chunk: Buffer) => chunks.push(chunk))
      sockets[0].once('close', () => {
        clearTimeout(timer)
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      sockets[0].once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    sockets[0].write(
      `GET ${callbackQuery('CODE-CAP', state)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`
    )
    const response = await responsePromise
    expect(statusOf(response)).toBe(STATUS_200)
    await expect(pending).resolves.toEqual({ code: 'CODE-CAP', state })
    await callback.close()
    for (const socket of sockets) socket.destroy()
    await waitPortFree(port)
  })

  it('releases the port after every failure path', async () => {
    const freePort = async () => {
      const probe = createNetServer()
      const port = await listenNet(probe)
      await closeNet(probe)
      return port
    }
    const saved = `http://127.0.0.1:${await freePort()}/callback`
    const rejected = await createMcpOAuthCallback({ savedRedirectUri: saved })
    await expectGenericError(
      rejected.redirectAndWait('ftp://example.test/authorize', async () => undefined)
    )
    await rejected.close()
    await waitPortFree(portFromRedirectUri(saved))

    const controller = new AbortController()
    const abortedCallback = trackCallback(
      await createMcpOAuthCallback({ savedRedirectUri: saved, signal: controller.signal })
    )
    const open = vi.fn(async () => undefined)
    const pending = abortedCallback.redirectAndWait(
      authorizeUrl(abortedCallback.redirectUri, 'state-port-abort'),
      open
    )
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    controller.abort()
    await expectGenericError(pending)
    await abortedCallback.close()
    await waitPortFree(portFromRedirectUri(saved))
  })
})

describe('o1 review staging and gate regressions', () => {
  it('stages a matching callback through pre-gate, open, post-gate and commit gate', async () => {
    const gate = scriptedGate()
    const callback = await startScriptedCallback(gate)
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-stage-chain'
    const openDeferred = deferred<void>()
    const openAuthorized = vi.fn(() => openDeferred.promise)
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      openAuthorized
    )
    const stateTracker = trackSettled(pending)
    await vi.waitFor(() => expect(gate.count()).toBe(2))
    const socket = await openRawSocket(port)
    const captured = captureSocket(socket)
    socket.write(callbackRequest(port, 'CODE-STAGED', state))
    await sleep(40)
    expect(stateTracker.settled).toBe(false)
    expect(openAuthorized).not.toHaveBeenCalled()
    expect(captured.text()).not.toContain('200')
    gate.resolve(1, true)
    await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
    await sleep(40)
    expect(stateTracker.settled).toBe(false)
    expect(captured.text()).not.toContain('200')
    openDeferred.resolve()
    await vi.waitFor(() => expect(gate.count()).toBe(3))
    await sleep(40)
    expect(stateTracker.settled).toBe(false)
    expect(captured.text()).not.toContain('200')
    gate.resolve(2, true)
    await vi.waitFor(() => expect(gate.count()).toBe(4))
    await sleep(40)
    expect(stateTracker.settled).toBe(false)
    expect(captured.text()).not.toContain('200')
    gate.resolve(3, true)
    const response = await captured.done
    expect(statusOf(response)).toBe(STATUS_200)
    expect(response).toContain('MCP authorization complete.')
    await expect(pending).resolves.toEqual({ code: 'CODE-STAGED', state })
    await callback.close()
    await waitPortFree(port)
  })

  it('stages a matching callback that arrives while openAuthorized is pending', async () => {
    const gate = scriptedGate()
    const callback = await startScriptedCallback(gate)
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-open-pending'
    const openDeferred = deferred<void>()
    const openAuthorized = vi.fn(() => openDeferred.promise)
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      openAuthorized
    )
    const stateTracker = trackSettled(pending)
    await vi.waitFor(() => expect(gate.count()).toBe(2))
    gate.resolve(1, true)
    await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
    const socket = await openRawSocket(port)
    const captured = captureSocket(socket)
    socket.write(callbackRequest(port, 'CODE-DURING-OPEN', state))
    await sleep(40)
    expect(stateTracker.settled).toBe(false)
    expect(captured.text()).not.toContain('200')
    openDeferred.resolve()
    await vi.waitFor(() => expect(gate.count()).toBe(3))
    gate.resolve(2, true)
    await vi.waitFor(() => expect(gate.count()).toBe(4))
    await sleep(30)
    expect(stateTracker.settled).toBe(false)
    gate.resolve(3, true)
    const response = await captured.done
    expect(statusOf(response)).toBe(STATUS_200)
    await expect(pending).resolves.toEqual({ code: 'CODE-DURING-OPEN', state })
    await callback.close()
    await waitPortFree(port)
  })

  it('rejects a staged candidate when pre-gate, open, post-gate or commit gate fails', async () => {
    const cases: Array<'pre' | 'open' | 'post' | 'commit'> = ['pre', 'open', 'post', 'commit']
    for (const mode of cases) {
      const gate = scriptedGate()
      const callback = await startScriptedCallback(gate)
      const port = portFromRedirectUri(callback.redirectUri)
      const state = `state-fail-${mode}`
      const openDeferred = deferred<void>()
      const openAuthorized = vi.fn(() => openDeferred.promise)
      const pending = callback.redirectAndWait(
        authorizeUrl(callback.redirectUri, state),
        openAuthorized
      )
      const expectation = expectGenericError(pending, [`CODE-SECRET-${mode}`, state])
      await vi.waitFor(() => expect(gate.count()).toBe(2))
      if (mode !== 'pre') {
        gate.resolve(1, true)
        await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
      }
      const socket = await openRawSocket(port)
      const captured = captureSocket(socket)
      socket.write(callbackRequest(port, `CODE-SECRET-${mode}`, state))
      await sleep(40)
      expect(captured.text()).not.toContain('200')
      if (mode === 'pre') gate.resolve(1, false)
      if (mode === 'open') openDeferred.reject(new Error('open failed SECRET-DETAIL'))
      if (mode === 'post') {
        openDeferred.resolve()
        await vi.waitFor(() => expect(gate.count()).toBe(3))
        await sleep(30)
        gate.resolve(2, false)
      }
      if (mode === 'commit') {
        openDeferred.resolve()
        await vi.waitFor(() => expect(gate.count()).toBe(3))
        gate.resolve(2, true)
        await vi.waitFor(() => expect(gate.count()).toBe(4))
        await sleep(30)
        gate.resolve(3, false)
      }
      const message = await expectation
      expect(message).not.toContain('SECRET')
      expect(message).not.toContain(state)
      const text = await captured.done
      expect(text).not.toContain('200')
      expect(text).not.toContain(`CODE-SECRET-${mode}`)
      expect(text).not.toContain(state)
      await callback.close()
      await waitPortFree(port)
    }
  })

  it('rejects a staged candidate on abort, close and timeout without leaking the port', async () => {
    const gateAbort = scriptedGate()
    const controller = new AbortController()
    const abortCallback = await startScriptedCallback(gateAbort, { signal: controller.signal })
    const abortPort = portFromRedirectUri(abortCallback.redirectUri)
    const abortPending = abortCallback.redirectAndWait(
      authorizeUrl(abortCallback.redirectUri, 'state-staged-abort'),
      async () => undefined
    )
    const abortExpectation = expectGenericError(abortPending, ['state-staged-abort'])
    await vi.waitFor(() => expect(gateAbort.count()).toBe(2))
    const abortSocket = await openRawSocket(abortPort)
    const abortCapture = captureSocket(abortSocket)
    abortSocket.write(callbackRequest(abortPort, 'CODE-ABORTED', 'state-staged-abort'))
    await sleep(40)
    controller.abort()
    await abortExpectation
    expect(await abortCapture.done).not.toContain('200')
    await abortCallback.close()
    await waitPortFree(abortPort)

    const gateClose = scriptedGate()
    const closeCallback = await startScriptedCallback(gateClose)
    const closePort = portFromRedirectUri(closeCallback.redirectUri)
    const closePending = closeCallback.redirectAndWait(
      authorizeUrl(closeCallback.redirectUri, 'state-staged-close'),
      async () => undefined
    )
    const closeExpectation = expectGenericError(closePending, ['state-staged-close'])
    await vi.waitFor(() => expect(gateClose.count()).toBe(2))
    const closeSocket = await openRawSocket(closePort)
    const closeCapture = captureSocket(closeSocket)
    closeSocket.write(callbackRequest(closePort, 'CODE-CLOSED', 'state-staged-close'))
    await sleep(40)
    await closeCallback.close()
    await closeExpectation
    expect(await closeCapture.done).not.toContain('200')
    await waitPortFree(closePort)

    const gateTimeout = scriptedGate()
    const timeoutCallback = await startScriptedCallback(gateTimeout, { timeoutMs: 90 })
    const timeoutPort = portFromRedirectUri(timeoutCallback.redirectUri)
    const timeoutPending = timeoutCallback.redirectAndWait(
      authorizeUrl(timeoutCallback.redirectUri, 'state-staged-timeout'),
      async () => undefined
    )
    const timeoutExpectation = expectGenericError(timeoutPending, ['state-staged-timeout'])
    await vi.waitFor(() => expect(gateTimeout.count()).toBe(2))
    const timeoutSocket = await openRawSocket(timeoutPort)
    const timeoutCapture = captureSocket(timeoutSocket)
    timeoutSocket.write(callbackRequest(timeoutPort, 'CODE-TIMEDOUT', 'state-staged-timeout'))
    await sleep(30)
    const timeoutMessage = await timeoutExpectation
    expect(timeoutMessage).toContain('timed out')
    expect(await timeoutCapture.done).not.toContain('200')
    await timeoutCallback.close()
    await waitPortFree(timeoutPort)
  })

  it('commits exactly once, keeps the first candidate and refuses a later callback', async () => {
    const gate = scriptedGate()
    const callback = await startScriptedCallback(gate)
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-first-candidate'
    const openAuthorized = vi.fn(async () => undefined)
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      openAuthorized
    )
    await vi.waitFor(() => expect(gate.count()).toBe(2))
    const first = await openRawSocket(port)
    const firstCapture = captureSocket(first)
    first.write(callbackRequest(port, 'CODE-FIRST-WINS', state))
    await sleep(30)
    const second = await openRawSocket(port)
    const secondCapture = captureSocket(second)
    second.write(callbackRequest(port, 'CODE-SECOND-LOSES', state))
    const secondResponse = await secondCapture.done
    expect(statusOf(secondResponse)).toContain('400')
    expect(secondResponse).not.toContain('CODE-SECOND-LOSES')
    expect(firstCapture.text()).not.toContain('200')
    gate.resolve(1, true)
    await vi.waitFor(() => expect(gate.count()).toBe(3))
    gate.resolve(2, true)
    await vi.waitFor(() => expect(gate.count()).toBe(4))
    gate.resolve(3, true)
    const firstResponse = await firstCapture.done
    expect(statusOf(firstResponse)).toBe(STATUS_200)
    await expect(pending).resolves.toEqual({ code: 'CODE-FIRST-WINS', state })
    await expectGenericError(
      callback.redirectAndWait(authorizeUrl(callback.redirectUri, state), async () => undefined)
    )
    await callback.close()
    await waitPortFree(port)
  })

  it('rejects a callback when the fresh commit gate turns false after the flow was ready', async () => {
    const gate = scriptedGate()
    const callback = await startScriptedCallback(gate)
    const port = portFromRedirectUri(callback.redirectUri)
    const state = 'state-commit-after-ready'
    const openAuthorized = vi.fn(async () => undefined)
    const pending = callback.redirectAndWait(
      authorizeUrl(callback.redirectUri, state),
      openAuthorized
    )
    const expectation = expectGenericError(pending, ['state-commit-after-ready', 'CODE-LATE'])
    await vi.waitFor(() => expect(gate.count()).toBe(2))
    gate.resolve(1, true)
    await vi.waitFor(() => expect(openAuthorized).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(gate.count()).toBe(3))
    gate.resolve(2, true)
    await sleep(40)
    expect(gate.count()).toBe(3)
    const socket = await openRawSocket(port)
    const captured = captureSocket(socket)
    socket.write(callbackRequest(port, 'CODE-LATE', state))
    await vi.waitFor(() => expect(gate.count()).toBe(4))
    await sleep(30)
    gate.resolve(3, false)
    const message = await expectation
    expect(message).not.toContain('CODE-LATE')
    const response = await captured.done
    expect(response).not.toContain('200')
    await callback.close()
    await waitPortFree(port)
  })

  it('accepts only exact true from the gate at create/redirect and bounds a hanging create gate', async () => {
    const nonTrue: unknown[] = [undefined, null, 0, 1, '', 'true', {}, [], 'yes']
    for (const value of nonTrue) {
      const message = await expectGenericError(
        createMcpOAuthCallback({ assertAuthorized: () => value as boolean })
      )
      expect(message).toBe('MCP authorization is not available.')
    }
    for (const value of nonTrue) {
      let calls = 0
      const callback = trackCallback(
        await createMcpOAuthCallback({
          assertAuthorized: () => {
            calls += 1
            return (calls === 1 ? true : value) as boolean
          }
        })
      )
      const open = vi.fn(async () => undefined)
      const message = await expectGenericError(
        callback.redirectAndWait(authorizeUrl(callback.redirectUri, 'state-gate-value'), open),
        ['state-gate-value']
      )
      expect(message).toBe('MCP authorization is not available.')
      expect(open).not.toHaveBeenCalled()
      await callback.close()
    }
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const d1 = deferred<boolean>()
      const started = Date.now()
      const timeoutMessage = await expectGenericError(
        createMcpOAuthCallback({ assertAuthorized: () => d1.promise, timeoutMs: 70 })
      )
      expect(Date.now() - started).toBeLessThan(600)
      expect(timeoutMessage).toContain('timed out')
      d1.resolve(true)
      await sleep(30)

      const d2 = deferred<boolean>()
      const controller = new AbortController()
      const pendingCreate = createMcpOAuthCallback({
        assertAuthorized: () => d2.promise,
        signal: controller.signal,
        timeoutMs: 5000
      })
      setTimeout(() => controller.abort(), 30)
      const abortStarted = Date.now()
      const abortMessage = await expectGenericError(pendingCreate)
      expect(Date.now() - abortStarted).toBeLessThan(600)
      expect(abortMessage).toContain('aborted')
      d2.resolve(true)
      await sleep(30)
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })
})

describe('o1 review3 clock and gate capture regressions', () => {
  it('keeps the entry-origin session deadline under a backwards Date.now clock jump', async () => {
    const timeoutMs = 160
    const gate = deferred<boolean>()
    let gateCalls = 0
    const started = performance.now()
    const realNow = Date.now()
    const createPromise = createMcpOAuthCallback({
      assertAuthorized: () => {
        gateCalls += 1
        return gate.promise
      },
      timeoutMs
    })
    await vi.waitFor(() => expect(gateCalls).toBe(1))
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow - 60_000)
    let callback: McpOAuthCallback | undefined
    let port = 0
    try {
      await sleep(60)
      gate.resolve(true)
      callback = trackCallback(await createPromise)
      port = portFromRedirectUri(callback.redirectUri)
      const pending = callback.redirectAndWait(
        authorizeUrl(callback.redirectUri, 'state-clock-rollback'),
        async () => undefined
      )
      const expectation = expectGenericError(pending, ['state-clock-rollback'])
      const message = await Promise.race([
        expectation,
        sleep(900).then(() => {
          throw new Error('session deadline was extended by the backwards clock jump')
        })
      ])
      expect(message).toContain('timed out')
      expect(performance.now() - started).toBeLessThan(900)
    } finally {
      nowSpy.mockRestore()
      await callback?.close()
    }
    await waitPortFree(port)
  })

  it('captures the gate function once at create so later option mutation or delete is ignored', async () => {
    let callsA = 0
    const optionsA: { assertAuthorized?: () => boolean | Promise<boolean> } = {
      assertAuthorized: () => callsA++ === 0
    }
    const callbackA = trackCallback(await createMcpOAuthCallback(optionsA))
    optionsA.assertAuthorized = () => true
    const openA = vi.fn(async () => undefined)
    const pendingA = callbackA.redirectAndWait(
      authorizeUrl(callbackA.redirectUri, 'state-captured-replace'),
      openA
    )
    const expectationA = expectGenericError(pendingA, ['state-captured-replace'])
    const messageA = await Promise.race([
      expectationA,
      sleep(500).then(() => {
        throw new Error('replaced option gate was used instead of the captured gate')
      })
    ])
    expect(messageA).toBe('MCP authorization is not available.')
    expect(openA).not.toHaveBeenCalled()
    await callbackA.close()

    let callsB = 0
    const optionsB: { assertAuthorized?: () => boolean | Promise<boolean> } = {
      assertAuthorized: () => callsB++ === 0
    }
    const callbackB = trackCallback(await createMcpOAuthCallback(optionsB))
    delete optionsB.assertAuthorized
    const openB = vi.fn(async () => undefined)
    const pendingB = callbackB.redirectAndWait(
      authorizeUrl(callbackB.redirectUri, 'state-captured-delete'),
      openB
    )
    const expectationB = expectGenericError(pendingB, ['state-captured-delete'])
    const messageB = await Promise.race([
      expectationB,
      sleep(500).then(() => {
        throw new Error('deleted option gate was treated as allowed instead of the captured gate')
      })
    ])
    expect(messageB).toBe('MCP authorization is not available.')
    expect(openB).not.toHaveBeenCalled()
    await callbackB.close()
  })
})
