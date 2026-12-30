// End to end: feeds requests the LEGACY wire would send to the built program and compares
// its answer byte for byte with what the legacy child answers for the same request.
//   node --import ./tools/ts-loader.mjs tools/e2e-check.mjs <path to magicpot-document-text[.exe]>
import { spawn } from 'node:child_process'
import { serializeDocumentTextRequest, serializeDocumentTextResult } from '../../app/src/main/agentLocalFiles/documents/documentWorkerWire.ts'
import { extractOoxmlText } from '../../app/src/main/agentLocalFiles/documents/ooxmlTextExtractor.ts'
import { DOCUMENT_TEXT_PROTOCOL } from '../../app/src/main/agentLocalFiles/documents/documentSchema.ts'
import { officeFixtures } from '../../app/src/main/agentLocalFiles/documents/__fixtures__/officeFixtures.ts'

const binary = process.argv[2]
if (!binary) throw new Error('usage: e2e-check.mjs <binary>')
const jobId = '0123456789abcdef0123456789abcdef'
const fixtures = officeFixtures()
const cases = [
  ['docx', fixtures.docx],
  ['xlsx', fixtures.xlsx],
  ['pptx', fixtures.pptx],
  ['pdf', new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n')]
]

// Runs the program the way the parent does: the request line, and the receipt only once the
// answer is out. `extra` goes into the same write as the request line.
const runOnce = (requestLine, extra = '') =>
  new Promise((resolve) => {
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let receiptSent = false
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (!receiptSent && stdout.includes('\n')) {
        child.stdin.write('ACK\n')
        receiptSent = true
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('close', (status) => resolve({ status, stdout, stderr: Buffer.byteLength(stderr) }))
    child.stdin.write(requestLine + '\n' + extra)
    if (!extra) setTimeout(() => child.kill(), 15000)
  })

let failures = 0
for (const [format, bytes] of cases) {
  const request = serializeDocumentTextRequest({ protocol: DOCUMENT_TEXT_PROTOCOL, jobId, format, bytes })
  const legacyChildAnswer =
    serializeDocumentTextResult(
      format === 'pdf'
        ? { protocol: DOCUMENT_TEXT_PROTOCOL, jobId, format, ok: false, code: 'EXECUTION_FAILED' }
        : await extractOoxmlText(bytes, jobId, format),
      jobId,
      format
    ) + '\n'
  const run = await runOnce(request)
  const ok = run.status === 0 && run.stdout === legacyChildAnswer && run.stderr === 0
  if (!ok) failures += 1
  console.log(
    `${format.padEnd(5)} request ${String(request.length).padStart(6)} bytes -> exit ${run.status}, stdout ${
      run.stdout === legacyChildAnswer ? 'equals the legacy answer' : 'DIFFERS: ' + JSON.stringify(run.stdout)
    }, stderr ${run.stderr} bytes ${ok ? 'OK' : 'FAIL'}`
  )
}
// A request the old child refuses: exit 2, nothing written.
const bad = serializeDocumentTextRequest({ protocol: DOCUMENT_TEXT_PROTOCOL, jobId, format: 'docx', bytes: fixtures.docx }) + ' \n'
let run = await runOnce(bad)
let ok = run.status === 2 && run.stdout.length === 0 && run.stderr === 0
if (!ok) failures += 1
console.log(`bad request -> exit ${run.status}, stdout ${run.stdout.length} bytes, stderr ${run.stderr} bytes ${ok ? 'OK' : 'FAIL'}`)
// The receipt in the same write as the request line: exit 2, nothing written.
for (const extra of ['ACK\n', 'X']) {
  const request = serializeDocumentTextRequest({ protocol: DOCUMENT_TEXT_PROTOCOL, jobId, format: 'docx', bytes: fixtures.docx })
  run = await runOnce(request, extra)
  ok = run.status === 2 && run.stdout.length === 0 && run.stderr === 0
  if (!ok) failures += 1
  console.log(`request line + ${JSON.stringify(extra)} in one write -> exit ${run.status}, stdout ${run.stdout.length} bytes ${ok ? 'OK' : 'FAIL'}`)
}
process.exit(failures === 0 ? 0 : 1)
