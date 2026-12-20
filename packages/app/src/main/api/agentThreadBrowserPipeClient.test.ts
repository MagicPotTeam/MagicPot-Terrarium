import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  encodePipeFrame,
  encodePipeMessageFrames,
  PipeFrameDecoder,
  type PipeLogicalMessage,
  type PipeSocketLike
} from './agentThreadBrowserPipeCodec'
import {
  BROWSER_PIPE_PING_METHOD,
  BROWSER_PIPE_PING_RESULT,
  BrowserPipeClient,
  type BrowserPipeClientOptions,
  type PipeClientDisconnectReason
} from './agentThreadBrowserPipeClient'
import { BROWSER_PIPE_PREFIX } from './agentThreadBrowserPipeServer'

const NONCE = 'a'.repeat(64)
const PIPE = BROWSER_PIPE_PREFIX + 'b'.repeat(32)

class FakeSocket extends EventEmitter {
  closed = false
  write = vi.fn((_chunk: Buffer): boolean => true)
  destroy = vi.fn(() => {
    if (this.closed) return
    this.closed = true
    queueMicrotask(() => {
      this.emit('close')
      this.emit('end')
    })
  })
  asSocket(): PipeSocketLike {
    return this as unknown as PipeSocketLike
  }
}

const openClients: BrowserPipeClient[] = []

afterEach(() => {
  for (const client of openClients.splice(0)) client.close()
  vi.useRealTimers()
})

const makeConnected = (
  options: Partial<BrowserPipeClientOptions> = {},
  handlers: BrowserPipeClientOptions['handlers'] = {
    [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
  }
) => {
  const socket = new FakeSocket()
  const client = new BrowserPipeClient({
    pipeName: PIPE,
    nonce: NONCE,
    handlers,
    ...options,
    socket: socket.asSocket()
  })
  openClients.push(client)
  const connecting = client.connect()
  socket.emit('connect')
  return { socket, client, connecting }
}

const decodeWrites = (socket: FakeSocket, fromIndex = 0) => {
  const decoder = new PipeFrameDecoder()
  const out: PipeLogicalMessage[] = []
  for (const call of socket.write.mock.calls.slice(fromIndex)) {
    out.push(...decoder.push(call[0] as Buffer))
  }
  decoder.end()
  return out
}

const flush = async (rounds = 12): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

describe('browser pipe client (B6a)', () => {
  it('validates pipe name/nonce and sends binary hello on connect', async () => {
    expect(
      () =>
        new BrowserPipeClient({
          pipeName: 'bad',
          nonce: NONCE,
          socket: new FakeSocket().asSocket()
        })
    ).toThrow(/Pipe protocol error/)
    expect(
      () =>
        new BrowserPipeClient({
          pipeName: PIPE,
          nonce: 'short',
          socket: new FakeSocket().asSocket()
        })
    ).toThrow(/Pipe protocol error/)
    const { socket, connecting } = makeConnected()
    await connecting
    expect(socket.write).toHaveBeenCalledOnce()
    const frames = decodeWrites(socket)
    expect(frames).toHaveLength(1)
    expect(frames[0].header).toEqual({ t: 'hello', nonce: NONCE })
    expect(frames[0].body.length).toBe(0)
  })

  it('times out connecting and reports timeout without retry', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket()
    const reasons: PipeClientDisconnectReason[] = []
    const client = new BrowserPipeClient({
      pipeName: PIPE,
      nonce: NONCE,
      socket: socket.asSocket(),
      connectTimeoutMs: 15000,
      onDisconnected: (reason) => reasons.push(reason)
    })
    openClients.push(client)
    const promise = client.connect()
    const assertion = expect(promise).rejects.toMatchObject({ code: 'handshake-failed' })
    vi.advanceTimersByTime(14999)
    expect(client.state).toBe('connecting')
    vi.advanceTimersByTime(1)
    await assertion
    expect(client.state).toBe('dead')
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(reasons).toEqual(['timeout'])
    socket.emit('connect')
    expect(socket.write).not.toHaveBeenCalled()
  })

  it('reports error and closed socket disconnects', async () => {
    const errorReasons: PipeClientDisconnectReason[] = []
    const a = makeConnected({ onDisconnected: (reason) => errorReasons.push(reason) })
    await a.connecting
    a.socket.emit('error')
    expect(errorReasons).toEqual(['error'])
    expect(a.client.state).toBe('dead')
    const closedReasons: PipeClientDisconnectReason[] = []
    const b = makeConnected({ onDisconnected: (reason) => closedReasons.push(reason) })
    await b.connecting
    b.socket.emit('close')
    expect(closedReasons).toEqual(['closed'])
    expect(b.client.state).toBe('dead')
  })

  it('handles ping, unknown method, handler errors, binary bodies and notifications', async () => {
    const { socket, client, connecting } = makeConnected(
      {},
      {
        [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT }),
        echo: (_params, ctx) => ({ result: 'echoed', body: ctx.body }),
        boom: () => {
          throw new Error('secret detail')
        }
      }
    )
    await connecting
    socket.write.mockClear()
    socket.emit(
      'data',
      encodePipeFrame({ t: 'req', id: 1, method: 'echo' }, Buffer.from([1, 2, 3, 4]))
    )
    socket.emit('data', encodePipeFrame({ t: 'req', id: 2, method: 'missing' }))
    socket.emit('data', encodePipeFrame({ t: 'req', id: 3, method: 'boom' }))
    await flush()
    const frames = decodeWrites(socket)
    const byId = new Map(frames.map((frame) => [frame.header.id, frame]))
    expect(byId.get(1)?.header).toEqual({ t: 'res', id: 1, ok: true, result: 'echoed' })
    expect(byId.get(1)?.body).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(byId.get(2)?.header).toEqual({
      t: 'res',
      id: 2,
      ok: false,
      error: { code: 'method-not-found', message: 'Pipe method not found.' }
    })
    expect(byId.get(3)?.header).toEqual({
      t: 'res',
      id: 3,
      ok: false,
      error: { code: 'handler-error', message: 'Pipe handler failed.' }
    })
    expect(JSON.stringify(byId.get(3)?.header)).not.toContain('secret detail')
    const writesBeforeNotify = socket.write.mock.calls.length
    await expect(client.notify('progress', { n: 1 })).resolves.toBeUndefined()
    await flush()
    const afterNotify = decodeWrites(socket, writesBeforeNotify)
    expect(afterNotify[afterNotify.length - 1].header).toEqual({
      t: 'ntf',
      event: 'progress',
      params: { n: 1 }
    })
  })

  it('records cancel frames and lets handlers observe cancellation', async () => {
    const canceled: number[] = []
    let contextCancelled = false
    const { socket, client, connecting } = makeConnected(
      { onCancel: (id) => canceled.push(id) },
      {
        wait: async (_params, ctx) => {
          await Promise.resolve()
          contextCancelled = ctx.isCancelled()
          return { result: 'done' }
        }
      }
    )
    await connecting
    socket.emit('data', encodePipeFrame({ t: 'req', id: 11, method: 'wait' }))
    socket.emit('data', encodePipeFrame({ t: 'cancel', id: 11 }))
    await flush()
    expect(canceled).toEqual([11])
    expect(client.cancelFrameCount).toBe(1)
    expect(client.canceledRequestCount).toBe(1)
    expect(contextCancelled).toBe(true)
  })

  it('rejects duplicate request ids as a protocol violation and kills the session', async () => {
    const reasons: PipeClientDisconnectReason[] = []
    const { socket, client, connecting } = makeConnected({
      onDisconnected: (reason) => reasons.push(reason)
    })
    await connecting
    socket.write.mockClear()
    socket.emit('data', encodePipeFrame({ t: 'req', id: 5, method: BROWSER_PIPE_PING_METHOD }))
    await flush()
    expect(decodeWrites(socket)).toHaveLength(1)
    socket.emit('data', encodePipeFrame({ t: 'req', id: 5, method: BROWSER_PIPE_PING_METHOD }))
    await flush()
    expect(client.state).toBe('dead')
    expect(client.failure?.code).toBe('protocol-error')
    expect(reasons).toEqual(['protocol'])
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(decodeWrites(socket, 1)).toHaveLength(0)
  })

  it('rejects unknown frame types and chunked requests without a route id', async () => {
    const first = makeConnected()
    await first.connecting
    first.socket.emit('data', encodePipeFrame({ t: 'res', id: 1, ok: true }))
    await flush()
    expect(first.client.state).toBe('dead')
    expect(first.client.failure?.code).toBe('protocol-error')
    const second = makeConnected()
    await second.connecting
    second.socket.emit('data', encodePipeFrame({ t: 'chunk', g: 1, i: 0, n: 1 }, Buffer.from('x')))
    await flush()
    expect(second.client.state).toBe('dead')
  })

  it('returns a fixed message-too-large error for oversized chunked requests and discards the rest', async () => {
    const { socket, client, connecting } = makeConnected(
      { methodLimits: { big: 100 } },
      {
        big: () => ({ result: 'should-not-run' }),
        [BROWSER_PIPE_PING_METHOD]: () => ({ result: BROWSER_PIPE_PING_RESULT })
      }
    )
    await connecting
    socket.write.mockClear()
    const encoded = encodePipeMessageFrames(
      { t: 'req', id: 8, method: 'big' },
      Buffer.alloc(600, 0x61),
      { groupId: 1, routeId: 8, method: 'big', maxFrameBytes: 220 }
    )
    expect(encoded.chunked).toBe(true)
    for (const frame of encoded.frames) socket.emit('data', frame)
    await flush()
    const responses = decodeWrites(socket)
    expect(responses).toHaveLength(1)
    expect(responses[0].header).toEqual({
      t: 'res',
      id: 8,
      ok: false,
      error: { code: 'message-too-large', message: 'Pipe message too large.' }
    })
    expect(client.state).toBe('ready')
    socket.emit('data', encodePipeFrame({ t: 'req', id: 9, method: BROWSER_PIPE_PING_METHOD }))
    await flush()
    const afterPing = decodeWrites(socket, 1)
    expect(afterPing[0].header).toEqual({
      t: 'res',
      id: 9,
      ok: true,
      result: BROWSER_PIPE_PING_RESULT
    })
  })

  it('rejects notify before connect and oversized notifications', async () => {
    const socket = new FakeSocket()
    const client = new BrowserPipeClient({
      pipeName: PIPE,
      nonce: NONCE,
      socket: socket.asSocket(),
      maxMessageBytes: 200
    })
    openClients.push(client)
    await expect(client.notify('x')).rejects.toMatchObject({ code: 'not-connected' })
    const connecting = client.connect()
    socket.emit('connect')
    await connecting
    await expect(client.notify('big', undefined, Buffer.alloc(500, 1))).rejects.toMatchObject({
      code: 'message-too-large'
    })
  })

  it('rejects methodLimits outside 1..maxMessageBytes', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 201]) {
      expect(
        () =>
          new BrowserPipeClient({
            pipeName: PIPE,
            nonce: NONCE,
            socket: new FakeSocket().asSocket(),
            maxMessageBytes: 200,
            methodLimits: { x: bad }
          })
      ).toThrow(/Invalid browser pipe method limit/)
    }
    expect(
      () =>
        new BrowserPipeClient({
          pipeName: PIPE,
          nonce: NONCE,
          socket: new FakeSocket().asSocket(),
          maxMessageBytes: 200,
          methodLimits: { x: 1, y: 200 }
        })
    ).not.toThrow()
  })

  it('B6b-0: cancel frame aborts only the matching handler signal and releases after completion', async () => {
    const signals = new Map<number, AbortSignal>()
    const resolvers = new Map<number, () => void>()
    const { socket, client, connecting } = makeConnected(
      {},
      {
        wait: (_params, ctx) => {
          signals.set(ctx.id, ctx.signal)
          return new Promise((resolve) => {
            resolvers.set(ctx.id, () => resolve({ result: 'ok' }))
          })
        }
      }
    )
    await connecting
    socket.emit('data', encodePipeFrame({ t: 'req', id: 21, method: 'wait' }))
    socket.emit('data', encodePipeFrame({ t: 'req', id: 22, method: 'wait' }))
    await flush()
    expect(signals.get(21)?.aborted).toBe(false)
    expect(signals.get(22)?.aborted).toBe(false)
    const controllers = (client as unknown as { activeControllers: Map<number, AbortController> })
      .activeControllers
    expect(controllers.size).toBe(2)
    socket.emit('data', encodePipeFrame({ t: 'cancel', id: 21 }))
    await flush()
    expect(signals.get(21)?.aborted).toBe(true)
    expect(signals.get(22)?.aborted).toBe(false)
    resolvers.get(21)?.()
    resolvers.get(22)?.()
    await flush()
    expect(controllers.size).toBe(0)
    socket.emit('data', encodePipeFrame({ t: 'cancel', id: 22 }))
    await flush()
    expect(signals.get(22)?.aborted).toBe(false)
    expect(controllers.size).toBe(0)
  })

  it('B6b-0: disconnect aborts all in-progress handler signals', async () => {
    const signals = new Map<number, AbortSignal>()
    const { socket, client, connecting } = makeConnected(
      {},
      {
        wait: (_params, ctx) => {
          signals.set(ctx.id, ctx.signal)
          return new Promise(() => {})
        }
      }
    )
    await connecting
    socket.emit('data', encodePipeFrame({ t: 'req', id: 31, method: 'wait' }))
    socket.emit('data', encodePipeFrame({ t: 'req', id: 32, method: 'wait' }))
    await flush()
    expect(signals.get(31)?.aborted).toBe(false)
    expect(signals.get(32)?.aborted).toBe(false)
    socket.emit('close')
    await flush()
    expect(client.state).toBe('dead')
    expect(signals.get(31)?.aborted).toBe(true)
    expect(signals.get(32)?.aborted).toBe(true)
    const controllers = (client as unknown as { activeControllers: Map<number, AbortController> })
      .activeControllers
    expect(controllers.size).toBe(0)
  })
})
