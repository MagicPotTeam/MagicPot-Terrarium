import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi, describe } from 'vitest'
import { AgentThreadGoalStore } from './agentThreadGoalStore'
import { normalizeAgentGoalSpec } from './agentThreadGoalPolicy'
import { sideTestCodec, sideScope as scope } from './agentThreadSideTestUtils'
import { NodeSQLiteAdapter } from '../magicAgentPlatform2/persistence/sqliteAdapter'

vi.unmock('node:fs')

vi.unmock('node:fs/promises')

describe('automatic goals', () => {
  const roots: string[] = [],
    stores: AgentThreadGoalStore[] = []
  afterEach(() => {
    stores.splice(0).forEach((store) => store.close())
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }))
  })
  function setup() {
    const root = mkdtempSync(path.join(tmpdir(), 'goal-auto-'))
    roots.push(root)
    const file = path.join(root, 'goals.sqlite'),
      codec = sideTestCodec(),
      store = new AgentThreadGoalStore(codec, file)
    stores.push(store)
    const goalId = randomUUID(),
      id = randomUUID()
    store.mutateUser(
      scope,
      {
        action: 'create',
        goalId,
        expectedRevision: 0,
        operationId: 'create',
        title: 'PRIVATE_GOAL_TITLE',
        spec: normalizeAgentGoalSpec({ objective: 'PRIVATE_GOAL_OBJECTIVE' })
      },
      10
    )
    store.mutateUser(
      scope,
      {
        action: 'control',
        goalId,
        expectedRevision: 1,
        expectedGeneration: 1,
        operationId: 'active',
        status: 'active',
        reason: 'active'
      },
      11
    )
    return { root, file, codec, store, goalId, id }
  }
  function arm(t: ReturnType<typeof setup>) {
    return t.store.mutateAuto(
      scope,
      2,
      { action: 'arm', id: t.id, goalId: t.goalId, generation: 2, deadlineAt: 100 },
      12
    )
  }
  it('migrates v1 without changing the collection, persists encrypted state, and recovers claimed as unknown', () => {
    const t = setup(),
      before = t.store.read(scope)
    expect(t.store.readAuto(scope)).toEqual({ storageRevision: 2, record: null })
    const a = arm(t)
    expect(a.record.state).toBe('armed')
    expect(t.store.read(scope)).toEqual(before)
    const second = new AgentThreadGoalStore(t.codec, t.file)
    stores.push(second)
    expect(second.mutateAuto(scope, 3, { action: 'claim', id: t.id }, 20).record.state).toBe(
      'claimed'
    )
    expect(() => t.store.mutateAuto(scope, 3, { action: 'claim', id: t.id }, 20)).toThrow(
      'revision conflict'
    )
    expect(() => t.store.mutateAuto(scope, 4, { action: 'claim', id: t.id }, 20)).toThrow(
      'consumed'
    )
    second.close()
    stores.splice(stores.indexOf(second), 1)
    const reopened = new AgentThreadGoalStore(t.codec, t.file)
    stores.push(reopened)
    expect(reopened.mutateAuto(scope, 4, { action: 'recover', id: t.id }, 30).record.state).toBe(
      'unknown'
    )
    expect(() => reopened.mutateAuto(scope, 5, { action: 'claim', id: t.id }, 30)).toThrow(
      'consumed'
    )
    for (const value of ['PRIVATE_GOAL_TITLE', 'PRIVATE_GOAL_OBJECTIVE', t.id, t.goalId])
      expect(readFileSync(t.file).toString('latin1')).not.toContain(value)
  })
  it('expires at the deadline and allows a fresh distinct record', () => {
    const t = setup()
    arm(t)
    expect(t.store.mutateAuto(scope, 3, { action: 'claim', id: t.id }, 100).record.state).toBe(
      'expired'
    )
    expect(() =>
      t.store.mutateAuto(
        scope,
        4,
        { action: 'arm', id: t.id, goalId: t.goalId, generation: 2, deadlineAt: 200 },
        101
      )
    ).toThrow('already used')
    expect(
      t.store.mutateAuto(
        scope,
        4,
        { action: 'arm', id: randomUUID(), goalId: t.goalId, generation: 2, deadlineAt: 200 },
        101
      ).record.state
    ).toBe('armed')
  })
  it('persists completed and stops a claimed record conservatively', () => {
    const a = setup()
    arm(a)
    a.store.mutateAuto(scope, 3, { action: 'claim', id: a.id }, 20)
    expect(a.store.mutateAuto(scope, 4, { action: 'complete', id: a.id }, 200).record.state).toBe(
      'completed'
    )
    const b = setup()
    arm(b)
    b.store.mutateAuto(scope, 3, { action: 'claim', id: b.id }, 20)
    expect(b.store.mutateAuto(scope, 4, { action: 'stop', id: b.id }, 21).record).toMatchObject({
      state: 'unknown',
      stopRequested: true
    })
    expect(() => b.store.mutateAuto(scope, 5, { action: 'complete', id: b.id }, 22)).toThrow(
      'cannot complete'
    )
  })
  it('preserves unknown fence on manual proposal and old collection revision semantics', () => {
    const t = setup()
    arm(t)
    t.store.mutateAuto(scope, 3, { action: 'claim', id: t.id }, 20)
    const proposal = {
      action: 'propose' as const,
      goalId: t.goalId,
      expectedRevision: 2,
      expectedGeneration: 2,
      operationId: 'proposal',
      outcome: 'completed' as const,
      summary: 'done',
      evidence: ['evidence']
    }
    expect(t.store.mutateUser(scope, proposal, 21).revision).toBe(3)
    expect(t.store.readAuto(scope)).toMatchObject({
      storageRevision: 5,
      record: { state: 'unknown' }
    })
    expect(t.store.mutateUser(scope, proposal, 22).revision).toBe(3)
    expect(t.store.readAuto(scope).storageRevision).toBe(5)
  })
  it.each(['armed', 'claimed'] as const)(
    'reopens a closed store with %s intact and requires explicit recovery',
    (state) => {
      const t = setup()
      arm(t)
      if (state === 'claimed') t.store.mutateAuto(scope, 3, { action: 'claim', id: t.id }, 20)
      const before = t.store.readAuto(scope),
        collection = t.store.read(scope)
      t.store.close()
      stores.splice(stores.indexOf(t.store), 1)
      const reopened = new AgentThreadGoalStore(t.codec, t.file)
      stores.push(reopened)
      expect(reopened.readAuto(scope)).toEqual(before)
      expect(reopened.read(scope)).toEqual(collection)
      if (state === 'claimed') {
        const recovered = reopened.mutateAuto(
          scope,
          before.storageRevision,
          { action: 'recover', id: t.id },
          30
        )
        expect(recovered.record.state).toBe('unknown')
        expect(() =>
          reopened.mutateAuto(scope, recovered.storageRevision, { action: 'claim', id: t.id }, 31)
        ).toThrow('consumed')
        expect(() =>
          reopened.mutateAuto(
            scope,
            recovered.storageRevision,
            { action: 'arm', id: randomUUID(), goalId: t.goalId, generation: 2, deadlineAt: 100 },
            31
          )
        ).toThrow('unresolved fence')
        expect(reopened.read(scope)).toEqual(collection)
      } else {
        expect(() =>
          reopened.mutateAuto(scope, before.storageRevision, { action: 'recover', id: t.id }, 30)
        ).toThrow('no transition')
        expect(reopened.readAuto(scope)).toEqual(before)
      }
    }
  )

  it('stops an armed record when an active goal edit changes its generation', () => {
    const t = setup()
    arm(t)
    const edited = t.store.mutateUser(
      scope,
      {
        action: 'update',
        goalId: t.goalId,
        expectedRevision: 2,
        expectedGeneration: 2,
        operationId: 'edit-generation',
        title: 'updated',
        spec: normalizeAgentGoalSpec({ objective: 'updated objective' })
      },
      20
    )
    expect(edited).toMatchObject({
      revision: 3,
      goals: [{ id: t.goalId, generation: 3, status: 'active' }]
    })
    expect(t.store.readAuto(scope)).toMatchObject({
      storageRevision: 4,
      record: { id: t.id, generation: 2, state: 'stopped' }
    })
    expect(() => t.store.mutateAuto(scope, 4, { action: 'claim', id: t.id }, 21)).toThrow(
      'consumed'
    )
  })

  it('manual pause stops armed without changing manual revision', () => {
    const t = setup()
    arm(t)
    expect(
      t.store.mutateUser(
        scope,
        {
          action: 'control',
          goalId: t.goalId,
          expectedRevision: 2,
          expectedGeneration: 2,
          operationId: 'pause',
          status: 'paused',
          reason: 'pause'
        },
        20
      ).revision
    ).toBe(3)
    expect(t.store.readAuto(scope)).toMatchObject({
      storageRevision: 4,
      record: { state: 'stopped' }
    })
  })
})

describe('automatic capacity', () => {
  const roots: string[] = [],
    stores: AgentThreadGoalStore[] = []
  afterEach(() => {
    stores.splice(0).forEach((store) => store.close())
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }))
  })
  function setup() {
    const root = mkdtempSync(path.join(tmpdir(), 'goal-cap-'))
    roots.push(root)
    const file = path.join(root, 'goals.sqlite'),
      codec = sideTestCodec(),
      store = new AgentThreadGoalStore(codec, file)
    stores.push(store)
    const goalId = randomUUID()
    store.mutateUser(
      scope,
      {
        action: 'create',
        goalId,
        expectedRevision: 0,
        operationId: 'create',
        title: 'private title',
        spec: normalizeAgentGoalSpec({ objective: 'private objective' })
      },
      1
    )
    store.mutateUser(
      scope,
      {
        action: 'control',
        goalId,
        expectedRevision: 1,
        expectedGeneration: 1,
        operationId: 'active',
        status: 'active',
        reason: 'active'
      },
      2
    )
    return { file, codec, store, goalId }
  }
  it('retains sixteen distinct records without eviction and fails closed at capacity after reopening', () => {
    const t = setup(),
      ids: string[] = []
    for (let i = 0; i < 16; i++) {
      const id = randomUUID()
      ids.push(id)
      const armed = t.store.mutateAuto(
        scope,
        t.store.readAuto(scope).storageRevision,
        { action: 'arm', id, goalId: t.goalId, generation: 2, deadlineAt: 100 },
        3
      )
      t.store.mutateAuto(scope, armed.storageRevision, { action: 'stop', id }, 4)
    }
    const reopened = new AgentThreadGoalStore(t.codec, t.file)
    stores.push(reopened)
    const current = reopened.readAutoRecords(scope)
    expect(current.records.map((item) => item.id)).toEqual(ids)
    expect(current.records.every((item) => item.state === 'stopped')).toBe(true)
    expect(() =>
      reopened.mutateAuto(
        scope,
        current.storageRevision,
        { action: 'arm', id: randomUUID(), goalId: t.goalId, generation: 2, deadlineAt: 100 },
        5
      )
    ).toThrow('capacity')
    expect(reopened.readAutoRecords(scope)).toEqual(current)
    expect(reopened.read(scope).revision).toBe(2)
  })
  it('rejects a new arm while unknown is retained and stale competing claims cannot win', () => {
    const t = setup(),
      id = randomUUID(),
      other = new AgentThreadGoalStore(t.codec, t.file)
    stores.push(other)
    const armed = t.store.mutateAuto(
      scope,
      2,
      { action: 'arm', id, goalId: t.goalId, generation: 2, deadlineAt: 100 },
      3
    )
    const claimed = other.mutateAuto(scope, armed.storageRevision, { action: 'claim', id }, 4)
    expect(() =>
      t.store.mutateAuto(scope, armed.storageRevision, { action: 'claim', id }, 4)
    ).toThrow('revision conflict')
    const unknown = t.store.mutateAuto(scope, claimed.storageRevision, { action: 'recover', id }, 5)
    expect(() =>
      other.mutateAuto(
        scope,
        unknown.storageRevision,
        { action: 'arm', id: randomUUID(), goalId: t.goalId, generation: 2, deadlineAt: 100 },
        6
      )
    ).toThrow('unresolved fence')
    expect(other.readAutoRecords(scope).records).toEqual([unknown.record])
  })
  it('rejects authenticated v3 ordering that hides an unknown fence', () => {
    const t = setup(),
      collection = t.store.read(scope)
    t.store.close()
    stores.splice(stores.indexOf(t.store), 1)
    const db = new NodeSQLiteAdapter(t.file)
    try {
      const row = db.get('SELECT owner,revision FROM goals')!,
        revision = Number(row.revision) + 1
      const common = { goalId: t.goalId, generation: 2, deadlineAt: 100, stopRequested: false }
      const records = [
        { ...common, id: randomUUID(), state: 'unknown' },
        { ...common, id: randomUUID(), state: 'stopped' }
      ]
      const plain = Buffer.from(
        JSON.stringify({ version: 3, storageRevision: revision, collection, records })
      )
      const cipher = t.codec.encryptBytes(plain, `magicpot-goals-v1:${row.owner}:${revision}`)
      plain.fill(0)
      db.prepare('UPDATE goals SET revision=?,cipher=? WHERE owner=?').run(
        revision,
        cipher,
        String(row.owner)
      )
    } finally {
      db.close()
    }
    const reopened = new AgentThreadGoalStore(t.codec, t.file)
    stores.push(reopened)
    expect(() => reopened.readAuto(scope)).toThrow('fences')
  })

  it.each(['claimed', 'unknown'] as const)(
    'retains encrypted v2 %s fence across v3 migration and reopening',
    (state) => {
      const t = setup(),
        id = randomUUID(),
        collection = t.store.read(scope)
      t.store.close()
      stores.splice(stores.indexOf(t.store), 1)
      const db = new NodeSQLiteAdapter(t.file)
      try {
        const row = db.get('SELECT owner,revision FROM goals')!,
          revision = Number(row.revision) + 1
        const record = {
          id,
          goalId: t.goalId,
          generation: 2,
          deadlineAt: 100,
          state,
          stopRequested: false
        }
        const plain = Buffer.from(
          JSON.stringify({ version: 2, storageRevision: revision, collection, auto: record })
        )
        const cipher = t.codec.encryptBytes(plain, `magicpot-goals-v1:${row.owner}:${revision}`)
        plain.fill(0)
        db.prepare('UPDATE goals SET revision=?,cipher=? WHERE owner=?').run(
          revision,
          cipher,
          String(row.owner)
        )
      } finally {
        db.close()
      }
      const store = new AgentThreadGoalStore(t.codec, t.file)
      stores.push(store)
      expect(store.read(scope)).toEqual(collection)
      expect(store.readAutoRecords(scope)).toMatchObject({
        storageRevision: 3,
        records: [{ id, state }]
      })
      expect(() =>
        store.mutateAuto(
          scope,
          3,
          { action: 'arm', id: randomUUID(), goalId: t.goalId, generation: 2, deadlineAt: 100 },
          4
        )
      ).toThrow('unresolved fence')
      const next =
        state === 'claimed'
          ? store.mutateAuto(scope, 3, { action: 'recover', id }, 4)
          : store.mutateAuto(scope, 3, { action: 'stop', id }, 4)
      expect(next.record).toMatchObject({ id, state: 'unknown' })
      store.close()
      stores.splice(stores.indexOf(store), 1)
      const reopened = new AgentThreadGoalStore(t.codec, t.file)
      stores.push(reopened)
      expect(reopened.read(scope)).toEqual(collection)
      expect(reopened.readAutoRecords(scope)).toMatchObject({
        storageRevision: 4,
        records: [{ id, state: 'unknown' }]
      })
      expect(() => reopened.mutateAuto(scope, 4, { action: 'claim', id }, 5)).toThrow('consumed')
      expect(() =>
        reopened.mutateAuto(
          scope,
          4,
          { action: 'arm', id: randomUUID(), goalId: t.goalId, generation: 2, deadlineAt: 100 },
          5
        )
      ).toThrow('unresolved fence')
      expect(reopened.readAutoRecords(scope).records).toHaveLength(1)
    }
  )

  it('reads an actual encrypted v2 payload and upgrades it without losing its original ID or collection', () => {
    const t = setup(),
      id = randomUUID(),
      collection = t.store.read(scope)
    t.store.close()
    stores.splice(stores.indexOf(t.store), 1)
    const db = new NodeSQLiteAdapter(t.file)
    try {
      const row = db.get('SELECT owner,revision,cipher FROM goals')!
      const revision = Number(row.revision) + 1
      const record = {
        id,
        goalId: t.goalId,
        generation: 2,
        deadlineAt: 100,
        state: 'stopped',
        stopRequested: true
      }
      const plain = Buffer.from(
        JSON.stringify({ version: 2, storageRevision: revision, collection, auto: record })
      )
      const cipher = t.codec.encryptBytes(plain, `magicpot-goals-v1:${row.owner}:${revision}`)
      plain.fill(0)
      db.prepare('UPDATE goals SET revision=?,cipher=? WHERE owner=?').run(
        revision,
        cipher,
        String(row.owner)
      )
    } finally {
      db.close()
    }
    const reopened = new AgentThreadGoalStore(t.codec, t.file)
    stores.push(reopened)
    expect(reopened.read(scope)).toEqual(collection)
    expect(reopened.readAutoRecords(scope).records).toMatchObject([{ id, state: 'stopped' }])
    const fresh = randomUUID()
    reopened.mutateAuto(
      scope,
      3,
      { action: 'arm', id: fresh, goalId: t.goalId, generation: 2, deadlineAt: 100 },
      4
    )
    expect(reopened.readAutoRecords(scope).records.map((item) => item.id)).toEqual([id, fresh])
    const stopped = reopened.mutateAuto(scope, 4, { action: 'stop', id: fresh }, 5)
    expect(() =>
      reopened.mutateAuto(
        scope,
        stopped.storageRevision,
        { action: 'arm', id, goalId: t.goalId, generation: 2, deadlineAt: 100 },
        6
      )
    ).toThrow('already used')
    expect(reopened.read(scope)).toEqual(collection)
  })
})

describe('manual reports on automatic goals', () => {
  const roots: string[] = []
  const stores = new Set<AgentThreadGoalStore>()
  afterEach(() => {
    for (const store of stores) store.close()
    stores.clear()
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it.each(['armed', 'claimed', 'unknown'] as const)(
    'preserves %s auto record across manual report, replay, conflict and reopen',
    (state) => {
      const root = mkdtempSync(path.join(tmpdir(), 'goal-report-auto-'))
      roots.push(root)
      const file = path.join(root, 'goals.sqlite'),
        codec = sideTestCodec()
      const store = new AgentThreadGoalStore(codec, file)
      stores.add(store)
      const goalId = randomUUID(),
        autoId = randomUUID()
      store.mutateUser(
        scope,
        {
          action: 'create',
          goalId,
          title: 'Synthetic goal',
          spec: normalizeAgentGoalSpec({ objective: 'Synthetic objective' }),
          expectedRevision: 0,
          operationId: 'create'
        },
        10
      )
      store.mutateUser(
        scope,
        {
          action: 'control',
          goalId,
          status: 'active',
          reason: 'Synthetic activation',
          expectedGeneration: 1,
          expectedRevision: 1,
          operationId: 'activate'
        },
        11
      )
      store.mutateUser(
        scope,
        {
          action: 'report',
          goalId,
          expectedGeneration: 2,
          expectedRevision: 2,
          operationId: 'prior-report',
          summary: 'Before',
          evidence: []
        },
        12
      )
      let auto = store.mutateAuto(
        scope,
        3,
        { action: 'arm', id: autoId, goalId, generation: 2, deadlineAt: 100 },
        13
      )
      if (state !== 'armed')
        auto = store.mutateAuto(scope, auto.storageRevision, { action: 'claim', id: autoId }, 14)
      if (state === 'unknown')
        auto = store.mutateAuto(scope, auto.storageRevision, { action: 'recover', id: autoId }, 15)
      expect(auto.record.state).toBe(state)
      const before = store.readAutoRecords(scope)
      const report = {
        action: 'report' as const,
        goalId,
        expectedGeneration: 2,
        expectedRevision: 3,
        operationId: 'report',
        summary: 'After',
        evidence: []
      }
      const updated = store.mutateUser(scope, report, 16)
      expect(updated).toMatchObject({
        revision: 4,
        goals: [
          {
            id: goalId,
            generation: 2,
            status: 'active',
            progress: { summary: 'After', evidence: [] }
          }
        ]
      })
      expect(store.readAutoRecords(scope)).toEqual({
        storageRevision: before.storageRevision + 1,
        records: before.records
      })
      const collection = store.read(scope),
        snapshot = store.readAutoRecords(scope)
      expect(store.mutateUser(scope, report, 17)).toEqual(collection)
      expect(store.readAutoRecords(scope)).toEqual(snapshot)
      expect(() => store.mutateUser(scope, { ...report, operationId: 'stale' }, 18)).toThrow(
        'revision conflict'
      )
      expect(store.read(scope)).toEqual(collection)
      expect(store.readAutoRecords(scope)).toEqual(snapshot)
      store.close()
      stores.delete(store)
      const reopened = new AgentThreadGoalStore(codec, file)
      stores.add(reopened)
      expect(reopened.read(scope)).toEqual(collection)
      expect(reopened.readAutoRecords(scope)).toEqual(snapshot)
    }
  )
})
