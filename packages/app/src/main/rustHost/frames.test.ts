import { describe, expect, it } from 'vitest'
import { RUST_HOST_FRAME_BYTES } from './types'
import {
  encodeRustHostFrame,
  RustHostFrameDecoder,
  RustHostFrameError,
  wellFormedStrings
} from './frames'

const headerOf = (length: number): Buffer => {
  const header = Buffer.alloc(4)
  header.writeUInt32LE(length, 0)
  return header
}
const frameOf = (value: unknown): Buffer => {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  return Buffer.concat([headerOf(body.length), body])
}

describe('frame encoding', () => {
  it('writes a little-endian length and the UTF-8 text of the JSON object', () => {
    const frame = encodeRustHostFrame({
      t: 'req',
      id: 7,
      method: 'qapp.get',
      params: { key: 'a/b' }
    })
    expect(frame.readUInt32LE(0)).toBe(frame.length - 4)
    expect(JSON.parse(frame.subarray(4).toString('utf8'))).toEqual({
      t: 'req',
      id: 7,
      method: 'qapp.get',
      params: { key: 'a/b' }
    })
    const unicode = encodeRustHostFrame({ text: '中文 \u{1F600}' })
    expect(unicode.readUInt32LE(0)).toBe(Buffer.byteLength('{"text":"中文 \u{1F600}"}', 'utf8'))
  })

  it('accepts a body of exactly the limit and refuses a larger one', () => {
    const padding = RUST_HOST_FRAME_BYTES - Buffer.byteLength('{"t":"ping","id":1,"x":""}', 'utf8')
    expect(encodeRustHostFrame({ t: 'ping', id: 1, x: 'a'.repeat(padding) }).length).toBe(
      RUST_HOST_FRAME_BYTES + 4
    )
    expect(() => encodeRustHostFrame({ t: 'ping', id: 1, x: 'a'.repeat(padding + 1) })).toThrow(
      new RustHostFrameError('too-large')
    )
  })

  it('refuses what has no JSON text', () => {
    expect(() => encodeRustHostFrame(undefined)).toThrow(new RustHostFrameError('unserializable'))
    expect(() => encodeRustHostFrame(() => 1)).toThrow(new RustHostFrameError('unserializable'))
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => encodeRustHostFrame(cyclic)).toThrow(new RustHostFrameError('unserializable'))
    expect(() => encodeRustHostFrame({ x: undefined, y: () => 2 })).not.toThrow()
  })

  it('makes every string well-formed, copying only what contains a lone surrogate', () => {
    const text = 'a\ud800b\udc00c\ud83d\ude00d'
    expect(wellFormedStrings(text)).toBe('a\ufffdb\ufffdc\ud83d\ude00d')
    const params = {
      path: 'C:\\ok',
      nested: [{ keep: 'fine', bad: 'x\udbff' }],
      number: 3
    }
    const formed = wellFormedStrings(params) as typeof params
    expect(formed).not.toBe(params)
    expect(formed.nested).not.toBe(params.nested)
    expect(formed.path).toBe(params.path)
    expect(formed.nested[0]).toEqual({ keep: 'fine', bad: 'x\ufffd' })
    expect(params.nested[0].bad).toBe('x\udbff')
    // A value without lone surrogates is returned as it is.
    const clean = { a: ['b', { c: 'd' }] }
    expect(wellFormedStrings(clean)).toBe(clean)
    const shared = { s: 'ok' }
    expect(wellFormedStrings([shared, shared])).toEqual([shared, shared])
  })

  it('puts no lone surrogate escape on the wire', () => {
    const frame = encodeRustHostFrame({
      t: 'req',
      id: 1,
      method: 'x.y',
      params: { name: 'a\ud800', text: '\udc00\ud801b' }
    })
    const text = frame.subarray(4).toString('utf8')
    expect(text).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})/i)
    expect(JSON.parse(text)).toEqual({
      t: 'req',
      id: 1,
      method: 'x.y',
      params: { name: 'a\ufffd', text: '\ufffd\ufffdb' }
    })
    // A literal backslash followed by "ud800" is text, not an escape, and stays as it is.
    const literal = encodeRustHostFrame({ s: '\\ud800' })
    expect(JSON.parse(literal.subarray(4).toString('utf8'))).toEqual({ s: '\\ud800' })
  })
})

describe('frame decoding', () => {
  it('returns each frame once, whole, in wire order, from one chunk or many', () => {
    const first = frameOf({ t: 'hello', protocol: 'p' })
    const second = frameOf({ t: 'part', id: 1, value: [1, { a: '中文' }] })
    const third = frameOf({ t: 'done', id: 1, value: null })
    const wire = Buffer.concat([first, second, third])
    const expected = [
      { t: 'hello', protocol: 'p' },
      { t: 'part', id: 1, value: [1, { a: '中文' }] },
      { t: 'done', id: 1, value: null }
    ]

    const decoder = new RustHostFrameDecoder()
    expect(decoder.push(wire)).toEqual(expected)

    const bytewise = new RustHostFrameDecoder()
    const frames: unknown[] = []
    for (const byte of wire) frames.push(...bytewise.push(Buffer.from([byte])))
    expect(frames).toEqual(expected)

    const irregular = new RustHostFrameDecoder()
    const pieces: unknown[] = []
    for (let offset = 0; offset < wire.length;) {
      const size = 1 + ((offset * 7) % 13)
      pieces.push(...irregular.push(wire.subarray(offset, offset + size)))
      offset += size
    }
    expect(pieces).toEqual(expected)
  })

  it('reports the bytes received so far of the frame being assembled', () => {
    const frame = frameOf({ t: 'pong', id: 1 })
    const decoder = new RustHostFrameDecoder()
    expect(decoder.push(frame.subarray(0, 2))).toEqual([])
    expect(decoder.receivedBytes).toBe(0)
    expect(decoder.push(frame.subarray(2, 6))).toEqual([])
    expect(decoder.receivedBytes).toBe(2)
    expect(decoder.push(frame.subarray(6))).toEqual([{ t: 'pong', id: 1 }])
    expect(decoder.receivedBytes).toBe(0)
  })

  it('reassembles a multi-megabyte frame from thousands of pieces', () => {
    const text = 'x'.repeat(5 * 1024 * 1024)
    const frame = frameOf({ t: 'done', id: 1, value: { text } })
    const decoder = new RustHostFrameDecoder()
    const frames: unknown[] = []
    for (let offset = 0; offset < frame.length; offset += 1000)
      frames.push(...decoder.push(frame.subarray(offset, offset + 1000)))
    expect(frames).toEqual([{ t: 'done', id: 1, value: { text } }])
  })

  it.each([
    ['a zero length', Buffer.alloc(4)],
    ['a length over the limit', headerOf(RUST_HOST_FRAME_BYTES + 1)],
    ['a huge length', headerOf(0xffffffff)],
    ['text that is not JSON', Buffer.concat([headerOf(5), Buffer.from('{oops')])],
    ['JSON that is an array', Buffer.concat([headerOf(4), Buffer.from('[1] ')])],
    ['a JSON string', Buffer.concat([headerOf(3), Buffer.from('"x"')])],
    ['a JSON number', Buffer.concat([headerOf(2), Buffer.from('42')])],
    [
      'invalid UTF-8',
      Buffer.concat([headerOf(6), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x7d])])
    ],
    [
      'a byte order mark before the object',
      Buffer.concat([headerOf(6), Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x20])])
    ]
  ])('rejects %s as a bad frame', (_label, bytes) => {
    expect(() => new RustHostFrameDecoder().push(bytes)).toThrow(RustHostFrameError)
  })

  it('names the fault of a bad frame', () => {
    expect(() => new RustHostFrameDecoder().push(Buffer.alloc(4))).toThrow(
      new RustHostFrameError('bad-length')
    )
    expect(() =>
      new RustHostFrameDecoder().push(Buffer.concat([headerOf(5), Buffer.from('{oops')]))
    ).toThrow(new RustHostFrameError('bad-json'))
    expect(() => new RustHostFrameDecoder().push(frameOf([1]))).toThrow(
      new RustHostFrameError('not-object')
    )
    expect(() =>
      new RustHostFrameDecoder().push(
        Buffer.concat([headerOf(6), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x7d])])
      )
    ).toThrow(new RustHostFrameError('bad-utf8'))
  })

  it('honors a smaller limit', () => {
    const decoder = new RustHostFrameDecoder(20)
    expect(decoder.push(frameOf({ t: 'pong', id: 1 }))).toEqual([{ t: 'pong', id: 1 }])
    expect(() => decoder.push(frameOf({ t: 'pong', id: 1234567 }))).toThrow(
      new RustHostFrameError('bad-length')
    )
  })
})
