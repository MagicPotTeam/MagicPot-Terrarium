// Side recorder for the corpus capture run. It wraps the modules under test with `vi.mock`,
// copies every input before the real implementation sees it, appends one JSON line per call to
// the folder named by MAGICPOT_CORPUS_RECORD_DIR, and then calls the real implementation with the
// very same arguments. Test files are run unchanged.
//
// Inputs that cannot cross the worker boundary (Proxies, accessors, non-byte objects) are only
// classified, never read, so the traps the tests plant are not sprung by the recorder.
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { Buffer } from 'node:buffer'
import { types } from 'node:util'
import { expect, vi } from 'vitest'

type Json = Record<string, unknown>

/** Payloads above this size are only described; the corpus omits them anyway. */
const MAX_RECORDED_BYTES = 512 * 1024

const recordDir =
  process.env.MAGICPOT_CORPUS_RECORD_DIR ??
  path.join(process.env.TEMP ?? '/tmp', `magicpot-corpus-records-${process.pid}`)
const recordFile = path.join(
  recordDir,
  `records-${process.pid}-${randomBytes(4).toString('hex')}.jsonl`
)

// The node configuration replaces node:fs with an in-memory file system; the recorder needs the
// real one and must not be affected by that mock.
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')
realFs.mkdirSync(recordDir, { recursive: true })

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype)
const arrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!
const byteOffsetGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!
const byteLengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!

function emit(record: Json): void {
  const state = expect.getState()
  const line = JSON.stringify({
    ...record,
    testPath: state.testPath ?? null,
    testName: state.currentTestName ?? null
  })
  realFs.appendFileSync(recordFile, `${line}\n`)
}

/** A string, or the typeof of whatever else came in. Never coerces. */
function label(value: unknown): string {
  return typeof value === 'string' ? value : `<${value === null ? 'null' : typeof value}>`
}

/** Base64 when the payload is small enough to keep, otherwise its length and digest. */
function encodeBytes(
  copy: Uint8Array
): { bytes: string } | { tooLarge: true; length: number; sha256: string } {
  if (copy.length <= MAX_RECORDED_BYTES) return { bytes: Buffer.from(copy).toString('base64') }
  return {
    tooLarge: true,
    length: copy.length,
    sha256: createHash('sha256').update(copy).digest('hex')
  }
}

/** Intrinsic copy of a typed array: own property shadows never run, Proxy inputs are refused. */
function copyBytes(value: unknown): { bytes: string } | { hostile: string } {
  if (
    value === null ||
    typeof value !== 'object' ||
    types.isProxy(value) ||
    !types.isUint8Array(value)
  )
    return {
      hostile: value === null ? 'null' : typeof value === 'object' ? 'object' : typeof value
    }
  const buffer = Reflect.apply(arrayBufferGetter, value, [])
  const offset = Reflect.apply(byteOffsetGetter, value, [])
  const length = Reflect.apply(byteLengthGetter, value, [])
  const copy = new Uint8Array(buffer, offset, length).slice()
  return encodeBytes(copy)
}

function describeOptions(options: unknown): Json {
  if (options === undefined) return { none: true }
  if (options === null || typeof options !== 'object' || types.isProxy(options))
    return { hostile: 'options' }
  const descriptor = (key: string): PropertyDescriptor | undefined =>
    Object.getOwnPropertyDescriptor(options, key)
  const signal = descriptor('signal')
  const deadline = descriptor('deadlineAt')
  const described: Json = { keys: Reflect.ownKeys(options).map(String) }
  if (signal && 'value' in signal) {
    const value = signal.value
    if (value === undefined) described.signal = 'none'
    else if (types.isProxy(value) || Object.getPrototypeOf(value) !== AbortSignal.prototype)
      described.signal = 'hostile'
    else described.signal = value.aborted ? 'aborted' : 'live'
  } else if (signal) described.signal = 'accessor'
  else described.signal = 'none'
  if (deadline && 'value' in deadline) {
    described.deadlineAt = typeof deadline.value === 'number' ? deadline.value : null
    described.now = Date.now()
  } else if (deadline) described.deadlineAt = 'accessor'
  else described.deadlineAt = 'none'
  return described
}

vi.mock(
  '../../../../app/src/main/agentLocalFiles/documents/ooxmlTextExtractor',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../../app/src/main/agentLocalFiles/documents/ooxmlTextExtractor')
      >()
    return {
      ...actual,
      async extractOoxmlText(...args: Parameters<typeof actual.extractOoxmlText>) {
        emit({
          kind: 'extractOoxmlText',
          jobId: label(args[1]),
          format: label(args[2]),
          ...copyBytes(args[0]),
          options: describeOptions(args[3])
        })
        return actual.extractOoxmlText(...args)
      }
    }
  }
)

vi.mock(
  '../../../../app/src/main/agentLocalFiles/documents/zipXmlReader',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../../app/src/main/agentLocalFiles/documents/zipXmlReader')
      >()
    return {
      ...actual,
      createZipXmlReader(...args: Parameters<typeof actual.createZipXmlReader>) {
        emit({
          kind: 'zip',
          format: args[1]?.format ?? 'auto',
          ...copyBytes(args[0]),
          options: describeOptions(args[1])
        })
        return actual.createZipXmlReader(...args)
      },
      parseBoundedXml(
        ...args: Parameters<typeof actual.parseBoundedXml>
      ): ReturnType<typeof actual.parseBoundedXml> {
        const input = args[0]
        if (typeof input === 'string') {
          emit({ kind: 'xml-string', xml: input, options: describeOptions(args[2]) })
        } else {
          emit({ kind: 'xml-bytes', ...copyBytes(input), options: describeOptions(args[2]) })
        }
        return actual.parseBoundedXml(...args)
      }
    }
  }
)

vi.mock(
  '../../../../app/src/main/agentLocalFiles/documents/documentWorkerWire',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../../app/src/main/agentLocalFiles/documents/documentWorkerWire')
      >()
    return {
      ...actual,
      parseDocumentTextRequestFrame(
        ...args: Parameters<typeof actual.parseDocumentTextRequestFrame>
      ) {
        const frame = args[0]
        emit({
          kind: 'request-frame',
          frame:
            typeof frame === 'string' && Buffer.byteLength(frame, 'utf8') <= MAX_RECORDED_BYTES
              ? frame
              : null,
          frameKind:
            typeof frame === 'string'
              ? Buffer.byteLength(frame, 'utf8') <= MAX_RECORDED_BYTES
                ? 'string'
                : 'string-too-large'
              : types.isProxy(frame)
                ? 'proxy'
                : typeof frame,
          frameBytes: typeof frame === 'string' ? Buffer.byteLength(frame, 'utf8') : null
        })
        return actual.parseDocumentTextRequestFrame(...args)
      }
    }
  }
)

vi.mock(
  '../../../../app/src/main/agentLocalFiles/documents/documentTextExtractor',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../../app/src/main/agentLocalFiles/documents/documentTextExtractor')
      >()
    return {
      ...actual,
      async extractDocumentText(...args: Parameters<typeof actual.extractDocumentText>) {
        const value = args[0]
        let format: unknown = null
        let bytes: { bytes: string } | { hostile: string } = { hostile: 'none' }
        if (value !== null && typeof value === 'object' && !types.isProxy(value)) {
          const formatDescriptor = Object.getOwnPropertyDescriptor(value, 'format')
          const bytesDescriptor = Object.getOwnPropertyDescriptor(value, 'bytes')
          if (formatDescriptor && 'value' in formatDescriptor)
            format = label(formatDescriptor.value)
          else format = '<accessor-or-missing>'
          if (bytesDescriptor && 'value' in bytesDescriptor)
            bytes = copyBytes(bytesDescriptor.value)
          else bytes = { hostile: 'bytes-accessor-or-missing' }
        } else bytes = { hostile: 'value-not-object-or-proxy' }
        emit({
          kind: 'extractDocumentText',
          format,
          ...bytes,
          options: describeOptions(args[1])
        })
        return actual.extractDocumentText(...args)
      }
    }
  }
)
