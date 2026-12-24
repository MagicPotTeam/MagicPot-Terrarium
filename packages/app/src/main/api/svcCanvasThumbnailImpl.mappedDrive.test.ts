import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_IMPORT_SOURCE_GUARD } from '../llmProxy/managedMediaStore'
import {
  authorizeScopedLocalMediaDirectory,
  clearScopedLocalMediaPathsForTest
} from '../localMediaAccess'
import { perImageLocalPathBreaker } from '../rendererLocalPathAccess'
import { mapDriveOf, SHARE } from '../tests/mappedDriveFake'
import { CanvasThumbnailSvcImpl } from './svcCanvasThumbnailImpl'

vi.unmock('node:fs')
// The service imports node:fs/promises as a namespace: hand it calls that look the function up
// when they run, so that what the mapped drive answers reaches them.
vi.mock('node:fs/promises', async () => {
  const { promises } = await vi.importActual<typeof import('node:fs')>('node:fs')
  const live = { ...promises } as Record<string, unknown>
  for (const name of ['realpath', 'stat', 'lstat'] as const) {
    live[name] = (...args: unknown[]) => (promises[name] as (...all: unknown[]) => unknown)(...args)
  }
  return { ...live, default: live }
})

const app = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => app.userData },
  nativeImage: {}
}))
vi.mock('./canvasNativeRegion', () => ({ decodeCanvasNativeRegion: vi.fn() }))

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const LEVEL = {
  maxSide: 128,
  filename: 'thumb-128.png',
  src: '', // the service writes its own
  width: 1,
  height: 1,
  sizeBytes: PNG.length,
  mimeType: 'image/png' as const
}

const shareNameOf = (file: string): string =>
  `${SHARE}\\${file.slice(path.parse(file).root.length)}`

/** The key a set is stored under, computed as its maker does: from path, size and time. */
function cacheKeyOf(canonicalPath: string, sizeBytes: number, lastModifiedMs: number): string {
  const identity = [
    canonicalPath.replace(/\\/g, '/').replace(/^([A-Z]):/, (_, drive) => `${drive.toLowerCase()}:`),
    sizeBytes,
    lastModifiedMs
  ].join('\n')
  const hash = (seed: number): string => {
    let value = seed >>> 0
    for (let index = 0; index < identity.length; index += 1) {
      value = Math.imul(value ^ identity.charCodeAt(index), 0x01000193) >>> 0
    }
    return value.toString(16).padStart(8, '0')
  }
  return `thumb-${hash(0x811c9dc5)}${hash(0x9e3779b9)}`
}

describe.runIf(process.platform === 'win32')('canvas thumbnails on a mapped drive', () => {
  let root: string
  let picture: string
  let cacheRootDir: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-thumb-mapped-')))
    app.userData = path.join(root, 'userData')
    picture = path.join(root, 'pictures', 'a.png')
    cacheRootDir = path.join(app.userData, 'project', '.cache', 'canvas-thumbnails')
    await fs.mkdir(app.userData)
    await write(picture)
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    clearScopedLocalMediaPathsForTest()
    await fs.rm(root, { recursive: true, force: true })
  })

  const write = async (file: string): Promise<string> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, PNG)
    return file
  }

  /** The share does not exist: what reads a file by its share name has to reach the drive. */
  const mapDrive = (): void => {
    const drive = path.parse(root).root
    const onDrive = (file: unknown): string => String(file).replace(`${SHARE}\\`, drive)
    const { stat, lstat } = nodeFs.promises
    const statSync = nodeFs.statSync
    vi.spyOn(nodeFs.promises, 'stat').mockImplementation(((file: string) =>
      stat(onDrive(file))) as typeof stat)
    vi.spyOn(nodeFs.promises, 'lstat').mockImplementation(((file: string) =>
      lstat(onDrive(file))) as typeof lstat)
    vi.spyOn(nodeFs, 'statSync').mockImplementation(((file: string) =>
      statSync(onDrive(file))) as typeof statSync)
    mapDriveOf(root)
  }

  /** The application's own folder of pictures is the only source root: nothing is user-granted. */
  const service = (
    options: ConstructorParameters<typeof CanvasThumbnailSvcImpl>[0] = {}
  ): CanvasThumbnailSvcImpl =>
    new CanvasThumbnailSvcImpl({
      getSourceRoots: () => [path.join(root, 'pictures')],
      ...options
    })

  /** What the renderer does by default: it writes a set it made itself, naming the source. */
  const ownSet = async () => {
    const metadata = await service().getSourceFileMetadata({ fullPath: picture })
    const sourceSizeBytes = Math.floor(metadata.sizeBytes)
    const sourceLastModifiedMs = Math.floor(metadata.lastModifiedMs)
    const cacheKey = cacheKeyOf(metadata.canonicalPath, sourceSizeBytes, sourceLastModifiedMs)
    const writeNaming = (canonicalPath: string) =>
      service().writeThumbnailSet({
        cacheKey,
        cacheRootDir,
        manifest: {
          version: 1,
          cacheKey,
          canonicalPath,
          sourceSizeBytes,
          sourceLastModifiedMs,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          levels: [LEVEL]
        },
        files: [{ filename: LEVEL.filename, data: PNG }]
      })
    const read = () => service().readThumbnailManifest({ cacheKey, cacheRootDir })
    return { metadata, cacheKey, writeNaming, read }
  }

  it('writes and reads back a set for a picture under an application root', async () => {
    mapDrive()
    const { metadata, cacheKey, writeNaming, read } = await ownSet()
    expect(metadata).toMatchObject({ exists: true, canonicalPath: shareNameOf(picture) })

    // The metadata's name, then the one a manifest is read back with.
    const written = await writeNaming(metadata.canonicalPath)
    expect(written.manifest.canonicalPath).toBe(shareNameOf(picture).replace(/\\/g, '/'))
    await expect(read()).resolves.toMatchObject({ manifest: { cacheKey } })
    await expect(writeNaming(written.manifest.canonicalPath)).resolves.toMatchObject({
      manifest: { cacheKey }
    })
  })

  it('refuses every other manifest source, without a call on another server or a device', async () => {
    const outside = await write(path.join(root, 'private', 'a.png'))
    await fs.symlink(path.dirname(outside), path.join(root, 'pictures', 'linked'), 'junction')
    mapDrive()
    const { cacheKey, writeNaming, read } = await ownSet()
    const rest = picture.slice(path.parse(picture).root.length)
    const named = [
      // another server, with the very same path below its share
      `\\\\evil\\Desktop\\${rest}`,
      `\\\\?\\UNC\\evil\\Desktop\\${rest}`,
      `//evil/Desktop/${rest.replace(/\\/g, '/')}`,
      // the same share, outside the application root, and through a link that leads there
      shareNameOf(outside),
      shareNameOf(path.join(root, 'pictures', 'linked', 'a.png')),
      // device spellings
      `\\\\?\\GLOBALROOT\\Device\\evil\\${rest}`,
      `\\\\?\\Volume{evil}\\${rest}`,
      `\\\\.\\${picture}`,
      `\\??\\${picture}`
    ]
    const calls = [
      vi.mocked(nodeFs.promises.realpath),
      vi.mocked(nodeFs.promises.stat),
      vi.mocked(nodeFs.promises.lstat),
      vi.mocked(nodeFs.realpathSync.native),
      vi.mocked(nodeFs.statSync)
    ]
    for (const source of named) {
      calls.forEach((call) => call.mockClear())
      await expect(writeNaming(source)).rejects.toThrow('source is not authorized')
      const touched = calls.flatMap((call) => call.mock.calls.map((args) => String(args[0])))
      expect(touched.filter((file) => /evil|^\\\\[?.]\\|\?\?/.test(file))).toEqual([])
    }

    // Read from the cache, such a manifest is no better.
    await writeNaming(shareNameOf(picture))
    const manifest = path.join(cacheRootDir, cacheKey, 'manifest.json')
    const stored = JSON.parse(await fs.readFile(manifest, 'utf8'))
    await fs.writeFile(manifest, JSON.stringify({ ...stored, canonicalPath: named[0] }))
    await expect(read()).resolves.toEqual({ manifest: null })
  })

  it('gives up at the deadline when the drive does not say what share it is', async () => {
    mapDrive()
    const { writeNaming } = await ownSet()
    const drive = path.parse(root).root
    const run = perImageLocalPathBreaker.run.bind(perImageLocalPathBreaker)
    let asked!: () => void
    const reached = new Promise<void>((resolve) => (asked = resolve))
    let answer!: (share: string) => void
    const stalled = new Promise<string>((resolve) => (answer = resolve))
    // Only the lookup of the drive's share hangs; the breaker keeps its own deadline.
    vi.spyOn(perImageLocalPathBreaker, 'run').mockImplementation((file, operation, timeoutMs) => {
      if (file !== drive) return run(file, operation, timeoutMs)
      asked()
      return run(file, () => stalled as never, timeoutMs)
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const refused = expect(writeNaming(shareNameOf(picture))).rejects.toThrow(
        'source is not authorized'
      )
      await reached
      await vi.advanceTimersByTimeAsync(DEFAULT_IMPORT_SOURCE_GUARD.operationTimeoutMs)
      await refused
    } finally {
      answer(SHARE)
    }
  }, 10_000)

  it('serves a cache root although the sidecar names it by the share', async () => {
    // As the sidecar answers for the folder. Its manifest here names the source plainly: the real
    // one does not yet work with this service, on any drive.
    const generateViaSidecar = vi.fn(
      async (request: { cacheRoot: string; items: { id: string; path: string }[] }) => {
        const [item] = request.items
        const entry = path.join(request.cacheRoot, item.id)
        await fs.mkdir(entry, { recursive: true })
        await fs.writeFile(path.join(entry, LEVEL.filename), PNG)
        const source = await fs.stat(item.path)
        const stamp = new Date().toISOString()
        await fs.writeFile(
          path.join(entry, 'manifest.json'),
          JSON.stringify({
            version: 1,
            cacheKey: item.id,
            canonicalPath: await fs.realpath(item.path),
            sourceSizeBytes: source.size,
            sourceLastModifiedMs: Math.floor(source.mtimeMs),
            createdAt: stamp,
            updatedAt: stamp,
            levels: [LEVEL]
          })
        )
        const named = await fs.realpath(request.cacheRoot)
        return {
          ok: true as const,
          response: {
            ok: true,
            cacheRoot: `\\\\?\\UNC\\${named.slice(2)}`,
            results: [{ id: item.id, ok: true, manifest: {} }]
          }
        }
      }
    )
    mapDrive()
    expect(authorizeScopedLocalMediaDirectory(path.dirname(picture))).toBe(true)
    await expect(service().getThumbnailCacheRoot({ cacheRootDir })).resolves.toEqual({
      cacheRoot: cacheRootDir
    })
    await expect(
      service({ generateViaSidecar: generateViaSidecar as never }).generateThumbnailSet({
        fullPath: picture,
        cacheRootDir,
        levels: [128]
      })
    ).resolves.toMatchObject({ status: 'generated' })
    expect(generateViaSidecar).toHaveBeenCalledWith(
      expect.objectContaining({ cacheRoot: cacheRootDir }),
      expect.anything()
    )
  })

  it('still refuses a cache root and a cache entry reached through a link', async () => {
    const outside = path.join(root, 'outside')
    const linkedRoot = path.join(app.userData, 'linked')
    const cacheRoot = path.join(app.userData, 'cache')
    await fs.mkdir(outside)
    await fs.mkdir(cacheRoot)
    await fs.symlink(outside, linkedRoot, 'junction')
    await fs.symlink(outside, path.join(cacheRoot, 'thumb-aaaaaaaa'), 'junction')
    mapDrive()
    await expect(service().getThumbnailCacheRoot({ cacheRootDir: linkedRoot })).rejects.toThrow(
      'Unsafe canvas thumbnail cache root'
    )
    await expect(
      service().readThumbnailManifest({ cacheKey: 'thumb-aaaaaaaa', cacheRootDir: cacheRoot })
    ).rejects.toThrow('escaped root')
  })
})
