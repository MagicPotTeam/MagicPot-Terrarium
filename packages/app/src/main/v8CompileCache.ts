import { app } from 'electron'
import nodeModule from 'node:module'
import path from 'node:path'
import { readdir, rm } from 'node:fs/promises'

// Node's on-disk V8 compile cache for the main process. It lets later launches skip compiling the
// main chunk and its dependencies. Imported by bootstrap.ts, so keep this module free of app imports.
//
// - Packaged builds only; in dev it needs the explicit opt-in below (an edited main chunk gets a
//   new file name, so dev restarts gain little and would leave stale entries behind).
// - The folder is outside every storage root and every watched path, with one folder per app
//   version. Older version folders are deleted after the first flush.
// - Every step is best effort: a failure must never block or slow startup.
// - NODE_DISABLE_COMPILE_CACHE=1 is Node's own switch to turn it off.

export const V8_COMPILE_CACHE_DEV_OPT_IN_ENV = 'MAGICPOT_V8_COMPILE_CACHE'
const CACHE_PARENT_DIRNAME = 'MagicPot' // Same parent folder name as the packaged storage root.
const CACHE_DIRNAME = 'v8-compile-cache'
const DEV_CACHE_DIRNAME = 'magicpot-v8-compile'
// The first flush after an install or update writes hundreds of files synchronously (0.7-1.4 s),
// so it runs well after the first window is shown, or at quit if that comes first.
export const V8_COMPILE_CACHE_FLUSH_DELAY_MS = 60_000

/** The per-version cache folder, or null when the cache is not used for this run. */
export function resolveV8CompileCacheDir(env: NodeJS.ProcessEnv = process.env): string | null {
  // Without a version the folder would be the shared parent, which the stale-folder cleanup clears.
  const version = app.getVersion().trim()
  if (!version) return null
  if (app.isPackaged) {
    // Local, not roaming, on Windows: the cache is specific to this machine. A sibling of the
    // storage root (MagicPot/aiengineelectron), never inside it.
    const base = env['LOCALAPPDATA']?.trim() || app.getPath('appData')
    return path.join(base, CACHE_PARENT_DIRNAME, CACHE_DIRNAME, version)
  }
  if (env[V8_COMPILE_CACHE_DEV_OPT_IN_ENV] !== '1') return null
  // Git-ignored and skipped by the dev watchers, so writing here cannot trigger a restart.
  return path.join(process.cwd(), 'node_modules', '.cache', DEV_CACHE_DIRNAME, version)
}

/** Deletes the folders of other app versions next to the current one. Best effort. */
export async function removeStaleV8CompileCacheDirs(currentDir: string): Promise<void> {
  try {
    const parent = path.dirname(currentDir)
    const current = path.basename(currentDir)
    // Only ever clear inside our own cache folder, never a storage root.
    const parentName = path.basename(parent)
    if (!current || (parentName !== CACHE_DIRNAME && parentName !== DEV_CACHE_DIRNAME)) return
    const entries = await readdir(parent, { withFileTypes: true })
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && entry.name !== current)
        .map((entry) =>
          rm(path.join(parent, entry.name), { recursive: true, force: true }).catch(() => undefined)
        )
    )
  } catch {
    // Ignore: a stale folder only costs disk space.
  }
}

/**
 * Turns on the compile cache. Call it before the main chunk is loaded, and never in the isolated
 * HTML child process. Returns the cache folder when the cache was enabled.
 */
export function enableMainV8CompileCache(): string | null {
  try {
    if (typeof nodeModule.enableCompileCache !== 'function') return null
    const dir = resolveV8CompileCacheDir()
    if (!dir) return null
    const result = nodeModule.enableCompileCache(dir)
    if (result?.status !== nodeModule.constants?.compileCacheStatus?.ENABLED) return null

    // app.exit() skips Node's own flush at exit, so flush explicitly, once.
    let flushed = false
    const flush = (): boolean => {
      if (flushed) return false
      flushed = true
      try {
        nodeModule.flushCompileCache?.()
      } catch {
        // Ignore: the next launch compiles normally.
      }
      return true
    }
    // Registered before the app's own before-quit handler, which ends with app.exit().
    app.on('before-quit', () => {
      flush()
    })
    app.once('browser-window-created', (_event, window) => {
      window.once('ready-to-show', () => {
        const timer = setTimeout(() => {
          flush()
          // Also when a quit already flushed: a launch that always ends within the delay must
          // still clear older versions eventually.
          void removeStaleV8CompileCacheDirs(dir)
        }, V8_COMPILE_CACHE_FLUSH_DELAY_MS)
        timer.unref?.()
      })
    })
    return dir
  } catch {
    return null
  }
}
