import { closeSync, existsSync, lstatSync, openSync, readSync, rmSync } from 'node:fs'
import path from 'node:path'
import { isOnNetworkDrive } from './networkDrive'

type Database = {
  exec(sql: string): void
  prepare(sql: string): { get(): unknown }
}

/** A database on a network share that another program or computer is using in WAL mode. */
export class SqliteDatabaseInUseError extends Error {
  constructor(file: string, cause: unknown) {
    super(
      `The database ${path.basename(file)} is being used by another program or another computer.`,
      { cause }
    )
    this.name = 'SqliteDatabaseInUseError'
  }
}

/**
 * Sets the journal mode of a database that is about to be used and returns the mode in effect.
 * A local disk gets WAL, and the synchronous setting is the caller's. WAL needs memory shared by all
 * users of the database, which a network share cannot give, so a share gets a persisted rollback
 * journal with full sync.
 *
 * On a share this must be the first thing done with the connection, and the caller must do nothing
 * but close it when this throws: reading a WAL database there the ordinary way can leave the process
 * stuck inside close() for as long as someone else holds the database.
 */
export function applyJournalMode(db: Database, file: string): string {
  if (!isOnNetworkDrive(file)) return setJournalMode(db, 'WAL')
  const mode = isWalDatabase(file) ? leaveWal(db, file) : setJournalMode(db, 'PERSIST')
  if (mode === 'persist') db.exec('PRAGMA synchronous=FULL')
  return mode
}

/** Bytes 18 and 19 of the database header are the format versions; 2 means WAL. */
export function isWalDatabase(file: string): boolean {
  if (file === ':memory:' || !existsSync(file)) return false
  const header = readStart(file, 20)
  return header[18] === 2 && header[19] === 2
}

/**
 * Whether the rollback journal beside the database may still have to be played back: a persisted
 * journal is zeroed once its transaction is committed, so its first byte tells. The journal of a
 * writer that is still at work looks the same; SQLite tells the two apart by the writer's lock.
 */
export function hasHotJournal(file: string): boolean {
  if (file === ':memory:') return false
  const journal = `${file}-journal`
  const stat = lstatSync(journal, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile()) throw new Error(`SQLite journal is not a regular file: ${journal}`)
  return (readStart(journal, 1)[0] ?? 0) !== 0
}

/**
 * Takes the exclusive lock that lasts until the connection is closed. Under it a WAL database is read
 * without shared memory, and someone else using the database shows up at once as "busy".
 */
export function lockExclusively<T>(db: Database, file: string, access: () => T): T {
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE')
    return access()
  } catch (error) {
    if (isBusy(error)) throw new SqliteDatabaseInUseError(file, error)
    throw error
  }
}

function setJournalMode(db: Database, mode: 'WAL' | 'PERSIST'): string {
  const row = db.prepare(`PRAGMA journal_mode=${mode}`).get()
  return typeof row === 'object' && row !== null && 'journal_mode' in row
    ? String(row.journal_mode).toLowerCase()
    : ''
}

function readStart(file: string, length: number): Buffer {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(length)
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0))
  } finally {
    closeSync(fd)
  }
}

function leaveWal(db: Database, file: string): string {
  const mode = lockExclusively(db, file, () => setJournalMode(db, 'PERSIST'))
  if (mode !== 'persist') throw new Error(`SQLite refused to leave WAL journal mode: ${mode}.`)
  db.exec('PRAGMA locking_mode=NORMAL')
  // The exclusive lock is only given up at the next access.
  db.prepare('SELECT count(*) FROM sqlite_master').get()
  // The index of the abandoned log is only ever rebuilt from that log.
  if (!existsSync(`${file}-wal`)) rmSync(`${file}-shm`, { force: true })
  return mode
}

function isBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('errcode' in error)) return false
  const primary = Number(error.errcode) & 0xff
  return primary === 5 || primary === 6
}
