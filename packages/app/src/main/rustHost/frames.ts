// The wire format of the resident Rust process: one frame is 4 little-endian bytes of length N
// followed by N bytes of UTF-8 text holding one JSON object (1 <= N <= RUST_HOST_FRAME_BYTES).
import { RUST_HOST_FRAME_BYTES } from './types'

const HEADER_BYTES = 4

export type RustHostFrameFault =
  'unserializable' | 'too-large' | 'bad-length' | 'bad-utf8' | 'bad-json' | 'not-object'

/** A frame that does not follow the format. After one on the wire the stream cannot be trusted. */
export class RustHostFrameError extends Error {
  constructor(readonly fault: RustHostFrameFault) {
    super(`Rust host frame is invalid: ${fault}`)
    this.name = 'RustHostFrameError'
  }
}

/**
 * The value with every string made well-formed (lone surrogates become U+FFFD), as
 * String.prototype.toWellFormed does it. Only the containers on the way to a changed string are
 * copied; a value without lone surrogates is returned as it is. The host treats a lone surrogate as
 * a bad frame, so this is done once here for every request instead of by every caller.
 */
export function wellFormedStrings(value: unknown): unknown {
  return wellForm(value, new Set())
}

function wellForm(value: unknown, seen: Set<object>): unknown {
  if (typeof value === 'string') return value.isWellFormed() ? value : value.toWellFormed()
  if (typeof value !== 'object' || value === null) return value
  // A cycle is left for JSON.stringify to report.
  if (seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined
    for (let index = 0; index < value.length; index += 1) {
      const item = wellForm(value[index], seen)
      if (item === value[index]) continue
      copy ??= value.slice()
      copy[index] = item
    }
    seen.delete(value)
    return copy ?? value
  }
  let copy: Record<string, unknown> | undefined
  for (const key of Object.keys(value)) {
    const item = wellForm((value as Record<string, unknown>)[key], seen)
    if (item === (value as Record<string, unknown>)[key]) continue
    copy ??= { ...(value as Record<string, unknown>) }
    copy[key] = item
  }
  seen.delete(value)
  return copy ?? value
}

/** The whole frame of one value, ready to write. */
export function encodeRustHostFrame(value: unknown): Buffer {
  let text: string | undefined
  try {
    text = JSON.stringify(wellFormedStrings(value))
  } catch {
    throw new RustHostFrameError('unserializable')
  }
  // undefined, functions and symbols have no JSON text.
  if (text === undefined) throw new RustHostFrameError('unserializable')
  const body = Buffer.from(text, 'utf8')
  if (body.length > RUST_HOST_FRAME_BYTES) throw new RustHostFrameError('too-large')
  const frame = Buffer.allocUnsafe(HEADER_BYTES + body.length)
  frame.writeUInt32LE(body.length, 0)
  body.copy(frame, HEADER_BYTES)
  return frame
}

// fatal: a corrupt byte is a bad frame, not a silent U+FFFD. ignoreBOM: a byte order mark is
// not JSON and must not be swallowed.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * Incremental decoder. Each byte of the input is copied once into the body of its frame, so a
 * 64 MiB answer arriving in thousands of pieces costs one copy, not one reassembly per piece.
 * `push` throws RustHostFrameError on a bad frame; the stream is unusable from then on.
 */
export class RustHostFrameDecoder {
  private readonly header = Buffer.allocUnsafe(HEADER_BYTES)
  private headerBytes = 0
  private body: Buffer | null = null
  private bodyBytes = 0

  constructor(readonly maxBytes: number = RUST_HOST_FRAME_BYTES) {}

  /** Bytes of the frame being received that have arrived so far; 0 while waiting for a header. */
  get receivedBytes(): number {
    return this.bodyBytes
  }

  /** The frames completed by exactly this chunk, in wire order. */
  push(chunk: Uint8Array): unknown[] {
    const bytes = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const frames: unknown[] = []
    let offset = 0
    while (offset < bytes.length) {
      if (this.body === null) {
        const take = Math.min(HEADER_BYTES - this.headerBytes, bytes.length - offset)
        bytes.copy(this.header, this.headerBytes, offset, offset + take)
        this.headerBytes += take
        offset += take
        if (this.headerBytes < HEADER_BYTES) break
        const length = this.header.readUInt32LE(0)
        if (length < 1 || length > this.maxBytes) throw new RustHostFrameError('bad-length')
        this.body = Buffer.allocUnsafe(length)
        this.bodyBytes = 0
      } else {
        const take = Math.min(this.body.length - this.bodyBytes, bytes.length - offset)
        bytes.copy(this.body, this.bodyBytes, offset, offset + take)
        this.bodyBytes += take
        offset += take
        if (this.bodyBytes < this.body.length) break
        const body = this.body
        this.body = null
        this.bodyBytes = 0
        this.headerBytes = 0
        frames.push(decodeBody(body))
      }
    }
    return frames
  }
}

function decodeBody(body: Buffer): unknown {
  let text: string
  try {
    text = utf8.decode(body)
  } catch {
    throw new RustHostFrameError('bad-utf8')
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new RustHostFrameError('bad-json')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new RustHostFrameError('not-object')
  return value
}
