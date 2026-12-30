// Generates a corpus for tests/inflate.rs: N random raw DEFLATE streams, each damaged in one
// of the ways below, with the outcome the LEGACY reader (createZipXmlReader + readAllowedPart,
// app sources read only) produced for it. The output is a text file in the format of
// tests/data/inflate-vectors.txt (`name|declared|expected|stream`), meant for .cache/:
//
//   node --import ./packages/magicpot-document-text/tools/ts-loader.mjs \
//     packages/magicpot-document-text/tools/fuzz-inflate.mjs <out.txt> <count> <seed>
//
// Replay with INFLATE_FUZZ_DIR=<directory of *.txt> cargo test --test inflate fuzz_corpus
//
// Damage kinds: intact, declared (size off), truncate, tail, flip (1-3 bits, mostly near the
// start), splice (two streams), table (hand-built random dynamic tables, several damages),
// zero (a region zeroed), bytes (bytes overwritten), stored (stored blocks cut, extended,
// misdeclared, with a bad block appended), random (random bytes).
import { writeFileSync } from 'node:fs'
import { createZipXmlReader } from '../../app/src/main/agentLocalFiles/documents/zipXmlReader.ts'
import { build } from './zip-builder.mjs'
import { crc32, inflateRawSync, deflateRawSync, constants } from 'node:zlib'
import {
  BitWriter,
  blockHeader,
  makeRandom,
  randomDynamic,
  recipeBytes,
  writeFixedEnd,
  writeFixedLiteral,
  writeFixedMatch,
} from './inflate-streams.mjs'

const PART = 'word/document.xml'
const [outPath, countText, seedText] = process.argv.slice(2)
if (!outPath || !countText || !seedText) {
  console.error('usage: fuzz-inflate.mjs <out.txt> <count> <seed>')
  process.exit(2)
}
const count = Number(countText)
const seed = Number(seedText)
const rng = makeRandom(seed)
const b = (bytes) => 'b' + Buffer.from(bytes).toString('base64')

// Payloads: zeros, random bytes, text-like, runs; mostly small, some large enough for the
// stream to cross the 64 KiB input chunks and the 16 KiB output buffer many times.
const text = 'abcdefghijklmnopqrstuvwxyz \n<>/"=:'
const payload = () => {
  const roll = rng.random()
  const length = roll < 0.62 ? rng.integer(0, 1500) : roll < 0.97 ? rng.integer(1500, 6000) : roll < 0.99 ? rng.integer(40000, 120000) : rng.integer(60000, 140000)
  const bytes = new Uint8Array(length)
  const kind = rng.integer(0, 3)
  if (kind === 0) {
    if (rng.random() < 0.5) return bytes
    for (let index = 0; index < length; index += 1) bytes[index] = rng.random() < 0.02 ? rng.integer(0, 255) : 0
    return bytes
  }
  if (kind === 1) {
    for (let index = 0; index < length; index += 1) bytes[index] = rng.integer(0, 255)
    return bytes
  }
  if (kind === 2) {
    for (let index = 0; index < length; index += 1) bytes[index] = text.charCodeAt(rng.integer(0, text.length - 1))
    return bytes
  }
  let current = rng.integer(0, 255)
  for (let index = 0; index < length; index += 1) {
    if (rng.random() < 0.01) current = rng.integer(0, 255)
    bytes[index] = current
  }
  return bytes
}
const strategies = [constants.Z_DEFAULT_STRATEGY, constants.Z_FIXED, constants.Z_HUFFMAN_ONLY, constants.Z_RLE, constants.Z_FILTERED]
const deflate = (data) =>
  Buffer.from(
    deflateRawSync(data, {
      level: rng.integer(0, 9),
      strategy: strategies[rng.integer(0, 4)],
      memLevel: 1 + rng.integer(0, 8),
      windowBits: 9 + rng.integer(0, 6),
    }),
  )

// Declared sizes: exact, off by one, off by a little, zero, or well below.
const declaredAround = (size) => {
  const roll = rng.random()
  if (roll < 0.45) return size
  if (roll < 0.6) return Math.max(0, size - 1)
  if (roll < 0.7) return size + 1
  if (roll < 0.8) return Math.max(0, size + rng.pick([-2, 2, -10, 10, -100, 100]))
  if (roll < 0.9) return rng.random() < 0.5 ? 0 : 1
  return rng.integer(0, Math.max(0, size - 1))
}

const flipBits = (raw, flips, bias) => {
  const copy = Buffer.from(raw)
  for (let flip = 0; flip < flips; flip += 1) {
    if (copy.length === 0) break
    const at = rng.random() < bias ? rng.integer(0, Math.min(copy.length, 48) - 1) : rng.integer(0, copy.length - 1)
    copy[at] ^= 1 << rng.integer(0, 7)
  }
  return copy
}

const SIZES = [16383, 16384, 16385, 32767, 32768, 32769, 65529, 65530, 65531, 65532, 65533, 65534, 131060, 131061, 131062, 131063, 131064, 200000, 1, 2, 3, 100, 65535, 65536, 65537, 100000]

// A stored-block stream as parts: `A<n>` or `A<n>-<k>`, then one of several tails.
const storedCase = () => {
  const n = rng.random() < 0.75 ? rng.pick(SIZES) : rng.integer(0, 200000)
  const parts = []
  let output = n
  let size = n
  const cut = rng.random() < 0.3 ? rng.integer(1, Math.max(1, Math.min(n, 70000))) : 0
  parts.push(cut ? `A${n}-${cut}` : `A${n}`)
  const tail = rng.integer(0, 9)
  if (cut === 0) {
    if (tail === 0) parts.push('x010000ffff') // final empty block
    else if (tail === 1) parts.push('x07') // reserved block
    else if (tail === 2) parts.push('x010000ffff', 'xff') // end, then junk
    else if (tail === 3) parts.push('x010000ffff', 'x00')
    else if (tail === 4) parts.push('x010000ffff', `A${rng.integer(1, 70000)}`) // end, then junk stored blocks
    else if (tail === 5) parts.push('x0100') // cut inside the final header
    else if (tail === 6) parts.push('x010000ff') // cut inside the final header
    else if (tail === 7) parts.push('x01000100feff41') // final block of one 'A'
    else if (tail === 8) parts.push('x010000ffff', 'x07')
    // tail 9: nothing appended, the stream is truncated
  }
  if (tail === 7 && cut === 0) output += 1
  return { parts, output, kind: 'stored' }
}

// A block of literals through the fixed code (so the output is produced by decoding), then
// another block that is final and bad, or a match that reaches too far.
const decodedCase = () => {
  const total = rng.pick([16383, 16384, 16385, 32767, 32768, 32769, 100, 16382, 16386, 32766, 32770])
  const out = new BitWriter()
  blockHeader(out, false, 1)
  writeFixedLiteral(out, 0x41)
  let remaining = total - 1
  while (remaining >= 3) {
    let length = remaining <= 258 ? remaining : 258
    if (remaining - length > 0 && remaining - length < 3) length -= 3
    writeFixedMatch(out, length, 1)
    remaining -= length
  }
  for (let index = 0; index < remaining; index += 1) writeFixedLiteral(out, 0x42)
  writeFixedEnd(out)
  let output = total
  const tail = rng.integer(0, 6)
  if (tail === 0) {
    blockHeader(out, true, 3) // reserved block type
  } else if (tail === 1) {
    blockHeader(out, true, 0) // stored block whose NLEN is wrong
    out.align()
    out.write(2, 8)
    out.write(0, 8)
    out.write(0, 8)
    out.write(0, 8)
  } else if (tail === 2) {
    blockHeader(out, true, 1) // a match reaching further back than the output
    writeFixedMatch(out, 3, 32768)
  } else if (tail === 3) {
    blockHeader(out, true, 1) // a valid match, so the stream is good
    const length = rng.integer(3, 258)
    writeFixedMatch(out, length, Math.min(total, 32768))
    writeFixedEnd(out)
    output += length
  } else if (tail === 4) {
    blockHeader(out, true, 2) // dynamic header, cut after HLIT/HDIST/HCLEN
    out.write(rng.integer(0, 31), 5)
    out.write(rng.integer(0, 31), 5)
    out.write(rng.integer(0, 15), 4)
  } else if (tail === 5) {
    blockHeader(out, true, 1) // one literal, then nothing
    writeFixedLiteral(out, 0x43)
    output += 1
  }
  return { parts: [b(out.toBytes())], output, kind: 'decoded' }
}

const tableCase = () => {
  const roll = rng.random()
  const options = roll < 0.35 ? {} : roll < 0.5 ? { damage: 'drop-code' } : roll < 0.6 ? { damage: 'add-code' } : roll < 0.68 ? { damage: 'drop-end' } : roll < 0.76 ? { damage: 'too-far' } : roll < 0.86 ? { encoding: 'direct' } : roll < 0.93 ? { spread: 4 } : { noEnd: true, spread: 12 }
  const { raw, output } = randomDynamic(rng, options)
  return { parts: [b(raw)], output, kind: 'table' }
}

const one = (index) => {
  const roll = rng.random()
  let item
  if (roll < 0.18) {
    const data = payload()
    item = { parts: [b(deflate(data))], output: data.length, kind: 'intact' }
    return { ...item, declared: item.output }
  }
  if (roll < 0.32) {
    const data = payload()
    item = { parts: [b(deflate(data))], output: data.length, kind: 'declared' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.42) {
    const data = payload()
    const raw = deflate(data)
    item = { parts: [b(raw.subarray(0, rng.integer(0, raw.length)))], output: data.length, kind: 'truncate' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.5) {
    const data = payload()
    const raw = deflate(data)
    let parts
    if (rng.random() < 0.5) parts = [b(Buffer.concat([raw, Buffer.from(Array.from({ length: rng.integer(1, 80) }, () => rng.integer(0, 255)))]))]
    else if (rng.random() < 0.6) parts = [b(Buffer.concat([raw, Buffer.alloc(rng.integer(1, 200), rng.pick([0, 0xff, 0x41]))]))]
    else parts = [b(raw), `A${rng.integer(1, 131062)}`] // junk as stored blocks of 'A'
    item = { parts, output: data.length, kind: 'tail' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.64) {
    const data = payload()
    const raw = deflate(data)
    item = { parts: [b(flipBits(raw, rng.integer(1, 3), 0.7))], output: data.length, kind: 'flip' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.7) {
    const data = payload()
    const raw = deflate(data)
    const other = deflate(payload())
    const cut = rng.integer(0, raw.length)
    item = { parts: [b(Buffer.concat([raw.subarray(0, cut), other.subarray(rng.integer(0, other.length))]))], output: data.length, kind: 'splice' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.82) {
    item = tableCase()
    return { ...item, declared: rng.random() < 0.4 ? item.output : declaredAround(item.output) }
  }
  if (roll < 0.86) {
    const data = payload()
    const raw = deflate(data)
    const copy = Buffer.from(raw)
    copy.fill(0, rng.integer(0, copy.length))
    item = { parts: [b(copy)], output: data.length, kind: 'zero' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.92) {
    const data = payload()
    const raw = deflate(data)
    const copy = Buffer.from(raw)
    for (let index = 0; index < rng.integer(1, 5); index += 1) copy[rng.integer(0, copy.length - 1)] = rng.integer(0, 255)
    item = { parts: [b(copy)], output: data.length, kind: 'bytes' }
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.98) {
    item = storedCase()
    return { ...item, declared: declaredAround(item.output) }
  }
  if (roll < 0.995) {
    item = decodedCase()
    return { ...item, declared: declaredAround(item.output) }
  }
  item = { parts: [b(Buffer.from(Array.from({ length: rng.integer(1, 300) }, () => rng.integer(0, 255))))], output: 0, kind: 'random' }
  return { ...item, declared: declaredAround(rng.integer(0, 2000)) }
}

const legacyOutcome = async (item) => {
  const zip = build([{ name: PART, method: 8, raw: item.raw, uncompressed: item.declared, crc: item.crc }])
  let reader
  try {
    reader = createZipXmlReader(zip, { format: 'docx' })
  } catch (error) {
    return `constructor:${error.code ?? error}`
  }
  try {
    const bytes = await reader.readAllowedPart(PART)
    return `ok:${bytes.length}:${crc32(bytes)}`
  } catch (error) {
    return error.code ?? String(error)
  }
}
const lines = []
const kinds = {}
const outcomes = {}
const started = Date.now()
for (let index = 0; index < count; index += 1) {
  const item = one(index)
  const rawParts = item.parts.map((part) => {
    const recipe = recipeBytes(part)
    if (recipe) return recipe
    return part.startsWith('x') ? Buffer.from(part.slice(1), 'hex') : Buffer.from(part.slice(1), 'base64')
  })
  item.raw = Buffer.concat(rawParts)
  try {
    item.crc = crc32(inflateRawSync(item.raw))
  } catch {
    item.crc = 0
  }
  item.expected = await legacyOutcome(item)
  kinds[item.kind] = (kinds[item.kind] ?? 0) + 1
  const outcome = item.expected.split(':')[0]
  outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
  lines.push(`${item.kind}#${index}|${item.declared}|${item.expected}|${item.parts.join('~')}`)
  if ((index + 1) % 10000 === 0) console.error(`${index + 1} cases, ${Math.round((Date.now() - started) / 1000)} s`)
}
writeFileSync(outPath, [`# fuzz corpus: seed ${seed}, ${count} cases`, ...lines].join('\n') + '\n')
console.log(
  JSON.stringify({ file: outPath, seed, count, outcomes, kinds, seconds: Math.round((Date.now() - started) / 1000) }),
)
