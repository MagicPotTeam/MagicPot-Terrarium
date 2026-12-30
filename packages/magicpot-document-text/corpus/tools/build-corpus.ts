// Builds the corpus: request frames, the old implementation's answers, manifest.json.
// Bundled with esbuild and run by build-corpus.mjs; it uses the old code's own
// serializeDocumentTextRequest and runDocumentWorker, so every frame is produced exactly the way
// the main process and the child produce them.
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseDocumentTextRequestFrame,
  serializeDocumentTextRequest
} from '../../../app/src/main/agentLocalFiles/documents/documentWorkerWire'
import {
  runDocumentWorker,
  type DocumentWorkerPort
} from '../../../app/src/main/agentLocalFiles/documents/documentWorkerRuntime'
import { DOCUMENT_TEXT_PROTOCOL } from '../../../app/src/main/agentLocalFiles/documents/documentSchema'
import { makeZip } from '../../../app/src/main/agentLocalFiles/documents/__fixtures__/documentFixtures'

type Format = 'docx' | 'xlsx' | 'pptx'
type RecordedCall = {
  kind: string
  testPath: string | null
  testName: string | null
  format?: unknown
  jobId?: unknown
  bytes?: string
  hostile?: string
  tooLarge?: boolean
  length?: number
  sha256?: string
  options?: Record<string, unknown>
  xml?: string
  frame?: string | null
  frameKind?: string
  frameBytes?: number | null
}
type Candidate = {
  source: string
  format: Format
  bytes: Buffer
  origin: string
  also: string[]
}
type RawFrame = { frame: string; origin: string; format: string | null }
type Omission = { from: string; what: string; why: string; count: number }
type Case = {
  id: string
  /** 'pdf' for the few pdf.js frames kept as exit-2 examples. */
  format: Format | 'pdf' | null
  origin: string
  expect: 'answer' | 'exit-2'
  ok?: boolean
  code?: string
  requestSha256: string
  responseSha256?: string
}

function findTools(start: string): string {
  let dir = start
  for (;;) {
    if (fs.existsSync(path.join(dir, 'generate', 'generate_files.py'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error('corpus tools folder not found')
    dir = parent
  }
}
// The bundle lives in .work/, so the tools folder is found by its marker file.
const tools = findTools(path.dirname(fileURLToPath(import.meta.url)))
const corpus = path.resolve(tools, '..')
const work = path.join(tools, '.work')
const casesDir = path.join(corpus, 'cases')
const MAX_FRAME_BYTES = 256 * 1024
const formats: readonly string[] = ['docx', 'xlsx', 'pptx']
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
const base = (value: string | null): string => path.basename(value ?? '')

const records = JSON.parse(
  fs.readFileSync(path.join(work, 'records.json'), 'utf8')
) as RecordedCall[]
const generated = JSON.parse(
  fs.readFileSync(path.join(work, 'generated', 'index.json'), 'utf8')
) as Array<{ file: string; format: Format | null; description: string }>

const candidates: Candidate[] = []
const rawFrames: RawFrame[] = []
const omissions = new Map<string, Omission>()

function omit(from: string, what: string, why: string): void {
  const key = `${from}\u0000${what}\u0000${why}`
  const existing = omissions.get(key)
  if (existing) existing.count += 1
  else omissions.set(key, { from, what, why, count: 1 })
}

/** Options the child could never pass produce answers that say nothing about the bytes. */
function optionClass(options: Record<string, unknown> | undefined): 'plain' | 'cancel' | 'hostile' {
  if (!options || options.none) return 'plain'
  if (options.hostile) return 'hostile'
  if (options.signal === 'aborted') return 'cancel'
  if (options.signal === 'accessor' || options.signal === 'hostile') return 'hostile'
  if (options.deadlineAt === 'accessor') return 'hostile'
  if (
    typeof options.deadlineAt === 'number' &&
    typeof options.now === 'number' &&
    options.deadlineAt < options.now
  )
    return 'cancel'
  return 'plain'
}

function isFormat(value: unknown): value is Format {
  return typeof value === 'string' && formats.includes(value)
}

function addCandidate(source: string, format: Format, bytes: Buffer, origin: string): void {
  if (
    bytes.length < 4 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    bytes[2] !== 0x03 ||
    bytes[3] !== 0x04
  ) {
    // The request check refuses these before any parser runs, so no frame can exist for them.
    const test = origin.startsWith('exported: ') ? origin.slice('exported: '.length) : origin
    const arrow = test.indexOf(' > ')
    omit(
      arrow > 0 ? test.slice(0, arrow) : source,
      `${format} request whose bytes start ${bytes.subarray(0, 5).toString('hex')} instead of the ZIP magic [${arrow > 0 ? test.slice(arrow + 3) : origin}]`,
      'checkDocumentTextRequest refuses the file signature before any parser runs, so serializeDocumentTextRequest cannot build a frame (the main process answers INVALID without forking)'
    )
    return
  }
  const hash = sha256(bytes)
  const existing = candidates.find(
    (candidate) => candidate.format === format && sha256(candidate.bytes) === hash
  )
  if (existing) {
    if (!existing.also.includes(origin)) existing.also.push(origin)
    return
  }
  candidates.push({ source, format, bytes, origin, also: [] })
}

const CANCEL_WHY =
  'the answer would be CANCELLED (aborted signal or deadline in the past), which depends on options the child never passes'
const HOSTILE_OPTIONS_WHY =
  'the options object is an in-process construct (accessor property, Proxy or forged signal) that cannot cross the frame boundary'
const PDF_WHY =
  'PDF is out of scope: the Rust program answers EXECUTION_FAILED without parsing, and the old child needs the pdf.js runtime the corpus harness does not load'
const HOSTILE_WHY =
  'in-process object (Proxy, accessor, non-byte value or hostile label) that cannot cross the frame boundary; the frame parser rejects the equivalent before any parser runs'

for (const record of records) {
  const from = base(record.testPath)
  const name = record.testName ?? ''
  if (record.kind === 'extractDocumentText') {
    if (record.hostile) {
      omit(from, `extractDocumentText(<${record.hostile}>)`, HOSTILE_WHY)
    } else if (record.tooLarge) {
      omit(
        from,
        `request of ${record.length} bytes (sha256 ${record.sha256?.slice(0, 16)}), format ${String(record.format)}`,
        'above the 8 MiB input limit; a frame cannot be built'
      )
    } else if (optionClass(record.options) === 'cancel')
      omit(from, `extractDocumentText, format ${String(record.format)} [${name}]`, CANCEL_WHY)
    else if (optionClass(record.options) === 'hostile')
      omit(
        from,
        `extractDocumentText, format ${String(record.format)} [${name}]`,
        HOSTILE_OPTIONS_WHY
      )
    else if (record.format === 'pdf') omit(from, 'extractDocumentText with format pdf', PDF_WHY)
    else if (!isFormat(record.format))
      omit(from, `extractDocumentText with format ${String(record.format)}`, HOSTILE_WHY)
    else
      addCandidate(
        'dispatch',
        record.format,
        Buffer.from(record.bytes!, 'base64'),
        `exported: ${from} > ${name}`
      )
  } else if (record.kind === 'extractOoxmlText') {
    if (from !== 'ooxmlTextExtractor.test.ts') continue // inner call of extractDocumentText, counted there
    const label = record.jobId
    if (
      record.hostile ||
      typeof label !== 'string' ||
      !/^[a-f0-9]{32}$/.test(label) ||
      !isFormat(record.format)
    ) {
      const what = record.hostile
        ? `extractOoxmlText(<${record.hostile}>)`
        : `extractOoxmlText with jobId ${String(label).slice(0, 20)} / format ${String(record.format)}`
      omit(from, `${what} [${name}]`, HOSTILE_WHY)
    } else if (optionClass(record.options) === 'cancel')
      omit(from, `extractOoxmlText, format ${record.format} [${name}]`, CANCEL_WHY)
    else if (optionClass(record.options) === 'hostile')
      omit(from, `extractOoxmlText, format ${record.format} [${name}]`, HOSTILE_OPTIONS_WHY)
    else if (String(record.format) === 'pdf')
      omit(
        from,
        `extractOoxmlText with a pdf label [${name}]`,
        'the bytes carry the ZIP magic, so no pdf request can be framed; with the docx label the request check refuses the PDF magic before any parser runs'
      )
    else if (isFormat(record.format))
      addCandidate(
        'ooxml',
        record.format,
        Buffer.from(record.bytes!, 'base64'),
        `exported: ${from} > ${name}`
      )
  } else if (record.kind === 'zip') {
    if (from !== 'zipXmlReader.test.ts') continue // inner call of the extractors
    if (record.tooLarge) {
      omit(
        from,
        `createZipXmlReader with a ${record.length}-byte package [${name}]`,
        'a single 4 MiB + 1 entry cannot fit the 256 KiB frame limit; it tests the per-entry size limit (LIMIT)'
      )
    } else if (optionClass(record.options) === 'cancel')
      omit(from, `createZipXmlReader with a signal aborted during the read [${name}]`, CANCEL_WHY)
    else {
      const bytes = Buffer.from(record.bytes!, 'base64')
      for (const format of formats as readonly Format[])
        addCandidate(
          'zip',
          format,
          bytes,
          `exported: ${from} > ${name} (bytes fed to createZipXmlReader, wrapped as a ${format} request)`
        )
    }
  } else if (record.kind === 'xml-string' || record.kind === 'xml-bytes') {
    if (from !== 'zipXmlReader.test.ts') continue
    if (optionClass(record.options) === 'cancel') {
      omit(
        from,
        `parseBoundedXml(<${record.kind === 'xml-string' ? `string of ${record.xml!.length} chars` : 'bytes'}>) with a signal aborted during parsing [${name}]`,
        CANCEL_WHY
      )
      continue
    }
    const xml =
      record.kind === 'xml-string'
        ? record.xml!
        : Buffer.from(record.bytes!, 'base64').toString('utf8')
    const bytes = Buffer.from(
      makeZip([
        { name: '[Content_Types].xml', data: xml, compression: 'deflate' },
        {
          name: '_rels/.rels',
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
          compression: 'deflate'
        },
        {
          name: 'word/document.xml',
          data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>body</w:t></w:r></w:p></w:body></w:document>',
          compression: 'deflate'
        }
      ])
    )
    addCandidate(
      'xml',
      'docx',
      bytes,
      `exported: ${from} > ${name} (XML fed to parseBoundedXml, wrapped as [Content_Types].xml of a docx request)`
    )
  } else if (record.kind === 'request-frame') {
    if (record.frameKind !== 'string') {
      const why =
        record.frameKind === 'string-too-large'
          ? `request frame of ${record.frameBytes} bytes, above the 256 KiB corpus limit; it tests the ${record.frameBytes! > 11185324 ? 'frame' : 'payload'} budget of the wire parser`
          : 'not a string; only strings can be one frame on stdin'
      omit(from, `parseDocumentTextRequestFrame(<${record.frameKind}>) [${name}]`, why)
      continue
    }
    const frame = record.frame as string
    if (frame.includes('\n')) {
      omit(
        from,
        `request frame ending in a raw line feed [${name}]`,
        'contains a raw line feed; a frame is one line on stdin and cannot be stored as a frame file'
      )
      continue
    }
    const parsed = parseDocumentTextRequestFrame(frame)
    if (parsed.ok) {
      if (parsed.request.format === 'pdf')
        omit(from, 'valid request frame with format pdf', PDF_WHY)
      else
        addCandidate(
          'wire',
          parsed.request.format,
          Buffer.from(parsed.request.bytes),
          `exported: ${from} > ${name} (valid request frame, re-serialized with the corpus job id)`
        )
    } else {
      let format: string | null = null
      try {
        const value = JSON.parse(frame) as { format?: unknown }
        if (typeof value.format === 'string') format = value.format
      } catch {
        format = null
      }
      rawFrames.push({
        frame,
        format,
        origin: `exported: ${from} > ${name} (frame fed to parseDocumentTextRequestFrame as is)`
      })
    }
  }
}

omit(
  'documentWorkerRuntime.test.ts',
  'transferred ports, a second frame before the receipt, the 6 s watchdog, a non-string message',
  'worker state machine behaviour that is not a property of one request frame; the corpus records single frames only'
)
omit(
  'documentTextExtractor.validation.test.ts',
  'extractOoxmlText and extractPdfText are replaced by mocks in this file',
  'the bytes the file feeds never reach the real implementation there; the corpus runs the real implementation on the same three inputs (format label + ZIP magic) and keeps the results'
)
omit(
  'generate/generate_files.py > docx-encrypted-agile.bin',
  'ECMA-376 agile encryption (msoffcrypto-tool) of a valid document, 27648 bytes, OLE compound file D0 CF 11 E0',
  'an encrypted Office file is not a ZIP container; checkDocumentTextRequest refuses it before any frame exists (the main process answers INVALID without forking), so there is no request frame to record'
)

const byExtension: Record<string, Format> = { '.docm': 'docx', '.xlsm': 'xlsx', '.pptm': 'pptx' }
for (const { file, format, description } of generated) {
  const bytes = fs.readFileSync(path.join(work, 'generated', file))
  const actual = format ?? byExtension[path.extname(file).toLowerCase()]
  if (!actual) continue
  addCandidate(
    'gen',
    actual,
    bytes,
    `generated: generate/generate_files.py > ${description} (${file})`
  )
}

// --------------------------------------------------------------------------------------
// job ids, case ids, frames
// --------------------------------------------------------------------------------------

const jobIdFor = (format: string, bytes: Buffer): string =>
  sha256(Buffer.concat([Buffer.from(format, 'utf8'), Buffer.from([0]), bytes])).slice(0, 32)

const cases: Array<Case & { request: Buffer; response: Buffer | null; source: string }> = []
const usedIds = new Set<string>()
function claimId(id: string): string {
  if (usedIds.has(id)) throw new Error(`case id collision: ${id}`)
  usedIds.add(id)
  return id
}

function serialize(format: Format, bytes: Buffer): string {
  try {
    return serializeDocumentTextRequest({
      protocol: DOCUMENT_TEXT_PROTOCOL,
      jobId: jobIdFor(format, bytes),
      format,
      bytes: new Uint8Array(bytes)
    })
  } catch (error) {
    throw new Error(
      `cannot frame ${format} request of ${bytes.length} bytes starting ${bytes.subarray(0, 8).toString('hex')}: ${String(error)}`
    )
  }
}

for (const candidate of candidates) {
  const frame = serialize(candidate.format, candidate.bytes)
  const request = Buffer.from(frame, 'utf8')
  const jobId = jobIdFor(candidate.format, candidate.bytes)
  if (request.length > MAX_FRAME_BYTES) {
    omit(
      'corpus builder',
      `${candidate.format} request of ${request.length} frame bytes (sha256 ${sha256(candidate.bytes).slice(0, 16)})`,
      `above the 256 KiB corpus limit; it tests: ${candidate.origin}`
    )
    continue
  }
  const origin = [candidate.origin, ...candidate.also.map((other) => `also: ${other}`)].join('; ')
  cases.push({
    id: claimId(`${candidate.source}-${candidate.format}-${jobId.slice(0, 16)}`),
    format: candidate.format,
    origin,
    expect: 'answer',
    requestSha256: sha256(request),
    request,
    response: null,
    source: candidate.source
  })
}
const seenFrames = new Set<string>()
for (const raw of rawFrames) {
  const request = Buffer.from(raw.frame, 'utf8')
  if (request.length > MAX_FRAME_BYTES) {
    omit('corpus builder', `frame of ${request.length} bytes`, 'above the 256 KiB corpus limit')
    continue
  }
  if (seenFrames.has(raw.frame)) continue
  seenFrames.add(raw.frame)
  cases.push({
    id: claimId(`wire-${sha256(request).slice(0, 16)}`),
    format: raw.format && isFormat(raw.format) ? raw.format : raw.format === 'pdf' ? 'pdf' : null,
    origin: raw.origin,
    expect: 'exit-2',
    requestSha256: sha256(request),
    request,
    response: null,
    source: 'wire'
  })
}

// --------------------------------------------------------------------------------------
// the old implementation answers
// --------------------------------------------------------------------------------------

async function runOnce(frame: string): Promise<{ exit?: number; response?: string }> {
  const port = new EventEmitter() as EventEmitter & DocumentWorkerPort
  const outcome: { exit?: number; response?: string } = {}
  port.postMessage = (message: string) => {
    outcome.response = message
  }
  runDocumentWorker(
    port,
    (code) => (outcome.exit = code),
    async () => {
      throw new Error('the pdf runtime is not part of the corpus')
    }
  )
  port.emit('message', { data: frame })
  const deadline = Date.now() + 30_000
  while (outcome.exit === undefined && outcome.response === undefined) {
    if (Date.now() > deadline)
      throw new Error(`worker did not settle for frame of ${frame.length} chars`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  if (outcome.response !== undefined) {
    port.emit('message', { data: 'ACK' })
    if (outcome.exit !== 0) throw new Error('worker did not exit 0 after ACK')
  }
  return outcome
}

for (const item of cases) {
  const outcome = await runOnce(item.request.toString('utf8'))
  if (outcome.response !== undefined) {
    item.response = Buffer.from(outcome.response, 'utf8')
    const parsed = JSON.parse(outcome.response) as { ok: boolean; code?: string }
    item.ok = parsed.ok
    if (!parsed.ok) item.code = parsed.code
  } else if (outcome.exit !== 2)
    throw new Error(`unexpected exit code ${outcome.exit} for ${item.id}`)
  else item.expect = 'exit-2'
  if (item.expect === 'exit-2' && item.response) throw new Error(`exit-2 case answered: ${item.id}`)
}

// --------------------------------------------------------------------------------------
// write
// --------------------------------------------------------------------------------------

fs.rmSync(casesDir, { recursive: true, force: true })
fs.mkdirSync(casesDir, { recursive: true })
cases.sort((left, right) => left.id.localeCompare(right.id, 'en'))
const manifestCases: Case[] = []
for (const item of cases) {
  fs.writeFileSync(path.join(casesDir, `${item.id}.request.frame`), item.request)
  // Key order matters: the manifest is compared byte for byte after rebuilds.
  const entry: Case =
    item.expect === 'answer'
      ? {
          id: item.id,
          format: item.format,
          origin: item.origin,
          expect: item.expect,
          ok: item.ok,
          ...(item.ok ? {} : { code: item.code }),
          requestSha256: item.requestSha256,
          responseSha256: sha256(item.response!)
        }
      : {
          id: item.id,
          format: item.format,
          origin: item.origin,
          expect: item.expect,
          requestSha256: item.requestSha256
        }
  if (item.expect === 'answer') {
    fs.writeFileSync(path.join(casesDir, `${item.id}.response.frame`), item.response!)
  }
  manifestCases.push(entry)
}
const omitted = [...omissions.values()]
  .sort(
    (left, right) =>
      left.from.localeCompare(right.from, 'en') || left.what.localeCompare(right.what, 'en')
  )
  .map(({ from, what, why, count }) =>
    count > 1 ? { from, what, why, count } : { from, what, why }
  )
const manifest = { protocol: 'magicpot-document-text-corpus/v1', cases: manifestCases, omitted }
fs.writeFileSync(path.join(corpus, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

const stats = {
  cases: cases.length,
  bySource: count(cases, (item) => item.source),
  byFormat: count(cases, (item) => String(item.format)),
  byResult: count(cases, (item) =>
    item.expect === 'exit-2' ? 'exit-2' : item.ok ? 'ok' : String(item.code)
  ),
  bySourceAndFormat: count(cases, (item) => `${item.source}/${item.format}`),
  bySourceAndResult: count(
    cases,
    (item) => `${item.source}/${item.expect === 'exit-2' ? 'exit-2' : item.ok ? 'ok' : item.code}`
  ),
  omitted: omitted.length,
  requestBytes: cases.reduce((sum, item) => sum + item.request.length, 0),
  responseBytes: cases.reduce((sum, item) => sum + (item.response?.length ?? 0), 0)
}
fs.writeFileSync(
  path.join(work, 'stats.json'),
  `${JSON.stringify({ ...stats, manifest, omitted }, null, 1)}\n`
)
process.stdout.write(`${JSON.stringify({ ...stats, omitted: omitted.length }, null, 1)}\n`)

function count<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const result: Record<string, number> = {}
  for (const item of items) result[key(item)] = (result[key(item)] ?? 0) + 1
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'en')))
}

process.exit(0)
