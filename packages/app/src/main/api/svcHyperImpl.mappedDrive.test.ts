import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mapDriveOf } from '../tests/mappedDriveFake'

vi.unmock('fs')
vi.unmock('fs/promises')
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() }, dialog: {} }))
vi.mock('../config/config', () => ({ getConfig: vi.fn() }))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: vi.fn() }))

import { migrateLegacyAssistantImageFile } from './svcHyperImpl'

const fileName = 'agent_auto_2026-07-14T02-44-00.png'
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

describe.runIf(process.platform === 'win32')('legacy assistant images on a mapped drive', () => {
  let root: string
  let legacyRoot: string
  let userDataRoot: string

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hyper-mapped-')))
    legacyRoot = path.join(root, 'legacy')
    userDataRoot = path.join(root, 'user-data')
    fs.mkdirSync(legacyRoot)
    fs.mkdirSync(userDataRoot)
    fs.writeFileSync(path.join(legacyRoot, fileName), png)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('answers with the drive letter, which the page can load, not with the share', async () => {
    mapDriveOf(root)
    const { savedPath } = await migrateLegacyAssistantImageFile({
      fileName,
      legacyRoot,
      userDataRoot
    })
    expect(path.dirname(savedPath)).toBe(
      path.join(userDataRoot, '.chat_media', 'assistant-images', 'legacy')
    )
    expect(fs.readFileSync(savedPath)).toEqual(png)
  })

  it('writes nothing through a media directory that is a link', async () => {
    const elsewhere = path.join(root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    fs.symlinkSync(elsewhere, path.join(userDataRoot, '.chat_media'), 'junction')
    mapDriveOf(root)
    await expect(
      migrateLegacyAssistantImageFile({ fileName, legacyRoot, userDataRoot })
    ).rejects.toThrow()
    expect(fs.readdirSync(elsewhere)).toEqual([])
  })
})
