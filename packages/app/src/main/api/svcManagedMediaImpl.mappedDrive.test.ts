import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_IMPORT_SOURCE_GUARD,
  importSourceRootKey,
  runImportSourceOperation
} from '../llmProxy/managedMediaStore'
import { authorizeLocalMediaImportSourcePathAsync } from '../localMediaAccess'
import { mapDriveOf, SHARE } from '../tests/mappedDriveFake'
import { ManagedMediaSvcImpl } from './svcManagedMediaImpl'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => '') } }))

const DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe.runIf(process.platform === 'win32')('managed media service on a mapped drive', () => {
  let root: string
  let media: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-svc-mapped-')))
    media = path.join(root, 'chat-media')
    await fs.mkdir(media)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  // An import starts a preview in the background; stubbed, so nothing writes during the cleanup.
  const importInto = (mediaDir: string) =>
    new ManagedMediaSvcImpl({
      getMediaDir: () => mediaDir,
      ensureDerivative: async () => {
        throw new Error('no image worker')
      }
    }).importDataUrl({ dataUrl: DATA_URL, originalFileName: 'a.png' })

  const shareNameOf = (file: string): string =>
    `${SHARE}\\${file.slice(path.parse(file).root.length)}`

  const writePicture = async (...segments: string[]): Promise<string> => {
    const file = path.join(root, ...segments)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, Buffer.from(DATA_URL.split(',')[1], 'base64'))
    return file
  }

  /** Authorization as serverIpc wires it, with `pictures` as the only allowed folder. */
  const authorize = vi.fn((sourcePath: string) =>
    runImportSourceOperation(
      () => authorizeLocalMediaImportSourcePathAsync(sourcePath, [path.join(root, 'pictures')]),
      { key: importSourceRootKey(sourcePath), file: sourcePath, timeoutMs: 15_000 }
    )
  )

  const importByPath = (
    sourcePath: string,
    dependencies: ConstructorParameters<typeof ManagedMediaSvcImpl>[0] = {}
  ) =>
    new ManagedMediaSvcImpl({
      getMediaDir: () => media,
      ensureDerivative: async () => {
        throw new Error('no image worker')
      },
      authorizeImportSourcePath: authorize,
      ...dependencies
    }).importFile({ sourcePath, mimeType: 'image/png', originalFileName: 'a.png' })

  it('imports by path an authorized file that Windows names by the share', async () => {
    const picture = await writePicture('pictures', 'a.png')
    mapDriveOf(root)
    await expect(authorize(picture)).resolves.toEqual({
      canonicalPath: shareNameOf(picture),
      viaImportGrant: false
    })
    await expect(importByPath(picture)).resolves.toMatchObject({
      reference: { mimeType: 'image/png' }
    })

    // A one-use grant is spent as before, under the name the authorization gave.
    const consumeImportGrant = vi.fn(() => true)
    await importByPath(picture, {
      authorizeImportSourcePath: async () => ({
        canonicalPath: shareNameOf(picture),
        viaImportGrant: true
      }),
      consumeImportGrant
    })
    expect(consumeImportGrant).toHaveBeenCalledExactlyOnceWith(shareNameOf(picture))
  })

  it('still refuses by path what is not the authorized file asked for', async () => {
    const picture = await writePicture('pictures', 'a.png')
    const other = await writePicture('pictures', 'other.png')
    const unauthorized = await writePicture('private', 'a.png')
    const linked = path.join(root, 'linked')
    await fs.symlink(path.join(root, 'pictures'), linked, 'junction')
    mapDriveOf(root)
    const forbidden = { code: 'MANAGED_MEDIA_IMPORT_FORBIDDEN' }
    // A link into the allowed folder is authorized, but is not the file itself.
    await expect(importByPath(path.join(linked, 'a.png'))).rejects.toMatchObject(forbidden)
    await expect(importByPath(unauthorized)).rejects.toMatchObject(forbidden)
    // Nor is one that became a link since it was authorized under its own name.
    await expect(
      importByPath(path.join(linked, 'a.png'), {
        authorizeImportSourcePath: async () => ({
          canonicalPath: shareNameOf(path.join(linked, 'a.png')),
          viaImportGrant: false
        })
      })
    ).rejects.toMatchObject(forbidden)
    // An authorization that answers for another file does not serve this one.
    await expect(
      importByPath(picture, {
        authorizeImportSourcePath: async () => ({
          canonicalPath: shareNameOf(other),
          viaImportGrant: false
        })
      })
    ).rejects.toMatchObject(forbidden)
    authorize.mockClear()
    await expect(importByPath(shareNameOf(picture))).rejects.toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_INVALID'
    })
    expect(authorize).not.toHaveBeenCalled()
  })

  it('gives up at the deadline on a share that stops answering after the authorization', async () => {
    const picture = await writePicture('pictures', 'a.png')
    let answer!: (real: string) => void
    const stalled = new Promise<string>((resolve) => (answer = resolve))
    vi.spyOn(nodeFs.promises, 'realpath').mockImplementation(() => stalled)
    try {
      await expect(
        importByPath(picture, {
          authorizeImportSourcePath: async () => ({
            canonicalPath: shareNameOf(picture),
            viaImportGrant: false
          }),
          importSourceGuard: { ...DEFAULT_IMPORT_SOURCE_GUARD, operationTimeoutMs: 100 }
        })
      ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    } finally {
      // Frees the slot the stalled call holds in the import-source gate.
      answer(shareNameOf(picture))
    }
  }, 10_000)

  /** `linked` in the returned path is a junction to another folder. */
  const mediaBehindLink = async (): Promise<string> => {
    await fs.mkdir(path.join(root, 'other', 'chat-media'), { recursive: true })
    await fs.symlink(path.join(root, 'other'), path.join(root, 'linked'), 'junction')
    return path.join(root, 'linked', 'chat-media')
  }

  it('imports, materializes, falls back to the original and queues a reclaim', async () => {
    mapDriveOf(root)
    const { reference } = await importInto(media)
    const derive = vi.fn(async () => {
      throw new Error('no image worker')
    })
    const service = new ManagedMediaSvcImpl({
      getMediaDir: () => media,
      ensureDerivative: derive
    })
    await expect(
      service.materializeForRequest({ reference, transport: 'request-data-url' })
    ).resolves.toMatchObject({ mimeType: 'image/png', dataUrl: DATA_URL })
    await expect(service.ensureDerivative({ reference, maxEdge: 512 })).resolves.toMatchObject({
      status: 'fallbackOriginal',
      reason: 'derivative-unavailable'
    })
    expect(derive).toHaveBeenCalledWith(expect.objectContaining({ authorizedRoot: media }))
    await expect(
      service.reclaimLegacyMigration({ version: 1, reclaim: { reference } } as never)
    ).resolves.toEqual({ queued: true })
    await expect(fs.readdir(path.join(media, '.legacy-migration-reclaim'))).resolves.toHaveLength(1)
  })

  it('still refuses a media root and a reclaim folder reached through a link', async () => {
    const linkedMedia = await mediaBehindLink()
    mapDriveOf(root)
    await expect(importInto(linkedMedia)).rejects.toThrow(
      'Managed media root is not a canonical directory'
    )
    const { reference } = await importInto(media)
    const other = path.join(root, 'elsewhere')
    await fs.mkdir(other)
    await fs.symlink(other, path.join(media, '.legacy-migration-reclaim'), 'junction')
    await expect(
      new ManagedMediaSvcImpl({ getMediaDir: () => media }).reclaimLegacyMigration({
        version: 1,
        reclaim: { reference }
      } as never)
    ).rejects.toThrow('Unable to queue legacy managed media reclaim')
    await expect(fs.readdir(other)).resolves.toHaveLength(0)
    // A stored file is not read through a linked media root either.
    const stored = await importInto(path.join(root, 'other', 'chat-media'))
    await expect(
      new ManagedMediaSvcImpl({ getMediaDir: () => linkedMedia }).materializeForRequest({
        reference: stored.reference,
        transport: 'request-data-url'
      })
    ).rejects.toThrow()
  })
})
