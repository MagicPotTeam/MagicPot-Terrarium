import { randomUUID, scrypt } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Separate from the process-random duplicate governor. No tokens, account names,
// profile IDs, URLs, prompts or provider error bodies are bound into SQLite.
// `account` can be a raw API key, so the stored scope is a slow key derivation (scrypt),
// not a plain hash. It must stay stable across restarts, so the salt is fixed; each
// distinct input is derived once per process.
const SCOPE_SALT = 'magicpot/image-cooldown-scope/v2'
const scopeCache = new Map<string, Promise<string>>()
export function imageCooldownScope(
  endpoint: string,
  protocol: string,
  account: string,
  operation: string
): Promise<string> {
  const input = JSON.stringify(['image_gen/v2', endpoint, protocol, account, operation])
  let scope = scopeCache.get(input)
  if (scope === undefined) {
    scope = new Promise<string>((resolve, reject) => {
      scrypt(input, SCOPE_SALT, 32, (error, key) => {
        if (error) reject(error)
        else resolve(key.toString('hex'))
      })
    })
    if (scopeCache.size >= 64) scopeCache.delete(scopeCache.keys().next().value!)
    scopeCache.set(input, scope)
    const pending = scope
    void scope.catch(() => {
      if (scopeCache.get(input) === pending) scopeCache.delete(input)
    })
  }
  // Refresh only this entry, rather than clearing all other accounts at capacity.
  scopeCache.delete(input)
  scopeCache.set(input, scope)
  return scope
}

export interface ImageModelCooldown {
  probe(scope: string, model: string): { cooling: boolean; revision: string | null }
  rejected(scope: string, model: string): void
  succeeded(scope: string, model: string, revision: string): void
}

const MINUTE = 60_000
const MAX_LEVEL = 6 // 1, 2, 4, 8, 16, 32 minutes. Only success resets the level.
const IDLE_CLOSE_MS = 60_000

type CachedConnection = {
  db: DatabaseSync
  idleTimer?: ReturnType<typeof setTimeout>
}

const connections = new Map<string, CachedConnection>()

function connectionKey(file: string): string {
  if (file === ':memory:') return file
  const resolved = resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function closeConnectionEntry(key: string): void {
  const entry = connections.get(key)
  if (!entry) return
  connections.delete(key)
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.db.close()
}

function scheduleIdleClose(key: string, entry: CachedConnection, idleMs: number): void {
  if (key === ':memory:' || idleMs <= 0) return
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.idleTimer = setTimeout(() => {
    if (connections.get(key) === entry) closeConnectionEntry(key)
  }, idleMs)
  entry.idleTimer.unref?.()
}

/** Close cached handles before deleting a data root (also used by test teardown). */
export function closeImageModelCooldownStores(file?: string): void {
  if (file !== undefined) {
    closeConnectionEntry(connectionKey(file))
    return
  }
  const entries = [...connections.values()]
  connections.clear()
  let firstError: unknown
  for (const entry of entries) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    try {
      entry.db.close()
    } catch (error) {
      firstError ??= error
    }
  }
  if (firstError !== undefined) throw firstError
}

/** MAIN only. Shared per-root connections; transactions never span HTTP or an await. */
export class CodexImageModelCooldownStore implements ImageModelCooldown {
  constructor(
    private readonly database: () => string,
    private readonly now = Date.now,
    private readonly idleCloseMs = IDLE_CLOSE_MS
  ) {}

  private connection(): { key: string; entry: CachedConnection } {
    const file = this.database()
    const key = connectionKey(file)
    const existing = connections.get(key)
    if (existing) {
      scheduleIdleClose(key, existing, this.idleCloseMs)
      return { key, entry: existing }
    }
    const db = new DatabaseSync(file === ':memory:' ? file : resolve(file))
    try {
      db.exec(`PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS image_cooldown_v1 (
          scope TEXT NOT NULL, model TEXT NOT NULL, level INTEGER NOT NULL,
          observed INTEGER NOT NULL, remaining INTEGER NOT NULL, PRIMARY KEY(scope, model)
        ) STRICT`)
      if (
        !db
          .prepare('PRAGMA table_info(image_cooldown_v1)')
          .all()
          .some((column) => column.name === 'revision')
      ) {
        db.exec("ALTER TABLE image_cooldown_v1 ADD COLUMN revision TEXT NOT NULL DEFAULT ''")
      }
      db.exec('COMMIT')
      const entry: CachedConnection = { db }
      connections.set(key, entry)
      scheduleIdleClose(key, entry, this.idleCloseMs)
      return { key, entry }
    } catch (error) {
      db.close()
      throw error
    }
  }

  private transaction<T>(fn: (db: DatabaseSync) => T): T {
    const { key, entry } = this.connection()
    const { db } = entry
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn(db)
      db.exec('COMMIT')
      scheduleIdleClose(key, entry, this.idleCloseMs)
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Do not reuse a connection whose transaction state is unknown.
        try {
          closeConnectionEntry(key)
        } catch {
          // Preserve the original transaction error.
        }
      }
      throw error
    }
  }

  probe(scope: string, model: string): { cooling: boolean; revision: string | null } {
    return this.transaction((db) => {
      const row = db
        .prepare(
          'SELECT observed, remaining, revision FROM image_cooldown_v1 WHERE scope=? AND model=?'
        )
        .get(scope, model)
      const revision = row ? String(row.revision) : null
      if (!row || row.remaining === 0) return { cooling: false, revision }
      const now = this.now()
      // Persist elapsed time; rollback never grants a free probe or stretches a
      // cooldown by the wall-clock jump. A previously observed expiry stays expired.
      const remaining = Math.max(0, Number(row.remaining) - Math.max(0, now - Number(row.observed)))
      db.prepare(
        'UPDATE image_cooldown_v1 SET observed=?, remaining=? WHERE scope=? AND model=?'
      ).run(now, remaining, scope, model)
      return { cooling: remaining > 0, revision }
    })
  }

  rejected(scope: string, model: string): void {
    this.transaction((db) => {
      const row = db
        .prepare('SELECT level FROM image_cooldown_v1 WHERE scope=? AND model=?')
        .get(scope, model)
      const level = Math.min(MAX_LEVEL, Number(row?.level ?? 0) + 1)
      db.prepare(
        'INSERT OR REPLACE INTO image_cooldown_v1 (scope,model,level,observed,remaining,revision) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(scope, model, level, this.now(), MINUTE * 2 ** (level - 1), randomUUID())
    })
  }

  succeeded(scope: string, model: string, revision: string): void {
    this.transaction((db) => {
      db.prepare('DELETE FROM image_cooldown_v1 WHERE scope=? AND model=? AND revision=?').run(
        scope,
        model,
        revision
      )
    })
  }
}
