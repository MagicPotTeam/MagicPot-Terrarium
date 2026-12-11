import { vol } from 'memfs'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasThumbnailManifest } from '@shared/api/svcCanvasThumbnail'
import type { CanvasThumbnailSidecarBatchThumbnailRequest } from './canvasThumbnailSidecarAdapter'
import {
  CanvasThumbnailSvcImpl,
  type CanvasThumbnailSvcImplOptions
} from './svcCanvasThumbnailImpl'
import {
  authorizeScopedLocalMediaPath,
  clearScopedLocalMediaPathsForTest
} from '../localMediaAccess'

const electronMock = vi.hoisted(() => ({
  userDataRoot: '',
  isPackaged: false,
  createThumbnailFromPath: vi.fn(),
  createFromPath: vi.fn(),
  decodeRegion: vi.fn()
}))

vi.mock('./canvasNativeRegion', () => ({ decodeCanvasNativeRegion: electronMock.decodeRegion }))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electronMock.isPackaged
    },
    getPath: vi.fn((name: string) => {
      if (name === 'temp') return path.join(electronMock.userDataRoot, 'temp')
      if (name !== 'userData') {
        throw new Error(`Unexpected app path request: ${name}`)
      }
      return electronMock.userDataRoot
    })
  },
  nativeImage: {
    createThumbnailFromPath: electronMock.createThumbnailFromPath,
    createFromPath: electronMock.createFromPath
  }
}))

function getDesktopTrashRoot(): string {
  if (process.env.MAGICPOT_TEST_TRASH_ROOT) {
    return process.env.MAGICPOT_TEST_TRASH_ROOT
  }

  return path.join(process.cwd(), '.magicpot-trash', 'cache-ipc-worker')
}

function normalizeIdentityPath(canonicalPath: string): string {
  return canonicalPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^([A-Z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`)
}

function fnv1a32(value: string, seed: number): string {
  let hash = seed >>> 0
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function buildCacheKey(input: {
  canonicalPath: string
  sizeBytes: number
  lastModifiedMs: number
}): string {
  const identity = [
    normalizeIdentityPath(input.canonicalPath),
    Math.max(0, Math.floor(input.sizeBytes)),
    Math.max(0, Math.floor(input.lastModifiedMs))
  ].join('\n')
  return `thumb-${fnv1a32(identity, 0x811c9dc5)}${fnv1a32(identity, 0x9e3779b9)}`
}

function createManifest({
  sourcePath,
  src = 'renderer-supplied-src'
}: {
  sourcePath: string
  src?: string
}): CanvasThumbnailManifest {
  const canonicalPath = path.resolve(fs.realpathSync.native(sourcePath))
  const stats = fs.statSync(canonicalPath)
  const sourceSizeBytes = Math.floor(stats.size)
  const sourceLastModifiedMs = Math.floor(stats.mtimeMs)
  const cacheKey = buildCacheKey({
    canonicalPath,
    sizeBytes: sourceSizeBytes,
    lastModifiedMs: sourceLastModifiedMs
  })
  return {
    version: 1,
    cacheKey,
    canonicalPath: normalizeIdentityPath(canonicalPath),
    sourceSizeBytes,
    sourceLastModifiedMs,
    createdAt: '2026-05-02T00:00:00.000Z',
    updatedAt: '2026-05-02T00:00:01.000Z',
    levels: [
      {
        maxSide: 128,
        filename: 'thumb-128.webp',
        src,
        mimeType: 'image/webp',
        width: 128,
        height: 64,
        sizeBytes: 4
      },
      {
        maxSide: 256,
        filename: 'thumb-256.png',
        src,
        mimeType: 'image/png',
        width: 256,
        height: 128,
        sizeBytes: 4
      }
    ]
  }
}

describe('CanvasThumbnailSvcImpl', () => {
  let testRoot: string
  let service: CanvasThumbnailSvcImpl

  beforeEach(() => {
    vol.reset()
    testRoot = path.join(getDesktopTrashRoot(), `${Date.now()}-${process.pid}-${Math.random()}`)
    electronMock.userDataRoot = path.join(testRoot, 'userData')
    fs.mkdirSync(testRoot, { recursive: true })
    service = new CanvasThumbnailSvcImpl()
    electronMock.createThumbnailFromPath.mockReset()
    electronMock.createFromPath.mockReset()
    electronMock.decodeRegion.mockReset()
  })

  afterEach(() => {
    electronMock.isPackaged = false
    clearScopedLocalMediaPathsForTest()
    fs.rmSync(testRoot, { recursive: true, force: true })
    vol.reset()
  })

  /** A file the user dropped on the board: main holds its scoped grant. */
  async function createSourceFile(filename = 'source.png'): Promise<string> {
    const sourcePath = path.join(testRoot, filename)
    await fsp.writeFile(sourcePath, Buffer.from([1, 2, 3, 4]))
    const mtime = new Date('2026-05-02T00:00:00.000Z')
    await fsp.utimes(sourcePath, mtime, mtime)
    expect(authorizeScopedLocalMediaPath(sourcePath)).toBe(true)
    return sourcePath
  }

  function createServiceWithSidecar(
    generateViaSidecar: CanvasThumbnailSvcImplOptions['generateViaSidecar']
  ): CanvasThumbnailSvcImpl {
    return new CanvasThumbnailSvcImpl({ generateViaSidecar })
  }

  function createSidecarManifest(manifest: CanvasThumbnailManifest, cacheRoot: string) {
    const entryDir = path.join(cacheRoot, manifest.cacheKey)
    const thumbnail = manifest.levels[manifest.levels.length - 1]
    return {
      schemaVersion: 1,
      version: 1,
      id: manifest.cacheKey,
      cacheKey: manifest.cacheKey,
      canonicalPath: manifest.canonicalPath,
      sourceSizeBytes: manifest.sourceSizeBytes,
      sourceLastModifiedMs: manifest.sourceLastModifiedMs,
      sourceWidth: 256,
      sourceHeight: 128,
      sourceIdentity: {
        kind: 'local-file' as const,
        canonicalPath: manifest.canonicalPath,
        sizeBytes: manifest.sourceSizeBytes,
        lastModifiedMs: manifest.sourceLastModifiedMs,
        cacheKey: manifest.cacheKey,
        cacheRootDir: cacheRoot
      },
      source: {
        path: manifest.canonicalPath,
        canonicalPath: manifest.canonicalPath,
        byteLength: manifest.sourceSizeBytes,
        sizeBytes: manifest.sourceSizeBytes,
        lastModifiedMs: manifest.sourceLastModifiedMs,
        width: 256,
        height: 128,
        colorType: 'Rgba8',
        format: 'png'
      },
      hash: { algorithm: 'sha256' as const, hex: 'abc123' },
      levels: manifest.levels.map((level) => ({
        maxSide: level.maxSide,
        width: level.width,
        height: level.height,
        filename: level.filename,
        path: path.join(entryDir, level.filename),
        src: 'local-media://sidecar-src-is-not-trusted-by-main',
        mimeType: level.mimeType,
        sizeBytes: level.sizeBytes
      })),
      thumbnail: {
        maxSide: thumbnail.maxSide,
        path: path.join(entryDir, thumbnail.filename),
        width: thumbnail.width,
        height: thumbnail.height,
        filename: thumbnail.filename,
        mimeType: thumbnail.mimeType,
        sizeBytes: thumbnail.sizeBytes,
        format: thumbnail.mimeType === 'image/webp' ? ('webp' as const) : ('png' as const)
      },
      manifestPath: path.join(entryDir, 'manifest.json'),
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt
    }
  }

  async function writeManifestSet(
    manifest: CanvasThumbnailManifest,
    cacheRootDir?: string
  ): Promise<Awaited<ReturnType<CanvasThumbnailSvcImpl['writeThumbnailSet']>>> {
    return service.writeThumbnailSet({
      cacheKey: manifest.cacheKey,
      ...(cacheRootDir ? { cacheRootDir } : {}),
      manifest,
      files: [
        {
          filename: 'thumb-128.webp',
          data: new Uint8Array([1, 2, 3, 4])
        },
        {
          filename: 'thumb-256.png',
          data: new Uint8Array([5, 6, 7, 8])
        }
      ]
    })
  }

  it('returns canonical source metadata for existing and missing files', async () => {
    const sourcePath = await createSourceFile()
    const stats = fs.statSync(sourcePath)

    const metadata = await service.getSourceFileMetadata({ fullPath: sourcePath })

    expect(metadata.exists).toBe(true)
    expect(metadata.canonicalPath).toBe(path.resolve(fs.realpathSync.native(sourcePath)))
    expect(metadata.sizeBytes).toBe(4)
    expect(metadata.lastModifiedMs).toBe(stats.mtimeMs)

    const missingPath = path.join(testRoot, 'missing.png')
    const missing = await service.getSourceFileMetadata({ fullPath: missingPath })
    expect(missing).toMatchObject({
      exists: false,
      canonicalPath: path.resolve(missingPath),
      sizeBytes: 0,
      lastModifiedMs: 0
    })
  })

  it('allows the default app userData cache root', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    const response = await writeManifestSet(manifest)

    const cacheRoot = path.join(electronMock.userDataRoot, 'project-canvas-thumbnail-cache')
    const manifestPath = path.join(cacheRoot, manifest.cacheKey, 'manifest.json')
    expect(fs.existsSync(manifestPath)).toBe(true)
    expect(response.manifest.cacheKey).toBe(manifest.cacheKey)
    expect(response.manifest.canonicalPath).toBe(manifest.canonicalPath)
    expect(response.manifest.levels.every((level) => level.src.startsWith('local-media:'))).toBe(
      true
    )

    const read = await service.readThumbnailManifest({ cacheKey: manifest.cacheKey })
    expect(read.manifest?.cacheKey).toBe(manifest.cacheKey)
    expect(read.manifest?.levels.map((file) => file.filename)).toEqual([
      'thumb-128.webp',
      'thumb-256.png'
    ])
    expect(read.manifest?.levels.every((level) => level.src.startsWith('local-media:'))).toBe(true)
  })

  it('rejects unsafe arbitrary explicit cache roots outside allowed test roots', async () => {
    const unsafeRoot = path.join(os.tmpdir(), 'not-a-magicpot-thumbnail-cache')

    await expect(service.getThumbnailCacheRoot({ cacheRootDir: unsafeRoot })).rejects.toThrow(
      /Unsafe canvas thumbnail cache root/
    )
    expect(fs.existsSync(unsafeRoot)).toBe(false)
  })

  it('allows an explicit app-owned project canvas cache root under userData', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    const cacheRoot = path.join(
      electronMock.userDataRoot,
      'renderer-state',
      'project-canvas',
      '.canvas-id__canvas-id',
      '.cache',
      'canvas-thumbnails'
    )

    await writeManifestSet(manifest, cacheRoot)
    expect(fs.existsSync(path.join(cacheRoot, manifest.cacheKey, 'manifest.json'))).toBe(true)

    const read = await service.readThumbnailManifest({
      cacheRootDir: cacheRoot,
      cacheKey: manifest.cacheKey
    })
    expect(read.manifest?.cacheKey).toBe(manifest.cacheKey)
  })

  it('allows an explicit cache root under the repo test trash root', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    const cacheRoot = path.join(getDesktopTrashRoot(), 'thumbnail-cache-artifacts')

    const rootResponse = await service.getThumbnailCacheRoot({ cacheRootDir: cacheRoot })
    expect(path.normalize(rootResponse.cacheRoot)).toBe(
      path.normalize(fs.realpathSync.native(cacheRoot))
    )

    await writeManifestSet(manifest, cacheRoot)
    const read = await service.readThumbnailManifest({
      cacheRootDir: cacheRoot,
      cacheKey: manifest.cacheKey
    })
    expect(read.manifest?.cacheKey).toBe(manifest.cacheKey)
  })

  it('takes no cache root from the working folder of a packaged app', async () => {
    // A packaged app is started from anywhere (on macOS from /, so /tmp would count).
    const cwdRoot = path.join(process.cwd(), 'tmp', `thumbnail-cache-${Math.random()}`)
    try {
      electronMock.isPackaged = true
      await expect(service.getThumbnailCacheRoot({ cacheRootDir: cwdRoot })).rejects.toThrow(
        /Unsafe canvas thumbnail cache root/
      )
      await expect(
        service.readThumbnailManifest({ cacheKey: 'thumb-0123456789abcdef', cacheRootDir: cwdRoot })
      ).rejects.toThrow(/Unsafe canvas thumbnail cache root/)
      expect(fs.existsSync(cwdRoot)).toBe(false)
      // A development build keeps the repository's test folders.
      electronMock.isPackaged = false
      const { cacheRoot } = await service.getThumbnailCacheRoot({ cacheRootDir: cwdRoot })
      expect(cacheRoot).toBe(fs.realpathSync.native(cwdRoot))
    } finally {
      fs.rmSync(cwdRoot, { recursive: true, force: true })
    }
  })

  it('allows an explicit magicpot temp cache root', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    const cacheRoot = path.join(os.tmpdir(), 'magicpot-canvas-thumbnail-vitest', 'cache')

    await writeManifestSet(manifest, cacheRoot)
    expect(fs.existsSync(path.join(cacheRoot, manifest.cacheKey, 'manifest.json'))).toBe(true)
  })

  it('refuses a cache root spelled outside the app bases even when it links inside them', async () => {
    // The requested spelling is checked before it is canonicalized (a board file can carry it).
    const inside = path.join(electronMock.userDataRoot, 'project-canvas-thumbnail-cache')
    await fsp.mkdir(inside, { recursive: true })
    // Outside the app's data, the repo test folders and the magicpot temp folders.
    const link = path.join(os.tmpdir(), `elsewhere-link-to-cache-${process.pid}`)
    await fsp.mkdir(os.tmpdir(), { recursive: true })
    fs.symlinkSync(inside, link, 'dir')

    await expect(service.getThumbnailCacheRoot({ cacheRootDir: link })).rejects.toThrow(
      /Unsafe canvas thumbnail cache root/
    )
    await expect(
      service.readThumbnailManifest({ cacheKey: 'thumb-0123456789abcdef', cacheRootDir: link })
    ).rejects.toThrow(/Unsafe canvas thumbnail cache root/)
    fs.unlinkSync(link)
  })

  it('tells nothing about and decodes nothing of a file the user did not grant', async () => {
    // Outside every application root, never dropped or picked (a board file can name it).
    const secretPath = path.join(testRoot, 'secret.png')
    await fsp.writeFile(secretPath, Buffer.from([1, 2, 3, 4, 5, 6]))
    const generateViaSidecar = vi.fn()
    const guarded = createServiceWithSidecar(generateViaSidecar)

    for (const fullPath of [secretPath, path.join(testRoot, 'missing.png')]) {
      await expect(guarded.getSourceFileMetadata({ fullPath })).resolves.toEqual({
        exists: false,
        canonicalPath: path.resolve(fullPath),
        sizeBytes: 0,
        lastModifiedMs: 0
      })
    }
    await expect(
      guarded.createNativeThumbnail({ fullPath: secretPath, maxSide: 128 })
    ).rejects.toThrow()
    await expect(guarded.generateThumbnailSet({ fullPath: secretPath })).resolves.toMatchObject({
      manifest: null,
      status: 'failed'
    })
    expect(electronMock.createThumbnailFromPath).not.toHaveBeenCalled()
    expect(generateViaSidecar).not.toHaveBeenCalled()

    // A manifest naming it (written by the renderer) is refused before its file is looked at.
    const granted = await createSourceFile()
    const manifest = createManifest({ sourcePath: granted })
    await expect(
      writeManifestSet({ ...manifest, canonicalPath: secretPath.replace(/\\/g, '/') })
    ).rejects.toThrow(/not authorized/)
  })

  it('reads an application-owned source without a grant', async () => {
    const managedPath = path.join(electronMock.userDataRoot, '.chat_media', 'managed.png')
    await fsp.mkdir(path.dirname(managedPath), { recursive: true })
    await fsp.writeFile(managedPath, Buffer.from([1, 2, 3]))

    await expect(service.getSourceFileMetadata({ fullPath: managedPath })).resolves.toMatchObject({
      exists: true,
      canonicalPath: path.resolve(fs.realpathSync.native(managedPath)),
      sizeBytes: 3
    })
  })

  it('never looks at the app data outside its media folders, nor decodes it', async () => {
    const userData = electronMock.userDataRoot
    const secrets = [
      path.join(userData, 'config.json'),
      path.join(userData, 'local-media-grants.json'),
      path.join(userData, 'customSkills', 'cat', 'cat.png'),
      path.join(userData, 'Local Storage', 'leveldb', '000003.png')
    ]
    for (const secret of secrets) {
      await fsp.mkdir(path.dirname(secret), { recursive: true })
      await fsp.writeFile(secret, Buffer.from([1, 2, 3]))
      await expect(service.getSourceFileMetadata({ fullPath: secret })).resolves.toMatchObject({
        exists: false
      })
      await expect(
        service.createNativeRegion({ fullPath: secret, x: 0, y: 0, width: 1, height: 1 })
      ).rejects.toThrow(/not authorized/)
    }
    expect(electronMock.createFromPath).not.toHaveBeenCalledWith(expect.stringContaining('config'))
  })

  it('drops the cached thumbnails of a board item whose grant was evicted', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    await writeManifestSet(manifest)
    await expect(
      service.readThumbnailManifest({ cacheKey: manifest.cacheKey })
    ).resolves.toMatchObject({ manifest: { cacheKey: manifest.cacheKey } })

    // More than 1000 newer grants push it out: the board cannot display it, and main neither
    // looks at it nor makes thumbnails of it.
    clearScopedLocalMediaPathsForTest()
    await expect(service.readThumbnailManifest({ cacheKey: manifest.cacheKey })).resolves.toEqual({
      manifest: null
    })
    await expect(service.getSourceFileMetadata({ fullPath: sourcePath })).resolves.toMatchObject({
      exists: false
    })
  })

  it('rejects cache entries that resolve outside the authorized cache root through symlinks', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    const cacheRoot = path.join(getDesktopTrashRoot(), 'thumbnail-cache-symlink-root')
    const escapedEntryRoot = path.join(getDesktopTrashRoot(), 'thumbnail-cache-symlink-escaped')
    await fsp.mkdir(cacheRoot, { recursive: true })
    await fsp.mkdir(escapedEntryRoot, { recursive: true })
    fs.symlinkSync(escapedEntryRoot, path.join(cacheRoot, manifest.cacheKey), 'dir')

    await expect(writeManifestSet(manifest, cacheRoot)).rejects.toThrow(/cache path escaped root/)
    expect(fs.existsSync(path.join(escapedEntryRoot, 'manifest.json'))).toBe(false)
  })

  it('rejects unsafe cache keys, cache filenames, and unreferenced thumbnail writes', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })

    await expect(
      service.readThumbnailManifest({ cacheKey: '../outside-cache-root' })
    ).rejects.toThrow(/Invalid canvas thumbnail cache key/)

    await expect(
      service.writeThumbnailSet({
        cacheKey: manifest.cacheKey,
        manifest: {
          ...manifest,
          levels: [{ ...manifest.levels[0], filename: '../escape.png' }]
        },
        files: [
          {
            filename: '../escape.png',
            data: new Uint8Array([1])
          }
        ]
      })
    ).rejects.toThrow(/Invalid canvas thumbnail filename/)

    await expect(
      service.writeThumbnailSet({
        cacheKey: manifest.cacheKey,
        manifest,
        files: [
          {
            filename: 'other.png',
            data: new Uint8Array([1])
          }
        ]
      })
    ).rejects.toThrow(/not referenced by manifest/)
  })

  it('strips renderer src values before persisting and returns normalized local-media src values', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath, src: 'https://renderer.invalid/thumbnail.webp' })

    const response = await writeManifestSet(manifest)
    expect(response.manifest.levels.every((level) => level.src.startsWith('local-media:'))).toBe(
      true
    )
    expect(response.manifest.levels.some((level) => level.src.includes('renderer.invalid'))).toBe(
      false
    )

    const persisted = JSON.parse(
      fs.readFileSync(
        path.join(
          electronMock.userDataRoot,
          'project-canvas-thumbnail-cache',
          manifest.cacheKey,
          'manifest.json'
        ),
        'utf8'
      )
    ) as CanvasThumbnailManifest
    expect(persisted.levels.map((level) => level.src)).toEqual(['', ''])
  })

  it('rejects missing files referenced by the manifest', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })

    await expect(
      service.writeThumbnailSet({
        cacheKey: manifest.cacheKey,
        manifest,
        files: [
          {
            filename: 'thumb-128.webp',
            data: new Uint8Array([1, 2, 3, 4])
          }
        ]
      })
    ).rejects.toThrow(/Missing canvas thumbnail file/)
  })

  it('rejects manifests whose source identity does not match the source file', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })

    await expect(
      writeManifestSet({
        ...manifest,
        sourceSizeBytes: manifest.sourceSizeBytes + 1
      })
    ).rejects.toThrow(/source identity does not match/)

    await expect(
      writeManifestSet({
        ...manifest,
        cacheKey: 'thumb-0123456789abcdef'
      })
    ).rejects.toThrow(/cache key does not match/)
  })

  it('returns null for stale or incomplete manifests on read', async () => {
    const sourcePath = await createSourceFile()
    const manifest = createManifest({ sourcePath })
    await writeManifestSet(manifest)

    const entryDir = path.join(
      electronMock.userDataRoot,
      'project-canvas-thumbnail-cache',
      manifest.cacheKey
    )
    await fsp.writeFile(
      path.join(entryDir, 'manifest.json'),
      JSON.stringify({ ...manifest, sourceSizeBytes: manifest.sourceSizeBytes + 1 })
    )
    await expect(service.readThumbnailManifest({ cacheKey: manifest.cacheKey })).resolves.toEqual({
      manifest: null
    })

    await writeManifestSet(manifest)
    await fsp.rm(path.join(entryDir, 'thumb-256.png'))
    await expect(service.readThumbnailManifest({ cacheKey: manifest.cacheKey })).resolves.toEqual({
      manifest: null
    })
  })

  it('generates a sidecar thumbnail set through the authorized cache root and returns normalized local-media manifest', async () => {
    const sourcePath = await createSourceFile('sidecar-source.png')
    const manifest = createManifest({ sourcePath })
    const cacheRoot = path.join(getDesktopTrashRoot(), 'sidecar-generate-cache')
    const sidecarCalls: CanvasThumbnailSidecarBatchThumbnailRequest[] = []
    const serviceWithSidecar = createServiceWithSidecar(async (request) => {
      sidecarCalls.push(request)
      const entryDir = path.join(request.cacheRoot, manifest.cacheKey)
      await fsp.mkdir(entryDir, { recursive: true })
      for (const level of manifest.levels) {
        await fsp.writeFile(path.join(entryDir, level.filename), Buffer.from([1, 2, 3, 4]))
      }
      await fsp.writeFile(
        path.join(entryDir, 'manifest.json'),
        JSON.stringify(createSidecarManifest(manifest, request.cacheRoot), null, 2),
        'utf8'
      )
      return {
        ok: true,
        response: {
          ok: true,
          cacheRoot: fs.realpathSync.native(request.cacheRoot),
          results: [
            {
              id: manifest.cacheKey,
              ok: true,
              manifest: createSidecarManifest(manifest, request.cacheRoot)
            }
          ]
        },
        binaryPath: 'sidecar.exe',
        args: [],
        stderr: '',
        stderrTruncated: false
      }
    })

    const response = await serviceWithSidecar.generateThumbnailSet({
      fullPath: sourcePath,
      cacheRootDir: cacheRoot,
      levels: [256, 128, 128],
      format: 'image/webp',
      maxConcurrency: 3,
      maxDecodedPixels: 123456,
      timeoutMs: 2500
    })

    expect(sidecarCalls).toHaveLength(1)
    expect(sidecarCalls[0]).toMatchObject({
      cacheRoot: fs.realpathSync.native(cacheRoot),
      items: [{ id: manifest.cacheKey, path: path.resolve(fs.realpathSync.native(sourcePath)) }],
      thumbnail: { levels: [128, 256], format: 'webp', allowUpscale: false },
      maxConcurrency: 3,
      maxDecodedPixels: 123456,
      hash: 'sha256'
    })
    expect(response.status).toBe('generated')
    expect(response.sidecar).toEqual({ used: true, fallback: false })
    expect(response.manifest?.cacheKey).toBe(manifest.cacheKey)
    expect(response.manifest?.levels.map((level) => level.filename)).toEqual([
      'thumb-128.webp',
      'thumb-256.png'
    ])
    expect(response.manifest?.levels.every((level) => level.src.startsWith('local-media:'))).toBe(
      true
    )
    expect(response.manifest?.levels.some((level) => level.src.includes('sidecar-src'))).toBe(false)
  })

  it('rejects sidecar-generated manifests that omit requested thumbnail levels', async () => {
    const sourcePath = await createSourceFile('sidecar-missing-level.png')
    const manifest = createManifest({ sourcePath })
    const cacheRoot = path.join(getDesktopTrashRoot(), 'sidecar-missing-level-cache')
    const manifestMissingRequestedLevel: CanvasThumbnailManifest = {
      ...manifest,
      levels: manifest.levels.filter((level) => level.maxSide !== 256)
    }
    const serviceWithSidecar = createServiceWithSidecar(async (request) => {
      const entryDir = path.join(request.cacheRoot, manifest.cacheKey)
      await fsp.mkdir(entryDir, { recursive: true })
      for (const level of manifestMissingRequestedLevel.levels) {
        await fsp.writeFile(path.join(entryDir, level.filename), Buffer.from([1, 2, 3, 4]))
      }
      await fsp.writeFile(
        path.join(entryDir, 'manifest.json'),
        JSON.stringify(
          createSidecarManifest(manifestMissingRequestedLevel, request.cacheRoot),
          null,
          2
        ),
        'utf8'
      )
      return {
        ok: true,
        response: {
          ok: true,
          cacheRoot: fs.realpathSync.native(request.cacheRoot),
          results: [
            {
              id: manifest.cacheKey,
              ok: true,
              manifest: createSidecarManifest(manifestMissingRequestedLevel, request.cacheRoot)
            }
          ]
        },
        binaryPath: 'sidecar.exe',
        args: [],
        stderr: '',
        stderrTruncated: false
      }
    })

    const response = await serviceWithSidecar.generateThumbnailSet({
      fullPath: sourcePath,
      cacheRootDir: cacheRoot,
      levels: [128, 256]
    })

    expect(response).toMatchObject({
      manifest: null,
      status: 'failed',
      error: 'Canvas thumbnail sidecar output did not include all requested levels.',
      sidecar: { used: true, fallback: false }
    })
  })

  it('returns a safe fallback when the sidecar is disabled or unavailable', async () => {
    const sourcePath = await createSourceFile('sidecar-disabled.png')
    const serviceWithSidecar = createServiceWithSidecar(async () => ({
      ok: false,
      fallback: true,
      reason: 'feature-disabled',
      message: 'disabled'
    }))

    const response = await serviceWithSidecar.generateThumbnailSet({ fullPath: sourcePath })

    expect(response).toMatchObject({
      manifest: null,
      status: 'fallback',
      error: 'disabled',
      sidecar: {
        used: false,
        fallback: true,
        reason: 'feature-disabled',
        message: 'disabled'
      }
    })
  })

  it.each(['png', 'jpg'])(
    'routes large %s regions through the asynchronous decoder, never nativeImage',
    async (extension) => {
      const sourcePath = await createSourceFile()
      const authorizedSourcePath = path.join(
        electronMock.userDataRoot,
        '.chat_media',
        `source.${extension}`
      )
      fs.mkdirSync(path.dirname(authorizedSourcePath), { recursive: true })
      fs.copyFileSync(sourcePath, authorizedSourcePath)
      fs.truncateSync(authorizedSourcePath, 64 * 1024 * 1024)
      const png = Buffer.from([1, 2, 3, 4])
      electronMock.decodeRegion.mockResolvedValue({
        data: new Uint8Array(png),
        sourceWidth: 640,
        sourceHeight: 480
      })

      const response = await service.createNativeRegion({
        fullPath: authorizedSourcePath,
        x: 4,
        y: 8,
        width: 64,
        height: 32,
        outputWidth: 32,
        outputHeight: 16,
        maxOutputPixels: 4096,
        maxOutputBytes: 1024
      })

      expect(electronMock.createFromPath).not.toHaveBeenCalled()
      expect(electronMock.decodeRegion).toHaveBeenCalledWith(
        path.resolve(fs.realpathSync.native(authorizedSourcePath)),
        path.resolve(authorizedSourcePath),
        {
          x: 4,
          y: 8,
          width: 64,
          height: 32,
          outputWidth: 32,
          outputHeight: 16,
          maxOutputBytes: 1024
        }
      )
      expect(response).toMatchObject({
        sourceWidth: 640,
        sourceHeight: 480,
        x: 4,
        y: 8,
        width: 64,
        height: 32,
        outputWidth: 32,
        outputHeight: 16,
        mimeType: 'image/png'
      })
      expect(Array.from(response.data)).toEqual([1, 2, 3, 4])
    }
  )

  it.each(['bmp', 'png'])(
    'keeps the native BMP decoder even with a .%s extension',
    async (extension) => {
      const fullPath = path.join(electronMock.userDataRoot, '.chat_media', `source.${extension}`)
      fs.mkdirSync(path.dirname(fullPath), { recursive: true })
      fs.writeFileSync(fullPath, 'BM fixture')
      electronMock.createFromPath.mockReturnValue({
        isEmpty: () => false,
        getSize: () => ({ width: 2, height: 2 }),
        crop: () => ({ toPNG: () => Buffer.from([1]) })
      })
      await expect(
        service.createNativeRegion({ fullPath, x: 0, y: 0, width: 1, height: 1 })
      ).resolves.toMatchObject({ mimeType: 'image/png' })
      expect(electronMock.createFromPath).toHaveBeenCalledOnce()
      expect(electronMock.decodeRegion).not.toHaveBeenCalled()
    }
  )

  it('rejects native regions above the output pixel budget', async () => {
    const sourcePath = await createSourceFile()
    const authorizedSourcePath = path.join(
      electronMock.userDataRoot,
      '.chat_media',
      'budget-source.png'
    )
    fs.mkdirSync(path.dirname(authorizedSourcePath), { recursive: true })
    fs.copyFileSync(sourcePath, authorizedSourcePath)
    const callsBefore = electronMock.createFromPath.mock.calls.length
    await expect(
      service.createNativeRegion({
        fullPath: authorizedSourcePath,
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        maxOutputPixels: 99
      })
    ).rejects.toThrow('pixel budget')
    expect(electronMock.createFromPath.mock.calls.length).toBe(callsBefore)
  })

  it('rejects non-finite native region dimensions before decoding', async () => {
    const sourcePath = await createSourceFile('invalid-region.png')
    const authorizedSourcePath = path.join(
      electronMock.userDataRoot,
      '.chat_media',
      'invalid-region.png'
    )
    fs.mkdirSync(path.dirname(authorizedSourcePath), { recursive: true })
    fs.copyFileSync(sourcePath, authorizedSourcePath)
    const callsBefore = electronMock.createFromPath.mock.calls.length

    await expect(
      service.createNativeRegion({
        fullPath: authorizedSourcePath,
        x: Number.NaN,
        y: 0,
        width: 32,
        height: 32,
        maxOutputPixels: 4096,
        maxOutputBytes: 1024
      })
    ).rejects.toThrow(/x must be a finite/)
    expect(electronMock.createFromPath.mock.calls.length).toBe(callsBefore)
  })

  it('rejects native sources above the source byte budget before decoding', async () => {
    const sourcePath = await createSourceFile('oversized-region.png')
    const authorizedSourcePath = path.join(
      electronMock.userDataRoot,
      '.chat_media',
      'oversized-region.png'
    )
    fs.mkdirSync(path.dirname(authorizedSourcePath), { recursive: true })
    fs.copyFileSync(sourcePath, authorizedSourcePath)
    const originalSize = fs.statSync(authorizedSourcePath).size
    fs.truncateSync(authorizedSourcePath, 512 * 1024 * 1024 + 1)
    const callsBefore = electronMock.createFromPath.mock.calls.length

    await expect(
      service.createNativeRegion({
        fullPath: authorizedSourcePath,
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        maxOutputPixels: 4096,
        maxOutputBytes: 1024
      })
    ).rejects.toThrow(/source exceeds the byte budget/)
    expect(electronMock.createFromPath.mock.calls.length).toBe(callsBefore)
    fs.truncateSync(authorizedSourcePath, originalSize)
  })

  it('creates native PNG thumbnails with Electron nativeImage fallback', async () => {
    const sourcePath = await createSourceFile()

    electronMock.createThumbnailFromPath.mockResolvedValue({
      getSize: () => ({ width: 128, height: 96 }),
      isEmpty: () => false,
      toPNG: () => Buffer.from([9, 8, 7])
    })

    const response = await service.createNativeThumbnail({
      fullPath: sourcePath,
      maxSide: 128
    })

    expect(electronMock.createThumbnailFromPath).toHaveBeenCalledWith(
      path.resolve(fs.realpathSync.native(sourcePath)),
      {
        width: 128,
        height: 128
      }
    )
    expect(response.mimeType).toBe('image/png')
    expect(response.width).toBe(128)
    expect(response.height).toBe(96)
    expect(Array.from(response.data)).toEqual([9, 8, 7])
  })

  it('hands the OS thumbnailer only the image types a board shows', async () => {
    electronMock.createThumbnailFromPath.mockResolvedValue({
      getSize: () => ({ width: 64, height: 64 }),
      isEmpty: () => false,
      toPNG: () => Buffer.from([1])
    })
    for (const filename of [
      'shortcut.lnk',
      'site.url',
      'Pictures.library-ms',
      'drawing.svg',
      'notes.txt'
    ]) {
      const sourcePath = await createSourceFile(filename)
      await expect(
        service.createNativeThumbnail({ fullPath: sourcePath, maxSide: 64 })
      ).rejects.toThrow(/only of image files/)
    }
    // A link named like an image that points at another type.
    const target = await createSourceFile('target.lnk')
    const link = path.join(testRoot, 'photo.png')
    fs.symlinkSync(target, link)
    expect(authorizeScopedLocalMediaPath(link)).toBe(true)
    await expect(service.createNativeThumbnail({ fullPath: link, maxSide: 64 })).rejects.toThrow(
      /only of image files/
    )
    expect(electronMock.createThumbnailFromPath).not.toHaveBeenCalled()

    const photo = await createSourceFile('Photo.JPG')
    await expect(
      service.createNativeThumbnail({ fullPath: photo, maxSide: 64 })
    ).resolves.toMatchObject({
      width: 64,
      mimeType: 'image/png'
    })
  })
})
