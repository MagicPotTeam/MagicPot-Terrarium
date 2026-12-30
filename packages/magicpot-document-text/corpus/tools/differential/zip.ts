// A small ZIP model for mutation: parse the central directory into entries that keep every header
// field, change what you like, rebuild. buildZip() writes what the model says (it never repairs
// anything) and returns a layout so individual header fields can still be patched by offset.
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export type ZipEntryModel = {
  nameBytes: Buffer
  flags: number
  localFlags: number
  method: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  versionMadeBy: number
  versionNeeded: number
  diskStart: number
  internalAttr: number
  externalAttr: number
  dosTime: number
  dosDate: number
  localExtra: Buffer
  centralExtra: Buffer
  comment: Buffer
  /** Raw bytes as stored in the container (still compressed when method is 8). */
  data: Buffer
  /** Writes a data descriptor after the data (and sets flag 0x8 in both headers). */
  descriptor: boolean
  /** Written into the central directory instead of the real offset. */
  localOffsetOverride?: number
}

export type ZipModel = {
  /** Bytes in front of the first local header. */
  prefix: Buffer
  entries: ZipEntryModel[]
  comment: Buffer
}

export type ZipLayout = {
  local: Array<{ header: number; data: number }>
  central: Array<{ offset: number; name: number }>
  eocd: number
}

export const EOCD_SIGNATURE = 0x06054b50
export const CENTRAL_SIGNATURE = 0x02014b50
export const LOCAL_SIGNATURE = 0x04034b50
export const DESCRIPTOR_SIGNATURE = 0x08074b50

const DOS_TIME = 0
const DOS_DATE = (40 << 9) | (1 << 5) | 1

const CRC_TABLE = new Int32Array(256).map((_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value
})

export function crc32(data: Buffer): number {
  let crc = -1
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

const u16 = (bytes: Buffer, offset: number): number => bytes.readUInt16LE(offset)
const u32 = (bytes: Buffer, offset: number): number => bytes.readUInt32LE(offset)

export function parseZip(bytes: Buffer): ZipModel | null {
  if (bytes.length < 22) return null
  let eocd = -1
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (u32(bytes, offset) !== EOCD_SIGNATURE) continue
    if (offset + 22 + u16(bytes, offset + 20) === bytes.length) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) return null
  const entryCount = u16(bytes, eocd + 10)
  const centralSize = u32(bytes, eocd + 12)
  const centralOffset = u32(bytes, eocd + 16)
  if (entryCount === 0xffff || centralOffset + centralSize > eocd) return null
  const comment = bytes.subarray(eocd + 22)
  const entries: ZipEntryModel[] = []
  const localOffsets: number[] = []
  let cursor = centralOffset
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > eocd || u32(bytes, cursor) !== CENTRAL_SIGNATURE) return null
    const nameLength = u16(bytes, cursor + 28)
    const extraLength = u16(bytes, cursor + 30)
    const commentLength = u16(bytes, cursor + 32)
    const localOffset = u32(bytes, cursor + 42)
    const payload = cursor + 46
    if (payload + nameLength + extraLength + commentLength > eocd) return null
    if (localOffset + 30 > bytes.length || u32(bytes, localOffset) !== LOCAL_SIGNATURE) return null
    const localNameLength = u16(bytes, localOffset + 26)
    const localExtraLength = u16(bytes, localOffset + 28)
    const flags = u16(bytes, cursor + 8)
    const compressedSize = u32(bytes, cursor + 20)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > bytes.length) return null
    entries.push({
      nameBytes: Buffer.from(bytes.subarray(payload, payload + nameLength)),
      flags,
      localFlags: u16(bytes, localOffset + 6),
      method: u16(bytes, cursor + 10),
      crc: u32(bytes, cursor + 16),
      compressedSize,
      uncompressedSize: u32(bytes, cursor + 24),
      versionMadeBy: u16(bytes, cursor + 4),
      versionNeeded: u16(bytes, cursor + 6),
      diskStart: u16(bytes, cursor + 34),
      internalAttr: u16(bytes, cursor + 36),
      externalAttr: u32(bytes, cursor + 38),
      dosTime: u16(bytes, cursor + 12),
      dosDate: u16(bytes, cursor + 14),
      localExtra: Buffer.from(bytes.subarray(localOffset + 30 + localNameLength, dataStart)),
      centralExtra: Buffer.from(
        bytes.subarray(payload + nameLength, payload + nameLength + extraLength)
      ),
      comment: Buffer.from(
        bytes.subarray(
          payload + nameLength + extraLength,
          payload + nameLength + extraLength + commentLength
        )
      ),
      data: Buffer.from(bytes.subarray(dataStart, dataStart + compressedSize)),
      descriptor: (flags & 0x8) !== 0
    })
    cursor = payload + nameLength + extraLength + commentLength
    localOffsets.push(localOffset)
  }
  if (cursor !== centralOffset + centralSize) return null
  const firstHeader = localOffsets.length ? Math.min(...localOffsets) : 0
  return {
    prefix: Buffer.from(bytes.subarray(0, firstHeader)),
    entries,
    comment: Buffer.from(comment)
  }
}

export function buildZip(model: ZipModel): { bytes: Buffer; layout: ZipLayout } {
  const chunks: Buffer[] = []
  const layout: ZipLayout = { local: [], central: [], eocd: 0 }
  let length = model.prefix.length
  chunks.push(model.prefix)
  const offsets: number[] = []
  for (const entry of model.entries) {
    const flags = entry.localFlags | (entry.descriptor ? 0x8 : 0)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(LOCAL_SIGNATURE, 0)
    header.writeUInt16LE(entry.versionNeeded, 4)
    header.writeUInt16LE(flags, 6)
    header.writeUInt16LE(entry.method, 8)
    header.writeUInt16LE(entry.dosTime, 10)
    header.writeUInt16LE(entry.dosDate, 12)
    header.writeUInt32LE(entry.descriptor ? 0 : entry.crc, 14)
    header.writeUInt32LE(entry.descriptor ? 0 : entry.compressedSize, 18)
    header.writeUInt32LE(entry.descriptor ? 0 : entry.uncompressedSize, 22)
    header.writeUInt16LE(entry.nameBytes.length, 26)
    header.writeUInt16LE(entry.localExtra.length, 28)
    offsets.push(length)
    layout.local.push({
      header: length,
      data: length + 30 + entry.nameBytes.length + entry.localExtra.length
    })
    chunks.push(header, entry.nameBytes, entry.localExtra, entry.data)
    length += header.length + entry.nameBytes.length + entry.localExtra.length + entry.data.length
    if (entry.descriptor) {
      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(DESCRIPTOR_SIGNATURE, 0)
      descriptor.writeUInt32LE(entry.crc, 4)
      descriptor.writeUInt32LE(entry.compressedSize, 8)
      descriptor.writeUInt32LE(entry.uncompressedSize, 12)
      chunks.push(descriptor)
      length += 16
    }
  }
  const centralOffset = length
  for (const [index, entry] of model.entries.entries()) {
    const header = Buffer.alloc(46)
    header.writeUInt32LE(CENTRAL_SIGNATURE, 0)
    header.writeUInt16LE(entry.versionMadeBy, 4)
    header.writeUInt16LE(entry.versionNeeded, 6)
    header.writeUInt16LE(entry.flags | (entry.descriptor ? 0x8 : 0), 8)
    header.writeUInt16LE(entry.method, 10)
    header.writeUInt16LE(entry.dosTime, 12)
    header.writeUInt16LE(entry.dosDate, 14)
    header.writeUInt32LE(entry.crc, 16)
    header.writeUInt32LE(entry.compressedSize, 20)
    header.writeUInt32LE(entry.uncompressedSize, 24)
    header.writeUInt16LE(entry.nameBytes.length, 28)
    header.writeUInt16LE(entry.centralExtra.length, 30)
    header.writeUInt16LE(entry.comment.length, 32)
    header.writeUInt16LE(entry.diskStart, 34)
    header.writeUInt16LE(entry.internalAttr, 36)
    header.writeUInt32LE(entry.externalAttr, 38)
    header.writeUInt32LE(entry.localOffsetOverride ?? offsets[index], 42)
    layout.central.push({ offset: length, name: length + 46 })
    chunks.push(header, entry.nameBytes, entry.centralExtra, entry.comment)
    length +=
      header.length + entry.nameBytes.length + entry.centralExtra.length + entry.comment.length
  }
  layout.eocd = length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0)
  eocd.writeUInt16LE(model.entries.length, 8)
  eocd.writeUInt16LE(model.entries.length, 10)
  eocd.writeUInt32LE(length - centralOffset, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(model.comment.length, 20)
  chunks.push(eocd, model.comment)
  return { bytes: Buffer.concat(chunks), layout }
}

export function entryName(entry: ZipEntryModel): string {
  return entry.nameBytes.toString('utf8')
}

/** Uncompressed content of an entry (throws for methods other than STORE and DEFLATE). */
export function readEntryData(entry: ZipEntryModel): Buffer {
  if (entry.method === 0) return entry.data
  if (entry.method === 8) return inflateRawSync(entry.data)
  throw new Error(`unsupported compression method ${entry.method}`)
}

/** Replaces the content with correct CRC and sizes, STORED or DEFLATE. */
export function setEntryData(entry: ZipEntryModel, data: Buffer, method: 0 | 8): void {
  entry.method = method
  entry.data = method === 8 ? deflateRawSync(data, { level: 6 }) : data
  entry.crc = crc32(data)
  entry.compressedSize = entry.data.length
  entry.uncompressedSize = data.length
}

export function hasNonAscii(text: string): boolean {
  for (const char of text) if (char.charCodeAt(0) > 0x7f) return true
  return false
}

export function makeEntry(name: string, data: Buffer, method: 0 | 8 = 8): ZipEntryModel {
  const entry: ZipEntryModel = {
    nameBytes: Buffer.from(name, 'utf8'),
    flags: hasNonAscii(name) ? 0x800 : 0,
    localFlags: 0,
    method: 0,
    crc: 0,
    compressedSize: 0,
    uncompressedSize: 0,
    versionMadeBy: 20,
    versionNeeded: 20,
    diskStart: 0,
    internalAttr: 0,
    externalAttr: 0,
    dosTime: DOS_TIME,
    dosDate: DOS_DATE,
    localExtra: Buffer.alloc(0),
    centralExtra: Buffer.alloc(0),
    comment: Buffer.alloc(0),
    data: Buffer.alloc(0),
    descriptor: false
  }
  entry.localFlags = entry.flags
  setEntryData(entry, data, method)
  return entry
}

export function pack(entries: ZipEntryModel[]): Buffer {
  return buildZip({ prefix: Buffer.alloc(0), entries, comment: Buffer.alloc(0) }).bytes
}
