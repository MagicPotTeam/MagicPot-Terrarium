// Hand-built raw DEFLATE streams (RFC 1951) for corrupting one entry of a package: a bit writer,
// canonical Huffman codes, valid stored/fixed blocks and a catalogue of broken blocks. Every
// stream is deliberately wrong in exactly one place, so a decompressor's reaction tells where it
// checks what.
export type Rng = {
  int: (max: number) => number
  between: (min: number, max: number) => number
  pick: <T>(items: T[]) => T
  chance: (probability: number) => boolean
}

export class BitWriter {
  private readonly bytes: number[] = []
  private buffer = 0
  private count = 0

  /** LSB first, as DEFLATE packs bits. */
  writeBits(value: number, count: number): void {
    this.buffer |= (value & (count === 32 ? 0xffffffff : (1 << count) - 1)) << this.count
    this.count += count
    while (this.count >= 8) {
      this.bytes.push(this.buffer & 0xff)
      this.buffer >>>= 8
      this.count -= 8
    }
  }

  /** Huffman codes go in most significant bit first. */
  writeCode(code: number, length: number): void {
    for (let bit = length - 1; bit >= 0; bit -= 1) this.writeBits((code >>> bit) & 1, 1)
  }

  alignToByte(): void {
    if (this.count > 0) this.writeBits(0, 8 - this.count)
  }

  writeBytes(data: Buffer): void {
    this.alignToByte()
    for (const byte of data) this.bytes.push(byte)
  }

  toBuffer(): Buffer {
    this.alignToByte()
    return Buffer.from(this.bytes)
  }
}

export type HuffmanCode = { code: number; bits: number }

/** Canonical codes for a length table (RFC 1951 section 3.2.2). */
export function canonicalCodes(lengths: number[]): HuffmanCode[] {
  const maxBits = Math.max(0, ...lengths)
  const counts = new Array<number>(maxBits + 1).fill(0)
  for (const length of lengths) if (length > 0) counts[length] += 1
  const next = new Array<number>(maxBits + 2).fill(0)
  let code = 0
  for (let bits = 1; bits <= maxBits; bits += 1) {
    code = (code + counts[bits - 1]) << 1
    next[bits] = code
  }
  return lengths.map((length) =>
    length === 0 ? { code: 0, bits: 0 } : { code: next[length]++, bits: length }
  )
}

export function fixedLiteralCode(symbol: number): HuffmanCode {
  if (symbol <= 143) return { code: 0x30 + symbol, bits: 8 }
  if (symbol <= 255) return { code: 0x190 + symbol - 144, bits: 9 }
  if (symbol <= 279) return { code: symbol - 256, bits: 7 }
  return { code: 0xc0 + symbol - 280, bits: 8 }
}

const LENGTH_EXTRA: Array<[number, number]> = [
  [257, 0],
  [258, 0],
  [259, 0],
  [260, 0],
  [261, 0],
  [262, 0],
  [263, 0],
  [264, 0],
  [265, 1],
  [266, 1],
  [267, 1],
  [268, 1],
  [269, 2],
  [270, 2],
  [271, 2],
  [272, 2],
  [273, 3],
  [274, 3],
  [275, 3],
  [276, 3],
  [277, 4],
  [278, 4],
  [279, 4],
  [280, 4],
  [281, 5],
  [282, 5],
  [283, 5],
  [284, 5],
  [285, 0]
]
const DISTANCE_EXTRA: Array<[number, number]> = [
  [1, 0],
  [2, 0],
  [3, 0],
  [4, 0],
  [5, 1],
  [7, 1],
  [9, 2],
  [13, 2],
  [17, 3],
  [25, 3],
  [33, 4],
  [49, 4],
  [65, 5],
  [97, 5],
  [129, 6],
  [193, 6],
  [257, 7],
  [385, 7],
  [513, 8],
  [769, 8],
  [1025, 9],
  [1537, 9],
  [2049, 10],
  [3073, 10],
  [4097, 11],
  [6145, 11],
  [8193, 12],
  [12289, 12],
  [16385, 13],
  [24577, 13]
]

/** A stored block (BTYPE 00). `complement` false writes NLEN equal to LEN. */
export function storedBlock(
  writer: BitWriter,
  data: Buffer,
  final: boolean,
  complement = true
): void {
  writer.writeBits(final ? 1 : 0, 1)
  writer.writeBits(0, 2)
  writer.alignToByte()
  const header = Buffer.alloc(4)
  header.writeUInt16LE(data.length, 0)
  header.writeUInt16LE(complement ? ~data.length & 0xffff : data.length, 2)
  writer.writeBytes(header)
  writer.writeBytes(data)
}

/** One or more stored blocks carrying `data`, the last one final when `final`. */
export function storedBlocks(data: Buffer, final: boolean): Buffer {
  const writer = new BitWriter()
  for (
    let offset = 0;
    offset < data.length || (offset === 0 && data.length === 0);
    offset += 0xffff
  ) {
    const chunk = data.subarray(offset, offset + 0xffff)
    const last = offset + 0xffff >= data.length
    storedBlock(writer, chunk, final && last)
    if (last) break
  }
  return writer.toBuffer()
}

/** A fixed Huffman block with `data` as literals only, plus the end-of-block code. */
export function fixedLiteralBlock(writer: BitWriter, data: Buffer, final: boolean): void {
  writer.writeBits(final ? 1 : 0, 1)
  writer.writeBits(1, 2)
  for (const byte of data) {
    const literal = fixedLiteralCode(byte)
    writer.writeCode(literal.code, literal.bits)
  }
  const end = fixedLiteralCode(256)
  writer.writeCode(end.code, end.bits)
}

export function fixedBlock(final: boolean): Buffer {
  const writer = new BitWriter()
  fixedLiteralBlock(writer, Buffer.alloc(0), final)
  return writer.toBuffer()
}

function writeLength(writer: BitWriter, code: number): void {
  const symbol = 257 + code
  const huffman = fixedLiteralCode(symbol)
  writer.writeCode(huffman.code, huffman.bits)
  const extra = LENGTH_EXTRA[code][1]
  if (extra) writer.writeBits(0, extra)
}

function writeDistance(writer: BitWriter, code: number, extraValue = 0): void {
  writer.writeCode(code, 5)
  if (code < DISTANCE_EXTRA.length) {
    const extra = DISTANCE_EXTRA[code][1]
    if (extra) writer.writeBits(extraValue, extra)
  }
}

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

/**
 * A dynamic block header with the given literal/length and distance code lengths, followed by
 * nothing (the caller writes the data codes into the returned writer).
 */
export function dynamicHeader(
  writer: BitWriter,
  final: boolean,
  literalLengths: number[],
  distanceLengths: number[],
  codeLengthLengths: number[] = defaultCodeLengthLengths([...literalLengths, ...distanceLengths])
): void {
  writer.writeBits(final ? 1 : 0, 1)
  writer.writeBits(2, 2)
  writer.writeBits(literalLengths.length - 257, 5)
  writer.writeBits(distanceLengths.length - 1, 5)
  const used = CODE_LENGTH_ORDER.filter((symbol) => (codeLengthLengths[symbol] ?? 0) > 0)
  const count = Math.max(
    4,
    Math.max(...used.map((symbol) => CODE_LENGTH_ORDER.indexOf(symbol))) + 1
  )
  writer.writeBits(count - 4, 4)
  for (let index = 0; index < count; index += 1)
    writer.writeBits(codeLengthLengths[CODE_LENGTH_ORDER[index]] ?? 0, 3)
  const codes = canonicalCodes(codeLengthLengths)
  const write = (symbol: number, extraBits = 0, extraValue = 0): void => {
    const huffman = codes[symbol]
    writer.writeCode(huffman.code, huffman.bits)
    if (extraBits) writer.writeBits(extraValue, extraBits)
  }
  const all = [...literalLengths, ...distanceLengths]
  let index = 0
  while (index < all.length) {
    const length = all[index]
    if (length === 0) {
      let run = 0
      while (index + run < all.length && all[index + run] === 0) run += 1
      while (run >= 11) {
        const take = Math.min(138, run)
        write(18, 7, take - 11)
        run -= take
        index += take
      }
      if (run >= 3) {
        write(17, 3, run - 3)
        index += run
        run = 0
      }
      while (run > 0) {
        write(0)
        run -= 1
        index += 1
      }
      continue
    }
    write(length)
    index += 1
  }
}

/**
 * Code-length code that can spell every length that occurs plus 0 (single zeros), 17 and 18
 * (zero runs): a complete code where `2^k - n` symbols get k-1 bits and the rest k bits.
 */
export function defaultCodeLengthLengths(lengths: number[]): number[] {
  const symbols = [...new Set([0, ...lengths.filter((length) => length > 0), 17, 18])].sort(
    (a, b) => a - b
  )
  const out = new Array<number>(19).fill(0)
  if (!symbols.length) return out
  const k = Math.ceil(Math.log2(symbols.length))
  const short = 2 ** k - symbols.length
  // The most frequent symbols (small lengths) get the short codes; ties by symbol order.
  const byUse = [...symbols].sort((a, b) => {
    const use = (symbol: number): number =>
      lengths.filter((length) => length === symbol).length + (symbol >= 16 ? lengths.length / 4 : 0)
    return use(b) - use(a)
  })
  for (const [index, symbol] of byUse.entries()) out[symbol] = index < short ? k - 1 : k
  return out
}

export function isCompleteCode(lengths: number[]): boolean {
  let sum = 0
  for (const length of lengths) if (length > 0) sum += 1 / 2 ** length
  return Math.abs(sum - 1) < 1e-9
}

// ---------------------------------------------------------------------------------------------
// Broken streams
// ---------------------------------------------------------------------------------------------

export const BROKEN_KINDS = [
  'stored-len-nlen',
  'block-type-3',
  'fixed-len-286',
  'fixed-len-287',
  'fixed-dist-30',
  'fixed-dist-31',
  'dist-before-start',
  'dynamic-hlit-288',
  'dynamic-hdist-32',
  'dynamic-codelen-incomplete',
  'dynamic-codelen-overfull',
  'dynamic-lit-incomplete',
  'dynamic-lit-overfull',
  'dynamic-dist-incomplete',
  'dynamic-dist-overfull',
  'no-eob',
  'repeat-first',
  'no-final-block',
  'overshoot-then-error',
  'bytes-00-02',
  'bytes-05-80'
] as const
export type BrokenKind = (typeof BROKEN_KINDS)[number]

export type BrokenStream = {
  data: Buffer
  /** Declared uncompressed size and CRC to write into the headers (unchanged when left out). */
  uncompressedSize?: number
  crc?: number
  detail: string
}

function headerOnly(
  writer: BitWriter,
  final: boolean,
  hlit: number,
  hdist: number,
  codeLengths: number[]
): void {
  writer.writeBits(final ? 1 : 0, 1)
  writer.writeBits(2, 2)
  writer.writeBits(hlit, 5)
  writer.writeBits(hdist, 5)
  const used = CODE_LENGTH_ORDER.map((symbol, index) =>
    codeLengths[symbol] > 0 ? index : -1
  ).filter((index) => index >= 0)
  const count = Math.max(4, Math.max(...used) + 1)
  writer.writeBits(count - 4, 4)
  for (let index = 0; index < count; index += 1)
    writer.writeBits(codeLengths[CODE_LENGTH_ORDER[index]] ?? 0, 3)
}

function dynamic(final: boolean, lit: number[], dist: number[]): Buffer {
  const writer = new BitWriter()
  dynamicHeader(writer, final, lit, dist)
  return writer.toBuffer()
}

function literals(lit: Record<number, number>): number[] {
  const out = new Array<number>(257).fill(0)
  for (const [symbol, length] of Object.entries(lit)) out[Number(symbol)] = length
  return out
}

export const OVERSHOOT_OUTPUTS = [2, 16383, 16384, 16385, 65535, 65536, 65537]

/**
 * Builds one broken raw DEFLATE stream. `followNormal` appends a valid final block carrying the
 * original content after the broken block (so a lenient decompressor may still produce output).
 */
export function brokenStream(
  kind: BrokenKind,
  rng: Rng,
  original: Buffer,
  followNormal = false
): BrokenStream {
  const final = !followNormal
  const withNormal = (bytes: Buffer): Buffer =>
    followNormal ? Buffer.concat([bytes, fixedLiteralBlockBytes(original, true)]) : bytes
  switch (kind) {
    case 'stored-len-nlen': {
      const writer = new BitWriter()
      storedBlock(writer, Buffer.from('AB'), final, false)
      return { data: withNormal(writer.toBuffer()), detail: 'stored LEN=2 NLEN=2' }
    }
    case 'block-type-3': {
      const writer = new BitWriter()
      writer.writeBits(final ? 1 : 0, 1)
      writer.writeBits(3, 2)
      return { data: withNormal(writer.toBuffer()), detail: `bfinal=${final ? 1 : 0}` }
    }
    case 'fixed-len-286':
    case 'fixed-len-287': {
      const writer = new BitWriter()
      writer.writeBits(final ? 1 : 0, 1)
      writer.writeBits(1, 2)
      const code = fixedLiteralCode(kind === 'fixed-len-286' ? 286 : 287)
      writer.writeCode(code.code, code.bits)
      return { data: withNormal(writer.toBuffer()), detail: kind }
    }
    case 'fixed-dist-30':
    case 'fixed-dist-31': {
      const writer = new BitWriter()
      writer.writeBits(final ? 1 : 0, 1)
      writer.writeBits(1, 2)
      const literal = fixedLiteralCode(65)
      writer.writeCode(literal.code, literal.bits)
      writeLength(writer, 0)
      writeDistance(writer, kind === 'fixed-dist-30' ? 30 : 31)
      return { data: withNormal(writer.toBuffer()), detail: `${kind} after 'A' len 3` }
    }
    case 'dist-before-start': {
      const writer = new BitWriter()
      writer.writeBits(final ? 1 : 0, 1)
      writer.writeBits(1, 2)
      const literal = fixedLiteralCode(65)
      writer.writeCode(literal.code, literal.bits)
      writeLength(writer, 0)
      writeDistance(writer, 3)
      return { data: withNormal(writer.toBuffer()), detail: "'A' then match len 3 dist 4" }
    }
    case 'dynamic-hlit-288':
    case 'dynamic-hdist-32': {
      const writer = new BitWriter()
      headerOnly(
        writer,
        final,
        kind === 'dynamic-hlit-288' ? 31 : 0,
        kind === 'dynamic-hdist-32' ? 31 : 0,
        new Array<number>(19).fill(0)
      )
      return { data: withNormal(writer.toBuffer()), detail: kind }
    }
    case 'dynamic-codelen-incomplete': {
      const lengths = new Array<number>(19).fill(0)
      lengths[0] = 1
      const writer = new BitWriter()
      headerOnly(writer, final, 0, 0, lengths)
      return { data: withNormal(writer.toBuffer()), detail: 'one code of length 1' }
    }
    case 'dynamic-codelen-overfull': {
      const lengths = new Array<number>(19).fill(0)
      lengths[16] = 1
      lengths[17] = 1
      lengths[18] = 1
      const writer = new BitWriter()
      headerOnly(writer, final, 0, 0, lengths)
      return { data: withNormal(writer.toBuffer()), detail: 'three codes of length 1' }
    }
    case 'dynamic-lit-incomplete':
      return {
        data: withNormal(dynamic(final, literals({ 65: 2, 256: 2 }), [1])),
        detail: "lens 'A'=2 end=2, incomplete"
      }
    case 'dynamic-lit-overfull':
      return {
        data: withNormal(dynamic(final, literals({ 65: 1, 66: 1, 256: 1 }), [1])),
        detail: "lens 'A'='B'=end=1, over-subscribed"
      }
    case 'dynamic-dist-incomplete':
      return {
        data: withNormal(dynamic(final, literals({ 65: 1, 256: 1 }), [2])),
        detail: 'one distance code of length 2'
      }
    case 'dynamic-dist-overfull':
      return {
        data: withNormal(dynamic(final, literals({ 65: 1, 256: 1 }), [1, 1, 1])),
        detail: 'three distance codes of length 1'
      }
    case 'no-eob': {
      const lit = literals({ 65: 1, 66: 1 })
      const writer = new BitWriter()
      dynamicHeader(writer, final, lit, [1])
      writer.writeBytes(Buffer.alloc(rng.between(2, 6), 0xff))
      return { data: withNormal(writer.toBuffer()), detail: "lens 'A'='B'=1, no code 256" }
    }
    case 'repeat-first': {
      const lengths = new Array<number>(19).fill(0)
      lengths[16] = 1
      lengths[18] = 1
      const writer = new BitWriter()
      headerOnly(writer, final, 0, 0, lengths)
      writer.writeCode(0, 1)
      writer.writeBits(0, 2)
      return { data: withNormal(writer.toBuffer()), detail: 'code 16 first' }
    }
    case 'no-final-block': {
      const writer = new BitWriter()
      const literal = fixedLiteralCode(65)
      writer.writeBits(0, 1)
      writer.writeBits(1, 2)
      writer.writeCode(literal.code, literal.bits)
      const end = fixedLiteralCode(256)
      writer.writeCode(end.code, end.bits)
      return { data: writer.toBuffer(), detail: "fixed block 'A' without final block" }
    }
    case 'overshoot-then-error': {
      const output = rng.pick(OVERSHOOT_OUTPUTS)
      const writer = new BitWriter()
      writer.writeBytes(storedBlocks(Buffer.alloc(output, 0x41), false))
      writer.writeBits(1, 1)
      writer.writeBits(3, 2)
      return { data: writer.toBuffer(), detail: `${output} bytes stored then block type 3` }
    }
    case 'bytes-00-02':
      return {
        data: Buffer.from('0002 00fdff4142 07'.replace(/ /g, ''), 'hex'),
        uncompressedSize: 1,
        detail: 'declared 1'
      }
    case 'bytes-05-80':
      return {
        data: Buffer.from('0580810800000080fcad0f', 'hex'),
        uncompressedSize: 0,
        crc: 0,
        detail: 'declared 0, crc 0'
      }
  }
}

function fixedLiteralBlockBytes(data: Buffer, final: boolean): Buffer {
  const writer = new BitWriter()
  fixedLiteralBlock(writer, data, final)
  return writer.toBuffer()
}
