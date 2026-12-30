import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentProcessOutcome } from './documentProcessSupervisor'
import type { DocumentRustChild } from './documentRustProcess'
import {
  DOCUMENT_TEXT_PROTOCOL,
  type DocumentTextFailureCode,
  type DocumentTextLocator,
  type DocumentTextRequest
} from './documentSchema'
import { officeFixtures } from './__fixtures__/officeFixtures'

vi.unmock('fs')
vi.unmock('node:fs')
vi.mock('electron', () => ({ app: {}, utilityProcess: {} }))

const mocks = vi.hoisted(() => ({
  legacyFactory: vi.fn(),
  rustFactory: vi.fn(),
  getConfig: vi.fn(),
  config: { engine: 'ts' as unknown },
  actualRustFactory:
    undefined as unknown as typeof import('./documentRustProcess').createDocumentRustExtractor
}))

// The legacy engine is always the one the utility adapter exports; here it is a scripted stand-in.
vi.mock('./documentUtilityProcess', () => ({
  documentUtilityEnvironment: () => ({ LANG: 'C' }),
  createDocumentUtilityExtractor: mocks.legacyFactory
}))
// The Rust helper is scripted too; the integration cases below hand the real adapter to the factory.
vi.mock('./documentRustProcess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./documentRustProcess')>()
  mocks.actualRustFactory = actual.createDocumentRustExtractor
  return { ...actual, createDocumentRustExtractor: mocks.rustFactory }
})
vi.mock('../../config/config', () => ({ getConfig: mocks.getConfig }))

import {
  DOCUMENT_TEXT_ENGINE_ENV,
  createDocumentExtractor,
  resetDocumentTextRustHealthForTest,
  resolveDocumentTextEngine,
  type DocumentTextDifference
} from './documentExtractorSelector'

const JOB_ID = '0123456789abcdef0123456789abcdef'
const SECRET = 'synthetic document wording that must never reach a log line'
const fixturePath = path.resolve(
  process.cwd(),
  'packages/app/src/main/agentLocalFiles/documents/__fixtures__/documentRustFixture.mjs'
)

type Scripted = DocumentProcessOutcome | ((signal: AbortSignal) => Promise<DocumentProcessOutcome>)

type Success = Extract<DocumentProcessOutcome, { ok: true }>
function success(text: string, format: DocumentTextRequest['format'] = 'docx'): Success {
  const locator: DocumentTextLocator =
    format === 'xlsx'
      ? { kind: 'xlsx-cell', sheet: 1, cell: 'A1' }
      : format === 'pptx'
        ? { kind: 'pptx-shape', slide: 1, shape: 0, paragraph: 0 }
        : { kind: 'docx-paragraph', part: 'word/document.xml', paragraph: 0 }
  return {
    protocol: DOCUMENT_TEXT_PROTOCOL,
    jobId: JOB_ID,
    ok: true,
    format,
    segments: [{ text, locator }],
    truncated: false,
    warnings: []
  }
}
function failure(code: DocumentTextFailureCode, format: DocumentTextRequest['format'] = 'docx') {
  return { protocol: DOCUMENT_TEXT_PROTOCOL, jobId: JOB_ID, ok: false as const, format, code }
}
const request = (format: DocumentTextRequest['format'] = 'docx'): DocumentTextRequest => ({
  protocol: DOCUMENT_TEXT_PROTOCOL,
  jobId: JOB_ID,
  format,
  bytes: officeFixtures()[format as 'docx' | 'xlsx' | 'pptx'] ?? officeFixtures().docx
})

interface ScriptedExtractor {
  extract: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  state: {
    calls: DocumentTextRequest[]
    disposed: boolean
    report?: (attempt: { started: boolean; outcome: DocumentProcessOutcome }) => void
  }
}
function scripted(script: Scripted[] = []): ScriptedExtractor {
  const state: ScriptedExtractor['state'] = { calls: [], disposed: false }
  const extractor: ScriptedExtractor = {
    state,
    extract: vi.fn(async (next: DocumentTextRequest, signal: AbortSignal) => {
      state.calls.push(next)
      const step = script.shift()
      if (step === undefined) throw new Error('No scripted outcome left')
      const outcome = typeof step === 'function' ? await step(signal) : step
      state.report?.({ started: true, outcome })
      return outcome
    }),
    dispose: vi.fn(() => {
      state.disposed = true
    })
  }
  return extractor
}
function setup(
  legacyScript: Scripted[] = [success('legacy text')],
  rustScript: Scripted[] = [success('rust text')]
) {
  const legacy = scripted(legacyScript)
  const rust = scripted(rustScript)
  mocks.legacyFactory.mockImplementation(() => ({
    extract: legacy.extract,
    dispose: legacy.dispose
  }))
  mocks.rustFactory.mockImplementation(
    (options: {
      report?: (attempt: { started: boolean; outcome: DocumentProcessOutcome }) => void
    }) => {
      rust.state.report = options.report
      return { extract: rust.extract, dispose: rust.dispose }
    }
  )
  return { legacy, rust }
}

let info: ReturnType<typeof vi.spyOn>
let warn: ReturnType<typeof vi.spyOn>
const logged = () => [...info.mock.calls, ...warn.mock.calls].map((call) => String(call[0]))
const create = (options: Parameters<typeof createDocumentExtractor>[0] = {}) =>
  createDocumentExtractor({ isPackaged: () => false, ...options })

beforeEach(() => {
  resetDocumentTextRustHealthForTest()
  mocks.legacyFactory.mockReset()
  mocks.rustFactory.mockReset()
  mocks.config.engine = 'ts'
  mocks.getConfig.mockImplementation(() => ({
    document_text_config: { engine: mocks.config.engine }
  }))
  delete process.env[DOCUMENT_TEXT_ENGINE_ENV]
  info = vi.spyOn(console, 'info').mockImplementation(() => {})
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  delete process.env[DOCUMENT_TEXT_ENGINE_ENV]
})

describe('document text engine selection', () => {
  it('reads the environment first, then the configuration, and treats anything else as ts', () => {
    expect(resolveDocumentTextEngine({}, false)).toBe('ts')
    mocks.config.engine = 'rust'
    expect(resolveDocumentTextEngine({}, false)).toBe('rust')
    expect(resolveDocumentTextEngine({ [DOCUMENT_TEXT_ENGINE_ENV]: 'shadow' }, false)).toBe(
      'shadow'
    )
    expect(resolveDocumentTextEngine({ [DOCUMENT_TEXT_ENGINE_ENV]: ' RUST ' }, false)).toBe('rust')
    expect(resolveDocumentTextEngine({ [DOCUMENT_TEXT_ENGINE_ENV]: 'banana' }, false)).toBe('rust')
    mocks.config.engine = 'RUST'
    expect(resolveDocumentTextEngine({}, false)).toBe('ts')
    mocks.config.engine = 'shadow'
    expect(resolveDocumentTextEngine({}, true)).toBe('ts')
    expect(resolveDocumentTextEngine({ [DOCUMENT_TEXT_ENGINE_ENV]: 'shadow' }, true)).toBe('ts')
    expect(resolveDocumentTextEngine({ [DOCUMENT_TEXT_ENGINE_ENV]: 'rust' }, true)).toBe('rust')
  })

  it('is ts by default: the legacy engine alone answers, exactly as before', async () => {
    const { legacy, rust } = setup()
    const extractor = create()
    expect(mocks.legacyFactory).toHaveBeenCalledTimes(1)
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: true,
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(rust.extract).not.toHaveBeenCalled()
    expect(logged()).toEqual([])
  })

  it('uses the Rust helper alone when the configuration says rust', async () => {
    mocks.config.engine = 'rust'
    const { legacy, rust } = setup()
    const extractor = create()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'rust text' }]
      }
    )
    expect(legacy.extract).not.toHaveBeenCalled()
    expect(rust.extract).toHaveBeenCalledTimes(1)
  })

  it('lets the environment variable override the configuration in both directions', async () => {
    mocks.config.engine = 'rust'
    process.env[DOCUMENT_TEXT_ENGINE_ENV] = 'ts'
    const { legacy, rust } = setup()
    const extractor = create()
    await extractor.extract(request(), new AbortController().signal)
    expect(legacy.extract).toHaveBeenCalledTimes(1)
    expect(rust.extract).not.toHaveBeenCalled()
    mocks.config.engine = 'ts'
    process.env[DOCUMENT_TEXT_ENGINE_ENV] = 'rust'
    await extractor.extract(request(), new AbortController().signal)
    expect(legacy.extract).toHaveBeenCalledTimes(1)
    expect(rust.extract).toHaveBeenCalledTimes(1)
  })

  it('reads the switch again for every file, so no restart is needed', async () => {
    const { legacy, rust } = setup([success('legacy text'), success('legacy text')])
    const extractor = create()
    await extractor.extract(request(), new AbortController().signal)
    mocks.config.engine = 'rust'
    await extractor.extract(request(), new AbortController().signal)
    expect(legacy.extract).toHaveBeenCalledTimes(1)
    expect(rust.extract).toHaveBeenCalledTimes(1)
  })

  it('runs shadow as ts in a packaged application', async () => {
    mocks.config.engine = 'shadow'
    const { legacy, rust } = setup()
    const extractor = createDocumentExtractor({ isPackaged: () => true })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(rust.extract).not.toHaveBeenCalled()
    expect(logged()).toEqual([])
  })

  it.each(['rust', 'shadow'] as const)(
    'always sends pdf to the legacy engine when the switch says %s',
    async (engine) => {
      process.env[DOCUMENT_TEXT_ENGINE_ENV] = engine
      const { legacy, rust } = setup()
      const extractor = create()
      await extractor.extract(request('pdf'), new AbortController().signal)
      expect(legacy.extract).toHaveBeenCalledTimes(1)
      expect(rust.extract).not.toHaveBeenCalled()
    }
  )

  it('keeps one extraction at a time: a second request gets LIMIT, a disposed extractor EXECUTION_FAILED', async () => {
    let release!: (outcome: DocumentProcessOutcome) => void
    const { legacy, rust } = setup([
      () => new Promise<DocumentProcessOutcome>((resolve) => (release = resolve))
    ])
    const extractor = create()
    const first = extractor.extract(request(), new AbortController().signal)
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toEqual({
      ok: false,
      code: 'LIMIT'
    })
    release(success('legacy text'))
    await expect(first).resolves.toMatchObject({ ok: true })
    extractor.dispose()
    expect(legacy.dispose).toHaveBeenCalledTimes(1)
    expect(rust.dispose).toHaveBeenCalledTimes(1)
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toEqual({
      ok: false,
      code: 'EXECUTION_FAILED'
    })
  })
})

describe('rust engine fallback rules', () => {
  beforeEach(() => {
    process.env[DOCUMENT_TEXT_ENGINE_ENV] = 'rust'
  })

  it('(a) uses the legacy engine at once when the helper could not be started', async () => {
    const { legacy, rust } = setup([success('legacy text')], [failure('EXECUTION_FAILED')])
    const extractor = create()
    // The scripted helper reports a start like every real one; this one never came up.
    rust.extract.mockImplementationOnce(async () => {
      rust.state.report?.({ started: false, outcome: failure('EXECUTION_FAILED') })
      return failure('EXECUTION_FAILED')
    })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(legacy.extract).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toBe(
      '[DocumentText] rust engine fell back to the TypeScript engine category=not-started consecutive=1'
    )
  })

  it.each(['EXECUTION_FAILED', 'TIMEOUT', 'CANCELLED'] as const)(
    '(b) reruns with the legacy engine when the helper answers %s and the caller did not cancel',
    async (code) => {
      const { legacy, rust } = setup([success('legacy text')], [failure(code)])
      const extractor = create()
      await expect(
        extractor.extract(request(), new AbortController().signal)
      ).resolves.toMatchObject({
        ok: true,
        segments: [{ text: 'legacy text' }]
      })
      expect(legacy.extract).toHaveBeenCalledTimes(1)
      expect(rust.extract).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toMatch(
        new RegExp(
          `category=${code === 'TIMEOUT' ? 'timeout' : code === 'CANCELLED' ? 'cancelled' : 'failed'} consecutive=1$`
        )
      )
    }
  )

  it.each([
    success('rust text'),
    failure('UNSUPPORTED'),
    failure('INVALID'),
    failure('LIMIT'),
    failure('NO_TEXT')
  ] as DocumentProcessOutcome[])(
    '(c) takes a real answer from the helper as the result without rerunning: $code',
    async (outcome) => {
      const { legacy, rust } = setup([success('legacy text')], [outcome])
      const extractor = create()
      await expect(extractor.extract(request(), new AbortController().signal)).resolves.toEqual(
        outcome
      )
      expect(legacy.extract).not.toHaveBeenCalled()
      expect(logged()).toEqual([])
    }
  )

  it('(d) does not rerun when the caller cancelled, whatever the helper reported', async () => {
    let controller = new AbortController()
    const { legacy, rust } = setup(
      [success('legacy text')],
      [
        () => {
          controller.abort()
          return Promise.resolve(failure('CANCELLED'))
        },
        () => {
          controller.abort()
          return Promise.resolve(failure('EXECUTION_FAILED'))
        }
      ]
    )
    const extractor = create()
    await expect(extractor.extract(request(), controller.signal)).resolves.toMatchObject({
      ok: false,
      code: 'CANCELLED'
    })
    controller = new AbortController()
    await expect(extractor.extract(request(), controller.signal)).resolves.toMatchObject({
      ok: false,
      code: 'EXECUTION_FAILED'
    })
    expect(legacy.extract).not.toHaveBeenCalled()
    expect(logged()).toEqual([])
  })

  it('resets the count on a good answer and stops using the helper after three consecutive faults', async () => {
    const { legacy, rust } = setup(
      Array.from({ length: 7 }, () => success('legacy text')),
      [
        failure('TIMEOUT'),
        failure('EXECUTION_FAILED'),
        success('rust text'),
        failure('TIMEOUT'),
        failure('TIMEOUT'),
        failure('CANCELLED'),
        success('rust text')
      ]
    )
    const extractor = create()
    for (let round = 0; round < 2; round += 1) {
      await extractor.extract(request(), new AbortController().signal)
      await extractor.extract(request(), new AbortController().signal)
      await expect(
        extractor.extract(request(), new AbortController().signal)
      ).resolves.toMatchObject({
        segments: [{ text: round === 0 ? 'rust text' : 'legacy text' }]
      })
    }
    expect(warn).toHaveBeenCalledTimes(5)
    expect(warn.mock.calls.map((call) => String(call[0])).slice(-2)).toEqual([
      '[DocumentText] rust engine fell back to the TypeScript engine category=timeout consecutive=2',
      '[DocumentText] rust engine fell back to the TypeScript engine category=cancelled consecutive=3 disabled=true'
    ])
    // Three faults in a row: from here on the helper is not started any more.
    const started = rust.extract.mock.calls.length
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(rust.extract).toHaveBeenCalledTimes(started)
    expect(legacy.extract).toHaveBeenCalledTimes(6)
    // The count belongs to the run, not to the extractor: a new one skips the helper too.
    const other = create()
    await expect(other.extract(request(), new AbortController().signal)).resolves.toMatchObject({
      segments: [{ text: 'legacy text' }]
    })
    expect(rust.extract).toHaveBeenCalledTimes(started)
    expect(legacy.extract).toHaveBeenCalledTimes(7)
  })
})

describe('shadow engine', () => {
  beforeEach(() => {
    process.env[DOCUMENT_TEXT_ENGINE_ENV] = 'shadow'
  })

  it('runs the legacy engine first, then the helper, and returns the legacy result', async () => {
    const order: string[] = []
    const { legacy, rust } = setup(
      [() => (order.push('legacy'), Promise.resolve(success('legacy text')))],
      [() => (order.push('rust'), Promise.resolve(success('legacy text')))]
    )
    const extractor = create()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(order).toEqual(['legacy', 'rust'])
    expect(info).toHaveBeenCalledTimes(1)
    const [line] = logged()
    expect(line).toMatch(
      /^\[DocumentText\] shadow compare format=docx size=<=64KiB legacy=ok rust=ok difference=identical legacyTextLength=11 rustTextLength=11 legacyMs=\d+ rustMs=\d+$/
    )
  })

  const differences: Array<
    [DocumentTextDifference, DocumentProcessOutcome, DocumentProcessOutcome]
  > = [
    ['text-differs', success('legacy text'), success('rust text')],
    [
      'segments-differ',
      success('legacy text'),
      {
        ...success('legacy'),
        segments: [
          {
            text: 'legacy',
            locator: { kind: 'docx-paragraph', part: 'word/document.xml', paragraph: 0 }
          },
          {
            text: ' text',
            locator: { kind: 'docx-paragraph', part: 'word/document.xml', paragraph: 1 }
          }
        ]
      }
    ],
    ['truncation-differs', success('legacy text'), { ...success('legacy text'), truncated: true }],
    ['outcome-differs', success('legacy text'), failure('LIMIT')],
    ['code-differs', failure('NO_TEXT'), failure('UNSUPPORTED')]
  ]
  it.each(differences)(
    'classifies the difference %s',
    async (difference, legacyOutcome, rustOutcome) => {
      const { legacy, rust } = setup([legacyOutcome], [rustOutcome])
      const extractor = create()
      await expect(extractor.extract(request(), new AbortController().signal)).resolves.toEqual(
        legacyOutcome
      )
      expect(info).toHaveBeenCalledTimes(1)
      const line = logged()[0]
      expect(line).toContain(`difference=${difference}`)
      expect(line).toMatch(/legacy=(ok|[A-Z_]+) rust=(ok|[A-Z_]+)/)
      expect(line).toMatch(/legacyTextLength=\d+ rustTextLength=\d+/)
      expect(line).toMatch(/legacyMs=\d+ rustMs=\d+$/)
      if (difference === 'outcome-differs') expect(line).toContain('legacy=ok rust=LIMIT')
      if (difference === 'code-differs') expect(line).toContain('legacy=NO_TEXT rust=UNSUPPORTED')
      if (difference === 'truncation-differs')
        expect(line).toContain('legacyTextLength=11 rustTextLength=11')
      if (difference === 'outcome-differs') expect(line).toContain('rustTextLength=0')
    }
  )

  it('records the format and a coarse size class only, never text, paths, names or hashes', async () => {
    const { legacy, rust } = setup(
      [{ ...success(SECRET), truncated: true, warnings: ['output-truncated'] }],
      [success(SECRET)]
    )
    const extractor = create()
    await extractor.extract(request('xlsx'), new AbortController().signal)
    const line = logged()[0]
    expect(line).toContain(
      'format=xlsx size=<=64KiB legacy=ok rust=ok difference=truncation-differs'
    )
    const everything = JSON.stringify([...info.mock.calls, ...warn.mock.calls])
    for (const forbidden of [
      SECRET,
      'synthetic',
      'wording',
      JOB_ID,
      'word/document.xml',
      'bounded',
      '.xlsx',
      'document-text-truncated',
      Buffer.from(officeFixtures().xlsx).toString('base64').slice(0, 24)
    ]) {
      expect(everything.includes(forbidden)).toBe(false)
    }
    expect(everything).not.toMatch(/[A-Fa-f0-9]{64}/)
    expect(everything).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/tmp\//)
  })

  it('does not run or compare the helper when the caller cancelled', async () => {
    const controller = new AbortController()
    const { legacy, rust } = setup([
      () => {
        controller.abort()
        return Promise.resolve(failure('CANCELLED'))
      }
    ])
    const extractor = create()
    await expect(extractor.extract(request(), controller.signal)).resolves.toMatchObject({
      ok: false,
      code: 'CANCELLED'
    })
    expect(rust.extract).not.toHaveBeenCalled()
    expect(logged()).toEqual([])
  })
})

describe('rust engine with the real helper adapter', () => {
  beforeEach(() => {
    process.env[DOCUMENT_TEXT_ENGINE_ENV] = 'rust'
  })
  let helperRoot: string
  beforeEach(() => {
    helperRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-document-selector-'))
  })
  afterEach(() => {
    fs.rmSync(helperRoot, { recursive: true, force: true })
  })
  function withHelper(mode: () => string) {
    const program = path.join(helperRoot, 'magicpot-document-text.exe')
    fs.writeFileSync(program, 'synthetic helper program')
    fs.writeFileSync(
      `${program}.sha256`,
      `${createHash('sha256').update('synthetic helper program').digest('hex')}\n`
    )
    mocks.rustFactory.mockImplementation((options: object) =>
      mocks.actualRustFactory({
        ...options,
        candidates: () => [program],
        spawn: (_program: string, _args: readonly string[], spawnOptions: object) =>
          spawn(
            process.execPath,
            [fixturePath, mode()],
            spawnOptions as Parameters<typeof spawn>[2]
          ) as unknown as DocumentRustChild
      })
    )
  }

  it('falls back with category not-started when the helper is not installed', async () => {
    const { legacy } = setup([success('legacy text')])
    const program = path.join(helperRoot, 'missing', 'magicpot-document-text.exe')
    mocks.rustFactory.mockImplementation((options: object) =>
      mocks.actualRustFactory({ ...options, candidates: () => [program] })
    )
    const extractor = create()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(String(warn.mock.calls[0][0])).toMatch(/category=not-started consecutive=1$/)
  })

  it('falls back with category failed when the started helper crashes', async () => {
    const { legacy } = setup([success('legacy text'), success('legacy text')])
    withHelper(() => 'crash')
    const extractor = create()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'legacy text' }]
      }
    )
    expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
      '[DocumentText] rust engine fell back to the TypeScript engine category=failed consecutive=1',
      '[DocumentText] rust engine fell back to the TypeScript engine category=failed consecutive=2'
    ])
  })

  it('takes the helper answer when it works, and the shadow record names the text difference', async () => {
    const { legacy } = setup([success('legacy text')])
    withHelper(() => 'ok')
    const extractor = create()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        segments: [{ text: 'fixture-known-result' }]
      }
    )
    expect(legacy.extract).not.toHaveBeenCalled()
    process.env[DOCUMENT_TEXT_ENGINE_ENV] = 'shadow'
    await extractor.extract(request(), new AbortController().signal)
    expect(logged().at(-1)).toMatch(
      /difference=text-differs legacyTextLength=11 rustTextLength=20 legacyMs=\d+ rustMs=\d+$/
    )
  })
})
