import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  copyDatabase,
  openTransaction,
  pretendNetworkShare,
  SPILL_SQL
} from '../testSupport/networkSqlite'
import { applyJournalMode, hasHotJournal, SqliteDatabaseInUseError } from './sqliteJournal'

vi.unmock('node:fs')

let folder: string
const connections: DatabaseSync[] = []
const file = (name: string) => path.join(folder, name)
const connect = (name: string) => {
  const db = new DatabaseSync(file(name))
  connections.push(db)
  return db
}
const value = (db: DatabaseSync, sql: string) => Object.values(db.prepare(sql).get() ?? {})[0]
const header = (name: string) => [...readFileSync(file(name)).subarray(18, 20)]

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'sqlite-journal-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const db of connections.splice(0)) if (db.isOpen) db.close()
  rmSync(folder, { recursive: true, force: true })
})

/** A WAL database whose rows are still only in the log, as a killed process leaves it. */
function walWithRowsInTheLog(name: string): void {
  const live = connect('live.sqlite')
  live.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v TEXT)')
  const add = live.prepare('INSERT INTO t VALUES (?)')
  for (let i = 0; i < 300; i += 1) add.run(`row ${i}`)
  copyDatabase(file('live.sqlite'), file(name))
  live.close()
}

it('keeps a local database in WAL and leaves the synchronous setting to the caller', () => {
  const db = connect('local.sqlite')
  expect(applyJournalMode(db, file('local.sqlite'))).toBe('wal')
  expect(value(db, 'PRAGMA synchronous')).toBe(2)
})

it('leaves an in-memory database as it is', () => {
  const db = new DatabaseSync(':memory:')
  connections.push(db)
  expect(applyJournalMode(db, ':memory:')).toBe('memory')
})

describe.runIf(process.platform === 'win32')('on a network share', () => {
  it('gives a new database a persisted journal with full sync', () => {
    pretendNetworkShare()
    const db = connect('new.sqlite')
    db.exec('PRAGMA synchronous=NORMAL')

    expect(applyJournalMode(db, file('new.sqlite'))).toBe('persist')

    expect(value(db, 'PRAGMA synchronous')).toBe(2)
    db.exec('CREATE TABLE t(v TEXT)')
    expect(existsSync(file('new.sqlite-journal'))).toBe(true)
    expect(existsSync(file('new.sqlite-wal'))).toBe(false)
  })

  it('converts a WAL database without losing what was only in the log', () => {
    walWithRowsInTheLog('left.sqlite')
    expect(header('left.sqlite')).toEqual([2, 2])
    pretendNetworkShare()
    const db = connect('left.sqlite')

    expect(applyJournalMode(db, file('left.sqlite'))).toBe('persist')

    expect(value(db, 'SELECT count(*) FROM t')).toBe(300)
    expect(value(db, 'PRAGMA integrity_check')).toBe('ok')
    expect(header('left.sqlite')).toEqual([1, 1])
    expect(existsSync(file('left.sqlite-wal'))).toBe(false)
    expect(existsSync(file('left.sqlite-shm'))).toBe(false)
    // The exclusive lock was given back.
    expect(value(connect('left.sqlite'), 'SELECT count(*) FROM t')).toBe(300)
  })

  it('refuses a database that someone else holds in WAL, and converts it once they let go', () => {
    const holder = connect('busy.sqlite')
    holder.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('a')")
    pretendNetworkShare()
    const db = connect('busy.sqlite')
    const exec = vi.spyOn(db, 'exec')
    const prepare = vi.spyOn(db, 'prepare')

    let failure: unknown
    try {
      applyJournalMode(db, file('busy.sqlite'))
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(SqliteDatabaseInUseError)
    expect(String(failure)).toContain('busy.sqlite is being used by another program or another')
    expect(failure).toHaveProperty('cause.errcode', 5)
    // Nothing touches the connection after the refusal: an ordinary read would use shared memory.
    expect(exec.mock.calls).toEqual([['PRAGMA locking_mode=EXCLUSIVE']])
    expect(prepare.mock.calls).toEqual([['PRAGMA journal_mode=PERSIST']])
    db.close()
    holder.close()
    const later = connect('busy.sqlite')
    expect(applyJournalMode(later, file('busy.sqlite'))).toBe('persist')
    expect(value(later, 'SELECT count(*) FROM t')).toBe(1)
  })

  it('passes on any other failure of the conversion', () => {
    const bytes = Buffer.alloc(4096, 'x')
    bytes[18] = 2
    bytes[19] = 2
    writeFileSync(file('broken.sqlite'), bytes)
    pretendNetworkShare()
    const db = connect('broken.sqlite')

    expect(() => applyJournalMode(db, file('broken.sqlite'))).toThrow(/not a database/)
  })

  it('goes back to WAL once the database is on a local disk again', () => {
    const share = pretendNetworkShare()
    const first = connect('moved.sqlite')
    applyJournalMode(first, file('moved.sqlite'))
    first.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('kept')")
    first.close()
    share.mockRestore()

    const db = connect('moved.sqlite')

    expect(applyJournalMode(db, file('moved.sqlite'))).toBe('wal')
    expect(value(db, 'SELECT v FROM t')).toBe('kept')
    expect(header('moved.sqlite')).toEqual([2, 2])
  })

  it('has every committed row after a writer was killed, however often it is reopened', async () => {
    pretendNetworkShare()
    const first = connect('killed.sqlite')
    applyJournalMode(first, file('killed.sqlite'))
    first.exec('CREATE TABLE t(v TEXT)')
    for (let i = 0; i < 300; i += 1) first.prepare('INSERT INTO t VALUES (?)').run(`row ${i}`)
    first.close()
    const writer = await openTransaction(
      file('killed.sqlite'),
      `UPDATE t SET v = 'changed'; ${SPILL_SQL}`
    )
    await writer.kill()
    expect(hasHotJournal(file('killed.sqlite'))).toBe(true)

    for (let round = 0; round < 3; round += 1) {
      const db = connect('killed.sqlite')
      expect(applyJournalMode(db, file('killed.sqlite'))).toBe('persist')
      expect(value(db, "SELECT count(*) FROM t WHERE v LIKE 'row %'")).toBe(300 + round)
      expect(value(db, "SELECT count(*) FROM sqlite_master WHERE name = 'spill'")).toBe(0)
      expect(value(db, 'PRAGMA integrity_check')).toBe('ok')
      db.prepare('INSERT INTO t VALUES (?)').run(`row ${300 + round}`)
      db.close()
    }
  })
})

describe('hasHotJournal', () => {
  it('tells an unfinished journal from a finished or a missing one', async () => {
    const db = connect('hot.sqlite')
    db.exec('CREATE TABLE t(v TEXT)')
    expect(hasHotJournal(file('hot.sqlite'))).toBe(false)
    db.exec("PRAGMA journal_mode=PERSIST; INSERT INTO t VALUES ('a')")
    expect(existsSync(file('hot.sqlite-journal'))).toBe(true)
    expect(hasHotJournal(file('hot.sqlite'))).toBe(false)
    db.close()

    const writer = await openTransaction(file('hot.sqlite'), SPILL_SQL)
    await writer.kill()

    expect(hasHotJournal(file('hot.sqlite'))).toBe(true)
  })

  it('refuses a journal that is not a regular file', () => {
    mkdirSync(file('odd.sqlite-journal'))
    expect(() => hasHotJournal(file('odd.sqlite'))).toThrow(/not a regular file/)
  })
})
