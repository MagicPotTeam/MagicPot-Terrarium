// Shared by the generators: long runs of bytes or characters are stored as a unit and a
// count so that the data files stay small. A compressed value is `{ parts: [...] }` (arrays
// of bytes, every literal part in base64) or `{ sparts: [...] }` (strings); each part is a
// plain value or `{ unit, count }`. Values that are merely long are stored deflated:
// `{ zs: base64 }` for a string, `{ zb: base64 }` for a byte array (zlib streams, which the
// tests inflate with miniz_oxide).

import { deflateSync } from 'node:zlib'

function runLength(items, key, maxPeriod, minRun, literalUnit) {
  const keys = items.map(key)
  const parts = []
  let literal = []
  const flush = () => {
    if (!literal.length) return
    parts.push(literalUnit(literal))
    literal = []
  }
  let i = 0
  while (i < items.length) {
    let best = null
    for (let period = 1; period <= maxPeriod && i + period < items.length; period++) {
      let run = period
      while (i + run < items.length && keys[i + run] === keys[i + run - period]) run++
      if (run >= Math.max(minRun, 3 * period) && (!best || run > best.run)) best = { period, run }
    }
    if (!best) {
      literal.push(items[i])
      i++
      continue
    }
    const count = Math.floor(best.run / best.period)
    flush()
    parts.push({ unit: literalUnit(items.slice(i, i + best.period)), count })
    i += count * best.period
  }
  flush()
  return parts
}

export function compressString(value) {
  if (typeof value !== 'string' || value.length < 256) return value
  const parts = runLength(Array.from(value), (c) => c, 256, 64, (items) => items.join(''))
  if (parts.length === 1 && typeof parts[0] === 'string') return parts[0]
  return { sparts: parts }
}

export function compressBytes(input) {
  const bytes = Array.from(input)
  if (bytes.length < 256) return Buffer.from(input).toString('base64')
  const b64 = (items) => Buffer.from(items).toString('base64')
  const parts = runLength(bytes, (b) => b, 256, 64, b64)
  if (parts.length === 1 && typeof parts[0] === 'string') return parts[0]
  return { parts }
}

export const zlibBase64 = (bytes) => deflateSync(bytes).toString('base64')

export function packString(value) {
  return typeof value === 'string' && value.length > 512 ? { zs: zlibBase64(Buffer.from(value, 'utf8')) } : value
}

export function packBytes(input) {
  return input.length > 512 ? { zb: zlibBase64(input) } : Buffer.from(input).toString('base64')
}

// Every string of a structure of arrays and plain objects, packed.
export function deepPack(value) {
  if (typeof value === 'string') return packString(value)
  if (Array.isArray(value)) return value.map(deepPack)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = deepPack(item)
    return out
  }
  return value
}
