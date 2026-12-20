import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { connect as netConnect, createServer as netCreateServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  encodePipeFrame,
  encodePipeMessageFrames,
  PipeFrameDecoder,
  type PipeSocketLike
} from './agentThreadBrowserPipeCodec'
import {
  BrowserPipeClient,
  BROWSER_PIPE_PING_METHOD,
  BROWSER_PIPE_PING_RESULT,
  type BrowserPipeClientOptions
} from './agentThreadBrowserPipeClient'
import {
  BrowserPipeServer,
  BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT,
  BROWSER_PIPE_PREFIX
} from './agentThreadBrowserPipeServer'

class MemoryEndpoint extends EventEmitter {
  peer!: MemoryEndpoint
  closed = false
  writeImpl: (chunk: Buffer) => boolean = () => true
  write = vi.fn((chunk: Buffer): boolean => {
    if (this.closed) return false
    const ok = this.writeImpl(chunk)
    const copy = Buffer.from(chunk)
    queueMicrotask(() => {
      if (!this.peer.closed) this.peer.emit('data', copy)
    })
    return ok
  })
  destroy = vi.fn(() => this.closeBoth())
  private closeBoth(): void {
    if (this.closed) return
    this.closed = true
    this.peer.closed = true
    queueMicrotask(() => {
      this.emit('close')
      this.peer.emit('close')
      this.emit('end')
      this.peer.emit('end')
    })
  }
  asSocket(): PipeSocketLike {
    return this as unknown as PipeSocketLike
  }
}

const makePair = () => {
  const serverSide = new MemoryEndpoint()
  const clientSide = new MemoryEndpoint()
  serverSide.peer = clientSide
  clientSide.peer = serverSide
  return { serverSide, clientSide }
}

const flush = async (rounds = 20): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const NONCE = 'a'.repeat(64)
const pipeNameFor = (): string => BROWSER_PIPE_PREFIX + randomBytes(16).toString('hex')

const openServers: BrowserPipeServer[] = []
const openClients: BrowserPipeClient[] = []
const openSockets: Socket[] = []

afterEach(() => {
  for (const client of openClients.splice(0)) client.close()
  for (const server of openServers.splice(0)) server.close()
  for (const socket of openSockets.splice(0)) socket.destroy()
})

const makeDuplex = async (
  serverOptions: Partial<ConstructorParameters<typeof BrowserPipeServer>[0]> = {},
  clientOptions: Partial<BrowserPipeClientOptions> = {}
) => {
  const { serverSide, clientSide } = makePair()
  const server = new BrowserPipeServer({
    pipeName: pipeNameFor(),
    nonce: NONCE,
    handshakeTimeoutMs: 1000,
    ...serverOptions
  })
  openServers.push(server)
  server.attachSocket(serverSide.asSocket())
  const client = new BrowserPipeClient({
    pipeName: server.pipeName,
    nonce: NONCE,
    handlers: {
      [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
    },
    ...clientOptions,
    socket: clientSide.asSocket()
  })
  openClients.push(client)
  const connecting = client.connect()
  clientSide.emit('connect')
  await connecting
  await server.waitForHandshake()
  return { server, client, serverSide, clientSide }
}

describe('browser pipe server/client duplex transport (B6a)', () => {
  it('handshakes and round-trips ping', async () => {
    const { server } = await makeDuplex()
    expect(server.state).toBe('ready')
    const response = await server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    expect(response).toEqual({ result: BROWSER_PIPE_PING_RESULT, body: Buffer.alloc(0) })
  })

  it('fails closed on wrong nonce and keeps the session dead without retry', async () => {
    const { serverSide, clientSide } = makePair()
    const server = new BrowserPipeServer({ pipeName: pipeNameFor(), nonce: NONCE })
    openServers.push(server)
    server.attachSocket(serverSide.asSocket())
    const wrong = new BrowserPipeClient({
      pipeName: server.pipeName,
      nonce: 'b'.repeat(64),
      socket: clientSide.asSocket()
    })
    openClients.push(wrong)
    const connecting = wrong.connect()
    clientSide.emit('connect')
    await connecting
    await expect(server.waitForHandshake()).rejects.toMatchObject({ code: 'handshake-failed' })
    expect(server.state).toBe('dead')
    await flush()
    expect(serverSide.destroy).toHaveBeenCalled()
    await expect(
      server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 100 })
    ).rejects.toMatchObject({ code: 'session-dead' })
  })

  it('rejects malformed first frames as handshake failure', async () => {
    const { serverSide, clientSide } = makePair()
    const server = new BrowserPipeServer({ pipeName: pipeNameFor(), nonce: NONCE })
    openServers.push(server)
    server.attachSocket(serverSide.asSocket())
    clientSide.emit('connect')
    clientSide.write(encodePipeFrame({ t: 'req', id: 1, method: 'ping' }))
    await expect(server.waitForHandshake()).rejects.toMatchObject({ code: 'handshake-failed' })
    expect(server.state).toBe('dead')
  })

  it('validates request arguments, inflight cap, timeout and cancel', async () => {
    const deferred: Array<() => void> = []
    const { server, client } = await makeDuplex(
      { maxInFlight: 2 },
      {
        handlers: {
          slow: () =>
            new Promise((resolve) => {
              deferred.push(() => resolve({ result: 'slow-ok' }))
            }),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    await expect(server.request('', undefined, { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'invalid-request'
    })
    await expect(server.request('ping', undefined, { timeoutMs: 0 })).rejects.toMatchObject({
      code: 'invalid-timeout'
    })
    await expect(
      server.request('ping', undefined, { timeoutMs: 2147483648 })
    ).rejects.toMatchObject({
      code: 'invalid-timeout'
    })
    const first = server.request('slow', undefined, { timeoutMs: 1000 })
    const second = server.request('slow', undefined, { timeoutMs: 1000 })
    await expect(
      server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    ).rejects.toMatchObject({ code: 'in-flight-limit' })
    expect(server.inFlightCount).toBe(2)
    await flush()
    deferred.splice(0).forEach((resolve) => resolve())
    await expect(first).resolves.toMatchObject({ result: 'slow-ok' })
    await expect(second).resolves.toMatchObject({ result: 'slow-ok' })
    expect(server.inFlightCount).toBe(0)

    // Request timeout sends a cancel frame; a late response is dropped and counted.
    const cancelIds: number[] = []
    const slowAgain = await makeDuplex(
      {},
      {
        handlers: {
          slow: async () => {
            await wait(60)
            return { result: 'late' }
          },
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        },
        onCancel: (id) => cancelIds.push(id)
      }
    )
    await expect(
      slowAgain.server.request('slow', undefined, { timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'request-timeout' })
    expect(slowAgain.server.timeoutCount).toBe(1)
    await wait(100)
    expect(cancelIds.length).toBe(1)
    expect(slowAgain.client.cancelFrameCount).toBeGreaterThanOrEqual(1)
    expect(slowAgain.server.lateResponseCount).toBe(1)
    const ok = await slowAgain.server.request(BROWSER_PIPE_PING_METHOD, undefined, {
      timeoutMs: 1000
    })
    expect(ok.result).toBe(BROWSER_PIPE_PING_RESULT)
    void client
  })

  it('round-trips 4MB binary bodies via chunking and enforces method/message limits', async () => {
    const echo = (_params: unknown, ctx: { body: Buffer }) => ({ result: 'echo', body: ctx.body })
    const { server } = await makeDuplex(
      { methodLimits: { big: 1024 } },
      {
        handlers: {
          echo,
          big: () => ({ result: 'should-not-run' }),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    const bigBody = Buffer.alloc(4 * 1024 * 1024, 0x5a)
    const started = performance.now()
    const echoed = await server.request('echo', undefined, { timeoutMs: 5000, body: bigBody })
    const elapsed = performance.now() - started
    expect(echoed.result).toBe('echo')
    expect(echoed.body.equals(bigBody)).toBe(true)
    expect(elapsed).toBeLessThan(1000)

    // 1MB timing check (text-sized payload).
    const oneMb = Buffer.alloc(1024 * 1024, 0x41)
    const started2 = performance.now()
    const echoed2 = await server.request('echo', undefined, { timeoutMs: 5000, body: oneMb })
    expect(echoed2.body.length).toBe(1024 * 1024)
    expect(performance.now() - started2).toBeLessThan(1000)

    // Exceeds the 8MiB default outbound message cap: rejected before sending.
    const tooBig = Buffer.alloc(8 * 1024 * 1024, 1)
    await expect(
      server.request('echo', undefined, { timeoutMs: 5000, body: tooBig })
    ).rejects.toMatchObject({ code: 'message-too-large' })

    // Client-side per-method limit is hit for an inbound request: fixed error, session survives.
    const limited = await makeDuplex(
      { methodLimits: { big: 4096 } },
      {
        methodLimits: { big: 1024 },
        handlers: {
          big: () => ({ result: 'should-not-run' }),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    await expect(
      limited.server.request('big', undefined, { timeoutMs: 2000, body: Buffer.alloc(2048, 2) })
    ).rejects.toMatchObject({ code: 'message-too-large' })
    const stillAlive = await limited.server.request(BROWSER_PIPE_PING_METHOD, undefined, {
      timeoutMs: 1000
    })
    expect(stillAlive.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('rejects oversized responses before parsing and keeps the session alive', async () => {
    const { server } = await makeDuplex(
      { methodLimits: { echo: 1000 } },
      {
        handlers: {
          echo: () => ({ result: 'x'.repeat(2000) }),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    await expect(server.request('echo', undefined, { timeoutMs: 1000 })).rejects.toMatchObject({
      code: 'message-too-large'
    })
    const ping = await server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    expect(ping.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('discards a single notification over maxNotificationBytes and keeps the session alive', async () => {
    const { server, client } = await makeDuplex({ maxNotificationBytes: 100 })
    await client.notify('small', { ok: 1 })
    await client.notify('big', undefined, Buffer.alloc(300, 1))
    await client.notify('big2', undefined, Buffer.alloc(300, 2))
    await flush()
    expect(server.notificationOverflowCount).toBe(2)
    const notifications = server.takeNotifications()
    expect(notifications.map((n) => n.event)).toEqual([
      'small',
      BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT
    ])
    const ping = await server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    expect(ping.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('enforces the total notification queue byte cap, counts drops and emits one overflow notice', async () => {
    const { server, client } = await makeDuplex({
      maxNotificationBytes: 5000,
      maxNotificationQueueBytes: 900,
      maxNotificationQueue: 64
    })
    const payload = { p: 'x'.repeat(300) }
    for (let index = 0; index < 5; index += 1) await client.notify('progress', payload)
    await flush()
    expect(server.notificationOverflowCount).toBe(3)
    const notifications = server.takeNotifications()
    expect(notifications).toHaveLength(3)
    expect(notifications.slice(0, 2).map((n) => n.event)).toEqual(['progress', 'progress'])
    expect(notifications[2].event).toBe(BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT)
    const ping = await server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    expect(ping.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('discards an oversized chunked notification without parsing it and keeps the session alive', async () => {
    const { server, client } = await makeDuplex({ maxNotificationBytes: 1000 })
    await client.notify('big-chunk', undefined, Buffer.alloc(200_000, 0x42))
    await client.notify('after', { x: 1 })
    await flush()
    expect(server.notificationOverflowCount).toBe(1)
    const notifications = server.takeNotifications()
    expect(notifications.map((n) => n.event)).toEqual([
      BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT,
      'after'
    ])
    const ping = await server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    expect(ping.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('validates methodLimits, notification limits and request maxMessageBytes instead of clamping', async () => {
    const base = { pipeName: pipeNameFor(), nonce: NONCE }
    for (const bad of [0, -1, 1.5, Number.NaN, 8 * 1024 * 1024 + 1]) {
      expect(() => new BrowserPipeServer({ ...base, methodLimits: { x: bad } })).toThrow(
        /Invalid browser pipe method limit/
      )
    }
    expect(
      () =>
        new BrowserPipeServer({
          ...base,
          maxMessageBytes: 1000,
          methodLimits: { x: 1001 }
        })
    ).toThrow(/Invalid browser pipe method limit/)
    expect(
      () =>
        new BrowserPipeServer({
          ...base,
          maxMessageBytes: 1000,
          methodLimits: { x: 1, y: 1000 }
        })
    ).not.toThrow()
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => new BrowserPipeServer({ ...base, maxNotificationBytes: bad })).toThrow(
        /Invalid browser pipe notification limit/
      )
    }
    expect(
      () =>
        new BrowserPipeServer({
          ...base,
          maxMessageBytes: 1000,
          maxNotificationBytes: 1001
        })
    ).toThrow(/Invalid browser pipe notification limit/)
    for (const bad of [0, -1, 1.5, Number.NaN, 64 * 1024 * 1024 + 1]) {
      expect(() => new BrowserPipeServer({ ...base, maxNotificationQueueBytes: bad })).toThrow(
        /Invalid browser pipe notification queue bytes limit/
      )
    }
    const pair = makePair()
    for (const bad of [0, -1, 8 * 1024 * 1024 + 1]) {
      expect(
        () =>
          new BrowserPipeClient({
            pipeName: base.pipeName,
            nonce: NONCE,
            socket: pair.clientSide.asSocket(),
            methodLimits: { x: bad }
          })
      ).toThrow(/Invalid browser pipe method limit/)
    }
    const { server } = await makeDuplex({ maxMessageBytes: 1000 })
    for (const bad of [0, -1, 1.5, 1001, Number.NaN]) {
      await expect(
        server.request(BROWSER_PIPE_PING_METHOD, undefined, {
          timeoutMs: 1000,
          maxMessageBytes: bad
        })
      ).rejects.toMatchObject({ code: 'invalid-request' })
    }
    const ok = await server.request(BROWSER_PIPE_PING_METHOD, undefined, {
      timeoutMs: 1000,
      maxMessageBytes: 1000
    })
    expect(ok.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('bounds the notification queue and emits one fixed overflow notice', async () => {
    const { server, client } = await makeDuplex({ maxNotificationQueue: 4 })
    for (let index = 0; index < 10; index += 1) {
      await client.notify('progress', { index })
    }
    await flush()
    const notifications = server.takeNotifications()
    expect(notifications).toHaveLength(4)
    expect(notifications.slice(0, 3).map((n) => n.event)).toEqual([
      'progress',
      'progress',
      'progress'
    ])
    expect(notifications[3]).toEqual({
      event: BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT,
      body: null
    })
    expect(server.notificationOverflowCount).toBe(7)
  })

  it('rejects all pending requests immediately when the peer disconnects', async () => {
    const { server, clientSide } = await makeDuplex(
      {},
      {
        handlers: {
          slow: () => new Promise(() => undefined)
        }
      }
    )
    const pending = server.request('slow', undefined, { timeoutMs: 5000 })
    await flush()
    clientSide.destroy()
    await expect(pending).rejects.toMatchObject({ code: 'connection-closed' })
    expect(server.inFlightCount).toBe(0)
    expect(server.state).toBe('dead')
  })

  it('applies outbound queue backpressure and fails only the overflowing request', async () => {
    const { server, serverSide } = await makeDuplex(
      { maxOutboundQueueBytes: 150 },
      {
        handlers: {
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    serverSide.write.mockClear()
    serverSide.writeImpl = () => false
    const first = server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    await flush()
    // write returned false: the outbound queue is blocked for subsequent sends.
    const blocked = server.request(
      BROWSER_PIPE_PING_METHOD,
      { pad: 'x'.repeat(40) },
      { timeoutMs: 1000 }
    )
    await flush()
    await expect(
      server.request(BROWSER_PIPE_PING_METHOD, { pad: 'y'.repeat(200) }, { timeoutMs: 1000 })
    ).rejects.toMatchObject({ code: 'outbound-backpressure' })
    serverSide.writeImpl = () => true
    serverSide.emit('drain')
    await expect(first).resolves.toMatchObject({ result: BROWSER_PIPE_PING_RESULT })
    await expect(blocked).resolves.toMatchObject({ result: BROWSER_PIPE_PING_RESULT })
  })

  it('kills the session on protocol violations and rejects pending with fixed protocol-error', async () => {
    const { server, clientSide } = await makeDuplex(
      {},
      {
        handlers: {
          slow: () => new Promise(() => undefined)
        }
      }
    )
    const pending = server.request('slow', undefined, { timeoutMs: 5000 })
    await flush()
    clientSide.write(encodePipeFrame({ t: 'req', id: 99, method: 'ping' }))
    await expect(pending).rejects.toMatchObject({ code: 'protocol-error' })
    expect(server.state).toBe('dead')
    expect(server.failure?.code).toBe('protocol-error')
  })

  it('discards and counts unknown response ids', async () => {
    const { server, clientSide } = await makeDuplex()
    clientSide.write(encodePipeFrame({ t: 'res', id: 999, ok: true, result: 'ghost' }))
    await flush()
    expect(server.lateResponseCount).toBe(1)
    expect(server.state).toBe('ready')
  })
})

describe('browser pipe real named-pipe integration (same process, no Electron)', () => {
  it('handshakes, pings, round-trips 4MB, rejects >8MiB and refuses a second connection', async () => {
    const pipeName = pipeNameFor()
    const server = new BrowserPipeServer({ pipeName, nonce: NONCE, handshakeTimeoutMs: 2000 })
    openServers.push(server)
    await server.listen()
    const client = new BrowserPipeClient({
      pipeName,
      nonce: NONCE,
      handlers: {
        [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT }),
        echo: (_params, ctx) => ({ result: 'echo', body: ctx.body })
      }
    })
    openClients.push(client)
    const connecting = client.connect()
    await server.waitForHandshake()
    await connecting
    expect(server.state).toBe('ready')
    const ping = await server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    expect(ping).toEqual({ result: BROWSER_PIPE_PING_RESULT, body: Buffer.alloc(0) })
    const big = Buffer.alloc(4 * 1024 * 1024, 0x7b)
    const echoed = await server.request('echo', undefined, { timeoutMs: 5000, body: big })
    expect(echoed.body.equals(big)).toBe(true)
    await expect(
      server.request('echo', undefined, {
        timeoutMs: 5000,
        body: Buffer.alloc(8 * 1024 * 1024, 1)
      })
    ).rejects.toMatchObject({ code: 'message-too-large' })
    // Second connection after the first handshake must not be accepted.
    const secondResult = await new Promise<string>((resolve) => {
      const socket = netConnect(pipeName)
      openSockets.push(socket)
      let settled = false
      const done = (value: string): void => {
        if (settled) return
        settled = true
        resolve(value)
      }
      socket.once('error', () => done('error'))
      socket.once('close', () => done('closed'))
      socket.once('connect', () => {
        socket.write(Buffer.from('extra'))
        setTimeout(() => done(socket.destroyed ? 'closed' : 'open'), 200)
      })
      setTimeout(() => done('timeout'), 500)
    })
    expect(secondResult).not.toBe('open')
    const pingAfter = await server.request(BROWSER_PIPE_PING_METHOD, undefined, {
      timeoutMs: 1000
    })
    expect(pingAfter.result).toBe(BROWSER_PIPE_PING_RESULT)
  })

  it('reports handshake failure on wrong nonce and on handshake timeout over a real pipe', async () => {
    const pipeName = pipeNameFor()
    const server = new BrowserPipeServer({ pipeName, nonce: NONCE, handshakeTimeoutMs: 1000 })
    openServers.push(server)
    await server.listen()
    const wrong = new BrowserPipeClient({
      pipeName,
      nonce: 'c'.repeat(64),
      connectTimeoutMs: 1000
    })
    openClients.push(wrong)
    const connecting = wrong.connect()
    await expect(server.waitForHandshake()).rejects.toMatchObject({ code: 'handshake-failed' })
    await connecting.catch(() => undefined)
    expect(server.state).toBe('dead')

    const timeoutPipe = pipeNameFor()
    const timeoutServer = new BrowserPipeServer({
      pipeName: timeoutPipe,
      nonce: NONCE,
      handshakeTimeoutMs: 40
    })
    openServers.push(timeoutServer)
    await timeoutServer.listen()
    const started = performance.now()
    await expect(timeoutServer.waitForHandshake()).rejects.toMatchObject({
      code: 'handshake-failed'
    })
    expect(performance.now() - started).toBeGreaterThanOrEqual(30)
    expect(timeoutServer.state).toBe('dead')
    await new Promise<void>((resolve) => {
      const socket = netConnect(timeoutPipe)
      openSockets.push(socket)
      socket.once('error', () => resolve())
      socket.once('close', () => resolve())
      setTimeout(resolve, 100)
    })
  })
  it('reports pipe-unavailable when the pipe name is already occupied and never retries', async () => {
    const pipeName = pipeNameFor()
    const occupier = netCreateServer()
    await new Promise<void>((resolve, reject) => {
      occupier.once('error', reject)
      occupier.listen(pipeName, () => resolve())
    })
    try {
      const server = new BrowserPipeServer({ pipeName, nonce: NONCE })
      openServers.push(server)
      await expect(server.listen()).rejects.toMatchObject({ code: 'pipe-unavailable' })
      expect(server.state).toBe('dead')
      expect(server.failure?.code).toBe('pipe-unavailable')
      await expect(server.listen()).rejects.toMatchObject({ code: 'protocol-error' })
      expect(server.state).toBe('dead')
    } finally {
      await new Promise<void>((resolve) => occupier.close(() => resolve()))
    }
  })

  it('B6b-0: validates null/number timeout range; null without signal ends on close', async () => {
    const { server: pingServer } = await makeDuplex()
    for (const options of [
      { timeoutMs: 0 },
      { timeoutMs: -1 },
      { timeoutMs: 1.5 },
      { timeoutMs: 2147483648 }
    ]) {
      await expect(pingServer.request('ping', undefined, options)).rejects.toMatchObject({
        code: 'invalid-timeout'
      })
    }
    const controller = new AbortController()
    await expect(
      pingServer.request('ping', undefined, { timeoutMs: null, signal: controller.signal })
    ).resolves.toMatchObject({ result: BROWSER_PIPE_PING_RESULT })
    await expect(
      pingServer.request('ping', undefined, { timeoutMs: 2147483647 })
    ).resolves.toMatchObject({ result: BROWSER_PIPE_PING_RESULT })

    const { server } = await makeDuplex(
      {},
      {
        handlers: {
          stuck: () => new Promise(() => {}),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    const pending = server.request('stuck', undefined, { timeoutMs: null })
    await flush()
    expect(server.inFlightCount).toBe(1)
    server.close()
    await expect(pending).rejects.toMatchObject({ code: 'connection-closed' })
  })

  it('B6b-0: reserved requests use maxReservedInFlight beyond maxInFlight', async () => {
    const deferred: Array<() => void> = []
    const { server } = await makeDuplex(
      { maxInFlight: 1, maxReservedInFlight: 1 },
      {
        handlers: {
          slow: () =>
            new Promise((resolve) => {
              deferred.push(() => resolve({ result: 'slow' }))
            }),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    const normal = server.request('slow', undefined, { timeoutMs: 1000 })
    const reserved = server.request('slow', undefined, { timeoutMs: 1000, reserved: true })
    await flush()
    expect(server.inFlightCount).toBe(2)
    await expect(
      server.request('slow', undefined, { timeoutMs: 1000, reserved: true })
    ).rejects.toMatchObject({ code: 'in-flight-limit' })
    await expect(server.request('slow', undefined, { timeoutMs: 1000 })).rejects.toMatchObject({
      code: 'in-flight-limit'
    })
    deferred.splice(0).forEach((resolve) => resolve())
    await expect(normal).resolves.toMatchObject({ result: 'slow' })
    await expect(reserved).resolves.toMatchObject({ result: 'slow' })
  })

  it('B6b-0: already aborted signal rejects cancelled without sending or taking an in-flight slot', async () => {
    let pingCalls = 0
    let release: (() => void) | undefined
    const { server } = await makeDuplex(
      { maxInFlight: 1 },
      {
        handlers: {
          slow: () => new Promise((resolve) => (release = () => resolve({ result: 'slow' }))),
          [BROWSER_PIPE_PING_METHOD]: () => {
            pingCalls += 1
            return { result: BROWSER_PIPE_PING_RESULT }
          }
        }
      }
    )
    const slowController = new AbortController()
    const slow = server.request('slow', undefined, {
      timeoutMs: null,
      signal: slowController.signal
    })
    await flush()
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      server.request('ping', undefined, { timeoutMs: 1000, signal: aborted.signal })
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(pingCalls).toBe(0)
    expect(server.inFlightCount).toBe(1)
    release?.()
    await expect(slow).resolves.toMatchObject({ result: 'slow' })
  })

  it('B6b-0: abort after send sends cancel then accepts late reply; listener cleanup; grace timeout', async () => {
    const cancelIds: number[] = []
    let release: (() => void) | undefined
    const { server, client } = await makeDuplex(
      {},
      {
        handlers: {
          slow: () => new Promise((resolve) => (release = () => resolve({ result: 'late' }))),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        },
        onCancel: (id) => cancelIds.push(id)
      }
    )
    const controller = new AbortController()
    const pending = server.request('slow', undefined, {
      timeoutMs: 5000,
      signal: controller.signal
    })
    await flush()
    controller.abort()
    await flush()
    expect(cancelIds).toHaveLength(1)
    expect(server.cancelTimeoutCount).toBe(0)
    release?.()
    await expect(pending).resolves.toMatchObject({ result: 'late' })
    expect(server.timeoutCount).toBe(0)
    const cancelsBefore = client.cancelFrameCount
    controller.abort()
    await flush()
    expect(client.cancelFrameCount).toBe(cancelsBefore)

    let removed = false
    let added = false
    const listeners = new Set<() => void>()
    const fakeSignal = {
      aborted: false,
      addEventListener: (_type: string, listener: () => void) => {
        added = true
        listeners.add(listener)
      },
      removeEventListener: (_type: string, listener: () => void) => {
        removed = true
        listeners.delete(listener)
      }
    } as unknown as AbortSignal
    await expect(
      server.request('ping', undefined, { timeoutMs: 1000, signal: fakeSignal })
    ).resolves.toMatchObject({ result: BROWSER_PIPE_PING_RESULT })
    expect(added).toBe(true)
    expect(removed).toBe(true)
    expect(listeners.size).toBe(0)
  })

  it('B6b-0: abort without reply rejects cancel-timeout after cancelGraceMs and counts', async () => {
    const { server } = await makeDuplex(
      {},
      {
        handlers: {
          stuck: () => new Promise(() => {}),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    const controller = new AbortController()
    const pending = server.request('stuck', undefined, {
      timeoutMs: 5000,
      signal: controller.signal,
      cancelGraceMs: 30
    })
    await flush()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancel-timeout' })
    expect(server.cancelTimeoutCount).toBe(1)
    expect(server.timeoutCount).toBe(1)
    expect(server.inFlightCount).toBe(0)
  })

  it('B6b-0: onNotification flushes queue synchronously, ignores errors, rejects second listener, unsubscribes', async () => {
    const { server, client } = await makeDuplex()
    await client.notify('a', { n: 1 })
    await client.notify('b', { n: 2 })
    await flush()
    const events: string[] = []
    const unsubscribe = server.onNotification((notification) => {
      events.push(notification.event)
      if (events.length === 1) throw new Error('listener boom')
    })
    expect(events).toEqual(['a', 'b'])
    expect(server.takeNotifications()).toEqual([])
    expect(() => server.onNotification(() => undefined)).toThrow()
    await client.notify('c', { n: 3 })
    await flush()
    expect(events).toEqual(['a', 'b', 'c'])
    await expect(
      server.request(BROWSER_PIPE_PING_METHOD, undefined, { timeoutMs: 1000 })
    ).resolves.toMatchObject({ result: BROWSER_PIPE_PING_RESULT })
    unsubscribe()
    await client.notify('d', { n: 4 })
    await flush()
    expect(server.takeNotifications().map((notification) => notification.event)).toEqual(['d'])
    const unsub2 = server.onNotification(() => undefined)
    unsub2()
    server.onNotification(() => undefined)()
  })

  it('B6b-0: listener receives one overflow notice for every dropped notification', async () => {
    const { server, client } = await makeDuplex({ maxNotificationBytes: 4 })
    const events: string[] = []
    server.onNotification((notification) => events.push(notification.event))
    await client.notify('x', undefined, new Uint8Array(5))
    await client.notify('y', undefined, new Uint8Array(5))
    await flush()
    expect(server.notificationOverflowCount).toBe(2)
    expect(events).toEqual([
      BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT,
      BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT
    ])
  })
})

void PipeFrameDecoder
void encodePipeMessageFrames

describe('B6b-3o-P large JSON through real pipe transport', () => {
  it('round-trips a ~1MiB result from client handler', async () => {
    const payload = 'x'.repeat(1024 * 1024)
    const { server } = await makeDuplex(
      { methodLimits: { big: 8 * 1024 * 1024 } },
      {
        maxMessageBytes: 8 * 1024 * 1024,
        handlers: {
          big: () => ({ result: { data: payload } }),
          [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
        }
      }
    )
    const response = await server.request('big', undefined, { timeoutMs: 1000 })
    expect(response.result).toEqual({ data: payload })
  })

  it('delivers ~1MiB notification params to server listener', async () => {
    const url = `https://a.test/?${'a'.repeat(1024 * 1024)}`
    const { server, client } = await makeDuplex(
      { maxNotificationBytes: 8 * 1024 * 1024, maxNotificationQueueBytes: 8 * 1024 * 1024 },
      { maxMessageBytes: 8 * 1024 * 1024 }
    )
    await client.notify('page.url', { pageId: 'p-1', url })
    await flush()
    const notifications = server.takeNotifications()
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.event).toBe('page.url')
    expect(notifications[0]?.params).toEqual({ pageId: 'p-1', url })
  })
})

describe('B6b-3-0 PipeServer.onTerminated', () => {
  it('fires once with the right failure code on every dead/closed path', async () => {
    // wrong nonce -> failHandshake
    {
      const { serverSide, clientSide } = makePair()
      const server = new BrowserPipeServer({ pipeName: pipeNameFor(), nonce: NONCE })
      openServers.push(server)
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      server.attachSocket(serverSide.asSocket())
      const wrong = new BrowserPipeClient({
        pipeName: server.pipeName,
        nonce: 'b'.repeat(64),
        socket: clientSide.asSocket()
      })
      openClients.push(wrong)
      const connecting = wrong.connect()
      clientSide.emit('connect')
      await connecting.catch(() => undefined)
      await expect(server.waitForHandshake()).rejects.toMatchObject({ code: 'handshake-failed' })
      expect(failures.map((f) => f.code)).toEqual(['handshake-failed'])
      expect(failures[0]).toBe(server.failure)
      serverSide.emit('close')
      serverSide.emit('end')
      serverSide.emit('error')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // handshake timeout
    {
      const { serverSide } = makePair()
      const server = new BrowserPipeServer({
        pipeName: pipeNameFor(),
        nonce: NONCE,
        handshakeTimeoutMs: 20
      })
      openServers.push(server)
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      server.attachSocket(serverSide.asSocket())
      await expect(server.waitForHandshake()).rejects.toMatchObject({ code: 'handshake-failed' })
      await wait(35)
      expect(failures.map((f) => f.code)).toEqual(['handshake-failed'])
      expect(failures[0]).toBe(server.failure)
      serverSide.emit('close')
      serverSide.emit('error')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // protocol violation
    {
      const { server, clientSide } = await makeDuplex()
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      clientSide.write(encodePipeFrame({ t: 'req', id: 99, method: 'ping' }))
      await flush()
      expect(failures.map((f) => f.code)).toEqual(['protocol-error'])
      expect(failures[0]).toBe(server.failure)
      clientSide.emit('close')
      clientSide.emit('end')
      clientSide.emit('error')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // frame too large
    {
      const { server, clientSide } = await makeDuplex({ maxFrameBytes: 512 })
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      const prefix = Buffer.alloc(8)
      prefix.writeUInt32LE(600, 0)
      prefix.writeUInt32LE(0, 4)
      clientSide.write(prefix)
      await flush()
      expect(failures.map((f) => f.code)).toEqual(['frame-too-large'])
      expect(failures[0]).toBe(server.failure)
      clientSide.emit('close')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // ready socket end
    {
      const { server, serverSide } = await makeDuplex()
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      serverSide.emit('end')
      expect(failures.map((f) => f.code)).toEqual(['connection-closed'])
      expect(failures[0]).toBe(server.failure)
      serverSide.emit('close')
      serverSide.emit('error')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // ready socket error
    {
      const { server, serverSide } = await makeDuplex()
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      serverSide.emit('error')
      expect(failures.map((f) => f.code)).toEqual(['connection-closed'])
      expect(failures[0]).toBe(server.failure)
      serverSide.emit('close')
      serverSide.emit('end')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // explicit close()
    {
      const { server, serverSide } = await makeDuplex()
      const failures: Array<{ code: string }> = []
      server.onTerminated((failure) => failures.push(failure))
      server.close()
      expect(failures.map((f) => f.code)).toEqual(['connection-closed'])
      expect(failures[0]).toBe(server.failure)
      serverSide.emit('close')
      serverSide.emit('end')
      serverSide.emit('error')
      await flush()
      expect(failures).toHaveLength(1)
    }
    // listen pipe-unavailable
    {
      const pipeName = pipeNameFor()
      const occupier = netCreateServer()
      await new Promise<void>((resolve, reject) => {
        occupier.once('error', reject)
        occupier.listen(pipeName, () => resolve())
      })
      try {
        const server = new BrowserPipeServer({ pipeName, nonce: NONCE })
        openServers.push(server)
        const failures: Array<{ code: string }> = []
        server.onTerminated((failure) => failures.push(failure))
        await expect(server.listen()).rejects.toMatchObject({ code: 'pipe-unavailable' })
        expect(failures.map((f) => f.code)).toEqual(['pipe-unavailable'])
        expect(failures[0]).toBe(server.failure)
        server.close()
        expect(failures).toHaveLength(1)
      } finally {
        await new Promise<void>((resolve) => occupier.close(() => resolve()))
      }
    }
  })

  it('close then later socket events only fire once', async () => {
    const { server, serverSide } = await makeDuplex()
    const failures: Array<{ code: string }> = []
    server.onTerminated((failure) => failures.push(failure))
    server.close()
    server.close()
    serverSide.emit('close')
    serverSide.emit('end')
    serverSide.emit('error')
    await flush()
    expect(failures).toHaveLength(1)
    expect(failures[0]?.code).toBe('connection-closed')
  })

  it('unsubscribing before termination prevents the callback', async () => {
    const { server, serverSide } = await makeDuplex()
    const failures: Array<{ code: string }> = []
    const unsubscribe = server.onTerminated((failure) => failures.push(failure))
    unsubscribe()
    unsubscribe()
    server.close()
    serverSide.emit('close')
    serverSide.emit('end')
    await flush()
    expect(failures).toHaveLength(0)
  })

  it('late attach delivers once in a microtask unless immediately unsubscribed', async () => {
    const server = new BrowserPipeServer({ pipeName: pipeNameFor(), nonce: NONCE })
    openServers.push(server)
    server.close()
    const failures: Array<{ code: string }> = []
    server.onTerminated((failure) => failures.push(failure))
    expect(failures).toHaveLength(0)
    await flush()
    expect(failures).toHaveLength(1)
    expect(failures[0]).toBe(server.failure)
    expect(failures[0]?.code).toBe('connection-closed')

    const late = new BrowserPipeServer({ pipeName: pipeNameFor(), nonce: NONCE })
    openServers.push(late)
    late.close()
    const cancelled: Array<{ code: string }> = []
    const unsubscribe = late.onTerminated((failure) => cancelled.push(failure))
    unsubscribe()
    await flush()
    expect(cancelled).toHaveLength(0)
  })

  it('rejects a second listener with the fixed error message', async () => {
    const { server } = await makeDuplex()
    const unsubscribe = server.onTerminated(() => undefined)
    expect(() => server.onTerminated(() => undefined)).toThrow(
      'A termination listener is already attached.'
    )
    unsubscribe()
    const unsubscribe2 = server.onTerminated(() => undefined)
    unsubscribe2()
  })

  it('swallows listener errors and still rejects pending requests', async () => {
    const { server } = await makeDuplex(
      {},
      { handlers: { slow: () => new Promise(() => undefined) } }
    )
    const pending = server.request('slow', undefined, { timeoutMs: 5000 })
    await flush()
    const seen: string[] = []
    server.onTerminated((failure) => {
      seen.push(failure.code)
      throw new Error('listener boom')
    })
    server.close()
    await expect(pending).rejects.toMatchObject({ code: 'connection-closed' })
    expect(seen).toEqual(['connection-closed'])
    expect(server.inFlightCount).toBe(0)
  })

  it('delivers notification before termination when data and end arrive in the same tick', async () => {
    const { server, serverSide } = await makeDuplex()
    const order: string[] = []
    server.onNotification((notification) => order.push(`ntf:${notification.event}`))
    server.onTerminated((failure) => order.push(`term:${failure.code}`))
    serverSide.emit('data', encodePipeFrame({ t: 'ntf', event: 'note', params: { n: 1 } }))
    serverSide.emit('end')
    await flush()
    expect(order).toEqual(['ntf:note', 'term:connection-closed'])
  })
})
