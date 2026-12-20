import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.unmock('node:fs')
vi.mock('electron', () => ({ net: {} }))
vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => {
    throw new Error('Unexpected production path')
  }
}))
import type {
  AgentTeamLegacySnapshot,
  AgentTeamMember,
  AgentTeamRoster
} from '@shared/api/agentTeam'
import { agentTeamRosterFromLegacy, validateAgentTeamRoster } from '@shared/api/agentTeam'
import {
  MagicAgentEventStore,
  MAX_RESOURCE_MUTATION_BATCH_SIZE
} from '../magicAgentPlatform2/persistence/eventStore'
import { activeInstanceLeasePids } from '../magicAgentPlatform2/persistence/writeLock'
vi.mock(import('../magicAgentPlatform2/persistence/writeLock'), async (original) => {
  const actual = await original()
  return { ...actual, activeInstanceLeasePids: vi.fn(actual.activeInstanceLeasePids) }
})
import { resolveAgentTeamPreset } from './agentTeamPresets'
import {
  AgentTeamStore,
  closeAgentTeamStore,
  getAgentTeamStore,
  initializeAgentTeamStore
} from './agentTeamStore'

// Synthetic data only.
const team = { scope: 'canvas:synthetic', thread: 'thread-1', lead: 'lead-1' }
const KIND = 'llm-team-roster-v1'
const rosterId = createHash('sha256')
  .update(JSON.stringify([team.scope, team.thread, team.lead]))
  .digest('hex')
const legacy = (): AgentTeamLegacySnapshot => ({
  lead: { id: 'lead-1', teamGeneration: 2 },
  members: [
    {
      id: 'm-1',
      teamLeadId: 'lead-1',
      title: 'Writer',
      teamMemberName: 'writer',
      teamRole: 'drafts text',
      teamMemberGeneration: 2,
      createdAt: 10
    },
    {
      id: 'm-2',
      teamLeadId: 'lead-1',
      title: 'Reviewer',
      teamMemberName: 'reviewer',
      teamMemberGeneration: 2,
      memberModelChoice: { version: 1, profileId: 'profile-synthetic' },
      createdAt: 11
    },
    // An earlier generation (a team ended before) and an archived member: not in today's team rows.
    {
      id: 'm-old',
      teamLeadId: 'lead-1',
      title: 'Old',
      teamMemberName: 'old',
      teamMemberGeneration: 1
    },
    {
      id: 'm-arch',
      teamLeadId: 'lead-1',
      title: 'Gone',
      teamMemberName: 'gone',
      teamMemberGeneration: 2,
      archived: true
    }
  ]
})

const dirs: string[] = []
const dbs: MagicAgentEventStore[] = []
function open(file?: string) {
  const path = file ?? join(mkdtempSync(join(tmpdir(), 'team-roster-')), 'db.sqlite')
  if (!file) dirs.push(dirname(path))
  const db = new MagicAgentEventStore(path)
  dbs.push(db)
  return { db, path, store: new AgentTeamStore(db) }
}
afterEach(() => {
  vi.restoreAllMocks()
  closeAgentTeamStore()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const event = (id: string, sequence: number, resourceId = rosterId) => ({
  protocolVersion: '2.0.0',
  id,
  type: 'test',
  createdAt: 1,
  payload: {},
  envelopeKind: 'event' as const,
  streamId: `test:${id}`,
  sequence,
  resource: { kind: KIND, id: resourceId },
  revision: sequence
})
function seed(db: MagicAgentEventStore, members: AgentTeamMember[]) {
  const base = agentTeamRosterFromLegacy(team, { lead: { id: 'lead-1' }, members: [] }, 1)
  const roster: AgentTeamRoster = { ...base, origin: 'main', members }
  validateAgentTeamRoster(roster)
  db.mutateResource({
    operation: 'create',
    kind: KIND,
    id: rosterId,
    state: roster,
    createdAt: 1,
    idempotencyKey: 'seed',
    event: event('seed', 0)
  })
}
const member = (
  id: string,
  state: AgentTeamMember['state'],
  heldBy?: AgentTeamMember['heldBy']
): AgentTeamMember => ({
  id,
  name: id,
  role: 'r',
  profileId: null,
  state,
  ...(heldBy ? { heldBy } : {}),
  createdAt: 1
})

describe('legacy team import (S6-1)', () => {
  it('maps exactly the members the renderer shows today, dormant, with their model choice', () => {
    expect(agentTeamRosterFromLegacy(team, legacy(), 99)).toEqual<AgentTeamRoster>({
      version: 1,
      team,
      generation: 2,
      ended: false,
      members: [
        {
          id: 'm-1',
          name: 'writer',
          role: 'drafts text',
          profileId: null,
          state: 'stopped',
          heldBy: 'restart',
          createdAt: 10
        },
        {
          id: 'm-2',
          name: 'reviewer',
          role: 'team member',
          profileId: 'profile-synthetic',
          state: 'stopped',
          heldBy: 'restart',
          createdAt: 11
        }
      ],
      channels: [],
      wires: [],
      origin: 'legacy-import'
    })
  })

  it('imports a role the renderer could store with a pasted tab or newline, as one line', () => {
    const snapshot = legacy()
    snapshot.members[0].teamRole = '  drafts\ttext\r\nand edits  '
    snapshot.members[1].teamRole = '\t\n'
    const { roster } = open().store.importLegacy(team, snapshot, 1)
    expect(roster.members.map((m) => m.role)).toEqual(['drafts text and edits', 'team member'])
    // The stored field itself is not changed.
    expect(snapshot.members[0].teamRole).toBe('  drafts\ttext\r\nand edits  ')
  })

  it('does not modify the snapshot it reads (the old fields stay as they are)', () => {
    const snapshot = legacy()
    const before = structuredClone(snapshot)
    open().store.importLegacy(team, snapshot, 1)
    expect(snapshot).toEqual(before)
  })

  it('is idempotent: a second import, even of a different snapshot, changes nothing', () => {
    const { store, db } = open()
    const first = store.importLegacy(team, legacy(), 1)
    expect(first.imported).toBe(true)
    const changed = legacy()
    changed.members[0].teamMemberName = 'renamed'
    changed.members.push({ id: 'm-3', teamLeadId: 'lead-1', title: 'New', teamMemberGeneration: 2 })
    const events = db.countEvents()
    expect(store.importLegacy(team, changed, 2)).toEqual({ ...first, imported: false })
    expect(store.importLegacy(team, legacy(), 3)).toEqual({ ...first, imported: false })
    expect(db.countEvents()).toBe(events)
    expect(store.get(team)).toEqual({ roster: first.roster, revision: first.revision })
  })

  it('creates nothing from an invalid snapshot, so the old fields stay in use', () => {
    const { store } = open()
    const badName = legacy()
    badName.members[0].teamMemberName = 'has space'
    expect(() => store.importLegacy(team, badName, 1)).toThrow('Invalid legacy team member.')
    expect(() => store.importLegacy(team, { ...legacy(), injected: true }, 1)).toThrow(
      'Invalid legacy team.'
    )
    const otherLead = legacy()
    otherLead.lead.id = 'lead-2'
    expect(() => store.importLegacy(team, otherLead, 1)).toThrow('Invalid legacy team.')
    const tooMany = legacy()
    for (let i = 0; i < 6; i += 1)
      tooMany.members.push({
        id: `x-${i}`,
        teamLeadId: 'lead-1',
        title: `x${i}`,
        teamMemberGeneration: 2
      })
    expect(() => store.importLegacy(team, tooMany, 1)).toThrow('Invalid team members.')
    const duplicate = legacy()
    duplicate.members[1].teamMemberName = 'writer'
    expect(() => store.importLegacy(team, duplicate, 1)).toThrow('Invalid team members.')
    expect(store.get(team)).toBeUndefined()
  })

  it('imports an ended team as ended, with no members', () => {
    const snapshot = legacy()
    snapshot.lead.teamEnded = true
    const { roster } = open().store.importLegacy(team, snapshot, 1)
    expect(roster.ended).toBe(true)
    expect(roster.members).toEqual([])
  })

  it('keeps teams apart and survives reopening the file', () => {
    const { store, db, path } = open()
    store.importLegacy(team, legacy(), 1)
    expect(store.get({ ...team, thread: 'thread-2' })).toBeUndefined()
    const saved = store.get(team)
    db.close()
    expect(open(path).store.get(team)).toEqual(saved)
  })
})

describe('preset identity persistence (E2a)', () => {
  it('round-trips a member preset through a real store reopen without data or revision loss', () => {
    const { store, db, path } = open()
    store.ensure(team, 1)
    store.mutate(team, 'team-member-added', (roster) => {
      roster.members.push({ ...member('m-1', 'live'), preset: 'swe' })
    })
    const saved = store.get(team)!
    expect(saved.roster.members[0]).toMatchObject({ id: 'm-1', preset: 'swe' })
    db.close()
    const reopened = open(path).store.get(team)!
    expect(reopened).toEqual(saved)
    expect(reopened.revision).toBe(saved.revision)
    expect(reopened.roster.members[0]).toMatchObject({ id: 'm-1', preset: 'swe' })
  })

  it('keeps an older row without a preset valid and unchanged after reopen', () => {
    const { store, db, path } = open()
    store.ensure(team, 1)
    store.mutate(team, 'team-member-added', (roster) => {
      roster.members.push(member('m-old', 'live'))
    })
    const saved = store.get(team)!
    expect(Object.hasOwn(saved.roster.members[0], 'preset')).toBe(false)
    db.close()
    expect(open(path).store.get(team)).toEqual(saved)
  })

  it('imports a legacy member whose role is the swe preset summary without a preset, and refuses a preset claim', () => {
    const { store } = open()
    const sweRole = resolveAgentTeamPreset('swe')!.role
    store.importLegacy(
      team,
      {
        lead: { id: 'lead-1' },
        members: [
          {
            id: 'm-1',
            teamLeadId: 'lead-1',
            title: 'Writer',
            teamMemberName: 'writer',
            teamRole: sweRole
          }
        ]
      },
      1
    )
    const row = store.get(team)!.roster.members.find((item) => item.id === 'm-1')!
    expect(row.role).toBe(sweRole)
    expect(Object.hasOwn(row, 'preset')).toBe(false)
    const forged = {
      lead: { id: 'lead-1' },
      members: [
        { id: 'm-2', teamLeadId: 'lead-1', title: 'Writer', teamRole: sweRole, preset: 'swe' }
      ]
    }
    expect(() => store.importLegacy({ ...team, thread: 'thread-forged' }, forged, 1)).toThrow(
      'Invalid legacy team member.'
    )
    expect(store.get({ ...team, thread: 'thread-forged' })).toBeUndefined()
  })
})

describe('restart and end (S6-1)', () => {
  it('brings live and agent-held members back dormant; user-held stays user-held; a second run changes nothing', () => {
    const { store, db } = open()
    seed(db, [
      member('live', 'live'),
      member('agentPaused', 'paused', 'agent'),
      member('userPaused', 'paused', 'user'),
      member('userStopped', 'stopped', 'user'),
      member('gone', 'removed')
    ])
    expect(store.settleRestart(5)).toBe(1)
    const { roster, revision } = store.get(team)!
    expect(Object.fromEntries(roster.members.map((m) => [m.id, [m.state, m.heldBy]]))).toEqual({
      live: ['stopped', 'restart'],
      agentPaused: ['stopped', 'restart'],
      userPaused: ['paused', 'user'],
      userStopped: ['stopped', 'user'],
      gone: ['removed', undefined]
    })
    expect(store.settleRestart(6)).toBe(0)
    expect(store.get(team)!.revision).toBe(revision)
  })

  it('settles every team even when the sweep pages and each update moves its row to the end', () => {
    const { db } = open()
    const store = new AgentTeamStore(db, 2)
    const teams = [1, 2, 3, 4, 5].map((n) => ({ ...team, lead: `lead-${n}` }))
    for (const [index, each] of teams.entries()) {
      const snapshot = {
        lead: { id: each.lead },
        members: [{ id: `m-${index}`, teamLeadId: each.lead, title: `w${index}` }]
      }
      store.importLegacy(each, snapshot, 1)
      // Make each member live (as S6-2 will), so the sweep has to update every row.
      const id = createHash('sha256')
        .update(JSON.stringify([each.scope, each.thread, each.lead]))
        .digest('hex')
      const current = store.get(each)!
      db.mutateResource({
        operation: 'update',
        kind: KIND,
        id,
        expectedRevision: current.revision,
        state: {
          ...current.roster,
          members: current.roster.members.map(({ heldBy: _heldBy, ...m }) => ({
            ...m,
            state: 'live'
          }))
        },
        createdAt: 1,
        idempotencyKey: `live-${index}`,
        event: event(`live-${index}`, 1, id)
      })
    }
    const batch = vi.spyOn(db, 'mutateResourcesBatch')
    expect(store.settleRestart(9)).toBe(5)
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0][0]).toHaveLength(5)
    for (const each of teams)
      expect(store.get(each)!.roster.members.map((m) => [m.state, m.heldBy])).toEqual([
        ['stopped', 'restart']
      ])
  })

  it('marks an ended team once: every member still in it is held by the user', () => {
    const { store, db } = open()
    seed(db, [member('a', 'live'), member('b', 'stopped', 'restart'), member('c', 'removed')])
    store.markEnded(team, 2)
    const ended = store.get(team)!
    expect(ended.roster.ended).toBe(true)
    expect(ended.roster.members.map((m) => [m.state, m.heldBy])).toEqual([
      ['stopped', 'user'],
      ['stopped', 'user'],
      ['removed', undefined]
    ])
    store.markEnded(team, 3)
    expect(store.get(team)!.revision).toBe(ended.revision)
    // A team with no roster: nothing is created.
    store.markEnded({ ...team, lead: 'lead-x' }, 4)
    expect(store.get({ ...team, lead: 'lead-x' })).toBeUndefined()
  })

  it('does not mistake a second process opening the same profile for a restart', () => {
    const { store, db, path } = open()
    seed(db, [member('writer', 'live')])
    vi.mocked(activeInstanceLeasePids).mockReturnValueOnce([process.pid, process.pid + 1])
    const list = vi.spyOn(db, 'listResources')
    expect(() => initializeAgentTeamStore(() => store)).toThrow('Another running instance')
    expect(list).not.toHaveBeenCalled()
    expect(() => getAgentTeamStore()).toThrow('not ready')
    expect(open(path).store.get(team)?.roster.members).toEqual([member('writer', 'live')])
  })

  it('refuses a roster row that does not validate, and the restart sweep leaves it as it is', () => {
    const { store, db } = open()
    seed(db, [member('a', 'live')])
    const current = store.get(team)!
    db.mutateResource({
      operation: 'update',
      kind: KIND,
      id: rosterId,
      expectedRevision: current.revision,
      state: { ...current.roster, extra: 1 },
      createdAt: 2,
      idempotencyKey: 'corrupt',
      event: event('corrupt', 1)
    })
    expect(() => store.get(team)).toThrow('Invalid team roster state.')
    expect(() => store.importLegacy(team, legacy(), 3)).toThrow('Invalid team roster state.')
    expect(store.settleRestart(4)).toBe(0)
    // Best-effort inspection may skip an invalid row; startup must not publish that store.
    expect(() => initializeAgentTeamStore(() => store)).toThrow('restart validation failed')
    expect(() => getAgentTeamStore()).toThrow('not ready')
  })

  it('fails closed when the second batch of a >1000-member restart sweep fails', () => {
    const { store, db, path } = open()
    const total = MAX_RESOURCE_MUTATION_BATCH_SIZE + 2
    const teams = Array.from({ length: total }, (_, index) => ({
      ...team,
      lead: `lead-batch-${index}`
    }))
    for (let offset = 0; offset < teams.length; offset += MAX_RESOURCE_MUTATION_BATCH_SIZE) {
      const slice = teams.slice(offset, offset + MAX_RESOURCE_MUTATION_BATCH_SIZE)
      db.mutateResourcesBatch(
        slice.map((each, localIndex) => {
          const index = offset + localIndex
          const id = createHash('sha256')
            .update(JSON.stringify([each.scope, each.thread, each.lead]))
            .digest('hex')
          const base = agentTeamRosterFromLegacy(each, { lead: { id: each.lead }, members: [] }, 1)
          const roster: AgentTeamRoster = {
            ...base,
            origin: 'main',
            members: [member(`m-${index}`, 'live')]
          }
          return {
            operation: 'create' as const,
            kind: KIND,
            id,
            state: roster,
            createdAt: 1,
            idempotencyKey: `seed-batch-${index}`,
            event: event(`seed-batch-${index}`, 0, id)
          }
        })
      )
    }
    const originalBatch = db.mutateResourcesBatch.bind(db)
    const batchSpy = vi.spyOn(db, 'mutateResourcesBatch').mockImplementation((inputs, fence) => {
      if (batchSpy.mock.calls.length === 2) throw new Error('synthetic second-batch write failure')
      return originalBatch(inputs, fence)
    })
    const closed = vi.spyOn(store, 'close')
    expect(() => initializeAgentTeamStore(() => store)).toThrow('restart update failed')
    expect(batchSpy).toHaveBeenCalledTimes(2)
    expect(batchSpy.mock.calls[0][0]).toHaveLength(MAX_RESOURCE_MUTATION_BATCH_SIZE)
    expect(batchSpy.mock.calls[1][0]).toHaveLength(2)
    expect(closed).toHaveBeenCalledOnce()
    expect(() => getAgentTeamStore()).toThrow('not ready')

    const reopened = open(path)
    let settled = 0
    let stillLive = 0
    for (const each of teams) {
      const state = reopened.store.get(each)!.roster.members[0]
      if (state.state === 'stopped' && state.heldBy === 'restart') settled += 1
      else if (state.state === 'live' && state.heldBy === undefined) stillLive += 1
    }
    expect(settled).toBe(MAX_RESOURCE_MUTATION_BATCH_SIZE)
    expect(stillLive).toBe(2)

    const retryBatch = vi.spyOn(reopened.db, 'mutateResourcesBatch')
    initializeAgentTeamStore(() => reopened.store)
    expect(retryBatch).toHaveBeenCalledTimes(1)
    expect(retryBatch.mock.calls[0][0]).toHaveLength(2)
    expect(getAgentTeamStore()).toBe(reopened.store)
    for (const each of teams)
      expect(reopened.store.get(each)!.roster.members[0]).toMatchObject({
        state: 'stopped',
        heldBy: 'restart'
      })
  })

  it('forbids best-effort fallback during startup but preserves it in best-effort mode', () => {
    const { store, db, path } = open()
    const teams = [1, 2, 3].map((n) => ({ ...team, lead: `lead-fallback-${n}` }))
    db.mutateResourcesBatch(
      teams.map((each, index) => {
        const id = createHash('sha256')
          .update(JSON.stringify([each.scope, each.thread, each.lead]))
          .digest('hex')
        const base = agentTeamRosterFromLegacy(each, { lead: { id: each.lead }, members: [] }, 1)
        const roster: AgentTeamRoster = {
          ...base,
          origin: 'main',
          members: [member(`m-${index}`, 'live')]
        }
        return {
          operation: 'create' as const,
          kind: KIND,
          id,
          state: roster,
          createdAt: 1,
          idempotencyKey: `seed-fb-${index}`,
          event: event(`seed-fb-${index}`, 0, id)
        }
      })
    )
    const mutateSingle = vi.spyOn(db, 'mutateResource')
    vi.spyOn(db, 'mutateResourcesBatch').mockImplementationOnce(() => {
      throw new Error('synthetic batch write failure')
    })
    expect(() => initializeAgentTeamStore(() => store)).toThrow('restart update failed')
    expect(mutateSingle).not.toHaveBeenCalled()
    expect(() => getAgentTeamStore()).toThrow('not ready')

    const reopened = open(path)
    for (const each of teams) expect(reopened.store.get(each)!.roster.members[0].state).toBe('live')

    const badId = createHash('sha256')
      .update(JSON.stringify([teams[1].scope, teams[1].thread, teams[1].lead]))
      .digest('hex')
    const originalSingle = reopened.db.mutateResource.bind(reopened.db)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(reopened.db, 'mutateResourcesBatch').mockImplementationOnce(() => {
      throw new Error('synthetic batch failure in best-effort mode')
    })
    vi.spyOn(reopened.db, 'mutateResource').mockImplementation((input, fence) => {
      if (input.id === badId) throw new Error('synthetic single-team failure')
      return originalSingle(input, fence)
    })
    expect(reopened.store.settleRestart(10)).toBe(2)
    expect(warn).toHaveBeenCalledOnce()
    expect(reopened.store.get(teams[0])!.roster.members[0]).toMatchObject({
      state: 'stopped',
      heldBy: 'restart'
    })
    expect(reopened.store.get(teams[1])!.roster.members[0].state).toBe('live')
    expect(reopened.store.get(teams[2])!.roster.members[0]).toMatchObject({
      state: 'stopped',
      heldBy: 'restart'
    })
  })
})
