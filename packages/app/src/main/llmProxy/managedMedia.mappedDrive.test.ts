import { createHash } from 'node:crypto'
import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mapDriveOf, SHARE } from '../tests/mappedDriveFake'
import {
  cleanupManagedMediaStagingOnShutdown,
  executeManagedMediaCleanup,
  planManagedMediaCleanup
} from './managedMediaCleanup'
import { ensureManagedMediaDerivative } from './managedMediaDerivatives'
import { acquireManagedMediaGenerationLock } from './managedMediaGenerationLock'
import {
  loadManagedMediaReferenceSnapshot,
  persistManagedMediaReferenceSnapshot
} from './managedMediaReferenceSnapshotStore'
import { importManagedMediaFile, resolveManagedMediaReference } from './managedMediaStore'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const sidecar = vi.hoisted(() => ({ generate: vi.fn() }))
vi.mock('../api/canvasThumbnailSidecarAdapter', () => ({
  generateCanvasThumbnailsViaSidecar: sidecar.generate
}))

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
/** The 8 x 4 picture the fake sidecar writes. */
const OUTPUT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAYAAACzzX7wAAAAEklEQVR4nGNocFD4jw8z0F4BAFtVO+E2znzMAAAAAElFTkSuQmCC',
  'base64'
)

/** Answers as the real sidecar does on a mapped drive: every file by its verbatim share name. */
const mappedSidecar = async (request: {
  cacheRoot: string
  items: { id: string; path: string }[]
  thumbnail: { levels: number[] }
}) => {
  const named = async (file: string) =>
    `\\\\?\\UNC\\${(await nodeFs.promises.realpath(file)).slice(2)}`
  const [{ id, path: input }] = request.items
  const bytes = await fs.readFile(input)
  const output = path.join(request.cacheRoot, 'thumb', 'generated.png')
  await fs.mkdir(path.dirname(output), { recursive: true })
  await fs.writeFile(output, OUTPUT)
  const [cacheRoot, source, generated, entry] = await Promise.all(
    [request.cacheRoot, input, output, path.dirname(output)].map(named)
  )
  const src = `local-media://${generated.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`
  const image = { width: 8, height: 4, mimeType: 'image/png', sizeBytes: OUTPUT.length }
  const maxSide = request.thumbnail.levels[0]
  const file = { byteLength: bytes.length, sizeBytes: bytes.length, width: 8, height: 4 }
  const manifest = {
    schemaVersion: 1,
    id,
    cacheKey: 'thumb',
    canonicalPath: source,
    sourceSizeBytes: bytes.length,
    sourceIdentity: {
      kind: 'local-file',
      canonicalPath: source,
      sizeBytes: bytes.length,
      lastModifiedMs: 1,
      cacheKey: 'thumb',
      cacheRootDir: cacheRoot
    },
    source: { path: source, canonicalPath: source, ...file },
    hash: { algorithm: 'sha256', hex: createHash('sha256').update(bytes).digest('hex') },
    levels: [{ ...image, maxSide, filename: 'generated.png', path: generated, src }],
    thumbnail: { ...image, maxSide, path: generated, format: 'png' },
    manifestPath: `${entry}\\manifest.json`
  }
  return {
    ok: true,
    response: { ok: true, cacheRoot, results: [{ id, ok: true, manifest }] }
  }
}

describe.runIf(process.platform === 'win32')('managed media on a mapped drive', () => {
  let root: string
  let media: string
  let picture: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-media-mapped-')))
    media = path.join(root, 'chat-media')
    picture = path.join(root, 'pictures', 'a.png')
    await fs.mkdir(media)
    await fs.mkdir(path.dirname(picture))
    await fs.writeFile(picture, PNG)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  const importFile = (sourcePath: string, mediaRoot = media) =>
    importManagedMediaFile(
      {
        chatMediaRoot: mediaRoot,
        sourcePath,
        mimeType: 'image/png',
        originalFileName: 'a.png',
        provenance: { source: 'test' }
      },
      { authorizedRoot: mediaRoot }
    )

  /** `linked` in the returned path is a junction to another folder. */
  const mediaBehindLink = async (): Promise<string> => {
    await fs.mkdir(path.join(root, 'other', 'chat-media'), { recursive: true })
    await fs.symlink(path.join(root, 'other'), path.join(root, 'linked'), 'junction')
    return path.join(root, 'linked', 'chat-media')
  }

  it('imports a file and reads it back under the drive letter', async () => {
    mapDriveOf(root)
    const imported = await importFile(picture)
    expect(imported.absolutePath.startsWith(media)).toBe(true)
    const resolved = await resolveManagedMediaReference(media, imported.reference, {
      authorizedRoot: media
    })
    expect(resolved.absolutePath).toBe(imported.absolutePath)
  })

  it('still refuses a source or a chat-media root reached through a link', async () => {
    const linkedMedia = await mediaBehindLink()
    await fs.symlink(path.dirname(picture), path.join(root, 'pictures-link'), 'junction')
    mapDriveOf(root)
    await expect(importFile(path.join(root, 'pictures-link', 'a.png'))).rejects.toThrow(
      'Managed media source must be canonical'
    )
    await expect(importFile(picture, linkedMedia)).rejects.toThrow(
      'Authorized chat-media root must be an existing canonical directory'
    )
  })

  it('refuses a file of the store as a source, by drive letter or by share name', async () => {
    const inside = path.join(media, 'inside.png')
    await fs.writeFile(inside, PNG)
    const drive = path.parse(root).root
    // The share does not exist: lstat of a name on it has to answer as the drive does.
    const lstat = nodeFs.promises.lstat
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation(((file: string) =>
      lstat(file.replace(`${SHARE}\\`, drive))) as typeof nodeFs.promises.lstat)
    mapDriveOf(root)
    for (const source of [inside, `${SHARE}\\${inside.slice(drive.length)}`]) {
      await expect(importFile(source)).rejects.toThrow('cannot be a managed target')
    }
  })

  it('cleans up an orphan, and the staging folder at shutdown', async () => {
    mapDriveOf(root)
    const imported = await importFile(picture)
    const plan = await planManagedMediaCleanup({
      chatMediaRoot: media,
      referencedMediaIds: [],
      now: Date.now() + 365 * 24 * 60 * 60 * 1000
    })
    expect(plan.actions.map((action) => action.kind)).toContain('original-file')
    await executeManagedMediaCleanup(plan, { dryRun: false })
    await expect(fs.stat(imported.absolutePath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      cleanupManagedMediaStagingOnShutdown({ chatMediaRoot: media })
    ).resolves.toMatchObject({ skippedCount: 0 })
  })

  it('still refuses a cleanup root reached through a link', async () => {
    const linkedMedia = await mediaBehindLink()
    mapDriveOf(root)
    const refusal = 'Managed media cleanup root must be an existing canonical directory'
    await expect(
      planManagedMediaCleanup({ chatMediaRoot: linkedMedia, referencedMediaIds: [] })
    ).rejects.toThrow(refusal)
    await expect(
      cleanupManagedMediaStagingOnShutdown({ chatMediaRoot: linkedMedia })
    ).rejects.toThrow(refusal)
  })

  it('makes a derivative although the sidecar names every file by the share', async () => {
    sidecar.generate.mockImplementation(mappedSidecar)
    mapDriveOf(root)
    const { reference } = await importFile(picture)
    const made = await ensureManagedMediaDerivative({
      authorizedRoot: media,
      reference,
      maxEdge: 512,
      format: 'png'
    })
    expect(made).toMatchObject({ purpose: 'managed-media-derivative', width: 8, height: 4 })
  })

  it('still refuses derivatives of a store reached through a link', async () => {
    const linkedMedia = await mediaBehindLink()
    mapDriveOf(root)
    const { reference } = await importFile(picture)
    await expect(
      ensureManagedMediaDerivative({ authorizedRoot: linkedMedia, reference, maxEdge: 512 })
    ).rejects.toThrow('Authorized media root must be an existing canonical directory')
  })

  it('takes a generation lock, but not in a folder that only its real path shows as linked', async () => {
    const identity = path.join(media, 'identity')
    await fs.mkdir(identity)
    await fs.mkdir(path.join(root, 'other', 'identity'), { recursive: true })
    const linked = path.join(root, 'linked')
    await fs.symlink(path.join(root, 'other'), linked, 'junction')
    // Stands for a link lstat does not report, such as one a file server follows itself.
    const lstat = nodeFs.promises.lstat
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation(((file: string) =>
      file === linked ? nodeFs.promises.stat(file) : lstat(file)) as typeof nodeFs.promises.lstat)
    mapDriveOf(root)
    const lock = await acquireManagedMediaGenerationLock(identity, { waitTimeoutMs: 0 })
    await lock.release()
    await expect(
      acquireManagedMediaGenerationLock(path.join(linked, 'identity'), { waitTimeoutMs: 0 })
    ).rejects.toThrow('Unsafe managed media generation canonical directory')
  })

  it('keeps the reference snapshot, but not under a media root reached through a link', async () => {
    const linkedMedia = await mediaBehindLink()
    mapDriveOf(root)
    const snapshot = { complete: true as const, referencedMediaIds: ['a'.repeat(64)] }
    await persistManagedMediaReferenceSnapshot({ ...snapshot, chatMediaRoot: media })
    await expect(loadManagedMediaReferenceSnapshot(media)).resolves.toMatchObject({
      chatMediaRoot: media
    })
    await expect(
      persistManagedMediaReferenceSnapshot({ ...snapshot, chatMediaRoot: linkedMedia })
    ).rejects.toThrow('Chat media root must be a canonical directory')
  })
})
