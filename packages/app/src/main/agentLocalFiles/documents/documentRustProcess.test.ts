import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDocumentRustExtractor,
  documentTextHelperCandidates,
  type DocumentRustAttempt,
  type DocumentRustChild,
  type DocumentRustSpawn
} from './documentRustProcess'
import { DOCUMENT_PROCESS_DEADLINE_MS } from './documentProcessSupervisor'
import { DOCUMENT_TEXT_PROTOCOL } from './documentSchema'
import { officeFixtures } from './__fixtures__/officeFixtures'

// The helper is verified against real files, so this file reads the real file system.
vi.unmock('fs')
vi.unmock('node:fs')
// Only documentUtilityEnvironment() comes from the utility adapter; Electron itself is not used.
vi.mock('electron', () => ({ app: {}, utilityProcess: {} }))

const JOB_ID = '0123456789abcdef0123456789abcdef'
const fixturePath = path.resolve(
  process.cwd(),
  'packages/app/src/main/agentLocalFiles/documents/__fixtures__/documentRustFixture.mjs'
)
const helperName =
  process.platform === 'win32' ? 'magicpot-document-text.exe' : 'magicpot-document-text'
const programBytes = 'synthetic helper program'
let helperRoot: string
let program: string

const request = () => ({
  protocol: DOCUMENT_TEXT_PROTOCOL,
  jobId: JOB_ID,
  format: 'docx' as const,
  bytes: officeFixtures().docx
})
const writeManifest = (file = program, bytes = programBytes) =>
  fs.writeFileSync(`${file}.sha256`, `${createHash('sha256').update(bytes).digest('hex')}\n`)

type Spawned = { child: ChildProcess; spawned: Promise<void>; closed: Promise<void> }

/** The real fixture as a child process, started with the options the adapter hands to spawn. */
function spawnFixture(mode: () => string) {
  const spawned: Spawned[] = []
  const spawnProcess = vi.fn<DocumentRustSpawn>((_program, _args, options) => {
    const child = spawn(process.execPath, [fixturePath, mode()], options)
    spawned.push({
      child,
      spawned: new Promise((resolve) => void child.once('spawn', () => resolve())),
      closed: new Promise((resolve) => void child.once('close', () => resolve()))
    })
    return child as unknown as DocumentRustChild
  })
  return { spawned, spawnProcess }
}

function makeExtractor(
  options: {
    /** The fault the fixture simulates; read at every start so a test can change it. */
    mode?: string | (() => string)
    candidates?: () => string[]
    isPackaged?: () => boolean
  } = {}
) {
  const mode = options.mode
  const fixture = spawnFixture(typeof mode === 'function' ? mode : () => mode ?? 'ok')
  const attempts: DocumentRustAttempt[] = []
  return {
    ...fixture,
    attempts,
    extractor: createDocumentRustExtractor({
      candidates: options.candidates ?? (() => [program]),
      isPackaged: options.isPackaged,
      spawn: fixture.spawnProcess,
      report: (attempt) => {
        attempts.push(attempt)
      }
    })
  }
}

/** The process is gone: it is not alive any more, and when it is gone its status is not success. */
const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null
const exitWasClean = (child: ChildProcess): boolean =>
  child.exitCode === 0 && child.signalCode === null

beforeEach(() => {
  helperRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-document-rust-'))
  program = path.join(helperRoot, 'bin', 'magicpot-document-text', helperName)
  fs.mkdirSync(path.dirname(program), { recursive: true })
  fs.writeFileSync(program, programBytes)
  writeManifest()
})
afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(helperRoot, { recursive: true, force: true })
})

describe('document Rust helper verification', () => {
  it('lists the installed helper, and in a checkout also the built one, never for a packaged app', () => {
    const installed = path.join(
      path.dirname(process.execPath),
      'bin',
      'magicpot-document-text',
      helperName
    )
    const built = path.join(
      process.cwd(),
      'packages',
      'runtime-assets',
      'resources',
      'bin',
      'magicpot-document-text',
      helperName
    )
    expect(documentTextHelperCandidates(true)).toEqual([installed])
    expect(documentTextHelperCandidates(false)).toEqual([installed, built])
  })

  it('refuses a missing program without starting anything', async () => {
    const { extractor, spawnProcess, attempts } = makeExtractor({
      candidates: () => [path.join(helperRoot, 'elsewhere', helperName)]
    })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: false,
        code: 'EXECUTION_FAILED'
      }
    )
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(attempts).toMatchObject([
      { started: false, outcome: { ok: false, code: 'EXECUTION_FAILED' } }
    ])
  })

  it('refuses a program without its SHA-256 manifest', async () => {
    fs.rmSync(`${program}.sha256`)
    const { extractor, spawnProcess } = makeExtractor()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: false,
        code: 'EXECUTION_FAILED'
      }
    )
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('refuses a program whose bytes do not match the manifest', async () => {
    fs.writeFileSync(program, 'replaced program')
    const { extractor, spawnProcess } = makeExtractor()
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: false,
        code: 'EXECUTION_FAILED'
      }
    )
    expect(spawnProcess).not.toHaveBeenCalled()
    // A manifest that is not 64 hex digits is no manifest either.
    fs.writeFileSync(program, programBytes)
    fs.writeFileSync(`${program}.sha256`, `${'g'.repeat(64)}\n`)
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: false,
        code: 'EXECUTION_FAILED'
      }
    )
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('refuses a candidate that is not a regular file', async () => {
    const directory = path.join(helperRoot, 'bin', 'magicpot-document-text', 'folder')
    fs.mkdirSync(directory)
    writeManifest(directory, '')
    const { extractor, spawnProcess } = makeExtractor({ candidates: () => [directory] })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: false,
        code: 'EXECUTION_FAILED'
      }
    )
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('refuses a second request with LIMIT while one runs, and every request after dispose', async () => {
    const { extractor, spawnProcess, spawned } = makeExtractor({ mode: 'silent' })
    const first = extractor.extract(request(), new AbortController().signal)
    await spawned[0].spawned
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toEqual({
      ok: false,
      code: 'LIMIT'
    })
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    extractor.dispose()
    await expect(first).resolves.toMatchObject({ ok: false, code: 'EXECUTION_FAILED' })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: false,
        code: 'EXECUTION_FAILED'
      }
    )
    await spawned[0].closed
    expect(hasExited(spawned[0].child)).toBe(true)
  })
})

describe('document Rust helper exchange', () => {
  it('spawns the verified program with the fixed environment and settles only after its real exit', async () => {
    const { extractor, spawnProcess, spawned, attempts } = makeExtractor({ mode: 'slow-exit' })
    const pending = extractor.extract(request(), new AbortController().signal)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await spawned[0].spawned
    const expectedEnv: Record<string, string> = { LANG: 'C' }
    for (const key of ['SystemRoot', 'WINDIR'])
      if (process.env[key]) expectedEnv[key] = process.env[key]!
    expect(spawnProcess).toHaveBeenCalledWith(program, [], {
      env: expectedEnv,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      cwd: path.dirname(program),
      shell: false
    })
    // The answer and the ACK are exchanged, but the result is not settled before the exit.
    await delay(200)
    expect(settled).toBe(false)
    expect(hasExited(spawned[0].child)).toBe(false)
    await expect(pending).resolves.toMatchObject({
      ok: true,
      jobId: JOB_ID,
      format: 'docx',
      segments: [{ text: 'fixture-known-result' }]
    })
    expect(exitWasClean(spawned[0].child)).toBe(true)
    expect(attempts).toEqual([
      {
        started: true,
        outcome: expect.objectContaining({
          ok: true,
          segments: [expect.objectContaining({ text: 'fixture-known-result' })]
        })
      }
    ])
    // The slot is free again for the next file.
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: true
      }
    )
    extractor.dispose()
  })

  it('accepts a structured failure from the helper as the answer', async () => {
    const { extractor, spawned } = makeExtractor({ mode: 'fail-NO_TEXT' })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toEqual({
      protocol: DOCUMENT_TEXT_PROTOCOL,
      jobId: JOB_ID,
      format: 'docx',
      ok: false,
      code: 'NO_TEXT'
    })
    expect(exitWasClean(spawned[0].child)).toBe(true)
    extractor.dispose()
  })

  it('rejoins an answer that arrives in several pieces', async () => {
    const { extractor, spawned } = makeExtractor({ mode: 'chunked' })
    await expect(extractor.extract(request(), new AbortController().signal)).resolves.toMatchObject(
      {
        ok: true,
        segments: [{ text: 'fixture-known-result' }]
      }
    )
    expect(exitWasClean(spawned[0].child)).toBe(true)
    extractor.dispose()
  })

  it.each([
    'bad-frame',
    'wrong-job',
    'non-canonical',
    'crlf',
    'extra-line',
    'late-extra-line',
    'oversized',
    'flood',
    'crash',
    'crash-after-answer',
    'exit-2-after-ack'
  ] as const)(
    'answers EXECUTION_FAILED for the %s helper and leaves no process behind',
    async (mode) => {
      const { extractor, spawned, attempts } = makeExtractor({ mode })
      await expect(
        extractor.extract(request(), new AbortController().signal)
      ).resolves.toMatchObject({
        ok: false,
        code: 'EXECUTION_FAILED'
      })
      expect(attempts).toMatchObject([
        { started: true, outcome: { ok: false, code: 'EXECUTION_FAILED' } }
      ])
      await spawned[0].closed
      expect(hasExited(spawned[0].child)).toBe(true)
      extractor.dispose()
    }
  )
})

describe('document Rust helper deadline and cancellation', () => {
  it.each(['silent', 'hang-after-answer'] as const)(
    'times out on a %s helper, kills it and settles only after it exited',
    async (fault) => {
      let mode: string = fault
      const { extractor, spawned } = makeExtractor({ mode: () => mode })
      vi.useFakeTimers()
      const pending = extractor.extract(request(), new AbortController().signal)
      await spawned[0].spawned
      const kill = vi.spyOn(spawned[0].child, 'kill')
      let settled = false
      void pending.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(DOCUMENT_PROCESS_DEADLINE_MS - 250)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(500)
      expect(kill).toHaveBeenCalledTimes(1)
      await expect(pending).resolves.toMatchObject({ ok: false, code: 'TIMEOUT' })
      await spawned[0].closed
      expect(hasExited(spawned[0].child)).toBe(true)
      expect(exitWasClean(spawned[0].child)).toBe(false)
      // A later request is served by a fresh helper.
      vi.useRealTimers()
      mode = 'ok'
      const next = extractor.extract(request(), new AbortController().signal)
      await spawned[1].spawned
      await expect(next).resolves.toMatchObject({ ok: true })
      extractor.dispose()
    }
  )

  it('returns CANCELLED when the caller aborts and ends the helper', async () => {
    const { extractor, spawned, attempts } = makeExtractor({ mode: 'silent' })
    const controller = new AbortController()
    const pending = extractor.extract(request(), controller.signal)
    await spawned[0].spawned
    controller.abort()
    await expect(pending).resolves.toMatchObject({ ok: false, code: 'CANCELLED' })
    await spawned[0].closed
    expect(hasExited(spawned[0].child)).toBe(true)
    expect(attempts).toMatchObject([{ started: true, outcome: { ok: false, code: 'CANCELLED' } }])
    extractor.dispose()
  })

  it('never starts the helper when the caller aborted before the start', async () => {
    const { extractor, spawned, attempts } = makeExtractor()
    const controller = new AbortController()
    controller.abort()
    await expect(extractor.extract(request(), controller.signal)).resolves.toMatchObject({
      ok: false,
      code: 'CANCELLED'
    })
    expect(spawned).toEqual([])
    expect(attempts).toMatchObject([{ started: false, outcome: { ok: false, code: 'CANCELLED' } }])
    extractor.dispose()
  })
})
