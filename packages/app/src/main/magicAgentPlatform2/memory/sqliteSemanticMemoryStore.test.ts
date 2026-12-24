import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyDatabase, pretendNetworkShare } from '../../testSupport/networkSqlite'
import { SqliteDatabaseInUseError } from '../../utils/sqliteJournal'
import { SqliteSemanticMemoryStore } from './sqliteSemanticMemoryStore'

vi.unmock('node:fs')

let folder: string
let databasePath: string
const stores: SqliteSemanticMemoryStore[] = []
const open = (file = databasePath) => {
  const store = new SqliteSemanticMemoryStore(file)
  stores.push(store)
  return store
}
const close = (store: SqliteSemanticMemoryStore) => {
  stores.splice(stores.indexOf(store), 1)
  store.close()
}

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'semantic-memory-'))
  databasePath = path.join(folder, 'semantic-memory.sqlite')
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  rmSync(folder, { recursive: true, force: true })
})

describe('SqliteSemanticMemoryStore journal mode', () => {
  it('uses WAL on a local disk and keeps what it wrote', () => {
    const first = open()
    first.linkAgentSession('agent', 'session')
    expect(existsSync(`${databasePath}-wal`)).toBe(true)
    close(first)

    expect(open().hasAgentSessionLink('agent', 'session')).toBe(true)
  })

  it.runIf(process.platform === 'win32')('uses a persisted journal on a network share', () => {
    pretendNetworkShare()
    const first = open()
    first.linkAgentSession('agent', 'session')
    expect(existsSync(`${databasePath}-journal`)).toBe(true)
    expect(existsSync(`${databasePath}-wal`)).toBe(false)
    close(first)

    expect(open().hasAgentSessionLink('agent', 'session')).toBe(true)
  })

  it.runIf(process.platform === 'win32')('refuses a database held in WAL, then converts it', () => {
    const holder = new DatabaseSync(databasePath)
    holder.exec('PRAGMA journal_mode=WAL; CREATE TABLE other(v TEXT)')
    pretendNetworkShare()

    expect(() => open()).toThrow(SqliteDatabaseInUseError)

    holder.close()
    // A connection that stayed open would keep the file from being renamed.
    renameSync(databasePath, `${databasePath}.moved`)
    renameSync(`${databasePath}.moved`, databasePath)
    open().linkAgentSession('agent', 'session')
    expect(existsSync(`${databasePath}-journal`)).toBe(true)
  })

  it.runIf(process.platform === 'win32')('keeps what was only in the log when converting', () => {
    open().linkAgentSession('agent', 'session')
    const left = path.join(folder, 'left', 'semantic-memory.sqlite')
    mkdirSync(path.dirname(left))
    copyDatabase(databasePath, left)
    pretendNetworkShare()

    expect(open(left).hasAgentSessionLink('agent', 'session')).toBe(true)
    expect(existsSync(`${left}-wal`)).toBe(false)
  })
})
