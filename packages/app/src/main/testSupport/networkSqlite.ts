// Stand-ins for the two things a test cannot have at will: a network share and a killed writer.
// Suites that use these need the real file system: vi.unmock('node:fs').
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { vi } from 'vitest'

const actualNative = realpathSync.native

/** Makes Windows report every real path by a share's name, as it does on a mapped drive. */
export function pretendNetworkShare() {
  return vi
    .spyOn(realpathSync, 'native')
    .mockImplementation((file) =>
      String(actualNative(file)).replace(/^[a-z]:\\/i, '\\\\nas\\Desktop\\')
    )
}

/** Copies a database and whatever side files it has, as they are on disk right now. */
export function copyDatabase(from: string, to: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix)
  }
}

export type Writer = {
  /** Commits the open transaction and waits for the process to end. */
  commit(): Promise<void>
  /** Ends the process in the middle of its transaction. */
  kill(): Promise<void>
}

/**
 * Starts another process that opens the database in a rollback-journal mode, runs `sql` inside one
 * transaction and keeps that transaction open. `synchronous` OFF makes SQLite write the journal
 * header at once, while FULL does so when the page cache overflows into the database file.
 */
export async function openTransaction(
  database: string,
  sql: string,
  synchronous: 'FULL' | 'OFF' = 'FULL'
): Promise<Writer> {
  const script = `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.env.DATABASE)
    db.exec('PRAGMA journal_mode=PERSIST; PRAGMA synchronous=' + process.env.SYNCHRONOUS)
    db.exec('PRAGMA cache_size=2; BEGIN IMMEDIATE')
    db.exec(process.env.SQL)
    process.stdout.write('READY\\n')
    process.stdin.once('data', () => { db.exec('COMMIT'); db.close(); process.exit(0) })
  `
  const child: ChildProcess = spawn(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      DATABASE: path.resolve(database),
      SQL: sql,
      SYNCHRONOUS: synchronous
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const ended = new Promise<number | null>((resolve) => child.once('exit', resolve))
  await new Promise<void>((resolve, reject) => {
    let errors = ''
    child.stderr?.on('data', (chunk) => (errors += String(chunk)))
    child.stdout?.on('data', (chunk) => {
      if (String(chunk).includes('READY')) resolve()
    })
    void ended.then((code) => reject(new Error(`Writer ended with ${code}: ${errors}`)))
  })
  return {
    async commit() {
      child.stdin?.write('commit')
      const code = await ended
      if (code !== 0) throw new Error(`Writer ended with ${code}.`)
    },
    async kill() {
      child.kill('SIGKILL')
      await ended
    }
  }
}

/** Enough new pages in one transaction to push them out of a two-page cache into the file. */
export const SPILL_SQL = `
  CREATE TABLE spill(v BLOB);
  WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 500)
  INSERT INTO spill SELECT randomblob(2000) FROM c;
`
