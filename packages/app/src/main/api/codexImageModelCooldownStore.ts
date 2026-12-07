import { randomUUID, scryptSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// Separate from the process-random duplicate governor. No tokens, account names,
// profile IDs, URLs, prompts or provider error bodies are bound into SQLite.
// `account` can be a raw API key, so the stored scope is a slow key derivation (scrypt),
// not a plain hash. It must stay stable across restarts, so the salt is fixed; each
// distinct input is derived once per process.
const SCOPE_SALT = 'magicpot/image-cooldown-scope/v2'
const scopeCache = new Map<string, string>()
export function imageCooldownScope(
  endpoint: string,
  protocol: string,
  account: string,
  operation: string
): string {
  const input = JSON.stringify(['image_gen/v2', endpoint, protocol, account, operation])
  let scope = scopeCache.get(input)
  if (scope === undefined) {
    scope = scryptSync(input, SCOPE_SALT, 32).toString('hex')
    if (scopeCache.size >= 64) scopeCache.clear()
    scopeCache.set(input, scope)
  }
  return scope
}

export interface ImageModelCooldown {
  probe(scope: string, model: string): { cooling: boolean; revision: string | null }
  rejected(scope: string, model: string): void
  succeeded(scope: string, model: string, revision: string): void
}

const MINUTE = 60_000
const MAX_LEVEL = 6 // 1, 2, 4, 8, 16, 32 minutes. Only success resets the level.

/** MAIN only. Short transactions across independent callers/processes, never across HTTP.
 * Open per operation so changing data roots, test teardown and shutdown need no global handle.
 */
export class CodexImageModelCooldownStore implements ImageModelCooldown {
  constructor(
    private readonly database: () => string,
    private readonly now = Date.now
  ) {}

  private transaction<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.database())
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
      const result = fn(db)
      db.exec('COMMIT')
      return result
    } finally {
      db.close() // rolls back if an operation or COMMIT failed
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
