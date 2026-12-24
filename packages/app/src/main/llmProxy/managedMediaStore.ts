import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MANAGED_MEDIA_IMPORT_TIMEOUT_MESSAGE } from '../../shared/api/svcManagedMedia'
import {
  MEDIA_REFERENCE_VERSION,
  isNormalizedMediaRelativePath,
  normalizeMediaReference,
  type MediaReference
} from '../../shared/mediaReference'
import { realPath } from '../utils/realPath'

export const MANAGED_MEDIA_METADATA_VERSION = 1 as const
/** Legacy compatibility limit for remote/derived callers; local selected-file imports omit it. */
export const DEFAULT_MANAGED_MEDIA_MAX_BYTES = Number.MAX_SAFE_INTEGER
const METADATA_SCHEMA = 'magicpot.managed-media/v1'
const MAX_METADATA_BYTES = 64 * 1024
const MAX_JPEG_HEADER_BYTES = 1024 * 1024
const IO_CHUNK_BYTES = 64 * 1024
const MAX_STRUCTURAL_CHUNKS = 16_384
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
/** Opening a FIFO swapped in for a checked file returns at once instead of waiting for a writer. */
const NONBLOCK = fsConstants.O_NONBLOCK ?? 0

type SupportedMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
type FileHandle = Awaited<ReturnType<typeof fs.open>>

const extensions: Record<SupportedMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}

export type ManagedMediaProvenance = { source: string; [key: string]: unknown }
export type ManagedMediaMetadata = {
  schema: typeof METADATA_SCHEMA
  version: typeof MANAGED_MEDIA_METADATA_VERSION
  sha256: string
  sizeBytes: number
  mimeType: SupportedMimeType
  extension: string
  relativePath: string
}
export type ImportManagedMediaInput = {
  bytes: Uint8Array
  mimeType: string
  originalFileName: string
  provenance: ManagedMediaProvenance
  maxBytes?: number
  signal?: AbortSignal
}
type ImportManagedMediaCommon = Omit<ImportManagedMediaInput, 'bytes'> & { chatMediaRoot: string }
export type ImportManagedMediaFileInput = ImportManagedMediaCommon & {
  sourcePath: string
  /** Deadlines for a source the renderer named; main-owned callers leave it unset. */
  sourceGuard?: ImportSourceGuard
}
export type ImportManagedMediaStreamInput = ImportManagedMediaCommon & {
  stream: AsyncIterable<Uint8Array | string> | NodeJS.ReadableStream
}
export type ImportedManagedMedia = {
  reference: MediaReference
  absolutePath: string
  localMediaUrl: string
  metadataPath: string
}
export type ResolvedManagedMedia = ImportedManagedMedia & {
  /** Canonical managed-media store containing the resolved original. */
  storeRoot?: string
  metadata: ManagedMediaMetadata
  /** Integrity was checked through an open no-follow handle immediately before this result. */
  integrityVerified: true
  verifiedAt: string
}
export type ManagedMediaStoreDependencies = {
  fs?: typeof fs
  now?: () => Date
  randomId?: () => string
  /** Existing canonical userData/.chat_media root authorized by the local-media protocol. */
  authorizedRoot: string
}
export type ManagedMediaResolutionErrorCode = 'MANAGED_MEDIA_MISSING' | 'MANAGED_MEDIA_CORRUPT'
export class ManagedMediaResolutionError extends Error {
  constructor(
    public readonly code: ManagedMediaResolutionErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'ManagedMediaResolutionError'
  }
}
export type ManagedMediaImportErrorCode =
  | 'MANAGED_MEDIA_ABORTED'
  | 'MANAGED_MEDIA_INVALID'
  | 'MANAGED_MEDIA_UNSUPPORTED'
  | 'MANAGED_MEDIA_TOO_LARGE'
  | 'MANAGED_MEDIA_IO'
  | 'MANAGED_MEDIA_IMPORT_TIMEOUT'
export class ManagedMediaImportError extends Error {
  constructor(
    public readonly code: ManagedMediaImportErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = code === 'MANAGED_MEDIA_ABORTED' ? 'AbortError' : 'ManagedMediaImportError'
  }
}

function comparisonPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
export function isPathInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(comparisonPath(root), comparisonPath(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

// An import and the orphan cleanup of the same media ID never run at the same time. The import
// publishes (or reuses) the files and refreshes their timestamps under this lock; the cleanup
// checks an ID again under it just before each delete. Without it a cleanup planned while an
// old orphan was unreferenced could delete the file an import has just handed out again.
const mediaIdLocks = new Map<string, Promise<void>>()
// When this process last imported each media ID, newest last. An import counts as a reference
// for the cleanup's retention time, also when the file's timestamp could not be refreshed.
const recentImports = new Map<string, number>()
const RECENT_IMPORTS_MAX = 4096
const RECENT_IMPORTS_KEEP_MS = 7 * 24 * 60 * 60 * 1_000

/** Runs `task` while no import and no cleanup of `mediaId` runs. */
export async function withManagedMediaIdLock<T>(
  mediaId: string,
  task: () => Promise<T>
): Promise<T> {
  const previous = mediaIdLocks.get(mediaId) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => held)
  mediaIdLocks.set(mediaId, tail)
  try {
    await previous
    return await task()
  } finally {
    release()
    if (mediaIdLocks.get(mediaId) === tail) mediaIdLocks.delete(mediaId)
  }
}

function noteManagedMediaImport(mediaId: string): void {
  const now = Date.now()
  recentImports.delete(mediaId)
  recentImports.set(mediaId, now)
  for (const [id, at] of recentImports) {
    if (recentImports.size <= RECENT_IMPORTS_MAX && now - at <= RECENT_IMPORTS_KEEP_MS) break
    recentImports.delete(id)
  }
}

/** When this process last imported `mediaId` (wall-clock milliseconds), if it did. */
export function lastManagedMediaImportAt(mediaId: string): number | undefined {
  return recentImports.get(mediaId)
}

/**
 * Sets the timestamps of a file an import reuses to now, so the orphan cleanup's retention time
 * counts from this import. Best effort: the in-process import record keeps protecting the file
 * when this fails.
 */
async function refreshReusedFileTimes(
  filePath: string,
  fileSystem: typeof fs,
  now: Date
): Promise<void> {
  try {
    await fileSystem.lutimes(filePath, now, now)
  } catch {
    // Kept as it is; see above.
  }
}
/**
 * Deadlines for reading a source the renderer named, which may sit on a stalled network
 * mount. A filesystem call that never returns holds one of libuv's four threadpool threads
 * whatever main does, so these calls also run through a gate keyed by the source's root (a
 * drive or mount, see importSourceRootKey): at most IMPORT_SOURCE_MAX_CALLS_PER_ROOT calls
 * on one root and IMPORT_SOURCE_MAX_CALLS in all, stalled ones included (a slot is freed only
 * when its call really returns). A call's deadline starts when it gets its slot, so waiting
 * behind other calls never counts. A file with a call past its deadline does not respond: its
 * next calls are refused at once. A root whose slots are all held by such calls is refused at
 * once too, unless it answered since the first of them stalled (a drive with slow cloud
 * placeholders) and the app has a slot to spare: then its other files get one slot more, but
 * never the last slot that no stalled call holds, so another drive can always run (with the
 * default limits there is no such slot to spare). When every slot of the app is held by calls
 * past their deadline, every call is refused.
 */
export type ImportSourceGuard = {
  /**
   * Deadline for each filesystem call on the source (lstat, realpath, open, stat, each read),
   * from when the call gets its slot: a copy that delivers no bytes for this long stops.
   */
  operationTimeoutMs: number
  /**
   * Absolute cap of a copy that keeps delivering bytes, from when its open gets a slot: this
   * plus one second per copyMinBytesPerSecond bytes of the file.
   */
  copyBaseTimeoutMs: number
  copyMinBytesPerSecond: number
  /**
   * Ceiling of that cap whatever size the source reports (default
   * IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS): a source that trickles a byte now and then holds its
   * slots no longer than this.
   */
  copyMaxTimeoutMs?: number
}
export const IMPORT_SOURCE_MAX_CALLS_PER_ROOT = 2
export const IMPORT_SOURCE_MAX_CALLS = 3
/** 20 minutes: more than the base gave a 1 GiB source (about 18 min); no real import needs more. */
export const IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS = 20 * 60_000
/** A call waits for a slot at most this many times its own deadline, then it is refused. */
export const IMPORT_SOURCE_WAIT_TIMEOUT_FACTOR = 4
export const DEFAULT_IMPORT_SOURCE_GUARD: ImportSourceGuard = {
  operationTimeoutMs: 15_000,
  copyBaseTimeoutMs: 60_000,
  // Generous: four copies that share a 256 KiB/s link still finish.
  copyMinBytesPerSecond: 64 * 1024,
  copyMaxTimeoutMs: IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS
}

/** Monotonic: a clock step or a suspend/resume never ends a copy as a timeout. */
const monotonicNow = (): number => performance.now()

function importSourceTimeoutError(): ManagedMediaImportError {
  return new ManagedMediaImportError(
    'MANAGED_MEDIA_IMPORT_TIMEOUT',
    MANAGED_MEDIA_IMPORT_TIMEOUT_MESSAGE
  )
}

/** Mount parents whose next segments name one mount: /Volumes/<name>, /media/<user>/<name>. */
const MOUNT_PARENT_DEPTH: Readonly<Record<string, number>> = {
  Volumes: 2,
  mnt: 2,
  media: 3,
  net: 2,
  Network: 3,
  nfs: 2,
  smb: 2,
  afp: 2,
  cifs: 2
}

/**
 * The gate key of a source path, from its text alone (a call on the path itself may stall):
 * the drive on Windows, the share of a UNC path, a mount under a usual mount parent, else the
 * first directory. Two paths on one mount may get different keys and two mounts one key; the
 * total limit still bounds the stalled calls either way.
 */
export function importSourceRootKey(filePath: string): string {
  const value = String(filePath || '')
  const drive = /^([a-zA-Z]):(?:[\\/]|$)/u.exec(value)
  if (drive) return `${drive[1].toLowerCase()}:`
  const segments = value.split(/[\\/]+/u).filter(Boolean)
  if (/^[\\/]{2}/u.test(value)) return `//${segments.slice(0, 2).join('/').toLowerCase()}`
  let depth = MOUNT_PARENT_DEPTH[segments[0] ?? ''] ?? 1
  if (segments[0] === 'run' && segments[1] === 'media') depth = 4
  if (segments[0] === 'run' && segments[1] === 'user' && segments[3] === 'gvfs') depth = 5
  return `/${segments.slice(0, depth).join('/')}`
}

/** One call holding a slot of the gate. */
export type ImportSourceGateSlot = {
  /** The call passed its deadline; it keeps its slot until it returns. */
  markOverdue(): void
  /** The call returned (`ran`: its operation really ran), or ended before it ran (false). */
  release(ran: boolean): void
}

export type ImportSourceGate = {
  /**
   * Calls start(slot) once a slot of `key` is free, or refuse() when the call would not be
   * answered: its `file` (a comparison form of the source path, when given) already has a
   * call past its deadline, its root does not respond, or every slot of the app is held by
   * calls past their deadline. Returns cancel(), which takes a call that is still waiting out
   * of the queue (true) and does nothing once it has started or been refused (false).
   */
  acquire(
    key: string,
    start: (slot: ImportSourceGateSlot) => void,
    refuse: () => void,
    file?: string
  ): () => boolean
  /** Calls holding a slot, stalled ones included. */
  readonly active: number
  /** Calls past their deadline that have not returned yet. */
  readonly overdue: number
}

export function createImportSourceGate({
  perRoot = IMPORT_SOURCE_MAX_CALLS_PER_ROOT,
  total = IMPORT_SOURCE_MAX_CALLS,
  onSaturated = () =>
    console.warn(
      '[ManagedMedia] Every import source slot is held by a call past its deadline; imports are refused until one returns'
    )
}: { perRoot?: number; total?: number; onSaturated?: () => void } = {}): ImportSourceGate {
  type Waiter = {
    key: string
    file?: string
    start: (slot: ImportSourceGateSlot) => void
    refuse: () => void
  }
  /** `order` counts the calls in the order they started. */
  type Call = { key: string; file?: string; order: number }
  const inFlight = new Map<string, number>()
  /** Calls past their deadline that have not returned. */
  const late = new Set<Call>()
  /** Root -> the order of the latest call there that returned within its deadline. */
  const answered = new Map<string, number>()
  let started = 0
  let active = 0
  let saturationLogged = false
  const waiting: Waiter[] = []
  const lateOn = (key: string): Call[] => Array.from(late).filter((call) => call.key === key)
  // A root whose slots are all held by calls past their deadline gets one slot more, for its
  // other files, only while it answers: a call there that started after the first of them
  // returned within its deadline. A drive whose cloud placeholders are still downloading
  // answers for its other files; a dead mount does not, so it never gets another thread.
  // Only while it leaves the app a slot that no stalled call holds, even if the spare call
  // stalls too: one root never takes every slot, so the other drives keep working. With the
  // default limits (two per root, three in all) that slot is the spare one, so no root gets it.
  const spare = (key: string): number => {
    if (late.size + 1 >= total) return 0
    const stalled = lateOn(key)
    if (stalled.length < perRoot) return 0
    const firstStall = Math.min(...stalled.map((call) => call.order))
    return (answered.get(key) ?? 0) > firstStall ? 1 : 0
  }
  // A file with a call past its deadline does not respond (a cloud placeholder still
  // downloading, a file on a share that stopped answering): a new call there would only hold
  // another thread. When every slot of the app is held by such calls, nothing can run at all.
  const refusesNow = ({ key, file }: Waiter): boolean =>
    (file !== undefined && Array.from(late).some((call) => call.file === file)) ||
    late.size >= total ||
    lateOn(key).length >= perRoot + spare(key)
  const pump = (): void => {
    const run: Array<() => void> = []
    for (let index = 0; index < waiting.length;) {
      const waiter = waiting[index]
      if (refusesNow(waiter)) {
        waiting.splice(index, 1)
        run.push(waiter.refuse)
      } else if (active < total && (inFlight.get(waiter.key) ?? 0) < perRoot + spare(waiter.key)) {
        waiting.splice(index, 1)
        active += 1
        inFlight.set(waiter.key, (inFlight.get(waiter.key) ?? 0) + 1)
        const call: Call = { key: waiter.key, file: waiter.file, order: (started += 1) }
        run.push(() => waiter.start(slotOf(call)))
      } else {
        index += 1
      }
    }
    if (late.size >= total && !saturationLogged) {
      saturationLogged = true
      onSaturated()
    } else if (late.size < total) {
      saturationLogged = false
    }
    for (const next of run) next()
  }
  const slotOf = (call: Call): ImportSourceGateSlot => {
    let released = false
    return {
      markOverdue() {
        if (released || late.has(call)) return
        late.add(call)
        pump()
      },
      release(ran) {
        if (released) return
        released = true
        active = Math.max(0, active - 1)
        const wasLate = late.delete(call)
        const left = (inFlight.get(call.key) ?? 1) - 1
        if (left > 0) {
          inFlight.set(call.key, left)
          if (!wasLate && ran)
            answered.set(call.key, Math.max(answered.get(call.key) ?? 0, call.order))
        } else {
          // No call left on the root: a later stall starts after every answer so far.
          inFlight.delete(call.key)
          answered.delete(call.key)
        }
        pump()
      }
    }
  }
  return {
    acquire(key, start, refuse, file) {
      const waiter: Waiter = { key, file, start, refuse }
      waiting.push(waiter)
      pump()
      return () => {
        const index = waiting.indexOf(waiter)
        if (index < 0) return false
        waiting.splice(index, 1)
        return true
      }
    },
    get active() {
      return active
    },
    get overdue() {
      return late.size
    }
  }
}

const defaultImportSourceGate = createImportSourceGate()

/**
 * Runs one filesystem call on an import source under the gate, rejecting with
 * MANAGED_MEDIA_IMPORT_TIMEOUT once timeoutMs has passed since the call got its slot, once
 * the monotonic time notAfter() has come (a copy's cap), when it waited waitTimeoutMs for a
 * slot, or at once when its file does not respond (see ImportSourceGuard). The slot stays
 * taken until the call really settles; a call still pending timeoutMs after it started is
 * counted as overdue (its file does not respond), whatever cut it before. A result that
 * arrives after the deadline goes to onLateResult (to close a late file handle).
 */
export function runImportSourceOperation<T>(
  operation: () => Promise<T>,
  {
    key = '',
    file,
    timeoutMs,
    waitTimeoutMs = Math.max(0, timeoutMs) * IMPORT_SOURCE_WAIT_TIMEOUT_FACTOR,
    notAfter,
    gate = defaultImportSourceGate,
    onLateResult
  }: {
    key?: string
    /** The source path the call is on: a file with an overdue call is refused at once. */
    file?: string
    timeoutMs: number
    /** How long the call may wait for a slot (not counted in timeoutMs). */
    waitTimeoutMs?: number
    notAfter?: () => number
    gate?: ImportSourceGate
    onLateResult?: (value: T) => void
  }
): Promise<T> {
  const fileId = file === undefined ? undefined : comparisonPath(file)
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let started = false
    let waitTimer: ReturnType<typeof setTimeout> | undefined
    const start = (slot: ImportSourceGateSlot): void => {
      started = true
      clearTimeout(waitTimer)
      const capLeft = notAfter ? notAfter() - monotonicNow() : Number.POSITIVE_INFINITY
      const stallLimit = Math.max(0, timeoutMs)
      if (capLeft <= 0) {
        slot.release(false)
        settled = true
        reject(importSourceTimeoutError())
        return
      }
      let returned = false
      // Still pending a whole call deadline after it started: its file does not respond,
      // even when the copy's cap cut the call first (it would otherwise hold its slot unseen).
      const stallTimer = setTimeout(() => {
        if (returned) return
        slot.markOverdue()
        if (settled) return
        settled = true
        reject(importSourceTimeoutError())
      }, stallLimit)
      const capTimer =
        capLeft < stallLimit
          ? setTimeout(() => {
              if (returned || settled) return
              settled = true
              reject(importSourceTimeoutError())
            }, capLeft)
          : undefined
      let pending: Promise<T>
      try {
        pending = Promise.resolve(operation())
      } catch (error) {
        pending = Promise.reject(error)
      }
      pending
        .then(
          (value) => {
            returned = true
            clearTimeout(stallTimer)
            clearTimeout(capTimer)
            if (!settled) {
              settled = true
              resolve(value)
            } else {
              onLateResult?.(value)
            }
          },
          (error: unknown) => {
            returned = true
            clearTimeout(stallTimer)
            clearTimeout(capTimer)
            if (!settled) {
              settled = true
              reject(error)
            }
          }
        )
        .catch(() => undefined)
        .finally(() => slot.release(true))
    }
    const cancel = gate.acquire(
      key,
      start,
      () => {
        clearTimeout(waitTimer)
        settled = true
        reject(importSourceTimeoutError())
      },
      fileId
    )
    // A call never waits for a slot without bound.
    if (!started && !settled) {
      waitTimer = setTimeout(
        () => {
          if (!cancel()) return
          settled = true
          reject(importSourceTimeoutError())
        },
        Math.max(0, waitTimeoutMs)
      )
    }
  })
}

function abortError(): Error {
  return new ManagedMediaImportError('MANAGED_MEDIA_ABORTED', 'Managed media import aborted')
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}
function sizeLimit(value?: number): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new ManagedMediaImportError('MANAGED_MEDIA_INVALID', 'Invalid managed media size limit')
  return value
}
function canonicalOriginalFileName(value: string): string {
  const normalized = String(value || '')
    .normalize('NFC')
    .trim()
  const stem = normalized.split('.')[0].toUpperCase()
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    Buffer.byteLength(normalized, 'utf8') > 255 ||
    normalized.includes('/') ||
    normalized.includes('\\') ||
    /[. ]$/u.test(normalized) ||
    /[<>:"|?*\p{Cc}]/u.test(normalized) ||
    /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(stem)
  )
    throw new Error('Invalid original media filename')
  return normalized
}
function normalizeMime(value: string): SupportedMimeType {
  const mime = String(value || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase()
  if (!(mime in extensions))
    throw new ManagedMediaImportError(
      'MANAGED_MEDIA_UNSUPPORTED',
      `Unsupported managed media MIME type: ${mime || '(empty)'}`
    )
  return mime as SupportedMimeType
}
/** True for the MIME types the store can hold; lets callers refuse others before copying bytes. */
export function isManagedMediaMimeTypeSupported(value: string): boolean {
  const mime = String(value || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase()
  return mime in extensions
}
function dimensionsAreSafe(width: number, height: number): boolean {
  return width > 0 && height > 0
}
function serializeProvenance(value: ManagedMediaProvenance): ManagedMediaProvenance {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof value.source !== 'string' ||
    !value.source.trim()
  )
    throw new Error('Managed media provenance requires a source')
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw new Error('Managed media provenance must be JSON serializable')
  }
  if (!serialized || Buffer.byteLength(serialized) > MAX_METADATA_BYTES / 2)
    throw new Error('Managed media provenance is too large')
  return JSON.parse(serialized) as ManagedMediaProvenance
}

/**
 * The real path in the spelling of the request: a file on a mapped drive keeps its drive letter.
 * An injected file system answers for itself.
 */
function realPathIn(fileSystem: typeof fs, target: string): Promise<string> {
  return fileSystem === fs ? realPath(target) : fileSystem.realpath(target)
}

async function canonicalAuthorizedRoot(root: string, fileSystem: typeof fs): Promise<string> {
  const resolved = path.resolve(root)
  try {
    const [stat, canonical] = await Promise.all([
      fileSystem.lstat(resolved),
      realPathIn(fileSystem, resolved)
    ])
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      comparisonPath(canonical) !== comparisonPath(resolved)
    )
      throw new Error()
    return canonical
  } catch {
    throw new Error('Authorized chat-media root must be an existing canonical directory')
  }
}
async function prepareContainedDirectory(
  canonicalRoot: string,
  directory: string,
  fileSystem: typeof fs
): Promise<void> {
  if (!isPathInsideRoot(canonicalRoot, directory))
    throw new Error('Managed media path escapes its root')
  let current = canonicalRoot
  for (const segment of path.relative(canonicalRoot, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      await fileSystem.mkdir(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const [stat, canonical] = await Promise.all([
      fileSystem.lstat(current),
      realPathIn(fileSystem, current)
    ])
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      comparisonPath(canonical) !== comparisonPath(current) ||
      !isPathInsideRoot(canonicalRoot, canonical)
    )
      throw new Error('Managed media directory is not safely contained by its root')
  }
}
async function prepareStoreRoot(
  root: string,
  authorizedRoot: string,
  fileSystem: typeof fs
): Promise<string> {
  const resolved = path.resolve(root)
  if (!isPathInsideRoot(authorizedRoot, resolved))
    throw new Error('Managed media root is not authorized')
  await prepareContainedDirectory(authorizedRoot, resolved, fileSystem)
  return realPathIn(fileSystem, resolved)
}
async function existingStoreRoot(
  root: string,
  authorizedRoot: string,
  fileSystem: typeof fs
): Promise<string> {
  const resolved = path.resolve(root)
  if (!isPathInsideRoot(authorizedRoot, resolved))
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Managed media root is not authorized'
    )
  try {
    const [stat, canonical] = await Promise.all([
      fileSystem.lstat(resolved),
      realPathIn(fileSystem, resolved)
    ])
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      comparisonPath(canonical) !== comparisonPath(resolved) ||
      !isPathInsideRoot(authorizedRoot, canonical)
    )
      throw new Error()
    return canonical
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ManagedMediaResolutionError(
        'MANAGED_MEDIA_MISSING',
        'Managed media store is missing',
        {
          cause: error
        }
      )
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Managed media store is unsafe',
      {
        cause: error
      }
    )
  }
}
async function validateExistingPath(
  canonicalRoot: string,
  target: string,
  finalKind: 'directory' | 'file',
  fileSystem: typeof fs
): Promise<void> {
  if (!isPathInsideRoot(canonicalRoot, target)) throw new Error('Managed media path escapes root')
  let current = canonicalRoot
  const segments = path.relative(canonicalRoot, target).split(path.sep).filter(Boolean)
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index])
    const [stat, canonical] = await Promise.all([
      fileSystem.lstat(current),
      realPathIn(fileSystem, current)
    ])
    const isFinal = index === segments.length - 1
    if (
      stat.isSymbolicLink() ||
      comparisonPath(canonical) !== comparisonPath(current) ||
      !isPathInsideRoot(canonicalRoot, canonical) ||
      (isFinal
        ? finalKind === 'file'
          ? !stat.isFile()
          : !stat.isDirectory()
        : !stat.isDirectory())
    )
      throw new Error('Managed media path is not safely contained')
  }
}

async function revalidateParent(
  canonicalRoot: string,
  destination: string,
  fileSystem: typeof fs
): Promise<void> {
  const parent = path.dirname(destination)
  const [stat, canonical] = await Promise.all([
    fileSystem.lstat(parent),
    realPathIn(fileSystem, parent)
  ])
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    comparisonPath(parent) !== comparisonPath(canonical) ||
    !isPathInsideRoot(canonicalRoot, canonical)
  )
    throw new Error('Managed media publication parent changed')
}
async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}
async function hashHandle(handle: FileHandle, expectedSize: number): Promise<string> {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, Math.max(1, expectedSize)))
  let position = 0
  while (position < expectedSize) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, expectedSize - position),
      position
    )
    if (!bytesRead) throw new Error('Managed media file changed while reading')
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest('hex')
}
function sameFileState(
  left: Awaited<ReturnType<FileHandle['stat']>>,
  right: Awaited<ReturnType<FileHandle['stat']>>
): boolean {
  if (left === undefined || right === undefined) return false
  return (
    left.isFile() &&
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.mode === right.mode &&
    left.nlink === right.nlink
  )
}
async function readRegularFile(
  filePath: string,
  maxBytes: number | undefined,
  fileSystem: typeof fs,
  verifyFileState = false
): Promise<Buffer> {
  const before = await fileSystem.lstat(filePath)
  if (
    before.isSymbolicLink() ||
    !before.isFile() ||
    (maxBytes !== undefined && before.size > maxBytes)
  )
    throw new Error('Managed media destination conflicts with existing content')
  const handle = await fileSystem.open(filePath, fsConstants.O_RDONLY | NOFOLLOW)
  try {
    const opened = await handle.stat()
    if (
      verifyFileState
        ? !sameFileState(before, opened)
        : !opened.isFile() || opened.size !== before.size
    )
      throw new Error('Managed media destination changed while reading')
    if (!verifyFileState) return await readAt(handle, 0, opened.size)
    const bytes = Buffer.alloc(opened.size)
    let position = 0
    while (position < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        position,
        Math.min(IO_CHUNK_BYTES, bytes.length - position),
        position
      )
      if (!bytesRead) throw new Error('Managed media destination was truncated')
      position += bytesRead
    }
    const after = await handle.stat()
    const current = await fileSystem.lstat(filePath)
    if (current.isSymbolicLink() || !sameFileState(opened, after) || !sameFileState(after, current))
      throw new Error('Managed media destination changed while reading')
    return bytes
  } finally {
    await handle.close()
  }
}

async function validatePng(handle: FileHandle, size: number): Promise<boolean> {
  if (size < 45) return false
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (!(await readAt(handle, 0, 8)).equals(signature)) return false
  let offset = 8
  let sawIhdr = false
  let chunks = 0
  while (offset + 12 <= size && chunks++ < MAX_STRUCTURAL_CHUNKS) {
    const header = await readAt(handle, offset, 12)
    if (header.length !== 12) return false
    const length = header.readUInt32BE(0)
    if (length > size - offset - 12) return false
    const type = header.subarray(4, 8).toString('ascii')
    if (!/^[A-Za-z]{4}$/.test(type)) return false
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return false
      const ihdr = await readAt(handle, offset + 8, 13)
      if (ihdr.length !== 13) return false
      const colorType = ihdr[9]
      const bitDepth = ihdr[8]
      const validDepth =
        (colorType === 0 && [1, 2, 4, 8, 16].includes(bitDepth)) ||
        (colorType === 2 && [8, 16].includes(bitDepth)) ||
        (colorType === 3 && [1, 2, 4, 8].includes(bitDepth)) ||
        ([4, 6].includes(colorType) && [8, 16].includes(bitDepth))
      sawIhdr =
        dimensionsAreSafe(ihdr.readUInt32BE(0), ihdr.readUInt32BE(4)) &&
        validDepth &&
        ihdr[10] === 0 &&
        ihdr[11] === 0 &&
        ihdr[12] <= 1
    }
    offset += 12 + length
    if (type === 'IEND') return sawIhdr && length === 0 && offset === size
  }
  return false
}
async function validateJpeg(handle: FileHandle, size: number): Promise<boolean> {
  if (size < 6) return false
  const ends = Buffer.concat([await readAt(handle, 0, 2), await readAt(handle, size - 2, 2)])
  if (!ends.equals(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))) return false
  let offset = 2
  let dimensions = false
  while (offset < size - 2 && offset <= MAX_JPEG_HEADER_BYTES) {
    const prefix = await readAt(handle, offset, 4)
    if (prefix.length < 2 || prefix[0] !== 0xff) return false
    let markerIndex = 1
    while (markerIndex < prefix.length && prefix[markerIndex] === 0xff) markerIndex += 1
    if (markerIndex >= prefix.length) {
      offset += prefix.length - 1
      continue
    }
    const marker = prefix[markerIndex]
    offset += markerIndex + 1
    if (marker === 0xd9) return dimensions
    if (marker === 0xda) return dimensions
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    const lengthBytes = await readAt(handle, offset, 2)
    if (lengthBytes.length !== 2) return false
    const length = lengthBytes.readUInt16BE(0)
    if (length < 2 || offset + length > size || offset + length > MAX_JPEG_HEADER_BYTES)
      return false
    if (
      [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
        marker
      )
    ) {
      if (length < 7) return false
      const frame = await readAt(handle, offset + 3, 4)
      if (frame.length !== 4) return false
      dimensions = dimensionsAreSafe(frame.readUInt16BE(0), frame.readUInt16BE(2))
    }
    offset += length
  }
  return false
}
async function validateGif(handle: FileHandle, size: number): Promise<boolean> {
  if (size < 14) return false
  const header = await readAt(handle, 0, 13)
  const magic = header.subarray(0, 6).toString('ascii')
  if (
    !['GIF87a', 'GIF89a'].includes(magic) ||
    !dimensionsAreSafe(header.readUInt16LE(6), header.readUInt16LE(8))
  )
    return false
  let offset = 13
  if (header[10] & 0x80) offset += 3 * 2 ** ((header[10] & 0x07) + 1)
  let blocks = 0
  while (offset < size && blocks++ < MAX_STRUCTURAL_CHUNKS) {
    const marker = (await readAt(handle, offset++, 1))[0]
    if (marker === 0x3b) return offset === size
    if (marker === 0x2c) {
      const descriptor = await readAt(handle, offset, 9)
      if (
        descriptor.length !== 9 ||
        !dimensionsAreSafe(descriptor.readUInt16LE(4), descriptor.readUInt16LE(6))
      )
        return false
      offset += 9
      if (descriptor[8] & 0x80) offset += 3 * 2 ** ((descriptor[8] & 0x07) + 1)
      if (offset >= size) return false
      offset += 1
    } else if (marker === 0x21) {
      if (offset >= size) return false
      offset += 1
    } else return false
    for (;;) {
      if (offset >= size || blocks++ >= MAX_STRUCTURAL_CHUNKS) return false
      const blockSize = (await readAt(handle, offset++, 1))[0]
      if (!blockSize) break
      if (offset + blockSize > size) return false
      offset += blockSize
    }
  }
  return false
}
async function validateWebp(handle: FileHandle, size: number): Promise<boolean> {
  if (size < 30) return false
  const bytes = await readAt(handle, 0, 30)
  if (
    bytes.length !== 30 ||
    bytes.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    bytes.subarray(8, 12).toString('ascii') !== 'WEBP' ||
    bytes.readUInt32LE(4) + 8 !== size
  )
    return false
  const kind = bytes.subarray(12, 16).toString('ascii')
  const chunkSize = bytes.readUInt32LE(16)
  if (20 + chunkSize > size) return false
  if (kind === 'VP8X' && chunkSize >= 10)
    return dimensionsAreSafe(1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3))
  if (kind === 'VP8L' && chunkSize >= 5 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21)
    return dimensionsAreSafe((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
  }
  return (
    kind === 'VP8 ' &&
    chunkSize >= 10 &&
    bytes[23] === 0x9d &&
    bytes[24] === 0x01 &&
    bytes[25] === 0x2a &&
    dimensionsAreSafe(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
  )
}
async function validateImageFile(
  filePath: string,
  size: number,
  mime: SupportedMimeType,
  fileSystem: typeof fs
): Promise<void> {
  const handle = await fileSystem.open(filePath, fsConstants.O_RDONLY | NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size !== size) throw new Error('Managed media staging file changed')
    const valid = await (
      {
        'image/png': validatePng,
        'image/jpeg': validateJpeg,
        'image/gif': validateGif,
        'image/webp': validateWebp
      } as const
    )[mime](handle, size)
    if (!valid)
      throw new ManagedMediaImportError(
        'MANAGED_MEDIA_INVALID',
        `Managed media bytes do not match ${mime} or are structurally invalid`
      )
  } finally {
    await handle.close()
  }
}

function unsupportedLink(error: unknown): boolean {
  return ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(
    (error as NodeJS.ErrnoException).code ?? ''
  )
}
async function copyHandle(
  source: FileHandle,
  destination: FileHandle,
  size: number
): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, size))
  let position = 0
  while (position < size) {
    const { bytesRead } = await source.read(
      buffer,
      0,
      Math.min(buffer.length, size - position),
      position
    )
    if (!bytesRead) throw new Error('Managed media staging file changed')
    let written = 0
    while (written < bytesRead) {
      const result = await destination.write(buffer, written, bytesRead - written)
      if (!result.bytesWritten) throw new Error('Managed media write made no progress')
      written += result.bytesWritten
    }
    position += bytesRead
  }
}
async function publishStagedNoClobber(
  canonicalRoot: string,
  destination: string,
  stagedPath: string,
  size: number,
  fileSystem: typeof fs
): Promise<'created' | 'exists'> {
  await revalidateParent(canonicalRoot, destination, fileSystem)
  let created = false
  try {
    try {
      await fileSystem.link(stagedPath, destination)
      created = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
      if (!unsupportedLink(error)) throw error
      let destinationHandle: FileHandle | undefined
      let sourceHandle: FileHandle | undefined
      try {
        destinationHandle = await fileSystem.open(
          destination,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
          0o600
        )
        created = true
        sourceHandle = await fileSystem.open(stagedPath, fsConstants.O_RDONLY | NOFOLLOW)
        await copyHandle(sourceHandle, destinationHandle, size)
        await destinationHandle.sync()
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
        throw fallbackError
      } finally {
        await sourceHandle?.close().catch(() => undefined)
        await destinationHandle?.close().catch(() => undefined)
      }
    }
    await revalidateParent(canonicalRoot, destination, fileSystem)
    const target = await fileSystem.lstat(destination)
    if (target.isSymbolicLink() || !target.isFile() || target.size !== size)
      throw new Error('Managed media publication target is unsafe')
    return 'created'
  } catch (error) {
    if (created) await fileSystem.unlink(destination).catch(() => undefined)
    throw error
  }
}
async function publishBytesNoClobber(
  canonicalRoot: string,
  destination: string,
  bytes: Buffer,
  fileSystem: typeof fs,
  randomId: () => string
): Promise<'created' | 'exists'> {
  const temporaryPath = path.join(path.dirname(destination), `.managed-media-${randomId()}.tmp`)
  let handle: FileHandle | undefined
  try {
    handle = await fileSystem.open(
      temporaryPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
      0o600
    )
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    return await publishStagedNoClobber(
      canonicalRoot,
      destination,
      temporaryPath,
      bytes.length,
      fileSystem
    )
  } finally {
    await handle?.close().catch(() => undefined)
    await fileSystem.unlink(temporaryPath).catch(() => undefined)
  }
}
function metadataIsConsistent(
  value: unknown,
  expected: ManagedMediaMetadata
): value is ManagedMediaMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const metadata = value as Record<string, unknown>
  return (
    metadata.schema === expected.schema &&
    metadata.version === expected.version &&
    metadata.sha256 === expected.sha256 &&
    metadata.sizeBytes === expected.sizeBytes &&
    metadata.mimeType === expected.mimeType &&
    metadata.extension === expected.extension &&
    metadata.relativePath === expected.relativePath
  )
}
type ManagedMediaReferencePath = {
  storePrefix?: string
  relativePath: string
}

const CODEX_MEDIA_SCOPE_PATTERN = /^[a-z0-9_](?:[a-z0-9._-]{0,126}[a-z0-9_])?$/u
const CODEX_SCOPED_REFERENCE_PATTERN = /^codex-images\/([^/]+)\/(originals\/.+)$/u
const CODEX_LEGACY_DASH_REFERENCE_PATTERN = /^codex-images-(.+)\/(originals\/.+)$/u
const COMFY_TASK_REFERENCE_PATTERN = /^comfy-outputs\/tasks\/([^/]+)\/(originals\/.+)$/u
const LIFECYCLE_NAMESPACE_PATTERN = /^(task|model|user-output)\/([^/]+)\/(originals\/.+)$/u

/**
 * A namespace store is encoded in a reference only when it is the direct
 * `namespace/scope` child of the authorized chat-media root.  Keeping this
 * recognition strict prevents arbitrary nested directories from becoming a
 * second store-root resolution mechanism.
 */
function lifecycleNamespaceStorePrefix(
  canonicalRoot: string,
  authorizedRoot: string
): string | undefined {
  const relative = path.relative(authorizedRoot, canonicalRoot).split(path.sep).join('/')
  const segments = relative.split('/').filter(Boolean)
  if (
    segments.length !== 2 ||
    !['task', 'model', 'user-output'].includes(segments[0]) ||
    !CODEX_MEDIA_SCOPE_PATTERN.test(segments[1])
  )
    return undefined
  return `${segments[0]}/${segments[1]}`
}

function splitManagedMediaReferencePath(relativePath: string): ManagedMediaReferencePath {
  const lifecycleMatch = LIFECYCLE_NAMESPACE_PATTERN.exec(relativePath)
  if (lifecycleMatch) {
    const [, namespace, scope, innerRelativePath] = lifecycleMatch
    if (
      !CODEX_MEDIA_SCOPE_PATTERN.test(scope) ||
      !isNormalizedMediaRelativePath(innerRelativePath)
    ) {
      throw new Error('Managed media reference scope is malformed')
    }
    return {
      storePrefix: `${namespace}/${scope}`,
      relativePath: innerRelativePath
    }
  }

  const match =
    COMFY_TASK_REFERENCE_PATTERN.exec(relativePath) ??
    CODEX_SCOPED_REFERENCE_PATTERN.exec(relativePath) ??
    CODEX_LEGACY_DASH_REFERENCE_PATTERN.exec(relativePath)
  if (!match) {
    return { relativePath }
  }

  const [, scope, innerRelativePath] = match
  if (
    !CODEX_MEDIA_SCOPE_PATTERN.test(scope) ||
    !isNormalizedMediaRelativePath(innerRelativePath) ||
    (match[0].startsWith('codex-images-') && !relativePath.startsWith(`codex-images-${scope}/`))
  ) {
    throw new Error('Managed media reference scope is malformed')
  }

  return {
    storePrefix: match[0].startsWith('comfy-outputs/tasks/')
      ? `comfy-outputs/tasks/${scope}`
      : `codex-images-${scope}`,
    relativePath: innerRelativePath
  }
}

function metadataMatchesReference(
  value: unknown,
  reference: MediaReference,
  expectedRelativePath = reference.relativePath
): value is ManagedMediaMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const metadata = value as Record<string, unknown>
  const expectedExtension = extensions[reference.mimeType as SupportedMimeType]
  return (
    metadata.schema === METADATA_SCHEMA &&
    metadata.version === MANAGED_MEDIA_METADATA_VERSION &&
    metadata.sha256 === reference.sha256 &&
    metadata.sizeBytes === reference.sizeBytes &&
    metadata.mimeType === reference.mimeType &&
    metadata.extension === expectedExtension &&
    metadata.relativePath === expectedRelativePath
  )
}
function localUrl(absolutePath: string): string {
  const fileUrl = pathToFileURL(absolutePath).toString()
  return `local-media://${fileUrl.slice('file://'.length)}`
}

async function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal?: AbortSignal
): Promise<IteratorResult<T>> {
  if (!signal) return iterator.next()
  throwIfAborted(signal)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([iterator.next(), aborted])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

async function stageIterable(
  canonicalRoot: string,
  iterable: AsyncIterable<Uint8Array | string>,
  maxBytes: number | undefined,
  signal: AbortSignal | undefined,
  fileSystem: typeof fs,
  randomId: () => string
): Promise<{ stagedPath: string; size: number; sha256: string }> {
  const stagingDirectory = path.join(canonicalRoot, '.staging')
  await prepareContainedDirectory(canonicalRoot, stagingDirectory, fileSystem)
  const stagedPath = path.join(stagingDirectory, `${randomId()}.tmp`)
  let handle: FileHandle | undefined
  const iterator = iterable[Symbol.asyncIterator]()
  try {
    handle = await fileSystem.open(
      stagedPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
      0o600
    )
    const hash = createHash('sha256')
    let size = 0
    let chunkCount = 0
    for (;;) {
      const result = await nextWithAbort(iterator, signal)
      if (result.done) break
      if (++chunkCount > MAX_STRUCTURAL_CHUNKS)
        throw new ManagedMediaImportError(
          'MANAGED_MEDIA_INVALID',
          'Managed media stream contains too many chunks'
        )
      const byteLength =
        typeof result.value === 'string' ? Buffer.byteLength(result.value) : result.value.byteLength
      if (!byteLength) continue
      if (maxBytes !== undefined && byteLength > maxBytes - size)
        throw new ManagedMediaImportError(
          'MANAGED_MEDIA_TOO_LARGE',
          `Managed media exceeds the ${maxBytes} byte limit`
        )
      const chunk =
        typeof result.value === 'string'
          ? Buffer.from(result.value)
          : Buffer.from(result.value.buffer, result.value.byteOffset, result.value.byteLength)
      let written = 0
      while (written < chunk.length) {
        const result = await handle.write(chunk, written, chunk.length - written)
        if (!result.bytesWritten) throw new Error('Managed media write made no progress')
        written += result.bytesWritten
      }
      hash.update(chunk)
      size += chunk.length
    }
    throwIfAborted(signal)
    if (!size)
      throw new ManagedMediaImportError('MANAGED_MEDIA_INVALID', 'Managed media cannot be empty')
    await handle.sync()
    await handle.close()
    handle = undefined
    return { stagedPath, size, sha256: hash.digest('hex') }
  } catch (error) {
    const destroy = (iterable as { destroy?: (error?: Error) => void }).destroy
    if (typeof destroy === 'function')
      destroy.call(iterable, error instanceof Error ? error : undefined)
    await iterator.return?.().catch(() => undefined)
    await handle?.close().catch(() => undefined)
    await fileSystem.unlink(stagedPath).catch(() => undefined)
    throw error
  }
}
async function publishImport(
  canonicalRoot: string,
  staged: { stagedPath: string; size: number; sha256: string },
  input: Omit<ImportManagedMediaInput, 'bytes'>,
  dependencies: ManagedMediaStoreDependencies
): Promise<ImportedManagedMedia> {
  const fileSystem = dependencies.fs ?? fs
  const randomId = dependencies.randomId ?? randomUUID
  const authorizedRoot = await canonicalAuthorizedRoot(dependencies.authorizedRoot, fileSystem)
  const mimeType = normalizeMime(input.mimeType)
  const originalFileName = canonicalOriginalFileName(input.originalFileName)
  serializeProvenance(input.provenance)
  await validateImageFile(staged.stagedPath, staged.size, mimeType, fileSystem)
  const extension = extensions[mimeType]
  const relativePath = `originals/${staged.sha256.slice(0, 2)}/${staged.sha256}.${extension}`
  const namespacePrefix = lifecycleNamespaceStorePrefix(canonicalRoot, authorizedRoot)
  const referencePath = namespacePrefix ? `${namespacePrefix}/${relativePath}` : relativePath
  const originalsDirectory = path.join(canonicalRoot, 'originals', staged.sha256.slice(0, 2))
  const metadataDirectory = path.join(canonicalRoot, 'metadata')
  await prepareContainedDirectory(canonicalRoot, originalsDirectory, fileSystem)
  await prepareContainedDirectory(canonicalRoot, metadataDirectory, fileSystem)
  const absolutePath = path.join(canonicalRoot, ...relativePath.split('/'))
  const metadataPath = path.join(metadataDirectory, `${staged.sha256}.json`)
  return withManagedMediaIdLock(staged.sha256, async () => {
    noteManagedMediaImport(staged.sha256)
    const originalPublication = await publishStagedNoClobber(
      canonicalRoot,
      absolutePath,
      staged.stagedPath,
      staged.size,
      fileSystem
    )
    let metadataCreated = false
    try {
      const originalHandle = await fileSystem.open(absolutePath, fsConstants.O_RDONLY | NOFOLLOW)
      try {
        const stat = await originalHandle.stat()
        if (
          !stat.isFile() ||
          stat.size !== staged.size ||
          (await hashHandle(originalHandle, staged.size)) !== staged.sha256
        )
          throw new Error('Managed media destination conflicts with existing content')
      } finally {
        await originalHandle.close()
      }
      // Wall-clock time: the cleanup's retention time is measured against it.
      const reusedAt = new Date()
      // The same bytes were stored before (perhaps as an orphan past its retention time): this
      // import hands them out again, so their retention time starts again too.
      if (originalPublication === 'exists')
        await refreshReusedFileTimes(absolutePath, fileSystem, reusedAt)
      const metadata: ManagedMediaMetadata = {
        schema: METADATA_SCHEMA,
        version: MANAGED_MEDIA_METADATA_VERSION,
        sha256: staged.sha256,
        sizeBytes: staged.size,
        mimeType,
        extension,
        relativePath
      }
      const metadataBytes = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`)
      if (metadataBytes.length > MAX_METADATA_BYTES)
        throw new Error('Managed media metadata is too large')
      const metadataPublication = await publishBytesNoClobber(
        canonicalRoot,
        metadataPath,
        metadataBytes,
        fileSystem,
        randomId
      )
      metadataCreated = metadataPublication === 'created'
      if (metadataPublication === 'exists') {
        let valid = false
        try {
          valid = metadataIsConsistent(
            JSON.parse(
              (await readRegularFile(metadataPath, MAX_METADATA_BYTES, fileSystem)).toString()
            ),
            metadata
          )
        } catch {
          valid = false
        }
        if (!valid) throw new Error('Managed media metadata conflicts with existing content')
        await refreshReusedFileTimes(metadataPath, fileSystem, reusedAt)
      }
      const stored = JSON.parse(
        (await readRegularFile(metadataPath, MAX_METADATA_BYTES, fileSystem)).toString()
      ) as unknown
      if (!metadataIsConsistent(stored, metadata))
        throw new Error('Managed media metadata conflicts with existing content')
      const reference = normalizeMediaReference({
        version: MEDIA_REFERENCE_VERSION,
        kind: 'managed',
        relativePath: referencePath,
        sha256: staged.sha256,
        sizeBytes: staged.size,
        mimeType,
        originalFileName
      })
      if (!reference) throw new Error('Failed to construct managed media reference')
      noteManagedMediaImport(staged.sha256)
      return { reference, absolutePath, localMediaUrl: localUrl(absolutePath), metadataPath }
    } catch (error) {
      if (originalPublication === 'created')
        await fileSystem.unlink(absolutePath).catch(() => undefined)
      if (metadataCreated) await fileSystem.unlink(metadataPath).catch(() => undefined)
      throw error
    }
  })
}

export async function importManagedMediaStream(
  input: ImportManagedMediaStreamInput,
  dependencies: ManagedMediaStoreDependencies
): Promise<ImportedManagedMedia> {
  const fileSystem = dependencies.fs ?? fs
  const randomId = dependencies.randomId ?? randomUUID
  const authorizedRoot = await canonicalAuthorizedRoot(dependencies.authorizedRoot, fileSystem)
  const canonicalRoot = await prepareStoreRoot(input.chatMediaRoot, authorizedRoot, fileSystem)
  throwIfAborted(input.signal)
  const iterable = input.stream as AsyncIterable<Uint8Array | string>
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function')
    throw new Error('Managed media stream must be async iterable')
  const staged = await stageIterable(
    canonicalRoot,
    iterable,
    sizeLimit(input.maxBytes),
    input.signal,
    fileSystem,
    randomId
  )
  try {
    return await publishImport(canonicalRoot, staged, input, dependencies)
  } finally {
    await fileSystem.unlink(staged.stagedPath).catch(() => undefined)
  }
}

/**
 * The calls of one read of a source (which may be a stalled or hostile mount), each with a
 * deadline from when it gets its slot: no more than operationTimeoutMs, nor past the copy's
 * cap once startCopy() set it. Without a guard (main-owned callers) a call runs as it is.
 */
function guardedSourceCalls(
  guard: ImportSourceGuard | undefined,
  { key, file, gate }: { key: string; file: string; gate?: ImportSourceGate }
) {
  // Monotonic time; set when the open gets its slot (see ImportSourceGuard).
  let copyDeadline = Number.POSITIVE_INFINITY
  let timedOut = false
  return {
    /** Whether a call hit its deadline (its handle may still wait for a stalled call). */
    get timedOut() {
      return timedOut
    },
    /** The copy's cap starts now, for a source of sizeBytes. */
    startCopy(sizeBytes: number): void {
      if (!guard) return
      copyDeadline =
        monotonicNow() +
        Math.min(
          guard.copyMaxTimeoutMs ?? IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS,
          guard.copyBaseTimeoutMs + Math.ceil((sizeBytes / guard.copyMinBytesPerSecond) * 1000)
        )
    },
    call<T>(operation: () => Promise<T>, onLateResult?: (value: T) => void): Promise<T> {
      if (!guard) return operation()
      return runImportSourceOperation(operation, {
        key,
        file,
        timeoutMs: guard.operationTimeoutMs,
        notAfter: () => copyDeadline,
        gate,
        onLateResult
      }).catch((error: unknown) => {
        if ((error as ManagedMediaImportError)?.code === 'MANAGED_MEDIA_IMPORT_TIMEOUT')
          timedOut = true
        throw error
      })
    }
  }
}

/**
 * Reads one source file main granted for a single read (a file the user dropped from a
 * mapped network drive) into memory, at most maxBytes, with the guards of an import's source
 * calls: the open, the stat and every read run under the import-source gate, each with its
 * own deadline, and the whole read under the copy's cap from when the open got its slot; a
 * handle that opens late is closed, and one whose call stalled is closed in the background.
 * Refused: anything but a regular file, and more than maxBytes (also bytes that appear while
 * it is read). Errors never contain the path.
 */
export async function readImportSourceFile(
  sourcePath: string,
  {
    maxBytes,
    guard = DEFAULT_IMPORT_SOURCE_GUARD,
    key = importSourceRootKey(sourcePath),
    file = sourcePath,
    gate,
    fs: fileSystem = fs
  }: {
    maxBytes: number
    guard?: ImportSourceGuard
    /** The gate key and file of the path the user named (default: of sourcePath). */
    key?: string
    file?: string
    gate?: ImportSourceGate
    fs?: typeof fs
  }
): Promise<Buffer> {
  const tooLarge = () =>
    new ManagedMediaImportError(
      'MANAGED_MEDIA_TOO_LARGE',
      `Managed media source exceeds the ${maxBytes} byte limit`
    )
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new ManagedMediaImportError('MANAGED_MEDIA_INVALID', 'Invalid managed media read limit')
  const source = guardedSourceCalls(guard, { key, file, gate })
  let handle: FileHandle
  try {
    handle = await source.call(
      () => {
        source.startCopy(maxBytes)
        return fileSystem.open(sourcePath, fsConstants.O_RDONLY | NOFOLLOW | NONBLOCK)
      },
      (lateHandle) => void lateHandle.close().catch(() => undefined)
    )
  } catch (error) {
    if (error instanceof ManagedMediaImportError) throw error
    throw new ManagedMediaImportError('MANAGED_MEDIA_IO', 'Unable to read managed media source')
  }
  try {
    const opened = await source.call(() => handle.stat())
    if (!opened.isFile())
      throw new ManagedMediaImportError(
        'MANAGED_MEDIA_INVALID',
        'Managed media source is not a file'
      )
    if (opened.size > maxBytes) throw tooLarge()
    const chunk = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, maxBytes + 1))
    const chunks: Buffer[] = []
    let total = 0
    // One byte more than the limit detects growth without reading an unbounded file.
    for (;;) {
      const length = Math.min(chunk.length, maxBytes + 1 - total)
      const { bytesRead } = await source.call(() => handle.read(chunk, 0, length, total))
      if (!bytesRead) break
      total += bytesRead
      if (total > maxBytes) throw tooLarge()
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)))
    }
    return Buffer.concat(chunks, total)
  } catch (error) {
    if (error instanceof ManagedMediaImportError) throw error
    throw new ManagedMediaImportError('MANAGED_MEDIA_IO', 'Unable to read managed media source')
  } finally {
    // FileHandle.close() waits for the handle's pending calls: after a deadline it would wait
    // for the stalled call, so it is then left to finish in the background.
    if (source.timedOut) void handle.close().catch(() => undefined)
    else await handle.close().catch(() => undefined)
  }
}

export async function importManagedMediaFile(
  input: ImportManagedMediaFileInput,
  dependencies: ManagedMediaStoreDependencies
): Promise<ImportedManagedMedia> {
  const fileSystem = dependencies.fs ?? fs
  const randomId = dependencies.randomId ?? randomUUID
  const authorizedRoot = await canonicalAuthorizedRoot(dependencies.authorizedRoot, fileSystem)
  const canonicalRoot = await prepareStoreRoot(input.chatMediaRoot, authorizedRoot, fileSystem)
  throwIfAborted(input.signal)
  const resolvedSource = path.resolve(input.sourcePath)
  const source = guardedSourceCalls(input.sourceGuard, {
    key: importSourceRootKey(resolvedSource),
    file: resolvedSource
  })
  const onSource = <T>(operation: () => Promise<T>, onLateResult?: (value: T) => void) =>
    source.call(operation, onLateResult)
  const sourceLstat = await onSource(() => fileSystem.lstat(resolvedSource))
  if (sourceLstat.isSymbolicLink() || !sourceLstat.isFile())
    throw new Error('Managed media source must be a regular non-symlink file')
  const canonicalSource = await onSource(() => realPathIn(fileSystem, resolvedSource))
  if (comparisonPath(canonicalSource) !== comparisonPath(resolvedSource))
    throw new Error('Managed media source must be canonical')
  // This check forbids, so it compares the names Windows itself gives (a mapped drive's folder by
  // its share): no other spelling of the store's folder gets past it.
  const sharedSource = await onSource(() => fileSystem.realpath(resolvedSource))
  if (isPathInsideRoot(await fileSystem.realpath(canonicalRoot), sharedSource))
    throw new Error('Managed media source cannot be a managed target or temporary file')
  const maxBytes = sizeLimit(input.maxBytes)
  if (!sourceLstat.size) throw new Error('Managed media cannot be empty')
  if (maxBytes !== undefined && sourceLstat.size > maxBytes)
    throw new ManagedMediaImportError(
      'MANAGED_MEDIA_TOO_LARGE',
      `Managed media exceeds the ${maxBytes} byte limit`
    )
  const sourceHandle = await onSource(
    () => {
      // The copy's cap starts now that its open has a slot, not when the import was asked.
      source.startCopy(sourceLstat.size)
      return fileSystem.open(resolvedSource, fsConstants.O_RDONLY | NOFOLLOW | NONBLOCK)
    },
    (lateHandle) => void lateHandle.close().catch(() => undefined)
  )
  let staged: { stagedPath: string; size: number; sha256: string } | undefined
  try {
    const opened = await onSource(() => sourceHandle.stat())
    if (
      !opened.isFile() ||
      opened.dev !== sourceLstat.dev ||
      opened.ino !== sourceLstat.ino ||
      opened.size !== sourceLstat.size ||
      opened.mtimeMs !== sourceLstat.mtimeMs
    )
      throw new Error('Managed media source changed before import')
    // Read to the end of the file, not just the stat size: bytes that appear during the copy
    // count against maxBytes in stageIterable (which stops the copy there), and a size that
    // differs from the stat is refused below and by the after-copy stat.
    async function* chunks(): AsyncGenerator<Buffer> {
      const buffer = Buffer.allocUnsafe(Math.min(IO_CHUNK_BYTES, opened.size))
      let position = 0
      for (;;) {
        throwIfAborted(input.signal)
        const { bytesRead } = await onSource(() =>
          sourceHandle.read(buffer, 0, buffer.length, position)
        )
        if (!bytesRead) break
        position += bytesRead
        yield Buffer.from(buffer.subarray(0, bytesRead))
      }
      if (position !== opened.size) throw new Error('Managed media source changed during import')
    }
    staged = await stageIterable(
      canonicalRoot,
      chunks(),
      maxBytes,
      input.signal,
      fileSystem,
      randomId
    )
    const after = await onSource(() => sourceHandle.stat())
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    )
      throw new Error('Managed media source changed during import')
    return await publishImport(canonicalRoot, staged, input, dependencies)
  } finally {
    // FileHandle.close() waits for the handle's pending calls: after a deadline it would wait
    // for the stalled read, so it is then left to finish in the background.
    if (source.timedOut) void sourceHandle.close().catch(() => undefined)
    else await sourceHandle.close().catch(() => undefined)
    if (staged) await fileSystem.unlink(staged.stagedPath).catch(() => undefined)
  }
}

/** Compatibility wrapper. New main-owned callers should prefer file or stream import. */
export async function importManagedMedia(
  root: string,
  input: ImportManagedMediaInput,
  dependencies: ManagedMediaStoreDependencies
): Promise<ImportedManagedMedia> {
  const maxBytes = sizeLimit(input.maxBytes)
  if (maxBytes !== undefined && input.bytes.byteLength > maxBytes)
    throw new ManagedMediaImportError(
      'MANAGED_MEDIA_TOO_LARGE',
      `Managed media exceeds the ${maxBytes} byte limit`
    )
  const bytes = Buffer.isBuffer(input.bytes)
    ? input.bytes
    : Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
  return importManagedMediaStream(
    {
      chatMediaRoot: root,
      stream: (async function* () {
        yield bytes
      })(),
      mimeType: input.mimeType,
      originalFileName: input.originalFileName,
      provenance: input.provenance,
      maxBytes: input.maxBytes,
      signal: input.signal
    },
    dependencies
  )
}

/** Materialize only the selected content, never a later unverified pathname read. */
export async function readManagedMediaBytes(
  chatMediaRoot: string,
  selected: Pick<ManagedMediaMetadata, 'relativePath' | 'mimeType' | 'sizeBytes' | 'sha256'>,
  dependencies: Pick<ManagedMediaStoreDependencies, 'authorizedRoot' | 'fs'> & {
    maxBytes?: number
  }
): Promise<Buffer> {
  const fileSystem = dependencies.fs ?? fs
  try {
    const { maxBytes } = dependencies
    if (
      (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) ||
      !Number.isSafeInteger(selected.sizeBytes) ||
      selected.sizeBytes <= 0 ||
      (maxBytes !== undefined && selected.sizeBytes > maxBytes) ||
      !/^[a-f0-9]{64}$/.test(selected.sha256) ||
      !isNormalizedMediaRelativePath(selected.relativePath) ||
      normalizeMime(selected.mimeType) !== selected.mimeType ||
      !selected.relativePath.endsWith('.' + extensions[selected.mimeType])
    )
      throw new Error('Invalid selected managed media metadata')
    const authorizedRoot = await canonicalAuthorizedRoot(dependencies.authorizedRoot, fileSystem)
    const canonicalRoot = await existingStoreRoot(chatMediaRoot, authorizedRoot, fileSystem)
    const absolutePath = path.join(canonicalRoot, ...selected.relativePath.split('/'))
    await validateExistingPath(canonicalRoot, absolutePath, 'file', fileSystem)
    // Cap allocation to the selected size, not just the transport limit. Hash the exact returned
    // buffer so even an in-place write with restored timestamps cannot substitute request bytes.
    const bytes = await readRegularFile(absolutePath, selected.sizeBytes, fileSystem, true)
    if (
      bytes.length !== selected.sizeBytes ||
      createHash('sha256').update(bytes).digest('hex') !== selected.sha256
    )
      throw new Error('Selected managed media failed integrity validation')
    await canonicalAuthorizedRoot(authorizedRoot, fileSystem)
    await validateExistingPath(canonicalRoot, absolutePath, 'file', fileSystem)
    return bytes
  } catch (error) {
    if (error instanceof ManagedMediaResolutionError) throw error
    throw new ManagedMediaResolutionError(
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'MANAGED_MEDIA_MISSING'
        : 'MANAGED_MEDIA_CORRUPT',
      'Unable to read selected managed media',
      { cause: error }
    )
  }
}

export async function resolveManagedMediaReference(
  chatMediaRoot: string,
  value: unknown,
  dependencies: Pick<ManagedMediaStoreDependencies, 'authorizedRoot' | 'fs'>
): Promise<ResolvedManagedMedia> {
  const fileSystem = dependencies.fs ?? fs
  const reference = normalizeMediaReference(value)
  if (!reference || reference.kind !== 'managed')
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Invalid managed media reference'
    )
  let mimeType: SupportedMimeType
  try {
    mimeType = normalizeMime(reference.mimeType ?? '')
  } catch (error) {
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Unsupported managed media reference type',
      { cause: error }
    )
  }
  let referencePath: ManagedMediaReferencePath
  try {
    referencePath = splitManagedMediaReferencePath(reference.relativePath)
  } catch (error) {
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Malformed managed media reference path',
      { cause: error }
    )
  }
  const expectedPath = `originals/${reference.sha256?.slice(0, 2)}/${reference.sha256}.${extensions[mimeType]}`
  if (referencePath.relativePath !== expectedPath)
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Forged managed media reference path'
    )
  let canonicalRoot: string
  try {
    const authorizedRoot = await canonicalAuthorizedRoot(dependencies.authorizedRoot, fileSystem)
    const requestedStoreRoot = referencePath.storePrefix
      ? path.resolve(authorizedRoot, ...referencePath.storePrefix.split('/'))
      : chatMediaRoot
    canonicalRoot = await existingStoreRoot(requestedStoreRoot, authorizedRoot, fileSystem)
  } catch (error) {
    if (error instanceof ManagedMediaResolutionError) throw error
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Managed media root is invalid',
      {
        cause: error
      }
    )
  }
  const absolutePath = path.join(canonicalRoot, ...referencePath.relativePath.split('/'))
  const metadataPath = path.join(canonicalRoot, 'metadata', `${reference.sha256}.json`)
  if (
    !isPathInsideRoot(canonicalRoot, absolutePath) ||
    !isPathInsideRoot(canonicalRoot, metadataPath)
  )
    throw new ManagedMediaResolutionError(
      'MANAGED_MEDIA_CORRUPT',
      'Managed media reference escapes root'
    )
  try {
    await validateExistingPath(
      canonicalRoot,
      path.join(canonicalRoot, 'metadata'),
      'directory',
      fileSystem
    )
    await validateExistingPath(
      canonicalRoot,
      path.join(canonicalRoot, 'originals'),
      'directory',
      fileSystem
    )
    await validateExistingPath(canonicalRoot, metadataPath, 'file', fileSystem)
    await validateExistingPath(canonicalRoot, absolutePath, 'file', fileSystem)
    const metadataBytes = await readRegularFile(metadataPath, MAX_METADATA_BYTES, fileSystem, true)
    const metadata = JSON.parse(metadataBytes.toString()) as unknown
    if (!metadataMatchesReference(metadata, reference, referencePath.relativePath))
      throw new ManagedMediaResolutionError(
        'MANAGED_MEDIA_CORRUPT',
        'Managed media metadata does not match reference'
      )
    const before = await fileSystem.lstat(absolutePath)
    if (before.isSymbolicLink() || !before.isFile() || before.size !== reference.sizeBytes)
      throw new ManagedMediaResolutionError(
        'MANAGED_MEDIA_CORRUPT',
        'Managed media original is unsafe'
      )
    const handle = await fileSystem.open(absolutePath, fsConstants.O_RDONLY | NOFOLLOW)
    try {
      const opened = await handle.stat()
      if (!sameFileState(before, opened))
        throw new ManagedMediaResolutionError(
          'MANAGED_MEDIA_CORRUPT',
          'Managed media changed before hashing'
        )
      const contentHash = await hashHandle(handle, before.size)
      const after = await handle.stat()
      const current = await fileSystem.lstat(absolutePath)
      if (
        !sameFileState(before, opened) ||
        !sameFileState(opened, after) ||
        !sameFileState(after, current) ||
        contentHash !== reference.sha256
      )
        throw new ManagedMediaResolutionError(
          'MANAGED_MEDIA_CORRUPT',
          'Managed media original failed integrity validation'
        )
    } finally {
      await handle.close()
    }
    // Consumers must use this result immediately. Reopening absolutePath/localMediaUrl later has a
    // residual rename race because Node lacks portable directory-relative open APIs.
    return {
      reference,
      absolutePath,
      storeRoot: canonicalRoot,
      localMediaUrl: localUrl(absolutePath),
      metadataPath,
      metadata: metadata as ManagedMediaMetadata,
      integrityVerified: true,
      verifiedAt: new Date().toISOString()
    }
  } catch (error) {
    if (error instanceof ManagedMediaResolutionError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ManagedMediaResolutionError('MANAGED_MEDIA_MISSING', 'Managed media is missing', {
        cause: error
      })
    throw new ManagedMediaResolutionError('MANAGED_MEDIA_CORRUPT', 'Managed media is corrupt', {
      cause: error
    })
  }
}
