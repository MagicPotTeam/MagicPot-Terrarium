import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A real temporary folder: whether something is a file is what this decides on.
vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

// Where KohakuTerrarium is installed is the service's to tell; nothing of it is loaded here.
const mocks = vi.hoisted(() => ({ findKtInstallation: vi.fn() }))
vi.mock('./ktService', () => ({ findKtInstallation: mocks.findKtInstallation }))

import { findKtPanelExtension } from './ktPanelExtension'

const FILES = ['extension.cjs', 'bridge.js', path.join('page', 'index.html')]

let root: string
let extensionDir: string
const distFile = (file: string) => path.join(extensionDir, 'dist', file)

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kt-panel-extension-'))
  extensionDir = path.join(root, 'kohakuterrarium', 'extensions', 'vscode')
  for (const file of FILES) {
    await mkdir(path.dirname(distFile(file)), { recursive: true })
    await writeFile(distFile(file), 'x')
  }
  mocks.findKtInstallation.mockResolvedValue({ ktSourceRoot: path.join(root, 'kohakuterrarium') })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  vi.clearAllMocks()
})

describe('where the new KohakuTerrarium panel is', () => {
  it('is the folder of its extension once its three files are there', async () => {
    await expect(findKtPanelExtension()).resolves.toBe(extensionDir)
    expect(mocks.findKtInstallation).toHaveBeenCalledOnce()
  })

  it.each(FILES)('is nowhere without %s', async (file) => {
    await rm(distFile(file))
    await expect(findKtPanelExtension()).resolves.toBeNull()
  })

  it('is nowhere while one of the files is a folder', async () => {
    await rm(distFile('bridge.js'))
    await mkdir(distFile('bridge.js'))
    await expect(findKtPanelExtension()).resolves.toBeNull()
  })

  it('is nowhere when the installation cannot be told, and does not fail', async () => {
    mocks.findKtInstallation.mockRejectedValueOnce(new Error('KohakuTerrarium is not installed.'))
    await expect(findKtPanelExtension()).resolves.toBeNull()
  })
})
