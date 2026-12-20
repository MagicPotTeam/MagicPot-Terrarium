import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  encodeMessageBlob,
  decodeMessageBlob,
  encodePipeFrame,
  encodePipeMessageFrames,
  PipeChunkReassembler,
  PipeFrameDecoder,
  PipeOutboundQueue,
  PipeRpcError,
  pipeMessageBytes,
  PIPE_DEFAULT_MAX_MESSAGE_BYTES,
  PIPE_MAX_CHUNK_COUNT,
  PIPE_MAX_FRAME_BYTES,
  PIPE_MAX_HEADER_BYTES,
  type PipeJsonObject,
  type PipeLogicalMessage,
  type PipeSocketLike
} from './agentThreadBrowserPipeCodec'

const rawFrame = (headerBytes: Buffer, body: Buffer): Buffer => {
  const out = Buffer.allocUnsafe(8 + headerBytes.length + body.length)
  out.writeUInt32LE(headerBytes.length, 0)
  out.writeUInt32LE(body.length, 4)
  headerBytes.copy(out, 8)
  body.copy(out, 8 + headerBytes.length)
  return out
}

const reassembleAll = (
  frames: Buffer[],
  reassembler = new PipeChunkReassembler(),
  limit = PIPE_DEFAULT_MAX_MESSAGE_BYTES
) => {
  const decoder = new PipeFrameDecoder()
  const results: ReturnType<PipeChunkReassembler['accept']>[] = []
  for (const frame of frames) {
    for (const logical of decoder.push(frame)) {
      if (logical.header.t === 'chunk') {
        results.push(reassembler.accept(logical.header, logical.body, limit))
      } else {
        results.push({
          status: 'complete',
          message: logical
        })
      }
    }
  }
  return results
}

describe('browser pipe codec: frame boundaries and streaming', () => {
  it('round-trips frames split byte-by-byte and multiple frames in one chunk', () => {
    const first = encodePipeFrame({ t: 'a', n: 1 }, Buffer.from('hello'))
    const second = encodePipeFrame({ t: 'b' }, undefined)
    const decoder = new PipeFrameDecoder()
    const out: PipeLogicalMessage[] = []
    for (const byte of Buffer.concat([first, second]))
      out.push(...decoder.push(Buffer.from([byte])))
    decoder.end()
    expect(out.map((frame) => frame.header)).toEqual([{ t: 'a', n: 1 }, { t: 'b' }])
    expect(out[0].body.toString()).toBe('hello')
    expect(out[1].body.length).toBe(0)
  })

  it('accepts exactly MAX_FRAME_BYTES and rejects one byte more', () => {
    const header = { t: 'x' }
    const headerBytes = Buffer.byteLength(JSON.stringify(header), 'utf8')
    const maxBody = PIPE_MAX_FRAME_BYTES - 8 - headerBytes
    const exact = encodePipeFrame(header, Buffer.alloc(maxBody, 0x61))
    expect(exact.length).toBe(PIPE_MAX_FRAME_BYTES)
    expect(new PipeFrameDecoder().push(exact)[0].body.length).toBe(maxBody)
    expect(() => encodePipeFrame(header, Buffer.alloc(maxBody + 1, 0x61))).toThrow(
      /Pipe frame too large/
    )
  })

  it('rejects oversized header, oversized declared frame and truncated frames', () => {
    const bigHeader = Buffer.alloc(PIPE_MAX_HEADER_BYTES + 1, 0x20)
    expect(() => new PipeFrameDecoder().push(rawFrame(bigHeader, Buffer.alloc(0)))).toThrow(
      /Pipe frame too large/
    )
    const prefix = Buffer.alloc(8)
    prefix.writeUInt32LE(2, 0)
    prefix.writeUInt32LE(PIPE_MAX_FRAME_BYTES, 4)
    expect(() => new PipeFrameDecoder().push(prefix)).toThrow(/Pipe frame too large/)
    const partial = encodePipeFrame({ t: 'x' }, Buffer.from('abcdef')).subarray(0, 9)
    const decoder = new PipeFrameDecoder()
    expect(decoder.push(partial)).toEqual([])
    expect(() => decoder.end()).toThrow(/Pipe protocol error/)
  })

  it('rejects malformed header JSON, non-object headers and zero header length', () => {
    expect(() =>
      new PipeFrameDecoder().push(rawFrame(Buffer.from('{bad', 'utf8'), Buffer.alloc(0)))
    ).toThrow(/Pipe protocol error/)
    expect(() =>
      new PipeFrameDecoder().push(rawFrame(Buffer.from('[1,2]', 'utf8'), Buffer.alloc(0)))
    ).toThrow(/Pipe protocol error/)
    const zero = Buffer.alloc(8)
    expect(() => new PipeFrameDecoder().push(zero)).toThrow(/Pipe frame too large/)
  })
})

describe('browser pipe codec: message blobs and chunking', () => {
  it('encodes and decodes logical message blobs', () => {
    const body = Buffer.from([0, 1, 2, 255])
    const blob = encodeMessageBlob({ t: 'req', id: 1 }, body)
    expect(decodeMessageBlob(blob)).toEqual({
      header: { t: 'req', id: 1 },
      body
    })
    expect(pipeMessageBytes({ t: 'req', id: 1 }, body)).toBe(blob.length)
    expect(() => decodeMessageBlob(Buffer.from([1, 2]))).toThrow(/Pipe protocol error/)
  })

  it('uses a single direct frame when the message fits, otherwise ordered chunks', () => {
    const small = encodePipeMessageFrames({ t: 'res', id: 1, result: 'ok' })
    expect(small.chunked).toBe(false)
    expect(small.frames).toHaveLength(1)
    const bigBody = Buffer.alloc(PIPE_MAX_FRAME_BYTES * 2 + 123, 0x5a)
    const big = encodePipeMessageFrames({ t: 'res', id: 2, ok: true }, bigBody, {
      groupId: 9,
      routeId: 2,
      method: 'snapshot'
    })
    expect(big.chunked).toBe(true)
    expect(big.frames.length).toBeGreaterThan(1)
    for (const frame of big.frames) expect(frame.length).toBeLessThanOrEqual(PIPE_MAX_FRAME_BYTES)
    const results = reassembleAll(big.frames, new PipeChunkReassembler(), 8 * 1024 * 1024)
    expect(results.slice(0, -1).every((r) => r.status === 'partial')).toBe(true)
    const last = results[results.length - 1]
    expect(last.status).toBe('complete')
    if (last.status === 'complete') {
      expect(last.message.header).toEqual({ t: 'res', id: 2, ok: true })
      expect(last.message.body.equals(bigBody)).toBe(true)
    }
  })

  it('round-trips 1MB and 4MB bodies within the default 8MiB limit and records timings', () => {
    for (const size of [1024 * 1024, 4 * 1024 * 1024]) {
      const body = Buffer.alloc(size, size % 251)
      const encoded = encodePipeMessageFrames({ t: 'res', id: 3, ok: true }, body, {
        groupId: 1,
        routeId: 3
      })
      const started = performance.now()
      const results = reassembleAll(encoded.frames)
      const elapsed = performance.now() - started
      const last = results[results.length - 1]
      expect(last.status).toBe('complete')
      if (last.status === 'complete') expect(last.message.body.length).toBe(size)
      expect(elapsed).toBeLessThan(1000)
    }
  })

  it('enforces message limits before emitting chunks', () => {
    const header: PipeJsonObject = { t: 'res', id: 4, ok: true }
    const body = Buffer.alloc(100, 1)
    const exact = pipeMessageBytes(header, body)
    expect(() =>
      encodePipeMessageFrames(header, body, { groupId: 1, maxMessageBytes: exact })
    ).not.toThrow()
    expect(() =>
      encodePipeMessageFrames(header, body, { groupId: 1, maxMessageBytes: exact - 1 })
    ).toThrow(/Pipe message too large/)
  })

  it('rejects out-of-order, duplicate, conflicting and mismatched chunks', () => {
    const body = Buffer.alloc(PIPE_MAX_FRAME_BYTES * 2, 0x33)
    const frames = encodePipeMessageFrames({ t: 'req', id: 5, method: 'm' }, body, {
      groupId: 2,
      routeId: 5,
      method: 'm'
    }).frames
    const decoder = new PipeFrameDecoder()
    const logical = frames.flatMap((frame) => decoder.push(frame))
    const reassembler = new PipeChunkReassembler()
    // Skipping chunk 0 (out-of-order first chunk) is rejected.
    expect(() => reassembler.accept(logical[1].header, logical[1].body)).toThrow(
      /Pipe protocol error/
    )
    const reassembler2 = new PipeChunkReassembler()
    reassembler2.accept(logical[0].header, logical[0].body)
    expect(() => reassembler2.accept(logical[0].header, logical[0].body)).toThrow(
      /Pipe protocol error/
    )
    const reassembler3 = new PipeChunkReassembler()
    reassembler3.accept(logical[0].header, logical[0].body)
    expect(() =>
      reassembler3.accept(
        { ...logical[1].header, n: (logical[1].header.n as number) + 1 },
        logical[1].body
      )
    ).toThrow(/Pipe protocol error/)
    const reassembler4 = new PipeChunkReassembler()
    reassembler4.accept(logical[0].header, logical[0].body)
    expect(() => reassembler4.accept({ ...logical[1].header, r: 999999 }, logical[1].body)).toThrow(
      /Pipe protocol error/
    )
    const blob = encodeMessageBlob({ t: 'req', id: 777, method: 'm' }, Buffer.alloc(10))
    const mismatched = new PipeChunkReassembler()
    expect(() => mismatched.accept({ t: 'chunk', g: 3, i: 0, n: 1, r: 5 }, blob)).toThrow(
      /Pipe protocol error/
    )
  })

  it('discards oversized chunk groups without parsing their content and ignores remaining chunks', () => {
    const big = encodePipeMessageFrames(
      { t: 'req', id: 6, method: 'x' },
      Buffer.alloc(PIPE_MAX_FRAME_BYTES * 2),
      { groupId: 4, routeId: 6, method: 'x' }
    ).frames
    const decoder = new PipeFrameDecoder()
    const logical = big.flatMap((frame) => decoder.push(frame))
    const reassembler = new PipeChunkReassembler()
    const first = reassembler.accept(logical[0].header, logical[0].body, 100)
    expect(first).toMatchObject({ status: 'discarded', started: true, routeId: 6 })
    let last = first
    for (const chunk of logical.slice(1)) {
      last = reassembler.accept(chunk.header, chunk.body, 100)
      expect(last).toMatchObject({ status: 'discarded', started: false })
    }
    expect(last).toMatchObject({ status: 'discarded', done: true })
    expect(reassembler.activeGroups).toBe(0)
  })

  it('caps concurrent chunk groups', () => {
    const reassembler = new PipeChunkReassembler({ maxGroups: 1 })
    expect(reassembler.accept({ t: 'chunk', g: 1, i: 0, n: 2 }, Buffer.from('a'))).toEqual({
      status: 'partial'
    })
    expect(() => reassembler.accept({ t: 'chunk', g: 2, i: 0, n: 2 }, Buffer.from('b'))).toThrow(
      /Pipe protocol error/
    )
  })

  it('refuses a chunk count above the protocol cap', () => {
    const body = Buffer.alloc(2200000, 0x61)
    expect(() =>
      encodePipeMessageFrames({ t: 'req', id: 1, method: 'm' }, body, {
        groupId: 1,
        maxFrameBytes: 80
      })
    ).toThrow(/Pipe message too large/)
    expect(PIPE_MAX_CHUNK_COUNT).toBeGreaterThan(1000)
  })

  it('does not clamp a caller limit to the reassembler default maxMessageBytes', () => {
    const body = Buffer.alloc(500, 0x61)
    const encoded = encodePipeMessageFrames({ t: 'req', id: 12, method: 'm' }, body, {
      groupId: 1,
      routeId: 12,
      method: 'm',
      maxFrameBytes: 220
    })
    expect(encoded.chunked).toBe(true)
    const decoder = new PipeFrameDecoder()
    const logical = encoded.frames.flatMap((frame) => decoder.push(frame))
    const reassembler = new PipeChunkReassembler({ maxMessageBytes: 100 })
    let last: ReturnType<PipeChunkReassembler['accept']> | null = null
    for (const chunk of logical) {
      last = reassembler.accept(chunk.header, chunk.body, 10000)
    }
    expect(last?.status).toBe('complete')
    if (last?.status === 'complete') expect(last.message.body.equals(body)).toBe(true)
    const limited = new PipeChunkReassembler({ maxMessageBytes: 100 })
    expect(limited.accept(logical[0].header, logical[0].body, 100).status).toBe('discarded')
  })
})

class FakeSocket extends EventEmitter {
  write = vi.fn((_chunk: Buffer): boolean => true)
  destroy = vi.fn()
  asSocket(): PipeSocketLike {
    return this as unknown as PipeSocketLike
  }
}

describe('browser pipe codec: outbound queue backpressure', () => {
  it('queues frames after write returns false and flushes them in order on drain', async () => {
    const socket = new FakeSocket()
    socket.write.mockReturnValueOnce(false).mockReturnValue(true)
    const queue = new PipeOutboundQueue(socket.asSocket(), { maxQueuedBytes: 100 })
    const frames = [Buffer.alloc(10, 1), Buffer.alloc(20, 2), Buffer.alloc(30, 3)]
    const pending = queue.enqueue(frames)
    expect(socket.write).toHaveBeenCalledTimes(1)
    expect(queue.isBlocked).toBe(true)
    expect(queue.queuedBytes).toBe(50)
    socket.emit('drain')
    await pending
    expect(socket.write.mock.calls.map((call) => call[0][0])).toEqual([1, 2, 3])
    expect(queue.queuedBytes).toBe(0)
    expect(queue.isBlocked).toBe(false)
  })

  it('rejects an enqueue that exceeds the queued-byte cap while blocked', async () => {
    const socket = new FakeSocket()
    socket.write.mockReturnValueOnce(false)
    const queue = new PipeOutboundQueue(socket.asSocket(), { maxQueuedBytes: 40 })
    const first = queue.enqueue([Buffer.alloc(10), Buffer.alloc(20)])
    expect(queue.queuedBytes).toBe(20)
    await expect(queue.enqueue([Buffer.alloc(21)])).rejects.toMatchObject({
      code: 'outbound-backpressure'
    })
    await expect(queue.enqueue([Buffer.alloc(41)])).rejects.toMatchObject({
      code: 'outbound-backpressure'
    })
    socket.emit('drain')
    await first
  })

  it('fails queued writers on connection close or write errors', async () => {
    const socket = new FakeSocket()
    socket.write.mockReturnValueOnce(false)
    const queue = new PipeOutboundQueue(socket.asSocket(), { maxQueuedBytes: 100 })
    const pending = queue.enqueue([Buffer.alloc(10), Buffer.alloc(10)])
    queue.fail(new PipeRpcError('connection-closed'))
    await expect(pending).rejects.toMatchObject({ code: 'connection-closed' })
    await expect(queue.enqueue([Buffer.alloc(1)])).rejects.toMatchObject({
      code: 'connection-closed'
    })
    const throwing = new FakeSocket()
    throwing.write.mockImplementation(() => {
      throw new Error('boom')
    })
    const queue2 = new PipeOutboundQueue(throwing.asSocket(), { maxQueuedBytes: 100 })
    await expect(queue2.enqueue([Buffer.alloc(1)])).rejects.toMatchObject({
      code: 'connection-closed'
    })
  })
})

describe('B6b-3o-P logical message header limit', () => {
  it('encodes and reassembles a ~1MiB header JSON via chunk frames', () => {
    const header: PipeJsonObject = {
      t: 'ntf',
      event: 'page.url',
      params: { url: `https://a.test/?${'a'.repeat(1_000_000)}` }
    }
    const encoded = encodePipeMessageFrames(header, undefined, {
      groupId: 1,
      maxMessageBytes: 8 * 1024 * 1024
    })
    expect(encoded.chunked).toBe(true)
    const results = reassembleAll(encoded.frames, new PipeChunkReassembler(), 8 * 1024 * 1024)
    const complete = results.filter((result) => result.status === 'complete')
    expect(complete).toHaveLength(1)
    const result = complete[0]
    if (result === undefined || result.status !== 'complete') throw new Error('not complete')
    expect(result.message.header).toEqual(header)
    expect(result.message.body.length).toBe(0)
  })

  it('rejects a header whose blob exceeds maxMessageBytes with message-too-large', () => {
    const header: PipeJsonObject = {
      t: 'ntf',
      event: 'big',
      params: { url: 'https://a.test/?' + 'a'.repeat(1_000_000) }
    }
    expect(() =>
      encodePipeMessageFrames(header, undefined, { groupId: 1, maxMessageBytes: 1000 })
    ).toThrow(expect.objectContaining({ code: 'message-too-large' }))
  })

  it('still rejects an empty header with protocol-error', () => {
    expect(() => decodeMessageBlob(Buffer.alloc(4))).toThrow(
      expect.objectContaining({ code: 'protocol-error' })
    )
  })
})
