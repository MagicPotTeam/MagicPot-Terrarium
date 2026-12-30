// Runs the LEGACY ZIP reader (zipXmlReader.ts, loaded from the app sources) on a set of
// packages and records what it does, for tests/zip_reference.rs to replay through the Rust
// reader. Every case: { name, zip (base64), format, read: [parts], expect } where expect is
//   { error: <code> }                                      the constructor threw
//   { entries: [<names>], reads: { <part>: "ok:<length>:<crc32>" | <code> } }
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import { createZipXmlReader } from '../../app/src/main/agentLocalFiles/documents/zipXmlReader.ts'
import { officeFixtures } from '../../app/src/main/agentLocalFiles/documents/__fixtures__/officeFixtures.ts'
import { build, ascii, centralOffsetOf, patchCentral, patchEocd, patchLocal, put16, put32 } from './zip-builder.mjs'

const TYPES = '[Content_Types].xml'
const TYPES_BYTES = ascii('<Types/>')
const RELS = '_rels/.rels'
const entry = (name, data = '<x/>') => ({ name, data })
const deflate = (properties) => ({ ...properties, method: 8 })
const zeros = (length) => new Uint8Array(length)
const zip64Extra = Uint8Array.from([0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0])
const unicodePathExtra = Uint8Array.from([0x75, 0x70, 0x03, 0x00, 0x01, 0x61, 0x62])

const cases = []
const add = (name, zip, format = 'auto', read = []) => cases.push({ name, zip, format, read })

// --- packages the fixtures would make -------------------------------------------------------
add('minimal-docx', build([deflate(entry(TYPES, '<Types/>')), entry(RELS, '<Relationships/>'), deflate(entry('word/document.xml', '<w:document/>'))]), 'docx',
  [TYPES, RELS, 'word/document.xml', 'word/styles.xml', 'word/unknown.xml', 'word/media/image1.png', 'xl/workbook.xml'])
add('minimal-xlsx', build([deflate(entry(TYPES)), deflate(entry(RELS)), deflate(entry('xl/workbook.xml', '<workbook/>'))]), 'xlsx',
  ['xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'word/document.xml'])
add('minimal-pptx', build([deflate(entry(TYPES)), deflate(entry(RELS)), deflate(entry('ppt/presentation.xml', '<presentation/>'))]), 'pptx',
  ['ppt/presentation.xml', 'ppt/slides/slide1.xml', 'word/document.xml'])
for (const [format, zip] of Object.entries(officeFixtures())) {
  add(`office-fixtures-${format}`, zip, format, [TYPES, RELS, 'word/document.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml', 'ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide2.xml', 'ppt/_rels/presentation.xml.rels', 'word/header1.xml'])
}
add('store-deflate-comment-extra', build([entry(TYPES, '<Types/>'), { ...deflate(entry(RELS, '<Relationships/>')), comment: ascii('entry comment'), extra: Uint8Array.from([0x55, 0x54, 0x02, 0x00, 0xaa, 0xbb]) }], { comment: ascii('archive comment') }), 'auto', [TYPES, RELS, RELS])
add('directory-entries', build([entry('word/', ''), deflate(entry(TYPES)), entry('ppt/', ''), deflate(entry('ppt/presentation.xml', '<p/>'))]), 'pptx', ['word/', 'ppt/', 'ppt/presentation.xml'])
add('with-descriptor-store', build([{ ...entry(TYPES, '<Types/>'), descriptor: true }, deflate(entry(RELS, '<R/>'))]), 'auto', [TYPES])
add('with-descriptor-deflate', build([{ ...deflate(entry(TYPES, '<Types/>')), descriptor: true }]), 'auto', [TYPES])
add('with-descriptor-no-signature', build([{ ...deflate(entry(TYPES, '<Types/>')), descriptor: true, descriptorSignature: false }]), 'auto', [TYPES])
add('with-descriptor-nonzero-local-values', build([{ ...deflate(entry(TYPES, '<Types/>')), descriptor: true, localCrc: crc32(ascii('<Types/>')), localCompressed: deflateRawSync(ascii('<Types/>')).length, localUncompressed: 8 }]), 'auto', [TYPES])
add('entries-out-of-order', build([deflate(entry(RELS, '<R/>')), deflate(entry(TYPES, '<Types/>'))]), 'auto', [TYPES, RELS])
add('utf8-name-flag', build([{ ...entry('docProps/é.xml'), flags: 0x800 }]), 'auto', ['docProps/é.xml'])
add('utf8-name-flag-bom', build([{ ...entry('doc'), flags: 0x800, rawName: Uint8Array.of(0xef, 0xbb, 0xbf, 0x64, 0x6f, 0x63) }]), 'auto', ['doc'])
add('extra-id-unknown-ok', build([{ ...entry(TYPES), extra: Uint8Array.from([0x99, 0x99, 0x00, 0x00]) }]), 'auto', [TYPES])
add('local-extra-unknown-ok', build([{ ...entry(TYPES), localExtra: Uint8Array.from([0x99, 0x99, 0x02, 0x00, 1, 2]) }]), 'auto', [TYPES])
add('read-empty-part', build([entry('word/document.xml', '')]), 'docx', ['word/document.xml'])
add('read-deflate-empty', build([deflate(entry('word/document.xml', ''))]), 'docx', ['word/document.xml'])

// --- end record ---------------------------------------------------------------------------
add('eocd-multidisk', build([entry(TYPES)], { disk: 1 }), 'auto', [TYPES])
add('eocd-central-disk', build([entry(TYPES)], { centralDisk: 1 }), 'auto', [TYPES])
add('eocd-entries-on-disk', build([entry(TYPES)], { entriesOnDisk: 2 }), 'auto', [TYPES])
add('eocd-count-ffff', build([entry(TYPES)], { entryCount: 0xffff, entriesOnDisk: 0xffff }), 'auto', [])
add('eocd-size-ffffffff', build([entry(TYPES)], { centralSize: 0xffffffff }), 'auto', [])
add('eocd-offset-ffffffff', build([entry(TYPES)], { centralOffset: 0xffffffff }), 'auto', [])
add('eocd-zip64-records-appended-locator', (() => { const zip = build([entry(TYPES)]); const locator = new Uint8Array(20); put32(locator, 0, 0x07064b50); const out = new Uint8Array(zip.length + 20); out.set(zip.subarray(0, zip.length - 22), 0); out.set(locator, zip.length - 22); out.set(zip.subarray(zip.length - 22), zip.length - 2); return out })(), 'auto', [])
add('eocd-zip64-records-appended-eocd', (() => { const zip = build([entry(TYPES)]); const record = new Uint8Array(56); put32(record, 0, 0x06064b50); const out = new Uint8Array(zip.length + 56); out.set(zip.subarray(0, zip.length - 22), 0); out.set(record, zip.length - 22); out.set(zip.subarray(zip.length - 22), zip.length + 34); return out })(), 'auto', [])
// A ZIP64 locator or end record is only visible to the legacy reader when its signature sits
// right before the end record, i.e. inside the last central record's comment.
add('zip64-locator-signature-in-comment', build([{ ...entry(TYPES), comment: Uint8Array.from([...ascii('PK\x06\x07'), ...zeros(16)]) }]), 'auto', [])
add('zip64-eocd-signature-in-comment', build([{ ...entry(TYPES), comment: Uint8Array.from([...ascii('PK\x06\x06'), ...zeros(52)]) }]), 'auto', [])
add('eocd-comment-with-signature', build([entry(TYPES)], { comment: ascii('PK\x05\x06' + '\0'.repeat(18)) }), 'auto', [TYPES])
add('eocd-two-candidates', build([entry(TYPES)], { comment: Uint8Array.from([...ascii('PK\x05\x06'), ...zeros(16), 22, 0]) }), 'auto', [])
add('eocd-long-comment', build([entry(TYPES)], { comment: ascii('x'.repeat(100)) }), 'auto', [TYPES])
add('eocd-truncated', build([entry(TYPES)]).subarray(0, build([entry(TYPES)]).length - 1), 'auto', [])
add('eocd-wrong-signature', patchEocd(build([entry(TYPES)]), (bytes) => { bytes[2] = 0 }), 'auto', [])
add('empty-file', new Uint8Array(), 'auto', [])
add('only-eocd', build([]), 'auto', [])
add('gap-between-records', build([{ ...entry(TYPES), gapAfter: 10 }, entry(RELS)]), 'auto', [])
add('local-offset-shifted', (() => { const zip = build([entry(TYPES), entry(RELS)]); return patchCentral(patchEocd(zip, (bytes, view, start) => { view.setUint32(start + 16, centralOffsetOf(zip) + 10, true) }), (record, view) => { view.setUint32(42, 10, true) }) })(), 'auto', [])

// --- central directory ----------------------------------------------------------------------
add('central-bad-signature', patchCentral(build([entry(TYPES), entry(RELS)]), (record) => { record[2] = 0 }), 'auto', [])
add('central-truncated-last-record', (() => { const zip = build([entry(TYPES), entry(RELS)]); const out = new Uint8Array(zip.length - 10); out.set(zip.subarray(0, zip.length - 32), 0); out.set(zip.subarray(zip.length - 22), zip.length - 32); return patchEocd(out, (bytes, view, start) => { view.setUint32(start + 12, view.getUint32(start + 12, true) - 10, true) }) })(), 'auto', [])
add('central-count-less', build([entry(TYPES), entry(RELS)], { entryCount: 1, entriesOnDisk: 1 }), 'auto', [])
add('central-count-more', build([entry(TYPES)], { entryCount: 3, entriesOnDisk: 3 }), 'auto', [])
add('central-comment-length-past-eocd', patchCentral(build([entry(TYPES)]), (record, view, start) => { view.setUint16(start + 32, 10, true) }), 'auto', [])
add('central-disk-start', build([{ ...entry(TYPES), diskStart: 1 }]), 'auto', [])
add('central-extra-truncated-header', build([{ ...entry(TYPES), extra: Uint8Array.from([0x99, 0x99, 0x00]) }]), 'auto', [])
add('central-extra-truncated-body', build([{ ...entry(TYPES), extra: Uint8Array.from([0x99, 0x99, 0x05, 0x00, 1, 2]) }]), 'auto', [])
add('central-extra-zip64', build([{ ...entry(TYPES), extra: zip64Extra }]), 'auto', [])
add('central-extra-unicode-path', build([{ ...entry(TYPES), extra: unicodePathExtra }]), 'auto', [])
add('local-extra-zip64', build([{ ...entry(TYPES), localExtra: zip64Extra }]), 'auto', [])
add('local-extra-one-byte', build([{ ...entry(TYPES), localExtra: Uint8Array.from([0x99]) }]), 'auto', [])
add('local-extra-truncated-header', build([{ ...entry(TYPES), localExtra: Uint8Array.from([0x99, 0x99, 0x00]) }]), 'auto', [])
add('local-extra-truncated-body', build([{ ...entry(TYPES), localExtra: Uint8Array.from([0x99, 0x99, 0x05, 0x00, 1, 2]) }]), 'auto', [])

// --- flags, methods, versions ----------------------------------------------------------------
for (const [label, flags] of [['1', 0x1], ['2', 0x2], ['4', 0x4], ['6', 0x6], ['10', 0x10], ['20', 0x20], ['40', 0x40], ['800', 0x800], ['808-no-descriptor', 0x808]]) {
  add(`flags-${label}`, build([{ ...entry(TYPES), flags }]), 'auto', [TYPES])
}
add('flags-808-with-descriptor', build([{ ...entry(TYPES), flags: 0x808, descriptor: true }]), 'auto', [TYPES])
add('flags-800-invalid-utf8', build([{ ...entry('ab.xml'), flags: 0x800, rawName: Uint8Array.of(0x61, 0xff, 0x62, 0x2e, 0x78, 0x6d, 0x6c) }]), 'auto', [])
add('flags-800-latin1-byte', build([{ ...entry('docProps/é.xml'), flags: 0x800, rawName: Uint8Array.of(0x64, 0xf3, 0x2e, 0x78, 0x6d, 0x6c) }]), 'auto', [])
add('flags-800-nfd-name', build([{ ...entry('docProps/e\u0301.xml'), flags: 0x800, method: 8 }]), 'auto', [])
add('flags-800-nfc-name', build([{ ...entry('docProps/é.xml'), flags: 0x800, method: 8 }]), 'auto', ['docProps/é.xml'])
add('name-high-bytes-without-flag', build([{ ...entry('docProps/é.xml'), rawName: Uint8Array.of(0x64, 0xf3, 0x2e, 0x78, 0x6d, 0x6c) }]), 'auto', [])
for (const [label, method] of [['1', 1], ['9', 9], ['12', 12], ['99', 99]]) {
  add(`method-${label}`, build([{ ...entry(TYPES), method }]), 'auto', [])
}
add('method-0-size-mismatch', build([{ ...entry(TYPES), compressed: 7 }]), 'auto', [])
for (const [label, version] of [['9', 9], ['10', 10], ['20', 20], ['21', 21], ['45', 45]]) {
  add(`version-${label}`, build([{ ...entry(TYPES), version }]), 'auto', [TYPES])
  add(`version-local-${label}`, build([{ ...entry(TYPES), localVersion: version }]), 'auto', [TYPES])
}

// --- sizes ------------------------------------------------------------------------------------
add('size-ffffffff-uncompressed', build([{ ...entry(TYPES), uncompressed: 0xffffffff }]), 'auto', [])
add('size-ffffffff-compressed', build([{ ...entry(TYPES), compressed: 0xffffffff }]), 'auto', [])
add('size-local-offset-ffffffff', patchCentral(build([entry(TYPES)]), (record, view, start) => { view.setUint32(start + 42, 0xffffffff, true) }), 'auto', [])
add('size-uncompressed-over-entry-limit', build([{ ...deflate(entry(TYPES, zeros(0x1000))), uncompressed: 4 * 1024 * 1024 + 1 }]), 'auto', [])
add('size-total-over-expanded-limit', build(Array.from({ length: 5 }, (_, index) => ({ ...deflate(entry(`${TYPES}.part${index}`, zeros(0x1000))), uncompressed: 4 * 1024 * 1024 }))), 'auto', [])
add('size-total-at-expanded-limit', build(Array.from({ length: 4 }, (_, index) => ({ ...deflate(entry(`${TYPES}.part${index}`, zeros(0x1000))), uncompressed: 4 * 1024 * 1024 }))), 'auto', [`${TYPES}.part3`])

// --- names ------------------------------------------------------------------------------------
add('name-empty', build([{ ...entry('x'), rawName: new Uint8Array() }]), 'auto', [])
add('name-bom-only', build([{ ...entry('x'), flags: 0x800, rawName: Uint8Array.of(0xef, 0xbb, 0xbf) }]), 'auto', [])
add('name-percent', build([entry('a%2fb.xml')]), 'auto', [])
add('name-backslash', build([entry('a\\b.xml')]), 'auto', [])
add('name-colon', build([entry('a:b.xml')]), 'auto', [])
add('name-leading-slash', build([entry('/a.xml')]), 'auto', [])
add('name-empty-segment', build([entry('a//b.xml')]), 'auto', [])
add('name-control', build([entry('a\u0001b.xml')]), 'auto', [])
add('name-del', build([entry('a\u007fb.xml')]), 'auto', [])
add('name-drive', build([entry('C:abc.xml')]), 'auto', [])
add('name-digit-colon', build([entry('1:abc.xml')]), 'auto', ['1:abc.xml'])
add('name-dot-segment', build([entry('a/./b.xml')]), 'auto', [])
add('name-dotdot-segment', build([entry('a/../b.xml')]), 'auto', [])
add('name-trailing-slash-with-size', build([entry('a/')]), 'auto', [])
add('name-trailing-slash-directory', build([entry('a/', '')]), 'auto', ['a/'])
add('name-nfd', build([{ ...entry('docProps/e\u0301.xml'), flags: 0x800 }]), 'auto', [])
add('name-utf16-surrogate-pair', build([{ ...entry('docProps/\u{1F600}.xml'), flags: 0x800 }]), 'auto', [])
add('dup-exact', build([entry('a.xml'), entry('a.xml')]), 'auto', [])
add('dup-case', build([entry('a.xml'), entry('A.XML')]), 'auto', [])
add('dup-case-turkish', build([{ ...entry('İ.xml'), flags: 0x800 }, { ...entry('i̇.xml'), flags: 0x800 }]), 'auto', [])
add('dup-case-new-unicode', build([{ ...entry('\u{A7DD}.xml'), flags: 0x800 }, { ...entry('\u{277}.xml'), flags: 0x800 }]), 'auto', [])
add('dup-sigma-final', build([{ ...entry('ΟΔΟΣ.xml'), flags: 0x800 }, { ...entry('οδος.xml'), flags: 0x800 }]), 'auto', [])
add('dup-sigma-medial', build([{ ...entry('ΟΔΟΣΑ.xml'), flags: 0x800 }, { ...entry('οδοσα.xml'), flags: 0x800 }]), 'auto', [])
add('no-dup-sigma', build([{ ...entry('ΟΔΟΣ.xml'), flags: 0x800 }, { ...entry('οδοσ.xml'), flags: 0x800 }]), 'auto', [])

// --- forbidden payload names ----------------------------------------------------------------
for (const name of ['word/vbaProject.bin', 'xl/activeX1.xml', 'word/embeddings/oleObject1.bin', 'customUI/customUI.xml', 'word/vbaData.xml', 'docProps/app.BIN', 'word/embeddings/Microsoft_Excel_Worksheet1.xlsx', 'ppt/slideMasters/slideMaster1.xml', 'word/media/image1.png', 'word/VBA/anything.xml', 'word/OLEObject.xml', 'word/CustomUI.xml']) {
  add(`forbidden-${name}`, build([{ ...entry(name), method: name.endsWith('.bin') ? 0 : 8 }]), 'auto', [name])
}

// --- entry types -----------------------------------------------------------------------------
add('type-symlink', build([{ ...entry(TYPES), versionMadeBy: 0x0314, externalAttributes: 0xa1ff0000 }]), 'auto', [TYPES])
add('type-regular-unix', build([{ ...entry(TYPES), versionMadeBy: 0x0314, externalAttributes: 0x81a40000 }]), 'auto', [TYPES])
add('type-directory-unix', build([{ ...entry('word/', ''), versionMadeBy: 0x0314, externalAttributes: 0x41ed0010 }]), 'docx', ['word/'])
add('type-fifo', build([{ ...entry(TYPES), versionMadeBy: 0x0314, externalAttributes: 0x11a40000 }]), 'auto', [TYPES])
add('type-socket', build([{ ...entry(TYPES), versionMadeBy: 0x0314, externalAttributes: 0xc1a40000 }]), 'auto', [TYPES])
add('type-char-device', build([{ ...entry(TYPES), versionMadeBy: 0x0314, externalAttributes: 0x21a40000 }]), 'auto', [TYPES])
add('type-other-host', build([{ ...entry(TYPES), versionMadeBy: 0x0014, externalAttributes: 0xa0000000 }]), 'auto', [TYPES])
add('type-directory-with-sizes', build([{ ...entry('word/', 'x'), versionMadeBy: 0x0314, externalAttributes: 0x41ed0000 }]), 'docx', [])

// --- local record mismatches -----------------------------------------------------------------
add('local-name-differs', build([{ ...entry(TYPES), localName: 'b.xml' }]), 'auto', [])
add('local-flags-differ', build([{ ...entry(TYPES), flags: 0x800, localFlags: 0 }]), 'auto', [])
add('local-method-differs', build([{ ...deflate(entry(TYPES)), localMethod: 0 }]), 'auto', [])
add('local-crc-differs', build([{ ...entry(TYPES), localCrc: 1 }]), 'auto', [])
add('local-compressed-differs', build([{ ...entry(TYPES), localCompressed: 7 }]), 'auto', [])
add('local-uncompressed-differs', build([{ ...entry(TYPES), localUncompressed: 7 }]), 'auto', [])
add('local-signature-bad', build([{ ...entry(TYPES), localSignature: 0x04034b51 }]), 'auto', [])
add('local-header-truncated', patchCentral(build([entry(TYPES)]), (record, view, start) => { view.setUint32(start + 42, centralOffsetOf(build([entry(TYPES)])) - 10, true) }), 'auto', [])
add('local-offset-into-data', patchCentral(build([entry(TYPES), entry(RELS)]), (record, view, start) => { view.setUint32(start + 42, 5, true) }), 'auto', [])
add('local-offset-past-central', patchCentral(build([entry(TYPES)]), (record, view, start) => { view.setUint32(start + 42, centralOffsetOf(build([entry(TYPES)])) + 2, true) }), 'auto', [])
add('descriptor-wrong-crc', build([{ ...deflate(entry(TYPES, '<Types/>')), descriptor: true, descriptorCrc: 1 }]), 'auto', [])
add('descriptor-missing', (() => { const zip = build([{ ...deflate(entry(TYPES, '<Types/>')), descriptor: true }]); const cut = centralOffsetOf(zip); const out = new Uint8Array(zip.length - 16); out.set(zip.subarray(0, cut), 0); out.set(zip.subarray(cut + 16), cut); return patchEocd(out, (bytes, view, start) => { view.setUint32(start + 16, cut, true) }) })(), 'auto', [])
add('descriptor-values-mismatch', (() => { const data = deflateRawSync(TYPES_BYTES); const zip = build([{ ...deflate(entry(TYPES, '<Types/>')), descriptor: true }]); return patchLocal(zip, (bytes, view) => { view.setUint32(30 + TYPES.length + data.length + 4, 1, true) }) })(), 'auto', [])

add('read-crc-mismatch-consistent', build([{ ...entry(TYPES), crc: crc32(TYPES_BYTES) ^ 1 }]), 'auto', [TYPES])
add('read-deflate-truncated', build([{ ...entry(TYPES), method: 8, raw: deflateRawSync(TYPES_BYTES).subarray(0, deflateRawSync(TYPES_BYTES).length - 1) }]), 'auto', [TYPES])
add('read-deflate-trailing-garbage', build([{ ...entry(TYPES), method: 8, raw: new Uint8Array([...deflateRawSync(TYPES_BYTES), 0xff, 0xff]) }]), 'auto', [TYPES])
add('read-deflate-declared-less', build([{ ...deflate(entry(TYPES, '<Types/>')), uncompressed: 7 }]), 'auto', [TYPES])
add('read-deflate-declared-more', build([{ ...deflate(entry(TYPES, '<Types/>')), uncompressed: 9 }]), 'auto', [TYPES])
add('read-deflate-corrupt', build([{ ...entry(TYPES), method: 8, raw: deflateRawSync(TYPES_BYTES).map((byte, index) => (index === 3 ? byte ^ 0x40 : byte)) }]), 'auto', [TYPES])
add('read-store-crc-bad', build([{ ...entry(TYPES), localCrc: crc32(TYPES_BYTES) ^ 1, crc: crc32(TYPES_BYTES) ^ 1 }]), 'auto', [TYPES])
add('read-deflate-crc-bad', build([{ ...deflate(entry(TYPES, '<Types/>')), crc: crc32(TYPES_BYTES) ^ 1, localCrc: crc32(TYPES_BYTES) ^ 1 }]), 'auto', [TYPES])
add('read-deflate-over-limit', build([{ ...deflate(entry(TYPES, zeros(100000))), uncompressed: 10 }]), 'auto', [TYPES])
add('read-deflate-truncated-over-limit', build([{ ...entry(TYPES), method: 8, raw: deflateRawSync(zeros(100000)).subarray(0, 30), uncompressed: 10 }]), 'auto', [TYPES])
add('read-media', build([deflate(entry('word/media/image1.png', 'not xml'))]), 'docx', ['word/media/image1.png'])
add('read-unknown-part', build([deflate(entry('word/unknown.xml'))]), 'docx', ['word/unknown.xml'])
add('read-wrong-format', build([deflate(entry('word/document.xml', '<w/>'))]), 'pptx', ['word/document.xml'])
add('read-auto-format-docx-part', build([deflate(entry('word/document.xml', '<w/>'))]), 'auto', ['word/document.xml'])
add('read-pptx-slide-relationships', build([deflate(entry('ppt/slides/_rels/slide1.xml.rels', '<R/>'))]), 'pptx', ['ppt/slides/_rels/slide1.xml.rels', 'ppt/slides/_rels/slide.xml.rels'])
add('read-two-parts-then-close', build([entry(TYPES, '<Types/>'), deflate(entry(RELS, '<R/>'))]), 'auto', [TYPES, RELS])

// --- run the legacy reader -------------------------------------------------------------------
const results = []
for (const item of cases) {
  let expect
  try {
    const reader = createZipXmlReader(item.zip, { format: item.format })
    const entries = reader.listEntries().map((element) => element.name)
    const reads = {}
    for (const part of item.read) {
      try {
        const bytes = await reader.readAllowedPart(part)
        reads[part] = `ok:${bytes.length}:${crc32(bytes)}`
      } catch (error) {
        reads[part] = error.code ?? String(error)
      }
    }
    if (item.name === 'read-two-parts-then-close') {
      reader.close()
      try { await reader.readAllowedPart(TYPES); reads.afterClose = 'ok' } catch (error) { reads.afterClose = error.code ?? String(error) }
    }
    expect = { entries, reads }
  } catch (error) {
    expect = { error: error.code ?? String(error) }
  }
  results.push({ name: item.name, zip: Buffer.from(item.zip).toString('base64'), format: item.format, read: item.read, expect })
}
const target = new URL('../tests/data/zip-reference.json', import.meta.url)
writeFileSync(fileURLToPath(target), JSON.stringify(results, null, 1) + '\n')
const summary = {}
for (const result of results) {
  const key = result.expect.error ?? 'ok'
  summary[key] = (summary[key] ?? 0) + 1
}
console.log('wrote', results.length, 'cases', JSON.stringify(summary))
