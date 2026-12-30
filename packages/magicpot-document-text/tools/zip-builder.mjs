// A low-level ZIP builder for the reference generator: every field of every record can be
// overridden and the entry data can be raw (already compressed) bytes.
//
// build(entries, options) -> Uint8Array
//   entry: {
//     name: string, data: string | Uint8Array, method: 0 | 8 (default 0),
//     raw: Uint8Array (precompressed data, replaces data),
//     crc, uncompressed, compressed (central values; default derived),
//     flags, localFlags, localName, localCrc, localCompressed, localUncompressed,
//     localMethod, localVersion, localExtra, localSignature,
//     version, versionMadeBy, externalAttributes, diskStart, extra, comment,
//     descriptor: bool, descriptorSignature: bool (default true), descriptorCrc,
//     gapAfter: number (bytes of padding after the record, not part of any region),
//   }
//   options: { comment, disk, centralDisk, entriesOnDisk, entryCount, centralSize, centralOffset, prefix }

import { crc32, deflateRawSync } from 'node:zlib'

export const put16 = (target, offset, value) => {
  target[offset] = value & 0xff
  target[offset + 1] = (value >>> 8) & 0xff
}

export const put32 = (target, offset, value) => {
  target[offset] = value & 0xff
  target[offset + 1] = (value >>> 8) & 0xff
  target[offset + 2] = (value >>> 16) & 0xff
  target[offset + 3] = (value >>> 24) & 0xff
}

export const ascii = (value) => Uint8Array.from(value, (character) => character.charCodeAt(0))

export const get32 = (bytes, offset) => {
  const view = bytes instanceof Uint8Array ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new DataView(bytes)
  return view.getUint32(offset, true)
}

export const bytesOf = (data) => (typeof data === 'string' ? ascii(data) : data)

export const utf8 = (text) => new TextEncoder().encode(text)

export function build(entries, options = {}) {
  const local = []
  const central = []
  let localLength = 0
  for (const entry of entries) {
    const method = entry.method ?? 0
    const plain = entry.raw === undefined ? bytesOf(entry.data ?? '') : null
    const data = entry.raw ?? (method === 8 ? deflateRawSync(plain, { level: 6 }) : plain)
    const crc = entry.crc ?? (plain === null ? 0 : crc32(plain))
    const centralCompressed = entry.compressed ?? data.length
    const centralUncompressed = entry.uncompressed ?? (plain ?? data).length
    const flags = (entry.flags ?? 0) | (entry.descriptor ? 0x8 : 0)
    const localFlags = entry.localFlags ?? flags
    const utf8Flag = (entry.flags ?? 0) & 0x800
    const localName = entry.localName === undefined ? (utf8Flag ? utf8(entry.name) : ascii(entry.name)) : typeof entry.localName === 'string' ? (utf8Flag ? utf8(entry.localName) : ascii(entry.localName)) : entry.localName
    const localExtra = entry.localExtra ?? new Uint8Array()
    const header = new Uint8Array(30 + localName.length + localExtra.length)
    put32(header, 0, entry.localSignature ?? 0x04034b50)
    put16(header, 4, entry.localVersion ?? entry.version ?? 20)
    put16(header, 6, localFlags)
    put16(header, 8, entry.localMethod ?? method)
    put16(header, 10, 0)
    put16(header, 12, 0)
    put32(header, 14, entry.localCrc ?? (entry.descriptor ? 0 : crc))
    put32(header, 18, entry.localCompressed ?? (entry.descriptor ? 0 : data.length))
    put32(header, 22, entry.localUncompressed ?? (entry.descriptor ? 0 : centralUncompressed))
    put16(header, 26, localName.length)
    put16(header, 28, localExtra.length)
    header.set(localName, 30)
    header.set(localExtra, 30 + localName.length)

    let descriptor = new Uint8Array()
    if (entry.descriptor) {
      descriptor = new Uint8Array(entry.descriptorSignature === false ? 12 : 16)
      if (entry.descriptorSignature !== false) put32(descriptor, 0, 0x08074b50)
      put32(descriptor, descriptor.length - 12, entry.descriptorCrc ?? crc)
      put32(descriptor, descriptor.length - 8, data.length)
      put32(descriptor, descriptor.length - 4, centralUncompressed)
    }
    const offset = localLength
    local.push(header, data, descriptor)
    localLength += header.length + data.length + descriptor.length
    if (entry.gapAfter) {
      local.push(new Uint8Array(entry.gapAfter))
      localLength += entry.gapAfter
    }

    const centralName = entry.rawName ?? (utf8Flag ? utf8(entry.name) : ascii(entry.name))
    const centralExtra = entry.extra ?? new Uint8Array()
    const comment = entry.comment ?? new Uint8Array()
    const record = new Uint8Array(46 + centralName.length + centralExtra.length + comment.length)
    put32(record, 0, 0x02014b50)
    put16(record, 4, entry.versionMadeBy ?? 20)
    put16(record, 6, entry.version ?? 20)
    put16(record, 8, flags)
    put16(record, 10, method)
    put16(record, 12, 0)
    put16(record, 14, 0)
    put32(record, 16, crc)
    put32(record, 20, centralCompressed)
    put32(record, 24, centralUncompressed)
    put16(record, 28, centralName.length)
    put16(record, 30, centralExtra.length)
    put16(record, 32, comment.length)
    put16(record, 34, entry.diskStart ?? 0)
    put16(record, 36, 0)
    put32(record, 38, entry.externalAttributes ?? 0)
    put32(record, 42, offset)
    record.set(centralName, 46)
    record.set(centralExtra, 46 + centralName.length)
    record.set(comment, 46 + centralName.length + centralExtra.length)
    central.push(record)
  }
  const centralLength = central.reduce((total, record) => total + record.length, 0)
  const comment = options.comment ?? new Uint8Array()
  const eocd = new Uint8Array(22 + comment.length)
  put32(eocd, 0, 0x06054b50)
  put16(eocd, 4, options.disk ?? 0)
  put16(eocd, 6, options.centralDisk ?? 0)
  put16(eocd, 8, options.entriesOnDisk ?? entries.length)
  put16(eocd, 10, options.entryCount ?? entries.length)
  put32(eocd, 12, options.centralSize ?? centralLength)
  put32(eocd, 16, options.centralOffset ?? localLength)
  put16(eocd, 20, comment.length)
  eocd.set(comment, 22)
  const prefix = options.prefix ?? new Uint8Array()
  const parts = [prefix, ...local, ...central, eocd]
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let position = 0
  for (const part of parts) {
    out.set(part, position)
    position += part.length
  }
  return out
}

// Offset of the central directory as written in the end record.
export function centralOffsetOf(zip) {
  return get32(zip, zip.length - 22 + 16)
}

export function centralSizeOf(zip) {
  return get32(zip, zip.length - 22 + 12)
}

// Copy of `zip` with a function editing the bytes of the first central record.
export function patchCentral(zip, mutate) {
  const copy = Uint8Array.from(zip)
  mutate(copy.subarray(centralOffsetOf(zip)), new DataView(copy.buffer, copy.byteOffset, copy.byteLength), centralOffsetOf(zip))
  return copy
}

// Copy of `zip` with a function editing the bytes of the first local record.
export function patchLocal(zip, mutate) {
  const copy = Uint8Array.from(zip)
  mutate(copy, new DataView(copy.buffer, copy.byteOffset, copy.byteLength))
  return copy
}

export function patchEocd(zip, mutate) {
  const copy = Uint8Array.from(zip)
  const start = copy.length - 22
  mutate(copy.subarray(start), new DataView(copy.buffer, copy.byteOffset, copy.byteLength), start)
  return copy
}
