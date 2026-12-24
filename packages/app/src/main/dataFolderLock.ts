// packages/app/src/main/dataFolderLock.ts
// One computer at a time on a data folder. Electron's single-instance lock only covers one
// computer, and a data folder on a NAS or a shared drive can be opened from several.
//
// The lock is an exclusive SQLite transaction on `in-use.sqlite`, held until the process ends: the
// operating system drops it however that happens, so no holder is ever judged by its age. Nothing
// is written to that file. `in-use.json` beside it only records who holds it.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app, dialog, powerMonitor, type BrowserWindow, type MessageBoxSyncOptions } from 'electron'
import { mainText } from './i18n/mainText'

const DATA_FOLDER_LOCK_FILE = 'in-use.sqlite'
const DATA_FOLDER_OWNER_FILE = 'in-use.json'
/** They belong to the folder they are in and never move with its data. */
export const DATA_FOLDER_LOCK_FILES: ReadonlySet<string> = new Set([
  DATA_FOLDER_LOCK_FILE,
  DATA_FOLDER_OWNER_FILE
])

// About 3 s: the holder may be on its way out, as in a restart.
const STARTUP_ATTEMPTS = 15
const STARTUP_RETRY_MS = 200
const RETRY_UNTIL_HELD_MS = 10_000
const CHECK_MS = 60_000
// The network is often not back when the computer wakes up.
const AFTER_RESUME_RETRY_MS = 5_000
const AFTER_RESUME_MS = 2 * 60_000
const KEEP_USING_MS = 10 * 60_000
const LAUNCH_CONFIRM_MS = 10_000

type Owner = { host: string; token: string }

/** 'garbled': no record, or not one. 'unreachable': the drive did not let it be read. */
type ReadOwner = Owner | 'garbled' | 'unreachable'

function release(lock: DatabaseSync | null): void {
  try {
    lock?.close()
  } catch {
    // Gone together with its drive.
  }
}

function tryLock(directory: string): DatabaseSync | 'busy' | Error {
  let lock: DatabaseSync | null = null
  try {
    lock = new DatabaseSync(path.join(directory, DATA_FOLDER_LOCK_FILE))
    lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
    return lock
  } catch (error) {
    release(lock)
    // SQLITE_BUSY, whatever its extended code.
    const code = (error as { errcode?: number }).errcode ?? 0
    return (code & 0xff) === 5 ? 'busy' : (error as Error)
  }
}

function readOwner(directory: string): ReadOwner {
  let text: string
  try {
    text = fs.readFileSync(path.join(directory, DATA_FOLDER_OWNER_FILE), 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'garbled' : 'unreachable'
  }
  try {
    const { host, token } = JSON.parse(text) as Partial<Owner>
    if (typeof host === 'string' && typeof token === 'string') return { host, token }
  } catch {
    // Not a record.
  }
  return 'garbled'
}

const isThisComputer = (host: string): boolean => host.toLowerCase() === os.hostname().toLowerCase()

const isRecordOfThisComputer = (owner: ReadOwner): boolean =>
  typeof owner !== 'string' && isThisComputer(owner.host)

/** Another computer has the folder; its name when the record can be read. */
type UsedElsewhere = { usedBy: string | undefined }

const usedElsewhere = (owner: ReadOwner): UsedElsewhere => ({
  usedBy: typeof owner === 'string' ? undefined : owner.host
})

/** The record is read only after trying: whoever took the lock meanwhile has written it by then. */
function tryLockForAWhile(directory: string): {
  attempt: ReturnType<typeof tryLock>
  owner: ReadOwner
} {
  let attempt = tryLock(directory)
  for (let tried = 1; attempt === 'busy' && tried < STARTUP_ATTEMPTS; tried += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STARTUP_RETRY_MS)
    attempt = tryLock(directory)
  }
  return { attempt, owner: readOwner(directory) }
}

/**
 * Whether another computer has this data folder, for leaving it alone before copying it. Creates
 * nothing: a folder without the lock file has never been taken.
 */
export function isDataFolderUsedElsewhere(directory: string): boolean {
  if (!fs.existsSync(path.join(directory, DATA_FOLDER_LOCK_FILE))) return false
  const { attempt, owner } = tryLockForAWhile(directory)
  if (attempt === 'busy') return !isRecordOfThisComputer(owner)
  if (!(attempt instanceof Error)) release(attempt)
  return false
}

/**
 * Chromium's single-instance lock was refused. That is an instance on this computer, or another
 * computer that uses the folder: its `lockfile` cannot be opened twice over a share either, so
 * the lock of this module has to say which. 'free' means the holder has just gone.
 */
function judgeRefusedInstance(directory: string): 'second-instance' | 'free' | UsedElsewhere {
  let attempt = tryLock(directory)
  if (attempt === 'busy') {
    // The usual second launch: leave at once, without the wait.
    if (isRecordOfThisComputer(readOwner(directory))) return 'second-instance'
    const later = tryLockForAWhile(directory)
    attempt = later.attempt
    if (attempt === 'busy') {
      return isRecordOfThisComputer(later.owner) ? 'second-instance' : usedElsewhere(later.owner)
    }
    if (!(attempt instanceof Error)) {
      release(attempt)
      return 'free'
    }
  }
  // Free at once: an older version here or on another computer. Nothing tells which.
  if (!(attempt instanceof Error)) release(attempt)
  return 'second-instance'
}

/**
 * Ends the app at once, with its child processes. Not app.quit nor app.exit: both let the saves
 * already queued run first, over what the other computer wrote.
 */
export function quitWithoutSaving(
  childProcessIds: number[],
  run: typeof spawnSync = spawnSync,
  kill: (pid: number, signal: NodeJS.Signals) => unknown = (pid, signal) =>
    process.kill(pid, signal)
): void {
  for (const pid of childProcessIds) {
    try {
      if (process.platform === 'win32') {
        run('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, timeout: 5_000 })
      } else {
        kill(pid, 'SIGKILL')
      }
    } catch {
      // Already gone.
    }
  }
  // Not taskkill /T on this process: what it opened for the user (Photoshop, an editor, a browser)
  // counts as its child too, and would be killed with its unsaved work.
  kill(process.pid, 'SIGKILL')
}

export type DataFolderLockOptions = {
  getWindow: () => BrowserWindow | null
  childProcessIds: () => number[]
  /** Automated test runs are told nothing on screen, only in the log. */
  automated?: boolean
  /** Returns the index of the button clicked. Must block, so that nothing is saved meanwhile. */
  ask?: (window: BrowserWindow | null, options: MessageBoxSyncOptions) => number
  quit?: (childProcessIds: number[]) => void
}

const askWithDialog = (window: BrowserWindow | null, options: MessageBoxSyncOptions): number =>
  window && !window.isDestroyed()
    ? dialog.showMessageBoxSync(window, options)
    : dialog.showMessageBoxSync(options)

class DataFolderLock {
  private readonly token = randomUUID()
  private readonly startedAt = new Date().toISOString()
  private tokenAtStart: string | undefined
  /** The record could not be had at the start: the one found first may be from before this run. */
  private startRecordUnread = false
  private held: DatabaseSync | null = null
  private recorded = false
  private unreadable = 0
  private takenElsewhere = false
  private looking = false
  private keptUsing: { token: string | undefined; until: number } | null = null
  private quickUntil = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly directory: string,
    private readonly options: DataFolderLockOptions
  ) {}

  /** Takes the folder for this run. Says who has it when another computer does. */
  claim(): UsedElsewhere | undefined {
    const { attempt, owner } = tryLockForAWhile(this.directory)
    if (typeof owner !== 'string') this.tokenAtStart = owner.token
    // A drive that is away can answer "not found" too, which reads like having no record.
    this.startRecordUnread =
      owner === 'unreachable' || (owner === 'garbled' && attempt instanceof Error)
    if (attempt === 'busy') {
      if (!isRecordOfThisComputer(owner)) return usedElsewhere(owner)
      console.log('[DataFolder] Held by another instance on this computer; continuing.')
    } else if (attempt instanceof Error) {
      console.warn('[DataFolder] Could not lock the data folder; continuing without it:', attempt)
    } else {
      this.hold(attempt)
    }
    return undefined
  }

  /** A sleeping or disconnected computer can lose its lock on a server: look again and again. */
  watch(): void {
    powerMonitor.on('resume', () => {
      this.quickUntil = Date.now() + AFTER_RESUME_MS
      this.tick()
    })
    this.schedule(this.held ? CHECK_MS : RETRY_UNTIL_HELD_MS)
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(this.tick, delay)
    this.timer.unref?.()
  }

  private readonly tick = (): void => {
    // The look under way schedules the next one. A resume event can arrive during it, also while
    // its question is open.
    if (this.looking) return
    this.looking = true
    void this.look()
  }

  private async look(): Promise<void> {
    let known = false
    try {
      // On a server that is gone, opening the lock blocks for minutes, and the check is
      // synchronous: ask for the folder off the main thread first.
      const reachable = await fs.promises.stat(this.directory).then(
        () => true,
        () => false
      )
      if (reachable) known = this.check()
    } finally {
      this.looking = false
      if (known) this.quickUntil = 0
      const usual = this.held || this.takenElsewhere ? CHECK_MS : RETRY_UNTIL_HELD_MS
      this.schedule(Date.now() < this.quickUntil ? AFTER_RESUME_RETRY_MS : usual)
    }
  }

  /** False when it could not tell who has the folder. */
  private check(): boolean {
    const attempt = tryLock(this.directory)
    if (attempt === 'busy') return this.checkHolder()
    // Any other error is the drive being out of reach.
    if (attempt instanceof Error) return false
    return this.retake(attempt)
  }

  private hold(lock: DatabaseSync): void {
    release(this.held)
    this.held = lock
    this.takenElsewhere = false
    this.unreadable = 0
    this.writeOwner()
  }

  /**
   * The lock was free at a check: hold it, and see who had it in between. False when that could
   * not be read.
   */
  private retake(lock: DatabaseSync): boolean {
    const owner = readOwner(this.directory)
    // Holding it writes over the record: one that cannot be read gets a second look first.
    if (owner === 'unreachable' && ++this.unreadable < 2) {
      release(lock)
      return false
    }
    // Held elsewhere since this run started: what it has in memory is out of date.
    const visitor =
      !this.startRecordUnread &&
      typeof owner !== 'string' &&
      this.isElsewhere(owner) &&
      owner.token !== this.tokenAtStart
        ? owner
        : undefined
    this.hold(lock)
    if (visitor) {
      this.ask(
        mainText('dataFolder.visited', { host: visitor.host }),
        `${mainText('dataFolder.outOfDate')}\n\n${mainText('dataFolder.consequences')}`,
        visitor.token
      )
    }
    return true
  }

  /** Refused: by the lock held here, or by someone who has taken the folder over. */
  private checkHolder(): boolean {
    let owner = readOwner(this.directory)
    // Without its own record there, the one in the file is a leftover and says nothing: only
    // letting go of the lock can tell whether it is still held here.
    if (!this.held || this.recorded) {
      if (owner === 'unreachable') return false
      if (owner !== 'garbled' && !this.isElsewhere(owner)) {
        this.unreadable = 0
        return true
      }
      // A garbled record may be in the middle of being written: believe it the second time.
      if (owner === 'garbled' && ++this.unreadable < 2) return false
    }
    if (this.held) {
      // The lock held here may be lost. Let go and ask again: getting it back means that nobody
      // else has the folder now.
      release(this.held)
      this.held = null
      const again = tryLock(this.directory)
      if (again instanceof Error) return false
      if (again !== 'busy') return this.retake(again)
      // The new holder may have written its record since the read above.
      const latest = readOwner(this.directory)
      if (typeof latest !== 'string') owner = latest
      if (typeof owner !== 'string' && !this.isElsewhere(owner)) return true
    }
    this.takenElsewhere = true
    const other = typeof owner === 'string' ? undefined : owner
    this.ask(
      other
        ? mainText('dataFolder.taken', { host: other.host })
        : mainText('dataFolder.takenUnnamed'),
      mainText('dataFolder.consequences'),
      other?.token
    )
    return true
  }

  private isElsewhere(owner: Owner): boolean {
    return owner.token !== this.token && !isThisComputer(owner.host)
  }

  private writeOwner(): void {
    const record = { schema: 1, host: os.hostname(), token: this.token, startedAt: this.startedAt }
    try {
      fs.writeFileSync(path.join(this.directory, DATA_FOLDER_OWNER_FILE), JSON.stringify(record))
      this.recorded = true
      // Another computer's record found from here on was written after this one.
      this.tokenAtStart = undefined
      this.startRecordUnread = false
    } catch (error) {
      this.recorded = false
      console.warn('[DataFolder] Could not record who holds the data folder:', error)
    }
  }

  /** Synchronous from here to the quit, so that nothing queued in this process gets to run. */
  private ask(message: string, detail: string, token: string | undefined): void {
    // Keep Using answers for that holder for a while, whether it still has the folder or has left.
    const kept = this.keptUsing
    if (kept && kept.token === token && Date.now() < kept.until) return
    console.warn(`[DataFolder] ${message}`)
    if (this.options.automated) return
    const response = (this.options.ask ?? askWithDialog)(this.options.getWindow(), {
      type: 'warning',
      title: mainText('dataFolder.title'),
      message,
      detail,
      buttons: [mainText('dataFolder.quitUnsaved'), mainText('dataFolder.keepUsing')],
      defaultId: 0,
      // Esc or closing the box must never quit.
      cancelId: 1,
      noLink: true
    })
    if (response === 0) {
      ;(this.options.quit ?? quitWithoutSaving)(this.options.childProcessIds())
    } else {
      this.keptUsing = { token, until: Date.now() + KEEP_USING_MS }
    }
  }
}

/** 'open': go on. 'second-instance': leave quietly, it is open on this computer. */
export type DataFolderClaim = 'open' | 'second-instance' | UsedElsewhere

/**
 * Decides whether this run may use the data folder, and takes it if so. On anything but 'open'
 * the caller must start and register nothing.
 */
export function claimDataFolder(
  directory: string,
  requestInstanceLock: () => boolean,
  options: DataFolderLockOptions
): DataFolderClaim {
  if (!requestInstanceLock()) {
    const holder = judgeRefusedInstance(directory)
    if (holder !== 'free') return holder
    if (!requestInstanceLock()) return 'second-instance'
  }
  const lock = new DataFolderLock(directory, options)
  const elsewhere = lock.claim()
  if (elsewhere) return elsewhere
  void app.whenReady().then(() => lock.watch())
  return 'open'
}

/** Chromium writes into its folders once the app is ready, which any wait lets happen. */
function moveChromiumTo(directory: string): boolean {
  try {
    fs.mkdirSync(directory, { recursive: true })
    app.setPath('userData', directory)
    app.setPath('sessionData', directory)
    return true
  } catch (error) {
    console.warn('[DataFolder] Could not move to a stand-in folder:', error)
    return false
  }
}

/**
 * Tells the user that another computer has the data, and ends the run.
 *
 * An app the launcher started confirms its start first: the launcher counts an exit before that
 * as a failed start, and after three it rolls back to a version that does not look for this lock.
 */
export function leaveDataToOtherComputer(
  { usedBy }: UsedElsewhere,
  options: {
    automated?: boolean
    /** Given when the launcher started this run. */
    confirmLaunch?: () => Promise<unknown>
    /** Used instead of the data folder while the confirmation is waited for. */
    standInDirectory: string
  }
): void {
  const message = usedBy
    ? mainText('dataFolder.inUse', { host: usedBy })
    : mainText('dataFolder.inUseUnnamed')
  console.warn(`[DataFolder] ${message}`)
  // The computer that has the folder must be able to start again while this message is open.
  app.releaseSingleInstanceLock()
  const tell = (): void => {
    if (!options.automated) dialog.showErrorBox(mainText('dataFolder.title'), message)
    app.exit(0)
  }
  const { confirmLaunch, standInDirectory } = options
  if (!confirmLaunch || !moveChromiumTo(standInDirectory)) {
    tell()
    return
  }
  let deadline: ReturnType<typeof setTimeout> | undefined
  void Promise.race([
    confirmLaunch(),
    new Promise((resolve) => {
      deadline = setTimeout(resolve, LAUNCH_CONFIRM_MS)
    })
  ])
    .catch((error) => console.warn('[DataFolder] Could not confirm the start:', error))
    .finally(() => {
      clearTimeout(deadline)
      tell()
    })
}
