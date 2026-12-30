// Writes tests/data/json-stringify-utf16.txt: what JSON.stringify makes of every UTF-16 code
// unit, plus a sample of supplementary code points, as CRC-32 of the concatenated output per
// group of 256 inputs (the whole output would be a megabyte; a mismatch names its group).
// One line per group, in order: <inputs in the group>:<crc32 hex of JSON.stringify's UTF-8 output>
//   node tools/gen-json-stringify.mjs
import { writeFileSync } from 'node:fs'
import { crc32 } from 'node:zlib'

const groups = []
let current = []
const flush = () => {
  if (!current.length) return
  const output = Buffer.concat(current.map((text) => Buffer.from(text, 'utf8')))
  groups.push(`${current.length}:${(crc32(output) >>> 0).toString(16).padStart(8, '0')}`)
  current = []
}
for (let unit = 0; unit <= 0xffff; unit += 1) {
  current.push(JSON.stringify(String.fromCharCode(unit)))
  if (current.length === 256) flush()
}
flush()
const sample = []
for (let point = 0x10000; point <= 0x10ffff; point += 0x257) sample.push(point)
for (const point of [0x10ffff, 0x1f600, 0x1d11e, 0xe0001, 0x2f804]) sample.push(point)
for (const point of sample) {
  current.push(JSON.stringify(String.fromCodePoint(point)))
  if (current.length === 256) flush()
}
flush()
const target = new URL('../tests/data/json-stringify-utf16.txt', import.meta.url)
writeFileSync(target, groups.join('\n') + '\n')
console.log('wrote', groups.length, 'groups')
