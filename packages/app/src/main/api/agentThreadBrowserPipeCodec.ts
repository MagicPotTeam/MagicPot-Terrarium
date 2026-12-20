/**
 * Shared binary transport codec for the MAIN <-> browser-child named pipe (B6a).
 * Pure functions/classes only (no Electron, no sockets created here).
 *
 * Wire frame:
 *   [uint32 LE headerLength][uint32 LE bodyLength][header JSON UTF-8][body bytes]
 *   - headerLength: 1..MAX_HEADER_BYTES, header JSON is a plain object (this 64 KiB bound applies only to a single frame header; a logical message header may be larger and is bounded by the message limit)
 *   - total wire size = 8 + headerLength + bodyLength <= MAX_FRAME_BYTES (128 KiB)
 *
 * Large logical messages are split into `chunk` frames:
 *   header `{t:'chunk', g:<group id>, i:<index>, n:<count>, r?:<rpc id>, m?:<method>}`
 *   body = slice of the logical message blob:
 *     [uint32 LE header JSON length][header JSON][binary body]
 *   Logical size = 4 + header JSON bytes + body bytes <= message limit (default 8 MiB,
 *   per-method overrideable). Chunks must arrive in order; duplicates/out-of-order are protocol
 *   violations. Oversized groups are discarded without parsing the blob.
 */

export const PIPE_MAX_FRAME_BYTES = 128 * 1024
export const PIPE_MAX_HEADER_BYTES = 64 * 1024
export const PIPE_DEFAULT_MAX_MESSAGE_BYTES = 8 * 1024 * 1024
export const PIPE_MAX_CHUNK_COUNT = 65536
export const PIPE_FRAME_PREFIX_BYTES = 8

export const BROWSER_PIPE_PREFIX = String.raw`\\.\pipe\magicpot-browser-`
export const BROWSER_PIPE_NAME_SUFFIX = /^[a-f0-9]{32}$/
export const BROWSER_PIPE_NONCE_PATTERN = /^[a-f0-9]{64}$/
export const BROWSER_PIPE_HANDSHAKE_TIMEOUT_MS = 15000
export const BROWSER_PIPE_DEFAULT_MAX_OUTBOUND_QUEUE_BYTES = 16 * 1024 * 1024

export const PIPE_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  'protocol-error': 'Pipe protocol error.',
  'frame-too-large': 'Pipe frame too large.',
  'message-too-large': 'Pipe message too large.',
  'handshake-failed': 'Pipe handshake failed.',
  'not-connected': 'Pipe session is not connected.',
  'session-dead': 'Pipe session is dead.',
  'connection-closed': 'Pipe connection closed.',
  'in-flight-limit': 'Too many in-flight requests.',
  'invalid-request': 'Invalid pipe request.',
  'invalid-timeout': 'Invalid request timeout.',
  cancelled: 'Request cancelled.',
  'cancel-timeout': 'Cancelled request timed out.',
  'request-timeout': 'Request timed out.',
  'outbound-backpressure': 'Pipe outbound queue limit exceeded.',
  'pipe-unavailable': 'Pipe is unavailable.',
  'method-not-found': 'Pipe method not found.',
  'handler-error': 'Pipe handler failed.',
  'internal-error': 'Internal pipe error.'
})

export type PipeErrorCode = keyof typeof PIPE_ERROR_MESSAGES

export class PipeRpcError extends Error {
  readonly code: string

  constructor(code: string, message?: string) {
    super(message ?? PIPE_ERROR_MESSAGES[code] ?? 'Pipe error.')
    this.name = 'PipeRpcError'
    this.code = code
  }
}

export const pipeError = (code: string): PipeRpcError => new PipeRpcError(code)

export type PipeJsonObject = Record<string, unknown>

export type PipeLogicalMessage = Readonly<{
  header: PipeJsonObject
  body: Buffer
}>

export type PipeSocketLike = {
  write(chunk: Buffer): boolean
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(
    event: 'drain' | 'close' | 'end' | 'error' | 'connect',
    listener: (...args: unknown[]) => void
  ): unknown
  once?(event: 'connect' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown
  destroy(): void
  readonly writableLength?: number
}

const EMPTY_BODY = Buffer.alloc(0)

export const isPlainObject = (value: unknown): value is PipeJsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const jsonBytes = (value: unknown): Buffer => {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    throw pipeError('protocol-error')
  }
  if (typeof text !== 'string') throw pipeError('protocol-error')
  return Buffer.from(text, 'utf8')
}

const parseHeaderJson = (bytes: Buffer): PipeJsonObject => {
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw pipeError('protocol-error')
  }
  if (!isPlainObject(parsed)) throw pipeError('protocol-error')
  return parsed
}

/** 4 + header JSON bytes + body bytes (the logical message byte count used for limits). */
export const pipeMessageBytes = (header: PipeJsonObject, body: Uint8Array = EMPTY_BODY): number =>
  4 + jsonBytes(header).length + body.length

/** Wire frame encoder; throws `frame-too-large` when total > MAX_FRAME_BYTES. */
export function encodePipeFrame(
  header: PipeJsonObject,
  body: Uint8Array | null | undefined = undefined,
  maxFrameBytes: number = PIPE_MAX_FRAME_BYTES
): Buffer {
  if (!isPlainObject(header)) throw pipeError('protocol-error')
  const headerBytes = jsonBytes(header)
  if (headerBytes.length === 0 || headerBytes.length > PIPE_MAX_HEADER_BYTES)
    throw pipeError('frame-too-large')
  const bodyBuf = body === null || body === undefined ? EMPTY_BODY : Buffer.from(body)
  const total = PIPE_FRAME_PREFIX_BYTES + headerBytes.length + bodyBuf.length
  if (total > maxFrameBytes) throw pipeError('frame-too-large')
  const out = Buffer.allocUnsafe(total)
  out.writeUInt32LE(headerBytes.length, 0)
  out.writeUInt32LE(bodyBuf.length, 4)
  headerBytes.copy(out, PIPE_FRAME_PREFIX_BYTES)
  bodyBuf.copy(out, PIPE_FRAME_PREFIX_BYTES + headerBytes.length)
  return out
}

/** Incremental frame decoder; enforces frame/header/body bounds before buffering bodies. */
export class PipeFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  private readonly maxFrameBytes: number

  constructor(maxFrameBytes: number = PIPE_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  get bufferedBytes(): number {
    return this.buffer.length
  }

  push(chunk: Uint8Array): PipeLogicalMessage[] {
    if (chunk.length === 0) return []
    this.buffer =
      this.buffer.length === 0
        ? Buffer.from(chunk)
        : Buffer.concat([this.buffer, Buffer.from(chunk)])
    const frames: PipeLogicalMessage[] = []
    for (;;) {
      if (this.buffer.length < PIPE_FRAME_PREFIX_BYTES) break
      const headerLength = this.buffer.readUInt32LE(0)
      const bodyLength = this.buffer.readUInt32LE(4)
      if (headerLength === 0 || headerLength > PIPE_MAX_HEADER_BYTES)
        throw pipeError('frame-too-large')
      const total = PIPE_FRAME_PREFIX_BYTES + headerLength + bodyLength
      if (total > this.maxFrameBytes) throw pipeError('frame-too-large')
      if (this.buffer.length < total) break
      const header = parseHeaderJson(
        this.buffer.subarray(PIPE_FRAME_PREFIX_BYTES, PIPE_FRAME_PREFIX_BYTES + headerLength)
      )
      const body = Buffer.from(this.buffer.subarray(PIPE_FRAME_PREFIX_BYTES + headerLength, total))
      this.buffer = this.buffer.subarray(total)
      frames.push({ header, body })
    }
    return frames
  }

  /** Call at stream end: any leftover bytes mean a truncated frame (protocol error). */
  end(): void {
    if (this.buffer.length !== 0) {
      this.buffer = Buffer.alloc(0)
      throw pipeError('protocol-error')
    }
  }
}

/** Logical message blob: [uint32 LE headerLength][header JSON][body]. */
export function encodeMessageBlob(
  header: PipeJsonObject,
  body: Uint8Array | null | undefined = undefined
): Buffer {
  if (!isPlainObject(header)) throw pipeError('protocol-error')
  const headerBytes = jsonBytes(header)
  if (headerBytes.length === 0) throw pipeError('protocol-error')
  const bodyBuf = body === null || body === undefined ? EMPTY_BODY : Buffer.from(body)
  const out = Buffer.allocUnsafe(4 + headerBytes.length + bodyBuf.length)
  out.writeUInt32LE(headerBytes.length, 0)
  headerBytes.copy(out, 4)
  bodyBuf.copy(out, 4 + headerBytes.length)
  return out
}

export function decodeMessageBlob(blob: Uint8Array): PipeLogicalMessage {
  const buffer = Buffer.from(blob)
  if (buffer.length < 4) throw pipeError('protocol-error')
  const headerLength = buffer.readUInt32LE(0)
  if (headerLength === 0) throw pipeError('protocol-error')
  if (4 + headerLength > buffer.length) throw pipeError('protocol-error')
  const header = parseHeaderJson(buffer.subarray(4, 4 + headerLength))
  return { header, body: Buffer.from(buffer.subarray(4 + headerLength)) }
}

export type PipeEncodedFrames = Readonly<{
  frames: Buffer[]
  bytes: number
  chunked: boolean
}>

export type EncodeMessageOptions = Readonly<{
  groupId?: number
  routeId?: number
  method?: string
  maxMessageBytes?: number
  maxFrameBytes?: number
}>

/**
 * Encode one logical message: a direct frame when it fits in 128 KiB, otherwise chunk frames
 * carrying slices of the message blob. Throws `message-too-large` before emitting anything when
 * the logical byte count exceeds the limit.
 */
export function encodePipeMessageFrames(
  header: PipeJsonObject,
  body: Uint8Array | null | undefined = undefined,
  options: EncodeMessageOptions = {}
): PipeEncodedFrames {
  const maxMessageBytes = options.maxMessageBytes ?? PIPE_DEFAULT_MAX_MESSAGE_BYTES
  const maxFrameBytes = options.maxFrameBytes ?? PIPE_MAX_FRAME_BYTES
  const blob = encodeMessageBlob(header, body)
  if (blob.length > maxMessageBytes) throw pipeError('message-too-large')
  let direct: Buffer | null = null
  try {
    direct = encodePipeFrame(header, body, maxFrameBytes)
  } catch (error) {
    if (!(error instanceof PipeRpcError) || error.code !== 'frame-too-large') throw error
  }
  if (direct !== null)
    return Object.freeze({ frames: [direct], bytes: direct.length, chunked: false })
  const groupId = options.groupId
  if (groupId === undefined || !Number.isSafeInteger(groupId) || groupId < 0)
    throw pipeError('protocol-error')
  const sampleHeader: PipeJsonObject = {
    t: 'chunk',
    g: groupId,
    i: PIPE_MAX_CHUNK_COUNT - 1,
    n: PIPE_MAX_CHUNK_COUNT - 1
  }
  if (options.routeId !== undefined) sampleHeader.r = options.routeId
  if (options.method !== undefined) sampleHeader.m = options.method
  const worstHeaderBytes = jsonBytes(sampleHeader).length
  if (worstHeaderBytes > PIPE_MAX_HEADER_BYTES) throw pipeError('message-too-large')
  const maxChunkPayload = maxFrameBytes - PIPE_FRAME_PREFIX_BYTES - worstHeaderBytes
  if (maxChunkPayload <= 0) throw pipeError('frame-too-large')
  const chunkCount = Math.ceil(blob.length / maxChunkPayload)
  if (chunkCount < 1 || chunkCount > PIPE_MAX_CHUNK_COUNT) throw pipeError('message-too-large')
  const frames: Buffer[] = []
  let bytes = 0
  for (let index = 0; index < chunkCount; index += 1) {
    const chunkHeader: PipeJsonObject = {
      t: 'chunk',
      g: groupId,
      i: index,
      n: chunkCount
    }
    if (options.routeId !== undefined) chunkHeader.r = options.routeId
    if (options.method !== undefined) chunkHeader.m = options.method
    const start = index * maxChunkPayload
    const slice = blob.subarray(start, Math.min(blob.length, start + maxChunkPayload))
    const frame = encodePipeFrame(chunkHeader, slice, maxFrameBytes)
    frames.push(frame)
    bytes += frame.length
  }
  return Object.freeze({ frames, bytes, chunked: true })
}

export type PipeChunkAcceptResult =
  | Readonly<{ status: 'partial' }>
  | Readonly<{ status: 'complete'; message: PipeLogicalMessage }>
  | Readonly<{ status: 'discarded'; routeId?: number; started?: boolean; done?: boolean }>

type ChunkGroup = {
  total: number
  nextIndex: number
  routeId?: number
  method?: string
  limitBytes: number
  parts: Buffer[]
  bytes: number
  discarded: boolean
}

/**
 * Reassembles chunk frames in order, enforcing per-group byte limits and a bounded number of
 * concurrent groups. Oversized groups are marked discarded without retaining/parsing content;
 * remaining chunks for that group are ignored. Duplicate/out-of-order/conflicting chunks are
 * protocol violations (throw `protocol-error`).
 */
export class PipeChunkReassembler {
  private readonly groups = new Map<number, ChunkGroup>()
  private readonly maxGroups: number
  private readonly maxMessageBytes: number

  constructor(options: { maxGroups?: number; maxMessageBytes?: number } = {}) {
    this.maxGroups = options.maxGroups ?? 16
    this.maxMessageBytes = options.maxMessageBytes ?? PIPE_DEFAULT_MAX_MESSAGE_BYTES
  }

  get activeGroups(): number {
    return this.groups.size
  }

  discardGroupHeader(header: PipeJsonObject): number | undefined {
    return typeof header.r === 'number' && Number.isSafeInteger(header.r) ? header.r : undefined
  }

  accept(
    header: PipeJsonObject,
    body: Buffer,
    limitBytes: number = this.maxMessageBytes
  ): PipeChunkAcceptResult {
    if (header.t !== 'chunk') throw pipeError('protocol-error')
    const g = header.g
    const i = header.i
    const n = header.n
    const routeId = header.r
    const method = header.m
    if (
      typeof g !== 'number' ||
      !Number.isSafeInteger(g) ||
      g < 0 ||
      typeof i !== 'number' ||
      !Number.isSafeInteger(i) ||
      i < 0 ||
      typeof n !== 'number' ||
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > PIPE_MAX_CHUNK_COUNT ||
      i >= n
    )
      throw pipeError('protocol-error')
    if (routeId !== undefined && (typeof routeId !== 'number' || !Number.isSafeInteger(routeId)))
      throw pipeError('protocol-error')
    if (method !== undefined && typeof method !== 'string') throw pipeError('protocol-error')
    if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) throw pipeError('protocol-error')
    const limit = limitBytes
    let group = this.groups.get(g)
    if (group === undefined) {
      if (this.groups.size >= this.maxGroups) throw pipeError('protocol-error')
      group = {
        total: n,
        nextIndex: 0,
        routeId,
        method,
        limitBytes: limit,
        parts: [],
        bytes: 0,
        discarded: false
      }
      this.groups.set(g, group)
    } else if (group.total !== n || group.routeId !== routeId || group.method !== method) {
      throw pipeError('protocol-error')
    }
    if (group.discarded) {
      if (i !== group.nextIndex) throw pipeError('protocol-error')
      group.nextIndex += 1
      if (group.nextIndex === group.total) {
        const route = group.routeId
        this.groups.delete(g)
        return Object.freeze({ status: 'discarded', routeId: route, started: false, done: true })
      }
      return Object.freeze({
        status: 'discarded',
        routeId: group.routeId,
        started: false,
        done: false
      })
    }
    if (i < group.nextIndex) throw pipeError('protocol-error')
    if (i > group.nextIndex) throw pipeError('protocol-error')
    if (group.bytes + body.length > group.limitBytes) {
      group.discarded = true
      group.parts = []
      group.nextIndex = i + 1
      const route = group.routeId
      const done = group.nextIndex === group.total
      if (done) this.groups.delete(g)
      return Object.freeze({ status: 'discarded', routeId: route, started: true, done })
    }
    group.parts.push(Buffer.from(body))
    group.bytes += body.length
    group.nextIndex += 1
    if (group.nextIndex === group.total) {
      const blob = Buffer.concat(group.parts, group.bytes)
      const route = group.routeId
      this.groups.delete(g)
      const message = decodeMessageBlob(blob)
      if (route !== undefined) {
        const decodedId = message.header.id
        if (decodedId !== undefined && decodedId !== route) throw pipeError('protocol-error')
      }
      return Object.freeze({ status: 'complete', message })
    }
    return Object.freeze({ status: 'partial' })
  }

  clear(): void {
    this.groups.clear()
  }
}

type OutboundCall = {
  remaining: number
  settled: boolean
  resolve: () => void
  reject: (error: PipeRpcError) => void
}

type OutboundItem = {
  frame: Buffer
  call: OutboundCall
}

/**
 * Byte-bounded outbound writer: when `socket.write()` returns false, further frames are queued
 * until `drain`; an enqueue whose bytes would exceed the queue cap fails with the fixed
 * `outbound-backpressure` error. Frames are always written in order.
 */
export class PipeOutboundQueue {
  private readonly socket: PipeSocketLike
  private readonly maxQueuedBytes: number
  private blocked = false
  private closed: PipeRpcError | null = null
  private queue: OutboundItem[] = []
  private pendingBytes = 0

  constructor(socket: PipeSocketLike, options: { maxQueuedBytes: number }) {
    this.socket = socket
    this.maxQueuedBytes = options.maxQueuedBytes
    this.socket.on('drain', () => this.onDrain())
  }

  get queuedBytes(): number {
    return this.pendingBytes
  }

  get isBlocked(): boolean {
    return this.blocked
  }

  enqueue(frames: readonly Buffer[]): Promise<void> {
    if (this.closed !== null) return Promise.reject(this.closed)
    let total = 0
    for (const frame of frames) total += frame.length
    if (total > this.maxQueuedBytes) return Promise.reject(pipeError('outbound-backpressure'))
    if (this.blocked && this.pendingBytes + total > this.maxQueuedBytes)
      return Promise.reject(pipeError('outbound-backpressure'))
    if (frames.length === 0) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const call: OutboundCall = {
        remaining: frames.length,
        settled: false,
        resolve: () => {
          if (call.settled) return
          call.settled = true
          resolve()
        },
        reject: (error) => {
          if (call.settled) return
          call.settled = true
          reject(error)
        }
      }
      if (this.blocked) {
        for (const frame of frames) this.queue.push({ frame, call })
        this.pendingBytes += total
        return
      }
      for (let index = 0; index < frames.length; index += 1) {
        let ok: boolean
        try {
          ok = this.socket.write(frames[index])
        } catch {
          this.fail(pipeError('connection-closed'))
          call.reject(pipeError('connection-closed'))
          return
        }
        call.remaining -= 1
        if (call.remaining === 0) call.resolve()
        if (!ok) {
          this.blocked = true
          for (let rest = index + 1; rest < frames.length; rest += 1) {
            this.queue.push({ frame: frames[rest], call })
            this.pendingBytes += frames[rest].length
          }
          if (this.pendingBytes > this.maxQueuedBytes) {
            this.fail(pipeError('outbound-backpressure'))
            call.reject(pipeError('outbound-backpressure'))
          }
          return
        }
      }
    })
  }

  fail(error: PipeRpcError): void {
    if (this.closed !== null) return
    this.closed = error
    const calls = new Set<OutboundCall>()
    for (const item of this.queue) calls.add(item.call)
    this.queue = []
    this.pendingBytes = 0
    for (const call of calls) call.reject(error)
  }

  private onDrain(): void {
    if (this.closed !== null || !this.blocked) return
    this.blocked = false
    while (this.queue.length > 0 && !this.blocked && this.closed === null) {
      const item = this.queue.shift()!
      this.pendingBytes -= item.frame.length
      let ok: boolean
      try {
        ok = this.socket.write(item.frame)
      } catch {
        this.fail(pipeError('connection-closed'))
        return
      }
      item.call.remaining -= 1
      if (item.call.remaining === 0) item.call.resolve()
      if (!ok) this.blocked = true
    }
  }
}
