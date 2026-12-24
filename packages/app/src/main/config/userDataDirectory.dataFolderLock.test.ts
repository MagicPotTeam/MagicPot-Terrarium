// What a data folder's lock files mean for moving its data. Real files and a real lock.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const appMock = vi.hoisted(() => ({ getPath: vi.fn(), isPackaged: false }))
vi.mock('electron', () => ({ app: appMock }))

async function loadModule() {
  vi.resetModules()
  return import('./userDataDirectory')
}

const originalResourcesPath = process.resourcesPath
const setResourcesPath = (value: string | undefined) =>
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value })

const ENVIRONMENT = [
  'MAGICPOT_USER_DATA_DIR',
  'MAGICPOT_STORAGE_ROOT',
  'MAGICPOT_TEST_AUTOMATED_RUN',
  'MAGICPOT_TEST_DESKTOP_PATH',
  'MAGICPOT_TEST_RUN_ID'
]

let tempRoot = ''
let holders: DatabaseSync[] = []

beforeEach(async () => {
  tempRoot = await createNodeTestArtifactDir('user-data-directory-lock')
  holders = []
  vi.spyOn(process, 'cwd').mockReturnValue(tempRoot)
  // The retries for a held lock are real waits.
  vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
  setResourcesPath(path.join(tempRoot, 'resources'))
  appMock.isPackaged = false
  appMock.getPath.mockImplementation((name: string) =>
    path.join(tempRoot, name === 'appData' ? path.join('AppData', 'Roaming') : name)
  )
  for (const name of ENVIRONMENT) delete process.env[name]
})

afterEach(() => {
  for (const name of ENVIRONMENT) delete process.env[name]
  for (const holder of holders) if (holder.isOpen) holder.close()
  setResourcesPath(originalResourcesPath)
  vi.restoreAllMocks()
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function writeLockFiles(directory: string, host = 'OTHER-PC') {
  write(path.join(directory, 'in-use.sqlite'), '')
  write(
    path.join(directory, 'in-use.json'),
    JSON.stringify({ schema: 1, host, token: 'theirs', startedAt: 'earlier' })
  )
}

function holdLock(directory: string): DatabaseSync {
  const database = new DatabaseSync(path.join(directory, 'in-use.sqlite'))
  database.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
  holders.push(database)
  return database
}

const lockFilesIn = (directory: string) =>
  ['in-use.sqlite', 'in-use.json'].filter((name) => fs.existsSync(path.join(directory, name)))

const bootstrapFile = () => path.join(tempRoot, '.aiengineelectron-dev', 'user-data-bootstrap.json')

describe('data folder lock files and moving data', () => {
  it('stay with their folder when the data moves', async () => {
    const current = path.join(tempRoot, 'current-data')
    const target = path.join(tempRoot, 'target-root')
    write(path.join(current, 'config.json'), '{"ok":true}')
    write(path.join(current, 'customSkills', 'in-use.json'), 'a file of the user')
    writeLockFiles(current)

    await (await loadModule()).prepareUserDataDirectoryChange(target, current)
    const resolved = (await loadModule()).resolveStartupUserDataDirectory()

    const data = path.join(target, 'Data')
    expect(resolved.path).toBe(path.resolve(data))
    expect(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).toBe('{"ok":true}')
    expect(fs.readFileSync(path.join(data, 'customSkills', 'in-use.json'), 'utf8')).toBe(
      'a file of the user'
    )
    expect(lockFilesIn(data)).toEqual([])
    expect(lockFilesIn(current)).toEqual(['in-use.sqlite', 'in-use.json'])
  })

  it('wait to move data another computer is using, and move it once that computer is gone', async () => {
    const current = path.join(tempRoot, 'current-data')
    const projects = path.join(tempRoot, 'current-projects')
    const target = path.join(tempRoot, 'target-root')
    write(path.join(current, 'config.json'), '{"ok":true}')
    write(path.join(projects, 'one', 'canvas.json'), '{}')
    writeLockFiles(current)
    await (
      await loadModule()
    ).prepareUserDataDirectoryChange(target, current, { projectsFrom: projects })
    const pending = fs.readFileSync(bootstrapFile(), 'utf8')
    const holder = holdLock(current)

    const waiting = (await loadModule()).resolveStartupUserDataDirectory()

    // The app goes on with the old folder, where it then says who has it.
    expect(waiting).toMatchObject({ path: path.resolve(current), legacyLayout: true })
    expect(fs.existsSync(path.join(target, 'Data', 'config.json'))).toBe(false)
    expect(fs.existsSync(path.join(target, 'Projects', 'one'))).toBe(false)
    expect(fs.readFileSync(bootstrapFile(), 'utf8')).toBe(pending)

    holder.close()
    const moved = (await loadModule()).resolveStartupUserDataDirectory()

    expect(moved.path).toBe(path.resolve(target, 'Data'))
    expect(fs.existsSync(path.join(target, 'Data', 'config.json'))).toBe(true)
    expect(fs.existsSync(path.join(target, 'Projects', 'one', 'canvas.json'))).toBe(true)
    const before = JSON.parse(pending) as Record<string, unknown>
    delete before.pendingMigrationFrom
    delete before.pendingProjectsFrom
    expect(JSON.parse(fs.readFileSync(bootstrapFile(), 'utf8'))).toMatchObject(before)
  })

  it('move data that only an instance on this computer is using', async () => {
    const current = path.join(tempRoot, 'current-data')
    const target = path.join(tempRoot, 'target-root')
    write(path.join(current, 'config.json'), '{"ok":true}')
    writeLockFiles(current, os.hostname())
    await (await loadModule()).prepareUserDataDirectoryChange(target, current)
    holdLock(current)

    const resolved = (await loadModule()).resolveStartupUserDataDirectory()

    expect(resolved.path).toBe(path.resolve(target, 'Data'))
    expect(fs.existsSync(path.join(target, 'Data', 'config.json'))).toBe(true)
  })

  it('do not count as content when a Data folder is looked at', async () => {
    const current = path.join(tempRoot, 'current-data')
    const target = path.join(tempRoot, 'target-root')
    write(path.join(current, 'config.json'), '{"ok":true}')
    fs.mkdirSync(path.join(target, 'Projects'), { recursive: true })
    writeLockFiles(path.join(target, 'Data'))

    await expect(
      (await loadModule()).prepareUserDataDirectoryChange(target, current)
    ).resolves.toBe(true)
  })

  it('stay behind when an old default folder is moved', async () => {
    appMock.isPackaged = true
    const installRoot = path.join(tempRoot, 'Programs', 'magicpot')
    setResourcesPath(path.join(installRoot, 'resources'))
    const old = path.join(installRoot, 'aiengineelectron')
    write(path.join(old, 'config.json'), '{"api":true}')
    writeLockFiles(old)

    const resolved = (await loadModule()).resolveStartupUserDataDirectory()

    expect(fs.existsSync(path.join(resolved.path, 'config.json'))).toBe(true)
    expect(lockFilesIn(resolved.path)).toEqual([])
  })
})
