import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { SessionLogger } from './agentThreadBrowserSessionLifecycle'

export type ProfileLease = Readonly<{ dir: string; release(): void }>

export type ManagedProfiles = Readonly<{
  prepareProfile(): Promise<ProfileLease>
  sweep(): Promise<void>
  settled(): Promise<void>
}>

type DirectoryEntry = Readonly<{ name: string; isDirectory(): boolean }>

export type ManagedProfilesFs = Readonly<{
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
  writeFile(path: string, data: string): Promise<void>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  readdir(path: string, options: { withFileTypes: true }): Promise<readonly DirectoryEntry[]>
  rm(path: string, options: { recursive?: boolean; force?: boolean }): Promise<void>
  lstat(path: string): Promise<Readonly<{ isDirectory(): boolean; isSymbolicLink(): boolean }>>
}>

export type ManagedProfilesDeps = Readonly<{
  root: string
  fs: ManagedProfilesFs
  ownPid: number
  isAlive(pid: number): boolean
  randomUUID(): string
  delay(ms: number): Promise<void>
  logger: SessionLogger
}>

const MARKER = '.magicpot-browser-profile'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RETRY_DELAYS: readonly number[] = [250, 500, 1000]
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY'])
const BAD_MARKER = 'Refusing to delete an unmanaged browser profile directory'
const DELETE_FAILED = 'Could not delete a browser profile directory'

const errorCode = (error: unknown): string => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return 'UNKNOWN'
}

const parseMarker = (text: string): number | null => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (!('v' in value) || !('pid' in value)) return null
  const version = value.v
  const pid = value.pid
  if (version !== 1) return null
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
  return pid
}

export const createManagedProfiles = (deps: ManagedProfilesDeps): ManagedProfiles => {
  if (!isAbsolute(deps.root) || resolve(deps.root) !== deps.root)
    throw new Error('the profile root must be an absolute normalized path')
  const root = deps.root
  const fs = deps.fs
  const activeLeases = new Map<string, ProfileLease>()
  const pending = new Set<Promise<void>>()

  const markerPath = (dir: string): string => join(dir, MARKER)

  const isSafeManagedDir = (dir: string): boolean =>
    dirname(dir) === root && UUID_RE.test(basename(dir))

  const readValidMarker = async (dir: string): Promise<number | null> => {
    try {
      const text = await fs.readFile(markerPath(dir), 'utf8')
      return parseMarker(text)
    } catch {
      return null
    }
  }

  const deleteContents = async (dir: string): Promise<void> => {
    let entries: readonly DirectoryEntry[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.name === MARKER) continue
      await fs.rm(join(dir, entry.name), { recursive: true, force: true })
    }
    await fs.rm(markerPath(dir), { force: true })
    await fs.rm(dir, { recursive: true, force: true })
  }

  const deleteManaged = async (dir: string): Promise<void> => {
    let valid = false
    if (isSafeManagedDir(dir)) {
      try {
        const info = await fs.lstat(dir)
        if (info.isSymbolicLink() || !info.isDirectory()) {
          deps.logger.warning(BAD_MARKER)
          return
        }
        valid = true
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return
      }
    }
    if (!valid) {
      deps.logger.warning(BAD_MARKER)
      return
    }
    const pid = await readValidMarker(dir)
    if (pid === null) {
      deps.logger.warning(BAD_MARKER)
      return
    }
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
      try {
        // Re-check before every attempt: a retry runs up to ~1.75 s after the first check, and
        // readdir would follow a junction swapped in meanwhile. The marker is not re-read here,
        // since an earlier attempt may already have removed it.
        const current = await fs.lstat(dir)
        if (current.isSymbolicLink() || !current.isDirectory()) {
          deps.logger.warning(BAD_MARKER)
          return
        }
        await deleteContents(dir)
        return
      } catch (error) {
        const code = errorCode(error)
        if (code === 'ENOENT') return
        if (RETRYABLE.has(code) && attempt < RETRY_DELAYS.length) {
          await deps.delay(RETRY_DELAYS[attempt])
          continue
        }
        deps.logger.warning(DELETE_FAILED, code)
        return
      }
    }
  }

  const track = (dir: string, task: Promise<void>): Promise<void> => {
    const tracked: Promise<void> = task.finally(() => {
      pending.delete(tracked)
      activeLeases.delete(dir)
    })
    pending.add(tracked)
    return tracked
  }

  const prepareProfile = async (): Promise<ProfileLease> => {
    await fs.mkdir(root, { recursive: true })
    const name = deps.randomUUID()
    if (!UUID_RE.test(name)) throw new Error('invalid profile directory name')
    const dir = join(root, name)
    await fs.mkdir(dir)
    try {
      await fs.writeFile(markerPath(dir), JSON.stringify({ v: 1, pid: deps.ownPid }))
    } catch (error) {
      try {
        await fs.rm(dir, { recursive: true, force: true })
      } catch {
        // best effort cleanup after marker write failure
      }
      throw error
    }
    let released = false
    const lease: ProfileLease = Object.freeze({
      dir,
      release(): void {
        if (released) return
        released = true
        const task = deleteManaged(dir).then(() => undefined)
        track(dir, task)
      }
    })
    activeLeases.set(dir, lease)
    return lease
  }

  const sweep = async (): Promise<void> => {
    let entries: readonly DirectoryEntry[]
    try {
      entries = await fs.readdir(root, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return
      deps.logger.warning('Could not scan the browser profile root', errorCode(error))
      return
    }
    for (const entry of entries) {
      if (!UUID_RE.test(entry.name)) continue
      const dir = join(root, entry.name)
      if (!isSafeManagedDir(dir)) continue
      let info: Readonly<{ isDirectory(): boolean; isSymbolicLink(): boolean }>
      try {
        info = await fs.lstat(dir)
      } catch {
        continue
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        deps.logger.warning(BAD_MARKER)
        continue
      }
      const pid = await readValidMarker(dir)
      if (pid === null) continue
      if (deps.isAlive(pid)) continue
      if (pid === deps.ownPid && activeLeases.has(dir)) continue
      await track(
        dir,
        deleteManaged(dir).then(() => undefined)
      )
    }
  }

  const settled = async (): Promise<void> => {
    const snapshot = [...pending]
    if (snapshot.length === 0) return
    await Promise.all(snapshot)
  }

  return Object.freeze({ prepareProfile, sweep, settled })
}
