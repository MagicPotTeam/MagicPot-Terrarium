/* eslint-disable no-control-regex -- KT's filename sanitizer intentionally matches control characters. */
/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/downloads.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Saving page downloads: safe unique file names in the session's downloads directory. Uses real
 * Node fs (reserve/create/stat/unlink) and injectable token hex/runtime; `secrets.token_hex` and
 * `asyncio.wait_for` timeouts are injected so tests need not wait and random names are stable.
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { defaultBatchRuntime, pyFormatG, type BatchRuntime } from './agentThreadBrowserActions'
import { RuntimeError, pyIsInstance } from './agentThreadBrowserErrors'
import type { DownloadDriver } from './agentThreadBrowserProtocol'
import { pyRepr, pyStripText } from './agentThreadBrowserSecrets'
import { cpLen, cpSlice } from './agentThreadBrowserSnapshot'
import { createTask, discard, type Task } from './agentThreadBrowserTasks'
import { pyWaitForCoroutine, withAbortSignal } from './agentThreadBrowserPyAsync'

export type WriteCheck = (path: string) => string | null | undefined
export type Directory = string | (() => string) | null

export const SAVE_TIMEOUT_S = 300.0
export const CANCEL_TIMEOUT_S = 5.0
export const MAX_DOWNLOADS = 50
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024
export const NUMBERED_TRIES = 5
export const RANDOM_TRIES = 3
export const MAX_NAME_CHARS = 120
export const FALLBACK_NAME = 'download'

const UNSAFE = /[\x00-\x1f\x7f<>:"/\\|?*]/g
const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i

/** Python `os.path.splitext` for a base name (dot-leading rules included). */
export function pySplitext(name: string): readonly [string, string] {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return [name, '']
  for (let index = 0; index < dot; index += 1)
    if (name[index] !== '.') return [name.slice(0, dot), name.slice(dot)]
  return [name, '']
}

/** A plain file name from a page-suggested one: no directories, no reserved names. */
export function safeFilename(suggested: string): string {
  let name = (suggested || '').normalize('NFC')
  name = name.split(/[/\\]/).pop() as string
  name = pyStripText(pyStripText(name.replace(UNSAFE, '_')).replace(/^\.+|\.+$/g, ''))
  if (!name || RESERVED.test(name)) name = name ? `${FALLBACK_NAME}_${name}` : FALLBACK_NAME
  if (cpLen(name) > MAX_NAME_CHARS) {
    const [stem, initialExt] = pySplitext(name)
    let ext = initialExt
    if (cpLen(ext) > 16) ext = ''
    name = cpSlice(stem, 0, MAX_NAME_CHARS - cpLen(ext)) + ext
  }
  return name
}

/** Create `path` as an empty file; `false` when it already exists. */
export function createEmptyFile(filePath: string): boolean {
  try {
    const descriptor = fs.openSync(filePath, 'wx')
    fs.closeSync(descriptor)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

/** The write check refused a path; `reason` is its answer. */
export class WriteRefused extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.name = 'WriteRefused'
    this.reason = reason
  }
}

/** Local analogue of Python `FileExistsError` after all probes were taken. */
export class FileExistsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FileExistsError'
  }
}

const requireWritable = (check: WriteCheck | null | undefined, filePath: string): void => {
  if (check === null || check === undefined) return
  let reason: string | null | undefined
  try {
    reason = check(filePath)
  } catch (error) {
    const typeName = error instanceof Error ? error.name : typeof error
    reason = `the check failed (${typeName})`
  }
  if (reason) throw new WriteRefused(String(reason))
}

export type CandidateNameHook = (directory: string, candidate: string) => string

export type ReservePathOptions = {
  check?: WriteCheck | null
  tokenHex?: (bytes: number) => string
  createFile?: (path: string) => boolean
  candidateNameHook?: CandidateNameHook
}

const defaultTokenHex = (bytes: number): string => randomBytes(bytes).toString('hex')

/**
 * Create an empty file named `name` in `directory` and return it. Taken names become
 * `name (2)` ... `name (5)`, then `name-<random hex>`; `check` judges the directory before it
 * is created and each name before it is.
 */
export function reservePath(
  directory: string,
  name: string,
  options: ReservePathOptions = {}
): string {
  const check = options.check ?? null
  const tokenHex = options.tokenHex ?? defaultTokenHex
  const createFile = options.createFile ?? createEmptyFile
  requireWritable(check, directory)
  fs.mkdirSync(directory, { recursive: true })
  const [stem, ext] = pySplitext(name)
  const numbered = [name]
  for (let number = 2; number <= NUMBERED_TRIES; number += 1)
    numbered.push(`${stem} (${number})${ext}`)
  const randomized: string[] = []
  for (let index = 0; index < RANDOM_TRIES; index += 1)
    randomized.push(`${stem}-${tokenHex(4)}${ext}`)
  for (const original of [...numbered, ...randomized]) {
    const candidate = options.candidateNameHook
      ? options.candidateNameHook(directory, original)
      : original
    const full = path.join(directory, candidate)
    requireWritable(check, full)
    if (createFile(full)) return full
  }
  throw new FileExistsError(`no free file name for ${pyRepr(name)} in ${directory}`)
}

const sizeOf = (filePath: string | null): number => {
  if (filePath === null) return 0
  try {
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

const discardFile = (filePath: string | null): void => {
  if (filePath === null) return
  try {
    fs.unlinkSync(filePath)
  } catch {
    // KT ignores OSError here.
  }
}

const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name || 'Error'
  return String(error)
}

export type DownloadOptions = {
  maxCount?: number
  maxBytes?: number
  writeCheck?: WriteCheck | null
  runtime?: BatchRuntime
  tokenHex?: (bytes: number) => string
  createFile?: (path: string) => boolean
  candidateNameHook?: CandidateNameHook
}

export type DownloadDriverLike = DownloadDriver

/**
 * Saves each download in the background and reports finished ones once. Over the session's
 * lifetime at most `maxCount` downloads are started and at most `maxBytes` are kept.
 */
export class Downloads {
  private readonly directorySource: Directory
  private readonly writeCheck: WriteCheck | null
  private readonly runtime: BatchRuntime
  private readonly tokenHex: (bytes: number) => string
  private readonly createFile: (path: string) => boolean
  private readonly candidateNameHook?: CandidateNameHook
  readonly saveTimeout: number
  readonly maxCount: number
  readonly maxBytes: number
  started = 0
  private accepted = 0
  private bytes = 0
  private readonly tasks = new Map<Task<void>, string>()
  private readonly cancels = new Set<Task<void>>()
  private finished: Array<[string, string]> = []
  private failed: Array<[string, string]> = []

  constructor(
    directory: Directory,
    saveTimeoutOrOptions: number | DownloadOptions = SAVE_TIMEOUT_S,
    maybeOptions: DownloadOptions = {}
  ) {
    const options = typeof saveTimeoutOrOptions === 'object' ? saveTimeoutOrOptions : maybeOptions
    this.saveTimeout =
      typeof saveTimeoutOrOptions === 'number' ? saveTimeoutOrOptions : SAVE_TIMEOUT_S
    this.directorySource = directory
    this.maxCount = options.maxCount ?? MAX_DOWNLOADS
    this.maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES
    this.writeCheck = options.writeCheck ?? null
    this.runtime = options.runtime ?? defaultBatchRuntime
    this.tokenHex = options.tokenHex ?? defaultTokenHex
    this.createFile = options.createFile ?? createEmptyFile
    this.candidateNameHook = options.candidateNameHook
  }

  /** The directory a download starting now is saved in; `null` keeps none. */
  get directory(): string | null {
    if (this.directorySource === null) return null
    return typeof this.directorySource === 'function'
      ? this.directorySource()
      : this.directorySource
  }

  /** Begin saving `download`; called from the driver's event callback. */
  start(download: DownloadDriverLike): void {
    const name = download.suggestedFilename || FALLBACK_NAME
    this.started += 1
    const directory = this.directory
    const refusal = this.refusal(directory)
    if (refusal !== null) {
      this.failed.push([name, refusal])
      this.cancelSoon(download)
      return
    }
    this.accepted += 1
    const task = createTask<void>((signal) =>
      this.save(download, name, directory as string, signal)
    )
    this.track(task, name)
  }

  private refusal(directory: string | null): string | null {
    if (directory === null) return 'refused: this browser session keeps no downloads'
    if (this.accepted >= this.maxCount)
      return `refused: the limit of ${this.maxCount} downloads per session`
    return null
  }

  private cancelSoon(download: DownloadDriverLike): void {
    const task = createTask<void>(async (signal) => {
      await this.cancelDownload(download, signal)
    })
    this.cancels.add(task)
    void task.completion.then(() => this.cancels.delete(task))
  }

  private track(task: Task<void>, name: string): void {
    this.tasks.set(task, name)
    void task.completion.then(() => this.tasks.delete(task))
  }

  private async cancelDownload(download: DownloadDriverLike, signal?: AbortSignal): Promise<void> {
    try {
      await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() => download.cancel({ signal: sig })),
            sig
          ),
        CANCEL_TIMEOUT_S,
        { runtime: this.runtime, signal }
      )
    } catch (error) {
      if (signal?.aborted && (error === signal.reason || pyIsInstance(error, 'CancelledError')))
        throw error
      // KT logs debug and survives cancel failures.
    }
  }

  private async save(
    download: DownloadDriverLike,
    name: string,
    directory: string,
    signal: AbortSignal
  ): Promise<void> {
    let filePath: string | null = null
    try {
      filePath = reservePath(directory, safeFilename(name), {
        check: this.writeCheck,
        tokenHex: this.tokenHex,
        createFile: this.createFile,
        candidateNameHook: this.candidateNameHook
      })
    } catch (error) {
      if (error instanceof WriteRefused) {
        await this.cancelDownload(download, signal)
        this.failed.push([name, `refused by the file-write policy: ${error.reason}`])
        return
      }
      if (signal.aborted && error === signal.reason) {
        discardFile(filePath)
        throw error
      }
      discardFile(filePath)
      this.failed.push([name, errorText(error)])
      return
    }
    try {
      await pyWaitForCoroutine(
        (sig) =>
          withAbortSignal(
            Promise.resolve().then(() => download.saveAs(filePath as string, { signal: sig })),
            sig
          ),
        this.saveTimeout,
        { runtime: this.runtime, signal }
      )
    } catch (error) {
      if (signal.aborted && (error === signal.reason || pyIsInstance(error, 'CancelledError'))) {
        discardFile(filePath)
        throw error
      }
      if (pyIsInstance(error, 'CancelledError')) throw error
      if (pyIsInstance(error, 'TimeoutError')) {
        await this.cancelDownload(download)
        discardFile(filePath)
        this.failed.push([name, `timed out after ${pyFormatG(this.saveTimeout)} s`])
        return
      }
      discardFile(filePath)
      this.failed.push([name, errorText(error)])
      return
    }
    const size = sizeOf(filePath)
    if (this.bytes + size > this.maxBytes) {
      discardFile(filePath)
      this.failed.push([name, `refused: over the ${this.maxBytes}-byte total download limit`])
      return
    }
    this.bytes += size
    this.finished.push([name, filePath])
  }

  /** Wait up to `timeout` seconds for saves in progress. */
  async wait(timeout: number, options: { signal?: AbortSignal } = {}): Promise<void> {
    if (this.tasks.size > 0 && timeout > 0) {
      const all = Promise.all([...this.tasks.keys()].map((task) => task.completion)).then(
        () => undefined
      )
      const outcome = await this.runtime.waitFor(all, timeout, options.signal)
      if (outcome.status === 'aborted')
        throw options.signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')
    }
  }

  /** Suggested names of downloads still being saved. */
  inProgress(): string[] {
    return [...this.tasks.values()]
  }

  /** `(finished, failed)` since the last call: `(name, path)` and `(name, reason)`. */
  drain(): [Array<[string, string]>, Array<[string, string]>] {
    const finished = this.finished
    const failed = this.failed
    this.finished = []
    this.failed = []
    return [finished, failed]
  }

  /** Cancel saves in progress and forget unreported results; the caps keep counting. */
  clear(): void {
    for (const task of [...this.tasks.keys()]) discard(task)
    this.tasks.clear()
    this.finished = []
    this.failed = []
  }
}
