import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => {
    throw new Error('Unexpected production path')
  }
}))
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import type { AgentThreadEventInput } from './agentThreadInbox'
import {
  AgentTeamRuntime,
  TEAM_AUTOMATIC_DELIVERIES,
  teamCallerOf,
  type TeamCaller
} from './agentTeamRuntime'
import { AgentTeamStore } from './agentTeamStore'
import { createAgentTeamTools } from './agentTeamTools'
import { resolveAgentTeamPreset } from './agentTeamPresets'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'project',
  threadId: 'pane'
} as const
const team = { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }
const lead: TeamCaller = { team, route, self: 'lead-id' }
const member = (id: string): TeamCaller => ({ team, route, self: id })

let store: AgentTeamStore
let runtime: AgentTeamRuntime
let sent: AgentThreadEventInput[]
const abort = vi.fn()
const discard = vi.fn()
const held = new Set<string>()
const busy = new Set<string>()

beforeEach(() => {
  store = new AgentTeamStore(new MagicAgentEventStore(':memory:'))
  sent = []
  abort.mockReset()
  discard.mockReset()
  held.clear()
  busy.clear()
  runtime = new AgentTeamRuntime({
    store: () => store,
    inbox: {
      enqueue: (input) => ({ id: String(sent.push(input)) }),
      discardSession: discard,
      isSessionHeld: ({ conversationId }) => held.has(conversationId)
    },
    isBusy: (id) => busy.has(id),
    abort,
    profiles: () => [{ id: 'p1', name: 'big-model' }],
    assertActive: () => undefined
  })
})
afterEach(() => store.close())

const spawn = (name: string, task?: string): string =>
  runtime.add(lead, { config: 'general', name, ...(task ? { task } : {}) }).creature_id
const stateOf = (id: string) =>
  store.get(team)!.roster.members.find((row) => row.id === id) ?? { state: 'missing' }
const take = () => sent.splice(0).map(({ conversationId, text }) => [conversationId, text])

describe('member preset identity', () => {
  it('stores the resolved builtin preset for a short name and a kt-biome reference, whatever the member is called', () => {
    const short = runtime.add(lead, { config: 'swe', name: 'Quill' }).creature_id
    const ref = runtime.add(lead, {
      config: '@kt-biome/creatures/researcher',
      name: 'Moss'
    }).creature_id
    expect(stateOf(short)).toMatchObject({
      name: 'Quill',
      preset: 'swe',
      role: resolveAgentTeamPreset('swe')!.role
    })
    expect(stateOf(ref)).toMatchObject({
      name: 'Moss',
      preset: 'researcher',
      role: resolveAgentTeamPreset('researcher')!.role
    })
  })

  it('rejects an unknown config reference without writing a roster row', () => {
    expect(() => runtime.add(lead, { config: '@kt-biome/creatures/nobody' })).toThrow(
      'no such creature'
    )
    expect(store.get(team)?.roster.members ?? []).toEqual([])
  })

  it('ignores caller-supplied preset or role fields: only the resolved config names the preset', () => {
    const id = runtime.add(lead, {
      config: 'critic',
      name: 'Reader',
      preset: 'general',
      role: 'spoofed'
    } as never).creature_id
    expect(stateOf(id)).toMatchObject({
      preset: 'critic',
      role: resolveAgentTeamPreset('critic')!.role
    })
    expect(JSON.stringify(stateOf(id))).not.toContain('spoofed')
  })

  it('refuses extra preset or role arguments at the group_spawn_child schema', async () => {
    const tools = createAgentTeamTools({
      runtime,
      caller: lead,
      lease: { assertLive: () => undefined },
      assertInvocation: () => undefined
    })
    for (const extra of [{ preset: 'general' }, { role: 'spoofed' }])
      await expect(
        tools.callTool(
          'group_spawn_child',
          { config_ref: 'swe', name: 'x', ...extra },
          { route, runId: 'run' }
        )
      ).rejects.toThrow('Invalid group_spawn_child arguments.')
    expect(store.get(team)?.roster.members ?? []).toEqual([])
  })

  it('keeps the preset through stop, start, pause, resume, kill, user hold and removal', () => {
    const id = runtime.add(lead, { config: '@kt-biome/creatures/swe', name: 'Quill' }).creature_id
    runtime.setState(lead, 'Quill', 'stop')
    expect(stateOf(id)).toMatchObject({ state: 'stopped', preset: 'swe' })
    runtime.setState(lead, 'Quill', 'start')
    expect(stateOf(id)).toMatchObject({ state: 'live', preset: 'swe' })
    runtime.setState(lead, 'Quill', 'pause')
    expect(stateOf(id)).toMatchObject({ state: 'paused', preset: 'swe' })
    runtime.setState(lead, 'Quill', 'resume')
    expect(stateOf(id)).toMatchObject({ state: 'live', preset: 'swe' })
    runtime.setState(lead, 'Quill', 'kill')
    expect(stateOf(id)).toMatchObject({ state: 'stopped', killed: true, preset: 'swe' })
    runtime.setState(lead, 'Quill', 'start')
    runtime.userSetRunning(lead, 'Quill', false)
    expect(stateOf(id)).toMatchObject({ state: 'stopped', heldBy: 'user', preset: 'swe' })
    runtime.userSetRunning(lead, 'Quill', true)
    expect(stateOf(id)).toMatchObject({ state: 'live', preset: 'swe' })
    runtime.remove(lead, 'Quill')
    expect(stateOf(id)).toMatchObject({ state: 'removed', preset: 'swe' })
  })
})

describe('search_memory authority', () => {
  it('lets the lead search itself and every roster row, stopped and removed rows included', () => {
    const one = runtime.add(lead, { config: 'general', name: 'one' }).creature_id
    const two = runtime.add(lead, { config: 'general', name: 'two' }).creature_id
    const gone = runtime.add(lead, { config: 'general', name: 'gone' }).creature_id
    runtime.setState(lead, 'two', 'stop')
    runtime.remove(lead, 'gone')
    const result = runtime.memorySearchChoices(lead)
    expect(result).toEqual({
      ok: true,
      own: { id: 'lead-id', name: 'lead' },
      choices: [
        { id: 'lead-id', name: 'lead' },
        { id: one, name: 'one', state: 'live' },
        { id: two, name: 'two', state: 'stopped' },
        { id: gone, name: 'gone', state: 'removed' }
      ]
    })
    // A lone member sees only itself.
    expect(runtime.memorySearchChoices(member(one))).toEqual({
      ok: true,
      own: { id: one, name: 'one', state: 'live' },
      choices: [{ id: one, name: 'one', state: 'live' }]
    })
  })

  it('lets a member search itself and the members it spawned, never the lead or a sibling', () => {
    const one = runtime.add(lead, { config: 'general', name: 'one' }).creature_id
    runtime.add(lead, { config: 'general', name: 'sibling' })
    const kid = runtime.add(member(one), { config: 'general', name: 'kid' }).creature_id
    const grandkid = runtime.add(member(kid), { config: 'general', name: 'grandkid' }).creature_id
    const mine = runtime.memorySearchChoices(member(one))
    expect(mine.ok).toBe(true)
    if (!mine.ok) return
    expect(mine.choices.map((choice) => choice.name).sort()).toEqual(['grandkid', 'kid', 'one'])
    expect(mine.choices.map((choice) => choice.id).sort()).toEqual([grandkid, kid, one].sort())
    const kidView = runtime.memorySearchChoices(member(kid))
    expect(kidView.ok && kidView.choices.map((choice) => choice.name).sort()).toEqual([
      'grandkid',
      'kid'
    ])
  })

  it('gives no team and an ended team their own name only', () => {
    expect(runtime.memorySearchChoices(lead)).toEqual({ ok: false, reason: 'no-team' })
    const one = runtime.add(lead, { config: 'general', name: 'one' }).creature_id
    store.markEnded(team)
    expect(runtime.memorySearchChoices(lead)).toEqual({
      ok: false,
      reason: 'ended',
      own: { id: 'lead-id', name: 'lead' }
    })
    expect(runtime.memorySearchChoices(member(one))).toEqual({
      ok: false,
      reason: 'ended',
      own: { id: one, name: 'one', state: 'stopped' }
    })
    expect(runtime.memorySearchChoices(member('stranger'))).toEqual({
      ok: false,
      reason: 'no-team'
    })
  })
})

describe('members', () => {
  it('spawns a live member the lead can hand a first task, with its own model', () => {
    const result = runtime.add(lead, {
      config: '@kt-biome/creatures/swe',
      name: 'coder',
      llm: 'big-model',
      task: 'Fix the bug'
    })
    expect(result).toMatchObject({
      name: 'coder',
      graph_id: 'lead-id',
      task_delivered: true,
      llm: 'big-model',
      llm_source: 'explicit',
      channels: []
    })
    expect(stateOf(result.creature_id)).toMatchObject({
      state: 'live',
      profileId: 'p1',
      parent: 'lead-id'
    })
    expect(sent).toEqual([
      {
        route,
        storageScope: team.scope,
        conversationId: result.creature_id,
        type: 'team_message',
        source: 'lead',
        text: '[direct from lead] Fix the bug'
      }
    ])
  })

  it('gives a spawned swe and researcher their preset role text', () => {
    const engineer = runtime.add(lead, { config: 'swe', name: 'engineer' }).creature_id
    const scout = runtime.add(lead, {
      config: '@kt-biome/creatures/researcher',
      name: 'scout'
    }).creature_id
    const engineerRole = resolveAgentTeamPreset('swe')!.role
    const scoutRole = resolveAgentTeamPreset('researcher')!.role
    expect(stateOf(engineer)).toMatchObject({ role: engineerRole })
    expect(stateOf(scout)).toMatchObject({ role: scoutRole })
    const rows = runtime.status(lead).creatures as Array<{ creature_id: string; role?: string }>
    expect(rows.find((row) => row.creature_id === engineer)?.role).toBe(engineerRole)
    expect(rows.find((row) => row.creature_id === scout)?.role).toBe(scoutRole)
    expect(rows.find((row) => row.creature_id === team.lead)?.role).toBeUndefined()
  })

  it('refuses what it cannot do instead of half-doing it', () => {
    expect(() => runtime.add(lead, { config: './my.yaml' })).toThrow('no such creature')
    expect(() => runtime.add(lead, { config: 'general', pwd: 'C:/x' })).toThrow('pwd')
    expect(() => runtime.add(lead, { config: 'general', llm: 'nope' })).toThrow('big-model (p1)')
    expect(() => runtime.add(lead, { config: 'general', name: 'a b' })).toThrow('name must be')
    expect(() => runtime.add(lead, { config: 'general', name: 'root' })).toThrow('reserved')
    expect(store.get(team)).toBeUndefined()
    spawn('one')
    expect(() => spawn('one')).toThrow('already used')
  })

  it('names unnamed members apart and stops at the six the user agreed to', () => {
    const names = Array.from({ length: 6 }, () => runtime.add(lead, { config: 'general' }).name)
    expect(names).toEqual([
      'general',
      'general-2',
      'general-3',
      'general-4',
      'general-5',
      'general-6'
    ])
    expect(() => runtime.add(lead, { config: 'general' })).toThrow('population cap reached (6/6)')
    runtime.remove(lead, 'general-3')
    expect(runtime.add(lead, { config: 'general' }).name).toBe('general-3')
  })

  it('keeps working after many members came and went', () => {
    for (let n = 0; n < 60; n += 1) runtime.remove(lead, spawn(`m${n}`))
    expect(spawn('last')).toBeTruthy()
  })

  it('pause keeps the running turn and the messages; stop ends the turn and refuses messages', () => {
    const id = spawn('one')
    expect(runtime.setState(lead, 'one', 'pause')).toEqual({ paused: id })
    expect(abort).not.toHaveBeenCalled()
    expect(runtime.isDormant(team.scope, route, id)).toBe(true)
    runtime.send(lead, 'one', 'later')
    expect(take()).toEqual([[id, '[direct from lead] later']])
    expect(() => runtime.setState(lead, 'one', 'pause')).toThrow('already paused')
    expect(runtime.setState(lead, 'one', 'resume')).toEqual({ resumed: id })
    expect(runtime.isDormant(team.scope, route, id)).toBe(false)
    expect(() => runtime.setState(lead, 'one', 'resume')).toThrow('is not paused')
    expect(() => runtime.setState(lead, 'one', 'start')).toThrow('already running')
    expect(runtime.setState(lead, 'one', 'stop')).toEqual({ stopped: id })
    expect(abort).toHaveBeenCalledWith(id)
    expect(() => runtime.send(lead, 'one', 'hello')).toThrow('is not running')
    expect(runtime.setState(lead, 'one', 'start')).toEqual({ started: id })
    expect(runtime.setState(lead, 'one', 'kill')).toEqual({
      killed: id,
      hard_kill_supported: false
    })
    expect(runtime.status(lead).creatures[1]).toMatchObject({ status: 'stopped', killed: true })
    runtime.setState(lead, 'one', 'start')
    expect(runtime.status(lead).creatures[1]).toMatchObject({ status: 'idle', killed: false })
  })

  it('never lets the agent bring back a member the user stopped', () => {
    const id = spawn('one')
    expect(runtime.userSetRunning(lead, 'one', false)).toEqual({ memberId: id, changed: true })
    expect(() => runtime.setState(lead, 'one', 'start')).toThrow('only the user can bring it back')
    expect(runtime.userSetRunning(lead, 'one', true)).toEqual({ memberId: id, changed: true })
    // The agent stopped it first; the user's own stop then counts as the user's.
    runtime.setState(lead, 'one', 'stop')
    expect(runtime.userSetRunning(lead, 'one', false)).toEqual({ memberId: id, changed: false })
    expect(() => runtime.setState(lead, 'one', 'start')).toThrow('only the user can bring it back')
  })

  it('brings a member from an earlier version back to work', () => {
    store.importLegacy(team, {
      lead: { id: team.lead },
      members: [{ id: 'old', teamLeadId: team.lead, title: 'old', teamMemberName: 'old' }]
    })
    expect(stateOf('old')).toMatchObject({ state: 'stopped', heldBy: 'restart' })
    expect(runtime.setState(lead, 'old', 'start')).toEqual({ started: 'old' })
    expect(stateOf('old')).toMatchObject({ state: 'live' })
  })

  it('takes stored members in when the lead started the team before the import ran', () => {
    const id = spawn('one')
    const snapshot = {
      lead: { id: team.lead },
      members: [
        { id, teamLeadId: team.lead, title: 'one', teamMemberName: 'one' },
        { id: 'old', teamLeadId: team.lead, title: 'old', teamMemberName: 'old' }
      ]
    }
    store.importLegacy(team, snapshot)
    store.importLegacy(team, snapshot)
    expect(store.get(team)!.roster.members.map((row) => [row.name, row.state])).toEqual([
      ['one', 'live'],
      ['old', 'stopped']
    ])
  })

  it('removes a member with its wiring and its waiting messages', () => {
    const id = spawn('one')
    runtime.editChannel(lead, { action: 'create', channel: 'tasks' })
    runtime.editChannel(lead, {
      action: 'wire',
      channel: 'tasks',
      creature_id: 'one',
      direction: 'listen'
    })
    runtime.editWire(lead, { action: 'add', from: 'one', to: 'lead' })
    expect(runtime.remove(lead, 'one')).toMatchObject({ removed: id })
    expect(abort).toHaveBeenCalledWith(id)
    expect(discard).toHaveBeenCalledWith({ route, storageScope: team.scope, conversationId: id })
    const status = runtime.status(lead)
    expect(status.creatures).toHaveLength(1)
    expect(status.channels[0].listeners).toEqual([])
    expect(status.output_edges).toEqual([])
    expect(runtime.isDormant(team.scope, route, id)).toBe(true)
  })
})

describe('messages', () => {
  it('lets a member report to the lead but not command other members', () => {
    const one = spawn('one')
    const two = spawn('two')
    runtime.send(member(one), 'lead', 'done')
    expect(take()).toEqual([['lead-id', '[direct from one] done']])
    expect(() => runtime.send(member(one), 'two', 'hi')).toThrow("'two' is none of these")
    expect(() => runtime.send(member(one), 'one', 'hi')).toThrow('yourself')
    expect(() => runtime.setState(member(one), two, 'stop')).toThrow("'two' is not one of them")
    expect(() => runtime.setState(member(one), one, 'stop')).toThrow('not one of them')
    expect(() => runtime.setState(member(one), 'lead', 'stop')).toThrow('cannot stop the lead')
    expect(() => runtime.remove(member(one), two)).toThrow('you can only remove creatures')
    expect(() => runtime.editWire(member(one), { action: 'add', from: one, to: 'lead' })).toThrow(
      'Only the lead'
    )
    expect(() => runtime.add(member('stranger'), { config: 'general' })).toThrow(
      'is not in this team'
    )
  })

  it('says so when the user stopped the conversation that should read it', () => {
    const one = spawn('one')
    held.add(one)
    expect(runtime.send(lead, 'one', 'hi').note).toContain('The user stopped')
  })

  it('broadcasts to every wired listener except the sender, and only from a wired sender', () => {
    const [one, two, three] = ['one', 'two', 'three'].map((name) => spawn(name))
    runtime.editChannel(lead, { action: 'create', channel: 'tasks', description: 'work' })
    const wire = (creature_id: string, direction: 'send' | 'listen') =>
      runtime.editChannel(lead, { action: 'wire', channel: 'tasks', creature_id, direction })
    wire('one', 'send')
    wire('one', 'listen')
    wire('two', 'listen')
    wire('three', 'listen')
    runtime.setState(lead, 'three', 'stop')
    const result = runtime.sendChannel(member(one), { channel: 'tasks', message: 'go' })
    expect(result.message_id).toMatch(/^msg_[0-9a-f]{12}$/)
    expect(take()).toEqual([[two, "[Channel 'tasks' from one]: go"]])
    expect(() => runtime.sendChannel(member(two), { channel: 'tasks', message: 'x' })).toThrow(
      'not wired as sender'
    )
    expect(() => runtime.sendChannel(lead, { channel: 'none', message: 'x' })).toThrow(
      'does not exist'
    )
    expect(three).toBeTruthy()
    expect(runtime.status(lead, { include_history: true }).channels[0]).toMatchObject({
      name: 'tasks',
      description: 'work',
      senders: [one],
      history: [{ sender: 'one', content: 'go' }]
    })
  })

  it('watches a channel with its own prompt and filter, and unwatches only its own', () => {
    const [one, two] = ['one', 'two'].map((name) => spawn(name))
    runtime.editChannel(lead, { action: 'create', channel: 'news' })
    for (const creature_id of ['one', 'two'])
      runtime.editChannel(lead, {
        action: 'wire',
        channel: 'news',
        creature_id,
        direction: 'send'
      })
    const { trigger_id } = runtime.watch(lead, {
      channel_name: 'news',
      prompt: 'From {sender}: {content} {unknown}',
      filter_sender: 'one'
    })
    runtime.sendChannel(member(two), { channel: 'news', message: 'ignored' })
    runtime.sendChannel(member(one), { channel: 'news', message: '{sender} is literal' })
    // Values are filled in once: a message cannot smuggle in another placeholder.
    expect(take()).toEqual([['lead-id', 'From one: {sender} is literal ']])
    expect(runtime.unwatch(member(one), trigger_id)).toBe(false)
    expect(runtime.unwatch(lead, trigger_id)).toBe(true)
    runtime.sendChannel(member(one), { channel: 'news', message: 'again' })
    expect(sent).toEqual([])
  })

  it('sends a finished turn along its output wires', () => {
    const [one, two] = ['one', 'two'].map((name) => spawn(name))
    const edge = runtime.editWire(lead, { action: 'add', from: 'one', to: 'lead' }) as {
      edge_id: string
    }
    runtime.editWire(lead, { action: 'add', from: 'one', to: 'two', with_content: false })
    runtime.editWire(lead, {
      action: 'add',
      from: 'two',
      to: 'lead',
      prompt: '{{ source }} says {{content}}',
      prompt_format: 'jinja'
    })
    runtime.turnEnded(member(one), 'the result', 'user_input')
    expect(take()).toEqual([
      ['lead-id', '[output-wire from one] the result'],
      [two, '[output-wire from one] (turn-end signal, no content)']
    ])
    runtime.turnEnded(member(two), 'hello', 'team_message')
    expect(take()).toEqual([['lead-id', 'two says hello']])
    const unwire = (from?: string) =>
      runtime.editWire(lead, { action: 'remove', edge_id: edge.edge_id, ...(from ? { from } : {}) })
    expect(unwire('two')).toMatchObject({ removed: false })
    expect(unwire('one')).toMatchObject({ removed: true, from: one })
    expect(unwire()).toMatchObject({ removed: false })
    runtime.setState(lead, 'two', 'stop')
    runtime.turnEnded(member(one), 'again', 'user_input')
    expect(sent).toEqual([])
    expect(() => runtime.editWire(lead, { action: 'add', from: 'one', to: 'one' })).toThrow(
      'allow_self_trigger'
    )
    expect(() =>
      runtime.editWire(lead, {
        action: 'add',
        from: 'one',
        to: 'lead',
        prompt: '{% if x %}',
        prompt_format: 'jinja'
      })
    ).toThrow('not blocks or filters')
  })

  it('shortens a turn that is longer than one message can carry', () => {
    const one = spawn('one')
    runtime.editWire(lead, { action: 'add', from: 'one', to: 'lead' })
    runtime.turnEnded(member(one), 'x'.repeat(50_000), 'user_input')
    expect(sent[0].text).toHaveLength(32_000)
    expect(sent[0].text.endsWith('…[truncated]')).toBe(true)
  })

  it('stops a team that only talks to itself until the user speaks again', () => {
    const one = spawn('one')
    for (let n = 0; n < TEAM_AUTOMATIC_DELIVERIES; n += 1) runtime.send(member(one), 'lead', 'ping')
    expect(() => runtime.send(member(one), 'lead', 'ping')).toThrow('wait for the user')
    runtime.userTurn(lead)
    expect(runtime.send(member(one), 'lead', 'ping').delivered).toBe(true)
  })
})

describe('a team built by a member', () => {
  const child = (parent: string, name: string, more = {}) =>
    runtime.add(member(parent), { config: 'general', name, ...more }).creature_id

  it('reports to its parent, and its parent runs and retires it', () => {
    const one = spawn('one')
    const two = spawn('two')
    const kid = child(one, 'kid', { task: 'Dig' })
    const grandkid = child(kid, 'grandkid')
    expect(stateOf(kid)).toMatchObject({ parent: one, state: 'live' })
    expect(take()).toEqual([[kid, '[direct from one] Dig']])
    runtime.send(member(kid), 'one', 'found it')
    runtime.send(member(one), 'grandkid', 'hello')
    expect(take()).toEqual([
      [one, '[direct from kid] found it'],
      [grandkid, '[direct from one] hello']
    ])
    expect(() => runtime.send(member(grandkid), 'one', 'hi')).toThrow('none of these')
    expect(() => runtime.setState(member(two), 'kid', 'stop')).toThrow('not one of them')
    expect(runtime.setState(member(one), 'grandkid', 'stop')).toEqual({ stopped: grandkid })
    expect(runtime.setState(member(one), 'grandkid', 'start')).toEqual({ started: grandkid })
    expect(() => runtime.setState(member(one), 'kid', 'pause')).toThrow('Only the lead')
    expect(() => runtime.remove(member(one), 'kid')).toThrow('still has children (grandkid)')
    runtime.remove(member(one), 'grandkid')
    expect(runtime.remove(member(one), 'kid')).toMatchObject({ removed: kid })
    expect(runtime.status(lead).creatures.map((row) => [row.name, row.parent_id])).toEqual([
      ['lead', null],
      ['one', 'lead-id'],
      ['two', 'lead-id']
    ])
  })

  it('counts for the same six places, and the lead may remove anyone', () => {
    const one = spawn('one')
    const kid = child(one, 'kid')
    child(kid, 'grandkid')
    for (const name of ['a', 'b', 'c']) spawn(name)
    expect(() => child(one, 'seventh')).toThrow('population cap reached (6/6)')
    runtime.remove(lead, 'kid')
    // Who added it is gone: it belongs to the lead only.
    expect(() => runtime.setState(member(one), 'grandkid', 'stop')).toThrow('not one of them')
    expect(runtime.setState(lead, 'grandkid', 'stop')).toBeTruthy()
  })

  it('shares channels of its own, never those of outsiders it is not on', () => {
    const one = spawn('one')
    const two = spawn('two')
    const kid = child(one, 'kid')
    const wire = (caller: TeamCaller, channel: string, creature_ids: string[]) =>
      runtime.editChannel(caller, { action: 'wire', channel, creature_ids, direction: 'both' })
    runtime.editChannel(lead, { action: 'create', channel: 'hall' })
    wire(lead, 'hall', ['two'])
    expect(() => wire(member(one), 'hall', ['kid'])).toThrow('belongs to two, who are not on')
    expect(() => child(one, 'late', { channels: ['hall'] })).toThrow('belongs to two')
    expect(() => child(one, 'late', { channels: ['nowhere'] })).toThrow('does not exist')
    expect(store.get(team)!.roster.members.map((row) => row.name)).toEqual(['one', 'two', 'kid'])

    runtime.editChannel(member(one), { action: 'create', channel: 'den' })
    expect(() => wire(member(one), 'den', ['kid', 'two'])).toThrow('not two')
    expect(wire(member(one), 'den', ['one', 'kid'])).toEqual({
      wired: 'den',
      edges: [
        { creature_id: one, direction: 'send' },
        { creature_id: one, direction: 'listen' },
        { creature_id: kid, direction: 'send' },
        { creature_id: kid, direction: 'listen' }
      ],
      caller_graph_id: 'lead-id'
    })
    const late = runtime.add(member(one), {
      config: 'general',
      name: 'late',
      channels: ['den', 'den'],
      task: 'Join in'
    })
    expect(late.channels).toEqual(['den'])
    take()
    runtime.sendChannel(member(late.creature_id), { channel: 'den', message: 'here' })
    expect(take()).toEqual([
      [one, "[Channel 'den' from late]: here"],
      [kid, "[Channel 'den' from late]: here"]
    ])
    expect(() => runtime.editChannel(member(two), { action: 'delete', channel: 'den' })).toThrow(
      'one, kid, late use it and are not on your team'
    )
    // On the hall itself, it may bring its team along.
    wire(lead, 'hall', ['one'])
    expect(wire(member(one), 'hall', ['kid'])).toMatchObject({ wired: 'hall' })
    expect(() => runtime.editChannel(member(one), { action: 'delete', channel: 'hall' })).toThrow(
      'two use it'
    )
    expect(runtime.editChannel(member(one), { action: 'delete', channel: 'den' })).toMatchObject({
      deleted: 'den'
    })
  })
})

describe('what a creature reads about its group', () => {
  it('is nothing without a team, and the live wiring with one', () => {
    expect(runtime.section(lead)).toBe('')
    const one = spawn('one')
    const kid = runtime.add(member(one), { config: 'general', name: 'kid' }).creature_id
    runtime.editChannel(lead, { action: 'create', channel: 'tasks', description: 'what to do' })
    runtime.editChannel(lead, {
      action: 'wire',
      channel: 'tasks',
      creature_id: 'one',
      direction: 'both'
    })
    runtime.editWire(lead, { action: 'add', from: 'one', to: 'lead' })
    const own = runtime.section(member(one))
    expect(own).toContain('You are `one`, added by `lead`; the lead is `lead`.')
    expect(own).toContain('Listening to: `tasks` (what to do)')
    expect(own).toContain('Sending to (use send_channel): `tasks` (what to do)')
    expect(own).toContain('Output wires from you to: `lead`.')
    expect(own).toContain('Members you added, or that they added: `kid`')
    expect(runtime.section(member(kid))).toContain('You are `kid`, added by `one`')
    expect(runtime.section(lead)).toContain('You are `lead`, the lead.')
    expect(runtime.section(lead)).toContain('Output wires to you from: `one`')
    expect(runtime.section(lead)).toContain('holds 2 of at most 6')
    expect(runtime.section(member('stranger'))).toBe('')
    runtime.remove(lead, 'one')
    expect(runtime.section(member(one))).toBe('')
  })

  it('never fails the turn when the team cannot be read', () => {
    vi.spyOn(store, 'get').mockImplementation(() => {
      throw new Error('synthetic store failure')
    })
    expect(runtime.section(lead)).toBe('')
  })
})

describe('the tools of one request', () => {
  const tools = (caller: TeamCaller, readOnly = false) =>
    createAgentTeamTools({
      runtime,
      caller,
      lease: { assertLive: () => undefined },
      assertInvocation: () => undefined,
      readOnly
    })
  const call = async (caller: TeamCaller, name: string, args: Record<string, unknown>) =>
    JSON.parse((await tools(caller).callTool(name, args, { route, runId: 'run' })).content)

  it('runs the whole quick start through the tool surface', async () => {
    const status = await call(lead, 'group_status', {})
    expect(status.spawnable.map((row: { name: string }) => row.name)).toContain('general')
    const child = await call(lead, 'group_spawn_child', {
      config_ref: status.spawnable[0].ref,
      task: 'Look into it',
      name: 'helper'
    })
    expect(child.task_delivered).toBe(true)
    await call(lead, 'group_wire', { action: 'add', from: 'helper', to: 'lead' })
    await call(member(child.creature_id), 'group_send', { to: 'lead', message: 'done' })
    expect(take()).toEqual([
      [child.creature_id, '[direct from lead] Look into it'],
      ['lead-id', '[direct from helper] done']
    ])
    busy.add(child.creature_id)
    expect((await call(lead, 'group_status', {})).creatures[1].status).toBe('busy')
  })

  it('refuses unknown arguments, tools of the other role and another thread', async () => {
    const one = spawn('one')
    await expect(call(lead, 'group_send', { to: 'one', message: 'x', as: 'user' })).rejects.toThrow(
      'Invalid group_send arguments.'
    )
    expect(
      tools(member(one))
        .listTools()
        .map((tool) => tool.name)
    ).toEqual([
      'group_spawn_child',
      'group_remove_node',
      'group_start_node',
      'group_stop_node',
      'group_channel',
      'group_send',
      'send_channel',
      'watch_channel'
    ])
    for (const name of ['group_status', 'group_kill_node', 'group_wire'])
      await expect(call(member(one), name, {})).rejects.toThrow('unavailable')
    expect(
      (await call(member(one), 'group_spawn_child', { config_ref: 'general', name: 'kid' })).name
    ).toBe('kid')
    await expect(
      tools(lead).callTool(
        'group_status',
        {},
        { route: { ...route, threadId: 'other' }, runId: 'run' }
      )
    ).rejects.toThrow('outside this Agent conversation')
    expect(
      tools(lead, true)
        .listTools()
        .map((tool) => tool.name)
    ).toEqual(['group_status'])
  })
})

it('takes the caller from the request, never from a mismatched member field', () => {
  const base = { messages: [], route, conversationId: 'one' }
  expect(teamCallerOf(base)).toEqual({
    team: { scope: team.scope, thread: 'pane', lead: 'one' },
    route,
    self: 'one'
  })
  expect(teamCallerOf({ ...base, teamMember: { ...team, member: 'one' } })).toEqual(member('one'))
  expect(teamCallerOf({ ...base, teamMember: { ...team, member: 'two' } })).toBeUndefined()
  expect(
    teamCallerOf({ ...base, teamMember: { ...team, thread: 'other', member: 'one' } })
  ).toBeUndefined()
  expect(teamCallerOf({ ...base, conversationId: undefined })).toBeUndefined()
})

describe('leadsLiveTeam', () => {
  it('is true only for a lead whose roster exists, is not ended and has a member row not removed', () => {
    expect(runtime.leadsLiveTeam(lead)).toBe(false) // no roster yet
    const one = spawn('one')
    expect(runtime.leadsLiveTeam(lead)).toBe(true)
    expect(runtime.leadsLiveTeam(member(one))).toBe(false) // a member leads no team here
    runtime.setState(lead, one, 'stop')
    expect(runtime.leadsLiveTeam(lead)).toBe(true) // a stopped member row still counts
    runtime.remove(lead, one)
    expect(runtime.leadsLiveTeam(lead)).toBe(false) // only a removed row
    spawn('two')
    expect(runtime.leadsLiveTeam(lead)).toBe(true)
    store.markEnded(team)
    expect(runtime.leadsLiveTeam(lead)).toBe(false) // an ended roster
  })

  it('counts an unreadable roster (team store not ready) as no live team', () => {
    const unreadable = new AgentTeamRuntime({
      store: () => {
        throw new Error('Team runtime is not ready.')
      },
      inbox: {
        enqueue: () => ({ id: 'event' }),
        discardSession: () => undefined,
        isSessionHeld: () => false
      },
      isBusy: () => false,
      abort: () => undefined,
      profiles: () => [],
      assertActive: () => undefined
    } as never)
    expect(unreadable.leadsLiveTeam(lead)).toBe(false)
  })
})
