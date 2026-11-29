import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadCanvasItems, saveCanvasItems } from './canvasStorage'
import * as path from 'path'
import type { CanvasItem } from './types'

describe('canvas load snapshot deterministic transaction model', () => {
  const key = 'synthetic-snapshot'
  const separator = '::canvas::'
  const metadata = (version: number) => ({
    items: [
      {
        id: 'image',
        type: 'image',
        src: 'blob:old-image',
        caption: `v${version}`,
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 0,
        locked: false
      },
      {
        id: 'model',
        type: 'model3d',
        src: 'blob:old-model',
        fileName: 'model.glb',
        textures: { diffuse: 'blob:old-texture' },
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 1,
        locked: false
      }
    ],
    groups: [],
    groupBranches: [],
    figmaBinding: null
  })
  const binary = (value: number) => ({
    data: new Uint8Array([value]).buffer,
    mimeType: 'application/octet-stream'
  })

  type Request = { result?: unknown; onsuccess?: () => void; onerror?: () => void }
  type Operation = { store: string; key: string; request: Request }
  type Tx = {
    names: string[]
    operations: Operation[]
    oncomplete?: () => void
    onerror?: () => void
    onabort?: () => void
    objectStore: (name: string) => { get: (key: string) => Request }
  }

  function createModel(interleave: boolean, legacy = false) {
    const stores = new Map<string, Map<string, unknown>>([
      ['canvas-items', new Map([[key, metadata(1)]])],
      ['canvas-blobs', new Map()]
    ])
    const blobs = stores.get('canvas-blobs')!
    const putVersion = (version: number) => {
      stores.get('canvas-items')!.set(key, metadata(version))
      for (const [id, base] of [
        ['image', 10],
        ['model', 20],
        ['model::tex::diffuse', 30]
      ] as const)
        blobs.set(legacy ? id : `${key}${separator}${id}`, binary(base + version))
    }
    putVersion(1)
    let writerPending = false
    let writerCommitted = false
    const transactions: Tx[] = []
    const db = {
      objectStoreNames: { contains: (name: string) => stores.has(name) },
      close: vi.fn(),
      transaction(names: string | string[]) {
        const scope = Array.isArray(names) ? names : [names]
        if (writerPending && !writerCommitted) {
          putVersion(2)
          writerCommitted = true
        }
        const snapshot = new Map(scope.map((name) => [name, new Map(stores.get(name)!)]))
        const tx: Tx = {
          names: scope,
          operations: [],
          objectStore(name) {
            if (!scope.includes(name)) throw new Error('invalid transaction scope')
            return {
              get(id) {
                const request: Request = {}
                tx.operations.push({ store: name, key: id, request })
                return request
              }
            }
          }
        }
        transactions.push(tx)
        setTimeout(() => {
          // Process requests queued by prior success handlers in this same active transaction.
          while (tx.operations.length) {
            const op = tx.operations.shift()!
            op.request.result = snapshot.get(op.store)!.get(op.key)
            op.request.onsuccess?.()
            if (interleave && op.store === 'canvas-items') writerPending = true
          }
          tx.oncomplete?.()
          // Competing writer can commit only after this transaction's requests finish.
          if (writerPending && !writerCommitted) {
            putVersion(2)
            writerCommitted = true
          }
        }, 0)
        return tx
      }
    }
    return {
      transactions,
      stores,
      api: {
        open: () => {
          const request: { result?: typeof db; onsuccess?: () => void } = {}
          setTimeout(() => {
            request.result = db
            request.onsuccess?.()
          }, 0)
          return request
        }
      }
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  it.each([false, true])(
    'preserves relative asset semantics when project root exists=%s',
    async (hasRoot) => {
      const model = createModel(false)
      const data = metadata(1)
      data.items[0].src = 'assets/missing.png'
      model.stores.get('canvas-items')!.set(key, data)
      vi.stubGlobal('indexedDB', model.api)
      const previousPath = Object.getOwnPropertyDescriptor(window, 'path')
      Object.defineProperty(window, 'path', { configurable: true, value: path.posix })
      vi.stubGlobal(
        'api',
        hasRoot
          ? {
              svcState: { getConfig: async () => ({ config: { download_dir: '/synthetic-root' } }) }
            }
          : undefined
      )
      const created = vi.fn(() => 'blob:stale-synthetic')
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = created
          static revokeObjectURL = vi.fn()
        }
      )
      try {
        const snapshot = await loadCanvasItems(key)
        const item = snapshot.items.find((candidate) => candidate.id === 'image')
        expect(item?.type).toBe('image')
        if (item?.type !== 'image') throw new Error('missing synthetic image')
        if (hasRoot) expect(item.src).toMatch(/^blob:stale-synthetic$/)
        else expect(item.src).toBe('assets/missing.png')
      } finally {
        if (previousPath) Object.defineProperty(window, 'path', previousPath)
        else Reflect.deleteProperty(window, 'path')
      }
    }
  )

  it.each([
    { name: 'no concurrent writer', interleave: false, legacy: false },
    { name: 'legacy unscoped blob keys', interleave: false, legacy: true },
    { name: 'writer commits between split reads', interleave: true, legacy: false }
  ])('returns one complete version: $name', async ({ interleave, legacy }) => {
    const model = createModel(interleave, legacy)
    vi.stubGlobal('indexedDB', model.api)
    vi.stubGlobal('api', undefined)
    const created = new Map<string, Blob>()
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL(blob: Blob) {
          const url = `blob:synthetic-${created.size}`
          created.set(url, blob)
          return url
        }
        static revokeObjectURL = vi.fn()
      }
    )
    const snapshot = await loadCanvasItems(key)
    const image = snapshot.items.find((item) => item.id === 'image')
    const modelItem = snapshot.items.find((item) => item.id === 'model')
    expect(image?.type).toBe('image')
    expect(modelItem?.type).toBe('model3d')
    if (image?.type !== 'image' || modelItem?.type !== 'model3d') throw new Error('missing fixture')
    const read = async (url: string) =>
      await new Promise<number>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer)[0])
        reader.onerror = () => reject(reader.error)
        reader.readAsArrayBuffer(created.get(url)!)
      })
    const caption = 'caption' in image ? image.caption : undefined
    const version = caption === 'v1' ? 1 : caption === 'v2' ? 2 : 0
    expect(version).toBeGreaterThan(0)
    expect(await read(image.src)).toBe(10 + version)
    expect(await read(modelItem.src)).toBe(20 + version)
    expect(await read(modelItem.textures!.diffuse)).toBe(30 + version)
  })
})

describe('project snapshot full reference paths with synthetic stores', () => {
  function fakeDb() {
    const stores = new Map<string, Map<string, unknown>>([
      ['canvas-items', new Map()],
      ['canvas-blobs', new Map()]
    ])
    const db = {
      objectStoreNames: { contains: (name: string) => stores.has(name) },
      close: vi.fn(),
      transaction(names: string | string[]) {
        const scope = Array.isArray(names) ? names : [names]
        const staged = new Map(scope.map((name) => [name, new Map(stores.get(name)!)]))
        const operations: Array<() => void> = []
        const tx = {
          oncomplete: undefined as (() => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          onabort: undefined as (() => void) | undefined,
          abort: vi.fn(),
          objectStore(name: string) {
            const store = staged.get(name)!
            return {
              put(value: unknown, id: string) {
                store.set(id, value)
                return {}
              },
              get(id: string) {
                const req: { result?: unknown; onsuccess?: () => void } = {}
                operations.push(() => {
                  req.result = store.get(id)
                  req.onsuccess?.()
                })
                return req
              }
            }
          }
        }
        setTimeout(() => {
          while (operations.length) operations.shift()!()
          for (const [name, values] of staged) stores.set(name, values)
          tx.oncomplete?.()
        }, 0)
        return tx
      }
    }
    return {
      open: () => {
        const req: { result?: typeof db; onsuccess?: () => void } = {}
        setTimeout(() => {
          req.result = db
          req.onsuccess?.()
        }, 0)
        return req
      }
    }
  }

  const base = {
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false
  }
  const input = [
    { ...base, id: 'image', type: 'image', src: 'blob:image', fileName: 'image.png' },
    {
      ...base,
      id: 'model',
      type: 'model3d',
      src: 'blob:model',
      fileName: 'model.glb',
      textures: { diffuse: 'blob:texture' }
    }
  ] as CanvasItem[]
  const bytes = new Map([
    ['blob:image', [1, 2]],
    ['blob:model', [3, 4]],
    ['blob:texture', [5, 6]]
  ])

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  it.each([false, true])('saves and restores %s legacy asset references', async (legacy) => {
    const text = new Map<string, string>(),
      files = new Map<string, Uint8Array>()
    const root = 'C:\\synthetic-project-root'
    const fs = {
      writeTextFile: vi.fn(
        async ({
          outputPath,
          filename,
          content
        }: {
          outputPath: string
          filename: string
          content: string
        }) => {
          const fullPath = path.win32.join(outputPath, filename)
          text.set(fullPath, content)
          return { success: true, fullPath }
        }
      ),
      readTextFile: vi.fn(async ({ fullPath }: { fullPath: string }) => {
        const content = text.get(fullPath)
        if (content === undefined) throw new Error('File not found')
        return { content, filename: path.win32.basename(fullPath) }
      }),
      saveImageToPath: vi.fn(
        async ({
          outputPath,
          filename,
          image
        }: {
          outputPath: string
          filename: string
          image: Uint8Array
        }) => {
          const fullPath = path.win32.join(outputPath, filename)
          files.set(fullPath, new Uint8Array(image))
          return { success: true, fullPath }
        }
      ),
      readFileFromPath: vi.fn(async ({ fullPath }: { fullPath: string }) => {
        const data = files.get(fullPath)
        if (!data) throw new Error('File not found')
        return { data, filename: path.win32.basename(fullPath) }
      }),
      listFilesInFolder: vi.fn(async () => ({
        files: [...files.keys()].map((fullPath) => ({ fullPath }))
      }))
    }
    const priorPath = Object.getOwnPropertyDescriptor(window, 'path')
    Object.defineProperty(window, 'path', { configurable: true, value: path.win32 })
    vi.stubGlobal('api', {
      svcState: {
        getConfig: async () => ({ config: { download_dir: root } }),
        getUserDataDirectoryState: async () => ({
          state: { projectRoot: root, autoSaveRoot: root }
        })
      },
      svcFs: fs
    })
    vi.stubGlobal('indexedDB', fakeDb())
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: bytes.has(url),
        arrayBuffer: async () => new Uint8Array(bytes.get(url) ?? []).buffer
      }))
    )
    try {
      await saveCanvasItems(input, 'synthetic-project')
      const entry = [...text.entries()].find(([name]) => name.endsWith('.mpcanvas'))
      expect(entry).toBeDefined()
      const projectDir = path.win32.dirname(entry![0])
      const project = JSON.parse(entry![1]) as {
        items: Array<{ id: string; src: string; textures?: Record<string, string> }>
      }
      const image = project.items.find((item) => item.id === 'image')!
      const model = project.items.find((item) => item.id === 'model')!
      const refs: Array<[string, number[]]> = [
        [image.src, [1, 2]],
        [model.src, [3, 4]],
        [model.textures!.diffuse, [5, 6]]
      ]
      for (const [ref, expected] of refs) {
        expect(ref).toMatch(/^assets\//)
        expect(files.get(path.win32.join(projectDir, ref))).toEqual(new Uint8Array(expected))
      }
      if (legacy) {
        refs.forEach(([ref], index) => {
          const legacyRef = `assets/legacy-${index}.bin`
          files.set(
            path.win32.join(projectDir, legacyRef),
            files.get(path.win32.join(projectDir, ref))!
          )
          if (index === 0) image.src = legacyRef
          else if (index === 1) model.src = legacyRef
          else model.textures!.diffuse = legacyRef
        })
        text.set(entry![0], JSON.stringify(project))
      }
      vi.stubGlobal('indexedDB', fakeDb()) // Fresh empty IDB forces synthetic filesystem fallback.
      const restored = await loadCanvasItems('synthetic-project')
      const restoredImage = restored.items.find((item) => item.id === 'image')
      const restoredModel = restored.items.find((item) => item.id === 'model')
      expect(restoredImage?.type).toBe('image')
      expect(restoredModel?.type).toBe('model3d')
      if (restoredImage?.type !== 'image' || restoredModel?.type !== 'model3d')
        throw new Error('missing restored items')
      const expectedRefs = [image.src, model.src, model.textures!.diffuse]
      const urls = [restoredImage.src, restoredModel.src, restoredModel.textures!.diffuse]
      urls.forEach((url, index) => {
        expect(url.replace(/^local-media:\/\/\//, '').replace(/\//g, '\\')).toBe(
          path.win32.join(projectDir, expectedRefs[index])
        )
        expect(files.get(path.win32.join(projectDir, expectedRefs[index]))).toEqual(
          new Uint8Array(refs[index][1])
        )
      })
    } finally {
      if (priorPath) Object.defineProperty(window, 'path', priorPath)
      else Reflect.deleteProperty(window, 'path')
    }
  })
})

describe('canvas snapshot atomic staged fake', () => {
  // A staged in-memory model of abort/commit, not evidence of native IndexedDB isolation.
  // Writes are staged per transaction and applied when it completes; the failure modes hit
  // the transaction that writes the metadata record, i.e. the moment after the asset bytes
  // of a save were written and before the record that names them is committed.
  type StagedOp = { store: string; kind: 'put' | 'delete'; key: string; value?: unknown }

  function createStagedIndexedDb() {
    const committed = new Map<string, Map<string, unknown>>([
      ['canvas-items', new Map()],
      ['canvas-blobs', new Map()]
    ])
    let mode: 'success' | 'sync-throw' | 'async-abort' = 'success'
    const transactions: Array<{
      stores: string[]
      mode: string
      puts: string[]
      aborted: boolean
      committed: boolean
    }> = []
    const database = {
      objectStoreNames: { contains: (name: string) => committed.has(name) },
      createObjectStore: (name: string) => committed.set(name, new Map()),
      close: vi.fn(),
      transaction(names: string[], txMode: string) {
        const record = {
          stores: [...names],
          mode: txMode,
          puts: [] as string[],
          aborted: false,
          committed: false
        }
        transactions.push(record)
        const ops: StagedOp[] = []
        let pending = 0
        let settled = false
        const tx = {
          oncomplete: null as (() => void) | null,
          onabort: null as (() => void) | null,
          onerror: null as (() => void) | null,
          error: null as Error | null,
          abort() {
            if (settled) return
            settled = true
            record.aborted = true
            setTimeout(() => tx.onabort?.(), 0)
          },
          objectStore(name: string) {
            if (!names.includes(name)) throw new Error('store not in transaction')
            const request = <T>(produce: () => T) => {
              const req: { result?: T; onsuccess?: (() => void) | null } = {}
              pending += 1
              setTimeout(() => {
                if (!settled) {
                  req.result = produce()
                  req.onsuccess?.()
                }
                pending -= 1
                scheduleCompletion()
              }, 0)
              return req
            }
            const visibleKeys = () => {
              const keys = new Set(committed.get(name)!.keys())
              for (const op of ops) {
                if (op.store !== name) continue
                if (op.kind === 'put') keys.add(op.key)
                else keys.delete(op.key)
              }
              return [...keys]
            }
            return {
              put(value: unknown, key: string) {
                record.puts.push(name)
                if (mode === 'sync-throw' && name === 'canvas-items')
                  throw new Error('synthetic metadata put failure')
                ops.push({ store: name, kind: 'put', key, value })
                return request(() => key)
              },
              delete(key: string) {
                ops.push({ store: name, kind: 'delete', key })
                return request(() => undefined)
              },
              get(key: string) {
                return request(() => {
                  const staged = [...ops]
                    .reverse()
                    .find((op) => op.store === name && op.key === key)
                  return staged
                    ? staged.kind === 'put'
                      ? staged.value
                      : undefined
                    : committed.get(name)!.get(key)
                })
              },
              getAllKeys() {
                return request(() => visibleKeys())
              }
            }
          }
        }
        const scheduleCompletion = () => {
          setTimeout(() => {
            if (settled || pending > 0) return
            settled = true
            if (mode === 'async-abort' && ops.some((op) => op.store === 'canvas-items')) {
              tx.error = new Error('synthetic asynchronous request failure')
              record.aborted = true
              tx.onabort?.()
              return
            }
            for (const op of ops) {
              if (op.kind === 'put') committed.get(op.store)!.set(op.key, op.value)
              else committed.get(op.store)!.delete(op.key)
            }
            record.committed = true
            tx.oncomplete?.()
          }, 0)
        }
        scheduleCompletion()
        return tx
      }
    }
    return {
      committed,
      transactions,
      setMode(value: typeof mode) {
        mode = value
      },
      api: {
        open: () => {
          const request: { result?: typeof database; onsuccess?: () => void } = {}
          setTimeout(() => {
            request.result = database
            request.onsuccess?.()
          }, 0)
          return request
        }
      }
    }
  }

  function item(label: string, src: string): CanvasItem {
    return {
      id: 'image',
      type: 'image',
      src,
      fileName: 'fixture.png',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 0,
      locked: false,
      caption: label
    } as CanvasItem
  }

  const bytesOf = (value: unknown): number[] =>
    Array.from(new Uint8Array((value as { data: ArrayBuffer }).data))

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each(['sync-throw', 'async-abort', 'success'] as const)(
    'never leaves the record pointing at unwritten or replaced bytes in synthetic %s case',
    async (mode) => {
      const fake = createStagedIndexedDb()
      const sources = new Map([
        ['blob:synthetic-old', [1, 2]],
        ['blob:synthetic-new', [7, 8, 9]]
      ])
      vi.stubGlobal('indexedDB', fake.api)
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          arrayBuffer: async () => new Uint8Array(sources.get(url)!).buffer
        }))
      )
      vi.stubGlobal('api', undefined)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const blobs = fake.committed.get('canvas-blobs')!
      const records = fake.committed.get('canvas-items')!
      const recordedAssetKey = () =>
        (records.get('atomic-fixture') as { items: Array<{ assetKey: string }> }).items[0].assetKey

      await saveCanvasItems([item('old', 'blob:synthetic-old')], 'atomic-fixture')
      const oldMetadata = records.get('atomic-fixture')
      expect(oldMetadata).toBeDefined()
      const oldBlobKey = `atomic-fixture::canvas::asset::${recordedAssetKey()}`
      // The per-item blob the previous release reads (dual write for one release).
      const legacyBlobKey = 'atomic-fixture::canvas::image'
      expect([...blobs.keys()].sort()).toEqual([oldBlobKey, legacyBlobKey].sort())
      expect(bytesOf(blobs.get(oldBlobKey))).toEqual([1, 2])
      expect(bytesOf(blobs.get(legacyBlobKey))).toEqual([1, 2])

      fake.setMode(mode)
      fake.transactions.length = 0
      const pending = saveCanvasItems([item('new', 'blob:synthetic-new')], 'atomic-fixture')
      if (mode === 'success') await expect(pending).resolves.toBeUndefined()
      else await expect(pending).rejects.toThrow(/synthetic/)

      // The new bytes are written before, and in a different transaction than, the record;
      // only the per-item copy of the previous release is written together with the record.
      const metadataTx = fake.transactions.find((tx) => tx.puts.includes('canvas-items'))!
      expect(metadataTx.mode).toBe('readwrite')
      // The record and its revision marker, in the one metadata transaction (a record put
      // that throws is the last one issued).
      expect(metadataTx.puts.filter((store) => store === 'canvas-items')).toEqual(
        mode === 'sync-throw' ? ['canvas-items'] : ['canvas-items', 'canvas-items']
      )
      const assetTx = fake.transactions.find((tx) => tx.puts.includes('canvas-blobs'))!
      expect(assetTx.committed).toBe(true)
      expect(fake.transactions.indexOf(assetTx)).toBeLessThan(fake.transactions.indexOf(metadataTx))

      if (mode === 'success') {
        expect(metadataTx.committed).toBe(true)
        expect(records.get('atomic-fixture')).not.toEqual(oldMetadata)
        const newBlobKey = `atomic-fixture::canvas::asset::${recordedAssetKey()}`
        expect(newBlobKey).not.toBe(oldBlobKey)
        expect(bytesOf(blobs.get(newBlobKey))).toEqual([7, 8, 9])
        expect(bytesOf(blobs.get(legacyBlobKey))).toEqual([7, 8, 9])
        // The replaced asset is unreferenced after the commit; it is kept for one
        // more save (the replaced record named it) and then pruned.
        expect([...blobs.keys()].sort()).toEqual([newBlobKey, oldBlobKey, legacyBlobKey].sort())
        await saveCanvasItems([item('new', 'blob:synthetic-new')], 'atomic-fixture')
        expect([...blobs.keys()].sort()).toEqual([newBlobKey, legacyBlobKey].sort())
      } else {
        expect(metadataTx.aborted).toBe(true)
        expect(metadataTx.committed).toBe(false)
        // The previous board is intact: same record, and the bytes it names are untouched.
        expect(records.get('atomic-fixture')).toEqual(oldMetadata)
        expect(bytesOf(blobs.get(oldBlobKey))).toEqual([1, 2])
        // The per-item blob the previous release reads went down with the record.
        expect(bytesOf(blobs.get(legacyBlobKey))).toEqual([1, 2])
        // Nothing was deleted, and no stored key was rewritten: the failed save only left
        // an unreferenced blob behind.
        expect(
          fake.transactions.some(
            (tx) =>
              tx.stores.includes('canvas-blobs') &&
              tx !== assetTx &&
              tx !== metadataTx &&
              tx.puts.includes('canvas-blobs')
          )
        ).toBe(false)
        expect(
          [...blobs.keys()].filter((key) => key !== oldBlobKey && key !== legacyBlobKey)
        ).toHaveLength(1)
      }
    }
  )
})
