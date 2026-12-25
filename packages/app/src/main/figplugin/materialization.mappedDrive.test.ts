import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as mediaStore from '../llmProxy/managedMediaStore'
import { mapDriveOf } from '../tests/mappedDriveFake'
import { materializeManagedSessionAsset, materializeSessionAsset } from './hostAssetMaterialization'
import { materializeProviderImageOutput } from './providerImageOutput'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const app = vi.hoisted(() => ({ media: '' }))
vi.mock('../llmProxy/chatMediaDir', () => ({ getChatMediaDir: () => app.media }))
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) })
  }
}))

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`
const RUN_ID = '318ff54d-c910-4fbb-b54b-4cf07d35bf11'

describe.runIf(process.platform === 'win32')('figplugin assets on a mapped drive', () => {
  let root: string
  let picture: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-fig-mapped-')))
    app.media = path.join(root, 'chat-media')
    picture = path.join(root, 'a.png')
    await fs.mkdir(app.media)
    await fs.writeFile(picture, PNG)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  const options = () => ({
    check: () => undefined,
    signal: new AbortController().signal,
    maxBytes: 1024 * 1024
  })

  const generate = () =>
    materializeProviderImageOutput(
      { content: '', imageUrl: DATA_URL, attachments: [{ type: 'image', url: DATA_URL }] },
      { ...options(), runId: RUN_ID, deadlineAt: Date.now() + 60_000 }
    )

  const store = async () =>
    (
      await mediaStore.importManagedMediaFile(
        {
          chatMediaRoot: app.media,
          sourcePath: picture,
          mimeType: 'image/png',
          originalFileName: 'a.png',
          provenance: { source: 'chat-attachment-file' }
        },
        { authorizedRoot: app.media }
      )
    ).reference as Parameters<typeof materializeManagedSessionAsset>[0]

  /** From the moment `after` returns, the next real path asked of `target` leads elsewhere. */
  const linkOnce = (
    after: 'readManagedMediaBytes' | 'importManagedMediaStream',
    target: RegExp
  ) => {
    let armed = false
    const original = mediaStore[after] as (...args: unknown[]) => Promise<unknown>
    vi.spyOn(mediaStore, after).mockImplementation((async (...args: unknown[]) => {
      const result = await original(...args)
      armed = true
      return result
    }) as never)
    const mapped = vi.mocked(nodeFs.promises.realpath).getMockImplementation()!
    vi.mocked(nodeFs.promises.realpath).mockImplementation(((file: string) => {
      if (!armed || !target.test(file)) return mapped(file)
      armed = false
      return mapped(picture)
    }) as typeof nodeFs.promises.realpath)
  }

  it('reads a selected and a stored picture and keeps a generated one', async () => {
    mapDriveOf(root)
    await expect(materializeSessionAsset(picture, options())).resolves.toMatchObject({
      mimeType: 'image/png',
      width: 1
    })
    await expect(materializeManagedSessionAsset(await store(), options())).resolves.toMatchObject({
      mimeType: 'image/png'
    })
    const output = await generate()
    expect(output.reference.relativePath).toMatch(`user-output/figplugin-${RUN_ID}/originals/`)
    await output.discard()
    await expect(
      fs.stat(path.join(app.media, 'user-output', `figplugin-${RUN_ID}`))
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('still refuses a chat media root and a selected file reached through a link', async () => {
    const other = path.join(root, 'other')
    app.media = path.join(other, 'chat-media')
    await fs.mkdir(app.media, { recursive: true })
    const reference = await store()
    await fs.writeFile(path.join(other, 'a.png'), PNG)
    await fs.symlink(other, path.join(root, 'linked'), 'junction')
    app.media = path.join(root, 'linked', 'chat-media')
    mapDriveOf(root)
    await expect(materializeManagedSessionAsset(reference, options())).rejects.toMatchObject({
      code: 'INVALID_REQUEST'
    })
    await expect(generate()).rejects.toMatchObject({ code: 'CONFIGURATION_CHANGED' })
    await expect(
      materializeSessionAsset(path.join(root, 'linked', 'a.png'), options())
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('still refuses a chat media root that became a link while the picture was read', async () => {
    const reference = await store()
    mapDriveOf(root)
    linkOnce('readManagedMediaBytes', /chat-media$/)
    await expect(materializeManagedSessionAsset(reference, options())).rejects.toMatchObject({
      code: 'CONFIGURATION_CHANGED'
    })
  })

  it('still refuses a generated file that leads elsewhere, before reading it back', async () => {
    mapDriveOf(root)
    linkOnce('importManagedMediaStream', /originals.*\.png$/)
    const resolve = vi.spyOn(mediaStore, 'resolveManagedMediaReference')
    await expect(generate()).rejects.toMatchObject({ code: 'UPSTREAM_FAILED' })
    expect(resolve).not.toHaveBeenCalled()
  })
})
