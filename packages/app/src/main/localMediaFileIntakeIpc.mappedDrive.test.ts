import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mapDriveOf, SHARE } from './tests/mappedDriveFake'

vi.unmock('fs')
vi.unmock('fs/promises')
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  roots: [] as string[]
}))
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      h.handlers.set(name, handler)
  }
}))
vi.mock('./localMediaAllowedRoots', () => ({ getLocalMediaAllowedRoots: () => h.roots }))

import { resolveAuthorizedLocalMediaPathAsync } from './localMediaAccess'
import {
  registerLocalMediaFileIntakeIpc,
  resetLocalMediaFileIntakeIpcForTest
} from './localMediaFileIntakeIpc'

describe.runIf(process.platform === 'win32')('pictures of a board on a mapped drive', () => {
  let root: string
  let picture: string
  const mainFrame = {}
  const webContents = { isDestroyed: () => false, mainFrame }
  const resolve = (file: string): unknown =>
    h.handlers.get('local-media:resolve-scoped-path')!(
      { sender: webContents, senderFrame: mainFrame },
      file
    )

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'intake-mapped-')))
    h.roots = [path.join(root, 'projects')]
    fs.mkdirSync(h.roots[0])
    picture = path.join(h.roots[0], 'a.png')
    fs.writeFileSync(picture, 'picture')
    fs.writeFileSync(path.join(root, 'outside.png'), 'outside')
    registerLocalMediaFileIntakeIpc(() => ({ isDestroyed: () => false, webContents }) as never)
    mapDriveOf(root)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetLocalMediaFileIntakeIpcForTest()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('answers with an address that the local-media protocol then serves', async () => {
    const answer = await resolve(picture)
    expect(answer).toBe(picture)
    // What the protocol handler asks for the address the page loads.
    await expect(resolveAuthorizedLocalMediaPathAsync(String(answer), h.roots)).resolves.toBe(
      path.join(SHARE, picture.slice(path.parse(picture).root.length))
    )
  })

  it('refuses a file outside the folders, also through a link, and the name of the share', async () => {
    const link = path.join(h.roots[0], 'link')
    fs.symlinkSync(root, link, 'junction')
    await expect(resolve(path.join(root, 'outside.png'))).resolves.toBe('')
    await expect(resolve(path.join(link, 'outside.png'))).resolves.toBe('')
    await expect(resolve(path.join(SHARE, picture.slice(3)))).resolves.toBe('')
  })

  it('gives no answer when the share stops answering for its root', async () => {
    const realpath = vi.mocked(fs.promises.realpath).getMockImplementation()!
    vi.mocked(fs.promises.realpath).mockImplementation(async (file, ...rest) => {
      if (String(file) === path.parse(root).root) throw new Error('offline')
      return realpath(file, ...rest)
    })
    await expect(resolve(picture)).resolves.toBe('')
  })
})
