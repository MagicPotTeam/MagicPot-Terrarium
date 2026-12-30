// Hand-built raw DEFLATE streams (RFC 1951) for the inflate tools: a bit writer, the fixed
// code, canonical Huffman codes, stored and fixed blocks, and dynamic blocks whose code
// lengths are chosen by hand or at random. Shared by tools/gen-inflate-vectors.mjs and
// tools/fuzz-inflate.mjs. Nothing here compresses; the streams are written bit by bit so that
// every malformed table zlib can be faced with can be produced.

export class BitWriter {
  constructor() {
    this.bytes = []
    this.pending = 0
    this.pendingBits = 0
  }

  // Writes the low `bits` bits of `value`, least significant bit first.
  write(value, bits) {
    for (let index = 0; index < bits; index += 1) {
      this.pending |= ((value >>> index) & 1) << this.pendingBits
      this.pendingBits += 1
      if (this.pendingBits === 8) {
        this.bytes.push(this.pending)
        this.pending = 0
        this.pendingBits = 0
      }
    }
  }

  // Writes a Huffman code: its first bit is the most significant bit of `code`.
  writeCode(code, bits) {
    for (let index = bits - 1; index >= 0; index -= 1) this.write((code >>> index) & 1, 1)
  }

  get bitLength() {
    return this.bytes.length * 8 + this.pendingBits
  }

  align() {
    while (this.pendingBits !== 0) this.write(0, 1)
    return this
  }

  toBytes() {
    this.align()
    return Uint8Array.from(this.bytes)
  }
}

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let position = 0
  for (const part of parts) {
    out.set(part, position)
    position += part.length
  }
  return out
}

// Stored blocks of at most 65535 bytes, none final.
export const storedBytes = (total, byte = 0x41) => {
  const out = []
  let left = total
  while (left > 0) {
    const size = Math.min(left, 65535)
    out.push(0, size & 0xff, size >>> 8, ~size & 0xff, (~size >>> 8) & 0xff)
    for (let index = 0; index < size; index += 1) out.push(byte)
    left -= size
  }
  return Uint8Array.from(out)
}

// The parts of a vector line that are recipes rather than bytes (x = hex, b = base64):
//   A<n>      n bytes of 'A' in stored blocks of at most 65535 bytes, none final
//   A<n>-<k>  the same without the last k bytes
//   Z<n>      n empty stored blocks (five bytes each, no output)
//   L<n>      a fixed block that is not final, holding n literals 'A' and then five literals
//             0x90: 3 + 8n + 45 bits, a whole number of bytes, so the parts that follow
//             continue this block at a byte boundary
// Returns the bytes, or null when the part is not a recipe.
export const recipeBytes = (part) => {
  if (part.startsWith('A')) {
    const [total, cut] = part.slice(1).split('-').map(Number)
    const bytes = storedBytes(total)
    return bytes.subarray(0, bytes.length - (cut ?? 0))
  }
  if (part.startsWith('Z')) {
    const count = Number(part.slice(1))
    return Uint8Array.from({ length: count * 5 }, (_, index) => [0, 0, 0, 0xff, 0xff][index % 5])
  }
  if (part.startsWith('L')) {
    const count = Number(part.slice(1))
    const out = new BitWriter()
    blockHeader(out, false, 1)
    for (let index = 0; index < count; index += 1) writeFixedLiteral(out, 0x41)
    for (let index = 0; index < 5; index += 1) writeFixedLiteral(out, 0x90)
    return out.toBytes()
  }
  return null
}

// Stored blocks of raw bytes, split at 65535, optionally final.
export const storedData = (bytes, final = true) => {
  bytes = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
  const out = new BitWriter()
  let offset = 0
  if (bytes.length === 0) {
    out.write(final ? 1 : 0, 1)
    out.write(0, 2)
    out.align()
    out.write(0, 8)
    out.write(0, 8)
    out.write(0xff, 8)
    out.write(0xff, 8)
    return out.toBytes()
  }
  while (offset < bytes.length) {
    const size = Math.min(bytes.length - offset, 65535)
    out.write(final && offset + size === bytes.length ? 1 : 0, 1)
    out.write(0, 2)
    out.align()
    out.write(size & 0xff, 8)
    out.write(size >>> 8, 8)
    out.write(~size & 0xff, 8)
    out.write((~size >>> 8) & 0xff, 8)
    for (const byte of bytes.subarray(offset, offset + size)) out.write(byte, 8)
    offset += size
  }
  return out.toBytes()
}

// A block header.
export const blockHeader = (out, final, type) => {
  out.write(final ? 1 : 0, 1)
  out.write(type, 2)
}

export const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]
export const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
export const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
export const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]

export const lengthCode = (length) => {
  let symbol = LENGTH_BASE.length - 1
  while (symbol > 0 && LENGTH_BASE[symbol] > length) symbol -= 1
  return { symbol: symbol + 257, extra: length - LENGTH_BASE[symbol], extraBits: LENGTH_EXTRA[symbol] }
}

export const distCode = (distance) => {
  let symbol = DIST_BASE.length - 1
  while (symbol > 0 && DIST_BASE[symbol] > distance) symbol -= 1
  return { symbol, extra: distance - DIST_BASE[symbol], extraBits: DIST_EXTRA[symbol] }
}

// The fixed code of RFC 1951 section 3.2.6.
export const fixedCode = (symbol) => {
  if (symbol < 144) return { code: 0x30 + symbol, bits: 8 }
  if (symbol < 256) return { code: 0x190 + symbol - 144, bits: 9 }
  if (symbol < 280) return { code: symbol - 256, bits: 7 }
  return { code: 0xc0 + symbol - 280, bits: 8 }
}
export const fixedDistCode = (symbol) => ({ code: symbol, bits: 5 })

// Writes a length and a distance with the fixed code: `length` 3..258, `distance` 1..32768.
export const writeFixedMatch = (out, length, distance) => {
  const length_ = lengthCode(length)
  const lengthEntry = fixedCode(length_.symbol)
  out.writeCode(lengthEntry.code, lengthEntry.bits)
  if (length_.extraBits) out.write(length_.extra, length_.extraBits)
  const dist = distCode(distance)
  const distEntry = fixedDistCode(dist.symbol)
  out.writeCode(distEntry.code, distEntry.bits)
  if (dist.extraBits) out.write(dist.extra, dist.extraBits)
}

// Writes a literal with the fixed code.
export const writeFixedLiteral = (out, byte) => {
  const entry = fixedCode(byte)
  out.writeCode(entry.code, entry.bits)
}

// Writes a raw length code (257..287) and its extra bits, for invalid codes too.
export const writeFixedLengthCode = (out, symbol, extra = 0) => {
  const entry = fixedCode(symbol)
  out.writeCode(entry.code, entry.bits)
  const bits = symbol >= 257 && symbol <= 285 ? LENGTH_EXTRA[symbol - 257] : 0
  if (bits) out.write(extra, bits)
}

export const writeFixedDistCode = (out, symbol, extra = 0) => {
  const entry = fixedDistCode(symbol)
  out.writeCode(entry.code, entry.bits)
  const bits = symbol <= 29 ? DIST_EXTRA[symbol] : 0
  if (bits) out.write(extra, bits)
}

export const writeFixedEnd = (out) => {
  const entry = fixedCode(256)
  out.writeCode(entry.code, entry.bits)
}

// Canonical Huffman codes (RFC 1951 section 3.2.2) for the given lengths: an array of
// { code, bits } or null for unused symbols. Returns null when the lengths are neither
// complete nor the single one-bit code zlib tolerates.
export const canonicalCodes = (lengths) => {
  const max = Math.max(...lengths)
  if (max === 0) return null
  const count = new Array(max + 1).fill(0)
  for (const length of lengths) if (length) count[length] += 1
  let sum = 1
  for (let length = 1; length <= max; length += 1) {
    sum = (sum << 1) - count[length]
    if (sum < 0) return null
  }
  const next = new Array(max + 2).fill(0)
  let code = 0
  for (let length = 1; length <= max; length += 1) {
    code = (code + count[length - 1]) << 1
    next[length] = code
  }
  return lengths.map((length) => (length ? { code: next[length]++, bits: length } : null))
}

export const kraftRest = (lengths) => {
  let rest = 1
  const count = new Array(16).fill(0)
  for (const length of lengths) if (length) count[length] += 1
  for (let length = 1; length <= 15; length += 1) {
    rest = rest * 2 - count[length]
    if (rest < 0) return -1
  }
  return rest
}

// Huffman code lengths for `weights` (0 weight = unused symbol), at most `limit` bits deep.
// Returns null when the code would be deeper than the limit.
export const huffmanLengths = (weights, limit) => {
  const leaves = []
  weights.forEach((weight, symbol) => {
    if (weight > 0) leaves.push({ weight, symbols: [symbol] })
  })
  if (leaves.length === 0) return null
  if (leaves.length === 1) {
    const lengths = new Array(weights.length).fill(0)
    lengths[leaves[0].symbols[0]] = 1
    return lengths
  }
  const nodes = leaves.slice()
  const depth = new Map()
  for (const leaf of leaves) for (const symbol of leaf.symbols) depth.set(symbol, 0)
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.weight - b.weight)
    const first = nodes.shift()
    const second = nodes.shift()
    for (const symbol of [...first.symbols, ...second.symbols]) depth.set(symbol, depth.get(symbol) + 1)
    nodes.push({ weight: first.weight + second.weight, symbols: [...first.symbols, ...second.symbols] })
  }
  const lengths = new Array(weights.length).fill(0)
  for (const [symbol, bits] of depth) {
    if (bits > limit) return null
    lengths[symbol] = bits
  }
  return lengths
}

// The permutation the code lengths of the code lengths code are stored in.
export const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

// Encodes `lengths` (the nlen + ndist code lengths) as a sequence of code length symbols:
// { symbol, extra, extraBits }[].
export const encodeCodeLengths = (lengths, style = 'packed') => {
  const out = []
  let index = 0
  if (style === 'direct') {
    for (const length of lengths) out.push({ symbol: length, extra: 0, extraBits: 0 })
    return out
  }
  while (index < lengths.length) {
    const value = lengths[index]
    let run = 1
    while (index + run < lengths.length && lengths[index + run] === value) run += 1
    if (value === 0) {
      while (run > 0) {
        if (run >= 11) {
          const count = Math.min(run, 138)
          out.push({ symbol: 18, extra: count - 11, extraBits: 7 })
          run -= count
          index += count
        } else if (run >= 3) {
          const count = Math.min(run, 10)
          out.push({ symbol: 17, extra: count - 3, extraBits: 3 })
          run -= count
          index += count
        } else {
          out.push({ symbol: 0, extra: 0, extraBits: 0 })
          run -= 1
          index += 1
        }
      }
      continue
    }
    out.push({ symbol: value, extra: 0, extraBits: 0 })
    run -= 1
    index += 1
    if (run >= 3) {
      const count = Math.min(run, 6)
      out.push({ symbol: 16, extra: count - 3, extraBits: 2 })
      run -= count
      index += count
    }
    while (run > 0) {
      out.push({ symbol: value, extra: 0, extraBits: 0 })
      run -= 1
      index += 1
    }
  }
  return out
}

// Complete code lengths for a set of symbols with equal weights: `a` codes of `bits - 1` and
// the rest of `bits`, which is always complete; one symbol gets a one-bit code.
export const equalLengths = (symbols, total) => {
  const lengths = new Array(total).fill(0)
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1
    return lengths
  }
  const bits = Math.ceil(Math.log2(symbols.length))
  const shorter = 2 ** bits - symbols.length
  symbols.forEach((symbol, index) => {
    lengths[symbol] = index < shorter ? bits - 1 : bits
  })
  return lengths
}

// Writes a dynamic block header for the given literal/length and distance code lengths and
// returns the canonical codes. `clLengths` are the code lengths of the code lengths code
// (19 entries); by default a complete code over the symbols `encoded` uses.
export const writeDynamicHeader = (out, litLens, distLens, encoded, options = {}) => {
  const hlit = litLens.length - 257
  const hdist = distLens.length - 1
  out.write(options.final ? 1 : 0, 1)
  out.write(2, 2)
  out.write(options.hlit ?? hlit, 5)
  out.write(options.hdist ?? hdist, 5)
  let clLengths = options.clLengths
  if (!clLengths) {
    const used = [...new Set(encoded.map((item) => item.symbol))]
    clLengths = equalLengths(used, 19)
    if (options.clStyle === 'flat') {
      // Every used symbol the same length over a power-of-two-sized alphabet padded with
      // unused symbols, so the root is a different size.
      const bits = Math.ceil(Math.log2(used.length))
      const size = 2 ** bits
      const padded = used.slice()
      for (let symbol = 0; padded.length < size && symbol < 19; symbol += 1) if (!padded.includes(symbol)) padded.push(symbol)
      clLengths = new Array(19).fill(0)
      for (const symbol of padded) clLengths[symbol] = bits
    }
  }
  let hclen = 19
  while (hclen > 4 && clLengths[ORDER[hclen - 1]] === 0) hclen -= 1
  if (options.hclen !== undefined) hclen = options.hclen
  out.write(hclen - 4, 4)
  for (let index = 0; index < hclen; index += 1) out.write(clLengths[ORDER[index]] & 7, 3)
  const clCodes = canonicalCodes(clLengths)
  for (const item of encoded) {
    const entry = clCodes ? clCodes[item.symbol] : null
    if (!entry) {
      // A table zlib rejects before any symbol is read: nothing to encode, the stream ends
      // here as far as the decoder is concerned.
      if (!options.allowMissing) throw new Error(`code length symbol ${item.symbol} has no code`)
      break
    }
    out.writeCode(entry.code, entry.bits)
    if (item.extraBits) out.write(item.extra, item.extraBits)
  }
  return { lit: canonicalCodes(litLens), dist: canonicalCodes(distLens), clLengths }
}

// Writes a match of `length` bytes at `distance` through the given canonical codes.
export const writeMatch = (out, codes, length, distance) => {
  const length_ = lengthCode(length)
  const entry = codes.lit[length_.symbol]
  if (!entry) throw new Error(`length symbol ${length_.symbol} has no code`)
  out.writeCode(entry.code, entry.bits)
  if (length_.extraBits) out.write(length_.extra, length_.extraBits)
  const dist = distCode(distance)
  const distEntry = codes.dist[dist.symbol]
  if (!distEntry) throw new Error(`distance symbol ${dist.symbol} has no code`)
  out.writeCode(distEntry.code, distEntry.bits)
  if (dist.extraBits) out.write(dist.extra, dist.extraBits)
}

// Writes a match whose distance is given as raw bits (for distance tables that are all zero
// or have one one-bit code, where the unused code is what is to be read).
export const writeMatchBits = (out, codes, length, bits, bitCount) => {
  const length_ = lengthCode(length)
  const entry = codes.lit[length_.symbol]
  if (!entry) throw new Error(`length symbol ${length_.symbol} has no code`)
  out.writeCode(entry.code, entry.bits)
  if (length_.extraBits) out.write(length_.extra, length_.extraBits)
  out.write(bits, bitCount)
}

export const writeLiteral = (out, codes, byte) => {
  const entry = codes.lit[byte]
  if (!entry) throw new Error(`literal ${byte} has no code`)
  out.writeCode(entry.code, entry.bits)
}

export const writeEnd = (out, codes) => {
  const entry = codes.lit[256]
  if (!entry) throw new Error('end of block has no code')
  out.writeCode(entry.code, entry.bits)
}

// A seeded generator (mulberry32-like, same arithmetic in every tool).
export const makeRandom = (seed) => {
  let state = (seed >>> 0) || 1
  const random = () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 4294967296
  }
  const integer = (low, high) => low + Math.floor(random() * (high - low + 1))
  const pick = (list) => list[integer(0, list.length - 1)]
  return { random, integer, pick }
}

// A dynamic block with random code lengths (complete, deep, with sub-tables), its output known,
// plus damaged versions of it. Options: damage (drop-code, drop-end, add-code, too-far),
// encoding (packed or direct), spread, noEnd.
export const randomDynamic = (rng, options = {}) => {
  const symbols = rng.integer(257, 286)
  const weights = new Array(symbols).fill(0)
  for (let symbol = 0; symbol < symbols; symbol += 1) weights[symbol] = rng.random() < 0.35 ? 0 : 1 << rng.integer(0, options.spread ?? 9)
  weights[256] = options.noEnd ? 0 : 1 << rng.integer(0, 3)
  let litLens = huffmanLengths(weights, 15)
  if (!litLens) litLens = equalLengths([...Array(symbols).keys()].filter((_, index) => weights[index] > 0), symbols)
  const distCount = rng.integer(1, 30)
  const distWeights = new Array(distCount).fill(0)
  for (let symbol = 0; symbol < distCount; symbol += 1) distWeights[symbol] = rng.random() < 0.4 ? 0 : 1 << rng.integer(0, 6)
  const distLens = huffmanLengths(distWeights, 15) ?? equalLengths([...Array(distCount).keys()].filter((_, index) => distWeights[index] > 0), distCount)
  if (options.damage === 'drop-code') {
    const used = litLens.map((length, symbol) => (length && symbol !== 256 ? symbol : -1)).filter((symbol) => symbol >= 0)
    litLens[rng.pick(used)] = 0
  } else if (options.damage === 'drop-end') {
    litLens[256] = 0
  } else if (options.damage === 'add-code') {
    const unused = litLens.map((length, symbol) => (length ? -1 : symbol)).filter((symbol) => symbol >= 0)
    litLens[rng.pick(unused)] = rng.pick(litLens.filter((length) => length > 0))
  }
  const out = new BitWriter()
  const encoded = encodeCodeLengths([...litLens, ...distLens], options.encoding ?? 'packed')
  const codes = writeDynamicHeader(out, litLens, distLens, encoded, { final: true, clStyle: rng.random() < 0.5 ? 'flat' : 'huffman' })
  // A damaged table can be over-subscribed; zlib stops at the header then, so does this.
  if (!codes.lit || !codes.dist) return { raw: out.toBytes(), output: 0, litLens, distLens }
  const codedLengths = litLens.map((length, symbol) => (symbol >= 257 && length ? symbol : -1)).filter((symbol) => symbol >= 0)
  const codedDists = distLens.map((length, symbol) => (length ? symbol : -1)).filter((symbol) => symbol >= 0)
  let output = 0
  const count = rng.integer(1, 60)
  for (let index = 0; index < count; index += 1) {
    // With the too-far damage the distance is the base of a coded distance symbol that lies
    // beyond the output: one past it at the least.
    const farSymbols = options.damage === 'too-far' && output > 0 ? codedDists.filter((symbol) => DIST_BASE[symbol] > output) : []
    const far = farSymbols.length > 0
    const reach = Math.min(output, 32768)
    const distances = codedDists.filter((symbol) => DIST_BASE[symbol] <= reach)
    if ((far || (output > 0 && rng.random() < 0.4)) && codedLengths.length && distances.length) {
      const lengthSymbol = rng.pick(codedLengths)
      // Code 284 covers 227..257 only: 258 is code 285, which need not have a code here.
      const span = (1 << LENGTH_EXTRA[lengthSymbol - 257]) - (lengthSymbol === 284 ? 1 : 0)
      const length = LENGTH_BASE[lengthSymbol - 257] + rng.integer(0, span - 1)
      let distance
      if (far) {
        distance = DIST_BASE[rng.pick(farSymbols)]
      } else {
        const distSymbol = rng.pick(distances)
        const extra = DIST_EXTRA[distSymbol]
        const ceiling = extra === 0 ? 1 : Math.min(1 << extra, reach - DIST_BASE[distSymbol] + 1)
        distance = DIST_BASE[distSymbol] + rng.integer(0, ceiling - 1)
      }
      writeMatch(out, codes, length, distance)
      output += length
      if (far) break
    } else {
      let byte = rng.integer(0, 255)
      while (!codes.lit[byte]) byte = rng.integer(0, 255)
      writeLiteral(out, codes, byte)
      output += 1
    }
  }
  if (options.damage !== 'too-far' && codes.lit[256]) writeEnd(out, codes)
  return { raw: out.toBytes(), output, litLens, distLens }
}

