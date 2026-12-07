// purgeCanvasStorage always settles: an aborted IndexedDB transaction or an open blocked by
// another connection ends the purge (logged) instead of leaving it pending forever.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { purgeCanvasStorage } from './canvasStorage'

vi.mock('../QuickAppPage/components/QAppContext', () => ({ restoreGlobalQAppCache: vi.fn() }))
vi.mock('../ChatPage/chatPageShared', () => ({
  getDownloadFileNameFromUrl: vi.fn(),
  normalizeLocalMediaUrl: (value: string) => value
}))

type Callback = () => void
type FakeRequest = { result?: unknown; onsuccess?: Callback; onerror?: Callback }
type FakeOpenRequest = FakeRequest & { onblocked?: Callback; onupgradeneeded?: Callback }
type FakeTransaction = {
  oncomplete?: Callback
  onerror?: Callback
  onabort?: Callback
  error: null
  objectStore: () => {
    delete: () => FakeRequest
    getAllKeys: () => FakeRequest
  }
}
// What a transaction does once its requests ran: commit, or abort without an error event.
type Ending = 'complete' | 'abort'

const later = (callback: () => void) => setTimeout(callback, 0)

function createFakeIndexedDb(options: {
  open: 'success' | 'blocked'
  metadataEnding?: Ending
  blobKeys?: string[]
  blobDeleteEnding?: Ending
}) {
  const close = vi.fn()
  const transactions: string[] = []
  const database = {
    objectStoreNames: { contains: () => true },
    close,
    transaction: (storeName: string, mode: string): FakeTransaction => {
      transactions.push(`${storeName}:${mode}`)
      const ending =
        storeName === 'canvas-items'
          ? (options.metadataEnding ?? 'complete')
          : mode === 'readwrite'
            ? (options.blobDeleteEnding ?? 'complete')
            : 'complete'
      const tx: FakeTransaction = {
        error: null,
        objectStore: () => ({
          delete: () => ({}),
          getAllKeys: () => {
            const request: FakeRequest = {}
            later(() => {
              request.result = options.blobKeys ?? []
              request.onsuccess?.()
            })
            return request
          }
        })
      }
      later(() => later(() => (ending === 'complete' ? tx.oncomplete?.() : tx.onabort?.())))
      return tx
    }
  }
  let openRequest: FakeOpenRequest | null = null
  return {
    close,
    transactions,
    /** Lets a blocked open go through, as when the other connection closes. */
    unblock: () => {
      if (!openRequest) return
      openRequest.result = database
      openRequest.onsuccess?.()
    },
    factory: {
      open: () => {
        const request: FakeOpenRequest = {}
        openRequest = request
        later(() => {
          if (options.open === 'blocked') {
            request.onblocked?.()
            return
          }
          request.result = database
          request.onsuccess?.()
        })
        return request
      }
    }
  }
}

const originalIndexedDb = globalThis.indexedDB

function installIndexedDb(factory: unknown) {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    writable: true,
    value: factory
  })
}

/** 'settled' once the purge has settled, 'pending' when it has not after a while. */
async function settlement(purge: Promise<void>): Promise<'settled' | 'pending'> {
  return await Promise.race([
    purge.then(() => 'settled' as const),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 300))
  ])
}

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  installIndexedDb(originalIndexedDb)
})

describe('purgeCanvasStorage', () => {
  it('deletes the record and the blobs of the canvas, and closes the connection', async () => {
    const idb = createFakeIndexedDb({
      open: 'success',
      blobKeys: ['purge-ok::canvas::a', 'other::canvas::b']
    })
    installIndexedDb(idb.factory)

    expect(await settlement(purgeCanvasStorage('purge-ok'))).toBe('settled')
    expect(idb.transactions).toEqual([
      'canvas-items:readwrite',
      'canvas-blobs:readonly',
      'canvas-blobs:readwrite'
    ])
    expect(idb.close).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('settles when the metadata delete transaction aborts', async () => {
    const idb = createFakeIndexedDb({ open: 'success', metadataEnding: 'abort' })
    installIndexedDb(idb.factory)

    expect(await settlement(purgeCanvasStorage('purge-aborted'))).toBe('settled')
    expect(warn).toHaveBeenCalledWith('[Canvas Storage] Purge failed:', expect.any(Error))
    expect(idb.close).toHaveBeenCalledTimes(1)
  })

  it('settles when a blob delete transaction aborts', async () => {
    const idb = createFakeIndexedDb({
      open: 'success',
      blobKeys: ['purge-blob::canvas::a'],
      blobDeleteEnding: 'abort'
    })
    installIndexedDb(idb.factory)

    expect(await settlement(purgeCanvasStorage('purge-blob'))).toBe('settled')
    expect(idb.close).toHaveBeenCalledTimes(1)
  })

  it('settles when the open is blocked by another connection, and closes it if it opens later', async () => {
    const idb = createFakeIndexedDb({ open: 'blocked' })
    installIndexedDb(idb.factory)

    expect(await settlement(purgeCanvasStorage('purge-blocked'))).toBe('settled')
    expect(warn).toHaveBeenCalledWith('[Canvas Storage] Purge failed:', expect.any(Error))
    expect(idb.transactions).toEqual([])

    idb.unblock()
    expect(idb.close).toHaveBeenCalledTimes(1)
    expect(idb.transactions).toEqual([])
  })
})
