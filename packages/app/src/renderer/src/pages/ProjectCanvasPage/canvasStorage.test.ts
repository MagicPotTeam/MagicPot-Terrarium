import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import * as path from 'path'
import {
  CANVAS_FILE_VERSION,
  clearCanvasItems,
  exportCanvasFile,
  exportCanvasFileAsStandalone,
  importCanvasFile,
  loadCanvasItems,
  saveCanvasItems
} from './canvasStorage'
import type { CanvasGroup, CanvasGroupBranch, CanvasItem } from './types'
import { localMediaUrlToFilePath, toLocalMediaUrl } from '@shared/localMediaUrl'

type FakeStoreMap = Map<string, Map<string, unknown>>

function cloneValue<T>(value: T): T {
  if (value !== undefined && typeof structuredClone === 'function') {
    return structuredClone(value)
  }
  return value === undefined ? value : JSON.parse(JSON.stringify(value))
}

class FakeIDBObjectStore {
  constructor(
    private stores: FakeStoreMap,
    private storeName: string,
    private transaction?: FakeIDBTransaction
  ) {}

  put(
    value: unknown,
    key: string
  ): { result?: string; onsuccess?: () => void; onerror?: () => void } {
    this.stores.get(this.storeName)?.set(key, cloneValue(value))
    // Like IDBObjectStore.put, it returns a request that succeeds later in the transaction.
    const request: { result?: string; onsuccess?: () => void; onerror?: () => void } = {}
    const complete = this.transaction?.beginRequest()
    setTimeout(() => {
      try {
        request.result = key
        request.onsuccess?.()
      } finally {
        complete?.()
      }
    }, 0)
    return request
  }

  // Compatibility seam only: not a native isolation/rollback or staged-transaction witness.
  add(value: unknown, key: string): { onerror?: () => void } {
    const store = this.stores.get(this.storeName)
    if (!store || store.has(key)) throw new Error('Synthetic fake asset key already exists')
    store.set(key, cloneValue(value))
    return {}
  }

  get(key: string): { result?: unknown; onsuccess?: () => void; onerror?: () => void } {
    const request: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {}
    const complete = this.transaction?.beginRequest()
    setTimeout(() => {
      try {
        request.result = cloneValue(this.stores.get(this.storeName)?.get(key))
        request.onsuccess?.()
      } finally {
        complete?.()
      }
    }, 0)
    return request
  }

  getAllKeys(): { result?: string[]; onsuccess?: () => void; onerror?: () => void } {
    const request: { result?: string[]; onsuccess?: () => void; onerror?: () => void } = {}
    const complete = this.transaction?.beginRequest()
    setTimeout(() => {
      try {
        request.result = [...(this.stores.get(this.storeName)?.keys() || [])]
        request.onsuccess?.()
      } finally {
        complete?.()
      }
    }, 0)
    return request
  }

  delete(key: string): void {
    this.stores.get(this.storeName)?.delete(key)
  }

  clear(): void {
    this.stores.get(this.storeName)?.clear()
  }
}

class FakeIDBTransaction {
  oncomplete: (() => void) | null = null
  onerror: (() => void) | null = null

  private pending = 0
  private completed = false

  constructor(
    private stores: FakeStoreMap,
    private scope: readonly string[]
  ) {
    this.scheduleCompletion()
  }

  private scheduleCompletion(): void {
    setTimeout(() => {
      if (!this.completed && this.pending === 0) {
        this.completed = true
        this.oncomplete?.()
      }
    }, 0)
  }

  beginRequest(): () => void {
    this.pending += 1
    return () => {
      this.pending -= 1
      if (this.pending === 0) this.scheduleCompletion()
    }
  }

  objectStore(name: string): FakeIDBObjectStore {
    const store = this.stores.get(name)
    if (!store || !this.scope.includes(name)) {
      throw new Error(`Missing fake object store: ${name}`)
    }
    return new FakeIDBObjectStore(this.stores, name, this)
  }
}

class FakeIDBDatabase {
  objectStoreNames: { contains: (name: string) => boolean }

  constructor(private stores: FakeStoreMap) {
    this.objectStoreNames = {
      contains: (name: string) => this.stores.has(name)
    }
  }

  createObjectStore(name: string): FakeIDBObjectStore {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map())
    }
    return new FakeIDBObjectStore(this.stores, name)
  }

  transaction(name: string | string[], _mode: string): FakeIDBTransaction {
    return new FakeIDBTransaction(this.stores, typeof name === 'string' ? [name] : name)
  }

  close(): void {
    /* noop for test double */
  }
}

function createFakeIndexedDB(): { open: (name: string, version: number) => unknown } {
  const stores: FakeStoreMap = new Map()
  let database: FakeIDBDatabase | null = null

  return {
    open: (_name: string, _version: number) => {
      const request: {
        result?: FakeIDBDatabase
        onupgradeneeded?: () => void
        onsuccess?: () => void
        onerror?: () => void
        error?: unknown
      } = {}

      setTimeout(() => {
        if (!database) {
          database = new FakeIDBDatabase(stores)
          request.result = database
          request.onupgradeneeded?.()
        }
        request.result = database
        request.onsuccess?.()
      }, 0)

      return request
    }
  }
}

function createFailingIndexedDBOpen(error?: unknown): {
  open: (name: string, version: number) => unknown
} {
  return {
    open: (_name: string, _version: number) => {
      const request: {
        onupgradeneeded?: () => void
        onsuccess?: () => void
        onerror?: () => void
        error?: unknown
      } = { error }

      setTimeout(() => {
        request.onerror?.()
      }, 0)

      return request
    }
  }
}

async function readBlobAsText(blob: Blob): Promise<string> {
  const blobWithReaders = blob as Blob & {
    text?: () => Promise<string>
    arrayBuffer?: () => Promise<ArrayBuffer>
  }

  if (typeof blobWithReaders.text === 'function') {
    return blobWithReaders.text()
  }

  if (typeof blobWithReaders.arrayBuffer === 'function') {
    const buffer = await blobWithReaders.arrayBuffer()
    return new TextDecoder().decode(buffer)
  }

  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
        return
      }
      resolve(new TextDecoder().decode(reader.result as ArrayBuffer))
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob export payload'))
    reader.readAsText(blob)
  })
}

async function openFakeCanvasDb(): Promise<FakeIDBDatabase> {
  return await new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open('magicpot-canvas', 2) as unknown as {
      result?: FakeIDBDatabase
      onupgradeneeded?: () => void
      onsuccess?: () => void
      onerror?: () => void
      error?: unknown
    }
    request.onupgradeneeded = () => {
      const db = request.result as FakeIDBDatabase
      if (!db.objectStoreNames.contains('canvas-items')) {
        db.createObjectStore('canvas-items')
      }
      if (!db.objectStoreNames.contains('canvas-blobs')) {
        db.createObjectStore('canvas-blobs')
      }
    }
    request.onsuccess = () => resolve(request.result as FakeIDBDatabase)
    request.onerror = () => reject(request.error ?? new Error('Failed to open fake IndexedDB'))
  })
}

async function seedCanvasMetadataStore(storeKey: string, payload: unknown): Promise<void> {
  const db = await openFakeCanvasDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('canvas-items', 'readwrite') as FakeIDBTransaction
    tx.objectStore('canvas-items').put(payload, storeKey)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(new Error('Failed to seed fake canvas metadata'))
  })
  db.close()
}

function createCanvasItem(overrides: Partial<CanvasItem> = {}): CanvasItem {
  return {
    id: 'text-1',
    type: 'text',
    x: 40,
    y: 60,
    width: 220,
    height: 80,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false,
    text: 'MagicPot provenance',
    fontSize: 18,
    fontFamily: 'IBM Plex Sans',
    fill: '#111111',
    provenance: {
      kind: 'figma',
      sourceFileName: 'LandingPage.fig',
      sourceDocumentId: 'file-42',
      sourceNodeId: 'node-7',
      sourceNodeName: 'Hero Card',
      importedAt: '2026-03-28T06:45:00.000Z',
      bridgeTraceId: 'bridge-figma-1'
    },
    ...overrides
  } as CanvasItem
}

function createCanvasGroup(overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id: 'group-1',
    name: 'Imported group',
    itemIds: ['text-1'],
    createdAt: '2026-03-28T06:45:00.000Z',
    provenance: {
      kind: 'psd',
      sourceFileName: 'LandingPage.psd',
      sourceNodeName: 'Card Stack',
      importedAt: '2026-03-28T06:45:05.000Z'
    },
    ...overrides
  }
}

function createCanvasGroupBranch(overrides: Partial<CanvasGroupBranch> = {}): CanvasGroupBranch {
  return {
    id: 'branch-1',
    name: '2D',
    createdAt: '2026-03-28T06:45:02.000Z',
    ...overrides
  }
}

/**
 * The main-side autosave mirror calls (copyCanvasMirrorAsset, writeCanvasMirrorAsset,
 * listCanvasMirrorAssets, pruneCanvasMirrorAssets) over an in-memory win32 file map.
 * Like main, they resolve <autoSaveRoot>/<projectDirName>/assets/<assetFileName> and
 * publish an asset file once: a file that is already there is kept, never rewritten.
 * Prune removes nothing (main keeps freshly written files for a grace period).
 */
function createMainSideCanvasMirrorCalls(
  binaryFiles: Map<string, Uint8Array>,
  autoSaveRoot: string
) {
  const assetPath = (projectDirName: string, assetFileName: string): string =>
    path.win32.join(autoSaveRoot, projectDirName, 'assets', assetFileName)
  const publish = (target: string, data: Uint8Array) => {
    const existing = binaryFiles.get(target)
    if (existing) return { status: 'exists' as const, sizeBytes: existing.byteLength }
    binaryFiles.set(target, new Uint8Array(data))
    return { status: 'written' as const, sizeBytes: data.byteLength }
  }
  return {
    copyCanvasMirrorAsset: vi.fn(
      async ({
        projectDirName,
        assetFileName,
        sourcePath
      }: {
        projectDirName: string
        assetFileName: string
        sourcePath: string
      }) => {
        const data = binaryFiles.get(path.win32.normalize(sourcePath.replaceAll('/', '\\')))
        if (!data) throw new Error(`File not found: ${sourcePath}`)
        return publish(assetPath(projectDirName, assetFileName), data)
      }
    ),
    writeCanvasMirrorAsset: vi.fn(
      async ({
        projectDirName,
        assetFileName,
        data
      }: {
        projectDirName: string
        assetFileName: string
        data: Uint8Array
      }) => publish(assetPath(projectDirName, assetFileName), data)
    ),
    listCanvasMirrorAssets: vi.fn(async ({ projectDirName }: { projectDirName: string }) => {
      const prefix = `${path.win32.join(autoSaveRoot, projectDirName, 'assets')}\\`
      return {
        assetFileNames: [...binaryFiles.keys()]
          .filter(
            (fullPath) =>
              fullPath.startsWith(prefix) && !fullPath.slice(prefix.length).includes('\\')
          )
          .map((fullPath) => fullPath.slice(prefix.length))
      }
    }),
    pruneCanvasMirrorAssets: vi.fn(async () => ({
      removedAssetFileNames: [],
      removedSnapshotDirNames: []
    }))
  }
}

/** sha256 hex of bytes, computed independently of the code under test. */
function sha256HexOfBytes(bytes: Uint8Array | ArrayBuffer): string {
  return createHash('sha256')
    .update(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    .digest('hex')
}

/**
 * Asserts that a project-file asset reference is C1's content-addressed name for
 * these bytes: assets/b-<first 40 hex digits of their SHA-256><source extension>,
 * which is neither the source itself nor the old per-item name that was overwritten
 * in place.
 */
function expectContentAddressedAssetRef(
  ref: string | undefined,
  expected: { bytes: Uint8Array | ArrayBuffer; extension: string; sourceSrc: string }
): string {
  expect(ref).toMatch(/^assets\/[bfu]-[0-9a-f]{40}\.[a-z0-9]{1,16}$/)
  expect(ref?.endsWith(expected.extension)).toBe(true)
  expect(ref).not.toBe(expected.sourceSrc)
  expect(ref).not.toContain('assets/images/')
  const digest = sha256HexOfBytes(expected.bytes)
  expect(ref).toBe(`assets/b-${digest.slice(0, 40)}${expected.extension}`)
  return ref as string
}

/** local-media URL of a win32 path, in the form the loader restores (forward slashes). */
function toExpectedLocalMediaUrl(win32Path: string): string {
  return `local-media:///${win32Path.replaceAll('\\', '/')}`
}

describe('canvasStorage provenance metadata', () => {
  const originalIndexedDb = globalThis.indexedDB
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  const originalFetch = globalThis.fetch
  const originalGlobalImage = globalThis.Image
  const originalWindowApi = window.api
  const originalWindowPath = window.path

  beforeEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFakeIndexedDB()
    })
    URL.createObjectURL = vi.fn(() => 'blob:mock-export')
    URL.revokeObjectURL = vi.fn()
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: undefined as unknown as Window['api']
    })
    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: undefined as unknown as Window['path']
    })
    localStorage.clear()
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: originalIndexedDb
    })
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: originalFetch
    })
    Object.defineProperty(globalThis, 'Image', {
      configurable: true,
      writable: true,
      value: originalGlobalImage
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: originalWindowApi
    })
    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: originalWindowPath
    })
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('persists provenance metadata through saveCanvasItems and loadCanvasItems', async () => {
    const items = [createCanvasItem()]
    const groups = [createCanvasGroup()]
    const groupBranches = [createCanvasGroupBranch()]

    await saveCanvasItems(items, 'provenance-test', groups, groupBranches)
    const restored = await loadCanvasItems('provenance-test')

    expect(restored.items).toEqual(items)
    expect(restored.groups).toEqual(groups)
    expect(restored.groupBranches).toEqual(groupBranches)
  })

  it('persists legacy local-file identity but strips session identity and thumbnail derivatives', async () => {
    const localFileIdentity = {
      version: 1 as const,
      kind: 'local-file' as const,
      canonicalPath: 'C:\\assets\\original.png',
      sourceKey: 'local-file:C:\\assets\\original.png',
      sizeBytes: 12,
      lastModifiedMs: 123,
      mimeType: 'image/png',
      fileName: 'original.png',
      cacheKey: 'local-cache-key',
      cacheRootDir: 'C:\\cache'
    }
    const sessionIdentity = {
      version: 1 as const,
      kind: 'session-blob' as const,
      sourceKey: 'session:temporary-source',
      sizeBytes: 12,
      mimeType: 'image/png',
      fileName: 'temporary.png',
      cacheKey: 'session-cache-key'
    }
    const thumbnailSet = {
      version: 1 as const,
      cacheKey: 'session-cache-key',
      sourceIdentity: sessionIdentity,
      levels: [
        {
          maxSide: 128 as const,
          src: 'blob:spatial-tile-runtime',
          filename: 'tile-128.webp',
          mimeType: 'image/webp' as const,
          width: 128,
          height: 64,
          sizeBytes: 16
        }
      ],
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z'
    }
    const item = {
      ...createCanvasItem({
        id: 'image-identity-compat',
        type: 'image',
        src: 'blob:runtime-source',
        sourceWidth: 200,
        sourceHeight: 100,
        fileName: 'original.png'
      }),
      sourceIdentity: localFileIdentity,
      sourceFile: new Blob(['original'], { type: 'image/png' }),
      thumbnailSet
    } as unknown as CanvasItem
    const sessionItem = {
      ...item,
      id: 'image-session-compat',
      sourceIdentity: sessionIdentity,
      sourceFile: new Blob(['session'], { type: 'image/png' })
    } as unknown as CanvasItem

    await saveCanvasItems([item, sessionItem], 'identity-compat-test')
    const restored = await loadCanvasItems('identity-compat-test')

    expect(restored.items[0]).toMatchObject({
      sourceIdentity: localFileIdentity,
      src: 'blob:mock-export'
    })
    expect(restored.items[0]).not.toHaveProperty('thumbnailSet')
    expect(restored.items[1]).not.toHaveProperty('sourceIdentity')
    expect(restored.items[1]).not.toHaveProperty('thumbnailSet')

    const db = await openFakeCanvasDb()
    const persisted = await new Promise<unknown>((resolve) => {
      const request = db
        .transaction('canvas-items', 'readonly')
        .objectStore('canvas-items')
        .get('identity-compat-test')
      request.onsuccess = () => resolve(request.result)
    })
    // Binaries are stored under the content key recorded on each item.
    const persistedAssetKeys = (
      persisted as { items: Array<{ id: string; assetKey: string }> }
    ).items.map((persistedItem) => persistedItem.assetKey)
    const blobStore = db.transaction('canvas-blobs', 'readonly').objectStore('canvas-blobs')
    const readBlobEntry = (assetKey: string): Promise<{ data: ArrayBuffer; mimeType: string }> =>
      new Promise((resolve) => {
        const request = blobStore.get(`identity-compat-test::canvas::asset::${assetKey}`)
        request.onsuccess = () => resolve(request.result as { data: ArrayBuffer; mimeType: string })
      })
    const localBlobEntry = await readBlobEntry(persistedAssetKeys[0])
    const sessionBlobEntry = await readBlobEntry(persistedAssetKeys[1])
    expect(localBlobEntry.mimeType).toBe('image/png')
    expect(sessionBlobEntry.mimeType).toBe('image/png')
    expect(new TextDecoder().decode(localBlobEntry.data)).toBe('original')
    expect(new TextDecoder().decode(sessionBlobEntry.data)).toBe('session')
    db.close()
    expect((persisted as { items: Array<Record<string, unknown>> }).items).toHaveLength(2)
    expect((persisted as { items: Array<Record<string, unknown>> }).items[0]).toMatchObject({
      sourceIdentity: localFileIdentity,
      src: ''
    })
    expect((persisted as { items: Array<Record<string, unknown>> }).items[0]).not.toHaveProperty(
      'thumbnailSet'
    )
    expect((persisted as { items: Array<Record<string, unknown>> }).items[1]).not.toHaveProperty(
      'thumbnailSet'
    )
  })

  it('keeps legacy local-file source semantics readable without a thumbnail derivative', async () => {
    const legacyItem = {
      ...createCanvasItem({
        id: 'legacy-local-file',
        type: 'image',
        src: 'local-file:///C:/assets/original.png'
      }),
      sourceIdentity: {
        kind: 'local-file',
        canonicalPath: 'C:\\assets\\original.png',
        sizeBytes: 12,
        cacheKey: 'legacy-local-cache'
      }
    } as unknown as CanvasItem

    const legacyPayload: unknown = { items: [legacyItem] }
    await seedCanvasMetadataStore('legacy-local-file-test', legacyPayload)
    const restored = await loadCanvasItems('legacy-local-file-test')

    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      src: 'local-file:///C:/assets/original.png',
      sourceIdentity: { kind: 'local-file', canonicalPath: 'C:\\assets\\original.png' }
    })
    expect(restored.items[0]).not.toHaveProperty('thumbnailSet')
  })

  it('strips full-image identity crop from unrelated image persistence payloads', async () => {
    const items = [
      {
        id: 'image-1',
        type: 'image',
        x: 32,
        y: 48,
        width: 82,
        height: 82,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'data:image/png;base64,AAAA',
        fileName: 'identity.png',
        sourceWidth: 82,
        sourceHeight: 82,
        crop: {
          x: 0,
          y: 0,
          width: 82,
          height: 82
        },
        // The crop was confirmed on these exact bytes ('AAAA' = three zero bytes).
        cropSource: {
          version: 1,
          origin: 'confirm',
          width: 82,
          height: 82,
          sizeBytes: 3,
          sha256: createHash('sha256').update(Buffer.from('AAAA', 'base64')).digest('hex')
        }
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'identity-crop-test')
    const restored = await loadCanvasItems('identity-crop-test')

    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).not.toHaveProperty('crop')
  })

  it('round trips an unknown-size cropped image without exposing the original full source', async () => {
    // The 200x200 source is a synthetic scenario; no PNG decode or real disk is involved.
    const originalSrc = 'data:image/png;base64,c3ludGhldGlj'
    const common = {
      type: 'image' as const,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 0,
      locked: false,
      src: originalSrc,
      fileName: 'synthetic.png'
    }
    const crop = { x: 0, y: 0, width: 100, height: 100 }
    const items: CanvasItem[] = [
      { ...common, id: 'unknown-source-crop', crop },
      {
        ...common,
        id: 'known-identity',
        sourceWidth: 200,
        sourceHeight: 200,
        crop: { x: 0, y: 0, width: 200, height: 200 },
        // Confirmed on the synthetic bytes: only a record proves an identity crop.
        cropSource: {
          version: 1,
          origin: 'confirm',
          width: 200,
          height: 200,
          sizeBytes: 9,
          sha256: createHash('sha256').update(Buffer.from('c3ludGhldGlj', 'base64')).digest('hex')
        }
      },
      { ...common, id: 'uncropped' }
    ]
    await saveCanvasItems(items, 'isolated-unknown-source-crop')
    const restored = await loadCanvasItems('isolated-unknown-source-crop')
    expect(restored.items).toHaveLength(3)
    const [unknown, identity, uncropped] = restored.items
    expect(identity).not.toHaveProperty('crop')
    expect(identity).toMatchObject({ id: 'known-identity', src: originalSrc })
    expect(uncropped).not.toHaveProperty('crop')
    expect(uncropped).toMatchObject({ id: 'uncropped', src: originalSrc })
    expect(unknown).toMatchObject({ id: 'unknown-source-crop', src: originalSrc, crop })
    expect(items[0]).toMatchObject({ src: originalSrc, crop })
  })

  describe('crop source records', () => {
    // 'c3ludGhldGlj' = the 9 bytes "synthetic"; the 200x200 size is synthetic, nothing is decoded.
    const syntheticSrc = 'data:image/png;base64,c3ludGhldGlj'
    const syntheticSha256 = createHash('sha256').update('synthetic').digest('hex')
    const fullCrop = { x: 0, y: 0, width: 200, height: 200 }
    const createRecord = (overrides: Record<string, unknown> = {}) => ({
      version: 1 as const,
      origin: 'confirm' as const,
      width: 200,
      height: 200,
      sizeBytes: 9,
      sha256: syntheticSha256,
      ...overrides
    })
    const createCroppedImage = (overrides: Record<string, unknown> = {}): CanvasItem =>
      ({
        id: 'record-image',
        type: 'image',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 0,
        locked: false,
        src: syntheticSrc,
        fileName: 'synthetic.png',
        sourceWidth: 200,
        sourceHeight: 200,
        crop: fullCrop,
        cropSource: createRecord(),
        ...overrides
      }) as unknown as CanvasItem

    async function saveAndLoad(item: CanvasItem, storeKey: string): Promise<CanvasItem> {
      await saveCanvasItems([item], storeKey)
      const restored = await loadCanvasItems(storeKey)
      expect(restored.items).toHaveLength(1)
      return restored.items[0]
    }

    it('keeps an identity crop whose record has origin reopen, with the record', async () => {
      const record = createRecord({ origin: 'reopen' })
      const restored = await saveAndLoad(
        createCroppedImage({ cropSource: record }),
        'record-reopen-identity'
      )
      expect(restored).toMatchObject({ src: syntheticSrc, crop: fullCrop, cropSource: record })
    })

    it('keeps a confirmed identity crop on an item without an explicit source size', async () => {
      const {
        sourceWidth: _sourceWidth,
        sourceHeight: _sourceHeight,
        ...withoutSourceSize
      } = createCroppedImage() as CanvasItem & { sourceWidth?: number; sourceHeight?: number }
      const restored = await saveAndLoad(
        withoutSourceSize as CanvasItem,
        'record-identity-without-source-size'
      )
      expect(restored).toMatchObject({
        src: syntheticSrc,
        crop: fullCrop,
        cropSource: createRecord()
      })
      expect(restored).not.toHaveProperty('sourceWidth')
    })

    it('keeps a confirmed identity crop whose source size differs from the record', async () => {
      const restored = await saveAndLoad(
        createCroppedImage({ sourceWidth: 400, sourceHeight: 400 }),
        'record-identity-other-source-size'
      )
      expect(restored).toMatchObject({ crop: fullCrop, cropSource: createRecord() })
    })

    it('keeps a confirmed partial crop and its record verbatim', async () => {
      const crop = { x: 10, y: 20, width: 50, height: 60 }
      const restored = await saveAndLoad(createCroppedImage({ crop }), 'record-partial-crop')
      expect(restored).toMatchObject({ src: syntheticSrc, crop, cropSource: createRecord() })
    })

    it('drops a malformed record on save and keeps the crop unverified', async () => {
      const malformedRecords: unknown[] = [
        createRecord({ version: 2 }),
        createRecord({ origin: 'import' }),
        createRecord({ width: 0 }),
        createRecord({ sizeBytes: 1.5 }),
        createRecord({ sha256: syntheticSha256.toUpperCase() }),
        createRecord({ extra: true }),
        null,
        'confirm'
      ]
      for (const [index, cropSource] of malformedRecords.entries()) {
        const restored = await saveAndLoad(
          createCroppedImage({ cropSource }),
          `record-malformed-save-${index}`
        )
        expect(restored).toMatchObject({ src: syntheticSrc, crop: fullCrop })
        expect(restored).not.toHaveProperty('cropSource')
      }
    })

    const partialCrop = { x: 10, y: 20, width: 50, height: 60 }

    async function exportToJson(items: CanvasItem[]): Promise<{ items: CanvasItem[] }> {
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      const capturedBlobs: Blob[] = []
      URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
        capturedBlobs.push(blob as Blob)
        return 'blob:mock-export'
      })
      await exportCanvasFile(items, 'crop-record.mpcanvas')
      expect(capturedBlobs).toHaveLength(1)
      return JSON.parse(await readBlobAsText(capturedBlobs[0])) as { items: CanvasItem[] }
    }

    async function importJson(json: unknown): Promise<CanvasItem[]> {
      const file = { text: async () => JSON.stringify(json) } as File
      return (await importCanvasFile(file)).items
    }

    it('drops a malformed record stored in IndexedDB on load and keeps the crop', async () => {
      const valid = createCroppedImage({ id: 'valid-record', crop: partialCrop })
      const malformed = createCroppedImage({
        id: 'malformed-record',
        crop: partialCrop,
        cropSource: createRecord({ sha256: 'not-a-sha256' })
      })
      await seedCanvasMetadataStore('record-malformed-idb', { items: [valid, malformed] })

      const restored = await loadCanvasItems('record-malformed-idb')

      expect(restored.items).toHaveLength(2)
      expect(restored.items[0]).toMatchObject({
        id: 'valid-record',
        crop: partialCrop,
        cropSource: createRecord()
      })
      expect(restored.items[1]).toMatchObject({ id: 'malformed-record', crop: partialCrop })
      expect(restored.items[1]).not.toHaveProperty('cropSource')
    })

    it('keeps a record through save, load, .mpcanvas export and import', async () => {
      const restored = await saveAndLoad(
        createCroppedImage({ crop: partialCrop }),
        'record-round-trip'
      )
      expect(restored).toMatchObject({ crop: partialCrop, cropSource: createRecord() })

      const exported = await exportToJson([restored])
      expect(exported.items[0]).toMatchObject({ crop: partialCrop, cropSource: createRecord() })

      const imported = await importJson(exported)
      expect(imported).toHaveLength(1)
      expect(imported[0]).toMatchObject({
        id: 'record-image',
        sourceWidth: 200,
        sourceHeight: 200,
        crop: partialCrop,
        cropSource: createRecord()
      })
    })

    it('drops a malformed record in an imported .mpcanvas and keeps the crop', async () => {
      const exported = await exportToJson([
        createCroppedImage({ id: 'tampered-hash', crop: partialCrop }),
        createCroppedImage({ id: 'tampered-keys', crop: partialCrop }),
        createCroppedImage({ id: 'untouched', crop: partialCrop })
      ])
      const [tamperedHash, tamperedKeys] = exported.items as unknown as Array<
        Record<string, unknown>
      >
      // A forged record with a wider space, or an extra key, is not a record.
      tamperedHash.cropSource = createRecord({ width: 4000, sha256: 'A'.repeat(64) })
      tamperedKeys.cropSource = { ...createRecord(), trusted: true }

      const imported = await importJson(exported)

      expect(imported).toHaveLength(3)
      for (const item of imported.slice(0, 2)) {
        expect(item).toMatchObject({ crop: partialCrop, sourceWidth: 200, sourceHeight: 200 })
        expect(item).not.toHaveProperty('cropSource')
      }
      expect(imported[2]).toMatchObject({
        id: 'untouched',
        crop: partialCrop,
        cropSource: createRecord()
      })
    })

    it('drops a malformed record when restoring from the project mirror and keeps the crop', async () => {
      const exported = await exportToJson([
        createCroppedImage({ id: 'mirror-malformed', crop: partialCrop }),
        createCroppedImage({ id: 'mirror-valid', crop: partialCrop })
      ])
      ;(exported.items[0] as unknown as Record<string, unknown>).cropSource = createRecord({
        origin: 'mirror'
      })
      const mirrorJson = JSON.stringify(exported)
      const autoSaveRoot = 'C:\\mock-user-data\\AutoSave'
      const readTextFile = vi.fn(async ({ fullPath }: { fullPath: string }) => {
        if (!fullPath.startsWith(autoSaveRoot) || !fullPath.endsWith('project.mpcanvas')) {
          throw new Error(`File not found: ${fullPath}`)
        }
        return { content: mirrorJson, filename: path.win32.basename(fullPath) }
      })
      Object.defineProperty(window, 'path', {
        configurable: true,
        writable: true,
        value: {
          join: (...segments: string[]) => path.win32.join(...segments),
          basename: (targetPath: string) => path.win32.basename(targetPath),
          dirname: (targetPath: string) => path.win32.dirname(targetPath)
        } as unknown as Window['path']
      })
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: {
          svcState: {
            getUserDataDirectoryState: vi.fn(async () => ({ state: { autoSaveRoot } }))
          },
          svcFs: { readTextFile }
        } as unknown as Window['api']
      })

      const restored = await loadCanvasItems('record-mirror-restore')

      expect(readTextFile).toHaveBeenCalled()
      expect(restored.items).toHaveLength(2)
      expect(restored.items[0]).toMatchObject({ id: 'mirror-malformed', crop: partialCrop })
      expect(restored.items[0]).not.toHaveProperty('cropSource')
      expect(restored.items[1]).toMatchObject({
        id: 'mirror-valid',
        crop: partialCrop,
        cropSource: createRecord()
      })
    })
  })

  it('preserves persisted stale-hint crops despite a thumbnail matching the stale dimensions', async () => {
    // Synthetic scenario: original src represents 200x200; neither src nor thumbnail is decoded.
    const src = 'data:image/png;base64,c3ludGhldGlj'
    const thumbnail = document.createElement('img')
    Object.defineProperty(thumbnail, 'naturalWidth', { value: 100 })
    Object.defineProperty(thumbnail, 'naturalHeight', { value: 100 })
    const crop = { x: 0, y: 0, width: 100, height: 100 }
    const common = {
      type: 'image' as const,
      src,
      fileName: 'original.png',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 0,
      locked: false
    }
    const items: CanvasItem[] = [
      { ...common, id: 'stale-hint', sourceWidth: 100, sourceHeight: 100, image: thumbnail, crop },
      { ...common, id: 'known-original', sourceWidth: 200, sourceHeight: 200, crop: { ...crop } }
    ]
    await saveCanvasItems(items, 'isolated-stale-source-hint')
    const restored = await loadCanvasItems('isolated-stale-source-hint')
    expect(restored.items).toHaveLength(2)
    expect(restored.items[1]).toMatchObject({ id: 'known-original', src, crop })
    expect(restored.items[0]).toMatchObject({ id: 'stale-hint', src, crop })
    expect(items[0]).toMatchObject({ src, crop, image: thumbnail })
  })

  it('writes provenance metadata into .mpcanvas exports and restores it on import', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const capturedBlobs: Blob[] = []
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob)
      return 'blob:mock-export'
    })

    const items = [createCanvasItem()]
    const groups = [createCanvasGroup()]
    const groupBranches = [createCanvasGroupBranch()]

    await exportCanvasFile(
      items,
      'provenance.mpcanvas',
      undefined,
      false,
      groups,
      null,
      groupBranches
    )

    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(capturedBlobs).toHaveLength(1)

    const exportedJson = JSON.parse(await readBlobAsText(capturedBlobs[0])) as {
      version: number
      storageMode?: string
      items: CanvasItem[]
      groups: CanvasGroup[]
      groupBranches: CanvasGroupBranch[]
    }

    expect(exportedJson.version).toBe(CANVAS_FILE_VERSION)
    expect(exportedJson.storageMode).toBe('embedded')
    expect(exportedJson.items[0].provenance).toEqual(items[0].provenance)
    expect(exportedJson.groups[0].provenance).toEqual(groups[0].provenance)
    expect(exportedJson.groupBranches[0]).toEqual(groupBranches[0])

    const file = {
      text: async () => JSON.stringify(exportedJson)
    } as File
    const imported = await importCanvasFile(file)

    expect(imported.items[0].provenance).toEqual(items[0].provenance)
    expect(imported.groups[0].provenance).toEqual(groups[0].provenance)
    expect(imported.groupBranches[0]).toEqual(groupBranches[0])
  })

  it('keeps default .mpcanvas exports limited to canvas data and embedded assets', async () => {
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const capturedBlobs: Blob[] = []
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob)
      return 'blob:ordinary-export'
    })

    localStorage.setItem('qapp.currentQAppKey', 'global-qapp')
    localStorage.setItem('qapp.currentQAppKey.canvas-share-test', 'canvas-qapp')

    await exportCanvasFile([createCanvasItem()], 'ordinary.mpcanvas', 'canvas-share-test')

    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(capturedBlobs).toHaveLength(1)

    const exportedJson = JSON.parse(await readBlobAsText(capturedBlobs[0])) as Record<
      string,
      unknown
    >

    expect(exportedJson.storageMode).toBe('embedded')
    expect(exportedJson.items).toBeDefined()
    expect(exportedJson).not.toHaveProperty('currentQAppKey')
    expect(exportedJson).not.toHaveProperty('qAppCache')
  })

  it('revokes earlier restored URLs when object URL creation fails partway', async () => {
    const createObjectUrlError = new Error('object URL creation failed')
    URL.createObjectURL = vi
      .fn()
      .mockReturnValueOnce('blob:restored-first')
      .mockImplementationOnce(() => {
        throw createObjectUrlError
      }) as typeof URL.createObjectURL

    const data = {
      magic: 'MAGICPOT_CANVAS',
      version: CANVAS_FILE_VERSION,
      createdAt: '2026-04-01T00:00:00.000Z',
      items: [],
      blobs: {
        first: { base64: 'AQ==', mimeType: 'application/octet-stream' },
        second: { base64: 'Ag==', mimeType: 'application/octet-stream' }
      }
    }

    await expect(
      importCanvasFile({ text: async () => JSON.stringify(data) } as unknown as File)
    ).rejects.toBe(createObjectUrlError)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:restored-first')
  })

  it('rejects malformed items before restoring URLs or persisting embedded assets', async () => {
    const decode = vi.spyOn(globalThis, 'atob')
    const databaseOpen = vi.spyOn(globalThis.indexedDB, 'open')
    const legacyPath = vi.fn<() => string>(() => 'C:\\synthetic\\invalid.mpcanvas')

    const data = {
      magic: 'MAGICPOT_CANVAS',
      version: CANVAS_FILE_VERSION,
      createdAt: '2026-04-01T00:00:00.000Z',
      items: [null],
      blobs: {
        first: { base64: 'AQ==', mimeType: 'application/octet-stream' },
        second: { base64: 'Ag==', mimeType: 'application/octet-stream' }
      }
    }
    const file = {
      text: async () => JSON.stringify(data)
    } as unknown as File
    Object.defineProperty(file, 'path', { get: legacyPath })

    await expect(importCanvasFile(file)).rejects.toThrowError(
      'Invalid or oversized MagicPot canvas import'
    )
    expect(legacyPath).not.toHaveBeenCalled()
    expect(decode).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    expect(databaseOpen).not.toHaveBeenCalled()
  })

  it('ignores legacy quick-app state during default .mpcanvas imports', async () => {
    const qAppSwitchEvents: string[] = []
    const handleQAppSwitch = (event: Event) => {
      qAppSwitchEvents.push((event as CustomEvent<{ qAppKey?: string }>).detail?.qAppKey || '')
    }
    window.addEventListener('qapp:switch', handleQAppSwitch)

    const legacyData = {
      magic: 'MAGICPOT_CANVAS',
      version: 7,
      createdAt: '2026-04-01T00:00:00.000Z',
      items: [createCanvasItem()],
      currentQAppKey: 'legacy-qapp',
      qAppCache: {
        'legacy-qapp': {
          cfg: { key: 'legacy-qapp' },
          workflow: {},
          formState: {}
        }
      }
    }

    try {
      const imported = await importCanvasFile({
        text: async () => JSON.stringify(legacyData)
      } as File)

      expect(imported.items).toHaveLength(1)
      expect(imported.qAppKey).toBeUndefined()
      expect(localStorage.getItem('qapp.currentQAppKey')).toBeNull()
      expect(qAppSwitchEvents).toEqual([])
    } finally {
      window.removeEventListener('qapp:switch', handleQAppSwitch)
    }
  })

  it('reuses the last Save As path for subsequent saves before falling back to the project mirror', async () => {
    const saveTargets: string[] = []
    const saveImageToPathSpy = vi.fn(async ({ outputPath, filename }) => {
      const fullPath = path.win32.join(outputPath, filename)
      saveTargets.push(fullPath)
      return { success: true, fullPath }
    })
    const writeTextFileSpy = vi.fn(async ({ outputPath, filename, content }) => ({
      success: true,
      fullPath: path.win32.join(outputPath, filename),
      content
    }))
    const showSaveDialogSpy = vi.fn(async () => ({
      canceled: false,
      filePath: 'C:\\exports\\hero-custom.mpcanvas'
    }))

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcDialog: {
          showSaveDialog: showSaveDialogSpy
        },
        svcFs: {
          saveImageToPath: saveImageToPathSpy,
          writeTextFile: writeTextFileSpy
        }
      } as unknown as Window['api']
    })

    const items = [createCanvasItem()]
    await exportCanvasFile(items, 'hero.mpcanvas', 'photoshop-save-test', true)
    await exportCanvasFile(items, 'hero.mpcanvas', 'photoshop-save-test', false)

    expect(localStorage.getItem('canvas.savePath.photoshop-save-test')).toBe(
      'C:\\exports\\hero-custom.mpcanvas'
    )
    expect(showSaveDialogSpy).toHaveBeenCalledTimes(1)
    expect(saveImageToPathSpy).toHaveBeenCalledTimes(2)
    expect(saveTargets).toEqual([
      'C:\\exports\\hero-custom.mpcanvas',
      'C:\\exports\\hero-custom.mpcanvas'
    ])
    expect(writeTextFileSpy).not.toHaveBeenCalled()
  })

  it('opens Save As instead of silently writing the project mirror when no document path is bound yet', async () => {
    const saveTargets: string[] = []
    const saveImageToPathSpy = vi.fn(async ({ outputPath, filename }) => {
      const fullPath = path.win32.join(outputPath, filename)
      saveTargets.push(fullPath)
      return { success: true, fullPath }
    })
    const writeTextFileSpy = vi.fn(async ({ outputPath, filename, content }) => ({
      success: true,
      fullPath: path.win32.join(outputPath, filename),
      content
    }))
    const showSaveDialogSpy = vi.fn(async () => ({
      canceled: false,
      filePath: 'C:\\exports\\fresh-save.mpcanvas'
    }))

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcDialog: {
          showSaveDialog: showSaveDialogSpy
        },
        svcFs: {
          saveImageToPath: saveImageToPathSpy,
          writeTextFile: writeTextFileSpy
        }
      } as unknown as Window['api']
    })

    const items = [createCanvasItem()]
    await exportCanvasFile(items, 'hero.mpcanvas', 'photoshop-first-save', false)

    expect(showSaveDialogSpy).toHaveBeenCalledTimes(1)
    expect(saveTargets).toEqual(['C:\\exports\\fresh-save.mpcanvas'])
    expect(writeTextFileSpy).not.toHaveBeenCalled()
    expect(localStorage.getItem('canvas.savePath.photoshop-first-save')).toBe(
      'C:\\exports\\fresh-save.mpcanvas'
    )
  })

  it('exports a standalone .mpcanvas file without overwriting the remembered save target', async () => {
    const saveTargets: string[] = []
    const saveImageToPathSpy = vi.fn(async ({ outputPath, filename }) => {
      const fullPath = path.win32.join(outputPath, filename)
      saveTargets.push(fullPath)
      return { success: true, fullPath }
    })
    const showSaveDialogSpy = vi.fn(async () => ({
      canceled: false,
      filePath: 'C:\\exports\\share-copy.mpcanvas'
    }))

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcDialog: {
          showSaveDialog: showSaveDialogSpy
        },
        svcFs: {
          saveImageToPath: saveImageToPathSpy,
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => ({
            success: true,
            fullPath: path.win32.join(outputPath, filename),
            content
          }))
        }
      } as unknown as Window['api']
    })

    localStorage.setItem(
      'canvas.savePath.photoshop-export-test',
      'C:\\work\\bound-document.mpcanvas'
    )

    await exportCanvasFileAsStandalone(
      [createCanvasItem()],
      'hero.mpcanvas',
      'photoshop-export-test'
    )

    expect(showSaveDialogSpy).toHaveBeenCalledTimes(1)
    expect(saveTargets).toEqual(['C:\\exports\\share-copy.mpcanvas'])
    expect(localStorage.getItem('canvas.savePath.photoshop-export-test')).toBe(
      'C:\\work\\bound-document.mpcanvas'
    )

    await exportCanvasFile([createCanvasItem()], 'hero.mpcanvas', 'photoshop-export-test', false)

    expect(saveTargets).toEqual([
      'C:\\exports\\share-copy.mpcanvas',
      'C:\\work\\bound-document.mpcanvas'
    ])
    expect(showSaveDialogSpy).toHaveBeenCalledTimes(1)
  })

  it('persists and restores blob-backed generated images', async () => {
    const blobPayload = new TextEncoder().encode('png-binary').buffer
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== 'blob:image-source') {
        return {
          ok: false,
          arrayBuffer: async () => new ArrayBuffer(0)
        } as Response
      }

      return {
        ok: true,
        arrayBuffer: async () => blobPayload.slice(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    URL.createObjectURL = vi.fn(() => 'blob:restored-image') as typeof URL.createObjectURL

    const items = [
      {
        id: 'image-blob-1',
        type: 'image',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:image-source',
        fileName: 'generated-image.png'
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'blob-image-test')
    const restored = await loadCanvasItems('blob-image-test')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'image-blob-1',
      type: 'image',
      fileName: 'generated-image.png',
      src: 'blob:restored-image'
    })
  })

  it('persists generated images from Comfy metadata when the canvas blob URL is no longer readable', async () => {
    const comfyPayload = new TextEncoder().encode('comfy-output-binary')
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        arrayBuffer: async () => new ArrayBuffer(0)
      } as Response
    })
    const getView = vi.fn(async () => ({ result: comfyPayload }))
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcComfy: {
          getView
        }
      } as unknown as Window['api']
    })
    URL.createObjectURL = vi.fn(() => 'blob:restored-comfy-image') as typeof URL.createObjectURL

    const items = [
      {
        id: 'image-comfy-1',
        type: 'image',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:revoked-image-source',
        fileName: 'generated-image.png',
        fileItem: {
          filename: 'generated-image.png',
          type: 'output'
        }
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'comfy-fallback-test')
    const restored = await loadCanvasItems('comfy-fallback-test')

    expect(fetchMock).toHaveBeenCalled()
    expect(getView).toHaveBeenCalledWith({
      filename: 'generated-image.png',
      type: 'output'
    })
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'image-comfy-1',
      type: 'image',
      src: 'blob:restored-comfy-image'
    })
  })

  it('persists qApp sourceFile data when the temporary blob URL is no longer readable', async () => {
    const sourceFile = new Blob([new TextEncoder().encode('qapp-source-binary')], {
      type: 'image/png'
    })
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        arrayBuffer: async () => new ArrayBuffer(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })
    URL.createObjectURL = vi.fn(() => 'blob:restored-qapp-source') as typeof URL.createObjectURL

    const items = [
      {
        id: 'image-qapp-source-1',
        type: 'image',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:revoked-qapp-source',
        fileName: 'qapp-source.png',
        sourceFile
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'qapp-source-file-test')
    const restored = await loadCanvasItems('qapp-source-file-test')

    expect(fetchMock).not.toHaveBeenCalled()
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'image-qapp-source-1',
      type: 'image',
      src: 'blob:restored-qapp-source'
    })
  })

  it('persists media sourceFile data when a video object URL is no longer readable', async () => {
    const sourceFile = new Blob([new TextEncoder().encode('video-source-binary')], {
      type: 'video/mp4'
    })
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        arrayBuffer: async () => new ArrayBuffer(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })
    URL.createObjectURL = vi.fn(() => 'blob:restored-video-source') as typeof URL.createObjectURL

    const items = [
      {
        id: 'video-source-1',
        type: 'video',
        x: 24,
        y: 48,
        width: 320,
        height: 180,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:revoked-video-source',
        fileName: 'clip.mp4',
        sourceFile,
        playing: false,
        muted: true,
        volume: 0.5
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'media-source-file-test')
    const restored = await loadCanvasItems('media-source-file-test')

    expect(fetchMock).not.toHaveBeenCalled()
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'video-source-1',
      type: 'video',
      src: 'blob:restored-video-source'
    })
  })

  it('does not replace a valid snapshot when a blob-backed image cannot persist binary data', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        arrayBuffer: async () => new ArrayBuffer(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })
    URL.createObjectURL = vi.fn(() => 'blob:restored-stable-image') as typeof URL.createObjectURL

    const stableItem = {
      id: 'image-stable-1',
      type: 'image',
      x: 24,
      y: 48,
      width: 320,
      height: 240,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      src: 'blob:stable-source',
      fileName: 'stable.png',
      sourceFile: new Blob([new TextEncoder().encode('stable-binary')], { type: 'image/png' })
    } as CanvasItem
    await saveCanvasItems([stableItem], 'failed-save-consistency-test')

    const brokenItem = {
      ...stableItem,
      src: 'blob:missing-source',
      fileName: 'missing.png',
      sourceFile: undefined
    } as CanvasItem
    await expect(saveCanvasItems([brokenItem], 'failed-save-consistency-test')).rejects.toThrow(
      'binary data could not be persisted'
    )
    const restored = await loadCanvasItems('failed-save-consistency-test')

    expect(errorSpy).toHaveBeenCalled()
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'image-stable-1',
      type: 'image',
      fileName: 'stable.png',
      src: 'blob:restored-stable-image'
    })
  })

  it('keeps blob payloads isolated between canvas store keys', async () => {
    let restoredUrlIndex = 0
    URL.createObjectURL = vi.fn(
      () => `blob:restored-isolated-${++restoredUrlIndex}`
    ) as typeof URL.createObjectURL

    const itemA = {
      id: 'image-canvas-a',
      type: 'image',
      x: 24,
      y: 48,
      width: 320,
      height: 240,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      src: 'blob:canvas-a-source',
      fileName: 'canvas-a.png',
      sourceFile: new Blob([new TextEncoder().encode('canvas-a-binary')], {
        type: 'image/png'
      })
    } as CanvasItem
    const itemB = {
      ...itemA,
      id: 'image-canvas-b',
      src: 'blob:canvas-b-source',
      fileName: 'canvas-b.png',
      sourceFile: new Blob([new TextEncoder().encode('canvas-b-binary')], {
        type: 'image/png'
      })
    } as CanvasItem

    await saveCanvasItems([itemA], 'canvas-a')
    await saveCanvasItems([itemB], 'canvas-b')

    const restoredA = await loadCanvasItems('canvas-a')
    const restoredB = await loadCanvasItems('canvas-b')

    expect(restoredA.items).toHaveLength(1)
    expect(restoredA.items[0]).toMatchObject({ id: 'image-canvas-a', type: 'image' })
    expect(restoredB.items).toHaveLength(1)
    expect(restoredB.items[0]).toMatchObject({ id: 'image-canvas-b', type: 'image' })
  })

  it('clears only the current canvas blob payloads', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:restored-after-clear') as typeof URL.createObjectURL

    const itemA = {
      id: 'image-clear-a',
      type: 'image',
      x: 24,
      y: 48,
      width: 320,
      height: 240,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      src: 'blob:clear-a-source',
      fileName: 'clear-a.png',
      sourceFile: new Blob([new TextEncoder().encode('clear-a-binary')], { type: 'image/png' })
    } as CanvasItem
    const itemB = {
      ...itemA,
      id: 'image-clear-b',
      src: 'blob:clear-b-source',
      fileName: 'clear-b.png',
      sourceFile: new Blob([new TextEncoder().encode('clear-b-binary')], { type: 'image/png' })
    } as CanvasItem

    await saveCanvasItems([itemA], 'clear-canvas-a')
    await saveCanvasItems([itemB], 'clear-canvas-b')
    await clearCanvasItems('clear-canvas-a')

    const restoredA = await loadCanvasItems('clear-canvas-a')
    const restoredB = await loadCanvasItems('clear-canvas-b')

    expect(restoredA.items).toEqual([])
    expect(restoredB.items).toHaveLength(1)
    expect(restoredB.items[0]).toMatchObject({ id: 'image-clear-b', type: 'image' })
  })

  it('restores canvas items from the project canvas file when a new dev origin has an empty IndexedDB', async () => {
    const blobPayload = new TextEncoder().encode('mirror-image-binary').buffer
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== 'blob:mirror-image-source') {
        return {
          ok: false,
          arrayBuffer: async () => new ArrayBuffer(0)
        } as Response
      }

      return {
        ok: true,
        arrayBuffer: async () => blobPayload.slice(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    const textFiles = new Map<string, string>()
    const binaryFiles = new Map<string, Uint8Array>()
    const userDataDir = 'C:\\mock-user-data'
    const mirrorCalls = createMainSideCanvasMirrorCalls(
      binaryFiles,
      path.win32.join(userDataDir, 'AutoSave')
    )

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              content,
              filename: path.win32.basename(fullPath)
            }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaryFiles.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaryFiles.get(fullPath)
            if (!data) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              data,
              filename: path.win32.basename(fullPath)
            }
          }),
          ...mirrorCalls
        }
      } as unknown as Window['api']
    })

    const items = [
      {
        id: 'image-blob-mirror-1',
        type: 'image',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:mirror-image-source',
        fileName: 'generated-image.png'
      } as CanvasItem
    ]

    localStorage.setItem('qapp.currentQAppKey', 'global-qapp')
    localStorage.setItem('qapp.currentQAppKey.mirror-fallback-test', 'project-qapp')

    await saveCanvasItems(items, 'mirror-fallback-test')

    const projectDir = path.win32.join(
      userDataDir,
      'AutoSave',
      '.mirror-fallback-test__mirror-fallback-test'
    )
    const projectCanvasPath = path.win32.join(projectDir, 'project.mpcanvas')
    const readProjectCanvasJson = () =>
      JSON.parse(textFiles.get(projectCanvasPath) || '{}') as {
        storageMode?: string
        blobs?: Record<string, unknown>
        items?: Array<{ src?: string }>
        currentQAppKey?: string
        qAppCache?: Record<string, unknown>
      }
    const projectCanvasJson = readProjectCanvasJson()
    expect(projectCanvasJson.storageMode).toBe('project')
    expect(projectCanvasJson.blobs).toBeUndefined()
    expect(projectCanvasJson.currentQAppKey).toBeUndefined()
    expect(projectCanvasJson.qAppCache).toBeUndefined()
    // Re-expressed for canvas plan C1 (content-addressed mirror): the asset location is
    // read from the committed project file and must be the content key of the bytes.
    const assetRef = expectContentAddressedAssetRef(projectCanvasJson.items?.[0]?.src, {
      bytes: blobPayload,
      extension: '.png',
      sourceSrc: 'blob:mirror-image-source'
    })
    const mirroredAssetPath = path.win32.join(projectDir, ...assetRef.split('/'))
    expect(Array.from(binaryFiles.get(mirroredAssetPath) || [])).toEqual(
      Array.from(new Uint8Array(blobPayload))
    )
    expect(mirrorCalls.writeCanvasMirrorAsset).toHaveBeenCalledTimes(1)
    const binaryFilesAfterFirstSave = new Map(binaryFiles)

    // Saving the same board again keeps the same location and writes no asset bytes.
    await saveCanvasItems(items, 'mirror-fallback-test')
    expect(readProjectCanvasJson().items?.[0]?.src).toBe(assetRef)
    expect(mirrorCalls.writeCanvasMirrorAsset).toHaveBeenCalledTimes(1)
    expect(mirrorCalls.copyCanvasMirrorAsset).not.toHaveBeenCalled()
    expect(window.api.svcFs.saveImageToPath).not.toHaveBeenCalled()
    expect(binaryFiles).toEqual(binaryFilesAfterFirstSave)

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFakeIndexedDB()
    })

    const restored = await loadCanvasItems('mirror-fallback-test')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'image-blob-mirror-1',
      type: 'image',
      fileName: 'generated-image.png',
      src: toExpectedLocalMediaUrl(mirroredAssetPath)
    })
  })

  it('restores mirror assets of a project whose folder has a hash, a space and a percent sign as encoded URLs', async () => {
    const blobPayload = new TextEncoder().encode('hash-mirror-image-binary').buffer
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: vi.fn(async (input: RequestInfo | URL) =>
        String(input) === 'blob:hash-mirror-source'
          ? ({ ok: true, arrayBuffer: async () => blobPayload.slice(0) } as Response)
          : ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) } as Response)
      )
    })
    const textFiles = new Map<string, string>()
    const binaryFiles = new Map<string, Uint8Array>()
    const userDataDir = 'C:\\mock-user-data'
    const autoSaveRoot = path.win32.join(userDataDir, 'AutoSave')
    const mirrorCalls = createMainSideCanvasMirrorCalls(binaryFiles, autoSaveRoot)
    // Paths arrive with either separator; the fake file system is keyed by win32 paths.
    const toKey = (fullPath: string) => path.win32.normalize(fullPath.replaceAll('/', '\\'))
    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot,
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(toKey(fullPath))
            if (content === undefined) throw new Error(`File not found: ${fullPath}`)
            return { content, filename: path.win32.basename(fullPath) }
          }),
          saveImageToPath: vi.fn(async () => {
            throw new Error('Unexpected generic image write')
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaryFiles.get(toKey(fullPath))
            if (!data) throw new Error(`File not found: ${fullPath}`)
            return { data, filename: path.win32.basename(fullPath) }
          }),
          ...mirrorCalls
        }
      } as unknown as Window['api']
    })

    // No project record: the folder is named after the key, which keeps '#', ' ' and '%'.
    const storeKey = 'Poster #2 %41'
    const items = [
      {
        id: 'image-hash-mirror-1',
        type: 'image',
        x: 0,
        y: 0,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:hash-mirror-source',
        fileName: 'poster.png'
      } as CanvasItem
    ]
    await saveCanvasItems(items, storeKey)

    const projectDir = path.win32.join(autoSaveRoot, '.Poster #2 %41__Poster #2 %41')
    const projectCanvasPath = path.win32.join(projectDir, 'project.mpcanvas')
    const readProjectItems = () =>
      (JSON.parse(textFiles.get(projectCanvasPath) || '{}') as { items?: Array<{ src?: string }> })
        .items
    const assetRef = expectContentAddressedAssetRef(readProjectItems()?.[0]?.src, {
      bytes: blobPayload,
      extension: '.png',
      sourceSrc: 'blob:hash-mirror-source'
    })
    const mirroredAssetPath = path.win32.join(projectDir, ...assetRef.split('/'))
    expect(binaryFiles.has(mirroredAssetPath)).toBe(true)
    expect(mirrorCalls.writeCanvasMirrorAsset).toHaveBeenCalledTimes(1)

    // A new origin with an empty IndexedDB restores the board from the mirror.
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFakeIndexedDB()
    })
    const restored = await loadCanvasItems(storeKey)

    const forwardSlashAssetPath = mirroredAssetPath.replaceAll('\\', '/')
    const restoredSrc = (restored.items[0] as { src?: string }).src
    expect(restoredSrc).toBe(toLocalMediaUrl(mirroredAssetPath))
    expect(restoredSrc).toContain('.Poster%20%232%20%2541__Poster%20%232%20%2541/assets/')
    expect(new URL(restoredSrc!).hash).toBe('')
    expect(localMediaUrlToFilePath(restoredSrc!)).toBe(forwardSlashAssetPath)

    // The restored source is recognised as the mirror's own asset: the next save writes the
    // relative reference again and neither copies nor rewrites the file.
    await saveCanvasItems(restored.items, storeKey)
    expect(readProjectItems()?.[0]?.src).toBe(assetRef)
    expect(mirrorCalls.writeCanvasMirrorAsset).toHaveBeenCalledTimes(1)
    expect(mirrorCalls.copyCanvasMirrorAsset).not.toHaveBeenCalled()
  })

  it('still reads a legacy unencoded local-media source with spaces when exporting', async () => {
    const assetPath = 'C:\\legacy assets\\photo one.png'
    const bytes = new TextEncoder().encode('legacy-space-binary')
    const readFileFromPath = vi.fn(async ({ fullPath }: { fullPath: string }) => {
      if (path.win32.normalize(fullPath.replaceAll('/', '\\')) !== assetPath) {
        throw new Error(`File not found: ${fullPath}`)
      }
      return { data: bytes, filename: 'photo one.png' }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { svcFs: { readFileFromPath } } as unknown as Window['api']
    })
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    let exported: Blob | null = null
    URL.createObjectURL = vi.fn((blob: Blob) => {
      exported = blob
      return 'blob:mock-export'
    })
    const legacy = createCanvasItem({
      id: 'legacy-space-image',
      type: 'image',
      src: 'local-media:///C:/legacy assets/photo one.png',
      fileName: 'photo one.png'
    } as Partial<CanvasItem>)
    const encoded = createCanvasItem({
      id: 'encoded-space-image',
      type: 'image',
      src: toLocalMediaUrl(assetPath)!,
      fileName: 'photo one.png'
    } as Partial<CanvasItem>)

    await exportCanvasFile([legacy, encoded], 'legacy.mpcanvas')

    expect(download).toHaveBeenCalledOnce()
    expect(readFileFromPath.mock.calls.map(([request]) => request.fullPath)).toEqual([
      'C:/legacy assets/photo one.png',
      'C:/legacy assets/photo one.png'
    ])
    const payload = JSON.parse(await readBlobAsText(exported!)) as {
      blobs?: Record<string, unknown>
    }
    expect(Object.keys(payload.blobs || {}).sort()).toEqual([
      'encoded-space-image',
      'legacy-space-image'
    ])
  })

  it('restores an imported local image from IndexedDB after its original file is deleted', async () => {
    const userDataDir = 'C:\\mock-user-data-local-import'
    const originalFilePath = 'C:\\external\\imported-photo.png'
    const originalBytes = new TextEncoder().encode('imported-photo-binary')
    const binaryFiles = new Map<string, Uint8Array>([[originalFilePath, originalBytes]])
    const textFiles = new Map<string, string>()
    const mirrorCalls = createMainSideCanvasMirrorCalls(
      binaryFiles,
      path.win32.join(userDataDir, 'AutoSave')
    )

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const normalizedFullPath = path.win32.normalize(fullPath.replaceAll('/', '\\'))
            const data = binaryFiles.get(normalizedFullPath)
            if (!data) throw new Error(`File not found: ${fullPath}`)
            return { data, filename: path.win32.basename(fullPath) }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaryFiles.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          ...mirrorCalls
        }
      } as unknown as Window['api']
    })

    await saveCanvasItems(
      [
        {
          id: 'local-import-image-1',
          type: 'image',
          x: 24,
          y: 48,
          width: 320,
          height: 240,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          zIndex: 1,
          locked: false,
          src: 'local-media:///C:/external/imported-photo.png',
          fileName: 'imported-photo.png'
        } as CanvasItem
      ],
      'local-import-persistence-test'
    )

    // Re-expressed for canvas plan C1 (content-addressed mirror): the mirrored asset is the
    // one the committed project file names, under the content key of the imported bytes.
    const projectDir = path.win32.join(
      userDataDir,
      'AutoSave',
      '.local-import-persistence-test__local-import-persistence-test'
    )
    const projectCanvasJson = JSON.parse(
      textFiles.get(path.win32.join(projectDir, 'project.mpcanvas')) || '{}'
    ) as {
      items?: Array<{ src?: string }>
    }
    const assetRef = expectContentAddressedAssetRef(projectCanvasJson.items?.[0]?.src, {
      bytes: originalBytes,
      extension: '.png',
      sourceSrc: 'local-media:///C:/external/imported-photo.png'
    })
    const mirroredAssetPath = path.win32.join(projectDir, ...assetRef.split('/'))
    expect(mirroredAssetPath).not.toBe(originalFilePath)
    expect(Array.from(binaryFiles.get(mirroredAssetPath) || [])).toEqual(Array.from(originalBytes))

    binaryFiles.delete(originalFilePath)
    URL.createObjectURL = vi.fn(() => 'blob:restored-local-import') as typeof URL.createObjectURL

    const restored = await loadCanvasItems('local-import-persistence-test')

    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'local-import-image-1',
      src: 'blob:restored-local-import',
      fileName: 'imported-photo.png'
    })
  })

  it('does not rewrite project canvas items to missing asset refs when binary staging fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        arrayBuffer: async () => new ArrayBuffer(0),
        blob: async () => new Blob()
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    const textFiles = new Map<string, string>()
    const binaryFiles = new Map<string, Uint8Array>()
    const userDataDir = 'C:\\mock-user-data-unresolved'

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaryFiles.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          })
        }
      } as unknown as Window['api']
    })

    const items = [
      {
        id: 'image-unresolved-1',
        type: 'image',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:unreadable-source',
        fileName: 'missing-image.png'
      } as CanvasItem
    ]

    await expect(saveCanvasItems(items, 'unresolved-project-asset-test')).rejects.toThrow(
      'binary data could not be persisted'
    )

    const projectCanvasPath = path.win32.join(
      userDataDir,
      'AutoSave',
      '.unresolved-project-asset-test__unresolved-project-asset-test',
      'project.mpcanvas'
    )

    expect(binaryFiles.size).toBe(0)
    expect(textFiles.has(projectCanvasPath)).toBe(false)
    expect(errorSpy).toHaveBeenCalled()
  })

  it('normalizes legacy relative project asset refs from IndexedDB into local-media URLs', async () => {
    const userDataDir = 'C:\\mock-user-data-legacy'

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        }
      } as unknown as Window['api']
    })

    await seedCanvasMetadataStore('legacy-relative-idb-test', {
      items: [
        {
          id: 'image-legacy-1',
          type: 'image',
          x: 32,
          y: 48,
          width: 240,
          height: 180,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          zIndex: 1,
          locked: false,
          src: 'assets/images/image-legacy-1__legacy.png',
          fileName: 'legacy.png',
          sourceWidth: 240,
          sourceHeight: 180
        }
      ]
    })

    const restored = await loadCanvasItems('legacy-relative-idb-test')

    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'image-legacy-1',
      type: 'image',
      fileName: 'legacy.png',
      src: 'local-media:///C:/mock-user-data-legacy/renderer-state/project-canvas/.legacy-relative-idb-test__legacy-relative-idb-test/assets/images/image-legacy-1__legacy.png'
    })
  })

  it('loads existing project canvas files from the legacy unhidden project root', async () => {
    const userDataDir = 'C:\\mock-user-data-legacy-root'
    const legacyProjectRootDir = path.win32.join(
      userDataDir,
      'renderer-state',
      'project-canvas',
      'legacy-root-test__legacy-root-test'
    )
    const textFiles = new Map<string, string>([
      [
        path.win32.join(legacyProjectRootDir, 'project.mpcanvas'),
        JSON.stringify({
          magic: 'MAGICPOT_CANVAS',
          version: CANVAS_FILE_VERSION,
          createdAt: '2026-05-21T00:00:00.000Z',
          storageMode: 'project',
          items: [
            {
              id: 'text-legacy-root',
              type: 'text',
              x: 10,
              y: 20,
              width: 120,
              height: 48,
              rotation: 0,
              scaleX: 1,
              scaleY: 1,
              zIndex: 1,
              locked: false,
              text: 'legacy root'
            }
          ]
        })
      ]
    ])

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              content,
              filename: path.win32.basename(fullPath)
            }
          })
        }
      } as unknown as Window['api']
    })

    const restored = await loadCanvasItems('legacy-root-test')

    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'text-legacy-root',
      type: 'text',
      text: 'legacy root'
    })
  })

  it('project cache preserves unknown-source crop rather than flattening against display dimensions', async () => {
    // All bytes, decoder dimensions, canvas output and filesystem operations are synthetic mocks.
    const sourceBytes = new Uint8Array([10, 20, 30, 40])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => sourceBytes.slice().buffer }))
    )
    const drawImage = vi.fn()
    const toBlob = vi.fn((callback: BlobCallback, type?: string) =>
      callback(new Blob([new Uint8Array([90, 91])], { type }))
    )
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
      options?: ElementCreationOptions
    ) =>
      tag.toLowerCase() === 'canvas'
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage }),
            toBlob
          } as unknown as HTMLCanvasElement)
        : createElement(tag, options)) as typeof document.createElement)
    class MockImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      naturalWidth = 200
      naturalHeight = 200
      set src(_value: string) {
        setTimeout(() => this.onload?.(), 0)
      }
    }
    vi.stubGlobal('Image', MockImage)
    const textFiles = new Map<string, string>()
    const binaries = new Map<string, Uint8Array>()
    const root = 'C:\\mock-isolated-project-crop'
    Object.defineProperty(window, 'path', {
      configurable: true,
      value: {
        join: (...parts: string[]) => path.win32.join(...parts),
        basename: path.win32.basename,
        dirname: path.win32.dirname
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: root,
              defaultPath: root,
              storageRoot: path.win32.dirname(root),
              defaultStorageRoot: path.win32.dirname(root),
              projectRoot: path.win32.join(root, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(root, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async () => ({ files: [] })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) throw new Error('missing mock file')
            return { content, filename: path.win32.basename(fullPath) }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaries.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaries.get(fullPath)
            if (!data) throw new Error('missing mock binary')
            return { data, filename: path.win32.basename(fullPath) }
          })
        }
      }
    })
    const item: CanvasItem = {
      id: 'unknown-crop',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      src: 'blob:synthetic-original',
      fileName: 'photo.png',
      crop: { x: 20, y: 20, width: 50, height: 50 }
    }
    await saveCanvasItems([item], 'isolated-project-unknown-crop')
    const projectText = [...textFiles.entries()].find(([file]) =>
      file.endsWith('project.mpcanvas')
    )?.[1]
    expect(projectText).toBeDefined()
    const project = JSON.parse(projectText!) as { items: Array<{ src: string; crop?: unknown }> }
    expect(project.items).toHaveLength(1)
    const saved = project.items[0]
    expect(saved.crop).toEqual({ x: 20, y: 20, width: 50, height: 50 })
    expect(drawImage).not.toHaveBeenCalled()
    expect(toBlob).not.toHaveBeenCalled()
    const assetName = saved.src.split('/').at(-1)
    const written = [...binaries.entries()].find(
      ([file]) => path.win32.basename(file) === assetName
    )?.[1]
    expect(written).toEqual(sourceBytes)
  })

  it('does not flatten an existing crop merely because a later source-size hint matches', async () => {
    // Hydration can backfill 200x200 hints on a crop previously measured in a
    // 100x100 preview. Matching decode dimensions cannot certify coordinates.
    const sourceBytes = new Uint8Array([10, 20, 30, 40])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => sourceBytes.slice().buffer }))
    )
    const drawImage = vi.fn()
    const toBlob = vi.fn((callback: BlobCallback, type?: string) =>
      callback(new Blob([new Uint8Array([90, 91])], { type }))
    )
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
      options?: ElementCreationOptions
    ) =>
      tag.toLowerCase() === 'canvas'
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage }),
            toBlob
          } as unknown as HTMLCanvasElement)
        : createElement(tag, options)) as typeof document.createElement)
    vi.stubGlobal(
      'Image',
      class {
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        naturalWidth = 200
        naturalHeight = 200
        set src(_value: string) {
          setTimeout(() => this.onload?.(), 0)
        }
      }
    )
    const textFiles = new Map<string, string>(),
      binaries = new Map<string, Uint8Array>()
    const root = 'C:\\mock-isolated-coordinate-provenance'
    Object.defineProperty(window, 'path', {
      configurable: true,
      value: {
        join: (...parts: string[]) => path.win32.join(...parts),
        basename: path.win32.basename,
        dirname: path.win32.dirname
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: root,
              defaultPath: root,
              storageRoot: path.win32.dirname(root),
              defaultStorageRoot: path.win32.dirname(root),
              projectRoot: path.win32.join(root, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(root, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async () => ({ files: [] })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) throw new Error('missing mock file')
            return { content, filename: path.win32.basename(fullPath) }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaries.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          })
        }
      }
    })
    const crop = { x: 20, y: 10, width: 50, height: 50 }
    const item: CanvasItem = {
      id: 'backfilled-hint-crop',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      src: 'blob:synthetic-original',
      fileName: 'photo.png',
      sourceWidth: 200,
      sourceHeight: 200,
      crop
    }
    await saveCanvasItems([item], 'isolated-project-backfilled-hint')
    const entry = [...textFiles.entries()].find(([file]) => file.endsWith('project.mpcanvas'))
    expect(entry).toBeDefined()
    const project = JSON.parse(entry![1]) as { items: Array<{ src: string; crop?: unknown }> }
    expect(project.items).toHaveLength(1)
    expect(project.items[0].crop).toEqual(crop)
    expect(
      binaries.get(path.win32.join(path.win32.dirname(entry![0]), project.items[0].src))
    ).toEqual(sourceBytes)
    expect(drawImage).not.toHaveBeenCalled()
    expect(toBlob).not.toHaveBeenCalled()
    expect(item).toMatchObject({ src: 'blob:synthetic-original', crop })
  })

  it('writes the source, the crop and its record to the project mirror without flattening', async () => {
    // Synthetic bytes, decoder, canvas and filesystem. The mirror keeps the
    // original next to the crop (plan: 项目镜像保留原素材+crop); a confirm record
    // is persisted with them. Flattening in the mirror is item G3-4F, which
    // awaits an owner decision.
    const sourceBytes = new Uint8Array([10, 20, 30, 40])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => sourceBytes.slice().buffer }))
    )
    const drawImage = vi.fn()
    const toBlob = vi.fn((callback: BlobCallback, type?: string) =>
      callback(new Blob([new Uint8Array([90, 91])], { type }))
    )
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
      options?: ElementCreationOptions
    ) =>
      tag.toLowerCase() === 'canvas'
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage }),
            toBlob
          } as unknown as HTMLCanvasElement)
        : createElement(tag, options)) as typeof document.createElement)
    const textFiles = new Map<string, string>()
    const binaries = new Map<string, Uint8Array>()
    const root = 'C:\\mock-isolated-crop-record-mirror'
    Object.defineProperty(window, 'path', {
      configurable: true,
      value: {
        join: (...parts: string[]) => path.win32.join(...parts),
        basename: path.win32.basename,
        dirname: path.win32.dirname
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: root,
              defaultPath: root,
              storageRoot: path.win32.dirname(root),
              defaultStorageRoot: path.win32.dirname(root),
              projectRoot: path.win32.join(root, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(root, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async () => ({ files: [] })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) throw new Error('missing mock file')
            return { content, filename: path.win32.basename(fullPath) }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaries.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          })
        }
      }
    })
    const cropSource = {
      version: 1 as const,
      origin: 'confirm' as const,
      width: 200,
      height: 200,
      sizeBytes: sourceBytes.byteLength,
      sha256: createHash('sha256').update(sourceBytes).digest('hex')
    }
    const crop = { x: 20, y: 10, width: 50, height: 50 }
    const common = {
      type: 'image' as const,
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      fileName: 'photo.png',
      sourceWidth: 200,
      sourceHeight: 200,
      cropSource
    }
    const items: CanvasItem[] = [
      { ...common, id: 'confirmed-crop', src: 'blob:synthetic-original', crop },
      {
        ...common,
        id: 'confirmed-identity',
        src: 'blob:synthetic-identity',
        crop: { x: 0, y: 0, width: 200, height: 200 }
      }
    ]
    await saveCanvasItems(items, 'isolated-project-crop-record')
    const entry = [...textFiles.entries()].find(([file]) => file.endsWith('project.mpcanvas'))
    expect(entry).toBeDefined()
    const project = JSON.parse(entry![1]) as {
      items: Array<{ id: string; src: string; crop?: unknown; cropSource?: unknown }>
    }
    expect(project.items).toHaveLength(2)
    const [savedCrop, savedIdentity] = project.items
    expect(savedCrop).toMatchObject({ id: 'confirmed-crop', crop, cropSource })
    expect(savedIdentity.id).toBe('confirmed-identity')
    expect(savedIdentity).not.toHaveProperty('crop')
    expect(savedIdentity).not.toHaveProperty('cropSource')
    const projectDir = path.win32.dirname(entry![0])
    for (const saved of project.items) {
      expect(binaries.get(path.win32.join(projectDir, saved.src))).toEqual(sourceBytes)
    }
    expect(drawImage).not.toHaveBeenCalled()
    expect(toBlob).not.toHaveBeenCalled()
    expect(items[0]).toMatchObject({ src: 'blob:synthetic-original', crop, cropSource })
  })

  it('does not overwrite assets referenced by the previous project before the second metadata commit', async () => {
    // In-memory fake filesystem and synthetic bytes; neither images nor disk are real.
    const original = new Uint8Array([10, 20, 30, 40])
    const flattened = new Uint8Array([90, 91])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => original.slice().buffer }))
    )
    let secondSave = false
    const drawImage = vi.fn()
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
      options?: ElementCreationOptions
    ) =>
      tag.toLowerCase() === 'canvas'
        ? ({
            width: 0,
            height: 0,
            getContext: () => (secondSave ? null : { drawImage }),
            toBlob: (callback: BlobCallback, type?: string) =>
              callback(new Blob([flattened], { type }))
          } as unknown as HTMLCanvasElement)
        : createElement(tag, options)) as typeof document.createElement)
    class MockImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      naturalWidth = 200
      naturalHeight = 200
      set src(_value: string) {
        setTimeout(() => this.onload?.(), 0)
      }
    }
    vi.stubGlobal('Image', MockImage)
    const textFiles = new Map<string, string>()
    const binaries = new Map<string, Uint8Array>()
    const root = 'C:\\mock-isolated-previous-project'
    let projectWrites = 0
    let snapshotAtSecondCommit: Map<string, Uint8Array> | undefined
    Object.defineProperty(window, 'path', {
      configurable: true,
      value: {
        join: (...parts: string[]) => path.win32.join(...parts),
        basename: path.win32.basename,
        dirname: path.win32.dirname
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: root,
              defaultPath: root,
              storageRoot: path.win32.dirname(root),
              defaultStorageRoot: path.win32.dirname(root),
              projectRoot: path.win32.join(root, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(root, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async () => ({ files: [] })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            if (filename === 'project.mpcanvas' && ++projectWrites === 2) {
              snapshotAtSecondCommit = new Map(
                [...binaries].map(([key, value]) => [key, value.slice()])
              )
              throw new Error('synthetic metadata commit interrupted')
            }
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) throw new Error('missing mock file')
            return { content, filename: path.win32.basename(fullPath) }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaries.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaries.get(fullPath)
            if (!data) throw new Error('missing mock binary')
            return { data, filename: path.win32.basename(fullPath) }
          })
        }
      }
    })
    const first: CanvasItem = {
      id: 'shared-image',
      type: 'image',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 1,
      locked: false,
      src: 'blob:synthetic-original',
      fileName: 'photo.png',
      sourceWidth: 200,
      sourceHeight: 200,
      crop: { x: 20, y: 20, width: 50, height: 50 }
    }
    await saveCanvasItems([first], 'isolated-previous-project')
    const oldEntry = [...textFiles.entries()].find(([file]) => file.endsWith('project.mpcanvas'))
    expect(oldEntry).toBeDefined()
    const oldProject = JSON.parse(oldEntry![1]) as { items: Array<{ src: string; crop?: unknown }> }
    expect(oldProject.items).toHaveLength(1)
    // Re-expressed for the owner's contract (plan: the project mirror keeps the original plus
    // the crop): the old project keeps the crop and names the original bytes, nothing is drawn.
    expect(oldProject.items[0].crop).toEqual({ x: 20, y: 20, width: 50, height: 50 })
    expect(drawImage).not.toHaveBeenCalled()
    const oldAssetPath = path.win32.join(path.win32.dirname(oldEntry![0]), oldProject.items[0].src)
    expect(binaries.get(oldAssetPath)).toEqual(original)
    secondSave = true
    const second: CanvasItem = { ...first, sourceWidth: undefined, sourceHeight: undefined }
    // The mirror handles its own write failure; inspect at the synchronous fake commit boundary.
    await saveCanvasItems([second], 'isolated-previous-project').catch(() => {})
    expect(projectWrites).toBe(2)
    expect(snapshotAtSecondCommit).toBeDefined()
    expect(textFiles.get(oldEntry![0])).toBe(oldEntry![1])
    expect(snapshotAtSecondCommit!.get(oldAssetPath)).toEqual(original)
    expect(
      [...snapshotAtSecondCommit!.values()].some(
        (bytes) =>
          bytes.length === flattened.length &&
          bytes.every((value, index) => value === flattened[index])
      )
    ).toBe(false)
  })

  it('keeps the original raster and the crop of a cropped project cache image', async () => {
    const blobPayload = new TextEncoder().encode('crop-source-binary').buffer
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== 'blob:crop-image-source') {
        return {
          ok: false,
          arrayBuffer: async () => new ArrayBuffer(0)
        } as Response
      }

      return {
        ok: true,
        arrayBuffer: async () => blobPayload.slice(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    const drawImageMock = vi.fn()
    const toBlobMock = vi.fn((callback: BlobCallback, requestedType?: string) => {
      callback(new Blob([new Uint8Array([1, 2, 3, 4])], { type: requestedType || 'image/png' }))
    })
    const originalCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions
    ) => {
      if (tagName.toLowerCase() === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: vi.fn(() => ({ drawImage: drawImageMock })),
          toBlob: toBlobMock
        } as unknown as HTMLCanvasElement
      }

      return originalCreateElement(tagName, options)
    }) as typeof document.createElement)

    class MockImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      naturalWidth = 800
      naturalHeight = 600

      set src(_value: string) {
        setTimeout(() => this.onload?.(), 0)
      }
    }

    Object.defineProperty(globalThis, 'Image', {
      configurable: true,
      writable: true,
      value: MockImage
    })

    const textFiles = new Map<string, string>()
    const binaryFiles = new Map<string, Uint8Array>()
    const userDataDir = 'C:\\mock-user-data-crop'
    const mirrorCalls = createMainSideCanvasMirrorCalls(
      binaryFiles,
      path.win32.join(userDataDir, 'AutoSave')
    )

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async ({ folderPath }) => ({
            files: Array.from(binaryFiles.keys())
              .filter((fullPath) => fullPath.startsWith(folderPath))
              .map((fullPath, index) => ({
                filename: path.win32.basename(fullPath),
                fullPath,
                lastModifiedMs: 20_000 + index
              }))
          })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              content,
              filename: path.win32.basename(fullPath)
            }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaryFiles.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaryFiles.get(fullPath)
            if (!data) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              data,
              filename: path.win32.basename(fullPath)
            }
          }),
          ...mirrorCalls
        }
      } as unknown as Window['api']
    })

    await saveCanvasItems(
      [
        {
          id: 'image-crop-1',
          type: 'image',
          x: 12,
          y: 16,
          width: 320,
          height: 180,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          zIndex: 1,
          locked: false,
          src: 'blob:crop-image-source',
          fileName: 'photo.jpg',
          sourceWidth: 800,
          sourceHeight: 600,
          crop: {
            x: 120,
            y: 80,
            width: 320,
            height: 180
          }
        } as CanvasItem
      ],
      'project-crop-cache-test'
    )

    const projectCanvasPath = path.win32.join(
      'C:/mock-storage',
      'AutoSave',
      '.project-crop-cache-test__project-crop-cache-test',
      'project.mpcanvas'
    )
    const projectCanvasContent =
      textFiles.get(projectCanvasPath) ||
      [...textFiles.entries()].find(([fullPath]) => fullPath.endsWith('project.mpcanvas'))?.[1] ||
      '{}'
    const projectCanvasJson = JSON.parse(projectCanvasContent) as {
      items?: Array<{
        src?: string
        crop?: unknown
        sourceWidth?: number
        sourceHeight?: number
      }>
    }

    // Re-expressed for the owner's contract (plan: the project mirror keeps the original plus
    // the crop): one read, nothing drawn or re-encoded; the committed project file names the
    // original bytes under their content key (canvas plan C1) with the .jpg extension, and
    // keeps the crop in the source's pixel space.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(drawImageMock).not.toHaveBeenCalled()
    expect(toBlobMock).not.toHaveBeenCalled()
    const sourceBytes = new Uint8Array(blobPayload)
    const assetRef = expectContentAddressedAssetRef(projectCanvasJson.items?.[0]?.src, {
      bytes: sourceBytes,
      extension: '.jpg',
      sourceSrc: 'blob:crop-image-source'
    })
    expect(projectCanvasJson.items?.[0]).toMatchObject({
      src: assetRef,
      sourceWidth: 800,
      sourceHeight: 600,
      crop: { x: 120, y: 80, width: 320, height: 180 }
    })
    const mirroredAssetPath = path.win32.join(
      userDataDir,
      'AutoSave',
      '.project-crop-cache-test__project-crop-cache-test',
      ...assetRef.split('/')
    )
    expect(binaryFiles.has(mirroredAssetPath)).toBe(true)
    expect(Array.from(binaryFiles.get(mirroredAssetPath) || [])).toEqual(Array.from(sourceBytes))

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFakeIndexedDB()
    })

    const restored = await loadCanvasItems('project-crop-cache-test')

    expect(restored.items[0]).toMatchObject({
      id: 'image-crop-1',
      type: 'image',
      src: toExpectedLocalMediaUrl(mirroredAssetPath),
      sourceWidth: 800,
      sourceHeight: 600,
      crop: { x: 120, y: 80, width: 320, height: 180 }
    })
  })

  it('logs missing project assets without showing UI prompts when the lightweight project file is moved alone', async () => {
    const blobPayload = new TextEncoder().encode('project-only-image-binary').buffer
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== 'blob:project-only-image-source') {
        return {
          ok: false,
          arrayBuffer: async () => new ArrayBuffer(0)
        } as Response
      }

      return {
        ok: true,
        arrayBuffer: async () => blobPayload.slice(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const textFiles = new Map<string, string>()
    const binaryFiles = new Map<string, Uint8Array>()
    const userDataDir = 'C:\\mock-user-data-missing'
    const mirrorCalls = createMainSideCanvasMirrorCalls(
      binaryFiles,
      path.win32.join(userDataDir, 'AutoSave')
    )

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async ({ folderPath }) => ({
            files: Array.from(binaryFiles.keys())
              .filter((fullPath) => fullPath.startsWith(folderPath))
              .map((fullPath, index) => ({
                filename: path.win32.basename(fullPath),
                fullPath,
                lastModifiedMs: 10_000 + index
              }))
          })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              content,
              filename: path.win32.basename(fullPath)
            }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaryFiles.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaryFiles.get(fullPath)
            if (!data) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              data,
              filename: path.win32.basename(fullPath)
            }
          }),
          ...mirrorCalls
        }
      } as unknown as Window['api']
    })

    await saveCanvasItems(
      [
        {
          id: 'image-project-missing-1',
          type: 'image',
          x: 12,
          y: 16,
          width: 200,
          height: 160,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          zIndex: 1,
          locked: false,
          src: 'blob:project-only-image-source',
          fileName: 'missing-image.png'
        } as CanvasItem
      ],
      'project-missing-test'
    )

    // Re-expressed for canvas plan C1 (content-addressed mirror): the missing asset is the
    // one the committed project file names, under the content key of the saved bytes.
    const projectDir = path.win32.join(
      userDataDir,
      'AutoSave',
      '.project-missing-test__project-missing-test'
    )
    const projectCanvasJson = JSON.parse(
      textFiles.get(path.win32.join(projectDir, 'project.mpcanvas')) || '{}'
    ) as {
      items?: Array<{ src?: string }>
    }
    const assetRef = expectContentAddressedAssetRef(projectCanvasJson.items?.[0]?.src, {
      bytes: blobPayload,
      extension: '.png',
      sourceSrc: 'blob:project-only-image-source'
    })
    const mirroredAssetPath = path.win32.join(projectDir, ...assetRef.split('/'))
    expect(Array.from(binaryFiles.get(mirroredAssetPath) || [])).toEqual(
      Array.from(new Uint8Array(blobPayload))
    )

    binaryFiles.clear()
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFakeIndexedDB()
    })

    const restored = await loadCanvasItems('project-missing-test')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(restored.items).toHaveLength(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[Canvas Storage] Project asset missing:',
      mirroredAssetPath.replace(/[\\/]+/g, '/').toLowerCase()
    )
  })

  it('normalizes IndexedDB load failures when the browser does not expose an error object', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFailingIndexedDBOpen()
    })

    const restored = await loadCanvasItems('open-failure-test')

    expect(restored).toEqual({ items: [], groups: [], groupBranches: [], figmaBinding: null })
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[Canvas Storage] 加载失败:',
      expect.objectContaining({
        message: expect.stringContaining('IndexedDB open failed.')
      })
    )
  })

  it('does not restore another project canvas file when the current project id has no local state', async () => {
    const blobPayload = new TextEncoder().encode('latest-mirror-image-binary').buffer
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== 'blob:latest-mirror-image-source') {
        return {
          ok: false,
          arrayBuffer: async () => new ArrayBuffer(0)
        } as Response
      }

      return {
        ok: true,
        arrayBuffer: async () => blobPayload.slice(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    const textFiles = new Map<string, string>()
    const binaryFiles = new Map<string, Uint8Array>()
    const userDataDir = 'C:\\mock-user-data-latest'
    const projectRootDir = path.win32.join(userDataDir, 'renderer-state', 'project-canvas')

    Object.defineProperty(window, 'path', {
      configurable: true,
      writable: true,
      value: {
        join: (...segments: string[]) => path.win32.join(...segments),
        basename: (targetPath: string) => path.win32.basename(targetPath),
        dirname: (targetPath: string) => path.win32.dirname(targetPath)
      } as unknown as Window['path']
    })

    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        svcState: {
          getUserDataDirectoryState: vi.fn(async () => ({
            state: {
              currentPath: userDataDir,
              defaultPath: userDataDir,
              storageRoot: path.win32.dirname(userDataDir),
              defaultStorageRoot: path.win32.dirname(userDataDir),
              projectRoot: path.win32.join(userDataDir, 'renderer-state', 'project-canvas'),
              autoSaveRoot: path.win32.join(userDataDir, 'AutoSave'),
              legacyLayout: true,
              isCustom: false,
              source: 'default'
            }
          }))
        },
        svcFs: {
          listFilesInFolder: vi.fn(async ({ folderPath }) => ({
            files:
              folderPath === projectRootDir
                ? Array.from(textFiles.keys())
                    .filter(
                      (fullPath) =>
                        fullPath.startsWith(projectRootDir) && fullPath.endsWith('.mpcanvas')
                    )
                    .map((fullPath, index) => ({
                      filename: path.win32.basename(fullPath),
                      fullPath,
                      lastModifiedMs: 1_000 + index
                    }))
                : Array.from(binaryFiles.keys())
                    .filter((fullPath) => fullPath.startsWith(folderPath))
                    .map((fullPath, index) => ({
                      filename: path.win32.basename(fullPath),
                      fullPath,
                      lastModifiedMs: 2_000 + index
                    }))
          })),
          writeTextFile: vi.fn(async ({ outputPath, filename, content }) => {
            const fullPath = path.win32.join(outputPath, filename)
            textFiles.set(fullPath, content)
            return { success: true, fullPath }
          }),
          readTextFile: vi.fn(async ({ fullPath }) => {
            const content = textFiles.get(fullPath)
            if (content === undefined) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              content,
              filename: path.win32.basename(fullPath)
            }
          }),
          saveImageToPath: vi.fn(async ({ image, outputPath, filename }) => {
            const fullPath = path.win32.join(outputPath, filename)
            binaryFiles.set(fullPath, new Uint8Array(image))
            return { success: true, fullPath }
          }),
          readFileFromPath: vi.fn(async ({ fullPath }) => {
            const data = binaryFiles.get(fullPath)
            if (!data) {
              throw new Error(`File not found: ${fullPath}`)
            }
            return {
              data,
              filename: path.win32.basename(fullPath)
            }
          })
        }
      } as unknown as Window['api']
    })

    const items = [
      {
        id: 'image-blob-latest-1',
        type: 'image',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:latest-mirror-image-source',
        fileName: 'latest-generated-image.png'
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'previous-project-id')
    fetchMock.mockClear()

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: createFakeIndexedDB()
    })

    const restored = await loadCanvasItems('current-empty-project-id')

    expect(fetchMock).not.toHaveBeenCalled()
    expect(restored).toEqual({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })
  })

  it('persists and restores blob-backed model sources with textures', async () => {
    const blobPayloads = new Map<string, ArrayBuffer>([
      ['blob:model-source', new TextEncoder().encode('glb-binary').buffer],
      ['blob:texture-diffuse', new TextEncoder().encode('diffuse-bytes').buffer],
      ['blob:texture-normal', new TextEncoder().encode('normal-bytes').buffer]
    ])
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const payload = blobPayloads.get(String(input))
      if (!payload) {
        return {
          ok: false,
          arrayBuffer: async () => new ArrayBuffer(0)
        } as Response
      }

      return {
        ok: true,
        arrayBuffer: async () => payload.slice(0)
      } as Response
    })
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock
    })

    let restoredObjectUrlIndex = 0
    URL.createObjectURL = vi.fn(
      () => `blob:restored-${++restoredObjectUrlIndex}`
    ) as typeof URL.createObjectURL

    const items = [
      {
        id: 'model-blob-1',
        type: 'model3d',
        x: 24,
        y: 48,
        width: 320,
        height: 240,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false,
        src: 'blob:model-source',
        fileName: 'model.glb',
        textures: {
          'diffuse.png': 'blob:texture-diffuse',
          'normal.png': 'blob:texture-normal'
        }
      } as CanvasItem
    ]

    await saveCanvasItems(items, 'blob-model-test')
    const restored = await loadCanvasItems('blob-model-test')

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(restored.items).toHaveLength(1)
    expect(restored.items[0]).toMatchObject({
      id: 'model-blob-1',
      type: 'model3d',
      fileName: 'model.glb',
      src: 'blob:restored-1',
      textures: {
        'diffuse.png': 'blob:restored-2',
        'normal.png': 'blob:restored-3'
      }
    })
  })

  it('keeps older .mpcanvas files without provenance metadata compatible on import', async () => {
    const legacyData = {
      magic: 'MAGICPOT_CANVAS',
      version: 3,
      createdAt: '2026-03-28T06:45:00.000Z',
      items: [
        {
          id: 'text-legacy',
          type: 'text',
          x: 24,
          y: 32,
          width: 180,
          height: 60,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          zIndex: 1,
          locked: false,
          text: 'Legacy canvas',
          fontSize: 16,
          fontFamily: 'IBM Plex Sans',
          fill: '#222222'
        }
      ],
      groups: [
        {
          id: 'group-legacy',
          name: 'Legacy group',
          itemIds: ['text-legacy'],
          createdAt: '2026-03-28T06:45:00.000Z'
        }
      ]
    }

    const file = {
      text: async () => JSON.stringify(legacyData)
    } as File
    const imported = await importCanvasFile(file)

    expect(imported.items).toHaveLength(1)
    expect(imported.groups).toHaveLength(1)
    expect(imported.items[0].provenance).toBeUndefined()
    expect(imported.groups[0].provenance).toBeUndefined()
  })
})
