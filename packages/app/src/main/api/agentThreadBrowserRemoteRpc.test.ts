import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  PageClosedError
} from './agentThreadBrowserErrors'
import {
  BROWSER_RPC_MAX_MESSAGE_BYTES,
  BROWSER_RPC_METHOD_LIMITS,
  backstopTimeoutMs,
  type BrowserRpcEvent
} from './agentThreadBrowserRpc'
import { PipeRpcError } from './agentThreadBrowserPipeCodec'
import { BrowserPipeClient, type BrowserPipeClientOptions } from './agentThreadBrowserPipeClient'
import {
  BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT,
  BROWSER_PIPE_PREFIX,
  BrowserPipeServer,
  type BrowserPipeNotification,
  type BrowserPipeRequestOptions,
  type BrowserPipeResponse,
  type BrowserPipeServerState
} from './agentThreadBrowserPipeServer'
import {
  createRemoteRpc,
  remotePipeServerOptions,
  type RemoteRpcDeadCause,
  type RemoteRpcLogger,
  type RemoteRpcServer
} from './agentThreadBrowserRemoteRpc'

const NONCE = 'a'.repeat(64)
const pipeNameFor = (): string => BROWSER_PIPE_PREFIX + randomBytes(16).toString('hex')

class FakeRpcServer implements RemoteRpcServer {
  stateValue: BrowserPipeServerState = 'ready'
  readonly requests: Array<{
    method: string
    params: unknown
    options: BrowserPipeRequestOptions | undefined
  }> = []
  closeCalls = 0
  notificationListener: ((notification: BrowserPipeNotification) => void) | null = null
  terminationListener: ((failure: PipeRpcError) => void) | null = null
  requestImpl: (
    method: string,
    params: unknown,
    options: BrowserPipeRequestOptions | undefined
  ) => Promise<BrowserPipeResponse> = async () => ({
    result: { ok: true, value: null },
    body: Buffer.alloc(0)
  })

  get state(): BrowserPipeServerState {
    return this.stateValue
  }

  request(
    method: string,
    params?: unknown,
    options?: BrowserPipeRequestOptions
  ): Promise<BrowserPipeResponse> {
    this.requests.push({ method, params, options })
    return this.requestImpl(method, params, options)
  }

  onNotification(listener: (notification: BrowserPipeNotification) => void): () => void {
    this.notificationListener = listener
    return () => {
      if (this.notificationListener === listener) this.notificationListener = null
    }
  }

  onTerminated(listener: (failure: PipeRpcError) => void): () => void {
    this.terminationListener = listener
    return () => {
      if (this.terminationListener === listener) this.terminationListener = null
    }
  }

  close(): void {
    this.closeCalls += 1
    this.stateValue = 'closed'
  }

  emitNotification(notification: BrowserPipeNotification): void {
    this.notificationListener?.(notification)
  }

  emitTerminated(failure: PipeRpcError): void {
    this.terminationListener?.(failure)
  }
}

const okResponse = (value: unknown, body: Buffer = Buffer.alloc(0)): BrowserPipeResponse => ({
  result: { ok: true, value },
  body
})

const makeLogger = (): { logger: RemoteRpcLogger; warnings: string[] } => {
  const warnings: string[] = []
  const logger: RemoteRpcLogger = {
    debug: () => undefined,
    warning: (message: string, ..._rest: unknown[]) => {
      warnings.push(message)
    }
  }
  return { logger, warnings }
}

const setup = () => {
  const server = new FakeRpcServer()
  const events: BrowserRpcEvent[] = []
  const dead: RemoteRpcDeadCause[] = []
  const { logger, warnings } = makeLogger()
  const rpc = createRemoteRpc(server, {
    onEvent: (event) => {
      events.push(event)
    },
    onDead: (cause) => {
      dead.push(cause)
    },
    logger
  })
  return { server, rpc, events, dead, warnings }
}

describe('B6b-3-1 remote RPC call layer', () => {
  it('remotePipeServerOptions fixes the required PipeServer limits', () => {
    const options = remotePipeServerOptions(pipeNameFor(), NONCE, 60000)
    expect(options.handshakeTimeoutMs).toBe(60000)
    expect(options.maxMessageBytes).toBe(BROWSER_RPC_MAX_MESSAGE_BYTES)
    expect(options.maxOutboundQueueBytes).toBe(80 * 1024 * 1024)
    expect(options.maxNotificationBytes).toBe(8 * 1024 * 1024)
    expect(options.maxNotificationQueue).toBe(4096)
    expect(options.maxNotificationQueueBytes).toBe(64 * 1024 * 1024)
    expect(options.methodLimits).toBe(BROWSER_RPC_METHOD_LIMITS)
    expect(options.maxReservedInFlight).toBe(8)
  })

  it('attaches notification and termination listeners synchronously', () => {
    const { server } = setup()
    expect(server.notificationListener).not.toBeNull()
    expect(server.terminationListener).not.toBeNull()
  })

  it('already-aborted signal adds aborted:true and does not pass the signal', async () => {
    const { rpc, server } = setup()
    server.requestImpl = async () => okResponse({ url: 'https://a.test/', status: null })
    const controller = new AbortController()
    controller.abort()
    const params = { pageId: 'p1', url: 'https://a.test/', timeout: 1 }
    await rpc.call('page.goto', params, { timeoutS: 1, signal: controller.signal })
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.params).toEqual({ ...params, aborted: true })
    expect(server.requests[0]?.options?.signal).toBeUndefined()
    expect('aborted' in params).toBe(false)
  })

  it('live signal is passed unchanged and params get no aborted key', async () => {
    const { rpc, server } = setup()
    server.requestImpl = async () => okResponse({ url: 'https://a.test/', status: null })
    const controller = new AbortController()
    const params = { pageId: 'p1', url: 'https://a.test/', timeout: 1 }
    await rpc.call('page.goto', params, { timeoutS: 1, signal: controller.signal })
    expect(server.requests[0]?.params).toEqual(params)
    expect(server.requests[0]?.params).not.toHaveProperty('aborted')
    expect(server.requests[0]?.options?.signal).toBe(controller.signal)
  })

  it('uses backstopTimeoutMs and reserved from the method table', async () => {
    const { rpc, server } = setup()
    server.requestImpl = async (method) => {
      if (method === 'page.close' || method === 'browser.quit') return okResponse({})
      if (method === 'browser.processIds') return okResponse({ pids: [1, 2] })
      return okResponse({ url: 'https://a.test/', status: null })
    }
    await rpc.call('page.close', { pageId: 'p1', timeout: 5 }, { timeoutS: 5 })
    await rpc.call('browser.quit', {})
    await rpc.call(
      'page.goto',
      { pageId: 'p1', url: 'https://a.test/', timeout: 2 },
      { timeoutS: 2 }
    )
    await rpc.call('browser.processIds', {})
    expect(
      server.requests.map((request) => ({
        method: request.method,
        timeoutMs: request.options?.timeoutMs,
        reserved: request.options?.reserved
      }))
    ).toEqual([
      { method: 'page.close', timeoutMs: 20000, reserved: true },
      { method: 'browser.quit', timeoutMs: 30000, reserved: true },
      { method: 'page.goto', timeoutMs: 17000, reserved: false },
      { method: 'browser.processIds', timeoutMs: 10000, reserved: false }
    ])
    expect(backstopTimeoutMs('page.close', 5)).toBe(20000)
    expect(backstopTimeoutMs('browser.quit', undefined)).toBe(30000)
    expect(backstopTimeoutMs('page.goto', 2)).toBe(17000)
    expect(backstopTimeoutMs('browser.processIds', undefined)).toBe(10000)
  })

  it('reconstructs all five error envelope tags and does not mark dead', async () => {
    const tags = [
      'DriverError',
      'DriverTimeoutError',
      'DriverDisconnectedError',
      'PageClosedError',
      'ContextDestroyedError'
    ]
    for (const tag of tags) {
      const { rpc, server, dead } = setup()
      server.requestImpl = async () => ({
        result: { ok: false, error: { tag, message: 'failed', detail: 'detail' } },
        body: Buffer.alloc(0)
      })
      await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
        name: tag,
        message: 'failed',
        detail: 'detail'
      })
      expect(dead).toEqual([])
      expect(server.closeCalls).toBe(0)
    }
    expect(new DriverError('x')).toBeInstanceOf(DriverError)
    expect(new DriverTimeoutError('x')).toBeInstanceOf(DriverError)
    expect(new DriverDisconnectedError('x')).toBeInstanceOf(DriverError)
    expect(new PageClosedError('x')).toBeInstanceOf(DriverError)
    expect(new ContextDestroyedError('x')).toBeInstanceOf(DriverError)
  })

  it.each([
    'protocol-error',
    'frame-too-large',
    'handshake-failed',
    'not-connected',
    'session-dead',
    'connection-closed',
    'request-timeout',
    'cancel-timeout',
    'pipe-unavailable'
  ])('pipe error %s fails closed exactly once and dead calls reject immediately', async (code) => {
    const { rpc, server, dead } = setup()
    server.requestImpl = async () => {
      throw new PipeRpcError(code)
    }
    await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
      name: 'DriverDisconnectedError',
      message: 'the browser closed unexpectedly'
    })
    expect(dead).toEqual([
      code === 'protocol-error' || code === 'frame-too-large' ? 'protocol' : 'disconnected'
    ])
    expect(server.closeCalls).toBe(1)
    const before = server.requests.length
    await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
      name: 'DriverDisconnectedError',
      message: 'the browser closed unexpectedly'
    })
    expect(server.requests.length).toBe(before)
    expect(dead).toHaveLength(1)
    expect(server.closeCalls).toBe(1)
  })

  it('cancelled pipe error stays a normal DriverError and does not mark dead', async () => {
    const { rpc, server, dead } = setup()
    server.requestImpl = async () => {
      throw new PipeRpcError('cancelled')
    }
    await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
      name: 'DriverError',
      message: 'the call was cancelled'
    })
    expect(dead).toEqual([])
    expect(server.closeCalls).toBe(0)
    expect(server.state).toBe('ready')
    server.requestImpl = async () => okResponse({ pids: [3] })
    const result = await rpc.call('browser.processIds', {})
    expect(result.value).toEqual({ pids: [3] })
  })

  it('invalid result envelope fails closed with protocol cause', async () => {
    const { rpc, server, dead } = setup()
    server.requestImpl = async () => okResponse({})
    await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
      name: 'DriverDisconnectedError',
      message: 'the browser closed unexpectedly'
    })
    expect(dead).toEqual(['protocol'])
    expect(server.closeCalls).toBe(1)
    await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
      name: 'DriverDisconnectedError'
    })
    expect(server.requests).toHaveLength(1)
  })

  it('dispatches valid notifications and fails closed on body, unknown event, and overflow', () => {
    {
      const { server, events, dead } = setup()
      server.emitNotification({
        event: 'page.url',
        params: { pageId: 'p1', url: 'https://a.test/' },
        body: null
      })
      expect(events).toEqual([
        { event: 'page.url', params: { pageId: 'p1', url: 'https://a.test/' } }
      ])
      expect(dead).toEqual([])
    }
    {
      const { server, events, dead } = setup()
      server.emitNotification({
        event: 'page.url',
        params: { pageId: 'p1', url: 'https://a.test/' },
        body: Buffer.from('x')
      })
      expect(events).toEqual([])
      expect(dead).toEqual(['protocol'])
      expect(server.closeCalls).toBe(1)
    }
    {
      const { server, events, dead } = setup()
      server.emitNotification({ event: 'unknown.event', params: {}, body: null })
      expect(events).toEqual([])
      expect(dead).toEqual(['protocol'])
    }
    {
      const { server, events, dead } = setup()
      server.emitNotification({ event: BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT, body: null })
      expect(events).toEqual([])
      expect(dead).toEqual(['overflow'])
      expect(server.closeCalls).toBe(1)
    }
  })

  it('swallows onEvent throws with logger and continues delivering later events', () => {
    const server = new FakeRpcServer()
    const seen: string[] = []
    const dead: RemoteRpcDeadCause[] = []
    const warnings: string[] = []
    const logger: RemoteRpcLogger = {
      debug: () => undefined,
      warning: (message: string) => {
        warnings.push(message)
      }
    }
    createRemoteRpc(server, {
      onEvent: (event) => {
        seen.push(event.event)
        if (seen.length === 1) throw new Error('event handler boom')
      },
      onDead: (cause) => {
        dead.push(cause)
      },
      logger
    })
    server.emitNotification({
      event: 'page.url',
      params: { pageId: 'p1', url: 'https://a.test/' },
      body: null
    })
    server.emitNotification({
      event: 'window.opening',
      params: { pageId: 'p1' },
      body: null
    })
    expect(seen).toEqual(['page.url', 'window.opening'])
    expect(warnings.length).toBeGreaterThan(0)
    expect(dead).toEqual([])
  })

  it('active closing suppresses onDead on termination and marks dead for later calls', async () => {
    const { rpc, server, dead } = setup()
    rpc.beginClosing()
    server.emitTerminated(new PipeRpcError('connection-closed'))
    expect(dead).toEqual([])
    expect(server.closeCalls).toBe(0)
    await expect(rpc.call('browser.processIds', {})).rejects.toMatchObject({
      name: 'DriverDisconnectedError',
      message: 'the browser closed unexpectedly'
    })
    expect(server.requests).toHaveLength(0)
  })

  it('non-active termination fails closed with disconnected cause once', () => {
    const { server, dead } = setup()
    server.emitTerminated(new PipeRpcError('connection-closed'))
    server.emitTerminated(new PipeRpcError('connection-closed'))
    expect(dead).toEqual(['disconnected'])
    expect(server.closeCalls).toBe(1)
  })
  it('failProtocol triggers fail-closed protocol once and dead calls just return the error', () => {
    const { rpc, server, dead } = setup()
    const first = rpc.failProtocol()
    expect(first).toBeInstanceOf(DriverDisconnectedError)
    expect(first.message).toBe('the browser closed unexpectedly')
    expect(dead).toEqual(['protocol'])
    expect(server.closeCalls).toBe(1)
    const second = rpc.failProtocol()
    expect(second).toBeInstanceOf(DriverDisconnectedError)
    expect(second.message).toBe('the browser closed unexpectedly')
    expect(dead).toEqual(['protocol'])
    expect(server.closeCalls).toBe(1)
  })
})

const openClients: BrowserPipeClient[] = []
const openServers: BrowserPipeServer[] = []
afterEach(() => {
  for (const client of openClients.splice(0)) client.close()
  for (const server of openServers.splice(0)) server.close()
})

describe('B6b-3-1 remote RPC with real PipeServer and BrowserPipeClient', () => {
  it('round-trips a large result with body, orders notification before resolve, and reports disconnect', async () => {
    const pipeName = pipeNameFor()
    const server = new BrowserPipeServer(remotePipeServerOptions(pipeName, NONCE, 1000))
    openServers.push(server)
    const order: string[] = []
    const events: BrowserRpcEvent[] = []
    const dead: RemoteRpcDeadCause[] = []
    let resolveDead: (() => void) | null = null
    const deadPromise = new Promise<void>((resolve) => {
      resolveDead = resolve
    })
    const rpc = createRemoteRpc(server, {
      onEvent: (event) => {
        order.push('event')
        events.push(event)
      },
      onDead: (cause) => {
        order.push('dead')
        dead.push(cause)
        if (resolveDead !== null) resolveDead()
      },
      logger: { debug: () => undefined, warning: () => undefined }
    })
    await server.listen()

    const body = Buffer.alloc(70_000, 7)
    let client: BrowserPipeClient | null = null
    const handlers: NonNullable<BrowserPipeClientOptions['handlers']> = {
      'page.screenshot': async () => {
        const active = client
        if (active === null) throw new Error('client is not ready')
        await active.notify('page.url', { pageId: 'p1', url: 'https://a.test/' })
        return { result: { ok: true, value: { bytes: body.length } }, body }
      },
      'page.snapshot': async () => {
        const active = client
        if (active === null) throw new Error('client is not ready')
        await active.notify('window.opening', { pageId: 'p1' })
        return { result: { ok: true, value: { snapshot: 'x'.repeat(70_000) } } }
      }
    }
    const pipeClient = new BrowserPipeClient({ pipeName, nonce: NONCE, handlers })
    client = pipeClient
    openClients.push(pipeClient)
    await pipeClient.connect()
    await server.waitForHandshake()

    const screenshot = await rpc
      .call(
        'page.screenshot',
        { pageId: 'p1', fullPage: false, maxHeight: 1000, imageType: 'png', timeout: 1 },
        { timeoutS: 1 }
      )
      .then((value) => {
        order.push('resolved')
        return value
      })
    expect(screenshot.value).toEqual({ bytes: body.length })
    expect(screenshot.body.equals(body)).toBe(true)
    expect(events).toEqual([
      {
        event: 'page.url',
        params: { pageId: 'p1', url: 'https://a.test/' }
      }
    ])
    expect(order).toEqual(['event', 'resolved'])

    const snapshot = await rpc.call('page.snapshot', { pageId: 'p1', timeout: 1 }, { timeoutS: 1 })
    expect(snapshot.value.snapshot.length).toBe(70_000)
    expect(events).toHaveLength(2)

    pipeClient.close()
    await deadPromise
    expect(dead).toEqual(['disconnected'])
  })
})
