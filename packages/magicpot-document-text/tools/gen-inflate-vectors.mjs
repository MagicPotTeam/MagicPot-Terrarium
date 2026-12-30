// Writes tests/data/inflate-vectors.txt and tests/data/inflate-random.txt: raw DEFLATE
// streams and what the LEGACY reader makes of them, for tests/inflate.rs to replay through
// the Rust ZIP reader. Every stream is wrapped in a package with the single DEFLATE entry
// `word/document.xml`, read with `createZipXmlReader` + `readAllowedPart` from the app
// sources (read only), and the outcome is recorded. Each line:
//   <name>|<declared output size>|<expected>|<stream>
// expected is `ok:<length>:<crc32>` (what the legacy reader returned), `INVALID` or `LIMIT`.
// The stream is a sum of parts joined by `~`: `A<n>` (stored blocks of n bytes of 'A', none final),
// `A<n>-<k>` (the same with the last k bytes cut off), `x<hex>` and `b<base64>`.
//
//   node --import ./packages/magicpot-document-text/tools/ts-loader.mjs \
//     packages/magicpot-document-text/tools/gen-inflate-vectors.mjs
import { crc32, inflateRawSync, deflateRawSync, constants } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createZipXmlReader } from '../../app/src/main/agentLocalFiles/documents/zipXmlReader.ts'
import { build } from './zip-builder.mjs'
import {
  BitWriter,
  blockHeader,
  canonicalCodes,
  concat,
  encodeCodeLengths,
  equalLengths,
  fixedCode,
  lengthCode,
  makeRandom,
  randomDynamic,
  recipeBytes,
  storedData,
  writeDynamicHeader,
  writeEnd,
  writeFixedDistCode,
  writeFixedEnd,
  writeFixedLengthCode,
  writeFixedLiteral,
  writeFixedMatch,
  writeLiteral,
  writeMatch,
  writeMatchBits,
} from './inflate-streams.mjs'

const PART = 'word/document.xml'
const hexBytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16))
const bytesHex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const toBytes = (value) => (value instanceof Uint8Array ? value : Uint8Array.from(value))
const x = (bytes) => `x${bytesHex(toBytes(bytes))}`
const b = (bytes) => `b${Buffer.from(toBytes(bytes)).toString('base64')}`

export const expandParts = (parts) =>
  concat(
    ...parts.map((part) => {
      const recipe = recipeBytes(part)
      if (recipe) return recipe
      if (part.startsWith('x')) return hexBytes(part.slice(1))
      if (part.startsWith('b')) return new Uint8Array(Buffer.from(part.slice(1), 'base64'))
      throw new Error(`unknown stream part ${part}`)
    }),
  )

const cases = []
// `stream` is an array of parts (see the header) or plain bytes (written as hex).
// `crc` is the CRC the package records for the entry: that of the real output unless given,
// which lets a case pass the legacy reader's `end` checks by every measure but one.
const add = (name, stream, declared, crc) => {
  const parts = Array.isArray(stream) && typeof stream[0] === 'string' ? stream : [x(stream)]
  cases.push({ name, parts, raw: expandParts(parts), declared, crc })
}
const FINAL_EMPTY = 'x010000ffff' // a final stored block of length 0

// -------------------------------------------------------------------------------------------------
// Hand-written edge cases.
// -------------------------------------------------------------------------------------------------
const AB = [0x41, 0x42]
const storedAB = (final) => [final ? 1 : 0, 2, 0, 0xfd, 0xff, ...AB]
for (const declared of [0, 1, 2, 3]) add(`ab-then-reserved-block-declared-${declared}`, [...storedAB(false), 0x07], declared)
for (const declared of [0, 1, 2, 3]) add(`ab-final-declared-${declared}`, storedAB(true), declared)
for (const declared of [0, 1, 2, 3]) add(`ab-truncated-declared-${declared}`, storedAB(false), declared)
for (const length of [20000, 70000, 200000]) {
  for (const declared of [1, 16383, 16384, 16385, length - 1, length, length + 1]) {
    add(`a${length}-then-reserved-block-declared-${declared}`, [`A${length}`, 'x07'], declared)
    add(`a${length}-truncated-declared-${declared}`, [`A${length}`], declared)
    add(`a${length}-final-empty-declared-${declared}`, [`A${length}`, FINAL_EMPTY], declared)
  }
}
const lone = [0x05, 0x80, 0x81, 0x08, 0x00, 0x00, 0x00, 0x80, 0xfc, 0xad, 0x0f]
add('lone-end-of-block-length-2-declared-0', lone, 0)
add('ab-then-lone-end-of-block-declared-2', [...storedAB(false), ...lone], 2)

// -------------------------------------------------------------------------------------------------
// Every error zlib reports, at least twice, hand-built bit by bit.
// -------------------------------------------------------------------------------------------------
// invalid block type
add('reserved-block-final', [0x07], 0)
add('reserved-block-after-fixed', (() => {
  const out = new BitWriter()
  blockHeader(out, false, 1)
  writeFixedEnd(out)
  out.align()
  out.write(7, 3)
  return out.toBytes()
})(), 0)
add('reserved-block-after-empty-stored', [0x00, 0x00, 0x00, 0xff, 0xff, 0x07], 0)
// invalid stored block lengths
add('stored-nlen-zero', [0x01, 0x02, 0x00, 0x00, 0x00, 0x41, 0x42], 2)
add('stored-nlen-off-by-one', [0x01, 0x02, 0x00, 0xfc, 0xff, 0x41, 0x42], 2)
add('stored-len-zero-nlen-wrong', [0x01, 0x00, 0x00, 0xfe, 0xff], 0)
add('stored-length-across-chunks-nlen-wrong', ['A65531', 'x0100', 'x0000'], 65531)
// too many length or distance symbols (HLIT 30/31, HDIST 30/31)
const onlyEnd = () => {
  const litLens = new Array(257).fill(0)
  litLens[256] = 1
  return litLens
}
const dynamicStub = (options, encoded) => {
  const out = new BitWriter()
  const litLens = onlyEnd()
  writeDynamicHeader(out, litLens, [1], encoded, { ...options, final: true })
  writeEnd(out, { lit: canonicalCodes(litLens) })
  return out.toBytes()
}
const direct258 = () => encodeCodeLengths([...onlyEnd(), 1], 'direct')
add('hlit-30-nlen-287', dynamicStub({ hlit: 30 }, direct258()), 0)
add('hlit-31-nlen-288', dynamicStub({ hlit: 31 }, direct258()), 0)
add('hdist-30-ndist-31', dynamicStub({ hdist: 30 }, direct258()), 0)
add('hdist-31-ndist-32', dynamicStub({ hdist: 31 }, direct258()), 0)
// HLIT 30 / HDIST 30 with everything else in order: a complete code over 287 symbols (256 and
// 286 have one bit) or 31 distance symbols (0 and 30 have one bit), so that only the count
// makes the stream wrong.
add('hlit-30-complete-table', (() => {
  const out = new BitWriter()
  const litLens = [...new Array(256).fill(0), 1, ...new Array(29).fill(0), 1]
  const codes = writeDynamicHeader(out, litLens, [0], encodeCodeLengths([...litLens, 0]), { final: true })
  writeEnd(out, codes)
  return out.toBytes()
})(), 0)
add('hdist-30-complete-table', (() => {
  const out = new BitWriter()
  const litLens = onlyEnd()
  const distLens = [1, ...new Array(29).fill(0), 1]
  const codes = writeDynamicHeader(out, litLens, distLens, encodeCodeLengths([...litLens, ...distLens]), { final: true })
  writeEnd(out, codes)
  return out.toBytes()
})(), 0)
add('hdist-30-complete-table-declared-ok', (() => {
  const out = new BitWriter()
  const litLens = [...new Array(257).fill(0), 1]
  litLens[65] = 1
  litLens[256] = 2
  litLens[257] = 2
  const distLens = [1, ...new Array(29).fill(0), 1]
  const codes = writeDynamicHeader(out, litLens, distLens, encodeCodeLengths([...litLens, ...distLens]), { final: true })
  writeLiteral(out, codes, 65)
  writeMatch(out, codes, 3, 1)
  writeEnd(out, codes)
  return out.toBytes()
})(), 4, crc32(Buffer.from('AAAA')))
// invalid code lengths set: over-subscribed (two ways) and incomplete (two ways)
const clStub = (clLengths, encoded) => {
  const out = new BitWriter()
  const litLens = onlyEnd()
  writeDynamicHeader(out, litLens, [1], encoded, { clLengths, final: true, allowMissing: true })
  return out.toBytes()
}
add('code-lengths-over-subscribed', clStub([1, 0, 0, 0, 0, 0, 0, 2, 1, ...new Array(11).fill(0)], direct258()), 0)
add('code-lengths-over-subscribed-three-one-bit', clStub([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, ...new Array(9).fill(0)], direct258()), 0)
add('code-lengths-incomplete-lone-two-bit', clStub([0, 0, 0, 0, 0, 0, 0, 0, 2, ...new Array(11).fill(0)], direct258()), 0)
add('code-lengths-incomplete-one-and-two', clStub([0, 0, 0, 0, 0, 0, 0, 0, 1, 2, ...new Array(10).fill(0)], direct258()), 0)
add('code-lengths-one-bit-code', clStub([0, 0, 0, 0, 0, 0, 0, 0, 1, ...new Array(11).fill(0)], [{ symbol: 8, extra: 0, extraBits: 0 }]), 0)
// code lengths code all zero: every code length reads as one bit of value zero
add('code-lengths-all-zero-enough-input', [0x05, 0x00, 0x00, ...new Array(60).fill(0x00)], 0)
add('code-lengths-all-zero-truncated', [0x05, 0x00, 0x00, ...new Array(10).fill(0x00)], 0)
// invalid bit length repeat
const repeatStub = (encoded, symbols) => clStub(equalLengths(symbols, 19), encoded)
add('repeat-16-at-first-position', repeatStub([{ symbol: 16, extra: 0, extraBits: 2 }, ...direct258()], [16, 0, 1]), 0)
add('repeat-16-at-first-position-then-ok', repeatStub([{ symbol: 16, extra: 3, extraBits: 2 }, ...encodeCodeLengths([...new Array(254).fill(0), 1, 0, 1], 'direct')], [16, 0, 1]), 0)
// The same, but the stream is in order once the first repeat is read as three zero lengths:
// only the repeat at the first position makes it wrong.
add('repeat-16-at-first-position-then-valid', (() => {
  const out = new BitWriter()
  const litLens = [...new Array(256).fill(0), 1]
  writeDynamicHeader(out, litLens, [1], [{ symbol: 16, extra: 0, extraBits: 2 }, ...encodeCodeLengths([...new Array(253).fill(0), 1, 1], 'direct')], { clLengths: equalLengths([16, 0, 1], 19), final: true })
  out.write(0, 1) // the end-of-block code of the table that results
  return out.toBytes()
})(), 0)
add('repeat-18-overflows-table', repeatStub([...encodeCodeLengths([...new Array(256).fill(0)], 'direct'), { symbol: 1, extra: 0, extraBits: 0 }, { symbol: 18, extra: 10, extraBits: 7 }], [1, 18]), 0)
add('repeat-16-overflows-table', repeatStub([...encodeCodeLengths([...new Array(256).fill(0)], 'direct'), { symbol: 1, extra: 0, extraBits: 0 }, { symbol: 16, extra: 0, extraBits: 2 }], [1, 16]), 0)
add('repeat-17-overflows-table', repeatStub([...encodeCodeLengths([...new Array(256).fill(0)], 'direct'), { symbol: 1, extra: 0, extraBits: 0 }, { symbol: 17, extra: 0, extraBits: 3 }], [1, 17]), 0)
add('repeat-16-lands-exactly-on-table-end', repeatStub([...encodeCodeLengths([...new Array(255).fill(0)], 'direct'), { symbol: 1, extra: 0, extraBits: 0 }, { symbol: 16, extra: 0, extraBits: 2 }], [1, 16]), 0)
// missing end-of-block code with a complete literal/length code
const noEob = (tail) => {
  const out = new BitWriter()
  const litLens = new Array(257).fill(0)
  litLens[0] = 1
  litLens[1] = 1
  const codes = writeDynamicHeader(out, litLens, [1], encodeCodeLengths([...litLens, 1]), { final: true })
  tail?.(out, codes)
  return out.toBytes()
}
add('missing-end-of-block', noEob(), 0)
add('missing-end-of-block-with-literals', noEob((out, codes) => {
  writeLiteral(out, codes, 0)
  writeLiteral(out, codes, 1)
}), 2)
// invalid literal/lengths set: over-subscribed, incomplete two ways; a single one-bit code
// is accepted and decodes as the end of block for a zero bit
const lenSet = (litLens, tail, distLens = [1]) => {
  const out = new BitWriter()
  const codes = writeDynamicHeader(out, litLens, distLens, encodeCodeLengths([...litLens, ...distLens]), { final: true })
  tail?.(out, codes)
  return out.toBytes()
}
const lit = (lengths) => {
  const litLens = new Array(257).fill(0)
  for (const [symbol, length] of Object.entries(lengths)) litLens[symbol] = length
  return litLens
}
add('lengths-over-subscribed', lenSet(lit({ 0: 1, 1: 1, 256: 1 }), null), 0)
add('lengths-over-subscribed-deep', lenSet(lit({ 0: 1, 1: 2, 2: 2, 256: 2 }), null), 0)
add('lengths-incomplete-lone-two-bit', lenSet(lit({ 256: 2 }), null), 0)
add('lengths-incomplete-one-and-two', lenSet(lit({ 256: 1, 0: 2 }), null), 0)
add('lengths-single-one-bit-end', lenSet(lit({ 256: 1 }), null), 0)
add('lengths-single-one-bit-other-code', lenSet(lit({ 256: 1 }), (out) => out.write(1, 1)), 0)
// invalid distances set: over-subscribed and incomplete two ways; all zero and a single
// one-bit code are accepted and fail only when the unused code comes up
add('distances-over-subscribed', lenSet(lit({ 256: 1 }), null, [1, 1, 1]), 0)
add('distances-incomplete-lone-two-bit', lenSet(lit({ 256: 1 }), null, [2]), 0)
add('distances-incomplete-one-and-two', lenSet(lit({ 256: 1 }), null, [1, 2]), 0)
add('distances-all-zero-literals-only', lenSet(lit({ 0: 2, 1: 2, 256: 1 }), (out, codes) => {
  writeLiteral(out, codes, 0)
  writeEnd(out, codes)
}, [0]), 1)
add('distances-all-zero-match', lenSet(lit({ 0: 1, 256: 2, 257: 2 }), (out, codes) => {
  writeLiteral(out, codes, 0)
  writeMatchBits(out, codes, 3, 0, 1)
}, [0]), 4)
add('distances-single-one-bit-match-ok', lenSet(lit({ 0: 1, 256: 2, 257: 2 }), (out, codes) => {
  writeLiteral(out, codes, 0)
  writeMatch(out, codes, 3, 1)
  writeEnd(out, codes)
}, [1]), 4)
add('distances-single-one-bit-other-code', lenSet(lit({ 0: 1, 256: 2, 257: 2 }), (out, codes) => {
  writeLiteral(out, codes, 0)
  writeLiteral(out, codes, 0)
  writeLiteral(out, codes, 0)
  writeMatch(out, codes, 3, 1)
  writeEnd(out, codes)
  // the block again, this time with the distance bit that has no code
  blockHeader(out, true, 2)
  writeDynamicHeader(out, lit({ 0: 1, 256: 2, 257: 2 }), [1], encodeCodeLengths([...lit({ 0: 1, 256: 2, 257: 2 }), 1]), { final: true })
  const codes2 = { lit: canonicalCodes(lit({ 0: 1, 256: 2, 257: 2 })), dist: canonicalCodes([1]) }
  writeMatchBits(out, codes2, 3, 1, 1)
}, [1]), 4)
// invalid literal/length code and invalid distance code in the fixed tables
const fixed = (tail) => {
  const out = new BitWriter()
  blockHeader(out, true, 1)
  tail(out)
  return out.toBytes()
}
add('fixed-length-code-286', fixed((out) => writeFixedLengthCode(out, 286)), 0)
add('fixed-length-code-287-after-literal', fixed((out) => {
  writeFixedLiteral(out, 0x41)
  writeFixedLengthCode(out, 287)
}), 1)
add('fixed-length-code-286-truncated', fixed((out) => writeFixedLengthCode(out, 286)).slice(0, -1), 0)
add('fixed-distance-code-30', fixed((out) => {
  writeFixedLiteral(out, 0x41)
  writeFixedMatch(out, 3, 1)
  writeFixedLengthCode(out, 257)
  writeFixedDistCode(out, 30)
}), 6)
add('fixed-distance-code-31', fixed((out) => {
  writeFixedLiteral(out, 0x41)
  writeFixedLengthCode(out, 257)
  writeFixedDistCode(out, 31)
}), 1)
// invalid distance too far back: one past the output, at several output positions
const matchAfter = (output, distance, length = 3) => {
  const out = new BitWriter()
  blockHeader(out, true, 1)
  writeFixedMatch(out, length, distance)
  writeFixedEnd(out)
  return out.toBytes()
}
add('distance-1-at-output-0', matchAfter(0, 1), 0)
add('distance-2-at-output-1', [b(storedData([0x41], false)), b(matchAfter(1, 2))], 1)
add('distance-1-at-output-1-ok', [b(storedData([0x41], false)), b(matchAfter(1, 1))], 4)
add('distance-32768-at-output-32767', ['A32767', b(matchAfter(32767, 32768))], 32767)
add('distance-32768-at-output-32768-ok', ['A32768', b(matchAfter(32768, 32768))], 32771)
add('distance-32768-at-output-32768-length-258', ['A32768', b(matchAfter(32768, 32768, 258))], 33026)
add('distance-16385-at-output-16384', ['A16384', b(matchAfter(16384, 16385))], 16384)
add('distance-16384-at-output-16384-ok', ['A16384', b(matchAfter(16384, 16384))], 16387)
add('distance-5000-at-output-4096', ['A4096', b(matchAfter(4096, 5000))], 4096)
add('distance-5000-at-output-4096-declared-limit', ['A4096', b(matchAfter(4096, 5000))], 100)
add('distance-2-at-output-2-ok-dynamic', (() => {
  const out = new BitWriter()
  const litLens = new Array(265).fill(0)
  litLens[0] = 2
  litLens[1] = 2
  litLens[256] = 2
  litLens[264] = 2
  const codes = writeDynamicHeader(out, litLens, [1, 1], encodeCodeLengths([...litLens, 1, 1]), { final: true })
  writeLiteral(out, codes, 0)
  writeLiteral(out, codes, 1)
  writeMatch(out, codes, 10, 2)
  writeEnd(out, codes)
  return out.toBytes()
})(), 12)

// -------------------------------------------------------------------------------------------------
// Output that ends or fails exactly at the 16384 and 32768 boundaries of the output buffer.
// -------------------------------------------------------------------------------------------------
for (const size of [16383, 16384, 16385, 32767, 32768, 32769]) {
  add(`a${size}-final-declared-exact`, [`A${size}`, FINAL_EMPTY], size)
  add(`a${size}-final-declared-minus-one`, [`A${size}`, FINAL_EMPTY], size - 1)
  add(`a${size}-then-reserved-declared-100`, [`A${size}`, 'x07'], 100)
  add(`a${size}-then-reserved-declared-16384`, [`A${size}`, 'x07'], 16384)
  add(`a${size}-truncated-declared-exact`, [`A${size}`], size)
  add(`a${size}-then-lone-end-declared-exact`, [`A${size}`, 'x' + bytesHex(lone)], size)
}
// Output produced by decoding, so that the decoder goes on after the buffer is exactly full:
// `total` bytes through matches of distance 1, then one more match. A too-far match decoded
// with no space left waits for the next call, whose output is empty, so the output before
// it is a LIMIT rather than dropped.
const decodedOutputThen = (total, tail, final = true) => {
  const out = new BitWriter()
  blockHeader(out, final, 1)
  writeFixedLiteral(out, 0x41)
  let remaining = total - 1
  while (remaining >= 3) {
    let length = remaining <= 258 ? remaining : 258
    if (remaining - length > 0 && remaining - length < 3) length -= 3
    writeFixedMatch(out, length, 1)
    remaining -= length
  }
  for (let index = 0; index < remaining; index += 1) writeFixedLiteral(out, 0x42)
  if (tail) tail(out)
  else writeFixedEnd(out)
  return out.toBytes()
}
add('decoded-16384-then-too-far-match-declared-100', decodedOutputThen(16384, (out) => { writeFixedMatch(out, 3, 32768); writeFixedEnd(out) }), 100)
add('decoded-16384-then-too-far-match-declared-16384', decodedOutputThen(16384, (out) => { writeFixedMatch(out, 3, 32768); writeFixedEnd(out) }), 16384)
add('decoded-16384-then-too-far-match-declared-16385', decodedOutputThen(16384, (out) => { writeFixedMatch(out, 3, 32768); writeFixedEnd(out) }), 16385)
add('decoded-16384-then-match-ok', decodedOutputThen(16384, (out) => { writeFixedMatch(out, 3, 16384); writeFixedEnd(out) }), 16387)
// A final block, then junk: the stream ends at the block, the junk makes it INVALID unless
// the LIMIT comes first.
const junkAfter = (out) => {
  writeFixedEnd(out)
  out.align()
  out.write(7, 3)
}
add('decoded-16384-then-junk-declared-100', decodedOutputThen(16384, junkAfter), 100)
add('decoded-16384-then-junk-declared-16384', decodedOutputThen(16384, junkAfter), 16384)
add('decoded-16384-then-junk-declared-16385', decodedOutputThen(16384, junkAfter), 16385)
add('decoded-32768-then-junk-declared-16384', decodedOutputThen(32768, junkAfter), 16384)
add('decoded-32767-then-junk-declared-16384', decodedOutputThen(32767, junkAfter), 16384)
// A block that is not final, followed by the bits of a block that zlib rejects, directly
// after the end-of-block code: when the output buffer is exactly full, zlib reads those bits
// in the same call, so the output of that call is dropped with the error.
const nextBlock = (out, tail) => {
  writeFixedEnd(out)
  blockHeader(out, true, tail.type)
  tail.bits(out)
}
const NEXT_BLOCKS = [
  ['reserved-block', { type: 3, bits: () => {} }],
  ['stored-nlen-wrong', {
    type: 0,
    bits: (out) => {
      out.align()
      out.write(2, 8)
      out.write(0, 8)
      out.write(0, 8)
      out.write(0, 8)
    },
  }],
  ['hlit-31', {
    type: 2,
    bits: (out) => {
      out.write(31, 5)
      out.write(0, 5)
      out.write(0, 4)
    },
  }],
  ['too-far-match', {
    type: 1,
    bits: (out) => writeFixedMatch(out, 3, 32768),
  }],
  ['invalid-length-code', {
    type: 1,
    bits: (out) => writeFixedLengthCode(out, 286),
  }],
  ['truncated-dynamic-header', {
    type: 2,
    bits: (out) => {
      out.write(0, 5)
      out.write(0, 5)
    },
  }],
  ['fixed-literal-then-padding', {
    type: 1,
    bits: (out) => writeFixedLiteral(out, 0x41),
  }],
]
for (const [label, tail] of NEXT_BLOCKS) {
  for (const size of [16383, 16384, 16385]) {
    for (const declared of [100, 16384, 16385]) {
      add(`decoded-${size}-then-${label}-declared-${declared}`, decodedOutputThen(size, (out) => nextBlock(out, tail), false), declared)
    }
  }
  for (const size of [32767, 32768, 32769]) {
    add(`decoded-${size}-then-${label}-declared-16384`, decodedOutputThen(size, (out) => nextBlock(out, tail), false), 16384)
    add(`decoded-${size}-then-${label}-declared-${size}`, decodedOutputThen(size, (out) => nextBlock(out, tail), false), size)
  }
}

add('decoded-16384-then-truncated-match-declared-16384', decodedOutputThen(16384, (out) => writeFixedLengthCode(out, 257), false).slice(0, -1), 16384)
add('decoded-16384-then-truncated-match-declared-100', decodedOutputThen(16384, (out) => writeFixedLengthCode(out, 257), false).slice(0, -1), 100)
add('decoded-16385-declared-16384', decodedOutputThen(16385, () => {}), 16384)
add('decoded-16383-declared-16383', decodedOutputThen(16383, () => {}), 16383)
add('decoded-32768-declared-32767', decodedOutputThen(32768, () => {}), 32767)
add('decoded-32769-declared-32769', decodedOutputThen(32769, () => {}), 32769)

// -------------------------------------------------------------------------------------------------
// Compressed sizes around the 64 KiB input chunk: 65535, 65536, 65537 and 131072 bytes, with
// the stored header of the last block straddling the boundary or not.
// -------------------------------------------------------------------------------------------------
// `A<n>` takes 5 bytes per 65535-byte block, so A65530 is 65535 bytes, A131062 is 131072.
add('compressed-65535-ok', ['A65530', FINAL_EMPTY], 65530)
add('compressed-65536-ok', ['A65531', FINAL_EMPTY], 65531)
add('compressed-65537-ok', ['A65532', FINAL_EMPTY], 65532)
add('compressed-131072-ok', ['A131062', FINAL_EMPTY], 131062)
add('compressed-131073-ok', ['A131063', FINAL_EMPTY], 131063)
add('compressed-65536-truncated-one-byte', ['A65531'], 65531)
add('compressed-65536-cut-from-65537', ['A65532-1'], 65532)
add('compressed-131072-truncated-last-chunk', ['A131062-100'], 131062)
add('compressed-131073-truncated-last-chunk', ['A131063-100'], 131063)
add('compressed-131072-truncated-one-byte', ['A131062-1'], 131062)
add('compressed-131072-truncated-declared-less', ['A131062-40000'], 65530)
add('compressed-65536-then-reserved-block', ['A65531', 'x07'], 65531)
add('compressed-65537-then-reserved-block', ['A65532', 'x07'], 65531)
add('compressed-131072-then-reserved-block', ['A131062', 'x07'], 65530)
add('compressed-65537-final-declared-65533', ['A65532', FINAL_EMPTY], 65533)
add('compressed-65536-final-declared-0', ['A65531', FINAL_EMPTY], 0)
add('compressed-131072-final-declared-minus-one', ['A131062', FINAL_EMPTY], 131061)
add('compressed-65536-final-declared-minus-one', ['A65531', FINAL_EMPTY], 65530)
add('compressed-65536-final-declared-plus-one', ['A65531', FINAL_EMPTY], 65532)
// the final empty block's five header bytes split over the chunk boundary at every offset
add('chunk-boundary-inside-final-header-1', ['A65530', FINAL_EMPTY], 65530)
add('chunk-boundary-inside-final-header-2', ['A65531', FINAL_EMPTY], 65531)
add('chunk-boundary-inside-final-header-3', ['A65532', FINAL_EMPTY], 65532)
add('chunk-boundary-inside-final-header-4', ['A65533', FINAL_EMPTY], 65533)
add('chunk-boundary-inside-final-header-5', ['A65534', FINAL_EMPTY], 65534)
// a stored block whose length and data are in different chunks
add('stored-data-across-chunks', ['A65531', 'x010000ffff', 'A10', 'x01'], 65541)
add('stored-length-header-across-chunks-nlen-wrong', ['A65531', 'x0100', 'x00fe'], 65531)
add('compressed-65536-then-65536-junk', [b(storedData(AB)), 'A65536'], 2)
// A reserved block right after the data: inside the only chunk (65536 bytes) its error drops
// the output of that call; in a second chunk (65537 bytes) the first chunk's output has been
// handed over and the LIMIT comes first.
add('compressed-65536-then-reserved-block-declared-65529', ['A65530', 'x07'], 65529)
add('compressed-65536-then-reserved-block-declared-65530', ['A65530', 'x07'], 65530)
add('compressed-65537-then-reserved-block-declared-65529', ['A65531', 'x07'], 65529)
add('compressed-65537-then-reserved-block-declared-65530', ['A65531', 'x07'], 65530)
add('compressed-65537-then-reserved-block-declared-65531', ['A65531', 'x07'], 65531)
// Truncated streams whose output matches the declared size and the recorded CRC: only the
// final flush's "unexpected end of file" makes them INVALID.
const crcOfAs = (length) => crc32(Buffer.alloc(length, 0x41))
add('stored-cut-crc-ok-declared-1', ['A2-1'], 1, crcOfAs(1))
add('stored-cut-crc-ok-declared-2', ['A3-1'], 2, crcOfAs(2))
add('a70000-truncated-crc-ok-declared-69999', ['A70000-1'], 69999, crcOfAs(69999))
add('a20000-truncated-crc-ok-declared-19999', ['A20000-1'], 19999, crcOfAs(19999))
add('decoded-16384-then-truncated-match-crc-ok-declared-16384', decodedOutputThen(16384, (out) => { writeFixedLengthCode(out, 257); writeFixedEnd(out) }, false).slice(0, -1), 16384, crcOfAs(16384))
add('decoded-32768-then-truncated-match-crc-ok-declared-32768', decodedOutputThen(32768, (out) => { writeFixedLengthCode(out, 257); writeFixedEnd(out) }, false).slice(0, -1), 32768, crcOfAs(32768))

// The offset Node's output buffer carries into the next input chunk. The first 65536 bytes of
// input leave r bytes of the 16384-byte buffer unused (r = 16384 - output of the chunk mod
// 16384, nonzero); the first call of the second chunk has only r bytes of room, fills them and
// hands them to `data`, where they are counted against the declared size; the error that
// follows comes in the call after that. So a declared size below the total handed over is
// LIMIT, and one at or above it sees the error: INVALID. A decoder that gives every call the
// whole buffer meets the error in the first call of the chunk, loses that call's output and
// says INVALID throughout. Tiers of r: 5 (stored blocks only), 10 (one empty block first),
// 8195 (1638 empty blocks first), 1 and 6 (a fixed block of literals, see `L<n>`). Errors:
// a reserved block type, truncation, a stored block with a wrong NLEN, a dynamic header with
// HLIT 31, and for the literal blocks an invalid distance code.
const hlit31Bytes = (() => {
  const out = new BitWriter()
  blockHeader(out, true, 2)
  out.write(31, 5)
  out.write(0, 5)
  out.write(0, 4)
  return x(out.toBytes())
})()
const STORED_ERRORS = [
  ['reserved-block', 'x07'],
  ['nlen-wrong', 'x000002000000'],
  ['hlit-31', hlit31Bytes],
]
const LITERAL_ERRORS = [
  ['reserved-block', 'x0007'],
  ['nlen-wrong', 'x00000002000000'],
  ['hlit-31', `x00${hlit31Bytes.slice(1)}`],
  ['invalid-distance-code', 'xc5f0'],
]
const offsetCases = (parts, truncatedParts, label, pushed, room, errors) => {
  // Declared sizes: one below the output handed over before the second chunk, exactly that
  // output, inside the room of the first call of the second chunk, exactly after it, and far
  // above it.
  const sizes = [...new Set([pushed - 1, pushed, pushed + 1, pushed + room - 1, pushed + room, 69996])].filter(
    (size) => size >= 0 && (size <= pushed + 1 || size >= pushed + room - 1 || size === 69996),
  )
  for (const size of sizes) add(`offset-${label}-then-truncated-declared-${size}`, truncatedParts, size)
  for (const [name, tail] of errors) {
    for (const size of sizes) add(`offset-${label}-then-${name}-declared-${size}`, [...parts, tail], size)
  }
}
// r = 5: `A70000` is a block of 65535 bytes and one of 4465; the first chunk holds 65531
// data bytes of the first block, so 16379 bytes of the buffer are used and 5 remain.
offsetCases(['A70000'], ['A70000-10'], 'r5', 65531, 5, STORED_ERRORS)
// r = 10: one empty block (5 bytes) first, so the first chunk holds 65526 data bytes.
offsetCases(['Z1', 'A65527', 'A100'], ['Z1', 'A65527', 'A100-10'], 'r10', 65526, 10, STORED_ERRORS)
// r = 8195: 1638 empty blocks (8190 bytes) first; the first chunk holds 57341 data bytes.
offsetCases(['Z1638', 'A65535', 'A8195'], ['Z1638', 'A65535', 'A8195-10'], 'r8195', 57341, 8195, STORED_ERRORS)
// r = 1 and r = 6: a fixed block of literals fills the first chunk to its last bit; the first
// chunk decodes 65535 (resp. 65530) literals, the chunk boundary falls inside the next one.
// The literal block without an end is itself the truncated stream.
offsetCases(['L65580'], ['L65580'], 'r1', 65535, 1, LITERAL_ERRORS)
offsetCases(['Z1', 'L65575'], ['Z1', 'L65575'], 'r6', 65530, 6, LITERAL_ERRORS)
// Two chunks with the second truncated: the last chunk runs with Z_FINISH, so its output is
// dropped with the error; without that flag it would be counted and a small declared size
// would be LIMIT instead of INVALID.
// 114688 bytes are handed over before the last call of the second chunk, which drops its
// 16364: a declared size in between is INVALID only because that call runs with Z_FINISH.
for (const size of [65536, 100000, 114689, 120000, 131051, 131052, 131053]) add(`compressed-131062-truncated-declared-${size}`, ['A131062-10'], size)
add('compressed-ends-in-first-chunk-second-chunk-junk', [b(storedData(AB)), 'A65536'], 2)

// -------------------------------------------------------------------------------------------------
// Declared size one below, exact, one above, for every kind of stream.
// -------------------------------------------------------------------------------------------------
const text = new TextEncoder().encode('<w:t>Hello 世界</w:t>')
const dynamic = deflateRawSync(text, { level: 9 })
const fixedOnly = deflateRawSync(text, { level: 6, strategy: constants.Z_FIXED })
const smallStored = storedData(text)
for (const [label, raw] of [['stored', smallStored], ['fixed', fixedOnly], ['dynamic', dynamic]]) {
  add(`declared-${label}-minus-one`, [b(raw)], text.length - 1)
  add(`declared-${label}-exact`, [b(raw)], text.length)
  add(`declared-${label}-plus-one`, [b(raw)], text.length + 1)
  add(`declared-${label}-zero`, [b(raw)], 0)
}
add('declared-multichunk-minus-one', ['A70000', FINAL_EMPTY], 69999)
add('declared-multichunk-exact', ['A70000', FINAL_EMPTY], 70000)
add('declared-multichunk-plus-one', ['A70000', FINAL_EMPTY], 70001)
const emptyStream = deflateRawSync(new Uint8Array(0))
add('declared-empty-exact', [b(emptyStream)], 0)
add('declared-empty-one', [b(emptyStream)], 1)
add('stored-empty-final-exact', [x(storedData([]))], 0)
add('stored-empty-final-one', [x(storedData([]))], 1)

// -------------------------------------------------------------------------------------------------
// Trailing bytes after the end of the stream.
// -------------------------------------------------------------------------------------------------
add('trailing-one-byte', [b(storedData(AB)), 'xff'], 2)
add('trailing-zero-byte', [b(storedData(AB)), 'x00'], 2)
add('trailing-100-bytes', [b(storedData(AB)), b(new Uint8Array(100).fill(0x41))], 2)
// junk after the end of the stream, sized so that the stream plus junk is 65536 bytes (one
// chunk) or 65537 (two chunks): stored blocks of 'A' as the junk
add('trailing-junk-total-65536', [b(storedData(AB)), 'A65524'], 2)
add('trailing-junk-total-65537', [b(storedData(AB)), 'A65525'], 2)
add('trailing-junk-two-chunks', [b(storedData(AB)), 'A131062'], 2)
add('trailing-second-stream', [b(storedData(AB)), b(storedData(AB))], 2)
add('trailing-second-dynamic-stream', [b(dynamic), b(dynamic)], text.length)
add('trailing-reserved-block', [b(storedData(AB)), 'x07'], 2)
add('trailing-in-multichunk-first-chunk', ['A65531', FINAL_EMPTY, 'x07'], 65531)
add('trailing-in-multichunk-second-chunk', ['A131062', FINAL_EMPTY, 'xff'], 131062)
add('ends-exactly-at-chunk-end-trailing-byte', ['A65531', FINAL_EMPTY, 'xff'], 65531)
add('trailing-byte-then-reserved-block', [b(storedData(AB)), 'xff', 'x07'], 2)

// -------------------------------------------------------------------------------------------------
// Window extremes: length 258, distance 32768, matches crossing the window.
// -------------------------------------------------------------------------------------------------
const patternThen = (tail) => {
  const out = new BitWriter()
  blockHeader(out, true, 1)
  // 258 varying literals, then the pattern repeated by matches at distance 258
  for (let index = 0; index < 258; index += 1) writeFixedLiteral(out, (index * 7 + 0x41) & 0xff)
  tail(out)
  writeFixedEnd(out)
  return out.toBytes()
}
const repeat = (out, count) => {
  for (let index = 0; index < count; index += 1) writeFixedMatch(out, 258, 258)
}
add('window-length-258-distance-32768', [x(patternThen((out) => {
  repeat(out, 125)
  writeFixedMatch(out, 258, 32768)
}))], 258 * 127)
add('window-length-3-distance-32768', [x(patternThen((out) => {
  repeat(out, 125)
  writeFixedMatch(out, 3, 32768)
}))], 258 * 126 + 3)
add('window-length-258-distance-32767', [x(patternThen((out) => {
  repeat(out, 125)
  writeFixedMatch(out, 258, 32767)
}))], 258 * 127)
add('window-length-258-distance-32768-then-again', [x(patternThen((out) => {
  repeat(out, 125)
  writeFixedMatch(out, 258, 32768)
  writeFixedMatch(out, 258, 32768)
  writeFixedMatch(out, 258, 30000)
}))], 258 * 129 + 258)
add('window-crossing-many-matches', [x(patternThen((out) => {
  repeat(out, 140)
  writeFixedMatch(out, 258, 32768)
  writeFixedMatch(out, 200, 32768)
  writeFixedMatch(out, 58, 32768)
}))], 258 * 141 + 258)
add('window-length-258-distance-1', fixed((out) => {
  writeFixedLiteral(out, 0x41)
  writeFixedMatch(out, 258, 1)
  writeFixedEnd(out)
}), 259)
add('window-length-258-distance-2', fixed((out) => {
  writeFixedLiteral(out, 0x41)
  writeFixedLiteral(out, 0x42)
  writeFixedMatch(out, 258, 2)
  writeFixedEnd(out)
}), 260)

// -------------------------------------------------------------------------------------------------
// Stored blocks of length 0 and 65535.
// -------------------------------------------------------------------------------------------------
add('stored-65535-ok', ['A65535', FINAL_EMPTY], 65535)
add('stored-65535-truncated', ['A65535'], 65535)
add('stored-65535-declared-minus-one', ['A65535', FINAL_EMPTY], 65534)
add('stored-0-then-ab', [x(storedData([], false)), x(storedData(AB))], 2)
add('stored-ab-then-0-final', [b(storedData(AB, false)), x(storedData([]))], 2)
add('stored-0-0-final', [x(storedData([], false)), x(storedData([], false)), x(storedData([]))], 0)
add('stored-0-0-final-declared-one', [x(storedData([], false)), x(storedData([], false)), x(storedData([]))], 1)
add('stored-65535-then-1', ['A65535', 'x01000100feff42'], 65536)
add('stored-65535-then-ab-truncated', ['A65535', 'x000200'], 65535)
add('stored-65535-then-ab-then-reserved', ['A65535', 'x000200fdfd4142', 'x07'], 65537)

// -------------------------------------------------------------------------------------------------
// Blocks of every kind in sequence, and dynamic blocks with deep codes.
// -------------------------------------------------------------------------------------------------
add('stored-then-fixed-then-dynamic', (() => {
  const out = new BitWriter()
  blockHeader(out, false, 0)
  out.align()
  out.write(2, 8)
  out.write(0, 8)
  out.write(0xfd, 8)
  out.write(0xff, 8)
  out.write(0x41, 8)
  out.write(0x42, 8)
  blockHeader(out, false, 1)
  writeFixedLiteral(out, 0x43)
  writeFixedEnd(out)
  return [b(concat(out.toBytes(), deflateRawSync(new Uint8Array([0x44]), { level: 9 })))]
})(), 4)
add('fixed-then-stored-final', (() => {
  const out = new BitWriter()
  blockHeader(out, false, 1)
  writeFixedLiteral(out, 0x41)
  writeFixedEnd(out)
  return [b(concat(out.toBytes(), storedData([0x42])))]
})(), 2)
add('dynamic-then-fixed-final', [b(concat(deflateRawSync(text), (() => {
  const out = new BitWriter()
  blockHeader(out, true, 1)
  writeFixedLiteral(out, 0x41)
  writeFixedEnd(out)
  return out.toBytes()
})()))], text.length + 1)
add('fixed-empty-blocks-then-end', fixed((out) => {
  writeFixedEnd(out)
  blockHeader(out, false, 1)
  writeFixedEnd(out)
  writeFixedEnd(out)
}), 0)

for (const [index, seed] of [1, 2, 3, 4, 5, 6].entries()) {
  const { raw, output } = randomDynamic(makeRandom(seed))
  add(`deep-dynamic-${index}-exact`, [b(raw)], output)
  add(`deep-dynamic-${index}-minus-one`, [b(raw)], output - 1)
  add(`deep-dynamic-${index}-truncated`, [b(raw.slice(0, raw.length - 2))], output)
  add(`deep-dynamic-${index}-plus-one`, [b(raw)], output + 1)
}
for (const damage of ['drop-code', 'drop-end', 'add-code', 'too-far']) {
  for (const seed of [11, 12]) {
    const { raw } = randomDynamic(makeRandom(seed), { damage })
    add(`damaged-dynamic-${damage}-${seed}`, [b(raw)], 10)
  }
}

// -------------------------------------------------------------------------------------------------
// Seeded random streams: deflate of random payloads, damaged in the ways that reach the
// inflater's edges; written to the second file.
// -------------------------------------------------------------------------------------------------
const randomCases = []
const rng = makeRandom(0x5eed1234)
const payload = () => {
  const kind = rng.integer(0, 3)
  const length = rng.random() < 0.8 ? rng.integer(0, 800) : rng.integer(800, 2500)
  const bytes = new Uint8Array(length)
  if (kind === 0) return bytes
  if (kind === 1) {
    for (let index = 0; index < length; index += 1) bytes[index] = rng.integer(0, 255)
    return bytes
  }
  if (kind === 2) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz \n<>/"=:'
    for (let index = 0; index < length; index += 1) bytes[index] = alphabet.charCodeAt(rng.integer(0, alphabet.length - 1))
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
const deflate = () => Buffer.from(deflateRawSync(payload(), { level: rng.integer(0, 9), strategy: strategies[rng.integer(0, 4)], memLevel: 1 + rng.integer(0, 8), windowBits: 9 + rng.integer(0, 6) }))
const push = (name, parts, declared) => randomCases.push({ name, parts, declared })
for (let index = 0; index < 100; index += 1) {
  const data = payload()
  const raw = Buffer.from(deflateRawSync(data, { level: rng.integer(0, 9), strategy: strategies[rng.integer(0, 4)], memLevel: 1 + rng.integer(0, 8), windowBits: 9 + rng.integer(0, 6) }))
  const damage = rng.integer(0, 7)
  const declared = () => Math.max(0, data.length + rng.pick([0, 0, 0, -1, 1, -2, 2]))
  if (damage === 1) push(`random-${index}-intact`, [b(raw)], data.length)
  else if (damage === 2 && raw.length > 0) {
    const copy = Buffer.from(raw)
    const flips = rng.integer(1, 3)
    for (let flip = 0; flip < flips; flip += 1) copy[rng.random() < 0.7 ? rng.integer(0, Math.min(copy.length, 48) - 1) : rng.integer(0, copy.length - 1)] ^= 1 << rng.integer(0, 7)
    push(`random-${index}-flip${flips}`, [b(copy)], declared())
  } else if (damage === 3 && raw.length > 1) push(`random-${index}-cut`, [b(raw.subarray(0, rng.integer(0, raw.length - 1)))], declared())
  else if (damage === 4) push(`random-${index}-tail`, [b(raw), b(Buffer.from(Array.from({ length: rng.integer(1, 70) }, () => rng.integer(0, 255))))], data.length)
  else if (damage === 5 && raw.length > 1) {
    const other = deflate()
    push(`random-${index}-splice`, [b(Buffer.concat([raw.subarray(0, rng.integer(1, raw.length - 1)), other.subarray(rng.integer(0, other.length - 1))]))], data.length)
  } else if (damage === 6) push(`random-${index}-declared`, [b(raw)], Math.max(0, data.length + rng.pick([-1, 1, -100, 100, -data.length])))
  else if (damage === 7 && raw.length > 2) {
    const copy = Buffer.from(raw)
    copy.fill(0, rng.integer(0, copy.length - 1))
    push(`random-${index}-zeroed-tail`, [b(copy)], declared())
  }
  else push(`random-${index}-intact`, [b(raw)], data.length)
}
for (let index = 0; index < 30; index += 1) {
  const kind = index % 5
  const options = kind === 0 ? {} : kind === 1 ? { damage: 'drop-code' } : kind === 2 ? { damage: 'add-code' } : kind === 3 ? { encoding: 'direct' } : { spread: 4 }
  const { raw } = randomDynamic(rng, options)
  push(`random-table-${index}`, [b(raw)], rng.integer(0, 40))
}

// -------------------------------------------------------------------------------------------------
// Run the legacy reader on every case.
// -------------------------------------------------------------------------------------------------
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
for (const item of [...cases, ...randomCases]) {
  item.raw = expandParts(item.parts)
  // The CRC the legacy reader requires for an `ok`: that of the real output, when zlib can
  // produce it in one go; otherwise zero, which makes a mismatching output INVALID anyway.
  if (item.crc === undefined) {
    try {
      item.crc = crc32(inflateRawSync(item.raw))
    } catch {
      item.crc = 0
    }
  }
  item.expected = await legacyOutcome(item)
}
const line = (item) => `${item.name}|${item.declared}|${item.expected}|${item.parts.join('~')}`
const target = (name) => new URL(`../tests/data/${name}`, import.meta.url)
const header = (what) => [
  `# ${what}`,
  '# Line: name|declared output size|legacy reader outcome|stream (parts joined by ~). Outcome:',
  "# ok:<length>:<crc32>, INVALID, LIMIT or constructor:<code>. Stream parts: A<n> = stored blocks",
  "# of n bytes of 'A' (none final), A<n>-<k> = the same without the last k bytes, x = hex,",
  '# b = base64.',
  '# Generated by tools/gen-inflate-vectors.mjs; regenerate, do not edit.',
]
writeFileSync(fileURLToPath(target('inflate-vectors.txt')), [...header('Inflate vectors: hand-built streams.'), ...cases.map(line)].join('\n') + '\n')
writeFileSync(
  fileURLToPath(target('inflate-random.txt')),
  [...header('Inflate vectors: seeded random streams (seed 0x5eed1234).'), ...randomCases.map(line)].join('\n') + '\n',
)
const tally = {}
for (const item of [...cases, ...randomCases]) {
  const kind = item.expected.split(':')[0]
  tally[kind] = (tally[kind] ?? 0) + 1
}
console.log('vectors', cases.length, 'random', randomCases.length, 'outcomes', JSON.stringify(tally))
