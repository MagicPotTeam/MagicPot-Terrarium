import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const UTF8_BOM_PATTERN = /^\uFEFF/

export async function pathExists(targetPath: string): Promise<boolean> {
  return fs
    .stat(targetPath)
    .then(() => true)
    .catch(() => false)
}

export async function readJsonFile<T = unknown>(filePath: string): Promise<T> {
  const text = await fs.readFile(filePath, 'utf8')
  return JSON.parse(text.replace(UTF8_BOM_PATTERN, '')) as T
}

export async function readDirSafe(dir: string): Promise<import('node:fs').Dirent[]> {
  return fs.readdir(dir, { withFileTypes: true }).catch(() => [])
}

export type WriteJsonFileAtomicOptions = {
  /** POSIX mode for the file, also when it already exists. Default: keep the existing mode
   * (0o600 for a new file). Ignored on Windows. */
  mode?: number
  /** POSIX mode for parent folders this call creates. Ignored on Windows. */
  dirMode?: number
  /** Flush the temp file to disk before the rename. */
  fsync?: boolean
  /** On Windows, retry the rename briefly while another process (antivirus, indexer, another
   * reader of the file) holds the target open: EPERM, EBUSY or EACCES. */
  retryWindowsRename?: boolean
  /** On Windows, when the rename still fails that way (after the retries, when they are on),
   * write the same bytes into the existing target in place and flush them instead of failing.
   * That write is not atomic, so only a file whose lost update is worse than that opts in:
   * auth.json, whose refresh token the token endpoint has already rotated. */
  inPlaceFallbackOnLock?: boolean
}

// About 200 ms in all over 5 tries.
const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 50, 50, 75]
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

async function writeTempFile(
  tempPath: string,
  data: string,
  mode: number | undefined,
  fsync: boolean
): Promise<void> {
  if (!fsync) {
    await fs.writeFile(tempPath, data, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
    return
  }
  const handle = await fs.open(tempPath, 'w', mode)
  try {
    await handle.writeFile(data, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function renameTempFile(tempPath: string, filePath: string, retry: boolean): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(tempPath, filePath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (
        !retry ||
        process.platform !== 'win32' ||
        attempt >= WINDOWS_RENAME_RETRY_DELAYS_MS.length ||
        !code ||
        !WINDOWS_TRANSIENT_RENAME_CODES.has(code)
      ) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]))
    }
  }
}

/** Commits a caller-owned temp file with the shared bounded Windows lock retry enabled by
 * default. Pass retryWindowsRename: false to disable it. The caller owns cleanup on failure. */
export async function renameTempFileWithWindowsLockRetry(
  tempPath: string,
  filePath: string,
  options: { retryWindowsRename?: boolean } = {}
): Promise<void> {
  return renameTempFile(tempPath, filePath, options.retryWindowsRename !== false)
}

function getWindowsLockCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return process.platform === 'win32' && code && WINDOWS_TRANSIENT_RENAME_CODES.has(code)
    ? code
    : undefined
}

/** Writes the bytes over the start of the existing file, cuts off the rest and flushes. It never
 * creates the file. */
async function overwriteFileInPlace(filePath: string, data: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+')
  try {
    await handle.writeFile(data, 'utf8')
    await handle.truncate(Buffer.byteLength(data, 'utf8'))
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** The in-place write running or queued last for each file. Unlike renames, two overlapping
 * in-place writes can break the file for good (one cuts the other's longer bytes off at its own
 * length), so they run one at a time. Keyed without case, as Windows, the only platform that
 * writes in place, compares paths. */
const inPlaceWriteQueues = new Map<string, Promise<void>>()

function overwriteFileInPlaceInTurn(filePath: string, data: string): Promise<void> {
  const key = path.resolve(filePath).toLowerCase()
  const write = (inPlaceWriteQueues.get(key) ?? Promise.resolve()).then(() =>
    overwriteFileInPlace(filePath, data)
  )
  // The queue itself never rejects, so one failed write cannot block the next.
  const settled = write.catch(() => undefined)
  inPlaceWriteQueues.set(key, settled)
  void settled.then(() => {
    if (inPlaceWriteQueues.get(key) === settled) {
      inPlaceWriteQueues.delete(key)
    }
  })
  return write
}

/** Renames the temp file over the target; see inPlaceFallbackOnLock for a target held open. */
async function commitTempFile(
  tempPath: string,
  filePath: string,
  data: string,
  options: WriteJsonFileAtomicOptions
): Promise<void> {
  try {
    await renameTempFile(tempPath, filePath, options.retryWindowsRename === true)
  } catch (error) {
    const lockCode = options.inPlaceFallbackOnLock === true ? getWindowsLockCode(error) : undefined
    if (!lockCode) {
      throw error
    }
    try {
      await overwriteFileInPlaceInTurn(filePath, data)
    } catch {
      // Still held, or gone: report the rename failure.
      throw error
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    console.warn(
      `[jsonPersistence] ${path.basename(filePath)} is held open by another process ` +
        `(${lockCode}); wrote it in place instead of replacing it.`
    )
  }
}

export async function writeJsonFileAtomic(
  filePath: string,
  value: unknown,
  options: WriteJsonFileAtomicOptions = {}
): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(
    dir,
    options.dirMode === undefined ? { recursive: true } : { recursive: true, mode: options.dirMode }
  )
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  )
  const data = `${JSON.stringify(value, null, 2)}\n`
  const fsync = options.fsync === true
  try {
    if (process.platform === 'win32') {
      await writeTempFile(tempPath, data, undefined, fsync)
    } else {
      const mode =
        options.mode ??
        (await fs
          .stat(filePath)
          .then((stat) => stat.mode & 0o777)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return 0o600
            throw error
          }))
      await writeTempFile(tempPath, data, 0o600, fsync)
      await fs.chmod(tempPath, mode)
    }
    await commitTempFile(tempPath, filePath, data, options)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export const normalizePathSeparators = (input: string): string => input.replace(/\\/g, '/')

export function assertPathWithinRoot(rootDir: string, candidatePath: string): void {
  const root = path.resolve(rootDir)
  const candidate = path.resolve(candidatePath)
  const relative = normalizePathSeparators(path.relative(root, candidate))
  if (
    relative === '' ||
    (!relative.startsWith('../') && relative !== '..' && !path.isAbsolute(relative))
  ) {
    return
  }
  throw new Error('Path escapes MagicAgentGraph store root.')
}
