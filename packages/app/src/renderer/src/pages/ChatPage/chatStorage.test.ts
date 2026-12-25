import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeIDBKeyRange, installFakeIDBKeyRange } from '../../testUtils/fakeIdbKeyRange'
import { createFakeChatIndexedDb, type FakeChatIndexedDb } from '../../testUtils/fakeChatIndexedDb'
import { readMemberModelChoice } from './agentTeam'

// chatStorage reads one scope through a key range; jsdom has no IDBKeyRange of its own.
installFakeIDBKeyRange()

const managedMediaApiMock = vi.hoisted(() => ({
  migrateLegacyDataUrl: vi.fn(),
  reclaimLegacyMigration: vi.fn()
}))

vi.mock('../../utils/windowUtils', () => ({
  api: () => ({ svcManagedMedia: managedMediaApiMock })
}))

type StoreMap = Map<string, Map<string, unknown>>

function cloneValue<T>(value: T): T {
  if (value !== undefined && typeof structuredClone === 'function') {
    return structuredClone(value)
  }
  return value === undefined ? value : JSON.parse(JSON.stringify(value))
}

/** Returns the release function of a hold taken on the request's transaction. */
type TakeHold = () => () => void

class FakeIDBObjectStore {
  constructor(
    private stores: StoreMap,
    private storeName: string,
    private state: {
      failGetAllOnce: boolean
      failPutOnce: boolean
      getAllCount: number
      getCount: number
      putCount: number
      clearCount: number
    },
    private takeHold: TakeHold = () => () => undefined
  ) {}

  /**
   * Run a request's callback on the next timer turn. The request holds its transaction open from
   * now until its callback has returned, as in a browser, so a put made in onsuccess lands before
   * the transaction completes.
   */
  private respond(callback: () => void): void {
    const release = this.takeHold()
    setTimeout(() => {
      try {
        callback()
      } finally {
        release()
      }
    }, 0)
  }

  get(key: string): {
    result?: unknown
    error?: DOMException
    onsuccess?: () => void
    onerror?: () => void
  } {
    const request: {
      result?: unknown
      error?: DOMException
      onsuccess?: () => void
      onerror?: () => void
    } = {}

    this.respond(() => {
      this.state.getCount += 1
      const value = this.stores.get(this.storeName)?.get(key)
      request.result = value === undefined ? undefined : cloneValue(value)
      request.onsuccess?.()
    })

    return request
  }

  getAll(range?: FakeIDBKeyRange): {
    result?: unknown[]
    error?: DOMException
    onsuccess?: () => void
    onerror?: () => void
  } {
    const request: {
      result?: unknown[]
      error?: DOMException
      onsuccess?: () => void
      onerror?: () => void
    } = {}

    this.respond(() => {
      this.state.getAllCount += 1
      if (this.state.failGetAllOnce) {
        this.state.failGetAllOnce = false
        const error = new Error(
          'Data lost due to missing file. Affected record should be considered irrecoverable'
        )
        error.name = 'NotReadableError'
        request.error = error as DOMException
        request.onerror?.()
        return
      }

      request.result = [...(this.stores.get(this.storeName)?.entries() || [])]
        .filter(([key]) => !range || range.includes(key))
        .map(([, value]) => cloneValue(value))
      request.onsuccess?.()
    })

    return request
  }

  /** Keys only; the scoped readers use it once per connection to look for stray keys. */
  getAllKeys(): { result?: string[]; onsuccess?: () => void; onerror?: () => void } {
    const request: { result?: string[]; onsuccess?: () => void; onerror?: () => void } = {}
    this.respond(() => {
      request.result = [...(this.stores.get(this.storeName)?.keys() || [])]
      request.onsuccess?.()
    })
    return request
  }

  private pendingError: DOMException | null = null

  consumeError(): DOMException | null {
    const error = this.pendingError
    this.pendingError = null
    return error
  }

  put(value: unknown): void {
    if (this.state.failPutOnce) {
      this.state.failPutOnce = false
      this.pendingError = new DOMException('Injected IndexedDB put failure', 'UnknownError')
      return
    }
    const record = value as { storageKey?: string; id?: string }
    const key = record.storageKey || record.id
    if (!key) {
      throw new Error('Missing fake IndexedDB keyPath value')
    }
    this.state.putCount += 1
    this.stores.get(this.storeName)?.set(key, cloneValue(value))
  }

  clear(): void {
    this.state.clearCount += 1
    this.stores.get(this.storeName)?.clear()
  }

  delete(key: string): void {
    this.stores.get(this.storeName)?.delete(key)
  }
}

class FakeIDBTransaction {
  error: DOMException | null = null
  oncomplete: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  aborted = false
  abort(): void {
    this.aborted = true
    setTimeout(() => this.onabort?.(), 0)
  }

  // A transaction completes once it has lived 5 ms and no request is pending. A fixed 5 ms timer
  // alone is not enough: on a busy machine (parallel test runs) Node runs every due timer of one
  // duration before the timers of another, so this completion could fire before the 0 ms callback
  // of a get issued in the same turn, and the save resolved before its put.
  private holds = 0
  private minimumLifetimeElapsed = false
  private completed = false

  constructor(
    private stores: StoreMap,
    private state: {
      failGetAllOnce: boolean
      failPutOnce: boolean
      getAllCount: number
      getCount: number
      putCount: number
      clearCount: number
    }
  ) {
    setTimeout(() => {
      this.minimumLifetimeElapsed = true
      this.settle()
    }, 5)
  }

  objectStore(name: string): FakeIDBObjectStore {
    const store = this.stores.get(name)
    if (!store) {
      throw new Error(`Missing fake object store: ${name}`)
    }
    return new FakeIDBObjectStore(this.stores, name, this.state, () => this.takeHold())
  }

  private takeHold(): () => void {
    this.holds += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.holds -= 1
      this.settle()
    }
  }

  private settle(): void {
    if (this.completed || !this.minimumLifetimeElapsed || this.holds > 0) return
    this.completed = true
    if (!this.error && !this.aborted) this.oncomplete?.()
  }
}

class FakeIDBDatabase {
  onclose: (() => void) | null = null
  onversionchange: (() => void) | null = null
  objectStoreNames: { contains: (name: string) => boolean }

  constructor(
    private stores: StoreMap,
    private state: {
      failGetAllOnce: boolean
      failPutOnce: boolean
      getAllCount: number
      getCount: number
      putCount: number
      clearCount: number
    }
  ) {
    this.objectStoreNames = {
      contains: (name: string) => this.stores.has(name)
    }
  }

  createObjectStore(name: string): FakeIDBObjectStore {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map())
    }
    return new FakeIDBObjectStore(this.stores, name, this.state)
  }

  transaction(_name: string, _mode: string): FakeIDBTransaction {
    const tx = new FakeIDBTransaction(this.stores, this.state)
    const originalObjectStore = tx.objectStore.bind(tx)
    tx.objectStore = (name: string) => {
      const store = originalObjectStore(name)
      const originalPut = store.put.bind(store)
      store.put = (value: unknown) => {
        originalPut(value)
        const error = store.consumeError()
        if (error) {
          tx.error = error
          setTimeout(() => tx.onerror?.(), 0)
        }
      }
      return store
    }
    return tx
  }

  close(): void {
    this.onclose?.()
  }
}

function createFakeIndexedDb() {
  const state = {
    failGetAllOnce: true,
    failPutOnce: false,
    getAllCount: 0,
    getCount: 0,
    putCount: 0,
    clearCount: 0
  }
  const deletedNames: string[] = []
  let stores: StoreMap = new Map()
  let database: FakeIDBDatabase | null = null

  return {
    deletedNames,
    state,
    api: {
      open: (_name: string, _version: number) => {
        const request: {
          result?: FakeIDBDatabase
          error?: DOMException
          onupgradeneeded?: (event: { target: { result: FakeIDBDatabase } }) => void
          onsuccess?: () => void
          onerror?: () => void
          onblocked?: () => void
        } = {}

        setTimeout(() => {
          if (!database) {
            database = new FakeIDBDatabase(stores, state)
            request.result = database
            request.onupgradeneeded?.({ target: { result: database } })
          }

          request.result = database
          request.onsuccess?.()
        }, 0)

        return request
      },
      deleteDatabase: (name: string) => {
        const request: {
          error?: DOMException
          onsuccess?: () => void
          onerror?: () => void
          onblocked?: () => void
        } = {}

        setTimeout(() => {
          deletedNames.push(name)
          stores = new Map()
          database = null
          request.onsuccess?.()
        }, 0)

        return request
      }
    }
  }
}

describe('chatStorage', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    managedMediaApiMock.migrateLegacyDataUrl.mockReset()
    managedMediaApiMock.reclaimLegacyMigration.mockReset()
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('round-trips the default general marker without backfilling a legacy empty conversation on read', async () => {
    const fake = createFakeIndexedDb()
    fake.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fake.api)
    const storage = await import('./chatStorage')
    const { createChatSession } = await import('./chatSessionUtils')
    const fresh = createChatSession('New', 'my-model', null, { localOrdinary: true })
    const legacy = { id: 'already-here', title: 'Unchanged', messages: [] }
    const scope = 'general-roundtrip'
    await storage.saveSessionToDB(fresh, scope)
    await storage.saveSessionToDB(legacy, scope)
    const writes = fake.state.putCount
    expect(await storage.loadSessionFromDB(fresh.id, scope)).toMatchObject({
      assistantPreset: 'general',
      profileId: 'my-model'
    })
    const previous = await storage.loadSessionFromDB(legacy.id, scope)
    expect(previous).toMatchObject(legacy)
    expect(previous).not.toHaveProperty('assistantPreset')
    expect(fake.state.putCount).toBe(writes)
  })

  it('round-trips versioned team model settings and unknown nested fields while preserving CAS conflicts', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-settings-roundtrip'
    const teamSettings = {
      maxMembers: 4,
      defaultModel: null,
      autoCleanup: false,
      memberModelSelection: { version: 1 as const, profileId: 'fixture-model' },
      futureSettings: { nested: { values: ['alpha', { enabled: true }] }, revision: 7 }
    }
    const original = { id: 'fixture-lead', title: 'original', messages: [], teamSettings }
    await storage.saveSessionToDB(original, scope, { expectedSession: null })
    const loaded = await storage.loadSessionFromDB(original.id, scope)
    expect(loaded).not.toBeNull()
    expect(loaded?.teamSettings).toEqual(teamSettings)

    const edited = { ...loaded!, title: 'unrelated edit' }
    await storage.saveSessionToDB(edited, scope, { expectedSession: loaded })
    const afterEdit = await storage.loadSessionFromDB(original.id, scope)
    expect(afterEdit?.title).toBe('unrelated edit')
    expect(afterEdit?.teamSettings).toEqual(teamSettings)

    const thirdParty = { ...afterEdit!, title: 'third party edit' }
    await storage.saveSessionToDB(thirdParty, scope, { expectedSession: afterEdit })
    await expect(
      storage.saveSessionToDB({ ...afterEdit!, title: 'stale edit' }, scope, {
        expectedSession: afterEdit
      })
    ).rejects.toBeInstanceOf(storage.ChatSessionSaveConflictError)
    const final = await storage.loadSessionFromDB(original.id, scope)
    expect(final?.title).toBe('third party edit')
    expect(final?.teamSettings).toEqual(teamSettings)
  })

  it('round-trips display-only canvas_image attachment metadata through IndexedDB', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-attachment-metadata'
    const attachment = {
      type: 'image' as const,
      url: 'local-media://canvas-image.png',
      mimeType: 'image/png',
      fileName: 'canvas-image.png',
      metadata: { source: 'canvas_image', displayOnly: true }
    }
    const original = {
      id: 'fixture-canvas-image',
      title: 'canvas image',
      messages: [{ role: 'assistant' as const, content: 'Here it is', attachments: [attachment] }]
    }
    await storage.saveSessionToDB(original, scope, { expectedSession: null })
    const loaded = await storage.loadSessionFromDB(original.id, scope)
    expect(loaded?.messages[0].attachments).toEqual([attachment])
  })

  it('marks queued channel receipts unknown and persists recovery on load', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-receipt-recovery'
    const lead: import('./chatStorage').ChatSession = {
      id: 'receipt-recovery-lead',
      title: 'Lead',
      messages: [],
      teamMessageReceipts: [
        {
          version: 1,
          id: 'message-1',
          recipientId: 'member-1',
          teamKey: 'team-key',
          text: 'hello',
          state: 'queued',
          createdAt: 1,
          updatedAt: 1
        },
        {
          version: 1,
          id: 'message-2',
          recipientId: 'member-1',
          teamKey: 'team-key',
          text: 'already confirmed',
          state: 'acknowledged',
          createdAt: 2,
          updatedAt: 2
        }
      ]
    }

    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    expect(fakeIndexedDb.state.putCount).toBe(1)

    const recovered = await storage.loadSessionFromDB(lead.id, scope)
    expect(recovered?.teamMessageReceipts).toEqual([
      expect.objectContaining({ id: 'message-1', state: 'unknown' }),
      expect.objectContaining({ id: 'message-2', state: 'acknowledged' })
    ])
    expect(fakeIndexedDb.state.putCount).toBe(2)

    const secondLoad = await storage.loadSessionFromDB(lead.id, scope)
    expect(secondLoad?.teamMessageReceipts).toEqual(recovered?.teamMessageReceipts)
    expect(fakeIndexedDb.state.putCount).toBe(2)
  })

  it('recovers queued channel receipts when listing all sessions', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-receipt-list-recovery'
    const lead: import('./chatStorage').ChatSession = {
      id: 'receipt-list-recovery-lead',
      title: 'Lead',
      messages: [],
      teamMessageReceipts: [
        {
          version: 1,
          id: 'message-list-1',
          recipientId: 'member-1',
          teamKey: 'team-key',
          text: 'hello from list',
          state: 'queued',
          createdAt: 1,
          updatedAt: 1
        }
      ]
    }

    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const loaded = await storage.loadAllSessions(scope)

    expect(loaded).toEqual([
      expect.objectContaining({
        id: lead.id,
        teamMessageReceipts: [expect.objectContaining({ id: 'message-list-1', state: 'unknown' })]
      })
    ])
    expect(fakeIndexedDb.state.putCount).toBe(2)
  })

  it.each([
    { name: 'present undefined marker', after: { memberModelSelection: undefined } },
    {
      name: 'future version marker',
      after: { memberModelSelection: { version: 7, profileId: 'fixture' } }
    }
  ])('rejects a stale CAS instead of erasing a $name', async ({ after }) => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-undefined-marker'
    const base = {
      id: 'fixture-marker-lead',
      title: 'Lead',
      messages: [],
      teamSettings: { maxMembers: 4, defaultModel: null, autoCleanup: false }
    }
    await storage.saveSessionToDB(base, scope, { expectedSession: null })
    const old = await storage.loadSessionFromDB(base.id, scope)
    expect(old).not.toBeNull()
    const thirdParty = {
      ...old!,
      teamSettings: { ...old!.teamSettings!, ...after }
    } as unknown as import('./chatStorage').ChatSession
    // The current client intentionally forbids marker transitions. Simulate an independent
    // historical/other-version writer, without using the API whose guard is under test.
    const dbRequest = fakeIndexedDb.api.open('fixture', 2)
    const db = await new Promise<FakeIDBDatabase>((resolve) => {
      dbRequest.onsuccess = () => resolve(dbRequest.result!)
    })
    db.transaction('sessions-v2', 'readwrite')
      .objectStore('sessions-v2')
      .put({ ...thirdParty, storageKey: `${scope}\u0000${base.id}` })
    const saved = await storage.loadSessionFromDB(base.id, scope)
    expect(Object.hasOwn(saved!.teamSettings!, 'memberModelSelection')).toBe(true)
    expect(storage.normalizedSessionsEqual(saved!, old!, scope)).toBe(false)
    const unrelatedEdit = { ...old!, teamSettings: { ...old!.teamSettings!, maxMembers: 5 } }
    await expect(
      storage.saveSessionToDB(unrelatedEdit, scope, { expectedSession: old })
    ).rejects.toBeInstanceOf(storage.ChatSessionSaveConflictError)
    const final = await storage.loadSessionFromDB(base.id, scope)
    expect(Object.hasOwn(final!.teamSettings!, 'memberModelSelection')).toBe(true)
    expect(final!.teamSettings?.maxMembers).toBe(4)
    expect(final!.teamSettings!.memberModelSelection).toEqual(after.memberModelSelection)
  })

  it('keeps the marker if an in-place updater mutates a detached candidate', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-marker-updater'
    const lead: import('./chatStorage').ChatSession = {
      id: 'marker-updater-lead',
      title: 'Lead',
      messages: [],
      teamSettings: {
        maxMembers: 4,
        defaultModel: null,
        autoCleanup: false,
        memberModelSelection: { version: 1, profileId: 'fixture' }
      }
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = await storage.loadSessionFromDB(lead.id, scope)
    const result = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot!,
      update: (current) => {
        delete current.teamSettings!.memberModelSelection
        return current
      }
    })
    expect(result).toBeNull()
    const saved = await storage.loadSessionFromDB(lead.id, scope)
    expect(saved?.teamSettings?.memberModelSelection).toEqual({ version: 1, profileId: 'fixture' })
  })

  it('rejects in-place mutation of an unknown nested marker field and permits unrelated updates', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-marker-opaque'
    const marker: { version: 1; profileId: string; future: { guarded?: undefined } } = {
      version: 1,
      profileId: 'fixture',
      future: { guarded: undefined }
    }
    const lead: import('./chatStorage').ChatSession = {
      id: 'marker-opaque-lead',
      title: 'Lead',
      messages: [],
      teamSettings: {
        maxMembers: 4,
        defaultModel: null,
        autoCleanup: false,
        memberModelSelection: marker
      }
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = (await storage.loadSessionFromDB(lead.id, scope))!
    const rejected = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      update: (current) => {
        const value = current.teamSettings!.memberModelSelection as typeof marker
        delete value.future.guarded
        return current
      }
    })
    expect(rejected).toBeNull()
    const afterReject = (await storage.loadSessionFromDB(lead.id, scope))!
    expect(
      Object.hasOwn(
        (afterReject.teamSettings!.memberModelSelection as typeof marker).future,
        'guarded'
      )
    ).toBe(true)
    const accepted = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: afterReject,
      update: (current) => ({ ...current, title: 'Updated' })
    })
    expect(accepted?.title).toBe('Updated')
    expect(
      Object.hasOwn(
        (accepted!.teamSettings!.memberModelSelection as typeof marker).future,
        'guarded'
      )
    ).toBe(true)
  })

  it('rejects a stale snapshot that drops an undefined nested future marker field', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-marker-stale-nested'
    const marker: { version: 1; profileId: string; future: { guarded?: undefined } } = {
      version: 1,
      profileId: 'fixture',
      future: { guarded: undefined }
    }
    const lead: import('./chatStorage').ChatSession = {
      id: 'marker-stale-nested',
      title: 'Lead',
      messages: [],
      teamSettings: {
        maxMembers: 4,
        defaultModel: null,
        autoCleanup: false,
        memberModelSelection: marker
      }
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const saved = (await storage.loadSessionFromDB(lead.id, scope))!
    const stale = structuredClone(saved)
    delete (stale.teamSettings!.memberModelSelection as typeof marker).future.guarded
    expect(storage.normalizedSessionsEqual(saved, stale, scope)).toBe(false)
    await expect(
      storage.saveSessionToDB({ ...stale, title: 'stale edit' }, scope, { expectedSession: stale })
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    const after = (await storage.loadSessionFromDB(lead.id, scope))!
    const persistedMarker = after.teamSettings!.memberModelSelection as typeof marker
    expect(after.title).toBe('Lead')
    expect(Object.hasOwn(persistedMarker.future, 'guarded')).toBe(true)
  })

  it('compare-and-update refuses a stale snapshot and writes a matching one, with a predicate copy that cannot leak', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-compare-update-conflict'
    const longText = 'x'.repeat(40000)
    const lead: import('./chatStorage').ChatSession = {
      id: 'compare-update-lead',
      title: 'Lead',
      messages: [{ role: 'user', content: longText }]
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = (await storage.loadSessionFromDB(lead.id, scope))!

    // A snapshot that no longer matches the record is refused and nothing is written.
    const stale: import('./chatStorage').ChatSession = { ...snapshot, title: 'stale' }
    const refused = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: stale,
      update: (current) => ({ ...current, title: 'stale write' })
    })
    expect(refused).toBeNull()
    expect((await storage.loadSessionFromDB(lead.id, scope))?.title).toBe('Lead')

    // A matching snapshot is written; the predicate gets its own containers (mutating them,
    // nested message included, must not reach the record) and sees the stored values.
    let predicateSawLongText: string | undefined
    const accepted = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      shouldUpdate: (current) => {
        predicateSawLongText = current.messages[0]?.content
        current.title = 'mutated by predicate'
        current.messages[0].content = 'forged by predicate'
        return true
      },
      update: (current) => ({ ...current, title: 'Updated' })
    })
    expect(predicateSawLongText).toBe(longText)
    expect(accepted?.title).toBe('Updated')
    const after = (await storage.loadSessionFromDB(lead.id, scope))!
    expect(after.title).toBe('Updated')
    expect(after.messages[0].content).toBe(longText)
  })

  it('gives the compare-and-update predicate container copies that keep shared references and own __proto__ keys', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-compare-update-graph'
    const shared = { note: 'shared child' }
    // JSON.parse makes __proto__ an own data property (not a prototype).
    const protoKeyed = JSON.parse('{"__proto__":{"polluted":true},"plain":1}') as Record<
      string,
      unknown
    >
    const withMetadata = (message: Record<string, unknown>) => message as never
    const lead: import('./chatStorage').ChatSession = {
      id: 'compare-update-graph-lead',
      title: 'Graph',
      messages: [
        withMetadata({
          role: 'user',
          content: 'with metadata',
          extra: { first: shared, second: shared, protoKeyed }
        })
      ]
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = (await storage.loadSessionFromDB(lead.id, scope))!
    let predicateSaw: {
      sameShared: boolean
      ownProto: boolean
      protoIsObjectPrototype: boolean
    } | null = null
    const accepted = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      shouldUpdate: (current) => {
        const extra = (current.messages[0] as unknown as { extra: Record<string, unknown> }).extra
        const protoCopy = extra.protoKeyed as Record<string, unknown>
        predicateSaw = {
          sameShared: extra.first === extra.second,
          ownProto: Object.hasOwn(protoCopy, '__proto__'),
          protoIsObjectPrototype: Object.getPrototypeOf(protoCopy) === Object.prototype
        }
        // Mutating the copy (nested shared object, own __proto__ key's object) stays on the copy.
        ;(extra.first as { note: string }).note = 'mutated by predicate'
        ;(protoCopy as Record<string, unknown>)['plain'] = 2
        return true
      },
      update: (current) => ({ ...current, title: 'Graph updated' })
    })
    expect(predicateSaw).toEqual({
      sameShared: true,
      ownProto: true,
      protoIsObjectPrototype: true
    })
    expect(accepted?.title).toBe('Graph updated')
    const after = (await storage.loadSessionFromDB(lead.id, scope))!
    const extra = (after.messages[0] as unknown as { extra: Record<string, unknown> }).extra
    expect((extra.first as { note: string }).note).toBe('shared child')
    expect((extra.protoKeyed as Record<string, unknown>).plain).toBe(1)
    expect(Object.hasOwn(extra.protoKeyed as object, '__proto__')).toBe(true)
    expect((extra.protoKeyed as Record<string, Record<string, unknown>>)['__proto__']).toEqual({
      polluted: true
    })
  })

  it('keeps compare-and-update working when a stored record has teamSettings: null, and still fences markers', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-compare-update-null-team-settings'
    const lead = {
      id: 'compare-update-null-settings-lead',
      title: 'Null settings',
      messages: [{ role: 'user', content: 'hello' }],
      teamSettings: null
    } as unknown as import('./chatStorage').ChatSession
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = (await storage.loadSessionFromDB(lead.id, scope))!
    expect(Object.hasOwn(snapshot, 'teamSettings')).toBe(true)
    expect(snapshot.teamSettings).toBeNull()

    // Adding a member-model marker to a record whose null teamSettings means "no marker" is refused.
    const withChoice = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      update: (current) => ({
        ...current,
        memberModelChoice: { version: 1, profileId: 'fixture' }
      })
    })
    expect(withChoice).toBeNull()
    const withSelection = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      update: (current) => ({
        ...current,
        teamSettings: {
          maxMembers: 4,
          defaultModel: null,
          autoCleanup: false,
          memberModelSelection: { version: 1, profileId: 'fixture' }
        }
      })
    })
    expect(withSelection).toBeNull()

    // The matched ordinary update succeeds (no Object.hasOwn(null, ...) throw) and leaves null alone.
    const accepted = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      shouldUpdate: (current) =>
        Object.hasOwn(current, 'teamSettings') && current.teamSettings === null,
      update: (current) => ({ ...current, title: 'Null settings updated' })
    })
    expect(accepted?.title).toBe('Null settings updated')
    const after = (await storage.loadSessionFromDB(lead.id, scope))!
    expect(after.title).toBe('Null settings updated')
    expect(Object.hasOwn(after, 'teamSettings')).toBe(true)
    expect(after.teamSettings).toBeNull()
  })

  it('falls back to structuredClone when the predicate copy meets a Map and a Set sharing a plain value', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-compare-update-mixed-graph'
    const shared = { note: 'shared across containers' }
    type MixedExtra = {
      plain: { note: string }
      map: Map<string, { note: string }>
      set: Set<{ note: string }>
    }
    const withExtra = (message: Record<string, unknown>) => message as never
    const lead: import('./chatStorage').ChatSession = {
      id: 'compare-update-mixed-graph-lead',
      title: 'Mixed graph',
      messages: [
        withExtra({
          role: 'user',
          content: 'with a map and a set',
          extra: { plain: shared, map: new Map([['key', shared]]), set: new Set([shared]) }
        })
      ]
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = (await storage.loadSessionFromDB(lead.id, scope))!
    let saw: { sameInMap: boolean; inSet: boolean } | null = null
    const accepted = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      shouldUpdate: (current) => {
        const extra = (current.messages[0] as unknown as { extra: MixedExtra }).extra
        const inMap = extra.map.get('key')
        saw = { sameInMap: inMap === extra.plain, inSet: extra.set.has(extra.plain) }
        // Mutating a value shared inside the copy must not reach the record.
        ;(inMap as { note: string }).note = 'mutated by predicate'
        return true
      },
      update: (current) => ({ ...current, title: 'Mixed graph updated' })
    })
    expect(saw).toEqual({ sameInMap: true, inSet: true })
    expect(accepted?.title).toBe('Mixed graph updated')
    const after = (await storage.loadSessionFromDB(lead.id, scope))!
    const extra = (after.messages[0] as unknown as { extra: MixedExtra }).extra
    expect(extra.plain.note).toBe('shared across containers')
    expect(extra.map.get('key')).toBe(extra.plain)
    expect(extra.set.has(extra.plain)).toBe(true)
  })

  it('keeps array holes, extra keys and an own __proto__ key in the predicate copy', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-compare-update-array-graph'
    const list: unknown[] = new Array(3)
    list[0] = 'a'
    list[2] = 'c'
    Object.defineProperty(list, 'extra', {
      value: { n: 1 },
      enumerable: true,
      writable: true,
      configurable: true
    })
    Object.defineProperty(list, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true
    })
    const withExtra = (message: Record<string, unknown>) => message as never
    const lead: import('./chatStorage').ChatSession = {
      id: 'compare-update-array-graph-lead',
      title: 'Array graph',
      messages: [withExtra({ role: 'user', content: 'with a sparse array', extra: { list } })]
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const snapshot = (await storage.loadSessionFromDB(lead.id, scope))!
    let saw: { hole: boolean; extraN: number; ownProto: boolean; arrayPrototype: boolean } | null =
      null
    const accepted = await storage.compareAndUpdateSessionInDB(lead.id, scope, {
      expectedSession: snapshot,
      shouldUpdate: (current) => {
        const copy = (current.messages[0] as unknown as { extra: { list: unknown[] } }).extra.list
        saw = {
          hole: !(1 in copy),
          extraN: (copy as unknown as { extra: { n: number } }).extra.n,
          ownProto: Object.hasOwn(copy, '__proto__'),
          arrayPrototype: Object.getPrototypeOf(copy) === Array.prototype
        }
        ;(copy as unknown as { extra: { n: number } }).extra.n = 99
        return true
      },
      update: (current) => ({ ...current, title: 'Array graph updated' })
    })
    expect(saw).toEqual({
      hole: true,
      extraN: 1,
      ownProto: true,
      arrayPrototype: true
    })
    expect(accepted?.title).toBe('Array graph updated')
    const after = (await storage.loadSessionFromDB(lead.id, scope))!
    const afterList = (after.messages[0] as unknown as { extra: { list: unknown[] } }).extra.list
    expect(afterList.length).toBe(3)
    expect(1 in afterList).toBe(false)
    expect((afterList as unknown as { extra: { n: number } }).extra.n).toBe(1)
    expect(Object.hasOwn(afterList, '__proto__')).toBe(true)
  })

  it('rejects a whole-session save that removes a stored marker even with a matched baseline', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const scope = 'fixture-marker-removal'
    const lead: import('./chatStorage').ChatSession = {
      id: 'marker-removal',
      title: 'Lead',
      messages: [],
      teamSettings: {
        maxMembers: 4,
        defaultModel: null,
        autoCleanup: false,
        memberModelSelection: { version: 1, profileId: 'fixture' }
      }
    }
    await storage.saveSessionToDB(lead, scope, { expectedSession: null })
    const saved = (await storage.loadSessionFromDB(lead.id, scope))!
    const removing = structuredClone(saved)
    delete removing.teamSettings!.memberModelSelection
    await expect(
      storage.saveSessionToDB(removing, scope, { expectedSession: saved })
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    await expect(storage.saveSessionToDB(removing, scope)).rejects.toMatchObject({
      code: 'CHAT_SESSION_SAVE_CONFLICT'
    })
    expect(
      (await storage.loadSessionFromDB(lead.id, scope))?.teamSettings?.memberModelSelection
    ).toEqual({ version: 1, profileId: 'fixture' })
  })

  it('persists only explicit member choice and rejects ordinary writes and stale snapshots', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = { id: 'lead', title: 'Lead', messages: [], profileId: 'leader' }
    const member = {
      id: 'member',
      title: 'Member',
      messages: [],
      teamLeadId: 'lead',
      teamMemberName: 'writer',
      profileId: 'leader',
      sessionUrl: 'old',
      sessionProfileId: 'leader',
      sessionRouteFingerprint: 'old'
    }
    await storage.saveSessionToDB(lead, 'scope')
    const admitted = (
      await storage.createTeamMemberInDB({ scope: 'scope', expectedLead: lead, member })
    ).member
    const selected = await storage.setTeamMemberModelChoiceInDB({
      scope: 'scope',
      expectedLead: lead,
      expectedMember: admitted,
      profileId: 'explicit'
    })
    expect(selected.member.memberModelChoice).toEqual({ version: 1, profileId: 'explicit' })
    expect(selected.member.sessionUrl).toBeUndefined()
    expect(selected.member.sessionProfileId).toBeUndefined()
    expect(selected.member.sessionRouteFingerprint).toBeUndefined()
    expect((await storage.loadSessionFromDB('member', 'scope'))?.profileId).toBe('leader')
    await expect(storage.saveSessionToDB(admitted, 'scope')).rejects.toMatchObject({
      code: 'CHAT_SESSION_SAVE_CONFLICT'
    })
    await expect(
      storage.saveSessionToDB(
        { ...selected.member, memberModelChoice: { version: 1, profileId: 'other' } },
        'scope',
        { expectedSession: selected.member }
      )
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    await expect(
      storage.compareAndUpdateSessionInDB('member', 'scope', {
        expectedSession: selected.member,
        update: (s) => ({ ...s, memberModelChoice: undefined })
      })
    ).resolves.toBeNull()
    await expect(
      storage.setTeamMemberModelChoiceInDB({
        scope: 'scope',
        expectedLead: lead,
        expectedMember: admitted,
        profileId: 'other'
      })
    ).rejects.toThrow()
    await expect(
      storage.saveSessionToDB(
        { ...member, id: 'forged', memberModelChoice: { version: 1, profileId: 'x' } },
        'scope'
      )
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    const ended = await storage.endTeamInDB({ scope: 'scope', expectedLead: lead })
    await expect(
      storage.setTeamMemberModelChoiceInDB({
        scope: 'scope',
        expectedLead: ended.lead,
        expectedMember: ended.members[0],
        profileId: 'other'
      })
    ).rejects.toThrow()
  })

  it('fences repeated selection, changed lead generation, identity and third-party marker writes', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = { id: 'lead', title: 'Lead', messages: [], teamGeneration: 2 }
    const member = {
      id: 'member',
      title: 'Member',
      messages: [],
      teamLeadId: 'lead',
      teamMemberName: 'writer'
    }
    await storage.saveSessionToDB(lead, 'scope')
    const admitted = (
      await storage.createTeamMemberInDB({ scope: 'scope', expectedLead: lead, member })
    ).member
    const select = (
      expectedLead: typeof lead,
      expectedMember: typeof admitted,
      profileId: string,
      shouldUpdate?: () => boolean
    ) =>
      storage.setTeamMemberModelChoiceInDB({
        scope: 'scope',
        expectedLead,
        expectedMember,
        profileId,
        shouldUpdate
      })
    const original = await storage.loadSessionFromDB('member', 'scope')
    await expect(select({ ...lead, teamGeneration: 1 }, admitted, 'wrong')).rejects.toThrow()
    await expect(select(lead, { ...admitted, teamLeadId: 'other' }, 'wrong')).rejects.toThrow()
    await expect(select(lead, admitted, 'wrong', () => false)).rejects.toThrow()
    expect(await storage.loadSessionFromDB('member', 'scope')).toEqual(original)
    const chosen = (await select(lead, admitted, 'chosen')).member
    await expect(select(lead, admitted, 'duplicate')).rejects.toThrow()
    await expect(
      storage.saveSessionToDB(
        { ...chosen, memberModelChoice: { version: 1, profileId: 'external' } },
        'scope'
      )
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    await expect(
      storage.compareAndUpdateSessionInDB('member', 'scope', {
        expectedSession: chosen,
        update: (current) => ({
          ...current,
          memberModelChoice: { version: 1, profileId: 'external' }
        })
      })
    ).resolves.toBeNull()
    expect((await storage.loadSessionFromDB('member', 'scope'))?.memberModelChoice).toEqual({
      version: 1,
      profileId: 'chosen'
    })
  })

  it('commits a team generation and enforces stored name, capacity, scope and stale-lead checks', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = {
      id: 'lead',
      title: 'Lead',
      messages: [],
      profileId: 'base',
      teamSettings: { maxMembers: 1, defaultModel: null, autoCleanup: true }
    }
    const member = {
      id: 'member',
      title: 'Writer',
      messages: [],
      teamLeadId: 'lead',
      teamMemberName: 'writer'
    }
    await storage.saveSessionToDB(lead, 'team-scope')
    await storage.saveSessionToDB({ ...member, id: 'other-scope' }, 'other-scope')
    const admitted = await storage.createTeamMemberInDB({
      scope: 'team-scope',
      expectedLead: lead,
      member
    })
    expect(admitted.member.teamMemberGeneration).toBe(0)
    await expect(
      storage.createTeamMemberInDB({
        scope: 'team-scope',
        expectedLead: lead,
        member: { ...member, id: 'member-2' }
      })
    ).rejects.toThrow('name is already used')
    const add = (n: number) =>
      storage.createTeamMemberInDB({
        scope: 'team-scope',
        expectedLead: lead,
        member: { ...member, id: `member-${n}`, teamMemberName: `writer-${n}` }
      })
    for (let n = 2; n <= 6; n += 1) await add(n)
    await expect(add(7)).rejects.toThrow('full')
    const ended = await storage.endTeamInDB({ scope: 'team-scope', expectedLead: lead })
    expect(ended.lead).toMatchObject({ teamGeneration: 1, teamEnded: true })
    expect(ended.members).toHaveLength(6)
    expect(ended.members[0]).toMatchObject({ id: 'member', archived: true })
    expect(await storage.loadSessionFromDB('member', 'team-scope')).toMatchObject({
      archived: true
    })
    expect(await storage.loadSessionFromDB('other-scope', 'other-scope')).not.toHaveProperty(
      'archived',
      true
    )
    await expect(
      storage.createTeamMemberInDB({
        scope: 'team-scope',
        expectedLead: lead,
        member: { ...member, id: 'stale' }
      })
    ).rejects.toThrow('changed')
    await expect(
      storage.createTeamMemberInDB({
        scope: 'team-scope',
        expectedLead: ended.lead,
        member: { ...member, id: 'fresh' }
      })
    ).rejects.toThrow('changed')
    expect(await storage.loadSessionFromDB('lead', 'team-scope')).toMatchObject({ teamEnded: true })
  })

  it('creates a member with the model of the roster and archives it alone, once', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = { id: 'lead', title: 'Lead', messages: [] }
    const member = (id: string) => ({
      id,
      title: id,
      messages: [],
      teamLeadId: 'lead',
      teamMemberName: id
    })
    await storage.saveSessionToDB(lead, 'scope')
    const { member: one } = await storage.createTeamMemberInDB({
      scope: 'scope',
      expectedLead: lead,
      member: member('one'),
      profileId: 'own-model'
    })
    expect(one.memberModelChoice).toEqual({ version: 1, profileId: 'own-model' })
    const { member: two } = await storage.createTeamMemberInDB({
      scope: 'scope',
      expectedLead: lead,
      member: member('two'),
      profileId: null
    })
    expect(two).not.toHaveProperty('memberModelChoice')
    const archive = (memberId: string, leadId = 'lead') =>
      storage.archiveTeamMemberInDB({ scope: 'scope', leadId, memberId })
    expect(await archive('one', 'someone-else')).toBeNull()
    expect(await archive('one')).toMatchObject({
      id: 'one',
      archived: true,
      teamLifecycleRevision: 1
    })
    expect(await archive('one')).toBeNull()
    expect(await storage.loadSessionFromDB('one', 'scope')).toMatchObject({ archived: true })
    expect(await storage.loadSessionFromDB('two', 'scope')).not.toHaveProperty('archived', true)
    // Its name and its place are free again.
    await expect(
      storage.createTeamMemberInDB({
        scope: 'scope',
        expectedLead: lead,
        member: { ...member('three'), teamMemberName: 'one' }
      })
    ).resolves.toBeTruthy()
  })

  it('keeps retained members but advances their lifecycle revision when cleanup is disabled', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = {
      id: 'lead',
      title: 'Lead',
      messages: [],
      teamSettings: { maxMembers: 6, defaultModel: null, autoCleanup: false }
    }
    const member = {
      id: 'member',
      title: 'Member',
      messages: [],
      teamLeadId: 'lead',
      teamMemberName: 'writer'
    }
    await storage.saveSessionToDB(lead, 'scope')
    await storage.createTeamMemberInDB({ scope: 'scope', expectedLead: lead, member })
    const ended = await storage.endTeamInDB({ scope: 'scope', expectedLead: lead })
    expect(ended.lead).toMatchObject({ teamGeneration: 1, teamLifecycleRevision: 1 })
    expect(ended.members[0]).toMatchObject({ teamMemberGeneration: 0, teamLifecycleRevision: 1 })
    expect(ended.members[0].archived).not.toBe(true)
    await expect(
      storage.saveSessionToDB({ ...member, teamMemberGeneration: 0 }, 'scope', {
        expectedSession: { ...member, teamMemberGeneration: 0 }
      })
    ).rejects.toThrow('changed')
  })

  it.each([false, true])(
    'rejects stale lifecycle payloads after End (autoCleanup=%s)',
    async (autoCleanup) => {
      const fakeIndexedDb = createFakeIndexedDb()
      fakeIndexedDb.state.failGetAllOnce = false
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')
      const lead = {
        id: 'lead',
        title: 'Lead',
        messages: [],
        teamSettings: { maxMembers: 6, defaultModel: null, autoCleanup }
      }
      const member = {
        id: 'member',
        title: 'Member',
        messages: [],
        teamLeadId: 'lead',
        teamMemberName: 'writer'
      }
      await storage.saveSessionToDB(lead, 'scope')
      const admitted = (
        await storage.createTeamMemberInDB({ scope: 'scope', expectedLead: lead, member })
      ).member
      const ended = await storage.endTeamInDB({ scope: 'scope', expectedLead: lead })
      await expect(
        storage.saveSessionToDB({ ...lead, title: 'late timer' }, 'scope', {
          expectedSession: ended.lead
        })
      ).rejects.toThrow('changed')
      await expect(
        storage.saveSessionToDB({ ...admitted, title: 'late timer' }, 'scope')
      ).rejects.toThrow('changed')
      expect(await storage.loadSessionFromDB('lead', 'scope')).toMatchObject({
        teamGeneration: 1,
        teamLifecycleRevision: 1
      })
      expect(await storage.loadSessionFromDB('member', 'scope')).toMatchObject({
        teamLifecycleRevision: 1,
        ...(autoCleanup ? { archived: true } : {})
      })
      const bypass = await storage.compareAndUpdateSessionInDB('lead', 'scope', {
        expectedSession: ended.lead,
        update: (current) => ({ ...current, teamGeneration: 0 })
      })
      expect(bypass).toBeNull()
      await expect(storage.saveAllSessions([lead, member], 'scope')).rejects.toThrow(
        'Bulk replacement'
      )
    }
  )

  it('retries only a CAS-matched superseded live snapshot and acknowledges the actual latest object', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const base = { id: 'retry-live', title: 'base', messages: [] }
    const first = { ...base, title: 'first' }
    const latest = { ...base, title: 'latest' }
    await storage.saveSessionToDB(base, 'scope')
    const writer = new ChatSessionSaveBaseline()
    writer.freeze('scope', base.id, base)
    let live = first
    let reads = 0
    const saved = await writer.persistLatest(
      'scope',
      base.id,
      () => {
        if (++reads === 2) live = latest
        return live
      },
      () => base,
      undefined,
      true
    )
    expect(saved).toBe(latest)
    expect(writer.isAcknowledgementCurrent('scope', latest)).toBe(true)
    expect(writer.isAcknowledgementCurrent('scope', first)).toBe(false)
    expect((await storage.loadSessionFromDB(base.id, 'scope'))?.title).toBe('latest')
  })

  it('runs queued lead transformation once while pure lookup is rechecked during supersession', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const base = {
      id: 'prepared-lead',
      title: 'lead',
      messages: [] as { role: 'user'; content: string }[]
    }
    await storage.saveSessionToDB(base, 'scope')
    const writer = new ChatSessionSaveBaseline()
    writer.freeze('scope', base.id, base)
    let live = base
    let reads = 0
    const prepare = vi.fn(() => {
      live = { ...live, title: 'task done' }
      return live
    })
    const result = await writer.persistLatest(
      'scope',
      base.id,
      () => {
        if (++reads === 1)
          live = { ...live, messages: [{ role: 'user', content: 'new lead message' }] }
        return live
      },
      () => base,
      undefined,
      true,
      prepare
    )
    expect(prepare).toHaveBeenCalledOnce()
    expect(result).toBe(live)
    expect(await storage.loadSessionFromDB(base.id, 'scope')).toMatchObject(live)
  })

  it('bounds repeated local supersession without advancing the frozen baseline', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const base = { id: 'retry-limit', title: 'base', messages: [] }
    await storage.saveSessionToDB(base, 'scope')
    const writer = new ChatSessionSaveBaseline()
    writer.freeze('scope', base.id, base)
    let count = 0
    await expect(
      writer.persistLatest(
        'scope',
        base.id,
        () => ({ ...base, title: `v${++count}` }),
        () => base,
        undefined,
        true
      )
    ).rejects.toBeInstanceOf(storage.ChatSessionSaveSupersededError)
    expect(count).toBe(6)
    expect((await storage.loadSessionFromDB(base.id, 'scope'))?.title).toBe('base')
  })

  it('runs the real debounce callback through a fenced baseline after End', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const lead = {
      id: 'lead',
      title: 'Lead',
      messages: [],
      teamSettings: { maxMembers: 6, defaultModel: null, autoCleanup: false }
    }
    await storage.saveSessionToDB(lead, 'scope')
    const writer = new ChatSessionSaveBaseline()
    writer.freeze('scope', 'lead', lead)
    let finish!: (error: unknown) => void
    const outcome = new Promise<unknown>((resolve) => {
      finish = resolve
    })
    const staleEdit = { ...lead, title: 'stale delayed edit' }
    // A second module instance represents another renderer's independent debounce queue.
    storage.debouncedSaveSessions([staleEdit], 250, 'scope', {
      owner: writer,
      saveLatest: (id, scope) =>
        writer.persistLatest(
          scope,
          id,
          () => staleEdit,
          () => lead
        ),
      onError: (error) => finish(error),
      onSuccess: () => finish(null),
      onDiscard: () => finish('discarded')
    })
    vi.resetModules()
    const otherWindow = await import('./chatStorage')
    const ended = await otherWindow.endTeamInDB({ scope: 'scope', expectedLead: lead })
    writer.fenceAndAdvance('scope', 'lead', ended.lead)
    expect(await outcome).toBeInstanceOf(Error)
    expect(await storage.loadSessionFromDB('lead', 'scope')).toMatchObject({
      title: 'Lead',
      teamGeneration: 1,
      teamLifecycleRevision: 1
    })
  })

  it('persists a descendant registered while its own predecessor is still in flight', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const writer = new ChatSessionSaveBaseline()
    const original = { id: 'own-chain', title: 'original', messages: [] }
    const first = { ...original, messages: [{ role: 'user' as const, content: 'first' }] }
    const latest = {
      ...first,
      messages: [...first.messages, { role: 'assistant' as const, content: 'latest' }]
    }
    await storage.saveSessionToDB(original, 'scope')
    // Re-expressed on the production writer (owner decision 6): the live object moves on while its
    // own predecessor is in flight; retrySuperseded=true, as production passes after K1.
    let current: import('./chatStorage').ChatSession = first
    const pending = writer.persistLatest(
      'scope',
      first.id,
      () => current,
      () => original,
      undefined,
      true
    )
    await Promise.resolve()
    await Promise.resolve()
    current = latest
    const queued = writer.persistLatest(
      'scope',
      latest.id,
      () => current,
      () => original,
      undefined,
      true
    )
    await expect(pending).resolves.toBeTruthy()
    await expect(queued).resolves.toBe(latest)
    expect(await storage.loadSessionFromDB('own-chain', 'scope')).toMatchObject({
      messages: latest.messages
    })
  })

  it('rejects a guarded save when a delete tombstone prevents any commit', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const original = { id: 'guarded-deleted', title: 'original', messages: [] }
    await storage.saveSessionToDB(original, 'scope')
    storage.setSessionDeleteTombstone(original.id, 'scope')
    try {
      await expect(
        storage.saveSessionToDB({ ...original, title: 'unsaved' }, 'scope', {
          expectedSession: original
        })
      ).rejects.toThrow()
      expect(await storage.loadSessionFromDB(original.id, 'scope')).toMatchObject({
        title: 'original'
      })
    } finally {
      storage.setSessionDeleteTombstone(original.id, 'scope', false)
    }
  })

  it('resolves debounced state at execution time and does not restore the registered old object', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const writer = new ChatSessionSaveBaseline()
    const original = { id: 'latest-debounce', title: 'original', messages: [] }
    const stale = { ...original, title: 'old timer' }
    const latest = {
      ...original,
      title: 'new immediate',
      messages: [{ role: 'assistant' as const, content: 'reply' }]
    }
    let current: import('./chatStorage').ChatSession = stale
    await storage.saveSessionToDB(original, 'scope')
    writer.freeze('scope', original.id, original)
    let finish!: (value: unknown) => void
    const outcome = new Promise<unknown>((resolve) => {
      finish = resolve
    })
    storage.debouncedSaveSessions([stale], 40, 'scope', {
      owner: writer,
      saveLatest: (id, scope) =>
        writer.persistLatest(
          scope,
          id,
          () => current,
          () => original
        ),
      onSuccess: (saved) => finish(saved),
      onError: (error) => finish(error)
    })
    current = latest
    await writer.persistLatest(
      'scope',
      original.id,
      () => current,
      () => original
    )
    expect(await outcome).toEqual([latest])
    expect(await storage.loadSessionFromDB(original.id, 'scope')).toMatchObject({
      title: 'new immediate',
      messages: latest.messages
    })
  })

  it('serializes non-append updates and resolves the current state after the previous write', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const writer = new ChatSessionSaveBaseline()
    const original = { id: 'latest-queue', title: 'original', messages: [] }
    const placeholder = { ...original, messages: [{ role: 'assistant' as const, content: '' }] }
    const finished = {
      ...original,
      title: 'renamed',
      messages: [{ role: 'assistant' as const, content: 'finished' }]
    }
    await storage.saveSessionToDB(original, 'scope')
    writer.freeze('scope', original.id, original)
    let current = placeholder
    let started!: () => void
    const begun = new Promise<void>((resolve) => {
      started = resolve
    })
    const first = writer.persistLatest(
      'scope',
      original.id,
      () => {
        started()
        return current
      },
      () => original
    )
    await begun
    current = finished
    const second = writer.persistLatest(
      'scope',
      original.id,
      () => current,
      () => original
    )
    const [firstOutcome, secondOutcome] = await Promise.allSettled([first, second])
    expect(firstOutcome.status).toBe('rejected')
    expect(secondOutcome.status).toBe('fulfilled')
    expect(await storage.loadSessionFromDB(original.id, 'scope')).toMatchObject({
      title: 'renamed',
      messages: finished.messages
    })
  })

  it('reports each debounced batch item independently when one writer rejects', async () => {
    const storage = await import('./chatStorage')
    const succeeded = { id: 'batch-ok', title: 'ok', messages: [] }
    const conflicted = { id: 'batch-conflict', title: 'conflict', messages: [] }
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      storage.debouncedSaveSessions([succeeded, conflicted], 1, 'batch-scope', {
        owner: {},
        saveOne: async (session) => {
          if (session.id === conflicted.id) throw new Error('conflict')
        },
        onSuccess,
        onError
      })
      await vi.waitFor(() => {
        expect(onSuccess).toHaveBeenCalledWith([succeeded])
        expect(onError).toHaveBeenCalledWith(expect.any(Error), [conflicted])
      })
      expect(onSuccess).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
    }
  })

  it('isolates coalesced writers in the same scope and preserves each owner callback', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const ownerA = {},
      ownerB = {}
    const callsA: string[] = [],
      callsB: string[] = []
    const doneA = new Promise<void>((resolve, reject) =>
      storage.debouncedSaveSessions([{ id: 'session-a', title: 'A', messages: [] }], 1, 'scope', {
        owner: ownerA,
        saveOne: async (session) => {
          callsA.push(session.id)
        },
        onSuccess: () => resolve(),
        onError: reject
      })
    )
    const doneB = new Promise<void>((resolve, reject) =>
      storage.debouncedSaveSessions([{ id: 'session-b', title: 'B', messages: [] }], 1, 'scope', {
        owner: ownerB,
        saveOne: async (session) => {
          callsB.push(session.id)
        },
        onSuccess: () => resolve(),
        onError: reject
      })
    )
    await Promise.all([doneA, doneB])
    expect(callsA).toEqual(['session-a'])
    expect(callsB).toEqual(['session-b'])
  })

  it('rejects a stale pane write instead of borrowing another pane baseline', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { ChatSessionSaveBaseline } = await import('./chatSaveBaseline')
    const writerA = new ChatSessionSaveBaseline(),
      writerB = new ChatSessionSaveBaseline()
    const first = { id: 'shared', title: 'old', messages: [] }
    const newer = { ...first, title: 'newer saved history' }
    await storage.saveSessionToDB(newer, 'scope')
    writerA.freeze('scope', first.id, first)
    writerB.freeze('scope', newer.id, newer)
    const other = { id: 'other', title: 'other', messages: [] }
    await storage.saveSessionToDB(other, 'scope')
    const outcomes: unknown[] = []
    const staleEdit = { ...first, title: 'stale edit' },
      otherEdit = { ...other, title: 'other edit' }
    const doneA = new Promise<void>((resolve) =>
      storage.debouncedSaveSessions([staleEdit], 1, 'scope', {
        owner: writerA,
        saveLatest: (id, scope) =>
          writerA.persistLatest(
            scope,
            id,
            () => staleEdit,
            () => first
          ),
        onSuccess: () => {
          outcomes.push('unexpected success')
          resolve()
        },
        onError: (error) => {
          outcomes.push(error)
          resolve()
        }
      })
    )
    const doneB = new Promise<void>((resolve) =>
      storage.debouncedSaveSessions([otherEdit], 1, 'scope', {
        owner: writerB,
        saveLatest: (id, scope) =>
          writerB.persistLatest(
            scope,
            id,
            () => otherEdit,
            () => other
          ),
        onSuccess: () => {
          outcomes.push('other success')
          resolve()
        },
        onError: (error) => {
          outcomes.push(error)
          resolve()
        }
      })
    )
    await Promise.all([doneA, doneB])
    expect(outcomes.filter((value) => value instanceof Error)).toHaveLength(1)
    expect(outcomes).toContain('other success')
    expect(await storage.loadSessionFromDB('shared', 'scope')).toMatchObject({
      title: 'newer saved history'
    })
  })

  it('does not allow compare-and-update to mutate a lifecycle or ID in place', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = {
      id: 'lead',
      title: 'Lead',
      messages: [],
      teamSettings: { maxMembers: 6, defaultModel: null, autoCleanup: false }
    }
    await storage.saveSessionToDB(lead, 'scope')
    const ended = await storage.endTeamInDB({ scope: 'scope', expectedLead: lead })
    const result = await storage.compareAndUpdateSessionInDB('lead', 'scope', {
      expectedSession: ended.lead,
      update: (current) => {
        current.teamGeneration = 0
        current.teamLifecycleRevision = 0
        current.id = 'forged'
        return current
      }
    })
    expect(result).toBeNull()
    expect(await storage.loadSessionFromDB('lead', 'scope')).toMatchObject({
      id: 'lead',
      teamGeneration: 1,
      teamLifecycleRevision: 1
    })
    expect(await storage.loadSessionFromDB('forged', 'scope')).toBeNull()
  })

  it('isolates predicate mutations from the stored session and updater', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const lead = {
      id: 'lead',
      title: 'Lead',
      messages: [{ role: 'user' as const, content: 'original' }],
      teamSettings: { maxMembers: 6, defaultModel: null, autoCleanup: false }
    }
    await storage.saveSessionToDB(lead, 'scope')
    const ended = await storage.endTeamInDB({ scope: 'scope', expectedLead: lead })
    const result = await storage.compareAndUpdateSessionInDB('lead', 'scope', {
      expectedSession: ended.lead,
      shouldUpdate: (current) => {
        current.teamGeneration = 0
        current.teamLifecycleRevision = 0
        current.id = 'forged'
        current.messages[0].content = 'forged history'
        return true
      },
      update: (current) => current
    })
    expect(result).toMatchObject({
      id: 'lead',
      teamGeneration: 1,
      teamLifecycleRevision: 1,
      messages: [{ content: 'original' }]
    })
    expect(await storage.loadSessionFromDB('lead', 'scope')).toMatchObject({
      id: 'lead',
      teamGeneration: 1,
      teamLifecycleRevision: 1,
      messages: [{ content: 'original' }]
    })
    expect(await storage.loadSessionFromDB('forged', 'scope')).toBeNull()
  })

  it('loads a single normalized session by id without reading every session', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)

    const storage = await import('./chatStorage')

    await storage.saveSessionToDB(
      {
        id: 'session-1',
        title: 'Target session',
        messages: [],
        pendingSessionUrl: 'https://example.test/session-1'
      } as import('./chatStorage').ChatSession & { pendingSessionUrl: string },
      'default'
    )
    await storage.saveSessionToDB(
      {
        id: 'session-2',
        title: 'Other session',
        messages: []
      },
      'default'
    )

    const readsBeforeLoad = fakeIndexedDb.state.getCount
    await expect(storage.loadSessionFromDB('session-1', 'default')).resolves.toMatchObject({
      id: 'session-1',
      title: 'Target session',
      messages: [],
      sessionUrl: 'https://example.test/session-1',
      storageScope: 'default'
    })
    expect(fakeIndexedDb.state.getCount - readsBeforeLoad).toBe(1)
    expect(fakeIndexedDb.state.getAllCount).toBe(0)
    expect(fakeIndexedDb.deletedNames).toEqual([])
  })

  it('retains tool results through scoped IndexedDB save/reopen and searches only the requested loaded session', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const { searchAgentSessionArchive } = await import('./agentArchiveSearch')
    const receipt = {
      runId: 'r',
      toolCallId: 'c',
      toolName: 'files.read',
      status: 'completed' as const,
      args: { hidden: 'ARGS_SECRET' },
      content: 'saved blue receipt',
      metadata: { hidden: 'META_SECRET' }
    }
    await storage.saveSessionToDB(
      {
        id: 'same-id',
        title: 'First',
        messages: [{ role: 'assistant', content: '', toolHistory: [receipt] }]
      },
      'scope-a'
    )
    await storage.saveSessionToDB(
      {
        id: 'same-id',
        title: 'Second',
        messages: [
          {
            role: 'assistant',
            content: '',
            toolHistory: [{ ...receipt, content: 'other blue receipt' }]
          }
        ]
      },
      'scope-b'
    )
    const session = await storage.loadSessionFromDB('same-id', 'scope-a')
    expect(session?.messages[0].toolHistory).toEqual([receipt])
    const output = await searchAgentSessionArchive(session!.messages, {
      query: 'blue',
      source: 'tools'
    })
    expect(output.matches).toEqual([
      expect.objectContaining({ excerpt: 'saved blue receipt', toolName: 'files.read' })
    ])
    expect(JSON.stringify(output)).not.toMatch(/other blue|ARGS_SECRET|META_SECRET/)
    expect(fakeIndexedDb.state.getAllCount).toBe(0)
  })

  it('returns null for missing sessions and sessions in another storage scope', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)

    const storage = await import('./chatStorage')

    await storage.saveSessionToDB(
      {
        id: 'session-1',
        title: 'Scoped session',
        messages: []
      },
      'workspace-a'
    )

    const readsBeforeLoad = fakeIndexedDb.state.getCount
    await expect(storage.loadSessionFromDB('session-1', 'default')).resolves.toBeNull()
    await expect(storage.loadSessionFromDB('missing-session', 'workspace-a')).resolves.toBeNull()
    expect(fakeIndexedDb.state.getCount - readsBeforeLoad).toBe(2)
    expect(fakeIndexedDb.state.getAllCount).toBe(0)
  })

  it('persists scoped delete tombstones across remounts', async () => {
    const storage = await import('./chatStorage')

    storage.setSessionDeleteTombstone('session-a', 'workspace-a')
    storage.setSessionDeleteTombstone('session-b', 'workspace-b')
    localStorage.setItem('magicpot-chat-delete-tombstone:%E0%A4%A:broken', '1')

    expect(storage.readSessionDeleteTombstones()).toEqual(
      expect.arrayContaining([
        { scope: 'workspace-a', sessionId: 'session-a' },
        { scope: 'workspace-b', sessionId: 'session-b' }
      ])
    )

    storage.setSessionDeleteTombstone('session-a', 'workspace-a', false)
    expect(storage.readSessionDeleteTombstones()).toEqual([
      { scope: 'workspace-b', sessionId: 'session-b' }
    ])
    storage.setSessionDeleteTombstone('session-b', 'workspace-b', false)
    localStorage.removeItem('magicpot-chat-delete-tombstone:%E0%A4%A:broken')
    expect(storage.readSessionDeleteTombstones()).toEqual([])
  })

  it('debounces targeted session upserts without scanning or clearing the store', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')

    await storage.saveSessionToDB({ id: 'session-a', title: 'A', messages: [] }, 'workspace-a')
    await storage.saveSessionToDB({ id: 'session-b', title: 'B', messages: [] }, 'workspace-a')
    await storage.saveSessionToDB(
      { id: 'session-other', title: 'Other', messages: [] },
      'workspace-b'
    )
    const baselinePutCount = fakeIndexedDb.state.putCount

    await new Promise<void>((resolve, reject) =>
      storage.debouncedSaveSessions(
        [{ id: 'session-a', title: 'A updated', messages: [] }],
        1,
        'workspace-a',
        { onSuccess: () => resolve(), onError: reject }
      )
    )

    expect(fakeIndexedDb.state.getAllCount).toBe(0)
    expect(fakeIndexedDb.state.clearCount).toBe(0)
    expect(fakeIndexedDb.state.putCount - baselinePutCount).toBe(1)
    await expect(storage.loadSessionFromDB('session-a', 'workspace-a')).resolves.toMatchObject({
      title: 'A updated'
    })
    await expect(storage.loadSessionFromDB('session-b', 'workspace-a')).resolves.toMatchObject({
      title: 'B'
    })
    await expect(storage.loadSessionFromDB('session-other', 'workspace-b')).resolves.toMatchObject({
      title: 'Other'
    })
  })

  it('does not resurrect a session deleted before its debounced save fires', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')

    storage.debouncedSaveSessions(
      [{ id: 'session-delete', title: 'pending', messages: [] }],
      10,
      'workspace-a'
    )
    await storage.deleteSessionFromDB('session-delete', 'workspace-a')
    await new Promise((resolve) => setTimeout(resolve, 20))

    await expect(storage.loadSessionFromDB('session-delete', 'workspace-a')).resolves.toBeNull()
    expect(fakeIndexedDb.state.putCount).toBe(0)
  })

  it('does not resurrect tombstoned sessions during localStorage migration', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')

    storage.setSessionDeleteTombstone('legacy-deleted', 'default')
    localStorage.setItem(
      'chat.sessions',
      JSON.stringify([{ id: 'legacy-deleted', title: 'Legacy deleted', messages: [] }])
    )

    await storage.migrateFromLocalStorage()

    await expect(storage.loadSessionFromDB('legacy-deleted', 'default')).resolves.toBeNull()
    expect(fakeIndexedDb.state.putCount).toBe(0)
  })

  it('does not resurrect a deleted session through a later immediate save', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')

    storage.setSessionDeleteTombstone('session-delete-immediate', 'workspace-a')
    await storage.deleteSessionFromDB('session-delete-immediate', 'workspace-a')
    await storage.saveSessionToDB(
      { id: 'session-delete-immediate', title: 'stale writer', messages: [] },
      'workspace-a'
    )

    await expect(
      storage.loadSessionFromDB('session-delete-immediate', 'workspace-a')
    ).resolves.toBeNull()
    expect(fakeIndexedDb.state.putCount).toBe(0)
  })

  it('lets an immediate save supersede an older debounced snapshot', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')

    storage.debouncedSaveSessions(
      [{ id: 'session-order', title: 'stale', messages: [] }],
      10,
      'workspace-a'
    )
    await storage.saveSessionToDB(
      { id: 'session-order', title: 'current', messages: [] },
      'workspace-a'
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    await expect(storage.loadSessionFromDB('session-order', 'workspace-a')).resolves.toMatchObject({
      title: 'current'
    })
    expect(fakeIndexedDb.state.putCount).toBe(1)
  })

  it('single-flights concurrent legacy media migration reads', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const legacyDataUrl = 'data:image/png;base64,AAAA'
    const reference = {
      version: 1 as const,
      kind: 'managed' as const,
      id: 'a'.repeat(64),
      relativePath: `originals/${'a'.repeat(64)}.png`,
      mimeType: 'image/png',
      originalFileName: 'legacy.png'
    }
    const checkpoint = {
      version: 1 as const,
      reclaim: { reference }
    }
    let releaseMigration: (() => void) | undefined
    managedMediaApiMock.migrateLegacyDataUrl.mockReturnValue(
      new Promise((resolve) => {
        releaseMigration = () =>
          resolve({
            reference,
            localMediaUrl: 'local-media:///originals/legacy.png',
            checkpoint
          })
      })
    )

    await storage.saveSessionToDB(
      {
        id: 'legacy-single-flight',
        title: 'Legacy',
        messages: [
          {
            role: 'user',
            content: '',
            attachments: [{ type: 'image', url: legacyDataUrl, fileName: 'legacy.png' }]
          }
        ]
      },
      'workspace-a'
    )
    const baselinePutCount = fakeIndexedDb.state.putCount

    const firstRead = storage.loadSessionFromDB('legacy-single-flight', 'workspace-a')
    const secondRead = storage.loadSessionFromDB('legacy-single-flight', 'workspace-a')
    await vi.waitFor(() => expect(managedMediaApiMock.migrateLegacyDataUrl).toHaveBeenCalledOnce())
    releaseMigration?.()

    const [first, second] = await Promise.all([firstRead, secondRead])
    expect(managedMediaApiMock.migrateLegacyDataUrl).toHaveBeenCalledOnce()
    expect(first?.messages[0]?.attachments?.[0]).toMatchObject({
      url: 'local-media:///originals/legacy.png',
      media: reference
    })
    expect(second).toEqual(first)
    expect(second?.messages[0]?.attachments?.[0]?.media).toEqual(reference)
    expect(fakeIndexedDb.state.putCount - baselinePutCount).toBe(1)
    expect(managedMediaApiMock.reclaimLegacyMigration).not.toHaveBeenCalled()

    await expect(storage.loadSessionFromDB('legacy-single-flight', 'workspace-a')).resolves.toEqual(
      first
    )
    expect(managedMediaApiMock.migrateLegacyDataUrl).toHaveBeenCalledOnce()
    expect(fakeIndexedDb.state.putCount - baselinePutCount).toBe(1)
  })

  it('migrates compacted replay image attachments to managed media on reload', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const legacyDataUrl = 'data:image/png;base64,AAAA'
    const reference = {
      version: 1 as const,
      kind: 'managed' as const,
      id: 'b'.repeat(64),
      relativePath: `originals/${'b'.repeat(64)}.png`,
      mimeType: 'image/png',
      originalFileName: 'compacted.png'
    }
    managedMediaApiMock.migrateLegacyDataUrl.mockResolvedValue({
      reference,
      localMediaUrl: 'local-media:///originals/compacted.png',
      checkpoint: { version: 1 as const, reclaim: { reference } }
    })

    await storage.saveSessionToDB(
      {
        id: 'legacy-compacted-replay',
        title: 'Legacy compacted replay',
        messages: [],
        contextCompression: {
          summary: 'compacted',
          coveredMessageCount: 2,
          sourceHash: 'source',
          estimatedSourceTokens: 10,
          estimatedSummaryTokens: 2,
          updatedAt: 1,
          replayImageMessages: [
            {
              role: 'user',
              content: 'Historical image replay.',
              attachments: [{ type: 'image', url: legacyDataUrl, fileName: 'compacted.png' }]
            }
          ]
        }
      },
      'workspace-a'
    )

    const loaded = await storage.loadSessionFromDB('legacy-compacted-replay', 'workspace-a')

    expect(loaded?.contextCompression?.replayImageMessages?.[0]?.attachments?.[0]).toMatchObject({
      url: 'local-media:///originals/compacted.png',
      media: reference
    })
  })

  it('migrates retained compacted-only legacy images with the same CAS/owner rules without rewriting original text', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const reference = {
      version: 1 as const,
      kind: 'managed' as const,
      sha256: 'e'.repeat(64),
      relativePath: `originals/ee/${'e'.repeat(64)}.png`,
      sizeBytes: 4,
      mimeType: 'image/png',
      originalFileName: 'retained.png'
    }
    managedMediaApiMock.migrateLegacyDataUrl.mockResolvedValue({
      reference,
      localMediaUrl: 'local-media:///originals/retained.png',
      checkpoint: { version: 1, reclaim: { reference } }
    })
    const legacy = {
      role: 'user' as const,
      content: 'Original compacted text',
      attachments: [
        { type: 'image' as const, url: 'data:image/png;base64,AAAA', fileName: 'retained.png' }
      ]
    }
    await storage.saveSessionToDB(
      { id: 'retained-image', title: 'Owned', compactedMessages: [legacy], messages: [] },
      'workspace-retained'
    )
    const loaded = await storage.loadSessionFromDB('retained-image', 'workspace-retained')
    expect(managedMediaApiMock.migrateLegacyDataUrl).toHaveBeenCalledOnce()
    expect(loaded?.compactedMessages).toEqual([
      {
        ...legacy,
        attachments: [
          {
            ...legacy.attachments[0],
            url: 'local-media:///originals/retained.png',
            media: reference
          }
        ]
      }
    ])
    expect(loaded?.messages).toEqual([])
    expect(managedMediaApiMock.reclaimLegacyMigration).not.toHaveBeenCalled()
    await expect(
      storage.loadSessionFromDB('retained-image', 'workspace-retained')
    ).resolves.toEqual(loaded)
    expect(managedMediaApiMock.migrateLegacyDataUrl).toHaveBeenCalledOnce()
  })

  it('reclaims newly migrated media when persistence replacement fails', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const legacyDataUrl = 'data:image/png;base64,AAAA'
    const reference = {
      version: 1 as const,
      kind: 'managed' as const,
      sha256: 'd'.repeat(64),
      relativePath: `originals/dd/${'d'.repeat(64)}.png`,
      sizeBytes: 1024,
      mimeType: 'image/png',
      originalFileName: 'legacy.png'
    }
    const checkpoint = {
      version: 1 as const,
      reclaim: { reference }
    }
    managedMediaApiMock.migrateLegacyDataUrl.mockResolvedValue({
      reference,
      localMediaUrl: 'local-media:///originals/dd/legacy.png',
      checkpoint
    })

    await storage.saveSessionToDB(
      {
        id: 'legacy-persist-failure',
        title: 'Legacy persistence failure',
        messages: [
          {
            role: 'user',
            content: '',
            attachments: [{ type: 'image', url: legacyDataUrl, fileName: 'legacy.png' }]
          }
        ]
      },
      'workspace-a'
    )
    fakeIndexedDb.state.failPutOnce = true

    const loaded = await storage.loadSessionFromDB('legacy-persist-failure', 'workspace-a')

    expect(loaded?.messages[0]?.attachments?.[0]).toMatchObject({ url: legacyDataUrl })
    expect(managedMediaApiMock.reclaimLegacyMigration).toHaveBeenCalledWith(checkpoint)
  })

  it('keeps legacy inline media unchanged when managed migration fails', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const legacyDataUrl = 'data:image/png;base64,AAAA'
    managedMediaApiMock.migrateLegacyDataUrl.mockRejectedValue(new Error('migration unavailable'))

    await storage.saveSessionToDB(
      {
        id: 'legacy-migration-failure',
        title: 'Legacy failure',
        messages: [
          {
            role: 'user',
            content: '',
            attachments: [{ type: 'image', url: legacyDataUrl, fileName: 'legacy.png' }]
          }
        ]
      },
      'workspace-a'
    )

    const loaded = await storage.loadSessionFromDB('legacy-migration-failure', 'workspace-a')

    expect(loaded?.messages[0]?.attachments?.[0]).toMatchObject({ url: legacyDataUrl })
    expect(managedMediaApiMock.reclaimLegacyMigration).not.toHaveBeenCalled()
  })

  it('keeps sessions with the same id isolated by storage scope', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')

    await storage.saveSessionToDB(
      { id: 'shared-session', title: 'Workspace A', messages: [] },
      'workspace-a'
    )
    await storage.saveSessionToDB(
      { id: 'shared-session', title: 'Workspace B', messages: [] },
      'workspace-b'
    )

    await expect(storage.loadSessionFromDB('shared-session', 'workspace-a')).resolves.toMatchObject(
      {
        title: 'Workspace A'
      }
    )
    await expect(storage.loadSessionFromDB('shared-session', 'workspace-b')).resolves.toMatchObject(
      {
        title: 'Workspace B'
      }
    )

    await storage.deleteSessionFromDB('shared-session', 'workspace-b')
    await expect(storage.loadSessionFromDB('shared-session', 'workspace-a')).resolves.toMatchObject(
      {
        title: 'Workspace A'
      }
    )
    await expect(storage.loadSessionFromDB('shared-session', 'workspace-b')).resolves.toBeNull()
  })

  it('coalesces repeated debounced updates and keeps only the latest callback', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    const firstCallback = vi.fn()
    const latestCallback = vi.fn()

    storage.debouncedSaveSessions(
      [{ id: 'session-a', title: 'first', messages: [] }],
      5,
      'workspace-a',
      { onSuccess: firstCallback }
    )
    storage.debouncedSaveSessions(
      [{ id: 'session-a', title: 'latest', messages: [] }],
      5,
      'workspace-a',
      { onSuccess: latestCallback }
    )
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(fakeIndexedDb.state.putCount).toBe(1)
    expect(firstCallback).not.toHaveBeenCalled()
    expect(latestCallback).toHaveBeenCalledTimes(1)
    await expect(storage.loadSessionFromDB('session-a', 'workspace-a')).resolves.toMatchObject({
      title: 'latest'
    })
  })

  it('preserves context compression metadata and drops legacy compact activity logs when saving and loading sessions', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)

    const storage = await import('./chatStorage')
    const contextCompression = {
      summary: '[Previous context summary]\n\n### Current Goal\nKeep working.',
      coveredMessageCount: 8,
      sourceHash: 'source-hash',
      estimatedSourceTokens: 4096,
      estimatedSummaryTokens: 256,
      updatedAt: 1_700_000,
      manual: true,
      compactRound: 3,
      lastCompactAttemptAt: 1_699_900,
      lastCompactSuccessAt: 1_700_000,
      lastCompactFailureAt: 1_699_000,
      lastCompactSkipReason: 'cooldown',
      lastPromptTokens: 16_000,
      lastTotalTokens: 16_500,
      metadata: {
        generatedBy: 'llm',
        profileId: 'compact-model',
        maxOutputTokens: 2_000,
        realUsage: {
          promptTokens: 16_000,
          totalTokens: 16_500
        }
      }
    }
    await storage.saveSessionToDB(
      {
        id: 'compressed-session',
        title: 'Compressed session',
        messages: [{ role: 'user', content: 'recent live message' }],
        sessionUrl: 'continuation-url',
        sessionProfileId: 'base-model',
        contextCompression,
        contextCompressionActivity: [
          {
            type: 'compact_complete',
            timestamp: 1_700_000,
            summaryPreview: '[Previous context summary]'
          }
        ]
      } as import('./chatStorage').ChatSession & {
        contextCompressionActivity: Array<Record<string, unknown>>
      },
      'workspace-a'
    )

    const loadedSession = await storage.loadSessionFromDB('compressed-session', 'workspace-a')
    expect(loadedSession).toMatchObject({
      id: 'compressed-session',
      storageScope: 'workspace-a',
      sessionUrl: 'continuation-url',
      sessionProfileId: 'base-model',
      contextCompression
    })
    expect(loadedSession).not.toHaveProperty('contextCompressionActivity')

    const loadedSessions = await storage.loadAllSessions('workspace-a')
    expect(loadedSessions).toEqual([
      expect.objectContaining({
        id: 'compressed-session',
        sessionUrl: 'continuation-url',
        sessionProfileId: 'base-model',
        contextCompression
      })
    ])
    expect(loadedSessions[0]).not.toHaveProperty('contextCompressionActivity')
  })

  it('keeps successfully loaded sessions unchanged when managed media migration is unavailable', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    fakeIndexedDb.state.failGetAllOnce = false
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)

    const storage = await import('./chatStorage')
    const legacyDataUrl = 'data:image/png;base64,YQ=='
    await storage.saveSessionToDB(
      {
        id: 'legacy-without-service',
        title: 'Legacy image session',
        messages: [
          {
            role: 'user',
            content: 'legacy image',
            attachments: [{ type: 'image', url: legacyDataUrl, fileName: 'legacy.png' }]
          }
        ]
      },
      'workspace-a'
    )

    await expect(storage.loadAllSessions('workspace-a')).resolves.toEqual([
      expect.objectContaining({
        id: 'legacy-without-service',
        storageScope: 'workspace-a',
        messages: [
          expect.objectContaining({
            attachments: [expect.objectContaining({ url: legacyDataUrl })]
          })
        ]
      })
    ])
    expect(fakeIndexedDb.deletedNames).toEqual([])
  })

  it('preserves corrupted IndexedDB data and surfaces read errors for a later retry', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.stubGlobal('indexedDB', fakeIndexedDb.api)

    const storage = await import('./chatStorage')

    await expect(storage.loadAllSessions('default')).rejects.toThrow(/missing file|irrecoverable/i)
    expect(fakeIndexedDb.deletedNames).toEqual([])

    await storage.saveSessionToDB(
      {
        id: 'session-1',
        title: 'Recovered session',
        messages: []
      },
      'default'
    )

    await expect(storage.loadAllSessions('default')).resolves.toMatchObject([
      {
        id: 'session-1',
        title: 'Recovered session',
        storageScope: 'default'
      }
    ])

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[ChatStorage] loadAllSessions failed: NotReadableError:')
    )
  })

  describe('guarded saveSessionToDB (expectedSession)', () => {
    const session = (id: string, content: string): import('./chatStorage').ChatSession => ({
      id,
      title: id,
      messages: [{ role: 'user', content }]
    })

    it('rejects a stale whole-snapshot save instead of overwriting a newer reply', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      const v0 = session('cross-writer', 'old draft')
      await storage.saveSessionToDB(v0, 'workspace-a')
      // Writer A advances the record with a new reply.
      const vNewReply = session('cross-writer', 'new reply from A')
      await storage.saveSessionToDB(vNewReply, 'workspace-a')

      // Writer B still holds the old snapshot and must not clobber A's reply.
      const vB = session('cross-writer', 'stale draft from B')
      await expect(
        storage.saveSessionToDB(vB, 'workspace-a', { expectedSession: v0 })
      ).rejects.toMatchObject({
        name: 'ChatSessionSaveConflictError',
        code: 'CHAT_SESSION_SAVE_CONFLICT'
      })

      await expect(storage.loadSessionFromDB('cross-writer', 'workspace-a')).resolves.toMatchObject(
        {
          messages: [{ role: 'user', content: 'new reply from A' }]
        }
      )
    })

    it('does not classify an external change plus local supersede as a harmless supersede', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')
      const v0 = session('external-and-local', 'baseline')
      const external = session('external-and-local', 'external edit')
      await storage.saveSessionToDB(v0, 'workspace-a')
      await storage.saveSessionToDB(external, 'workspace-a')
      const shouldUpdate = vi.fn(() => false)
      await expect(
        storage.saveSessionToDB(session('external-and-local', 'local edit'), 'workspace-a', {
          expectedSession: v0,
          shouldUpdate
        })
      ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
      expect(shouldUpdate).not.toHaveBeenCalled()
      await expect(
        storage.loadSessionFromDB('external-and-local', 'workspace-a')
      ).resolves.toMatchObject(external)
    })

    it('applies the guarded save when the stored record still equals the expected snapshot', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      const v0 = session('guarded-ok', 'v0')
      await storage.saveSessionToDB(v0, 'workspace-a')
      const v1 = session('guarded-ok', 'v1 reply')
      await storage.saveSessionToDB(v1, 'workspace-a', { expectedSession: v0 })

      await expect(storage.loadSessionFromDB('guarded-ok', 'workspace-a')).resolves.toMatchObject({
        messages: [{ role: 'user', content: 'v1 reply' }]
      })
    })

    it('rejects a guarded create when a record already exists', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      await storage.saveSessionToDB(session('create-guard', 'existing'), 'workspace-a')
      await expect(
        storage.saveSessionToDB(session('create-guard', 'duplicate'), 'workspace-a', {
          expectedSession: null
        })
      ).rejects.toMatchObject({ name: 'ChatSessionSaveConflictError' })
      await expect(storage.loadSessionFromDB('create-guard', 'workspace-a')).resolves.toMatchObject(
        {
          messages: [{ role: 'user', content: 'existing' }]
        }
      )
    })

    it('keeps the same id isolated across storage scopes during a guarded create', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      await storage.saveSessionToDB(session('shared-id', 'scope B'), 'workspace-b')
      // Creating the same id in workspace-a must not conflict with workspace-b.
      await storage.saveSessionToDB(session('shared-id', 'scope A'), 'workspace-a', {
        expectedSession: null
      })

      await expect(storage.loadSessionFromDB('shared-id', 'workspace-a')).resolves.toMatchObject({
        messages: [{ role: 'user', content: 'scope A' }]
      })
      await expect(storage.loadSessionFromDB('shared-id', 'workspace-b')).resolves.toMatchObject({
        messages: [{ role: 'user', content: 'scope B' }]
      })
    })

    it('does not resurrect a deleted session through a guarded save', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      const v0 = session('deleted-guard', 'before delete')
      await storage.saveSessionToDB(v0, 'workspace-a')
      storage.setSessionDeleteTombstone('deleted-guard', 'workspace-a')
      await storage.deleteSessionFromDB('deleted-guard', 'workspace-a')

      await expect(
        storage.saveSessionToDB(session('deleted-guard', 'stale replay'), 'workspace-a', {
          expectedSession: v0
        })
      ).rejects.toBeInstanceOf(storage.ChatSessionSaveConflictError)
      await expect(storage.loadSessionFromDB('deleted-guard', 'workspace-a')).resolves.toBeNull()
    })

    it('treats an identical snapshot retry as idempotent', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      const v0 = session('idempotent', 'v0')
      await storage.saveSessionToDB(v0, 'workspace-a')
      const v1 = session('idempotent', 'v1')
      await storage.saveSessionToDB(v1, 'workspace-a', { expectedSession: v0 })
      // Retrying the exact snapshot that is now stored must succeed, not conflict.
      await storage.saveSessionToDB(v1, 'workspace-a', { expectedSession: v1 })

      await expect(storage.loadSessionFromDB('idempotent', 'workspace-a')).resolves.toMatchObject({
        messages: [{ role: 'user', content: 'v1' }]
      })
    })

    it('treats a lost-ack retry of an already-persisted snapshot as idempotent without a new put', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      await storage.saveSessionToDB(session('lost-ack', 'v1'), 'workspace-a')
      const putCountBefore = fakeIndexedDb.state.putCount
      // Caller still thinks it started from v0 (ack lost); stored already equals the incoming v1.
      await storage.saveSessionToDB(session('lost-ack', 'v1'), 'workspace-a', {
        expectedSession: session('lost-ack', 'v0')
      })
      expect(fakeIndexedDb.state.putCount).toBe(putCountBefore)
      await expect(storage.loadSessionFromDB('lost-ack', 'workspace-a')).resolves.toMatchObject({
        messages: [{ role: 'user', content: 'v1' }]
      })
    })

    it('treats a guarded create retry of an already-persisted snapshot as idempotent without a new put', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')

      await storage.saveSessionToDB(session('create-retry', 'v1'), 'workspace-a', {
        expectedSession: null
      })
      const putCountBefore = fakeIndexedDb.state.putCount
      await storage.saveSessionToDB(session('create-retry', 'v1'), 'workspace-a', {
        expectedSession: null
      })
      expect(fakeIndexedDb.state.putCount).toBe(putCountBefore)
      await expect(storage.loadSessionFromDB('create-retry', 'workspace-a')).resolves.toMatchObject(
        { messages: [{ role: 'user', content: 'v1' }] }
      )
    })

    it('treats equal sessions with different object key order / incomplete raw fields as equal (no self-conflict)', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')
      type S = import('./chatStorage').ChatSession

      const base = {
        id: 'key-order',
        title: 'key-order',
        messages: [{ role: 'user', content: 'hi' }],
        sessionUrl: 'https://x.test/s',
        sessionProfileId: 'base-model',
        profileId: 'base-model',
        draft: { inputValue: 'd', pendingAttachments: [], pendingHiddenContext: '', updatedAt: 5 }
      } as unknown as S
      await storage.saveSessionToDB(base, 'workspace-a')

      // Same semantic content, different object key insertion order and missing storageScope.
      const expected = {
        draft: { updatedAt: 5, pendingHiddenContext: '', pendingAttachments: [], inputValue: 'd' },
        profileId: 'base-model',
        sessionProfileId: 'base-model',
        messages: [{ content: 'hi', role: 'user' }],
        title: 'key-order',
        id: 'key-order',
        sessionUrl: 'https://x.test/s'
      } as unknown as S
      const incoming = {
        ...base,
        messages: [{ content: 'hi', role: 'user' }]
      } as unknown as S
      await expect(
        storage.saveSessionToDB(incoming, 'workspace-a', { expectedSession: expected })
      ).resolves.toBeUndefined()
    })

    it('supports consecutive raw saves and clearing the draft without self-conflict', async () => {
      const fakeIndexedDb = createFakeIndexedDb()
      vi.stubGlobal('indexedDB', fakeIndexedDb.api)
      const storage = await import('./chatStorage')
      type S = import('./chatStorage').ChatSession

      const draft = {
        inputValue: 'draft',
        pendingAttachments: [],
        pendingHiddenContext: '',
        updatedAt: 1
      }
      const raw0 = {
        id: 'raw-seq',
        title: 'raw-seq',
        messages: [{ role: 'user', content: 'q' }],
        draft
      } as unknown as S
      await storage.saveSessionToDB(raw0, 'workspace-a', { expectedSession: null })

      const raw1 = {
        id: 'raw-seq',
        title: 'raw-seq',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'a' }
        ],
        draft
      } as unknown as S
      await storage.saveSessionToDB(raw1, 'workspace-a', { expectedSession: raw0 })

      // Clearing the draft (no draft field) against the raw snapshot that still had one.
      const raw2 = {
        id: 'raw-seq',
        title: 'raw-seq',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'a' }
        ]
      } as unknown as S
      await storage.saveSessionToDB(raw2, 'workspace-a', { expectedSession: raw1 })

      const loaded = await storage.loadSessionFromDB('raw-seq', 'workspace-a')
      expect(loaded?.messages).toHaveLength(2)
      expect(loaded?.draft).toBeUndefined()
    })
  })
})

describe('chatStorage queued sends kept with the draft', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  const queued = (id: string, content = id) => ({ id, content, queuedAt: 1 })

  it('keeps the queue when the composer writes its backup, and the composer when the queue writes', async () => {
    const storage = await import('./chatStorage')
    storage.writeSessionDraftBackup(
      's1',
      100,
      { inputValue: 'typing', pendingAttachments: [], pendingHiddenContext: '', updatedAt: 100 },
      'workspace-a'
    )
    expect(
      storage.writeSessionQueuedSendsBackup('s1', [queued('q1'), queued('q2')], 200, 'workspace-a')
    ).toBe(true)
    expect(storage.readSessionDraftBackup('s1', 'workspace-a')).toEqual({
      updatedAt: 100,
      draft: {
        inputValue: 'typing',
        pendingAttachments: [],
        pendingHiddenContext: '',
        updatedAt: 100
      },
      queuedSends: [queued('q1'), queued('q2')],
      queuedSendsUpdatedAt: 200
    })

    // The composer is cleared after a send: the queue stays, and the composer timestamp is its own.
    storage.writeSessionDraftBackup('s1', 300, undefined, 'workspace-a')
    expect(storage.readSessionDraftBackup('s1', 'workspace-a')).toEqual({
      updatedAt: 300,
      queuedSends: [queued('q1'), queued('q2')],
      queuedSendsUpdatedAt: 200
    })

    // An older queue write never replaces a newer one; an empty list is kept as a removal marker.
    expect(storage.writeSessionQueuedSendsBackup('s1', [queued('stale')], 150, 'workspace-a')).toBe(
      false
    )
    expect(storage.writeSessionQueuedSendsBackup('s1', [], 400, 'workspace-a')).toBe(true)
    expect(storage.readSessionDraftBackup('s1', 'workspace-a')).toEqual({
      updatedAt: 300,
      queuedSends: [],
      queuedSendsUpdatedAt: 400
    })
    // Deleting the session's backup removes its queue as well.
    storage.deleteSessionDraftBackup('s1', 'workspace-a')
    expect(storage.readSessionDraftBackup('s1', 'workspace-a')).toBeUndefined()
  })

  it('reads blob and over-cap inline attachments of a stored queue back as unavailable', async () => {
    const storage = await import('./chatStorage')
    const { isUnavailableQueuedAttachment } = await import('./chatQueuedSendPersistence')
    localStorage.setItem(
      'magicpot-chat-draft:workspace-a:s1',
      JSON.stringify({
        updatedAt: 0,
        queuedSendsUpdatedAt: 5,
        queuedSends: [
          {
            id: 'q1',
            content: 'with images',
            queuedAt: 1,
            attachments: [
              { type: 'image', url: 'blob:file:///dead', fileName: 'dead.png' },
              {
                type: 'image',
                url: `data:image/png;base64,${'A'.repeat(70 * 1024)}`,
                fileName: 'large.png'
              },
              { type: 'image', url: 'local-media:///C:/images/kept.png', fileName: 'kept.png' }
            ]
          }
        ]
      })
    )
    const attachments = storage.readSessionDraftBackup('s1', 'workspace-a')?.queuedSends?.[0]
      .attachments
    expect(attachments?.map((attachment) => attachment.fileName)).toEqual([
      'dead.png',
      'large.png',
      'kept.png'
    ])
    expect(attachments?.map(isUnavailableQueuedAttachment)).toEqual([true, true, false])
    expect(JSON.stringify(attachments)).not.toContain('AAAA')
  })

  it('round-trips a draft that holds only queued sends through the session record', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    type S = import('./chatStorage').ChatSession
    const session = {
      id: 'queue-only',
      title: 'queue-only',
      messages: [],
      draft: {
        inputValue: '',
        pendingAttachments: [],
        pendingHiddenContext: '',
        updatedAt: 0,
        queuedSends: [queued('q1', 'first'), queued('q2', 'second')],
        queuedSendsUpdatedAt: 9
      }
    } as unknown as S
    await storage.saveSessionToDB(session, 'workspace-a', { expectedSession: null })
    const loaded = await storage.loadSessionFromDB('queue-only', 'workspace-a')
    expect(loaded?.draft?.queuedSends).toEqual([queued('q1', 'first'), queued('q2', 'second')])
    expect(loaded?.draft?.queuedSendsUpdatedAt).toBe(9)
    expect(storage.normalizedSessionsEqual(loaded!, session, 'workspace-a')).toBe(true)
  })

  it('keeps a queue removal marker in the session record', async () => {
    const fakeIndexedDb = createFakeIndexedDb()
    vi.stubGlobal('indexedDB', fakeIndexedDb.api)
    const storage = await import('./chatStorage')
    type S = import('./chatStorage').ChatSession
    const marker = {
      inputValue: '',
      pendingAttachments: [],
      pendingHiddenContext: '',
      updatedAt: 0,
      queuedSends: [],
      queuedSendsUpdatedAt: 12
    }
    const session = { id: 'emptied', title: 'emptied', messages: [], draft: marker } as unknown as S
    await storage.saveSessionToDB(session, 'workspace-a', { expectedSession: null })
    const loaded = await storage.loadSessionFromDB('emptied', 'workspace-a')
    expect(loaded?.draft).toEqual(marker)
  })

  it('takes a stale queue out of the backup when the write that empties it fails', async () => {
    const storage = await import('./chatStorage')
    const key = 'magicpot-chat-draft:workspace-a:s1'
    const composerDraft = {
      inputValue: 'typing',
      pendingAttachments: [],
      pendingHiddenContext: '',
      updatedAt: 100
    }
    storage.writeSessionDraftBackup('s1', 100, composerDraft, 'workspace-a')
    expect(
      storage.writeSessionQueuedSendsBackup('s1', [queued('accepted')], 200, 'workspace-a')
    ).toBe(true)
    const setItem = Storage.prototype.setItem
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      // Storage full: replacing the existing record fails, a smaller record fits once it is removed.
      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        name: string,
        value: string
      ) {
        if (name === key && this.getItem(name) !== null)
          throw new DOMException('full', 'QuotaExceededError')
        return setItem.call(this, name, value)
      })
      expect(storage.writeSessionQueuedSendsBackup('s1', [], 300, 'workspace-a')).toBe(false)
      full.mockRestore()
      expect(storage.readSessionDraftBackup('s1', 'workspace-a')).toEqual({
        updatedAt: 100,
        draft: composerDraft,
        queuedSends: [],
        queuedSendsUpdatedAt: 300
      })

      // A failed write of a non-empty queue keeps the older copy: it still holds user text.
      expect(
        storage.writeSessionQueuedSendsBackup('s1', [queued('kept')], 400, 'workspace-a')
      ).toBe(true)
      // Only the bytes freed by the removal itself fit again.
      const previous = localStorage.getItem(key)
      const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        name: string,
        value: string
      ) {
        if (name === key && value !== previous) throw new DOMException('full', 'QuotaExceededError')
        return setItem.call(this, name, value)
      })
      expect(
        storage.writeSessionQueuedSendsBackup(
          's1',
          [queued('kept'), queued('new')],
          500,
          'workspace-a'
        )
      ).toBe(false)
      expect(storage.readSessionDraftBackup('s1', 'workspace-a')?.queuedSends).toEqual([
        queued('kept')
      ])

      // Nothing can be written: the old record is put back so the composer draft is not lost (the
      // session record's newer removal marker outranks its queue).
      expect(storage.writeSessionQueuedSendsBackup('s1', [], 600, 'workspace-a')).toBe(false)
      expect(storage.readSessionDraftBackup('s1', 'workspace-a')?.draft).toEqual(composerDraft)
      // Without a composer draft to keep, the stale queue leaves the backup.
      blocked.mockRestore()
      storage.writeSessionDraftBackup('s1', 700, undefined, 'workspace-a')
      const failing = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        name: string,
        value: string
      ) {
        if (name === key) throw new DOMException('full', 'QuotaExceededError')
        return setItem.call(this, name, value)
      })
      expect(storage.writeSessionQueuedSendsBackup('s1', [], 800, 'workspace-a')).toBe(false)
      failing.mockRestore()
      expect(localStorage.getItem(key)).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('chatStorage member model choice clear', () => {
  const SCOPE = 'clear-scope'
  const STORE = 'sessions-v2'
  let db: FakeChatIndexedDb
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    localStorage.clear()
    db = createFakeChatIndexedDb()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })
  const openStorage = async () => {
    db.install(vi.stubGlobal)
    return import('./chatStorage')
  }
  type Storage = Awaited<ReturnType<typeof openStorage>>
  type Session = import('./chatStorage').ChatSession
  const key = (id: string) => `${SCOPE}\u0000${id}`
  const raw = (id: string) =>
    db.values(STORE).find((value) => (value as { storageKey?: string }).storageKey === key(id)) as
      Record<string, unknown> | undefined
  const rewrite = (id: string, change: (row: Record<string, unknown>) => void) => {
    const row = structuredClone(raw(id)!)
    change(row)
    db.seedRows(STORE, [{ key: key(id), value: row }])
  }
  const draft = {
    inputValue: 'kept text',
    pendingAttachments: [],
    pendingHiddenContext: '',
    updatedAt: 5,
    queuedSends: [{ id: 'queued-1', content: 'queued text', queuedAt: 6 }],
    queuedSendsUpdatedAt: 6
  }
  /** A lead, a member with work, a draft, a provider session and an own choice, and a second member. */
  const setup = async (storage: Storage, choose = true) => {
    const lead: Session = { id: 'lead', title: 'Lead', messages: [], profileId: 'leader' }
    await storage.saveSessionToDB(lead, SCOPE)
    const admitted = (
      await storage.createTeamMemberInDB({
        scope: SCOPE,
        expectedLead: lead,
        member: {
          id: 'member',
          title: 'Member',
          messages: [],
          teamLeadId: 'lead',
          teamMemberName: 'writer'
        }
      })
    ).member
    await storage.createTeamMemberInDB({
      scope: SCOPE,
      expectedLead: lead,
      member: {
        id: 'other',
        title: 'Other',
        messages: [],
        teamLeadId: 'lead',
        teamMemberName: 'designer'
      }
    })
    await storage.saveSessionToDB(
      {
        ...admitted,
        messages: [
          { role: 'user', content: 'task' },
          { role: 'assistant', content: 'done' }
        ] as Session['messages'],
        draft,
        teamMessageReceipts: [],
        sessionUrl: 'provider-session',
        sessionProfileId: 'leader',
        sessionRouteFingerprint: 'route'
      },
      SCOPE,
      { expectedSession: admitted }
    )
    let member = (await storage.loadSessionFromDB('member', SCOPE))!
    if (choose) {
      member = (
        await storage.setTeamMemberModelChoiceInDB({
          scope: SCOPE,
          expectedLead: lead,
          expectedMember: member,
          profileId: 'explicit'
        })
      ).member
      // Provider-session fields may come back later through ordinary use: the clear drops them too.
      await storage.saveSessionToDB(
        {
          ...member,
          sessionUrl: 'later-session',
          sessionProfileId: 'explicit',
          sessionRouteFingerprint: 'later'
        },
        SCOPE,
        { expectedSession: member }
      )
    }
    return {
      lead: (await storage.loadSessionFromDB('lead', SCOPE))!,
      member: (await storage.loadSessionFromDB('member', SCOPE))!
    }
  }
  const clear = (
    storage: Storage,
    expectedLead: Session,
    expectedMember: Session,
    shouldUpdate?: () => boolean
  ) =>
    storage.setTeamMemberModelChoiceInDB({
      scope: SCOPE,
      expectedLead,
      expectedMember,
      profileId: null,
      shouldUpdate
    })

  it('removes the own choice and the provider session, and keeps everything else of the stored member', async () => {
    const storage = await openStorage()
    const { lead, member } = await setup(storage)
    expect(member.memberModelChoice).toEqual({ version: 1, profileId: 'explicit' })
    expect(member.sessionUrl).toBe('later-session')
    const leadRow = raw('lead')
    const otherRow = raw('other')
    const putsBefore = db.stats.calls.put
    const cleared = await clear(storage, lead, member)
    expect(db.stats.calls.put - putsBefore).toBe(1)
    expect(raw('lead')).toBe(leadRow)
    expect(raw('other')).toBe(otherRow)
    expect(Object.hasOwn(cleared.member, 'memberModelChoice')).toBe(false)
    expect(Object.hasOwn(raw('member')!, 'memberModelChoice')).toBe(false)
    const loaded = (await storage.loadSessionFromDB('member', SCOPE))!
    expect(Object.hasOwn(loaded, 'memberModelChoice')).toBe(false)
    expect(readMemberModelChoice(loaded)).toBeNull()
    expect(readMemberModelChoice(cleared.member)).toBeNull()
    for (const field of ['sessionUrl', 'sessionProfileId', 'sessionRouteFingerprint'] as const) {
      expect(loaded[field]).toBeUndefined()
      expect(Object.hasOwn(raw('member')!, field)).toBe(false)
    }
    const {
      memberModelChoice: _choice,
      sessionUrl: _url,
      sessionProfileId: _profile,
      sessionRouteFingerprint: _route,
      ...kept
    } = member
    expect(loaded).toEqual(kept)
    expect(loaded.messages).toEqual(member.messages)
    expect(loaded.draft).toEqual(member.draft)
    expect(loaded.draft?.queuedSends).toHaveLength(1)
    expect(cleared.lead).toEqual(lead)
  })

  it('lets a guarded ordinary save follow a clear, and keeps a stale marked snapshot from bringing the choice back', async () => {
    const storage = await openStorage()
    const { lead, member } = await setup(storage)
    const cleared = (await clear(storage, lead, member)).member
    await storage.saveSessionToDB({ ...cleared, title: 'Renamed' }, SCOPE, {
      expectedSession: cleared
    })
    const renamed = (await storage.loadSessionFromDB('member', SCOPE))!
    expect(renamed.title).toBe('Renamed')
    expect(Object.hasOwn(renamed, 'memberModelChoice')).toBe(false)
    await expect(
      storage.saveSessionToDB({ ...member, title: 'stale' }, SCOPE, { expectedSession: member })
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    await expect(
      storage.saveSessionToDB({ ...member, title: 'stale' }, SCOPE)
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    await expect(
      storage.saveSessionToDB({ ...renamed, memberModelChoice: member.memberModelChoice }, SCOPE, {
        expectedSession: renamed
      })
    ).rejects.toMatchObject({ code: 'CHAT_SESSION_SAVE_CONFLICT' })
    await expect(
      storage.compareAndUpdateSessionInDB('member', SCOPE, {
        expectedSession: renamed,
        update: (current) => ({
          ...current,
          memberModelChoice: { version: 1, profileId: 'explicit' }
        })
      })
    ).resolves.toBeNull()
    await expect(clear(storage, lead, member)).rejects.toThrow()
    const after = (await storage.loadSessionFromDB('member', SCOPE))!
    expect(after).toEqual(renamed)
    expect(Object.hasOwn(after, 'memberModelChoice')).toBe(false)
  })

  it('refuses a clear that a stale record, a changed team, a tombstone or an unreadable marker fences', async () => {
    const storage = await openStorage()
    const { lead, member } = await setup(storage)
    const memberRow = structuredClone(raw('member'))
    const unchanged = () => expect(raw('member')).toEqual(memberRow)
    await expect(clear(storage, lead, { ...member, title: 'stale' })).rejects.toThrow()
    unchanged()
    await expect(clear(storage, { ...lead, title: 'stale' }, member)).rejects.toThrow()
    unchanged()
    await expect(clear(storage, lead, member, () => false)).rejects.toThrow()
    unchanged()
    for (const id of ['lead', 'member']) {
      storage.setSessionDeleteTombstone(id, SCOPE)
      await expect(clear(storage, lead, member)).rejects.toThrow()
      unchanged()
      storage.setSessionDeleteTombstone(id, SCOPE, false)
    }
    // Records changed under the page (another window, a newer build): the expected ones are what
    // is stored, and the clear still refuses.
    const fenced = async (
      id: 'lead' | 'member',
      change: (row: Record<string, unknown>) => void
    ) => {
      const before = { lead: structuredClone(raw('lead')), member: structuredClone(raw('member')) }
      rewrite(id, change)
      const changedRow = structuredClone(raw(id))
      const storedLead = (await storage.loadSessionFromDB('lead', SCOPE))!
      const storedMember = (await storage.loadSessionFromDB('member', SCOPE))!
      const puts = db.stats.calls.put
      await expect(clear(storage, storedLead, storedMember)).rejects.toThrow()
      expect(db.stats.calls.put).toBe(puts)
      expect(raw(id)).toEqual(changedRow)
      db.seedRows(STORE, [
        { key: key('lead'), value: before.lead },
        { key: key('member'), value: before.member }
      ])
    }
    await fenced('member', (row) => {
      row.archived = true
    })
    await fenced('lead', (row) => {
      row.teamGeneration = 1
    })
    await fenced('lead', (row) => {
      row.teamSettings = {
        maxMembers: 6,
        defaultModel: null,
        autoCleanup: false,
        memberModelSelection: { version: 1, profileId: 'legacy' }
      }
    })
    await fenced('member', (row) => {
      row.memberModelChoice = { version: 2, profileId: 'explicit' }
    })
    await fenced('member', (row) => {
      row.memberModelChoice = { version: 1, profileId: 'explicit', scope: 'all' }
    })
    await fenced('member', (row) => {
      row.memberModelChoice = undefined
    })
    unchanged()
    const ended = await storage.endTeamInDB({ scope: SCOPE, expectedLead: lead })
    const endedMember = ended.members.find((item) => item.id === 'member')!
    const endedRow = structuredClone(raw('member'))
    await expect(clear(storage, ended.lead, endedMember)).rejects.toThrow()
    expect(raw('member')).toEqual(endedRow)
    expect((await storage.loadSessionFromDB('member', SCOPE))?.memberModelChoice).toEqual({
      version: 1,
      profileId: 'explicit'
    })
  })

  it('sets a choice again from the cleared member and keeps the clear across a restart', async () => {
    let storage = await openStorage()
    const { lead, member } = await setup(storage)
    const cleared = (await clear(storage, lead, member)).member
    const again = (
      await storage.setTeamMemberModelChoiceInDB({
        scope: SCOPE,
        expectedLead: lead,
        expectedMember: cleared,
        profileId: 'second'
      })
    ).member
    expect(again.memberModelChoice).toEqual({ version: 1, profileId: 'second' })
    expect((await clear(storage, lead, again)).member).not.toHaveProperty('memberModelChoice')
    // The storage layer's restart: a fresh copy of the module on the same database.
    vi.resetModules()
    storage = await openStorage()
    const reloaded = (await storage.loadSessionFromDB('member', SCOPE))!
    expect(Object.hasOwn(reloaded, 'memberModelChoice')).toBe(false)
    expect(reloaded.messages).toEqual(member.messages)
  })

  it('writes nothing for a member that never had a choice (a record of an earlier build)', async () => {
    const storage = await openStorage()
    const { lead, member } = await setup(storage, false)
    expect(Object.hasOwn(raw('member')!, 'memberModelChoice')).toBe(false)
    const memberRow = raw('member')
    const puts = db.stats.calls.put
    const result = await clear(storage, lead, member)
    expect(db.stats.calls.put).toBe(puts)
    expect(raw('member')).toBe(memberRow)
    expect(result.member).toEqual(member)
    expect(Object.hasOwn(result.member, 'memberModelChoice')).toBe(false)
    expect(result.member.sessionUrl).toBe('provider-session')
  })
})
