import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authorizeScopedLocalMediaDirectory,
  clearScopedLocalMediaPathsForTest
} from '../localMediaAccess'
import { mapDriveOf, SHARE } from '../tests/mappedDriveFake'
import { FsSvcImpl } from './svcFsImpl'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const app = vi.hoisted(() => ({ userData: '', autoSaveRoot: '' }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => app.userData, getPath: () => app.userData }
}))
vi.mock('../config/userDataDirectory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/userDataDirectory')>()),
  getCurrentUserDataDirectoryState: () => ({ autoSaveRoot: app.autoSaveRoot })
}))

describe.runIf(process.platform === 'win32')('svcFs on a mapped drive', () => {
  let root: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-fs-mapped-')))
    app.userData = path.join(root, 'userData')
    app.autoSaveRoot = path.join(root, 'autosave')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    clearScopedLocalMediaPathsForTest()
    await fs.rm(root, { recursive: true, force: true })
  })

  /** The share does not exist: what reads or removes a file by its share name reaches the drive. */
  const mapDrive = (): void => {
    const drive = path.parse(root).root
    const onDrive = (file: unknown): string => String(file).replace(`${SHARE}\\`, drive)
    const { stat, lstat, open, rm } = nodeFs.promises
    const statSync = nodeFs.statSync
    vi.spyOn(nodeFs.promises, 'stat').mockImplementation(((file: string) =>
      stat(onDrive(file))) as typeof stat)
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation(((file: string) =>
      lstat(onDrive(file))) as typeof lstat)
    vi.spyOn(nodeFs.promises, 'open').mockImplementation((file, flags, mode) =>
      open(onDrive(file), flags, mode)
    )
    vi.spyOn(nodeFs.promises, 'rm').mockImplementation((file, options) =>
      rm(onDrive(file), options)
    )
    vi.spyOn(nodeFs, 'statSync').mockImplementation(((file: string) =>
      statSync(onDrive(file))) as typeof statSync)
    mapDriveOf(root)
  }

  const write = async (file: string, content: string): Promise<string> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
    return file
  }

  it("still refuses the app's config as a skill resource, by drive letter or share name", async () => {
    const config = await write(path.join(app.userData, 'config.json'), 'secret')
    const note = await write(path.join(app.userData, 'customSkills', 'note.txt'), 'note')
    const outside = await write(path.join(root, 'home', 'other.txt'), 'other')
    mapDrive()
    // The user picked the folder that holds the app's data folder.
    expect(authorizeScopedLocalMediaDirectory(root)).toBe(true)
    const service = new FsSvcImpl()
    for (const fullPath of [config, `${SHARE}\\${config.slice(path.parse(root).root.length)}`]) {
      // The words differ with the spelling: the grant is recorded under the share name.
      await expect(service.readSkillResourceFile({ fullPath })).rejects.toThrow(
        /not authorized|File not found/
      )
    }
    await expect(service.readSkillResourceFile({ fullPath: note })).resolves.toMatchObject({
      content: 'note'
    })
    await expect(service.readSkillResourceFile({ fullPath: outside })).resolves.toMatchObject({
      content: 'other'
    })
  })

  const project = async (name: string, ageInDays: number): Promise<string> => {
    const directory = path.join(app.autoSaveRoot, name)
    const file = await write(path.join(directory, 'project.mpcanvas'), '{}')
    const time = new Date(Date.now() - ageInDays * 24 * 60 * 60 * 1000)
    await fs.utimes(file, time, time)
    return directory
  }

  it('prunes old autosaved projects, keeps the open one and leaves a link alone', async () => {
    // The open project is the oldest, so only its being open keeps it.
    const open = await project('open', 3)
    const old = await project('old', 2)
    const recent = await project('recent', 1)
    const linked = await write(path.join(root, 'elsewhere', 'project.mpcanvas'), '{}')
    await fs.symlink(path.dirname(linked), path.join(app.autoSaveRoot, 'linked'), 'junction')
    // Stands for a link the listing does not report, such as one a file server follows itself:
    // only the real path leads elsewhere.
    const readdir = nodeFs.promises.readdir
    vi.spyOn(nodeFs.promises, 'readdir').mockImplementation((async (dir: string, options: object) =>
      ((await readdir(dir, options as never)) as unknown as (string | { name: string })[]).map(
        (entry) =>
          typeof entry !== 'string' && entry.name === 'linked'
            ? { name: 'linked', isDirectory: () => true, isSymbolicLink: () => false }
            : entry
      )) as never)
    mapDrive()
    await expect(
      new FsSvcImpl().pruneAutoSaveProjects({ currentProjectDirName: 'open', maxProjects: 1 })
    ).resolves.toEqual({ removedProjectDirs: [old] })
    await expect(fs.readdir(app.autoSaveRoot)).resolves.toEqual(['linked', 'open', 'recent'])
    await expect(fs.readFile(linked, 'utf8')).resolves.toBe('{}')
    expect([open, recent].every((directory) => nodeFs.existsSync(directory))).toBe(true)
  })

  it('prunes nothing when the real path of the open project cannot be read', async () => {
    const oldest = await project('open', 3)
    await project('old', 2)
    await project('recent', 1)
    mapDrive()
    // The caller spells the folder in another case, and only this lookup of it fails.
    const mapped = vi.mocked(nodeFs.promises.realpath).getMockImplementation()!
    vi.mocked(nodeFs.promises.realpath).mockImplementation(((file: string) =>
      file.endsWith(`${path.sep}OPEN`)
        ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))
        : mapped(file)) as never)
    const service = new FsSvcImpl()
    await expect(
      service.pruneAutoSaveProjects({ currentProjectDirName: 'OPEN', maxProjects: 1 })
    ).resolves.toEqual({ removedProjectDirs: [] })
    await expect(fs.readdir(app.autoSaveRoot)).resolves.toEqual(['old', 'open', 'recent'])
    // A project that has no folder yet does not hold the pruning back.
    await expect(
      service.pruneAutoSaveProjects({ currentProjectDirName: 'unsaved', maxProjects: 2 })
    ).resolves.toEqual({ removedProjectDirs: [oldest] })
  })
})
