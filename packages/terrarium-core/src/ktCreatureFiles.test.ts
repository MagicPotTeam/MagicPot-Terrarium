import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { findKtCreatureChange, syncKtCreature } from './ktCreatureFiles'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REAL_CREATURE_DIR = path.resolve(TEST_DIR, '../../runtime-assets/resources/kt/creature')

type Workspace = Readonly<{
  root: string
  source: string
  userData: string
  target: string
}>

const tempRoots: string[] = []

async function makeTempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-creature-test-'))
  tempRoots.push(root)
  return root
}

function relPath(root: string, relative: string): string {
  return path.join(root, ...relative.split('/'))
}

async function writeFileRel(root: string, relative: string, content: string): Promise<void> {
  const filePath = relPath(root, relative)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, 'utf8')
}

async function readFileRel(root: string, relative: string): Promise<Buffer> {
  return fs.readFile(relPath(root, relative))
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath)
    return true
  } catch {
    return false
  }
}

async function existsRel(root: string, relative: string): Promise<boolean> {
  return pathExists(relPath(root, relative))
}

async function makeDirectoryRel(root: string, relative: string): Promise<void> {
  await fs.mkdir(relPath(root, relative), { recursive: true })
}

async function createWorkspace(
  sourceFiles: Record<string, string> = {},
  includeBaseFiles = true
): Promise<Workspace> {
  const root = await makeTempRoot()
  const source = path.join(root, 'source')
  const userData = path.join(root, 'user-data')
  const target = path.join(userData, 'kt', 'creature')
  await fs.mkdir(source, { recursive: true })
  if (includeBaseFiles) {
    await writeFileRel(source, 'config.yaml', 'config: source\n')
    await writeFileRel(source, 'magicpot_gate.py', 'gate: source\n')
  }
  for (const [relative, content] of Object.entries(sourceFiles)) {
    await writeFileRel(source, relative, content)
  }
  return { root, source, userData, target }
}

async function failureMessage(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected operation to fail')
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const walk = async (dirPath: string, prefix: string): Promise<void> => {
    const names = await fs.readdir(dirPath)
    names.sort()
    for (const name of names) {
      const entryPath = path.join(dirPath, name)
      const key = prefix === '' ? name : `${prefix}/${name}`
      const stats = await fs.lstat(entryPath)
      if (stats.isSymbolicLink()) {
        result[key] = `link:${await fs.readlink(entryPath)}`
      } else if (stats.isDirectory()) {
        result[key] = 'dir'
        await walk(entryPath, key)
      } else if (stats.isFile()) {
        const data = await fs.readFile(entryPath)
        result[key] = `file:${String(stats.mtimeMs)}:${data.toString('base64')}`
      } else {
        result[key] = 'special'
      }
    }
  }
  await walk(root, '')
  return result
}

async function createJunction(targetDir: string, linkPath: string): Promise<void> {
  await fs.mkdir(path.dirname(linkPath), { recursive: true })
  await fs.symlink(targetDir, linkPath, 'junction')
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const root of tempRoots.splice(0)) {
    try {
      await fs.rm(root, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of test temp directories.
    }
  }
})

type Held = 'lstat' | 'readdir' | 'readFile' | 'writeFile' | 'unlink' | 'rmdir'

/** `method` fails `times` times for this path, as when another program holds it; then it works. */
function hold(method: Held, target: string, times: number, code = 'EBUSY'): { tries: number } {
  const real = (fs[method] as (...args: unknown[]) => Promise<unknown>).bind(fs)
  const seen = { tries: 0 }
  vi.spyOn(fs, method).mockImplementation((async (asked: unknown, ...rest: unknown[]) => {
    if (path.resolve(String(asked)) === path.resolve(target)) {
      seen.tries += 1
      if (seen.tries <= times) throw Object.assign(new Error(`${code}: held`), { code })
    }
    return real(asked, ...rest)
  }) as never)
  return seen
}

describe('a file that another program holds', () => {
  const synced = async () => {
    const workspace = await createWorkspace({ 'sub/nested.txt': 'source nested\n' })
    const asked = { sourceDir: workspace.source, userDataDir: workspace.userData }
    await syncKtCreature(asked)
    return { workspace, asked, gate: relPath(workspace.target, 'magicpot_gate.py') }
  }

  it.each(['EBUSY', 'EPERM', 'EACCES', 'EMFILE'])(
    'is no change when it is let go in time: %s',
    async (code) => {
      const { asked, gate } = await synced()
      const seen = hold('readFile', gate, 3, code)
      expect(await findKtCreatureChange(asked)).toBeNull()
      expect(seen.tries).toBe(4)
    }
  )

  it.each<[Held, string]>([
    ['lstat', 'magicpot_gate.py'],
    ['readdir', 'sub']
  ])('is no change either when it is %s that is refused for a moment', async (method, name) => {
    const { workspace, asked } = await synced()
    const seen = hold(method, relPath(workspace.target, name), 2)
    expect(await findKtCreatureChange(asked)).toBeNull()
    expect(seen.tries).toBeGreaterThan(2)
  })

  it('counts as changed when it stays held', async () => {
    const { asked, gate } = await synced()
    const seen = hold('readFile', gate, Infinity)
    expect(await findKtCreatureChange(asked)).toContain('EBUSY')
    expect(seen.tries).toBe(4)
  })

  it('is not asked again for an error that is not of this kind', async () => {
    const { asked, gate } = await synced()
    const seen = hold('readFile', gate, Infinity, 'EIO')
    expect(await findKtCreatureChange(asked)).toContain('EIO')
    expect(seen.tries).toBe(1)
  })

  it.each<[string, (workspace: Workspace) => Promise<unknown>]>([
    ['different content', (w) => writeFileRel(w.target, 'magicpot_gate.py', 'gate: other\n')],
    ['a file too many', (w) => writeFileRel(w.target, 'added.py', 'x\n')],
    ['a file missing', (w) => fs.rm(relPath(w.target, 'magicpot_gate.py'))],
    ['a link', (w) => createJunction(w.source, path.join(w.target, 'linked'))]
  ])('nothing is waited for to tell of %s', async (_what, change) => {
    const { workspace, asked } = await synced()
    await change(workspace)
    // A wait would never end: the clock stands still.
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    expect(await findKtCreatureChange(asked)).not.toBeNull()
  })

  it('still tells of different content when the file was held for a moment', async () => {
    const { asked, gate } = await synced()
    await fs.writeFile(gate, 'gate: other\n')
    hold('readFile', gate, 2)
    expect(await findKtCreatureChange(asked)).toContain('different content')
  })

  it('is written when it is let go in time, and is an error when it is not', async () => {
    const { asked, gate } = await synced()
    await fs.writeFile(gate, 'gate: other\n')
    const seen = hold('writeFile', gate, 2)
    await syncKtCreature(asked)
    expect(seen.tries).toBe(3)
    expect(await fs.readFile(gate, 'utf8')).toBe('gate: source\n')

    vi.restoreAllMocks()
    await fs.writeFile(gate, 'gate: other\n')
    hold('writeFile', gate, Infinity)
    expect(await failureMessage(() => syncKtCreature(asked))).toContain('EBUSY')
  })

  it('does not keep an added file or folder from being removed', async () => {
    const { workspace, asked } = await synced()
    await writeFileRel(workspace.target, 'old/added.py', 'x\n')
    const file = hold('unlink', relPath(workspace.target, 'old/added.py'), 2)
    await syncKtCreature(asked)
    expect(file.tries).toBe(3)

    vi.restoreAllMocks()
    await makeDirectoryRel(workspace.target, 'old')
    const folder = hold('rmdir', relPath(workspace.target, 'old'), 2)
    await syncKtCreature(asked)
    expect(folder.tries).toBe(3)
    expect(await findKtCreatureChange(asked)).toBeNull()
  })
})

describe('syncKtCreature', () => {
  it('syncs files and subdirectories, deletes extras and skips __pycache__ and .pyc', async () => {
    const workspace = await createWorkspace({
      'extra.txt': 'source extra\n',
      'sub/nested.txt': 'source nested\n',
      'sub/deep/data.txt': 'source deep\n',
      '__pycache__/skipped.pyc': 'skip cache\n',
      'root.pyc': 'skip root pyc\n',
      'sub/also.pyc': 'skip nested pyc\n'
    })
    await makeDirectoryRel(workspace.source, 'empty-dir')
    await writeFileRel(workspace.target, 'config.yaml', 'old config\n')
    await writeFileRel(workspace.target, 'magicpot_gate.py', 'old gate\n')
    await writeFileRel(workspace.target, 'stale.txt', 'stale\n')
    await writeFileRel(workspace.target, 'stale-dir/inner.txt', 'stale inner\n')
    await writeFileRel(workspace.target, 'sub/nested.txt', 'old nested\n')
    await makeDirectoryRel(workspace.target, 'sub/old-empty')

    const returned = await syncKtCreature({
      sourceDir: workspace.source,
      userDataDir: workspace.userData
    })
    expect(returned).toBe(workspace.target)

    for (const relative of [
      'config.yaml',
      'magicpot_gate.py',
      'extra.txt',
      'sub/nested.txt',
      'sub/deep/data.txt'
    ]) {
      const sourceData = await readFileRel(workspace.source, relative)
      const targetData = await readFileRel(workspace.target, relative)
      expect(targetData.equals(sourceData)).toBe(true)
    }
    expect(await existsRel(workspace.target, 'stale.txt')).toBe(false)
    expect(await existsRel(workspace.target, 'stale-dir')).toBe(false)
    expect(await existsRel(workspace.target, 'sub/old-empty')).toBe(false)
    expect(await existsRel(workspace.target, '__pycache__')).toBe(false)
    expect(await existsRel(workspace.target, 'root.pyc')).toBe(false)
    expect(await existsRel(workspace.target, 'sub/also.pyc')).toBe(false)
    const emptyStats = await fs.lstat(relPath(workspace.target, 'empty-dir'))
    expect(emptyStats.isDirectory()).toBe(true)
  })

  it('does not rewrite files whose content is already identical', async () => {
    const workspace = await createWorkspace({ 'same.txt': 'identical content\n' })
    await writeFileRel(workspace.target, 'same.txt', 'identical content\n')
    const before = await fs.stat(relPath(workspace.target, 'same.txt'))

    await syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })
    const after = await fs.stat(relPath(workspace.target, 'same.txt'))

    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await readFileRel(workspace.target, 'same.txt')).toEqual(
      await readFileRel(workspace.source, 'same.txt')
    )
  })

  it('throws before touching target when required source files are missing', async () => {
    for (const missing of ['config.yaml', 'magicpot_gate.py']) {
      const workspace = await createWorkspace()
      await writeFileRel(workspace.target, 'sentinel.txt', 'keep me\n')
      const before = await snapshotTree(workspace.target)
      const missingPath = path.join(workspace.source, missing)
      await fs.rm(missingPath)

      const message = await failureMessage(() =>
        syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })
      )
      expect(message).toContain(missingPath)
      expect(await snapshotTree(workspace.target)).toEqual(before)
    }

    const missingSource = await createWorkspace({}, false)
    await fs.rm(missingSource.source, { recursive: true, force: true })
    const message = await failureMessage(() =>
      syncKtCreature({ sourceDir: missingSource.source, userDataDir: missingSource.userData })
    )
    expect(message).toContain(missingSource.source)
  })

  it('refuses a junction at userData/kt without touching its target', async () => {
    const workspace = await createWorkspace()
    const outside = path.join(workspace.root, 'outside-kt')
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(outside, 'keep.txt'), 'outside keep\n', 'utf8')
    const outsideBefore = await snapshotTree(outside)
    const ktPath = path.join(workspace.userData, 'kt')
    await createJunction(outside, ktPath)

    const message = await failureMessage(() =>
      syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })
    )
    expect(message).toContain(ktPath)
    expect(message).toMatch(/link/i)
    expect(await snapshotTree(outside)).toEqual(outsideBefore)
    const stats = await fs.lstat(ktPath)
    expect(stats.isSymbolicLink()).toBe(true)
  })

  it('refuses a junction at the creature target root without touching its target', async () => {
    const workspace = await createWorkspace()
    const outside = path.join(workspace.root, 'outside-creature')
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(outside, 'keep.txt'), 'outside keep\n', 'utf8')
    const outsideBefore = await snapshotTree(outside)
    await createJunction(outside, workspace.target)

    const message = await failureMessage(() =>
      syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })
    )
    expect(message).toContain(workspace.target)
    expect(message).toMatch(/link/i)
    expect(await snapshotTree(outside)).toEqual(outsideBefore)
    const stats = await fs.lstat(workspace.target)
    expect(stats.isSymbolicLink()).toBe(true)
  })

  it('removes junctions inside the target without entering or modifying their targets', async () => {
    const workspace = await createWorkspace({ 'sub/file.txt': 'source file\n' })
    const outsideTop = path.join(workspace.root, 'outside-top')
    const outsideNested = path.join(workspace.root, 'outside-nested')
    await fs.mkdir(outsideTop, { recursive: true })
    await fs.mkdir(outsideNested, { recursive: true })
    await fs.writeFile(path.join(outsideTop, 'keep.txt'), 'keep top\n', 'utf8')
    await fs.writeFile(path.join(outsideNested, 'keep.txt'), 'keep nested\n', 'utf8')
    const outsideTopBefore = await snapshotTree(outsideTop)
    const outsideNestedBefore = await snapshotTree(outsideNested)
    await fs.mkdir(workspace.target, { recursive: true })
    await createJunction(outsideTop, path.join(workspace.target, 'old-link'))
    await makeDirectoryRel(workspace.target, 'sub')
    await createJunction(outsideNested, path.join(workspace.target, 'sub', 'linked'))

    await syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })

    expect(await snapshotTree(outsideTop)).toEqual(outsideTopBefore)
    expect(await snapshotTree(outsideNested)).toEqual(outsideNestedBefore)
    expect(await existsRel(workspace.target, 'old-link')).toBe(false)
    expect(await existsRel(workspace.target, 'sub/linked')).toBe(false)
    expect(await readFileRel(workspace.target, 'sub/file.txt')).toEqual(
      await readFileRel(workspace.source, 'sub/file.txt')
    )
  })

  it('throws when the source contains a link and leaves the target unchanged', async () => {
    const workspace = await createWorkspace()
    const outside = path.join(workspace.root, 'outside-source')
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(outside, 'keep.txt'), 'outside keep\n', 'utf8')
    const linkedPath = path.join(workspace.source, 'linked-dir')
    await createJunction(outside, linkedPath)
    await writeFileRel(workspace.target, 'sentinel.txt', 'keep target\n')
    const before = await snapshotTree(workspace.target)

    const message = await failureMessage(() =>
      syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })
    )
    expect(message).toContain(linkedPath)
    expect(message).toMatch(/symbolic link/i)
    expect(await snapshotTree(workspace.target)).toEqual(before)
  })

  it('replaces target entries whose type does not match the source', async () => {
    const workspace = await createWorkspace({
      'dirA/file.txt': 'source in dir\n',
      fileB: 'source file B\n'
    })
    await writeFileRel(workspace.target, 'dirA', 'old file where dir expected\n')
    await writeFileRel(workspace.target, 'fileB/child.txt', 'old dir where file expected\n')

    await syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })

    const dirStats = await fs.lstat(relPath(workspace.target, 'dirA'))
    expect(dirStats.isDirectory()).toBe(true)
    expect(await readFileRel(workspace.target, 'dirA/file.txt')).toEqual(
      await readFileRel(workspace.source, 'dirA/file.txt')
    )
    const fileStats = await fs.lstat(relPath(workspace.target, 'fileB'))
    expect(fileStats.isFile()).toBe(true)
    expect(await readFileRel(workspace.target, 'fileB')).toEqual(
      await readFileRel(workspace.source, 'fileB')
    )
    expect(await existsRel(workspace.target, 'fileB/child.txt')).toBe(false)
  })

  it('re-reads after writing and throws with the mismatching path', async () => {
    const workspace = await createWorkspace()
    await fs.mkdir(workspace.target, { recursive: true })
    await fs.link(
      path.join(workspace.source, 'magicpot_gate.py'),
      path.join(workspace.target, 'config.yaml')
    )

    const message = await failureMessage(() =>
      syncKtCreature({ sourceDir: workspace.source, userDataDir: workspace.userData })
    )
    expect(message).toMatch(/verification/)
    expect(message).toContain(path.join(workspace.target, 'magicpot_gate.py'))
  })

  // Seven workspaces are made, synced and looked at file by file: slow on a full machine, so
  // this one is given longer.
  it('tells what differs without changing it, and nothing after a sync', async () => {
    const changes: ReadonlyArray<readonly [string, (workspace: Workspace) => Promise<unknown>]> = [
      ['config.yaml', (w) => writeFileRel(w.target, 'config.yaml', 'config: other\n')],
      ['added.py', (w) => writeFileRel(w.target, 'added.py', 'x\n')],
      ['__pycache__', (w) => writeFileRel(w.target, '__pycache__/magicpot_gate.pyc', 'x')],
      ['custom', (w) => makeDirectoryRel(w.target, 'custom')],
      ['magicpot_gate.py', (w) => fs.rm(relPath(w.target, 'magicpot_gate.py'))],
      ['linked', (w) => createJunction(w.source, path.join(w.target, 'linked'))],
      ['creature', (w) => fs.rm(w.target, { recursive: true, force: true })]
    ]
    for (const [named, change] of changes) {
      const workspace = await createWorkspace()
      const asked = { sourceDir: workspace.source, userDataDir: workspace.userData }
      await syncKtCreature(asked)
      expect(await findKtCreatureChange(asked)).toBeNull()

      await change(workspace)
      const look = async (): Promise<Record<string, string> | null> =>
        (await pathExists(workspace.target)) ? snapshotTree(workspace.target) : null
      const before = await look()
      expect(await findKtCreatureChange(asked)).toContain(named)
      expect(await look()).toEqual(before)

      await syncKtCreature(asked)
      expect(await findKtCreatureChange(asked)).toBeNull()
    }
  }, 30_000)

  it('counts a linked kt directory and an unreadable source as different', async () => {
    const workspace = await createWorkspace()
    const outside = path.join(workspace.root, 'outside-kt')
    await writeFileRel(outside, 'creature/config.yaml', 'config: source\n')
    await writeFileRel(outside, 'creature/magicpot_gate.py', 'gate: source\n')
    await createJunction(outside, path.join(workspace.userData, 'kt'))
    expect(
      await findKtCreatureChange({ sourceDir: workspace.source, userDataDir: workspace.userData })
    ).toMatch(/link/)

    const gone = path.join(workspace.root, 'gone')
    expect(
      await findKtCreatureChange({ sourceDir: gone, userDataDir: workspace.userData })
    ).toContain(gone)
  })

  it('syncs the real runtime-assets creature files byte-for-byte', async () => {
    const root = await makeTempRoot()
    const userData = path.join(root, 'user-data')
    const target = await syncKtCreature({
      sourceDir: REAL_CREATURE_DIR,
      userDataDir: userData
    })
    expect(target).toBe(path.join(userData, 'kt', 'creature'))
    for (const name of ['config.yaml', 'magicpot_gate.py']) {
      const sourceData = await fs.readFile(path.join(REAL_CREATURE_DIR, name))
      const targetData = await fs.readFile(path.join(target, name))
      expect(targetData.equals(sourceData)).toBe(true)
    }
  })
})
