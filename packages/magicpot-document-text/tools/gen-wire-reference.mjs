// Runs the LEGACY wire functions (documentWorkerWire.ts / documentSchema.ts) on frames and
// results and records what they do, for tests/wire_reference.rs to replay through the Rust
// wire layer. Output tests/data/wire-reference.json:
//   requests: [{ frame, expect: { ok: true, jobId, format, bytesLength } | { ok: false, code } }]
//   results:  [{ value (JSON text), jobId, format,
//                serialize: { ok: true, frame } | { ok: false, code },
//                parse: { ok: true } | { ok: false, code } }]
import { writeFileSync } from 'node:fs'
import { deepPack } from './compress.mjs'
import { fileURLToPath } from 'node:url'
import {
  parseDocumentTextRequestFrame,
  parseDocumentTextResultFrame,
  serializeDocumentTextRequest,
  serializeDocumentTextResult
} from '../../app/src/main/agentLocalFiles/documents/documentWorkerWire.ts'
import { DOCUMENT_TEXT_PROTOCOL } from '../../app/src/main/agentLocalFiles/documents/documentSchema.ts'

const JOB_ID = '0123456789abcdef0123456789abcdef'
const OTHER_JOB_ID = 'fedcba9876543210fedcba9876543210'
const formats = ['pdf', 'docx', 'xlsx', 'pptx']

function syntheticBytes(format, length = 16) {
  const bytes = new Uint8Array(length)
  bytes.set((format === 'pdf' ? [0x25, 0x50, 0x44, 0x46, 0x2d] : [0x50, 0x4b, 0x03, 0x04]).slice(0, length))
  for (let index = 5; index < bytes.length; index += 1) bytes[index] = index & 0xff
  return bytes
}

const requests = []
const request = (frame) => {
  const parsed = parseDocumentTextRequestFrame(frame)
  requests.push({
    frame,
    expect: parsed.ok
      ? { ok: true, jobId: parsed.request.jobId, format: parsed.request.format, bytesLength: parsed.request.bytes.length }
      : { ok: false, code: parsed.code }
  })
}

for (const format of formats) {
  for (const length of format === 'pdf' ? [5, 6, 16, 100, 1000] : [4, 5, 6, 16, 100, 1000]) {
    request(serializeDocumentTextRequest({ protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, format, bytes: syntheticBytes(format, length) }))
  }
}
// The maximum payload and the over-long frame are several megabytes of text; the Rust unit
// tests (tests/wire.rs) cover them with the same construction.
const base = JSON.parse(serializeDocumentTextRequest({ protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, format: 'pdf', bytes: syntheticBytes('pdf') }))
const withFields = (fields) => JSON.stringify({ ...base, ...fields })
const valid = base.bytes
const badBytes = [
  '', valid.slice(0, -1), `${valid.slice(0, -1)}$`, `${valid}\u0000`, `${valid}\n`, `${valid}A`, 'JVBERi0zNDU2Nzg-', 'JVBERi0zNDU2Nzg===',
  'JVBERi0zNDU2Nzg==A', `${valid.slice(0, -3)}x==`, '====', 'A', 'AA==', 'AAA=', `${valid}====`, valid.slice(0, 4), `${valid.slice(0, 16)}`,
  'UEsDBA==', '/w==', '+/8=', 'AAAA', 'AAAB', `${valid} `
]
for (const bytes of badBytes) request(withFields({ bytes }))
request(withFields({ bytes: 123 }))
request(withFields({ bytes: null }))
request(withFields({ bytes: [74, 86] }))
request(withFields({ bytes: { length: 16 } }))
for (const format of ['PDF', 'doc', 'DOCX', '', 'txt', 1, null, ['pdf']]) request(withFields({ format }))
for (const protocol of ['other/v1', '', 'MAGICPOT-DOCUMENT-TEXT/V1', null, 1, 'magicpot-document-text/v1 ']) request(withFields({ protocol }))
for (const jobId of [
  JOB_ID.slice(0, 31), `${JOB_ID}0`, JOB_ID.toUpperCase(), JOB_ID.replace('0', 'g'), `${JOB_ID.slice(0, 31)}\n`, `${JOB_ID.slice(0, 30)}\ud800`,
  '', '0123456789abcdef0123456789abcdef ', ` 0123456789abcdef0123456789abcdef`, '0123456789ABCDEF0123456789abcdef', `${JOB_ID.slice(0, 30)}é`, null, 1
]) request(withFields({ jobId }))
for (const key of ['path', 'args', 'password', 'grantPolicy', 'filename', 'bytes', 'protocol', '__proto__', 'constructor']) request(withFields({ [key]: 'x' }))
for (const key of ['protocol', 'jobId', 'format', 'bytes']) {
  const fields = { ...base }
  delete fields[key]
  request(JSON.stringify(fields))
}
const frame = serializeDocumentTextRequest({ protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, format: 'pdf', bytes: syntheticBytes('pdf') })
for (const mutated of [
  `${frame}\n`, `${frame} `, ` ${frame}`, `${frame}\n${frame}`, frame.replaceAll('{', '{ '), frame.replaceAll(',', ', '), frame.replaceAll(':', ': '),
  frame.replace('"protocol"', '\\u0070rotocol'), frame.replace('"protocol"', '\\u0058rotocol'), frame.replace('"jobId"', '"jobId" '),
  frame.replace('"bytes":', '"bytes":"UEsDBA==","bytes":'), frame.replace('"format":"pdf"', '"format":"pdf","format":"pdf"'),
  frame.replace('"format":"pdf",', ''), frame.replace('"protocol"', '"protocol" :'), `${frame.slice(0, -1)},}`, `${frame.slice(0, -1)}`,
  `${frame}x`, frame.toUpperCase().replace('MAGICPOT-DOCUMENT-TEXT/V1', DOCUMENT_TEXT_PROTOCOL).replace('JVBERI0FBGCICQOLDA0ODW==', valid),
  frame.replace('"ok":', '"ok":'), `[]`, `null`, `''`, `"${frame}"`, `1`, `{}`, `{,}`, frame.replace('"pdf"', "'pdf'"),
  frame.replace('"bytes":"', '"bytes":  "'), `{"protocol":"${DOCUMENT_TEXT_PROTOCOL}","jobId":"${JOB_ID}","format":"pdf","bytes":"${valid}","":""}`,
  `{"protocol":"${DOCUMENT_TEXT_PROTOCOL}","jobId":"${JOB_ID}","format":"pdf","bytes":"${valid}","x":"\\ud800"}`,
  `{"protocol":"${DOCUMENT_TEXT_PROTOCOL}","jobId":"${JOB_ID}","format":"pdf","bytes":"${valid.replace('=', '')}"}`,
  `{"protocol":"${DOCUMENT_TEXT_PROTOCOL}","jobId":"${JOB_ID}","format":"pdf","bytes":"${valid}","extra":"é😀"}`
]) request(mutated)

function locator(format) {
  return format === 'pdf'
    ? { kind: 'pdf-item', page: 1, item: 0 }
    : format === 'docx'
      ? { kind: 'docx-paragraph', part: 'word/document.xml', paragraph: 0 }
      : format === 'xlsx'
        ? { kind: 'xlsx-cell', sheet: 1, cell: 'A1' }
        : { kind: 'pptx-shape', slide: 1, shape: 0, paragraph: 0 }
}
function success(text, format = 'pdf', overrides = {}) {
  return {
    protocol: DOCUMENT_TEXT_PROTOCOL,
    jobId: JOB_ID,
    ok: true,
    format,
    segments: [{ text, locator: locator(format) }],
    truncated: false,
    warnings: [],
    ...overrides
  }
}
function failure(code, format = 'pdf', overrides = {}) {
  return { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: false, format, code, ...overrides }
}

const results = []
const result = (value, jobId = JOB_ID, format = 'pdf') => {
  let serialize
  try {
    serialize = { ok: true, frame: serializeDocumentTextResult(value, jobId, format) }
  } catch (error) {
    serialize = { ok: false, code: error.code ?? String(error) }
  }
  let parse
  const text = JSON.stringify(value)
  const parsed = parseDocumentTextResultFrame(text, jobId, format)
  parse = parsed.ok ? { ok: true } : { ok: false, code: parsed.code }
  results.push({ value: text, jobId, format, serialize, parse })
}

for (const format of formats) {
  result(success('worker text', format))
  result(success('worker text', format), JOB_ID, format === 'pdf' ? 'docx' : 'pdf')
  result(failure('LIMIT', format), JOB_ID, format)
  result(failure('EXECUTION_FAILED', format), OTHER_JOB_ID, format)
}
for (const text of ['', 'a', '"\\\n', 'é😀', 'x'.repeat(131072), 'x'.repeat(131073), '\\u0000', '\u007f', '\u2028', '😀'.repeat(65536)]) {
  result(success(text))
}
for (const code of ['UNSUPPORTED', 'NO_TEXT', 'INVALID', 'LIMIT', 'TIMEOUT', 'CANCELLED', 'EXECUTION_FAILED', 'OTHER', '', null, 1]) {
  result(failure(code))
}
for (const value of [
  { ...failure('INVALID'), stack: 'x' },
  { ...failure('INVALID'), format: undefined },
  { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: false, code: 'INVALID' },
  { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: 'false', format: 'pdf', code: 'INVALID' },
  { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: 0, format: 'pdf', code: 'INVALID' },
  { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: null, format: 'pdf' },
  { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: 1, format: 'pdf' },
  { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: OTHER_JOB_ID, ok: true, format: 'pdf', segments: [{ text: 'a', locator: locator('pdf') }], truncated: false, warnings: [] },
  success('a', 'pdf', { protocol: 'other/v1' }),
  success('a', 'pdf', { format: 'docx' }),
  success('a', 'pdf', { truncated: true }),
  success('a', 'pdf', { truncated: false, warnings: ['output-truncated'] }),
  success('a', 'pdf', { truncated: true, warnings: ['output-truncated'] }),
  success('a', 'pdf', { truncated: false, warnings: ['reading-order-unverified'] }),
  success('a', 'pdf', { truncated: false, warnings: ['reading-order-unverified', 'reading-order-unverified'] }),
  success('a', 'pdf', { truncated: true, warnings: ['output-truncated', 'reading-order-unverified'] }),
  success('a', 'pdf', { truncated: false, warnings: ['other'] }),
  success('a', 'pdf', { truncated: false, warnings: [1] }),
  success('a', 'pdf', { segments: [] }),
  success('a', 'pdf', { segments: new Array(1024).fill({ text: 'a', locator: locator('pdf') }) }),
  success('a', 'pdf', { segments: new Array(1025).fill({ text: 'a', locator: locator('pdf') }) }),
  success('a', 'pdf', { segments: [{ text: '', locator: locator('pdf') }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: locator('docx') }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 0, item: 0 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 200, item: 99999 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 201, item: 0 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 1, item: 100000 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 1.5, item: 0 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: '1', item: 0 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 1 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'pdf-item', page: 1, item: 0, extra: 1 } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: { kind: 'xlsx-cell', sheet: 1, cell: 'A1' } }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: null }] }),
  success('a', 'pdf', { segments: [{ text: 'a' }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: locator('pdf'), extra: 1 }] }),
  success('a', 'pdf', { segments: [{ text: 1, locator: locator('pdf') }] }),
  success('a', 'pdf', { segments: [{ text: 'a', locator: locator('pdf') }, { text: 'b', locator: { kind: 'pdf-item', page: 1, item: 1 } }] }),
  success('a', 'pdf', { truncated: 0 }),
  success('a', 'pdf', { extra: 'x' }),
  success('a', 'pdf', { warnings: undefined }),
  { ...success('a'), toJSON: 1 },
  success('a', 'docx', { segments: [{ text: 'a', locator: { kind: 'docx-table-cell', part: 'word/document.xml', table: 0, row: 0, column: 0 } }] }),
  success('a', 'docx', { segments: [{ text: 'a', locator: { kind: 'docx-table-cell', part: 'word/header1.xml', table: 0, row: 0, column: 0 } }] }),
  success('a', 'docx', { segments: [{ text: 'a', locator: { kind: 'docx-paragraph', part: 'word/other.xml', paragraph: 0 } }] }),
  success('a', 'docx', { segments: [{ text: 'a', locator: { kind: 'pptx-shape', slide: 1, shape: 0, paragraph: 0 } }] }),
  success('a', 'docx', { segments: [{ text: 'a', locator: { kind: 'docx-table-cell', part: 'word/document.xml', table: 0, row: 0, column: 100000 } }] }),
  ...['A1', 'XFD1048576', 'XFE1', 'A1048577', 'a1', 'A01', 'AAAA1', 'A', '1', 'A0', '', 'A1:B2', 'A1234567', 'A12345678', 'ZZZ99', 'xfd1']
    .map((cell) => success('a', 'xlsx', { segments: [{ text: 'a', locator: { kind: 'xlsx-cell', sheet: 1, cell } }] })),
  success('a', 'xlsx', { segments: [{ text: 'a', locator: { kind: 'xlsx-cell', sheet: 256, cell: 'A1' } }] }),
  success('a', 'xlsx', { segments: [{ text: 'a', locator: { kind: 'xlsx-cell', sheet: 257, cell: 'A1' } }] }),
  success('a', 'xlsx', { segments: [{ text: 'a', locator: { kind: 'xlsx-cell', sheet: 0, cell: 'A1' } }] }),
  success('a', 'pptx', { segments: [{ text: 'a', locator: { kind: 'pptx-shape', slide: 256, shape: 99999, paragraph: 99999 } }] }),
  success('a', 'pptx', { segments: [{ text: 'a', locator: { kind: 'pptx-shape', slide: 257, shape: 0, paragraph: 0 } }] }),
  success('a', 'pptx', { segments: [{ text: 'a', locator: { kind: 'pptx-shape', slide: 1, shape: 100000, paragraph: 0 } }] }),
  success('a', 'pdf', { segments: [[[[[[[[[[1]]]]]]]]]] }),
  success('a', 'pdf', { extra: 'x'.repeat(131073) }),
  success('a', 'pdf', { segments: new Array(1024).fill({ text: 'a', locator: locator('pdf') }), extra: 'y'.repeat(7000) }),
  { ...success('a'), segments: new Array(1400).fill({ text: 'a', locator: locator('pdf') }) },
  null, 1, 'x', [], {}, { ok: true }, { ok: false }, { ...failure('INVALID'), __proto__: null }
]) result(value)

const target = new URL('../tests/data/wire-reference.json', import.meta.url)
writeFileSync(fileURLToPath(target), JSON.stringify(deepPack({ requests, results })) + '\n')
const summarize = (items, pick) => items.reduce((totals, item) => { const key = pick(item); totals[key] = (totals[key] ?? 0) + 1; return totals }, {})
console.log('wrote', requests.length, 'request frames', JSON.stringify(summarize(requests, (item) => item.expect.ok ? 'ok' : item.expect.code)))
console.log('wrote', results.length, 'results', JSON.stringify(summarize(results, (item) => `serialize:${item.serialize.ok ? 'ok' : item.serialize.code} parse:${item.parse.ok ? 'ok' : item.parse.code}`)))
