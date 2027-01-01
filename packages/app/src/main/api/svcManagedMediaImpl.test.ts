import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { ServiceError } from '@shared/api/apiUtils/serviceValidation'
import {
  ManagedMediaResolutionError,
  type ResolvedManagedMedia
} from '../llmProxy/managedMediaStore'
import { ManagedMediaSvcImpl, type ManagedMediaSvcImplDependencies } from './svcManagedMediaImpl'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/magicpot-test-user-data') }
}))

function png(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
}

async function withImportFixture(
  run: (fixture: { root: string; media: string; source: string }) => Promise<void>
): Promise<void> {
  const root = `/managed-media-svc-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const media = path.join(root, 'media')
  const source = path.join(root, 'selected.png')
  await fs.mkdir(media, { recursive: true })
  await fs.writeFile(source, png())
  try {
    await run({ root, media, source })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

const reference = {
  version: 1 as const,
  kind: 'managed' as const,
  relativePath: 'ab/file.png',
  sha256: 'a'.repeat(64),
  sizeBytes: 12,
  mimeType: 'image/png' as const,
  originalFileName: 'file.png'
}
const descriptor = {
  purpose: 'managed-media-derivative' as const,
  maxEdge: 512 as const,
  relativePath: '.derivatives/x/file.webp',
  mimeType: 'image/webp' as const,
  sizeBytes: 10,
  width: 20,
  height: 10,
  sha256: 'b'.repeat(64),
  localMediaUrl: 'local-media:///canonical/media/.derivatives/x/file.webp'
}

function originalGif() {
  return {
    reference,
    absolutePath: '/canonical/media/ab/original.gif',
    localMediaUrl: 'local-media:///canonical/media/ab/original.gif',
    metadataPath: '/canonical/media/ab/original.gif.json',
    metadata: { mimeType: 'image/gif' },
    integrityVerified: true,
    verifiedAt: new Date(0).toISOString()
  } as never
}

function create(
  ensureDerivative: ManagedMediaSvcImplDependencies['ensureDerivative'],
  overrides: Partial<ManagedMediaSvcImplDependencies> = {}
) {
  return new ManagedMediaSvcImpl({
    ensureDerivative,
    getMediaDir: () => '/configured/media',
    realpath: (async (value: string) =>
      value === '/configured/media' ? '/canonical/media' : '/wrong/root') as typeof fs.realpath,
    ...overrides
  })
}

const expectSanitizedFailure = async (promise: Promise<unknown>): Promise<void> => {
  await expect(promise).rejects.toMatchObject({
    code: 'MANAGED_MEDIA_DERIVATIVE_FAILED',
    message: 'Unable to prepare managed media derivative'
  })
}

describe('ManagedMediaSvcImpl', () => {
  it('imports and deduplicates a valid selected file path or file URI', async () => {
    await withImportFixture(async ({ media, source }) => {
      const { rememberTrustedLocalFileSelections } = await import('./trustedFileSelection')
      rememberTrustedLocalFileSelections([source])
      const service = new ManagedMediaSvcImpl({ getMediaDir: () => media })
      const request = {
        sourcePath: source,
        mimeType: 'image/png',
        originalFileName: 'selected.png'
      }
      const first = await service.importFile(request)
      const second = await service.importFile({
        ...request,
        sourcePath: pathToFileURL(source).toString()
      })
      expect(second).toEqual(first)
      expect(first.reference).toMatchObject({ kind: 'managed', mimeType: 'image/png' })
      expect(first.localMediaUrl).toMatch(/^local-media:/)
    })
  })

  it('preserves a scoped physical import path in the service response', async () => {
    await withImportFixture(async ({ root, source }) => {
      const scope = 'owned-scope'
      const absolutePath = path.join(root, `codex-images-${scope}`, 'originals', 'imported.png')
      const importFile = vi.fn(async () => ({
        reference: {
          version: 1 as const,
          kind: 'managed' as const,
          relativePath: `codex-images-${scope}/originals/imported.png`,
          sha256: 'a'.repeat(64),
          sizeBytes: 12,
          mimeType: 'image/png' as const,
          originalFileName: 'imported.png'
        },
        absolutePath,
        localMediaUrl: 'local-media://stale',
        metadataPath: `${absolutePath}.json`
      }))
      const service = new ManagedMediaSvcImpl({ getMediaDir: () => root, importFile })
      const imported = await service.importFile({
        sourcePath: source,
        mimeType: 'image/png',
        originalFileName: 'imported.png'
      })
      expect(imported.localMediaUrl).toBe(
        `local-media://${pathToFileURL(absolutePath).toString().slice('file://'.length)}`
      )
      expect(importFile).toHaveBeenCalledOnce()
    })
  })

  it.each([
    ['task', 'task-123'],
    ['model', 'model-123'],
    ['user-output', 'export-123']
  ] as const)(
    'preserves a %s lifecycle namespace path in the service response',
    async (namespace, scope) => {
      await withImportFixture(async ({ root, source }) => {
        const relativePath = `${namespace}/${scope}/originals/imported.png`
        const absolutePath = path.join(root, ...relativePath.split('/'))
        const importFile = vi.fn(async () => ({
          reference: {
            version: 1 as const,
            kind: 'managed' as const,
            relativePath,
            sha256: 'a'.repeat(64),
            sizeBytes: 12,
            mimeType: 'image/png' as const,
            originalFileName: 'imported.png'
          },
          absolutePath,
          localMediaUrl: 'local-media://stale',
          metadataPath: `${absolutePath}.json`
        }))
        const service = new ManagedMediaSvcImpl({
          getMediaDir: () => root,
          importFile,
          ensureDerivative: vi.fn(async () => undefined as never)
        })
        const imported = await service.importFile({
          sourcePath: source,
          mimeType: 'image/png',
          originalFileName: 'imported.png'
        })
        expect(imported.localMediaUrl).toBe(
          `local-media://${pathToFileURL(absolutePath).toString().slice('file://'.length)}`
        )
        expect(imported.reference.relativePath).toBe(relativePath)
        expect(importFile).toHaveBeenCalledOnce()
      })
    }
  )

  it('routes an explicit storage namespace to a contained physical import root', async () => {
    await withImportFixture(async ({ root, source }) => {
      const namespaceRoot = path.join(root, 'user-output', 'chat-attachments')
      const importFile = vi.fn(async (input: { chatMediaRoot: string }) => ({
        reference: {
          version: 1 as const,
          kind: 'managed' as const,
          relativePath: 'user-output/chat-attachments/originals/imported.png',
          sha256: 'a'.repeat(64),
          sizeBytes: 12,
          mimeType: 'image/png' as const,
          originalFileName: 'imported.png'
        },
        absolutePath: path.join(input.chatMediaRoot, 'originals', 'imported.png'),
        localMediaUrl: 'local-media://stale',
        metadataPath: path.join(input.chatMediaRoot, 'metadata', 'imported.json')
      }))
      const service = new ManagedMediaSvcImpl({
        getMediaDir: () => root,
        getMediaNamespaceDir: () => namespaceRoot,
        realpath: (async (value: string) => value) as typeof fs.realpath,
        importFile,
        ensureDerivative: vi.fn(async () => undefined as never)
      })

      await service.importFile({
        sourcePath: source,
        mimeType: 'image/png',
        originalFileName: 'imported.png',
        storage: { namespace: 'user-output', scope: 'chat-attachments' }
      })

      expect(importFile).toHaveBeenCalledWith(
        expect.objectContaining({ chatMediaRoot: namespaceRoot }),
        { authorizedRoot: root }
      )
    })
  })

  it('rejects an unsafe storage namespace before invoking the importer', async () => {
    const importFile = vi.fn()
    const service = new ManagedMediaSvcImpl({
      getMediaDir: () => '/configured/media',
      getMediaNamespaceDir: () => '/configured/media/../outside',
      realpath: (async (value: string) => value) as typeof fs.realpath,
      importFile
    })
    await expect(
      service.importFile({
        sourcePath: '/selected/file.png',
        mimeType: 'image/png',
        originalFileName: 'selected.png',
        storage: { namespace: 'task', scope: '../outside' }
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_INVALID' })
    expect(importFile).not.toHaveBeenCalled()
  })

  it('rejects a symlinked or otherwise non-canonical media root before import', async () => {
    const importFile = vi.fn()
    const service = new ManagedMediaSvcImpl({
      getMediaDir: () => '/configured/media',
      realpath: (async (value: string) =>
        value === path.resolve('/configured/media')
          ? '/outside/media'
          : value) as typeof fs.realpath,
      importFile
    })

    await expect(
      service.importFile({
        sourcePath: '/selected/file.png',
        mimeType: 'image/png',
        originalFileName: 'selected.png'
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_INVALID' })
    expect(importFile).not.toHaveBeenCalled()
  })

  it('routes legacy migration through an explicit lifecycle storage root', async () => {
    await withImportFixture(async ({ root }) => {
      const namespaceRoot = path.join(root, 'user-output', 'chat-attachments')
      const absolutePath = path.join(namespaceRoot, 'originals', 'legacy.png')
      const migrateLegacy = vi.fn(
        async (input: { chatMediaRoot: string; authorizedRoot: string }) => ({
          status: 'migrated' as const,
          value: {
            version: 1 as const,
            kind: 'managed' as const,
            relativePath: 'user-output/chat-attachments/originals/legacy.png',
            sha256: 'a'.repeat(64),
            sizeBytes: 12,
            mimeType: 'image/png' as const,
            originalFileName: 'legacy.png'
          },
          checkpoint: { version: 1 as const, rollbackToken: null },
          imported: {
            reference: {
              version: 1 as const,
              kind: 'managed' as const,
              relativePath: 'user-output/chat-attachments/originals/legacy.png',
              sha256: 'a'.repeat(64),
              sizeBytes: 12,
              mimeType: 'image/png' as const,
              originalFileName: 'legacy.png'
            },
            absolutePath,
            localMediaUrl: 'local-media://stale',
            metadataPath: `${absolutePath}.json`
          }
        })
      )
      const service = new ManagedMediaSvcImpl({
        getMediaDir: () => root,
        getMediaNamespaceDir: () => namespaceRoot,
        realpath: (async (value: string) => value) as typeof fs.realpath,
        migrateLegacy,
        ensureDerivative: vi.fn(async () => undefined as never)
      })

      const migrated = await service.migrateLegacyDataUrl({
        dataUrl: 'data:image/png;base64,AQID',
        metadata: { originalFileName: 'legacy.png' },
        storage: { namespace: 'user-output', scope: 'chat-attachments' }
      })

      expect(migrateLegacy).toHaveBeenCalledWith(
        expect.objectContaining({ chatMediaRoot: namespaceRoot, authorizedRoot: root })
      )
      expect(migrated.reference.relativePath).toBe(
        'user-output/chat-attachments/originals/legacy.png'
      )
      expect(migrated.checkpoint.reclaim.reference).toEqual(migrated.reference)
    })
  })

  it('rejects non-file URIs and noncanonical paths before store import', async () => {
    const importFile = vi.fn()
    const service = new ManagedMediaSvcImpl({
      getMediaDir: () => '/configured/media',
      realpath: (async () => '/configured/media') as unknown as typeof fs.realpath,
      importFile
    })
    for (const sourcePath of ['https://example.com/a.png', '/selected/../secret.png']) {
      await expect(
        service.importFile({ sourcePath, mimeType: 'image/png', originalFileName: 'a.png' })
      ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_INVALID' })
    }
    expect(importFile).not.toHaveBeenCalled()
  })

  it('lets the store reject symlink and managed-root sources without an implicit size cap', async () => {
    await withImportFixture(async ({ root, media, source }) => {
      const { rememberTrustedLocalFileSelections } = await import('./trustedFileSelection')
      rememberTrustedLocalFileSelections([source])
      const service = new ManagedMediaSvcImpl({ getMediaDir: () => media })
      const link = path.join(root, 'link.png')
      try {
        await fs.symlink(source, link, process.platform === 'win32' ? 'file' : undefined)
        await expect(
          service.importFile({
            sourcePath: link,
            mimeType: 'image/png',
            originalFileName: 'link.png'
          })
        ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_FAILED' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      }

      const imported = await service.importFile({
        sourcePath: source,
        mimeType: 'image/png',
        originalFileName: 'selected.png'
      })
      const managedSource = path.join(media, ...imported.reference.relativePath.split('/'))
      await expect(
        service.importFile({
          sourcePath: managedSource,
          mimeType: 'image/png',
          originalFileName: 'managed.png'
        })
      ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_FAILED' })
    })
  })

  it('imports a clipboard data URL through the managed store', async () => {
    await withImportFixture(async ({ media }) => {
      const service = new ManagedMediaSvcImpl({ getMediaDir: () => media })
      const result = await service.importDataUrl({
        dataUrl: `data:image/png;base64,${png().toString('base64')}`,
        originalFileName: 'paste.png'
      })
      expect(result.reference).toMatchObject({ kind: 'managed', mimeType: 'image/png' })
      expect(result.localMediaUrl).toMatch(/^local-media:/)
    })
  })

  it('uses the fully verified original for request materialization and never selects a derivative', async () => {
    const original = Buffer.from('original')
    const processed = Buffer.from('processed')
    const resolved: ResolvedManagedMedia = {
      reference,
      absolutePath: '/canonical/media/ab/file.png',
      localMediaUrl: 'local-media:///canonical/media/ab/file.png',
      metadataPath: '/canonical/media/ab/file.png.json',
      metadata: {
        schema: 'magicpot.managed-media/v1',
        version: 1,
        sha256: reference.sha256,
        sizeBytes: reference.sizeBytes,
        mimeType: reference.mimeType,
        extension: 'png',
        relativePath: reference.relativePath
      },
      storeRoot: '/canonical/media',
      integrityVerified: true,
      verifiedAt: new Date(0).toISOString()
    }
    const resolveReference = vi.fn<
      NonNullable<ManagedMediaSvcImplDependencies['resolveReference']>
    >(async () => resolved)
    const readMediaBytes = vi.fn<NonNullable<ManagedMediaSvcImplDependencies['readMediaBytes']>>(
      async (_root, selected) =>
        selected.relativePath.endsWith('image.webp') ? processed : original
    )
    const ensureDerivative = vi.fn(async () => ({
      ...descriptor,
      maxEdge: 2048 as const,
      relativePath: 'derivatives/x/committed/image.webp'
    }))
    const service = create(ensureDerivative, { resolveReference, readMediaBytes })
    await expect(
      service.materializeForRequest({ reference, transport: 'request-data-url' })
    ).resolves.toMatchObject({
      mimeType: 'image/png',
      sizeBytes: original.length,
      dataUrl: `data:image/png;base64,${original.toString('base64')}`
    })
    expect(ensureDerivative).not.toHaveBeenCalled()
    expect(readMediaBytes).toHaveBeenCalledWith('/canonical/media', resolved.metadata, {
      authorizedRoot: '/canonical/media'
    })
    const scopedRoot = '/canonical/media/codex-images/scope'
    const scopedResolved: ResolvedManagedMedia = {
      ...resolved,
      absolutePath: `${scopedRoot}/originals/ab/file.png`,
      localMediaUrl: `local-media://${scopedRoot}/originals/ab/file.png`,
      metadataPath: `${scopedRoot}/metadata/file.json`,
      storeRoot: scopedRoot
    }
    const scopedResolveReference = vi.fn(async () => scopedResolved)
    const scopedReadMediaBytes = vi.fn(async (root: string) => {
      expect(root).toBe(scopedRoot)
      return original
    })
    const scopedService = create(ensureDerivative, {
      resolveReference: scopedResolveReference,
      readMediaBytes: scopedReadMediaBytes
    })
    await scopedService.materializeForRequest({ reference, transport: 'request-data-url' })
    expect(scopedReadMediaBytes).toHaveBeenCalledWith(scopedRoot, scopedResolved.metadata, {
      authorizedRoot: '/canonical/media'
    })
    expect(processed).not.toEqual(original)
  })

  it('returns the original after import without eagerly generating a 2048 derivative', async () => {
    await withImportFixture(async ({ media, source }) => {
      const { rememberTrustedLocalFileSelections } = await import('./trustedFileSelection')
      rememberTrustedLocalFileSelections([source])
      const ensureDerivative = vi.fn(async () => {
        throw new Error('derive failed')
      })
      const service = new ManagedMediaSvcImpl({ getMediaDir: () => media, ensureDerivative })
      const imported = await service.importFile({
        sourcePath: source,
        mimeType: 'image/png',
        originalFileName: 'selected.png'
      })
      expect(imported.reference).toMatchObject({
        kind: 'managed',
        mimeType: 'image/png',
        sizeBytes: png().length,
        originalFileName: 'selected.png'
      })
      expect(imported.reference.relativePath).toMatch(
        /^originals\/[0-9a-f]{2}\/[0-9a-f]{64}\.png$/u
      )
      expect(imported.localMediaUrl).toMatch(/^local-media:\/\//u)
      expect(imported.localMediaUrl).toMatch(/\.png$/u)
      expect(imported.localMediaUrl).not.toContain('/derivatives/')
      expect(ensureDerivative).not.toHaveBeenCalled()
    })
  })

  it('forwards an explicit ensureDerivative request for the 2048 bucket and returns ready', async () => {
    const derive = vi.fn<NonNullable<ManagedMediaSvcImplDependencies['ensureDerivative']>>(
      async ({ maxEdge }) => ({
        ...descriptor,
        maxEdge
      })
    )
    await expect(create(derive).ensureDerivative({ reference, maxEdge: 2048 })).resolves.toEqual({
      status: 'ready',
      descriptor: {
        maxEdge: 2048,
        relativePath: descriptor.relativePath,
        mimeType: 'image/webp',
        sizeBytes: 10,
        width: 20,
        height: 10,
        sha256: descriptor.sha256,
        localMediaUrl: descriptor.localMediaUrl
      }
    })
    expect(derive).toHaveBeenCalledWith({
      authorizedRoot: '/canonical/media',
      reference,
      maxEdge: 2048
    })
  })

  it('uses the single getMediaDir root and lets the derivative layer select format', async () => {
    const derive = vi.fn(async () => descriptor)
    await expect(create(derive).ensureDerivative({ reference, maxEdge: 512 })).resolves.toEqual({
      status: 'ready',
      descriptor: {
        maxEdge: 512,
        relativePath: descriptor.relativePath,
        mimeType: 'image/webp',
        sizeBytes: 10,
        width: 20,
        height: 10,
        sha256: descriptor.sha256,
        localMediaUrl: descriptor.localMediaUrl
      }
    })
    expect(derive).toHaveBeenCalledWith({
      authorizedRoot: '/canonical/media',
      reference,
      maxEdge: 512
    })
  })

  it('does not derive format from caller MIME metadata', async () => {
    const derive = vi.fn<NonNullable<ManagedMediaSvcImplDependencies['ensureDerivative']>>(
      async () => descriptor
    )
    await create(derive).ensureDerivative({
      reference: { ...reference, mimeType: 'image/jpeg' },
      maxEdge: 512
    })
    expect(derive.mock.calls[0][0]).not.toHaveProperty('format')
  })

  it('maps only an exact typed animated GIF result to fallbackOriginal', async () => {
    const exact = {
      purpose: 'original-fallback' as const,
      status: 'unsupported' as const,
      reason: 'animated-gif' as const,
      maxEdge: 512 as const,
      original: originalGif()
    }
    await expect(
      create(vi.fn(async () => exact)).ensureDerivative({ reference, maxEdge: 512 })
    ).resolves.toEqual({
      status: 'fallbackOriginal',
      reason: 'animated-gif',
      localMediaUrl: 'local-media:///canonical/media/ab/original.gif'
    })

    for (const invalid of [
      { ...exact, status: 'ready' },
      { ...exact, reason: 'other' },
      { ...exact, maxEdge: 256 },
      {
        ...exact,
        original: { ...(originalGif() as object), metadata: { mimeType: 'image/png' } }
      }
    ]) {
      await expectSanitizedFailure(
        create(vi.fn(async () => invalid as never)).ensureDerivative({ reference, maxEdge: 512 })
      )
    }
  })

  it.each([
    { ...descriptor, maxEdge: 256 },
    { ...descriptor, mimeType: 'image/png' },
    { ...descriptor, relativePath: '../escape.webp' },
    { ...descriptor, sha256: 'B'.repeat(64) },
    { ...descriptor, localMediaUrl: 'file:///canonical/media/.derivatives/x/file.webp' },
    { ...descriptor, width: 1024 }
  ])('sanitizes inconsistent dependency result %#', async (invalid) => {
    await expectSanitizedFailure(
      create(vi.fn(async () => invalid as never)).ensureDerivative({ reference, maxEdge: 512 })
    )
  })

  it.each(['MANAGED_MEDIA_MISSING', 'MANAGED_MEDIA_CORRUPT'] as const)(
    'preserves typed %s errors without leaking paths',
    async (code) => {
      const derive = vi.fn(async () => {
        throw new ManagedMediaResolutionError(code, 'secret /fixture-data/path')
      })
      await expect(
        create(derive).ensureDerivative({ reference, maxEdge: 512 })
      ).rejects.toMatchObject({ code })
      await create(derive)
        .ensureDerivative({ reference, maxEdge: 512 })
        .catch((error: ServiceError) => expect(error.message).not.toContain('/fixture-data/path'))
    }
  )

  it('forwards authoritative reference snapshots to the cleanup scheduler adapter', async () => {
    const updateReferenceSnapshot = vi.fn()
    const service = new ManagedMediaSvcImpl({ updateReferenceSnapshot })
    await expect(
      service.updateReferenceSnapshot({ version: 1, complete: true, ids: ['a'.repeat(64)] })
    ).resolves.toEqual({ version: 1, accepted: true })
    expect(updateReferenceSnapshot).toHaveBeenCalledWith({
      complete: true,
      ids: ['a'.repeat(64)]
    })
  })

  it('forwards durable reference counts without exposing media content', async () => {
    const updateReferenceSnapshot = vi.fn()
    const service = new ManagedMediaSvcImpl({ updateReferenceSnapshot })
    const id = 'a'.repeat(64)
    await service.updateReferenceSnapshot({
      version: 1,
      complete: true,
      ids: [id],
      referenceCounts: { [id]: 4 }
    })
    expect(updateReferenceSnapshot).toHaveBeenCalledWith({
      complete: true,
      ids: [id],
      referenceCounts: { [id]: 4 }
    })
  })

  it('sanitizes generic errors', async () => {
    const derive = vi.fn(async () => {
      throw new Error('secret /fixture-data/path')
    })
    await expectSanitizedFailure(create(derive).ensureDerivative({ reference, maxEdge: 512 }))
  })

  describe('when the preview cannot be made', () => {
    const resolvedOriginal = {
      reference,
      absolutePath: '/canonical/media/ab/file.png',
      localMediaUrl: 'local-media:///canonical/media/ab/file.png',
      metadataPath: '/canonical/media/ab/file.png.json',
      metadata: { mimeType: 'image/png' },
      storeRoot: '/canonical/media',
      integrityVerified: true,
      verifiedAt: new Date(0).toISOString()
    } as unknown as ResolvedManagedMedia
    const workerMissing = () =>
      vi.fn(async () => {
        throw new Error('image worker binary-not-found at /secret/fixture-data/bin')
      })

    it('shows the stored original, resolved under the media root, instead of failing', async () => {
      const resolveReference = vi.fn<
        NonNullable<ManagedMediaSvcImplDependencies['resolveReference']>
      >(async () => resolvedOriginal)
      await expect(
        create(workerMissing(), { resolveReference }).ensureDerivative({ reference, maxEdge: 512 })
      ).resolves.toEqual({
        status: 'fallbackOriginal',
        reason: 'derivative-unavailable',
        localMediaUrl: 'local-media:///canonical/media/ab/file.png'
      })
      expect(resolveReference).toHaveBeenCalledWith('/configured/media', reference, {
        authorizedRoot: '/canonical/media'
      })
    })

    it('still fails, without leaking paths, when the original cannot be resolved either', async () => {
      for (const code of ['MANAGED_MEDIA_MISSING', 'MANAGED_MEDIA_CORRUPT'] as const) {
        const resolveReference = vi.fn(async () => {
          throw new ManagedMediaResolutionError(code, 'secret /fixture-data/path')
        })
        const failure = create(workerMissing(), { resolveReference }).ensureDerivative({
          reference,
          maxEdge: 512
        })
        await expectSanitizedFailure(failure)
        await failure.catch((error: ServiceError) =>
          expect(error.message).not.toContain('/fixture-data/path')
        )
      }
    })

    it('does not fall back for a missing or corrupt original, or a result that breaks the contract', async () => {
      const resolveReference = vi.fn<
        NonNullable<ManagedMediaSvcImplDependencies['resolveReference']>
      >(async () => resolvedOriginal)
      const missing = vi.fn(async () => {
        throw new ManagedMediaResolutionError('MANAGED_MEDIA_MISSING', 'gone')
      })
      await expect(
        create(missing, { resolveReference }).ensureDerivative({ reference, maxEdge: 512 })
      ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_MISSING' })
      const inconsistent = vi.fn(async () => ({ ...descriptor, maxEdge: 256 }) as never)
      await expectSanitizedFailure(
        create(inconsistent, { resolveReference }).ensureDerivative({ reference, maxEdge: 512 })
      )
      expect(resolveReference).not.toHaveBeenCalled()
    })
  })
})
