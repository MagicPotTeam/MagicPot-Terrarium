import { expect, it, describe, vi } from 'vitest'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
import * as fsSync from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createManagedProfiles, type ManagedProfilesFs } from './agentThreadBrowserManagedProfiles'

const MARKER = '.magicpot-browser-profile'
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'
const UUID_C = '33333333-3333-4333-8333-333333333333'
const UUID_D = '44444444-4444-4444-8444-444444444444'
const UUID_DEAD = '55555555-5555-4555-8555-555555555555'

const codedError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })

type MemNode = { dir: boolean; data: string }

class MemFs implements ManagedProfilesFs {
  nodes = new Map<string, MemNode>()
  rmCalls: string[] = []
  failRm: number
  failTarget = ''
  failCount = 0
  afterTargetFailure: () => void = () => undefined
  symlinks = new Set<string>()
  writeFailures = 0
  extraRootEntries: { name: string; dir: boolean }[] = []
  constructor(root: string) {
    this.failRm = 0
    this.ensureDir(root)
  }
  private ensureDir(dir: string): void {
    if (this.nodes.has(dir)) return
    const parent = path.dirname(dir)
    if (parent !== dir) this.ensureDir(parent)
    this.nodes.set(dir, { dir: true, data: '' })
  }
  addDir(dir: string): void {
    this.ensureDir(dir)
  }
  addFile(file: string, data: string): void {
    this.ensureDir(path.dirname(file))
    this.nodes.set(file, { dir: false, data })
  }
  has(file: string): boolean {
    return this.nodes.has(file)
  }
  read(file: string): string {
    return this.nodes.get(file)?.data ?? ''
  }
  async mkdir(target: string, options?: { recursive?: boolean }): Promise<unknown> {
    if (this.nodes.has(target)) {
      if (options?.recursive === true && this.nodes.get(target)?.dir === true) return undefined
      throw codedError('EEXIST')
    }
    if (options?.recursive === true) {
      this.ensureDir(target)
      return undefined
    }
    const parent = path.dirname(target)
    if (!this.nodes.get(parent)?.dir) throw codedError('ENOENT')
    this.nodes.set(target, { dir: true, data: '' })
    return undefined
  }
  async writeFile(target: string, data: string): Promise<void> {
    if (this.writeFailures > 0) {
      this.writeFailures -= 1
      throw codedError('EIO')
    }
    const parent = path.dirname(target)
    if (!this.nodes.get(parent)?.dir) throw codedError('ENOENT')
    this.nodes.set(target, { dir: false, data })
  }
  async readFile(target: string, _encoding: 'utf8'): Promise<string> {
    const node = this.nodes.get(target)
    if (node === undefined || node.dir) throw codedError('ENOENT')
    return node.data
  }
  async readdir(
    target: string,
    _options: { withFileTypes: true }
  ): Promise<readonly { name: string; isDirectory(): boolean }[]> {
    if (!this.nodes.get(target)?.dir) throw codedError('ENOENT')
    const entries: { name: string; isDirectory(): boolean }[] = []
    for (const key of [...this.nodes.keys()].sort()) {
      if (path.dirname(key) !== target) continue
      const node = this.nodes.get(key)
      if (node === undefined) continue
      const name = path.basename(key)
      entries.push({ name, isDirectory: () => node.dir })
    }
    if (path.basename(target) === path.basename(this.rootHint)) {
      for (const extra of this.extraRootEntries)
        entries.push({ name: extra.name, isDirectory: () => extra.dir })
    }
    return entries
  }
  rootHint = ''
  async rm(target: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
    this.rmCalls.push(target)
    if (this.failRm !== 0) {
      if (this.failRm > 0) this.failRm -= 1
      throw codedError('EBUSY')
    }
    if (this.failTarget === target && this.failCount > 0) {
      this.failCount -= 1
      this.afterTargetFailure()
      throw codedError('EBUSY')
    }
    const node = this.nodes.get(target)
    if (node === undefined) {
      if (options.force === true) return
      throw codedError('ENOENT')
    }
    if (!node.dir) {
      this.nodes.delete(target)
      return
    }
    const children = [...this.nodes.keys()].filter((key) => key.startsWith(target + path.sep))
    if (children.length > 0 && options.recursive !== true) throw codedError('ENOTEMPTY')
    for (const key of children) this.nodes.delete(key)
    this.nodes.delete(target)
  }
  async lstat(target: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }> {
    const node = this.nodes.get(target)
    if (node === undefined) throw codedError('ENOENT')
    const link = this.symlinks.has(target)
    return { isDirectory: () => node.dir && !link, isSymbolicLink: () => link }
  }
}

const setup = () => {
  const root = path.resolve(path.sep, 'mem-profiles')
  const fs = new MemFs(root)
  fs.rootHint = root
  const warnings: unknown[][] = []
  const delays: number[] = []
  let uuidCounter = 0
  const uuids = [UUID_A]
  const profiles = createManagedProfiles({
    root,
    fs,
    ownPid: 100,
    isAlive: (pid) => pid === 100 || pid === 101,
    randomUUID: () => {
      const value = uuids[uuidCounter] ?? UUID_D
      uuidCounter += 1
      return value
    },
    delay: async (ms) => {
      delays.push(ms)
    },
    logger: {
      debug: () => undefined,
      warning: (...args: unknown[]) => {
        warnings.push(args)
      }
    }
  })
  return { root, fs, warnings, delays, profiles }
}

const markerText = (pid: number): string => JSON.stringify({ v: 1, pid })

describe('managed profiles release', () => {
  it('retries EBUSY with 250, 500, 1000ms delays and succeeds on the fourth attempt', async () => {
    const { root, fs, delays, profiles } = setup()
    const lease = await profiles.prepareProfile()
    const part = path.join(lease.dir, 'downloads', 'x.part')
    fs.addFile(part, 'partial')
    fs.failRm = 3
    lease.release()
    await profiles.settled()
    expect(delays).toEqual([250, 500, 1000])
    expect(fs.has(lease.dir)).toBe(false)
    expect(fs.has(path.join(root, path.basename(lease.dir)))).toBe(false)
  })

  it('keeps the marker and logs only a fixed warning plus code after all retries fail', async () => {
    const { fs, warnings, delays, profiles } = setup()
    const lease = await profiles.prepareProfile()
    fs.addFile(path.join(lease.dir, 'downloads', 'x.part'), 'partial')
    fs.failRm = -1
    lease.release()
    await profiles.settled()
    expect(delays).toEqual([250, 500, 1000])
    expect(fs.has(path.join(lease.dir, MARKER))).toBe(true)
    expect(warnings.length).toBeGreaterThan(0)
    const flattened = warnings.flat().map((item) => String(item))
    expect(flattened).toContain('EBUSY')
    expect(flattened.join(' ')).not.toContain(lease.dir)
    expect(flattened.join(' ')).not.toContain('mem-profiles')
  })

  it('deletes other contents first, then the marker, then the directory', async () => {
    const { fs, profiles } = setup()
    const lease = await profiles.prepareProfile()
    const first = path.join(lease.dir, 'downloads')
    const second = path.join(lease.dir, 'plain.txt')
    fs.addFile(path.join(first, 'x.part'), 'partial')
    fs.addFile(second, 'text')
    fs.rmCalls = []
    lease.release()
    await profiles.settled()
    const marker = path.join(lease.dir, MARKER)
    expect(fs.rmCalls.at(-1)).toBe(lease.dir)
    expect(fs.rmCalls.at(-2)).toBe(marker)
    expect(fs.rmCalls.indexOf(first)).toBeGreaterThanOrEqual(0)
    expect(fs.rmCalls.indexOf(second)).toBeGreaterThanOrEqual(0)
    expect(fs.rmCalls.indexOf(marker)).toBeGreaterThan(fs.rmCalls.indexOf(first))
    expect(fs.rmCalls.indexOf(marker)).toBeGreaterThan(fs.rmCalls.indexOf(second))
  })

  it('retries deleting an empty directory after the marker was removed without rechecking it', async () => {
    const { fs, warnings, delays, profiles } = setup()
    const lease = await profiles.prepareProfile()
    fs.addFile(path.join(lease.dir, 'downloads', 'x.part'), 'partial')
    fs.failTarget = lease.dir
    fs.failCount = 1
    lease.release()
    await profiles.settled()
    expect(fs.has(lease.dir)).toBe(false)
    expect(delays).toEqual([250])
    const flattened = warnings.flat().map((item) => String(item))
    expect(flattened).not.toContain('Refusing to delete an unmanaged browser profile directory')
  })

  it('stops retrying when the profile directory becomes a link between attempts', async () => {
    const { fs, warnings, delays, profiles } = setup()
    const lease = await profiles.prepareProfile()
    const downloads = path.join(lease.dir, 'downloads')
    const plain = path.join(lease.dir, 'plain.txt')
    fs.addFile(path.join(downloads, 'x.part'), 'partial')
    fs.addFile(plain, 'text')
    fs.failTarget = downloads
    fs.failCount = 1
    fs.afterTargetFailure = () => {
      fs.symlinks.add(lease.dir)
    }
    lease.release()
    await profiles.settled()
    expect(delays).toEqual([250])
    expect(fs.has(plain)).toBe(true)
    expect(fs.has(path.join(lease.dir, MARKER))).toBe(true)
    expect(fs.rmCalls).not.toContain(plain)
    const flattened = warnings.flat().map((item) => String(item))
    expect(flattened).toContain('Refusing to delete an unmanaged browser profile directory')
  })

  it('is idempotent and starts only one deletion', async () => {
    const { fs, profiles } = setup()
    const lease = await profiles.prepareProfile()
    fs.rmCalls = []
    lease.release()
    lease.release()
    await profiles.settled()
    expect(fs.rmCalls.filter((item) => item === lease.dir).length).toBe(1)
  })

  it('cleans up the directory when marker writing fails', async () => {
    const { fs, profiles } = setup()
    fs.writeFailures = 1
    await expect(profiles.prepareProfile()).rejects.toThrow('EIO')
    expect([...fs.nodes.keys()].some((key) => key.includes(UUID_A))).toBe(false)
  })
  it('rejects relative or non-normalized profile roots', () => {
    const base = setup()
    const make = (root: string) =>
      createManagedProfiles({
        root,
        fs: base.fs,
        ownPid: 100,
        isAlive: () => false,
        randomUUID: () => UUID_A,
        delay: async () => undefined,
        logger: { debug: () => undefined, warning: () => undefined }
      })
    expect(() => make('relative-root')).toThrow(
      'the profile root must be an absolute normalized path'
    )
    expect(() => make(base.root + path.sep)).toThrow(
      'the profile root must be an absolute normalized path'
    )
  })
})

describe('managed profiles sweep', () => {
  const addProfile = (
    fs: MemFs,
    root: string,
    name: string,
    marker: string | null,
    directory = true
  ): string => {
    const dir = path.join(root, name)
    if (directory) fs.addDir(dir)
    else fs.addFile(dir, 'not a directory')
    if (marker !== null) fs.addFile(path.join(dir, MARKER), marker)
    return dir
  }

  it('skips unmanaged, malformed, alive, and active profiles and deletes dead ones', async () => {
    const { root, fs, profiles } = setup()
    const active = await profiles.prepareProfile()
    fs.addDir(path.join(root, 'not-a-uuid'))
    fs.addFile(path.join(root, UUID_D), 'file')
    const invalidUuidName = path.join(root, 'not-a-uuid-2')
    fs.addDir(invalidUuidName)
    const aliveDir = addProfile(fs, root, UUID_B, markerText(101))
    const brokenDir = addProfile(fs, root, UUID_C, 'broken')
    const deadDir = addProfile(fs, root, UUID_DEAD, markerText(999))
    const noMarkerDir = addProfile(fs, root, '66666666-6666-4666-8666-666666666666', null)
    fs.rmCalls = []
    await profiles.sweep()
    expect(fs.has(active.dir)).toBe(true)
    expect(fs.has(aliveDir)).toBe(true)
    expect(fs.has(invalidUuidName)).toBe(true)
    expect(fs.has(noMarkerDir)).toBe(true)
    expect(fs.has(deadDir)).toBe(false)
    expect(fs.has(brokenDir)).toBe(true)
    expect(fs.has(path.join(root, 'not-a-uuid'))).toBe(true)
    expect(fs.has(path.join(root, UUID_D))).toBe(true)
  })

  it('skips own active lease even when own pid is reported dead', async () => {
    const root = path.resolve(path.sep, 'mem-profiles-active')
    const fs = new MemFs(root)
    fs.rootHint = root
    const profiles = createManagedProfiles({
      root,
      fs,
      ownPid: 700,
      isAlive: () => false,
      randomUUID: () => UUID_A,
      delay: async () => undefined,
      logger: { debug: () => undefined, warning: () => undefined }
    })
    const lease = await profiles.prepareProfile()
    await profiles.sweep()
    expect(fs.has(lease.dir)).toBe(true)
    lease.release()
    await profiles.settled()
  })

  it('never deletes paths outside the root or with non-uuid names', async () => {
    const { root, fs, profiles } = setup()
    const outside = path.resolve(root, '..', 'outside')
    fs.addDir(outside)
    fs.addFile(path.join(outside, MARKER), markerText(999))
    fs.extraRootEntries = [{ name: path.join('..', 'outside'), dir: true }]
    fs.rmCalls = []
    await profiles.sweep()
    expect(fs.has(outside)).toBe(true)
    expect(fs.rmCalls).toEqual([])
    const failing = createManagedProfiles({
      root,
      fs,
      ownPid: 100,
      isAlive: () => false,
      randomUUID: () => path.join('..', 'outside'),
      delay: async () => undefined,
      logger: { debug: () => undefined, warning: () => undefined }
    })
    await expect(failing.prepareProfile()).rejects.toThrow('invalid profile directory name')
    expect(fs.has(outside)).toBe(true)
  })

  it('returns quietly when the root does not exist', async () => {
    const root = path.resolve(path.sep, 'missing-root')
    const fs = new MemFs(path.resolve(path.sep))
    fs.nodes.delete(root)
    const profiles = createManagedProfiles({
      root,
      fs,
      ownPid: 100,
      isAlive: () => false,
      randomUUID: () => UUID_A,
      delay: async () => undefined,
      logger: { debug: () => undefined, warning: () => undefined }
    })
    await expect(profiles.sweep()).resolves.toBeUndefined()
  })
})

describe('managed profiles with real fs', () => {
  it('prepares, releases, and sweeps under a fresh temp subdirectory', async () => {
    const base = process.env.TEMP ?? os.tmpdir()
    fsSync.mkdirSync(base, { recursive: true })
    const root = fsSync.mkdtempSync(path.join(base, 'managed-profiles-'))
    try {
      const profiles = createManagedProfiles({
        root,
        fs: fsp,
        ownPid: process.pid,
        isAlive: (pid) => pid === process.pid,
        randomUUID: () => UUID_A,
        delay: async () => undefined,
        logger: { debug: () => undefined, warning: () => undefined }
      })
      const lease = await profiles.prepareProfile()
      expect(fsSync.existsSync(path.join(lease.dir, MARKER))).toBe(true)
      fsSync.mkdirSync(path.join(lease.dir, 'downloads'))
      fsSync.writeFileSync(path.join(lease.dir, 'downloads', 'x.part'), 'partial')
      lease.release()
      await profiles.settled()
      expect(fsSync.existsSync(lease.dir)).toBe(false)

      const deadDir = path.join(root, UUID_B)
      const aliveDir = path.join(root, UUID_C)
      const keepDir = path.join(root, 'keep-me')
      fsSync.mkdirSync(deadDir)
      fsSync.writeFileSync(path.join(deadDir, MARKER), markerText(999999))
      fsSync.mkdirSync(aliveDir)
      fsSync.writeFileSync(path.join(aliveDir, MARKER), markerText(process.pid))
      fsSync.mkdirSync(keepDir)
      fsSync.writeFileSync(path.join(keepDir, 'keep.txt'), 'keep')
      await profiles.sweep()
      expect(fsSync.existsSync(deadDir)).toBe(false)
      expect(fsSync.existsSync(aliveDir)).toBe(true)
      expect(fsSync.existsSync(keepDir)).toBe(true)
    } finally {
      fsSync.rmSync(root, { recursive: true, force: true })
    }
  })
  it('removes a junction entry without following it and refuses a junction profile directory', async () => {
    const base = process.env.TEMP ?? os.tmpdir()
    fsSync.mkdirSync(base, { recursive: true })
    const sandbox = fsSync.mkdtempSync(path.join(base, 'managed-junctions-'))
    const root = path.join(sandbox, 'root')
    const outside = path.join(sandbox, 'outside')
    const outsideDir = path.join(sandbox, 'outside-profile')
    const warnings: unknown[][] = []
    try {
      fsSync.mkdirSync(root)
      fsSync.mkdirSync(outside)
      const sentinel = path.join(outside, 'sentinel.txt')
      fsSync.writeFileSync(sentinel, 'keep')
      const profiles = createManagedProfiles({
        root,
        fs: fsp,
        ownPid: process.pid,
        isAlive: (pid) => pid === process.pid,
        randomUUID: () => UUID_A,
        delay: async () => undefined,
        logger: {
          debug: () => undefined,
          warning: (...args: unknown[]) => {
            warnings.push(args)
          }
        }
      })
      const lease = await profiles.prepareProfile()
      fsSync.symlinkSync(outside, path.join(lease.dir, 'linked'), 'junction')
      lease.release()
      await profiles.settled()
      expect(fsSync.existsSync(lease.dir)).toBe(false)
      expect(fsSync.existsSync(path.join(outside, 'sentinel.txt'))).toBe(true)

      fsSync.mkdirSync(outsideDir)
      const sentinel2 = path.join(outsideDir, 'sentinel2.txt')
      fsSync.writeFileSync(sentinel2, 'keep2')
      fsSync.writeFileSync(path.join(outsideDir, MARKER), markerText(999999))
      const profiles2 = createManagedProfiles({
        root,
        fs: fsp,
        ownPid: process.pid,
        isAlive: (pid) => pid === process.pid,
        randomUUID: () => UUID_B,
        delay: async () => undefined,
        logger: {
          debug: () => undefined,
          warning: (...args: unknown[]) => {
            warnings.push(args)
          }
        }
      })
      const lease2 = await profiles2.prepareProfile()
      fsSync.rmSync(lease2.dir, { recursive: true, force: true })
      fsSync.symlinkSync(outsideDir, lease2.dir, 'junction')
      lease2.release()
      await profiles2.settled()
      expect(fsSync.existsSync(sentinel2)).toBe(true)
      expect(fsSync.existsSync(path.join(outsideDir, MARKER))).toBe(true)
      await profiles2.sweep()
      expect(fsSync.existsSync(sentinel2)).toBe(true)
      const flattened = warnings.flat().map((item) => String(item))
      expect(flattened).toContain('Refusing to delete an unmanaged browser profile directory')
    } finally {
      const linkA = path.join(root, UUID_A)
      const linkB = path.join(root, UUID_B)
      if (fsSync.existsSync(linkA)) fsSync.rmSync(linkA, { recursive: true, force: true })
      if (fsSync.existsSync(linkB)) fsSync.rmSync(linkB, { recursive: true, force: true })
      fsSync.rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
