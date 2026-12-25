import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAGIC_AGENT_PACKAGE_MANIFEST_FILE } from '@shared/magicAgentRuntime/packageContracts'
import { mapDriveOf } from '../tests/mappedDriveFake'
import { readInstalledCatalogSnapshot } from './installedCatalogReader'
import { MagicAgentPackageStore } from './package/store'
import { createProductionCreativeToolDependencies } from './productionCreativeDependencies'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const folders: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true })
})

/** A real folder, spelled as the file system answers before the drive is "mapped". */
function makeFolder(name: string): string {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), `mapped-${name}-`)))
  folders.push(folder)
  return folder
}

function writePackage(folder: string): string {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, MAGIC_AGENT_PACKAGE_MANIFEST_FILE),
    JSON.stringify({
      manifestVersion: 1,
      id: 'demo.package',
      name: 'Demo Package',
      version: '1.0.0'
    })
  )
  return folder
}

describe.runIf(process.platform === 'win32')('agent runtime on a mapped drive', () => {
  it('installed catalog: lists packages under the drive folder, and not through a junction', async () => {
    const userData = makeFolder('catalog')
    const linked = makeFolder('catalog-linked')
    const installed = path.join(userData, 'magic-agent-packages', 'installed')
    const metadata = {
      id: 'demo.package',
      name: 'Demo Package',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z'
    }
    fs.mkdirSync(path.join(installed, metadata.id), { recursive: true })
    fs.writeFileSync(
      path.join(installed, metadata.id, 'magicpot-installed-package.json'),
      JSON.stringify({
        ...metadata,
        sourcePath: 'C:\\old\\source',
        packagePath: 'D:\\old\\package',
        manifest: {
          manifestVersion: 1,
          id: metadata.id,
          name: metadata.name,
          version: metadata.version
        }
      })
    )
    fs.symlinkSync(
      path.join(userData, 'magic-agent-packages'),
      path.join(linked, 'magic-agent-packages'),
      'junction'
    )
    mapDriveOf(userData)
    const read = (folder: string) =>
      readInstalledCatalogSnapshot({
        userData: folder,
        lease: { signal: new AbortController().signal, isCurrent: () => true, close: vi.fn() }
      })

    await expect(read(userData)).resolves.toEqual({ status: 'available', entries: [metadata] })
    await expect(read(linked)).resolves.toMatchObject({ status: 'unavailable' })
  })

  it('package store: installs from the drive folder, and not through a junction out', async () => {
    const root = makeFolder('packages')
    const outside = makeFolder('packages-outside')
    const source = writePackage(path.join(root, 'source'))
    writePackage(path.join(outside, 'package'))
    fs.symlinkSync(path.join(outside, 'package'), path.join(root, 'link'), 'junction')
    const storeDir = path.join(makeFolder('packages-store'), 'installed')
    mapDriveOf(root)
    const store = new MagicAgentPackageStore(root, storeDir)

    const result = await store.install(source)

    expect(result.installed.sourcePath).toBe(source)
    expect(fs.existsSync(result.installed.packagePath)).toBe(true)
    await expect(store.install(path.join(root, 'link'))).rejects.toThrow()
  })

  it('creative tools: lists and reads models on the drive, and nothing behind a junction', async () => {
    const models = makeFolder('creative-models')
    const outside = makeFolder('creative-outside')
    const model = path.join(models, 'ok.safetensors')
    fs.writeFileSync(model, 'model')
    fs.writeFileSync(path.join(outside, 'secret.safetensors'), 'outside')
    fs.symlinkSync(outside, path.join(models, 'linked'), 'junction')
    mapDriveOf(models)
    const tools = createProductionCreativeToolDependencies({
      getConfig: async () => ({}) as never,
      getDirectories: async () => ({ models: { checkpoints: models } }) as never
    })

    await expect(tools.modelList!({ type: 'checkpoints' }, undefined)).resolves.toMatchObject({
      files: [{ path: model }]
    })
    await expect(tools.modelInspect!({ path: model }, undefined)).resolves.toMatchObject({
      path: model,
      filename: 'ok.safetensors'
    })
    await expect(
      tools.modelInspect!({ path: path.join(models, 'linked', 'secret.safetensors') }, undefined)
    ).rejects.toThrow()
  })
})
