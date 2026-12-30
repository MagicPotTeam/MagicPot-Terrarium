// The mutation catalogue and the input generator. Three layers, applied in this order so that each
// one sees the output of the previous: ZIP container (bytes), XML part (unpacked, repacked with
// correct CRC and sizes), frame (the JSON line). Every choice comes from the seeded rng.
import { createHash } from 'node:crypto'
import type { Format, Category } from './types'
import type { Rng } from './rng'
import type { Seed } from './seeds'
import {
  buildZip,
  crc32,
  entryName,
  hasNonAscii,
  parseZip,
  readEntryData,
  setEntryData,
  type ZipEntryModel,
  type ZipModel
} from './zip'
import { attributesOf, preferredSlots, scanTags, textSlots, type Tag } from './xmlscan'
import { BROKEN_KINDS, brokenStream, type BrokenKind, type BrokenStream } from './deflate'

export const PROTOCOL = 'magicpot-document-text/v1'
export const MAX_INPUT_BYTES = 8 * 1024 * 1024
export const MAX_BASE64_CHARS = 11184812

type Mutation<T> = { name: string; weight: number; apply: T }

// ---------------------------------------------------------------------------------------------
// Frame
// ---------------------------------------------------------------------------------------------

const hex = (rng: Rng, length: number): string => {
  let out = ''
  for (let index = 0; index < length; index += 1) out += '0123456789abcdef'[rng.int(16)]
  return out
}

type FrameMutation = Mutation<(rng: Rng, frame: string, format: Format) => Buffer>

const FRAME_MUTATIONS: FrameMutation[] = [
  {
    name: 'frame-jobid',
    weight: 3,
    apply: (rng, frame) =>
      Buffer.from(
        frame.replace(
          /"jobId":"[^"]*"/,
          `"jobId":"${rng.pick([hex(rng, 32), hex(rng, 31), hex(rng, 33), hex(rng, 32).toUpperCase(), 'g'.repeat(32)])}"`
        )
      )
  },
  {
    name: 'frame-format',
    weight: 2,
    apply: (rng, frame) =>
      Buffer.from(
        frame.replace(
          /"format":"[^"]*"/,
          `"format":"${rng.pick(['docm', 'DOCX', 'pdf', 'docx ', '', 'xlsx'])}"`
        )
      )
  },
  {
    name: 'frame-protocol',
    weight: 1,
    apply: (rng, frame) =>
      Buffer.from(
        frame.replace(
          /"protocol":"[^"]*"/,
          `"protocol":"${rng.pick(['magicpot-document-text/v2', 'magicpot-document-text/v1 ', '', PROTOCOL.toUpperCase()])}"`
        )
      )
  },
  {
    name: 'frame-key-order',
    weight: 2,
    apply: (rng, frame) => {
      const parsed = JSON.parse(frame) as Record<string, unknown>
      const keys = rng.shuffle(Object.keys(parsed))
      return Buffer.from(JSON.stringify(Object.fromEntries(keys.map((key) => [key, parsed[key]]))))
    }
  },
  {
    name: 'frame-whitespace',
    weight: 1,
    apply: (rng, frame) => {
      const at = frame.indexOf(rng.pick([',', '{'])) + 1
      return Buffer.from(`${frame.slice(0, at)} ${frame.slice(at)}`)
    }
  },
  {
    name: 'frame-base64',
    weight: 3,
    apply: (rng, frame) => {
      const start = frame.indexOf('"bytes":"') + 9
      const end = frame.indexOf('"', start)
      let base64 = frame.slice(start, end)
      const choice = rng.int(6)
      if (choice === 0) base64 = base64.replace(/=+$/, '')
      else if (choice === 1) base64 += '='
      else if (choice === 2) base64 = `${base64.slice(0, 20)}-${base64.slice(21)}`
      else if (choice === 3) base64 = base64.slice(0, -4)
      else if (choice === 4) base64 = `${base64.slice(0, 40)}\\u0000${base64.slice(40)}`
      else {
        const at = rng.between(0, base64.length - 1)
        const char = base64[at]
        base64 =
          base64.slice(0, at) +
          (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()) +
          base64.slice(at + 1)
      }
      return Buffer.from(`${frame.slice(0, start)}${base64}${frame.slice(end)}`)
    }
  },
  {
    name: 'frame-fields',
    weight: 2,
    apply: (rng, frame) => {
      const choice = rng.int(5)
      if (choice === 0) return Buffer.from(`${frame.slice(0, -1)},"extra":1}`)
      if (choice === 1) return Buffer.from(frame.replace(/,"format":"[^"]*"/, ''))
      if (choice === 2)
        return Buffer.from(frame.replace(/"jobId":"[^"]*",/, (job) => `${job}${job}`))
      if (choice === 3) return Buffer.from(frame.replace(/"bytes":"[^"]*"/, '"bytes":0'))
      return Buffer.from(frame.replace(/"format":"[^"]*"/, '"format":null'))
    }
  },
  {
    name: 'frame-truncate',
    weight: 2,
    apply: (rng, frame) => Buffer.from(frame.slice(0, rng.between(1, frame.length - 1)))
  },
  {
    name: 'frame-non-utf8',
    weight: 2,
    apply: (rng, frame) => {
      const bytes = Buffer.from(frame)
      const at = rng.between(frame.indexOf('"bytes":"') + 9, bytes.length - 2)
      const junk = rng.pick([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('eda080', 'hex'),
        Buffer.from([0xc0]),
        Buffer.from([0x80])
      ])
      return Buffer.concat([bytes.subarray(0, at), junk, bytes.subarray(at + junk.length)])
    }
  }
]

// ---------------------------------------------------------------------------------------------
// ZIP container
// ---------------------------------------------------------------------------------------------

type ZipMutation = Mutation<(rng: Rng, bytes: Buffer, seeds: Seed[]) => Buffer | null>

const u16At = (bytes: Buffer, offset: number, value: number): Buffer => {
  const copy = Buffer.from(bytes)
  copy.writeUInt16LE(value & 0xffff, offset)
  return copy
}
const u32At = (bytes: Buffer, offset: number, value: number): Buffer => {
  const copy = Buffer.from(bytes)
  copy.writeUInt32LE(value >>> 0, offset)
  return copy
}

const WRONG_U16 = [
  0, 1, 2, 0x8, 0x1, 0x800, 0x4, 0x40, 0x3, 0x10, 0xffff, 0x7fff, 99, 12, 20, 21, 45, 63
]
const WRONG_U32 = [0, 1, 2, 0xffffffff, 0x7fffffff, 0x80000000, 0xfffffffe, 100000, 0x1000000]

function patchHeaderField(rng: Rng, bytes: Buffer): Buffer | null {
  const model = parseZip(bytes)
  if (!model) return null
  const built = buildZip(model)
  const out = built.bytes
  const choice = rng.int(3)
  // Perturbs the value the field has now (so real size ±1 and the like do occur) ...
  const plausible = (field: number): number => {
    const choice = rng.int(3)
    if (choice === 0) return field + rng.pick([-1, 1, -2, 2, 16, 100])
    if (choice === 1) return rng.pick(WRONG_U32)
    return rng.int(0x10000) * (rng.chance(0.5) ? 1 : 0x10000)
  }
  // ... or replaces it with one of the usual wrong values.
  const current32 = (at: number): number => out.readUInt32LE(at)
  const current16 = (at: number): number => out.readUInt16LE(at)
  if (choice === 0 && built.layout.local.length) {
    const index = rng.int(built.layout.local.length)
    const offsets = {
      flags: 6,
      method: 8,
      time: 10,
      date: 12,
      crc: 14,
      csize: 18,
      usize: 22,
      nameLen: 26,
      extraLen: 28
    }
    const field = rng.pick(Object.keys(offsets)) as keyof typeof offsets
    const at = built.layout.local[index].header + offsets[field]
    if (field === 'crc' || field === 'csize' || field === 'usize') {
      return u32At(out, at, rng.chance(0.7) ? plausible(current32(at)) : rng.pick(WRONG_U32))
    }
    const value = current16(at)
    return u16At(
      out,
      at,
      rng.chance(0.7) ? value + rng.pick([-1, 1, 16, 100]) : rng.pick(WRONG_U16)
    )
  }
  if (choice === 1 && built.layout.central.length) {
    const index = rng.int(built.layout.central.length)
    const offsets = {
      versionMadeBy: 4,
      versionNeeded: 6,
      flags: 8,
      method: 10,
      crc: 16,
      csize: 20,
      usize: 24,
      nameLen: 28,
      extraLen: 30,
      commentLen: 32,
      diskStart: 34,
      internalAttr: 36,
      externalAttr: 38,
      localOffset: 42
    }
    const field = rng.pick(Object.keys(offsets)) as keyof typeof offsets
    const at = built.layout.central[index].offset + offsets[field]
    if (field === 'localOffset') return u32At(out, at, rng.pick([0, 1, 0xffffffff, out.length - 1]))
    if (field === 'crc' || field === 'csize' || field === 'usize' || field === 'externalAttr') {
      return u32At(out, at, rng.chance(0.7) ? plausible(current32(at)) : rng.pick(WRONG_U32))
    }
    if (field === 'method') return u16At(out, at, rng.pick([0, 1, 8, 9, 12, 14, 99, 0xffff]))
    const value = current16(at)
    return u16At(
      out,
      at,
      rng.chance(0.7) ? value + rng.pick([-1, 1, 16, 100]) : rng.pick(WRONG_U16)
    )
  }
  const offsets = {
    disk: 4,
    cdDisk: 6,
    count: 8,
    total: 10,
    cdSize: 12,
    cdOffset: 16,
    commentLen: 20
  }
  const field = rng.pick(Object.keys(offsets)) as keyof typeof offsets
  const at = built.layout.eocd + offsets[field]
  if (field === 'cdSize' || field === 'cdOffset')
    return u32At(
      out,
      at,
      rng.chance(0.7) ? plausible(current32(at)) : rng.pick([0, 1, 0, 0xffffffff, out.length])
    )
  const value = current16(at)
  return u16At(out, at, rng.chance(0.5) ? value + rng.pick([-1, 1, 16, 100]) : rng.pick(WRONG_U16))
}

const ZIP_MUTATIONS: ZipMutation[] = [
  {
    name: 'zip-flip-byte',
    weight: 2,
    apply: (rng, bytes) => {
      const at = rng.int(bytes.length)
      return Buffer.concat([
        bytes.subarray(0, at),
        Buffer.from([bytes[at] ^ (1 << rng.int(8))]),
        bytes.subarray(at + 1)
      ])
    }
  },
  {
    name: 'zip-truncate',
    weight: 1,
    apply: (rng, bytes) =>
      bytes.subarray(
        0,
        rng.chance(0.5) ? bytes.length - rng.between(1, 200) : rng.between(1, bytes.length - 1)
      )
  },
  {
    name: 'zip-garbage',
    weight: 1,
    apply: (rng, bytes) => {
      const junk = Buffer.from(Array.from({ length: rng.between(1, 64) }, () => rng.int(256)))
      return rng.chance(0.5) ? Buffer.concat([junk, bytes]) : Buffer.concat([bytes, junk])
    }
  },
  { name: 'zip-header-field', weight: 4, apply: patchHeaderField },
  {
    name: 'zip-duplicate-entry',
    weight: 2,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const copy = { ...rng.pick(model.entries) }
      model.entries.push(copy)
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-shuffle-entries',
    weight: 1,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model || model.entries.length < 2) return null
      model.entries = rng.shuffle(model.entries)
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-case-collision',
    weight: 2,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const source = rng.pick(model.entries)
      const name = entryName(source)
      if (!/[a-z]/i.test(name)) return null
      const flipped = name.replace(/[a-z]/gi, (char) =>
        char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()
      )
      const copy = { ...source, nameBytes: Buffer.from(flipped) }
      model.entries.push(copy)
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-path-tricks',
    weight: 3,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const entry = rng.pick(model.entries)
      const name = entryName(entry)
      const renamed = rng.pick([
        `../${name}`,
        `..\\${name}`,
        `/${name}`,
        `C:\\${name}`,
        name.replace(/\//g, '\\'),
        `${name}/../${name.split('/').pop() ?? name}`,
        name.normalize('NFD'),
        `${name} `,
        `${name}.`,
        `${name.replace(/\.xml$/, '#.xml')}`,
        `${name}%2F`,
        `${name.slice(0, name.lastIndexOf('/'))}/\u0001.xml`,
        `./${name}`
      ])
      entry.nameBytes = Buffer.from(renamed, 'utf8')
      if (hasNonAscii(renamed)) entry.flags |= 0x800
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-long-name',
    weight: 1,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const entry = rng.pick(model.entries)
      entry.nameBytes = Buffer.from(`${'a/'.repeat(rng.pick([60, 200]))}x.xml`)
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-zip64-marker',
    weight: 2,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const entry = rng.pick(model.entries)
      const choice = rng.int(3)
      if (choice === 0) {
        const extra = Buffer.alloc(20)
        extra.writeUInt16LE(0x0001, 0)
        extra.writeUInt16LE(16, 2)
        extra.writeBigUInt64LE(BigInt(entry.uncompressedSize), 4)
        extra.writeBigUInt64LE(BigInt(entry.compressedSize), 12)
        entry.centralExtra = Buffer.concat([entry.centralExtra, extra])
      } else if (choice === 1) {
        entry.compressedSize = 0xffffffff
        entry.uncompressedSize = 0xffffffff
      } else {
        entry.localOffsetOverride = 0xffffffff
      }
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-data-descriptor',
    weight: 2,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const entry = rng.pick(model.entries)
      if (rng.chance(0.5)) entry.descriptor = !entry.descriptor
      else {
        entry.flags |= 0x8
        entry.localFlags |= 0x8
      }
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-extra-field',
    weight: 2,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const entry = rng.pick(model.entries)
      const choice = rng.int(4)
      let extra: Buffer
      if (choice === 0) {
        extra = Buffer.alloc(8)
        extra.writeUInt16LE(0x1234, 0)
        extra.writeUInt16LE(4, 2)
      } else if (choice === 1) {
        const name = Buffer.from(entryName(entry), 'utf8')
        const header = Buffer.alloc(5)
        header.writeUInt16LE(0x7075, 0)
        header.writeUInt16LE(name.length + 5, 2)
        header.writeUInt8(1, 4)
        header.writeUInt32LE(crc32(entry.nameBytes), 0)
        extra = Buffer.concat([header, name])
      } else if (choice === 2) {
        extra = Buffer.alloc(4)
        extra.writeUInt16LE(0x9999, 0)
        extra.writeUInt16LE(100, 2)
      } else {
        extra = Buffer.alloc(6)
        extra.writeUInt16LE(0x0001, 0)
        extra.writeUInt16LE(2, 2)
        extra.writeUInt16LE(0, 4)
      }
      if (rng.chance(0.5)) entry.centralExtra = Buffer.concat([entry.centralExtra, extra])
      else entry.localExtra = Buffer.concat([entry.localExtra, extra])
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-drop-entry',
    weight: 2,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model || model.entries.length < 2) return null
      const important = model.entries.filter((entry) =>
        /\[Content_Types\]\.xml|_rels\/\.rels|document\.xml|workbook\.xml|presentation\.xml/.test(
          entryName(entry)
        )
      )
      const victim =
        rng.chance(0.5) && important.length ? rng.pick(important) : rng.pick(model.entries)
      model.entries = model.entries.filter((entry) => entry !== victim)
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-merge-entries',
    weight: 2,
    apply: (rng, bytes, seeds) => {
      const model = parseZip(bytes)
      if (!model) return null
      const donor = pickSeed(rng, seeds, true, model.entries[0] ? undefined : undefined)
      const donorModel = parseZip(donor.bytes)
      if (!donorModel) return null
      const names = new Set(model.entries.map(entryName))
      const fresh = donorModel.entries.filter((entry) => !names.has(entryName(entry)))
      const additions = fresh.length
        ? rng.shuffle(fresh).slice(0, rng.between(1, Math.min(3, fresh.length)))
        : [rng.pick(donorModel.entries)]
      model.entries.push(...additions.map((entry) => ({ ...entry })))
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-comment',
    weight: 1,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const choice = rng.int(3)
      if (choice === 0) model.comment = Buffer.from(`comment ${rng.int(1000)}`)
      else if (choice === 1)
        model.comment = Buffer.from(Array.from({ length: rng.between(1, 300) }, () => rng.int(256)))
      else rng.pick(model.entries).comment = Buffer.from('entry comment')
      return buildZip(model).bytes
    }
  },
  {
    name: 'zip-recompress',
    weight: 1,
    apply: (rng, bytes) => {
      const model = parseZip(bytes)
      if (!model) return null
      const entry = rng.pick(model.entries)
      try {
        setEntryData(entry, readEntryData(entry), entry.method === 8 ? 0 : 8)
      } catch {
        return null
      }
      return buildZip(model).bytes
    }
  }
]

// ----------------------------------------------------------------------------------------------
// Corrupt deflate streams (zip-deflate-*): applied to a part the old implementation really
// inflates, everything else in the container stays consistent, so the input reaches the
// decompression code instead of being refused by the container checks.
// ----------------------------------------------------------------------------------------------

type DeflateFamily = {
  name: string
  weight: number
  apply: (rng: Rng, entry: ZipEntryModel, original: Buffer) => string | null
}

/** Parts the old reader inflates (`allowedPart` of zipXmlReader.ts) with a preference for content. */
function readPartWeight(format: Format, name: string): number {
  if (name === '[Content_Types].xml' || name === '_rels/.rels') return 5
  if (format === 'docx') {
    if (name === 'word/document.xml') return 30
    if (name === 'word/_rels/document.xml.rels') return 6
    if (/^word\/(header|footer)\d+\.xml$/.test(name)) return 8
    if (/^word\/_rels\/[A-Za-z0-9._-]+\.rels$/.test(name)) return 3
  }
  if (format === 'xlsx') {
    if (/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) return 30
    if (name === 'xl/workbook.xml') return 10
    if (name === 'xl/sharedStrings.xml') return 10
    if (name === 'xl/_rels/workbook.xml.rels') return 5
    if (/^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(name)) return 3
  }
  if (format === 'pptx') {
    if (/^ppt\/slides\/slide\d+\.xml$/.test(name)) return 30
    if (name === 'ppt/presentation.xml') return 10
    if (name === 'ppt/_rels/presentation.xml.rels') return 5
    if (/^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/.test(name)) return 3
    if (/^ppt\/(slideLayouts\/slideLayout|slideMasters\/slideMaster)\d+\.xml$/.test(name)) return 3
  }
  return 0
}

const DEFLATE_FAMILIES: DeflateFamily[] = [
  {
    name: 'zip-deflate-bitflip',
    weight: 3,
    apply: (rng, entry) => {
      const flips = rng.between(1, 3)
      const head = Math.min(48, entry.data.length)
      let inHead = 0
      for (let flip = 0; flip < flips; flip += 1) {
        const at = rng.chance(0.7) ? rng.int(head) : rng.int(entry.data.length)
        if (at < head) inHead += 1
        entry.data[at] ^= 1 << rng.int(8)
      }
      return `${flips} bit${flips > 1 ? 's' : ''}, ${inHead} in first 48`
    }
  },
  {
    name: 'zip-deflate-truncate',
    weight: 3,
    apply: (rng, entry) => {
      const cut = Math.min(
        entry.data.length - 1,
        rng.pick([1, 2, 3, 4, 5, 6, 8, 12, 16, 32, Math.floor(entry.data.length / 8)])
      )
      if (cut < 1) return null
      const kept = entry.data.subarray(0, entry.data.length - cut)
      if (rng.chance(0.5)) {
        entry.data = Buffer.from(kept)
        entry.compressedSize = entry.data.length
        return `cut ${cut}B, sizes follow`
      }
      // Sizes unchanged: the region must keep its length or the container gets inconsistent, so
      // the stream is followed by zeros up to the declared compressed size.
      entry.data = Buffer.concat([kept, Buffer.alloc(cut)])
      return `cut ${cut}B, sizes stale, zero-padded`
    }
  },
  {
    name: 'zip-deflate-extra-bytes',
    weight: 2,
    apply: (rng, entry) => {
      const count = rng.between(1, 8)
      const zeros = rng.chance(0.5)
      const extra = zeros
        ? Buffer.alloc(count)
        : Buffer.from(Array.from({ length: count }, () => rng.int(256)))
      entry.data = Buffer.concat([entry.data, extra])
      entry.compressedSize = entry.data.length
      return `${count}B after stream end, ${zeros ? 'zeros' : 'random'}`
    }
  },
  {
    name: 'zip-deflate-declared-size',
    weight: 2,
    apply: (rng, entry) => {
      const real = entry.uncompressedSize
      const value = rng.pick([real - 1, real - 2, real + 1, 0, Math.floor(real / 2)])
      if (value < 0 || value > 4 * 1024 * 1024) return null
      entry.uncompressedSize = value
      return `declared ${real} -> ${value}, crc unchanged`
    }
  },
  {
    name: 'zip-deflate-stream',
    weight: 5,
    apply: (rng, entry, original) => {
      const kind = rng.pick([...BROKEN_KINDS]) as BrokenKind
      const follow =
        rng.chance(0.5) &&
        kind !== 'no-final-block' &&
        !kind.startsWith('bytes-') &&
        kind !== 'overshoot-then-error'
      const stream: BrokenStream = brokenStream(kind, rng, original, follow)
      entry.data = stream.data
      entry.compressedSize = entry.data.length
      if (stream.uncompressedSize !== undefined) entry.uncompressedSize = stream.uncompressedSize
      else if (kind === 'overshoot-then-error') {
        entry.uncompressedSize = rng.pick([0, 1, Math.max(0, entry.uncompressedSize - 1)])
      }
      if (stream.crc !== undefined) entry.crc = stream.crc
      return `${kind}${follow ? ' then normal block' : ''}, declared ${entry.uncompressedSize}`
    }
  }
]

export const DEFLATE_SHARE = 0.08

function applyDeflate(
  rng: Rng,
  bytes: Buffer,
  format: Format
): { bytes: Buffer; technique: string; part: string } | null {
  const model = parseZip(bytes)
  if (!model) return null
  const candidates = model.entries
    .map((entry) => ({ entry, name: entryName(entry) }))
    .filter(({ name }) => readPartWeight(format, name) > 0)
  if (!candidates.length) return null
  const { entry } = rng.weighted(
    candidates.map((item) => [item, readPartWeight(format, item.name)] as [typeof item, number])
  )
  let original: Buffer
  try {
    original = readEntryData(entry)
  } catch {
    return null
  }
  if (entry.descriptor) entry.descriptor = false
  if (entry.method !== 8) setEntryData(entry, original, 8)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const family = rng.weighted(
      DEFLATE_FAMILIES.map((item) => [item, item.weight] as [DeflateFamily, number])
    )
    const detail = family.apply(rng, entry, original)
    if (!detail) continue
    return {
      bytes: buildZip(model).bytes,
      technique: `${family.name}(${entryName(entry)}; ${detail})`,
      part: entryName(entry)
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// XML part
// ---------------------------------------------------------------------------------------------

const CJK = '日本語の段落 中文段落 한국어 단락'
const EMOJI = '🙂 🧑‍💻 👍🏽 🇯🇵 👨‍👩‍👧‍👦 ☺︎ ™©®'
const RTL = 'مرحبا بالعالم שלום עולם ۱۲۳٤٥'
const COMBINING = 'e\u0301 a\u030a n\u0303 \u0301'
const ODD_CHARS = '\u00a0\u2003\u200b\ufeff\u2028\u2029\u007f'
const TEXT_PAYLOADS = [
  ['cjk', CJK],
  ['emoji', EMOJI],
  ['rtl', RTL],
  ['combining', COMBINING],
  ['odd-chars', ODD_CHARS],
  ['tab', '\t'],
  ['newline', '\n'],
  ['cr', '\r'],
  ['crlf', '\r\n'],
  ['escapes', '&amp; &lt; &gt; &quot; &apos; &#x1F600; &#13;'],
  ['long-49k', 'a'.repeat(49150)],
  ['long-48k-exact', 'b'.repeat(49152)],
  ['long-60k', 'c'.repeat(60000)],
  ['long-4m-plus', 'd'.repeat(4 * 1024 * 1024 + 1)],
  ['long-1024-paragraphs', ''],
  ['nothing', '']
] as Array<[string, string]>

const BYTE_PAYLOADS: Array<[string, Buffer]> = [
  ['lone-surrogate-utf8', Buffer.from('eda080', 'hex')],
  ['invalid-utf8', Buffer.from('ff fe', 'hex')],
  ['overlong', Buffer.from('c0af', 'hex')],
  ['bom-bytes', Buffer.from('efbbbf', 'hex')],
  ['nul', Buffer.from([0])],
  ['ctrl-1', Buffer.from([1])],
  ['ctrl-1f', Buffer.from([0x1f])]
]

const NUMBERS = [
  '1E3',
  '+.5',
  '0x10',
  '١٢',
  '1e400',
  '99999999999999999999',
  '-0',
  'NaN',
  'Infinity',
  '.5',
  '5.',
  '1.10',
  ' ',
  '',
  '0x',
  '1/0',
  '1,5',
  '１２',
  '44941.5',
  '1e-5',
  'TRUE',
  '#N/A',
  '−1'
]
const CELL_REFS = [
  'a1',
  'XFD1048576',
  'XFE1',
  'A0',
  '',
  'AAAA1',
  'A00000000001',
  'R1C1',
  'A1 ',
  '$A$1',
  '١',
  'ZZZ',
  'A1048577',
  'XFD0',
  'xfd1048576'
]
const ATTRIBUTE_VALUES: Record<string, string[]> = {
  'r:id': ['rId999', 'rId0', '', '../x', 'rId1 ', 'R1D1', 'rId１'],
  Id: ['rId999', '', 'rId1 ', 'id1', 'rId-1'],
  t: ['s', 'str', 'inlineStr', 'b', 'e', 'n', 'd', 'x', '', 'S'],
  s: ['-1', '0', '99999', '1E3', 'a1', ''],
  r: ['A1', 'a1', 'XFE1', 'A0', '', 'XFD1048576'],
  'xml:space': ['preserve', 'default', 'remove', '', 'Preserve'],
  Target: [
    '/abs/x.xml',
    '../up.xml',
    'a%20b.xml',
    'a\u0001.xml',
    '',
    'x.xml/',
    '\\\\server\\share',
    'HTTP://example.com/',
    'sub/../x.xml',
    '図.xml'
  ],
  TargetMode: ['External', 'internal', 'EXTERNAL', '', 'External '],
  Type: [
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/bogus',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
    '',
    'hyperlink',
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
  ],
  ContentType: [
    'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
    'text/plain',
    'a/b',
    '',
    'application/xml;',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml'
  ],
  PartName: [
    '/nope.xml',
    'word/document.xml',
    '/word/document.xml ',
    '/WORD/document.xml',
    '/word/document.xml#x',
    '',
    '/'
  ],
  sheetId: ['0', '01', '99999999999', 'x', '-1', '1.0'],
  state: ['hidden', 'veryHidden', 'x', 'HIDDEN', ''],
  name: ['', ' ', 'Sheet 1', '図', 'a\u0001'],
  id: ['-1', '0', '99999999999', 'x', ''],
  count: ['-1', '0', 'x', '1e3'],
  uniqueCount: ['-1', '0', 'x'],
  ref: ['A1:B2', 'A0', 'XFE1', 'Z', 'A1:A1', '', 'A1 B2'],
  Extension: ['bin', 'vba', 'oleobject', '', 'xm l'],
  'w:type': ['page', 'column', 'text', 'x'],
  'w:val': ['', '0', '-1', 'x']
}

type XmlContext = {
  rng: Rng
  text: string
  part: string
  format: Format
  tags: Tag[]
  slots: ReturnType<typeof textSlots>
  preferred: ReturnType<typeof textSlots>
}
type XmlOutcome = { data: string | Buffer; detail: string }
type XmlMutation = Mutation<(ctx: XmlContext) => XmlOutcome | null>

const splice = (text: string, start: number, end: number, replacement: string): string =>
  text.slice(0, start) + replacement + text.slice(end)

function randomElement(ctx: XmlContext, kinds: Tag['kind'][]): Tag | null {
  const candidates = ctx.tags.filter((tag) => kinds.includes(tag.kind))
  return candidates.length ? ctx.rng.pick(candidates) : null
}

function elementRange(text: string, tags: Tag[], tag: Tag): [number, number] | null {
  if (tag.kind === 'self') return [tag.start, tag.end]
  if (tag.kind === 'open' && tag.pair >= 0) return [tag.start, tags[tag.pair].end]
  return null
}

function pickTextSlot(ctx: XmlContext): { start: number; end: number } | null {
  const pool = ctx.preferred.length ? ctx.preferred : ctx.slots
  if (!pool.length) return null
  const slot = ctx.rng.pick(pool)
  const at = ctx.rng.chance(0.5) ? slot.start + ctx.rng.int(slot.end - slot.start) : slot.start
  return { start: at, end: at }
}

function paragraphs(count: number, text: (index: number) => string): string {
  let out = ''
  for (let index = 0; index < count; index += 1) out += text(index)
  return out
}

const XML_MUTATIONS: XmlMutation[] = [
  {
    name: 'xml-delete-element',
    weight: 3,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'self'])
      if (!tag) return null
      const range = elementRange(ctx.text, ctx.tags, tag)
      if (!range) return null
      return { data: splice(ctx.text, range[0], range[1], ''), detail: `${tag.name}@${range[0]}` }
    }
  },
  {
    name: 'xml-duplicate-element',
    weight: 3,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'self'])
      if (!tag) return null
      const range = elementRange(ctx.text, ctx.tags, tag)
      if (!range) return null
      const block = ctx.text.slice(range[0], range[1])
      return {
        data: splice(ctx.text, range[1], range[1], block),
        detail: `${tag.name}@${range[0]}`
      }
    }
  },
  {
    name: 'xml-swap-elements',
    weight: 2,
    apply: (ctx) => {
      const parents = ctx.tags.filter((tag) => tag.kind === 'open' && tag.pair >= 0)
      const parent = ctx.rng.pick(parents)
      if (!parent) return null
      const children = ctx.tags.filter(
        (tag) =>
          tag.depth === parent.depth + 1 &&
          tag.start > parent.end &&
          tag.end < ctx.tags[parent.pair].start &&
          tag.pair >= 0
      )
      if (children.length < 2) return null
      const [first, second] = ctx.rng.shuffle(children)
      const a = elementRange(ctx.text, ctx.tags, first)!
      const b = elementRange(ctx.text, ctx.tags, second)!
      const [lo, hi] = a[0] < b[0] ? [a, b] : [b, a]
      const blockLo = ctx.text.slice(lo[0], lo[1])
      const blockHi = ctx.text.slice(hi[0], hi[1])
      const text = splice(splice(ctx.text, hi[0], hi[1], blockLo), lo[0], lo[1], blockHi)
      return { data: text, detail: `${first.name}<->${second.name}` }
    }
  },
  {
    name: 'xml-rename-tag',
    weight: 3,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'close', 'self'])
      if (!tag || !tag.name) return null
      const colon = tag.name.indexOf(':')
      const prefix = colon < 0 ? '' : tag.name.slice(0, colon + 1)
      const local = colon < 0 ? tag.name : tag.name.slice(colon + 1)
      const renamed = ctx.rng.pick([
        `${prefix}${local}x`,
        local,
        `${ctx.rng.pick(['w', 'a', 'r', 'x'])}:${local}`,
        local.toUpperCase(),
        `${local}`
      ])
      const body = ctx.text.slice(tag.start, tag.end).replace(tag.name, renamed)
      if (tag.kind === 'open' && tag.pair >= 0 && ctx.rng.chance(0.5)) {
        const close = ctx.tags[tag.pair]
        const closeBody = ctx.text.slice(close.start, close.end).replace(tag.name, renamed)
        return {
          data: splice(
            splice(ctx.text, close.start, close.end, closeBody),
            tag.start,
            tag.end,
            body
          ),
          detail: `${tag.name}->${renamed} (both)`
        }
      }
      return { data: splice(ctx.text, tag.start, tag.end, body), detail: `${tag.name}->${renamed}` }
    }
  },
  {
    name: 'xml-namespace',
    weight: 2,
    apply: (ctx) => {
      const all = [...ctx.text.matchAll(/xmlns(?::[\w-]+)?="[^"]*"/g)]
      if (!all.length) return null
      const chosen = ctx.rng.pick(all)
      const strict = `http://purl.oclc.org/ooxml/${ctx.format === 'docx' ? 'wordprocessingml' : ctx.format === 'xlsx' ? 'spreadsheetml' : 'drawingml/2006/main'}`
      const replacement = ctx.rng.pick([
        strict,
        '',
        'http://example.com/',
        ' urn:foo',
        chosen[0].replace(/="([^"]*)"/, (_m, uri: string) => `="${uri}/"`),
        chosen[0].replace(/^xmlns:/, 'xmlns2:'),
        chosen[0].replace(/:([\w-]+)=/, ':$1x=')
      ])
      return {
        data: splice(
          ctx.text,
          chosen.index ?? 0,
          (chosen.index ?? 0) + chosen[0].length,
          replacement
        ),
        detail: `${chosen[0]} -> ${replacement}`
      }
    }
  },
  {
    name: 'xml-attribute-value',
    weight: 6,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'self'])
      if (!tag) return null
      const attrs = attributesOf(ctx.text, tag)
      if (!attrs.length) return null
      const attr = ctx.rng.pick(attrs)
      const known = ATTRIBUTE_VALUES[attr.name]
      const value =
        known && ctx.rng.chance(0.85)
          ? ctx.rng.pick(known)
          : ctx.rng.pick(['', 'x', '1', '0', '-1', '\u0001', '図', 'a b', 'http://x/', 'External'])
      const quote = attr.quote || '"'
      return {
        data: splice(
          ctx.text,
          attr.start,
          attr.end,
          `${attr.name}=${quote}${value.replaceAll(quote, '')}${quote}`
        ),
        detail: `${tag.name}@${attr.name}=${value}`.slice(0, 60)
      }
    }
  },
  {
    name: 'xml-attribute-name',
    weight: 2,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'self'])
      if (!tag) return null
      const attrs = attributesOf(ctx.text, tag)
      if (!attrs.length) return null
      const attr = ctx.rng.pick(attrs)
      const renamed = ctx.rng.pick([
        ...Object.keys(ATTRIBUTE_VALUES),
        `${attr.name}x`,
        'r:id',
        'id',
        '',
        'x:y'
      ])
      return {
        data: splice(ctx.text, attr.start, attr.start + attr.name.length, renamed),
        detail: `${tag.name}@${attr.name}->${renamed}`
      }
    }
  },
  {
    name: 'xml-insert-markup',
    weight: 4,
    apply: (ctx) => {
      const slot = ctx.slots.length ? ctx.rng.pick(ctx.slots) : null
      const between = ctx.tags.length ? ctx.rng.pick(ctx.tags).end : ctx.text.length
      const at = ctx.rng.chance(0.5) && slot ? slot.start : between
      const [label, markup] = ctx.rng.pick([
        ['comment', '<!-- comment -->'],
        ['comment-open', '<!-- never closed'],
        ['cdata', '<![CDATA[cdata content]]>'],
        ['cdata-open', '<![CDATA[ broken ]]'],
        ['pi', '<?processing instruction?>'],
        ['pi-xml', '<?xml version="1.0"?>'],
        ['doctype', '<!DOCTYPE a>'],
        ['doctype-internal', '<!DOCTYPE a [<!ENTITY e "x">]>'],
        ['entity', '&nbsp;'],
        ['entity-amp', '&amp;'],
        ['ref-cr', '&#13;'],
        ['ref-0', '&#0;'],
        ['ref-surrogate', '&#xD800;'],
        ['ref-range', '&#x110000;'],
        ['ref-noncharacter', '&#xFFFE;'],
        ['ref-bare', '&#xD;'],
        ['ref-decimal', '&#128512;'],
        ['ref-lt', '&#60;'],
        ['bom-char', '\ufeff'],
        ['ctrl-char', '\u0001'],
        ['ctrl-7f', '\u007f'],
        ['line-sep', '\u2028'],
        ['element', '<extra/>'],
        ['nested-text', '<w:t>inserted</w:t>'],
        ['whitespace', '\n  ']
      ] as Array<[string, string]>)
      return { data: splice(ctx.text, at, at, markup), detail: `${label}@${at}` }
    }
  },
  {
    name: 'xml-text-payload',
    weight: 6,
    apply: (ctx) => {
      const slot = pickTextSlot(ctx)
      if (!slot) return null
      const [label, text] = ctx.rng.pick(TEXT_PAYLOADS)
      let payload = text
      if (label === 'long-1024-paragraphs') {
        payload =
          ctx.format === 'docx'
            ? paragraphs(
                ctx.rng.pick([1023, 1024, 1025, 1032]),
                (index) => `<w:p><w:r><w:t>p${index}</w:t></w:r></w:p>`
              )
            : ctx.format === 'xlsx'
              ? paragraphs(
                  ctx.rng.pick([1023, 1024, 1025, 1032]),
                  (index) =>
                    `<row r="${index + 1}"><c r="A${index + 1}" t="inlineStr"><is><t>p${index}</t></is></c></row>`
                )
              : paragraphs(
                  ctx.rng.pick([1023, 1024, 1025, 1032]),
                  (index) => `<a:p><a:r><a:t>p${index}</a:t></a:r></a:p>`
                )
        const body =
          ctx.format === 'docx'
            ? /<w:body>/.exec(ctx.text)
            : ctx.format === 'xlsx'
              ? /<sheetData>/.exec(ctx.text)
              : /<a:p>/.exec(ctx.text)
        if (!body) return null
        return {
          data: splice(ctx.text, body.index + body[0].length, body.index + body[0].length, payload),
          detail: `${label}@${body.index}`
        }
      }
      return {
        data: splice(ctx.text, slot.start, slot.start, payload),
        detail: `${label}@${slot.start}`
      }
    }
  },
  {
    name: 'xml-raw-bytes',
    weight: 2,
    apply: (ctx) => {
      const slot = pickTextSlot(ctx)
      if (!slot) return null
      const [label, bytes] = ctx.rng.pick(BYTE_PAYLOADS)
      const head = Buffer.from(ctx.text.slice(0, slot.start), 'utf8')
      const tail = Buffer.from(ctx.text.slice(slot.start), 'utf8')
      return { data: Buffer.concat([head, bytes, tail]), detail: `${label}@${slot.start}` }
    }
  },
  {
    name: 'xml-deep-nesting',
    weight: 2,
    apply: (ctx) => {
      const root = ctx.tags.find((tag) => tag.kind === 'open')
      if (!root) return null
      const depth = ctx.rng.pick([40, 60, 62, 63, 64, 65, 66, 70, 100, 300])
      let open = ''
      let close = ''
      for (let level = 0; level < depth; level += 1) {
        open += `<d${level}>`
        close += `</d${level}>`
      }
      return {
        data: splice(ctx.text, root.end, root.end, `${open}${close}`),
        detail: `depth=${depth}`
      }
    }
  },
  {
    name: 'xml-many-elements',
    weight: 2,
    apply: (ctx) => {
      const root = ctx.tags.find((tag) => tag.kind === 'open')
      if (!root) return null
      const count = ctx.rng.pick([50, 1000, 50000, 99999, 100000, 100001, 110000, 300000])
      const block = '<e/>'.repeat(count)
      return { data: splice(ctx.text, root.end, root.end, block), detail: `count=${count}` }
    }
  },
  {
    name: 'xml-number-formats',
    weight: 2,
    apply: (ctx) => {
      const values = [...ctx.text.matchAll(/<v>([^<]*)<\/v>/g)]
      if (!values.length) return null
      const chosen = ctx.rng.pick(values)
      const value = ctx.rng.pick(NUMBERS)
      return {
        data: splice(ctx.text, chosen.index + 3, chosen.index + 3 + chosen[1].length, value),
        detail: `<v>=${value}`
      }
    }
  },
  {
    name: 'xml-cell-ref',
    weight: 2,
    apply: (ctx) => {
      const refs = [...ctx.text.matchAll(/\br="([^"]*)"/g)]
      if (!refs.length) return null
      const chosen = ctx.rng.pick(refs)
      const others = refs.map((match) => match[1]).filter((value) => value !== chosen[1])
      const value =
        ctx.rng.chance(0.2) && others.length ? ctx.rng.pick(others) : ctx.rng.pick(CELL_REFS)
      return {
        data: splice(ctx.text, chosen.index + 4, chosen.index + 4 + chosen[1].length, value),
        detail: `r=${value}`
      }
    }
  },
  {
    name: 'xml-shared-index',
    weight: 2,
    apply: (ctx) => {
      const cells = [...ctx.text.matchAll(/<c r="[^"]*" t="s"><v>([^<]*)<\/v>/g)]
      if (!cells.length) return null
      const chosen = ctx.rng.pick(cells)
      const value = ctx.rng.pick(['-1', '999999', '1.5', 'x', '', '0x1', '1e3', ' 1', '١'])
      return {
        data: splice(
          ctx.text,
          chosen.index + chosen[0].indexOf('<v>') + 3,
          chosen.index + chosen[0].indexOf('</v>'),
          value
        ),
        detail: `v=${value}`
      }
    }
  },
  {
    name: 'xml-relationships',
    weight: 3,
    apply: (ctx) => {
      if (!ctx.part.endsWith('.rels')) return null
      const rels = [...ctx.text.matchAll(/<Relationship [^>]*\/>/g)]
      if (!rels.length) return null
      const choice = ctx.rng.int(6)
      const chosen = ctx.rng.pick(rels)
      const start = chosen.index ?? 0
      if (choice === 0)
        return { data: splice(ctx.text, start, start + chosen[0].length, ''), detail: 'drop' }
      if (choice === 1)
        return {
          data: splice(ctx.text, start + chosen[0].length, start + chosen[0].length, chosen[0]),
          detail: 'duplicate'
        }
      if (choice === 2) {
        const id = /Id="([^"]*)"/.exec(chosen[0])?.[1]
        return {
          data: splice(
            ctx.text,
            start,
            start + chosen[0].length,
            `<Relationship Id="${id}" Type="bogus" Target="nope.xml"/>`
          ),
          detail: 'type=bogus'
        }
      }
      if (choice === 3)
        return {
          data: splice(
            ctx.text,
            start,
            start + chosen[0].length,
            `<Relationship Id="rIdX" Type="${ctx.rng.pick(['', 'hyperlink', 'http://x/y'])}"/>`
          ),
          detail: 'missing-target'
        }
      if (choice === 4)
        return {
          data: splice(
            ctx.text,
            start,
            start + chosen[0].length,
            `<Relationship Id="rIdY" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="http://example.com/" TargetMode="External"/>`
          ),
          detail: 'external-hyperlink'
        }
      return {
        data: splice(
          ctx.text,
          start + chosen[0].length,
          start + chosen[0].length,
          `<Relationship Id="${/Id="([^"]*)"/.exec(chosen[0])?.[1]}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="/absolute/image.png"/>`
        ),
        detail: 'duplicate-id-absolute-target'
      }
    }
  },
  {
    name: 'xml-content-types',
    weight: 3,
    apply: (ctx) => {
      if (!ctx.part.includes('[Content_Types]')) return null
      const overrides = [...ctx.text.matchAll(/<Override [^>]*\/>/g)]
      const defaults = [...ctx.text.matchAll(/<Default [^>]*\/>/g)]
      const choice = ctx.rng.int(6)
      if (choice === 0 && overrides.length) {
        const main =
          overrides.find((match) =>
            /document\.xml|workbook\.xml|presentation\.xml/.test(match[0])
          ) ?? ctx.rng.pick(overrides)
        return {
          data: splice(ctx.text, main.index ?? 0, (main.index ?? 0) + main[0].length, ''),
          detail: 'drop-override'
        }
      }
      if (choice === 1 && overrides.length) {
        const chosen = ctx.rng.pick(overrides)
        return {
          data: splice(
            ctx.text,
            (chosen.index ?? 0) + chosen[0].length,
            (chosen.index ?? 0) + chosen[0].length,
            chosen[0]
          ),
          detail: 'duplicate-override'
        }
      }
      if (choice === 2) {
        return {
          data: splice(
            ctx.text,
            ctx.text.length - '</Types>'.length,
            ctx.text.length - '</Types>'.length,
            `<Default Extension="${ctx.rng.pick(['bin', 'vba', 'oleobject', 'activex', 'dll'])}" ContentType="application/x"/>`
          ),
          detail: 'default-bin'
        }
      }
      if (choice === 3 && overrides.length) {
        const chosen = ctx.rng.pick(overrides)
        const macro = chosen[0].replace(
          /ContentType="[^"]*"/,
          `ContentType="${ctx.rng.pick(['application/vnd.ms-word.document.macroEnabled.main+xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml', 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml', 'application/octet-stream'])}"`
        )
        return {
          data: splice(ctx.text, chosen.index ?? 0, (chosen.index ?? 0) + chosen[0].length, macro),
          detail: 'macro-content-type'
        }
      }
      if (choice === 4 && defaults.length) {
        return {
          data: splice(
            ctx.text,
            defaults[0].index ?? 0,
            (defaults[0].index ?? 0) + defaults[0][0].length,
            ''
          ),
          detail: 'drop-default-xml'
        }
      }
      return {
        data: splice(
          ctx.text,
          ctx.text.length - '</Types>'.length,
          ctx.text.length - '</Types>'.length,
          `<Override PartName="/nope.xml" ContentType="application/xml"/><unknown/>`
        ),
        detail: 'extra-override-unknown'
      }
    }
  },
  {
    name: 'xml-whitespace',
    weight: 2,
    apply: (ctx) => {
      const choice = ctx.rng.int(4)
      if (choice === 0) return { data: ctx.text.replace(/></g, '>\n<'), detail: 'newlines-between' }
      if (choice === 1) return { data: ` \n${ctx.text}`, detail: 'leading-space' }
      if (choice === 2 && ctx.tags.length) {
        const tag = ctx.rng.pick(ctx.tags)
        return { data: splice(ctx.text, tag.end, tag.end, '\n\t'), detail: 'after-tag' }
      }
      return { data: '\ufeff' + ctx.text, detail: 'bom' }
    }
  },
  {
    name: 'xml-declaration',
    weight: 2,
    apply: (ctx) => {
      const decl = /<\?xml [^>]*\?>/.exec(ctx.text)
      if (!decl) return { data: `<?xml version="1.0"?>${ctx.text}`, detail: 'add' }
      const choice = ctx.rng.int(5)
      if (choice === 0)
        return {
          data: ctx.text.replace(decl[0], '<?xml version="1.0" encoding="ISO-8859-1"?>'),
          detail: 'latin1'
        }
      if (choice === 1)
        return {
          data: ctx.text.replace(decl[0], '<?xml version="1.0" encoding="UTF-16"?>'),
          detail: 'utf16-declared'
        }
      if (choice === 2) return { data: ctx.text.replace(decl[0], ''), detail: 'remove' }
      if (choice === 3)
        return {
          data: ctx.text.replace(
            decl[0],
            `<?xml version="1.0" encoding="UTF-8" standalone="${ctx.rng.pick(['yes', 'no', 'true'])}"?>`
          ),
          detail: 'standalone'
        }
      return { data: `${decl[0]}${ctx.text}`, detail: 'duplicate' }
    }
  },
  {
    name: 'xml-truncate',
    weight: 2,
    apply: (ctx) => ({
      data: ctx.text.slice(0, ctx.rng.between(1, ctx.text.length - 1)),
      detail: 'cut'
    })
  },
  {
    name: 'xml-duplicate-attribute',
    weight: 2,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'self'])
      if (!tag) return null
      const attrs = attributesOf(ctx.text, tag)
      if (!attrs.length) return null
      const attr = ctx.rng.pick(attrs)
      const body = attr.quote ? `${attr.name}=${attr.quote}${attr.value}${attr.quote}` : attr.name
      return {
        data: splice(ctx.text, attr.end, attr.end, ` ${body}`),
        detail: `${tag.name}@${attr.name}`
      }
    }
  },
  {
    name: 'xml-unquoted-attribute',
    weight: 1,
    apply: (ctx) => {
      const tag = randomElement(ctx, ['open', 'self'])
      if (!tag) return null
      const attrs = attributesOf(ctx.text, tag)
      const quoted = attrs.filter((attr) => attr.quote)
      if (!quoted.length) return null
      const attr = ctx.rng.pick(quoted)
      return {
        data: splice(
          ctx.text,
          attr.start,
          attr.end,
          `${attr.name}=${attr.value.replaceAll(attr.quote, '')}`
        ),
        detail: `${tag.name}@${attr.name}`
      }
    }
  },
  {
    name: 'xml-encode-part',
    weight: 1,
    apply: (ctx) => {
      const choice = ctx.rng.int(3)
      if (choice === 0)
        return {
          data: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(ctx.text, 'utf16le')]),
          detail: 'utf16le-bom'
        }
      if (choice === 1)
        return {
          data: Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from(ctx.text.replace(/encoding="[^"]*"/, 'encoding="UTF-16"'), 'utf16le')
          ]),
          detail: 'utf16le-bom-declared'
        }
      return {
        data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ctx.text, 'utf8')]),
        detail: 'utf8-bom'
      }
    }
  },
  {
    name: 'xml-drop-text',
    weight: 2,
    apply: (ctx) => {
      if (!ctx.slots.length) return null
      let text = ctx.text
      for (const slot of [...ctx.slots].reverse()) text = splice(text, slot.start, slot.end, '')
      return { data: text, detail: `${ctx.slots.length}-slots` }
    }
  },
  {
    name: 'xml-replace-text',
    weight: 3,
    apply: (ctx) => {
      const pool = ctx.preferred.length ? ctx.preferred : ctx.slots
      if (!pool.length) return null
      const slot = ctx.rng.pick(pool)
      const [label, text] = ctx.rng.pick(TEXT_PAYLOADS.slice(0, 10))
      return {
        data: splice(ctx.text, slot.start, slot.end, text),
        detail: `${label}@${slot.start}`
      }
    }
  }
]

// ---------------------------------------------------------------------------------------------
// Part selection
// ---------------------------------------------------------------------------------------------

function partWeight(format: Format, name: string): number {
  const main =
    format === 'docx'
      ? /word\/document\.xml$/
      : format === 'xlsx'
        ? /^xl\/worksheets\/sheet\d+\.xml$/
        : /^ppt\/slides\/slide\d+\.xml$/
  if (main.test(name)) return 30
  if (name === '[Content_Types].xml') return 7
  if (name === '_rels/.rels') return 6
  if (
    format === 'docx' &&
    (name === 'word/_rels/document.xml.rels' || /^word\/(header|footer)\d*\.xml$/.test(name))
  )
    return 8
  if (
    format === 'xlsx' &&
    (name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      name === 'xl/sharedStrings.xml')
  )
    return 9
  if (
    format === 'pptx' &&
    (name === 'ppt/presentation.xml' || name === 'ppt/_rels/presentation.xml.rels')
  )
    return 10
  if (/\/_rels\//.test(name)) return 4
  if (
    /notesSlide|comments|styles|theme|settings|numbering|fontTable|slideMaster|slideLayout|calcChain|sharedStrings|docProps/.test(
      name
    )
  )
    return 2
  return 3
}

function pickSeed(rng: Rng, seeds: Seed[], zipOkOnly: boolean, format?: Format): Seed {
  const pool = seeds.filter(
    (seed) => (!format || seed.format === format) && (!zipOkOnly || seed.zipOk)
  )
  return rng.weighted(pool.map((seed) => [seed, seed.weight] as [Seed, number]))
}

// ---------------------------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------------------------

export type GeneratorOptions = { seeds: Seed[]; only?: Format; overLimitKeepRate?: number }

export function jobIdFor(format: string, bytes: Buffer): string {
  return createHash('sha256').update(`${format}\u0000`).update(bytes).digest('hex').slice(0, 32)
}

/** Same bytes as serializeDocumentTextRequest for requests it accepts (checked at start-up). */
export function frameFor(format: string, bytes: Buffer, jobId = jobIdFor(format, bytes)): string {
  return JSON.stringify({
    protocol: PROTOCOL,
    jobId,
    format,
    bytes: Buffer.from(bytes).toString('base64')
  })
}

export function fileKeyFor(frame: Buffer): string {
  return createHash('sha256').update(frame).digest('hex').slice(0, 16)
}

function applyZip(rng: Rng, bytes: Buffer, seeds: Seed[]): { bytes: Buffer; technique: string } {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const mutation = rng.weighted(
      ZIP_MUTATIONS.map((item) => [item, item.weight] as [ZipMutation, number])
    )
    const out = mutation.apply(rng, bytes, seeds)
    if (out) return { bytes: out, technique: mutation.name }
  }
  return {
    bytes: ZIP_MUTATIONS[0].apply(rng, bytes, seeds) as Buffer,
    technique: ZIP_MUTATIONS[0].name
  }
}

function applyXml(
  rng: Rng,
  model: ZipModel,
  format: Format,
  seeds: Seed[],
  excludeName?: string
): string | null {
  const candidates = model.entries
    .map((entry, index) => ({ entry, index, name: entryName(entry) }))
    .filter(({ name }) => /\.(xml|rels)$/.test(name) && name !== excludeName)
  if (!candidates.length) return null
  const chosen = rng.weighted(
    candidates.map((item) => [item, partWeight(format, item.name)] as [typeof item, number])
  )
  let text: string
  try {
    const data = readEntryData(chosen.entry)
    if (data.length > 3 * 1024 * 1024) return null
    text = data.toString('utf8')
  } catch {
    return null
  }
  if (!text.includes('<')) return null
  const tags = scanTags(text)
  const ctx: XmlContext = {
    rng,
    text,
    part: chosen.name,
    format,
    tags,
    slots: textSlots(text, tags),
    preferred: preferredSlots(text, tags)
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const mutation = rng.weighted(
      XML_MUTATIONS.map((item) => [item, item.weight] as [XmlMutation, number])
    )
    const outcome = mutation.apply(ctx)
    if (!outcome) continue
    const data = Buffer.isBuffer(outcome.data) ? outcome.data : Buffer.from(outcome.data, 'utf8')
    if (data.length > 4 * 1024 * 1024) return null
    setEntryData(chosen.entry, data, rng.chance(0.5) ? 0 : 8)
    const detail = outcome.detail.replace(/[^\x20-\x7e]/g, '?').slice(0, 60)
    return `${mutation.name}(${detail})`
  }
  return null
}

const WEIGHTS = { frame: 0.05, zip: 0.26, xml: 0.69 }

function drawCategories(rng: Rng): Category[] {
  const slots = rng.weighted([
    [1, 0.45],
    [2, 0.4],
    [3, 0.15]
  ] as Array<[number, number]>)
  const frame = rng.chance(WEIGHTS.frame)
  const out: Category[] = frame ? ['frame'] : []
  for (let index = out.length; index < slots; index += 1) {
    out.push(rng.chance(WEIGHTS.zip / (WEIGHTS.zip + WEIGHTS.xml)) ? 'zip' : 'xml')
  }
  return out
}

export type Generated = {
  format: Format
  bytes: Buffer
  frame: Buffer
  jobId: string
  seedId: string
  techniques: string[]
  categories: Category[]
  overLimit: boolean
  frameMutated: boolean
}

/** One mutated input. Pure in the rng: the same rng state always gives the same bytes. */
export function generate(rng: Rng, options: GeneratorOptions): Generated {
  for (;;) {
    const seed = pickSeed(rng, options.seeds, false, options.only)
    const categories = drawCategories(rng)
    let bytes = seed.bytes
    const techniques: string[] = []
    const applied: Category[] = []
    let corruptedPart: string | undefined
    const needsModel = categories.includes('zip') || categories.includes('xml')
    if (needsModel && !seed.zipOk) continue
    // Corrupt deflate streams go first, on the intact container; a destructive ZIP mutation on
    // top would mostly hide them, so a drawn ZIP mutation gives way to the deflate one.
    if (rng.chance(DEFLATE_SHARE) && seed.zipOk) {
      const outcome = applyDeflate(rng, bytes, seed.format)
      if (outcome) {
        bytes = outcome.bytes
        techniques.push(outcome.technique)
        corruptedPart = outcome.part
        const index = categories.indexOf('zip')
        if (index >= 0) categories.splice(index, 1)
        applied.push('zip')
      }
    }
    for (const category of categories) {
      applied.push(category)
      if (category === 'zip') {
        const outcome = applyZip(rng, bytes, options.seeds)
        bytes = outcome.bytes
        techniques.push(outcome.technique)
        continue
      }
      if (category === 'xml') {
        const model = parseZip(bytes)
        if (!model) {
          techniques.push('xml-skipped(container)')
          continue
        }
        const technique = applyXml(rng, model, seed.format, options.seeds, corruptedPart)
        if (!technique) {
          techniques.push('xml-skipped(part)')
          continue
        }
        bytes = buildZip(model).bytes
        techniques.push(technique)
        continue
      }
    }
    const jobId = jobIdFor(seed.format, bytes)
    let frame: Buffer = Buffer.from(frameFor(seed.format, bytes, jobId), 'utf8')
    let frameMutated = false
    if (categories.includes('frame')) {
      if (rng.chance(0.04)) {
        // Above the input limit: random payload just over 8 MiB (kept only occasionally, see below).
        bytes = randomBytes(rng, MAX_INPUT_BYTES + 1)
        frame = Buffer.from(frameFor(seed.format, bytes, jobIdFor(seed.format, bytes)), 'utf8')
        techniques.push('frame-overlong(8MiB+1 random)')
      } else {
        const mutation = rng.weighted(
          FRAME_MUTATIONS.map((item) => [item, item.weight] as [FrameMutation, number])
        )
        frame = mutation.apply(rng, frame.toString('utf8'), seed.format)
        frameMutated = true
        techniques.push(mutation.name)
      }
    }
    const overLimit = bytes.length > MAX_INPUT_BYTES || frame.length - 64 > MAX_BASE64_CHARS
    if (overLimit && !rng.chance(options.overLimitKeepRate ?? 0.05)) continue
    return {
      format: seed.format,
      bytes,
      frame,
      jobId,
      seedId: seed.id,
      techniques,
      categories: applied,
      overLimit,
      frameMutated
    }
  }
}

function randomBytes(rng: Rng, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let index = 0; index < length; index += 1) out[index] = rng.int(256)
  return out
}
