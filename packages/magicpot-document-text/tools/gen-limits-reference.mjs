// Generates tests/data/limits-reference.json: what the LEGACY wire answers at its exact
// limits, so that a limit moved by one byte is caught. The frames themselves are built again
// by the test (they are megabytes); only the recipes and the legacy's verdicts are stored.
//   node --no-warnings --import ./tools/ts-loader.mjs tools/gen-limits-reference.mjs
import { writeFileSync } from 'node:fs'
import { parseDocumentTextRequestFrame, serializeDocumentTextResult } from '../../app/src/main/agentLocalFiles/documents/documentWorkerWire.ts'
import { DOCUMENT_TEXT_PROTOCOL } from '../../app/src/main/agentLocalFiles/documents/documentSchema.ts'

const JOB_ID = '0123456789abcdef0123456789abcdef'
const MIB = 1024 * 1024
const PDF_MAGIC = Buffer.from('%PDF-')

// A request frame for `length` bytes starting with the PDF magic, all zero after it; `extra`
// characters are appended to the base64 (they make the frame longer than the limit).
// `spaces` are JSON whitespace after the opening brace: they make the frame longer without
// changing what it parses to (the legacy then refuses it as not canonical).
function requestFrame(length, extra = 0, spaces = 0) {
  const bytes = Buffer.alloc(length)
  PDF_MAGIC.copy(bytes, 0)
  const base64 = bytes.toString('base64') + 'A'.repeat(extra)
  return `{${' '.repeat(spaces)}"protocol":"${DOCUMENT_TEXT_PROTOCOL}","jobId":"${JOB_ID}","format":"pdf","bytes":"${base64}"}`
}

const requests = []
const addRequest = (name, length, extra, spaces = 0) => {
  const frame = requestFrame(length, extra, spaces)
  const parsed = parseDocumentTextRequestFrame(frame)
  requests.push({
    name,
    length,
    extra,
    spaces,
    frameBytes: Buffer.byteLength(frame, 'utf8'),
    base64Chars: frame.length - (frame.indexOf('"bytes":"') + 9) - 2,
    expect: parsed.ok ? 'ok' : parsed.code
  })
}
addRequest('8 MiB minus 2 bytes (two pads)', 8 * MIB - 2, 0)
addRequest('8 MiB minus 1 byte (one pad)', 8 * MIB - 1, 0)
addRequest('8 MiB exactly (one pad)', 8 * MIB, 0)
addRequest('8 MiB plus 1 byte (no pad, most chars)', 8 * MIB + 1, 0)
addRequest('8 MiB plus 2 bytes (most chars plus 4)', 8 * MIB + 2, 0)
addRequest('most chars plus 1 (frame one over the limit)', 8 * MIB - 2, 1)
addRequest('most chars plus 2', 8 * MIB - 2, 2)
// The frame limit itself: 403 spaces bring the 8 MiB frame to exactly 11185324 bytes, which
// passes the length check and fails the canonical one; one more is over the limit.
const FRAME_LIMIT = 11185324
const plain = Buffer.byteLength(requestFrame(8 * MIB, 0), 'utf8')
addRequest('frame exactly at the limit', 8 * MIB, 0, FRAME_LIMIT - plain)
addRequest('frame one over the limit', 8 * MIB, 0, FRAME_LIMIT - plain + 1)

// A success result whose frame has a chosen length: `count` one-letter paragraphs, the last
// one `lastLength` letters long.
function resultFrame(count, lastLength) {
  const segments = Array.from({ length: count }, (_, index) => ({
    text: index === count - 1 ? 'a'.repeat(lastLength) : 'a',
    locator: { kind: 'docx-paragraph', part: 'word/document.xml', paragraph: index }
  }))
  const result = { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, format: 'docx', ok: true, segments, truncated: false, warnings: [] }
  try {
    return { frame: serializeDocumentTextResult(result, JOB_ID, 'docx') }
  } catch (error) {
    return { code: error && error.code ? error.code : String(error) }
  }
}
const LIMIT = 128 * 1024
let count = 1
while (count < 1024 && resultFrame(count + 1, 1).frame && Buffer.byteLength(resultFrame(count + 1, 1).frame, 'utf8') <= LIMIT) count += 1
const base = Buffer.byteLength(resultFrame(count, 1).frame, 'utf8')
const results = []
for (const [name, target] of [
  ['result frame one under the limit', LIMIT - 1],
  ['result frame exactly the limit', LIMIT],
  ['result frame one over the limit', LIMIT + 1]
]) {
  const outcome = resultFrame(count, target - base + 1)
  results.push({
    name,
    segments: count,
    lastLength: target - base + 1,
    expect: outcome.frame ? 'ok' : outcome.code,
    frameBytes: outcome.frame ? Buffer.byteLength(outcome.frame, 'utf8') : null
  })
}
writeFileSync(new URL('../tests/data/limits-reference.json', import.meta.url), JSON.stringify({ requests, results }, null, 1))
console.log('requests', requests.map((request) => `${request.frameBytes}:${request.expect}`).join(' '), '|', results.map((result) => `${result.segments}x${result.lastLength}=${result.frameBytes}:${result.expect}`).join(' '))
