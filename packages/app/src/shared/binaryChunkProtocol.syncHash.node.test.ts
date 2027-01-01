import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  BINARY_CHUNK_PROTOCOL_VERSION,
  assembleBinaryChunks,
  createBinaryChunkTransport,
  validateBinaryChunkFrame,
  validateBinaryChunkFrameSet
} from './binaryChunkProtocol'
import type { BinaryChunkRuntime } from './binaryChunkProtocol'

describe('bounded binary assembly copies', () => {
  it('uses a caller-supplied synchronous hasher exactly on the validated assembled bytes', async () => {
    const bytes = Uint8Array.from([1, 2, 3, 4])
    const hash = createHash('sha256').update(bytes).digest('hex')
    const sha256 = vi.fn((value: Uint8Array) => createHash('sha256').update(value).digest('hex'))
    const reference = { version: BINARY_CHUNK_PROTOCOL_VERSION, kind: 'content-addressed-binary', sha256: hash, sizeBytes: 4, mimeType: 'image/png', chunkSize: 4, chunkCount: 1 }
    const chunks = [{ version: BINARY_CHUNK_PROTOCOL_VERSION, kind: 'content-addressed-binary-chunk', sha256: hash, index: 0, chunkCount: 1, bytesBase64: 'AQIDBA==' }]
    const runtime: BinaryChunkRuntime = { sha256 }
    await expect(assembleBinaryChunks(reference, chunks, runtime)).resolves.toEqual(bytes)
    expect(sha256).toHaveBeenCalledOnce()
    expect(sha256.mock.calls[0][0]).toEqual(bytes)
  })

  it('decodes and canonical-re-encodes each chunk exactly once with the native runtime codec', async () => {
    const source = Uint8Array.from({ length: 32 }, (_, index) => index)
    const transport = await createBinaryChunkTransport(source, {
      mimeType: 'image/png',
      chunkSize: 7
    })
    expect(transport.chunks).toHaveLength(5)
    const decodeBase64 = vi.fn((value: string) => new Uint8Array(Buffer.from(value, 'base64')))
    const encodeBase64 = vi.fn((value: Uint8Array) => Buffer.from(value).toString('base64'))
    const sha256 = vi.fn((value: Uint8Array) =>
      createHash('sha256').update(value).digest('hex')
    )
    const runtime: BinaryChunkRuntime = { decodeBase64, encodeBase64, sha256 }

    await expect(
      assembleBinaryChunks(transport.reference, [...transport.chunks].reverse(), runtime)
    ).resolves.toEqual(source)
    expect(decodeBase64).toHaveBeenCalledTimes(5)
    expect(encodeBase64).toHaveBeenCalledTimes(5)
    expect(sha256).toHaveBeenCalledOnce()

    decodeBase64.mockClear()
    encodeBase64.mockClear()
    const validated = validateBinaryChunkFrameSet(transport.reference, transport.chunks, runtime)
    expect(validated).toHaveLength(5)
    expect(validated.every((frame) => Object.isFrozen(frame))).toBe(true)
    expect(decodeBase64).toHaveBeenCalledTimes(5)
    expect(encodeBase64).toHaveBeenCalledTimes(5)

    decodeBase64.mockClear()
    encodeBase64.mockClear()
    const frame = validateBinaryChunkFrame(transport.chunks[2], runtime)
    expect(Object.isFrozen(frame)).toBe(true)
    expect(decodeBase64).toHaveBeenCalledTimes(1)
    expect(encodeBase64).toHaveBeenCalledTimes(1)
  })

  it('rejects non-canonical, duplicated and short frames with the native codec after one decode each', async () => {
    const source = Uint8Array.from({ length: 16 }, (_, index) => index)
    const transport = await createBinaryChunkTransport(source, {
      mimeType: 'image/png',
      chunkSize: 8
    })
    const decodeBase64 = vi.fn((value: string) => new Uint8Array(Buffer.from(value, 'base64')))
    const encodeBase64 = vi.fn((value: Uint8Array) => Buffer.from(value).toString('base64'))
    const runtime: BinaryChunkRuntime = { decodeBase64, encodeBase64 }

    const nonCanonical = transport.chunks.map((chunk, index) =>
      index === 0 ? { ...chunk, bytesBase64: 'AB==' } : chunk
    )
    await expect(
      assembleBinaryChunks(transport.reference, nonCanonical, runtime)
    ).rejects.toThrow('canonical')
    expect(decodeBase64).toHaveBeenCalledTimes(1)

    decodeBase64.mockClear()
    await expect(
      assembleBinaryChunks(transport.reference, [transport.chunks[0], transport.chunks[0]], runtime)
    ).rejects.toThrow('does not match')
    expect(decodeBase64).toHaveBeenCalledTimes(2)

    decodeBase64.mockClear()
    const shortTail = transport.chunks.map((chunk, index) =>
      index === 1 ? { ...chunk, bytesBase64: 'AQ==' } : chunk
    )
    await expect(
      assembleBinaryChunks(transport.reference, shortTail, runtime)
    ).rejects.toThrow('invalid length')
    expect(decodeBase64).toHaveBeenCalledTimes(2)
  })
})
