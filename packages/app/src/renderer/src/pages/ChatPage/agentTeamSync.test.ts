import { describe, expect, it, vi } from 'vitest'
import type { AgentTeamMember, AgentTeamRoster } from '@shared/api/agentTeam'
import { AgentTeamSync, TEAM_SYNC_RETRY_MS, type AgentTeamSyncHost } from './agentTeamSync'
import type { ChatSession } from './chatStorage'

const lead: ChatSession = { id: 'lead', title: 'Lead', messages: [], profileId: 'p' }
const row = (id: string, more: Partial<AgentTeamMember> = {}): AgentTeamMember => ({
  id,
  name: id,
  role: 'worker',
  profileId: null,
  state: 'live',
  createdAt: 5,
  ...more
})
const rosterOf = (members: AgentTeamMember[], more: Partial<AgentTeamRoster> = {}) => ({
  roster: {
    version: 1 as const,
    team: { scope: 'project.pane', thread: 'pane', lead: 'lead' },
    generation: 0,
    ended: false,
    members,
    channels: [],
    wires: [],
    origin: 'main' as const,
    ...more
  },
  revision: 1
})

const setup = (first: ReturnType<typeof rosterOf>[], sessions: ChatSession[] = [lead]) => {
  const state = { teams: first, version: 'v1', now: 1_000, busy: new Set<string>() }
  const store = new Map(sessions.map((session) => [session.id, session]))
  const deleted = new Set<string>()
  const host = {
    isCurrent: vi.fn(() => true),
    list: vi.fn(async (since: string | undefined) =>
      since === state.version
        ? { version: state.version }
        : { version: state.version, teams: state.teams }
    ),
    session: (id: string) => store.get(id),
    isDeleted: (id: string) => deleted.has(id),
    isBusy: (id: string) => state.busy.has(id),
    create: vi.fn(async (member: ChatSession, _profileId: string | null) => {
      store.set(member.id, member)
    }),
    archive: vi.fn(async (member: ChatSession) => {
      store.set(member.id, { ...member, archived: true })
    })
  } satisfies AgentTeamSyncHost
  const change = (teams: ReturnType<typeof rosterOf>[]) => {
    state.teams = teams
    state.version = `v${Number(state.version.slice(1)) + 1}`
  }
  return { sync: new AgentTeamSync(host, () => state.now), host, state, store, deleted, change }
}

describe('AgentTeamSync', () => {
  it('gives a spawned member its conversation once, with its own model', async () => {
    const { sync, host } = setup([rosterOf([row('m1', { profileId: 'other' })])])
    expect(sync.known).toBe(false)
    await sync.sync()
    await sync.sync()
    expect(host.create).toHaveBeenCalledOnce()
    expect(host.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'm1',
        teamLeadId: 'lead',
        teamMemberName: 'm1',
        teamRole: 'worker',
        createdAt: 5
      }),
      'other'
    )
    expect(host.list.mock.calls.map(([since]) => since)).toEqual([undefined, 'v1'])
    expect(sync.known).toBe(true)
    expect(sync.find('m1')?.member.state).toBe('live')
    expect(sync.roster('lead')?.members).toHaveLength(1)
  })

  it('starts a member that another member added on the model of that one', async () => {
    const parent: ChatSession = {
      id: 'm1',
      title: 'm1',
      messages: [],
      teamLeadId: 'lead',
      teamMemberName: 'm1',
      memberModelChoice: { version: 1, profileId: 'picked' }
    }
    const { sync, host } = setup(
      [rosterOf([row('m1'), row('m2', { parent: 'm1' }), row('m3', { parent: 'lead' })])],
      [lead, parent]
    )
    await sync.sync()
    expect(host.create.mock.calls.map(([member, model]) => [member.id, model])).toEqual([
      ['m2', 'picked'],
      ['m3', null]
    ])
  })

  it('archives a removed member before it creates the next one, and only once its turn ended', async () => {
    const { sync, host, state, store, change } = setup([rosterOf([row('m1')])])
    await sync.sync()
    change([rosterOf([row('m1', { state: 'removed' }), row('m2', { name: 'm1' })])])
    state.busy.add('m1')
    await sync.sync()
    expect(host.archive).not.toHaveBeenCalled()
    expect(sync.find('m1')).toBeUndefined()
    state.busy.clear()
    await sync.sync()
    expect(host.archive).not.toHaveBeenCalled()
    state.now += TEAM_SYNC_RETRY_MS
    await sync.sync()
    expect(store.get('m1')?.archived).toBe(true)
    expect(store.get('m2')?.teamMemberName).toBe('m1')
    await sync.sync()
    expect(host.archive).toHaveBeenCalledOnce()
  })

  it('tries a conversation that could not be stored again, without keeping the others back', async () => {
    const { sync, host, state } = setup([rosterOf([row('m1'), row('m2')])])
    host.create.mockRejectedValueOnce(new Error('Team changed'))
    await sync.sync()
    expect(host.create.mock.calls.map(([member]) => member.id)).toEqual(['m1', 'm2'])
    await sync.sync()
    expect(host.create).toHaveBeenCalledTimes(2)
    state.now += TEAM_SYNC_RETRY_MS
    await sync.sync()
    expect(host.create.mock.calls.at(-1)![0].id).toBe('m1')
  })

  it('never brings back a conversation the user deleted, nor a team whose lead is gone', async () => {
    const { sync, host, store, deleted, change } = setup([rosterOf([row('m1')])])
    deleted.add('m1')
    await sync.sync()
    expect(host.create).not.toHaveBeenCalled()
    store.delete('lead')
    change([rosterOf([row('m2')])])
    await sync.sync()
    expect(host.create).not.toHaveBeenCalled()
  })

  it.each([
    ['an ended team', rosterOf([row('m1')], { ended: true }), lead],
    ['an earlier generation', rosterOf([row('m1')], { generation: 1 }), lead],
    ['an archived lead', rosterOf([row('m1')]), { ...lead, archived: true }]
  ])('creates nothing for %s', async (_name, roster, session) => {
    const { sync, host } = setup([roster], [session])
    await sync.sync()
    expect(host.create).not.toHaveBeenCalled()
  })

  it('keeps what it knew when MAIN does not answer, and stops when the page changed', async () => {
    const { sync, host, change } = setup([rosterOf([row('m1')])])
    await sync.sync()
    host.list.mockRejectedValueOnce(new Error('IPC unavailable'))
    await expect(sync.sync()).resolves.toBeUndefined()
    expect(sync.find('m1')).toBeTruthy()
    change([rosterOf([row('m1'), row('m2')])])
    host.isCurrent.mockReturnValue(false)
    await sync.sync()
    expect(host.create).toHaveBeenCalledOnce()
  })

  it('shares one request between callers at the same time', async () => {
    const { sync, host } = setup([rosterOf([])])
    await Promise.all([sync.sync(), sync.sync()])
    expect(host.list).toHaveBeenCalledOnce()
  })
})
