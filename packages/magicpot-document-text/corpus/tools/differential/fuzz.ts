// The differential fuzzer: generate mutated inputs from the corpus, run the old implementation in
// this process and the tested program in a subprocess, compare the answers byte for byte.
// Exit codes: 0 all matched and clean; 1 mismatches (hangs included); 2 the run could not proceed
// (bad arguments, program does not start, tool error); 3 no mismatch but not clean (skipped inputs
// above --max-skipped, or anomalies of the old side).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { compare } from './compare'
import {
  fileKeyFor,
  frameFor,
  generate,
  MAX_BASE64_CHARS,
  MAX_INPUT_BYTES,
  type Generated
} from './mutate'
import { killActiveChildren, runProgram } from './newSide'
import { oldAnswer, type OldAnswer } from './oldSide'
import { createRng } from './rng'
import { loadSeeds } from './seeds'
import type {
  Anomaly,
  Category,
  Format,
  InputRecord,
  MismatchKind,
  NewResult,
  SideOutcome
} from './types'
import { DOCUMENT_TEXT_PROTOCOL } from '../../../../app/src/main/agentLocalFiles/documents/documentSchema'
import { serializeDocumentTextRequest } from '../../../../app/src/main/agentLocalFiles/documents/documentWorkerWire'

export type Options = {
  program: string
  programArgs: string[]
  count: number
  seed: number
  out: string
  jobs: number
  only?: Format
  keepOverLimitRate: number
  timeoutMs: number
  /** File that receives the tested program's stderr (default: discarded). */
  programStderr?: string
  /** Inputs made and answered by the old side before the tested program gets them (jobs * 4). */
  maxQueued: number
  /** Mismatches whose frames are stored; beyond that only counted (default 200). */
  maxStoredMismatches: number
  /** Skipped inputs (TIMEOUT/CANCELLED) tolerated before the run counts as unclean (default 0). */
  maxSkipped: number
}

const MISMATCH_KINDS: MismatchKind[] = ['outcome', 'code', 'text', 'other', 'exit', 'tail', 'hang']
const FAILURE_CODES = [
  'NO_TEXT',
  'INVALID',
  'LIMIT',
  'UNSUPPORTED',
  'TIMEOUT',
  'CANCELLED',
  'EXECUTION_FAILED'
]

export function parseArgs(argv: string[]): Options | string {
  const isInt = (value: unknown, min: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= min
  const options: Partial<Options> = {
    programArgs: [],
    jobs: 4,
    keepOverLimitRate: 0.05,
    timeoutMs: 8000,
    maxStoredMismatches: 200,
    maxSkipped: 0
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = (): string => {
      if (index + 1 >= argv.length) throw `${arg} needs a value`
      return argv[++index]
    }
    if (arg === '--program') options.program = value()
    else if (arg === '--program-arg') options.programArgs!.push(value())
    else if (arg === '--count') options.count = Number(value())
    else if (arg === '--seed') options.seed = Number(value())
    else if (arg === '--out') options.out = value()
    else if (arg === '--jobs') options.jobs = Number(value())
    else if (arg === '--only') options.only = value() as Format
    else if (arg === '--keep-over-limit-rate') options.keepOverLimitRate = Number(value())
    else if (arg === '--timeout-ms') options.timeoutMs = Number(value())
    else if (arg === '--program-stderr') options.programStderr = value()
    else if (arg === '--max-queued') options.maxQueued = Number(value())
    else if (arg === '--max-stored-mismatches') options.maxStoredMismatches = Number(value())
    else if (arg === '--max-skipped') options.maxSkipped = Number(value())
    else return `unknown argument ${arg}`
  }
  if (!options.program) return '--program is required'
  if (!isInt(options.count, 1)) return '--count must be a positive integer'
  if (!isInt(options.seed, Number.MIN_SAFE_INTEGER)) return '--seed must be an integer'
  if (!options.out) return '--out is required'
  if (!isInt(options.jobs, 1)) return '--jobs must be a positive integer'
  if (options.only && !['docx', 'xlsx', 'pptx'].includes(options.only))
    return '--only must be docx, xlsx or pptx'
  for (const [name, flag, min] of [
    ['maxQueued', '--max-queued', 1],
    ['maxStoredMismatches', '--max-stored-mismatches', 0],
    ['maxSkipped', '--max-skipped', 0]
  ] as const) {
    const problem =
      options[name] === undefined
        ? undefined
        : isInt(options[name], min)
          ? undefined
          : `${flag} must be an integer >= ${min}`
    if (problem) return problem
  }
  if (options.maxQueued === undefined) options.maxQueued = options.jobs * 4
  return options as Options
}

type Counter = Record<string, number>
const bump = (counter: Counter, key: string, by = 1): void => {
  counter[key] = (counter[key] ?? 0) + by
}
const emptyOld = (): Counter =>
  Object.fromEntries([['ok', 0], ...FAILURE_CODES.map((code) => [code, 0]), ['exit-2', 0]])

/** Keys of the result distributions: outcomes as they are, exit codes as `exit-<n>`. */
export function outcomeKey(outcome: SideOutcome | number): string {
  return typeof outcome === 'number' ? `exit-${outcome}` : outcome
}

/** Notes errors the old implementation swallows in its generic fallbacks (see bundle.mjs). */
type OldErrorNote = {
  index: number
  kind: 'expected' | 'zlib' | 'other'
  name: string
  code: string
  message: string
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv)
  if (typeof parsed === 'string') {
    process.stderr.write(`${parsed}\n`)
    return 2
  }
  const options = parsed
  const started = Date.now()
  const out = path.resolve(options.out)
  const log = (text: string): void => {
    process.stderr.write(`${text}\n`)
  }
  /** Stops everything: the run cannot proceed (exit code 2). */
  const fail = (reason: string): never => {
    log(`differential: ${reason}`)
    killActiveChildren()
    process.exit(2)
  }
  process.on('uncaughtException', (error) => {
    fail(`internal error (uncaught exception): ${String((error as Error)?.stack ?? error)}`)
  })
  process.on('unhandledRejection', (reason) => {
    fail(`internal error (unhandled rejection): ${String((reason as Error)?.stack ?? reason)}`)
  })
  try {
    return await run(options, out, log, started)
  } catch (error) {
    return fail(`internal error: ${String((error as Error)?.stack ?? error)}`)
  }
}

async function run(
  options: Options,
  out: string,
  log: (text: string) => void,
  started: number
): Promise<number> {
  fs.mkdirSync(path.join(out, 'skipped'), { recursive: true })
  fs.mkdirSync(path.join(out, 'anomalies'), { recursive: true })
  const stderrFd: number | 'ignore' = options.programStderr
    ? fs.openSync(path.resolve(options.programStderr), 'a')
    : 'ignore'
  const store = (name: string, bytes: Buffer): string => {
    fs.writeFileSync(path.join(out, name), bytes)
    return name
  }

  const seeds = loadSeeds(options.only)
  if (!seeds.length) throw new Error('no seeds loaded')
  // The generator builds frames the same way the old code does; prove it before relying on it.
  let checked = 0
  for (const seed of seeds) {
    let reference: string
    try {
      reference = serializeDocumentTextRequest({
        protocol: DOCUMENT_TEXT_PROTOCOL,
        jobId: '0'.repeat(32),
        format: seed.format,
        bytes: new Uint8Array(seed.bytes)
      })
    } catch {
      continue
    }
    checked += 1
    if (reference !== frameFor(seed.format, seed.bytes, '0'.repeat(32))) {
      throw new Error('frameFor does not match serializeDocumentTextRequest')
    }
    if (checked >= 50) break
  }
  if (checked === 0) throw new Error('no seed could be framed by serializeDocumentTextRequest')
  log(
    `[differential] ${seeds.length} seeds, ${options.count} inputs, seed ${options.seed}, jobs ${options.jobs}, program ${options.program} ${options.programArgs.join(' ')}`
  )

  const rng = createRng(options.seed)
  const rolling = createHash('sha256')
  const records: InputRecord[] = []
  const anomalies: Anomaly[] = []
  const oldErrors: OldErrorNote[] = []
  const fallbackErrors: Counter = {}
  let currentIndex = -1
  ;(globalThis as Record<string, unknown>).__differentialOldError = (error: unknown) => {
    const name = error instanceof Error ? error.constructor.name : typeof error
    const code = String((error as { code?: unknown })?.code ?? '')
    const kind =
      name === 'DocumentParserError'
        ? 'expected'
        : name === 'Error' && code.startsWith('Z_')
          ? 'zlib'
          : 'other'
    oldErrors.push({
      index: currentIndex,
      kind,
      name,
      code,
      message: String((error as Error)?.message ?? error)
    })
  }

  // The tested program runs `jobs` at a time.
  let active = 0
  const waiting: Array<() => void> = []
  const waitFor = (): Promise<void> => new Promise<void>((resolve) => waiting.push(resolve))
  const wake = (): void => {
    waiting.shift()?.()
  }
  const acquire = async (): Promise<void> => {
    while (active >= options.jobs) await waitFor()
    active += 1
  }
  const release = (): void => {
    active -= 1
    wake()
  }
  let stored = 0
  let mismatchesSeen = 0

  type OldPart = { first: OldAnswer; key: string; id: string; record: InputRecord }
  // The old side runs one input at a time (so error notes and timings are attributed rightly).
  const runOld = async (index: number, input: Generated): Promise<OldPart> => {
    const key = fileKeyFor(input.frame)
    const id = input.jobId
    const record: InputRecord = {
      index,
      id,
      jobId: input.jobId,
      seed: input.seedId,
      format: input.format,
      techniques: input.techniques,
      categories: input.categories,
      overLimit: input.overLimit,
      result: 'pending',
      old: 'none',
      new: 'none'
    }
    records[index] = record
    const oldStart = Date.now()
    const errorsBefore = oldErrors.length
    const first = await oldAnswer(input.frame)
    const second = await oldAnswer(input.frame)
    record.oldDurationMs = Date.now() - oldStart
    if (record.oldDurationMs > 5000) {
      anomalies.push({ kind: 'old-slow', index, fileKey: key, durationMs: record.oldDurationMs })
      store(path.join('anomalies', `${index}-${key}.request.frame`), input.frame)
    }
    if (!sameOld(first, second)) {
      anomalies.push({
        kind: 'old-nondeterministic',
        index,
        fileKey: key,
        detail: `${describe(first)} vs ${describe(second)}`
      })
      store(path.join('anomalies', `${index}-${key}.request.frame`), input.frame)
    }
    if (first.kind === 'response' && first.exitCode !== 0) {
      anomalies.push({
        kind: 'old-exit-not-zero-after-ack',
        index,
        fileKey: key,
        code: first.exitCode ?? -1
      })
    }
    for (const note of oldErrors.slice(errorsBefore)) {
      if (note.kind === 'expected') continue
      if (note.kind === 'zlib') {
        bump(fallbackErrors, note.code)
        continue
      }
      bump(fallbackErrors, `${note.name}${note.code ? `/${note.code}` : ''}`)
      anomalies.push({
        kind: 'old-unexpected-error',
        index,
        fileKey: key,
        name: note.name,
        message: note.message.slice(0, 200)
      })
      if (anomalies.filter((item) => item.kind === 'old-unexpected-error').length <= 20) {
        store(path.join('anomalies', `${index}-${key}.request.frame`), input.frame)
      }
    }
    return { first, key, id, record }
  }

  const runNew = async (index: number, input: Generated, part: OldPart): Promise<void> => {
    const { first, record } = part
    await acquire()
    let next: NewResult
    try {
      next = await runProgram(
        options.program,
        options.programArgs,
        input.frame,
        options.timeoutMs,
        stderrFd
      )
    } finally {
      release()
    }
    record.newDurationMs = next.durationMs
    const comparison = compare(first, next)
    record.old = comparison.old
    record.new = comparison.new
    record.tailBroken = comparison.tailBroken
    record.result = comparison.result
    record.mismatch = comparison.mismatch
    record.skippedReason = comparison.skippedReason
    if (comparison.result === 'skipped') {
      store(path.join('skipped', `${part.key}.request.frame`), input.frame)
      fs.appendFileSync(
        path.join(out, 'skipped.jsonl'),
        `${JSON.stringify({
          index,
          reason: comparison.skippedReason,
          fileKey: part.key,
          old: comparison.old,
          new: comparison.new,
          oldDurationMs: record.oldDurationMs,
          newDurationMs: record.newDurationMs,
          format: input.format,
          techniques: input.techniques
        })}\n`
      )
      return
    }
    if (comparison.result !== 'mismatched') return
    mismatchesSeen += 1
    const unique = fs.existsSync(path.join(out, `${part.id}.request.frame`))
      ? `${part.id}-${index}`
      : part.id
    let files: string[] = []
    if (stored < options.maxStoredMismatches) {
      stored += 1
      files = [
        store(`${unique}.request.frame`, input.frame),
        store(
          `${unique}.old.${first.kind === 'response' ? 'response.frame' : 'exit-2'}`,
          first.kind === 'response' ? first.bytes : Buffer.alloc(0)
        ),
        store(
          `${unique}.new.${next.kind === 'response' ? 'response.frame' : next.kind === 'exit' ? `exit-${next.code}` : 'timeout'}`,
          next.kind === 'response' ? next.bytes : Buffer.alloc(0)
        )
      ]
    }
    fs.appendFileSync(
      path.join(out, 'mismatches.jsonl'),
      `${JSON.stringify({
        index,
        id: part.id,
        file: unique,
        category: comparison.mismatch,
        format: input.format,
        techniques: input.techniques,
        seed: input.seedId,
        tailBroken: comparison.tailBroken ?? false,
        detail: comparison.detail ?? null,
        old: comparison.old,
        new: comparison.new,
        files
      })}\n`
    )
  }

  // Making an input and the old side's answer hold the event loop of this process, for seconds
  // with some inputs, and a tested program is served by the same loop: one that is running
  // meanwhile gets its request or its receipt late, is ended by its own watchdog or runs into the
  // input timeout, and counts as a mismatch it did not cause. So the two never run at the same
  // time: `maxQueued` inputs are made and answered by the old side, then the tested program
  // gets them, and the next ones are made only when all of those have ended.
  let batch: Array<() => Promise<void>> = []
  const runBatch = async (): Promise<void> => {
    const runs = batch
    batch = []
    await Promise.all(runs.map((run) => run()))
  }
  for (let index = 0; index < options.count; index += 1) {
    currentIndex = index
    const input = generate(rng, {
      seeds,
      only: options.only,
      overLimitKeepRate: options.keepOverLimitRate
    })
    rolling.update(input.frame).update('\n')
    const part = await runOld(index, input)
    batch.push(() => runNew(index, input, part))
    if (batch.length >= options.maxQueued) await runBatch()
    if ((index + 1) % 1000 === 0) {
      const done = records.filter((r) => r && r.result !== 'pending')
      const elapsed = (Date.now() - started) / 1000
      log(
        `[progress] generated ${index + 1}/${options.count} compared ${done.length} matched=${done.filter((r) => r.result === 'matched').length} mismatched=${done.filter((r) => r.result === 'mismatched').length} skipped=${done.filter((r) => r.result === 'skipped').length} ${(done.length / elapsed).toFixed(1)}/s`
      )
    }
  }
  await runBatch()
  killActiveChildren()

  const durationMs = Date.now() - started
  const summary = summarize(
    options,
    records,
    anomalies,
    rolling.digest('hex'),
    durationMs,
    fallbackErrors,
    stored
  )
  const unclean: string[] = []
  if (summary.totals.skipped > options.maxSkipped)
    unclean.push(
      `${summary.totals.skipped} skipped inputs (TIMEOUT/CANCELLED), more than --max-skipped ${options.maxSkipped}; see skipped.jsonl`
    )
  if (anomalies.length)
    unclean.push(`${anomalies.length} anomalies of the old implementation; see anomalies.jsonl`)
  const exitCode = summary.totals.mismatched > 0 ? 1 : unclean.length ? 3 : 0
  summary.exitCode = exitCode
  summary.uncleanReasons = unclean
  fs.writeFileSync(path.join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  if (anomalies.length) {
    fs.writeFileSync(
      path.join(out, 'anomalies.jsonl'),
      anomalies.map((item) => `${JSON.stringify(item)}\n`).join('')
    )
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  for (const reason of unclean) log(`differential: unclean: ${reason}`)
  return exitCode
}

function sameOld(a: OldAnswer, b: OldAnswer): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'response' && b.kind === 'response') return a.bytes.equals(b.bytes)
  if (a.kind === 'exit' && b.kind === 'exit') return a.code === b.code
  return true
}

function describe(result: OldAnswer): string {
  return result.kind === 'response'
    ? `response ${result.bytes.length} bytes`
    : result.kind === 'exit'
      ? `exit ${result.code}`
      : 'timeout'
}

function summarize(
  options: Options,
  records: InputRecord[],
  anomalies: Anomaly[],
  rollingSha256: string,
  durationMs: number,
  fallbackErrors: Counter,
  stored: number
) {
  const totals = {
    generated: records.length,
    compared: 0,
    matched: 0,
    mismatched: 0,
    skipped: 0,
    overLimit: 0
  }
  const mismatches: Record<MismatchKind, number> = Object.fromEntries(
    MISMATCH_KINDS.map((kind) => [kind, 0])
  ) as Record<MismatchKind, number>
  const old = emptyOld()
  const next: Counter = { ...emptyOld(), timeout: 0, unparseable: 0 }
  const byCategory: Record<Category, { count: number; old: Counter; solo: Counter }> = {
    frame: { count: 0, old: emptyOld(), solo: emptyOld() },
    zip: { count: 0, old: emptyOld(), solo: emptyOld() },
    xml: { count: 0, old: emptyOld(), solo: emptyOld() }
  }
  const techniques: Record<string, { count: number; old: Counter; solo: Counter }> = {}
  const byFormat: Record<string, { count: number; old: Counter }> = {}
  const skippedByReason: Counter = {}
  for (const record of records) {
    if (record.overLimit) totals.overLimit += 1
    if (record.result === 'skipped') {
      totals.skipped += 1
      bump(skippedByReason, record.skippedReason ?? 'unknown')
      continue
    }
    totals.compared += 1
    if (record.result === 'matched') totals.matched += 1
    else if (record.result === 'mismatched') {
      totals.mismatched += 1
      bump(mismatches, record.mismatch ?? 'other')
    }
    bump(old, outcomeKey(record.old))
    bump(next, outcomeKey(record.new))
    // An input carries one to three mutations; 'old' counts every input a mutation is part of,
    // 'solo' only the inputs where it was the only one (so the effect is not mixed with others).
    const soloCategories = new Set(record.categories)
    for (const category of record.categories) {
      byCategory[category].count += 1
      bump(byCategory[category].old, outcomeKey(record.old))
      if (soloCategories.size === 1) bump(byCategory[category].solo, outcomeKey(record.old))
    }
    const real = record.techniques.filter((technique) => !technique.includes('skipped'))
    for (const technique of record.techniques) {
      const name = technique.split('(')[0]
      techniques[name] ??= { count: 0, old: emptyOld(), solo: emptyOld() }
      techniques[name].count += 1
      bump(techniques[name].old, outcomeKey(record.old))
      if (real.length === 1 && real[0] === technique)
        bump(techniques[name].solo, outcomeKey(record.old))
    }
    byFormat[record.format] ??= { count: 0, old: emptyOld() }
    byFormat[record.format].count += 1
    bump(byFormat[record.format].old, outcomeKey(record.old))
  }
  const anomalyKinds: Counter = {}
  for (const item of anomalies) bump(anomalyKinds, item.kind)
  return {
    protocol: 'magicpot-document-text-differential/v1',
    documentTextProtocol: DOCUMENT_TEXT_PROTOCOL,
    program: options.program,
    programArgs: options.programArgs,
    count: options.count,
    seed: options.seed,
    jobs: options.jobs,
    only: options.only ?? null,
    limits: { maxInputBytes: MAX_INPUT_BYTES, maxBase64Chars: MAX_BASE64_CHARS },
    options: {
      timeoutMs: options.timeoutMs,
      maxQueued: options.maxQueued,
      maxStoredMismatches: options.maxStoredMismatches,
      maxSkipped: options.maxSkipped
    },
    rollingSha256,
    totals,
    mismatches,
    storedMismatches: stored,
    skippedByReason,
    old,
    tested: next,
    byCategory,
    byFormat,
    techniques,
    anomalies: { count: anomalies.length, byKind: anomalyKinds },
    // Errors that reached the old implementation's generic fallbacks (mapped to INVALID): zlib
    // data errors are the expected kind for corrupt deflate streams, anything else is an anomaly.
    oldFallbackErrors: fallbackErrors,
    durationMs,
    perSecond: Number((totals.compared / (durationMs / 1000)).toFixed(2)),
    exitCode: 0,
    uncleanReasons: [] as string[]
  }
}
export type Summary = ReturnType<typeof summarize>
