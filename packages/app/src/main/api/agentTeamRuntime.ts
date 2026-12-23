/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/terrarium/tools/channel.py` and
 * `src/kohakuterrarium/prompt/framework_hints.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: several message and hint
 * texts. Modified for MagicPot.
 */
import { randomUUID } from 'node:crypto'
import { canvasThreadStorageScopeOfRoute, type AgentRouteLike } from '@shared/agent'
import {
  AGENT_TEAM_LEAD_NAME,
  AGENT_TEAM_LEAD_NAMES,
  AGENT_TEAM_MAX_CHANNELS,
  AGENT_TEAM_MAX_MEMBERS,
  AGENT_TEAM_MAX_WATCHES,
  AGENT_TEAM_MAX_WIRES,
  AGENT_TEAM_PROMPT_CHARACTERS,
  isAgentTeamChannelName,
  isAgentTeamMemberName,
  type AgentTeamChannel,
  type AgentTeamMember,
  type AgentTeamMemberState,
  type AgentTeamRoster
} from '@shared/api/agentTeam'
import { AGENT_THREAD_INBOX_LIMITS } from '@shared/api/agentThreadInbox'
import type { LLMChatReq, LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import type { AgentThreadEventInput } from './agentThreadInbox'
import { AGENT_TEAM_PRESETS, agentTeamPresetRef, resolveAgentTeamPreset } from './agentTeamPresets'
import type { AgentTeamStore } from './agentTeamStore'

/**
 * KohakuTerrarium has no limit here. MagicPot counts the messages a team sends itself since the
 * user last spoke, so two members answering each other cannot spend without end.
 */
export const TEAM_AUTOMATIC_DELIVERIES = 200
const TEXT_LIMIT = AGENT_THREAD_INBOX_LIMITS.teamTextCharacters
const CUT = '\n…[truncated]'
const HISTORY_PER_CHANNEL = 50
const HISTORY_CHANNELS = 256
/** Removed members keep their row (names of past senders), up to this many. */
const REMOVED_ROWS = 24

/** Who is acting: one conversation of one team. Built from an admitted request, never from tool arguments. */
export type TeamCaller = Readonly<{
  team: LLMTeamIdentity
  route: AgentRouteLike
  /** The caller's conversation: the lead's, or a member's. */
  self: string
}>
type SessionRef = Pick<AgentThreadEventInput, 'route' | 'storageScope' | 'conversationId'>
type ChannelMessage = {
  message_id: string
  sender: string
  content: string
  timestamp: number
  reply_to?: string
  metadata?: Record<string, unknown>
}
export type TeamProfile = { id: string; name: string }
/** search_memory: whom one caller may search, resolved from the roster; never from tool arguments. */
export type TeamMemoryChoice = { id: string; name: string; state?: AgentTeamMemberState }
export type TeamMemorySearch =
  | { ok: true; own: TeamMemoryChoice; choices: TeamMemoryChoice[] }
  | { ok: false; reason: 'no-team' | 'ended'; own?: TeamMemoryChoice }
export type AgentTeamRuntimeDeps = Readonly<{
  store: () => AgentTeamStore
  inbox: {
    enqueue(input: AgentThreadEventInput): { id: string }
    discardSession(session: SessionRef): void
    isSessionHeld(session: SessionRef): boolean
  }
  /** The conversation has a running turn. */
  isBusy(conversationId: string): boolean
  /** Ends the conversation's running turn, if any. */
  abort(conversationId: string): void
  /** The chat models the user has set up. */
  profiles(): readonly TeamProfile[]
  /** Throws when the team was ended for good. */
  assertActive(team: LLMTeamIdentity): void
}>
export type TeamVerb = 'start' | 'stop' | 'pause' | 'resume' | 'kill'
const DONE: Record<TeamVerb, string> = {
  start: 'started',
  stop: 'stopped',
  pause: 'paused',
  resume: 'resumed',
  kill: 'killed'
}

/** The caller of an admitted request: undefined for anything that is not a canvas thread conversation. */
export function teamCallerOf(req: LLMChatReq): TeamCaller | undefined {
  const { route, conversationId } = req
  if (
    !conversationId ||
    !route?.threadId ||
    route.channel !== 'canvas' ||
    route.scopeType !== 'thread'
  )
    return undefined
  const { teamMember } = req
  if (teamMember) {
    const { scope, thread, lead, member } = teamMember
    if (member !== conversationId || member === lead || thread !== route.threadId) return undefined
    return { team: { scope, thread, lead }, route, self: conversationId }
  }
  const scope = canvasThreadStorageScopeOfRoute(route)
  if (!scope) return undefined
  return {
    team: { scope, thread: route.threadId, lead: conversationId },
    route,
    self: conversationId
  }
}

const shortId = (prefix: string): string =>
  `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{([A-Za-z_]\w*)\}/g, (_all, name: string) =>
    Object.hasOwn(values, name) ? values[name] : ''
  )
/** `{{ name }}` becomes `{name}`; blocks and filters are refused, never half-run. */
function jinjaToSimple(template: string): string {
  const converted = template.replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, '{$1}')
  if (/\{\{|\}\}|\{%|\{#/.test(converted))
    throw new Error('prompt_format "jinja" supports {{ variable }} only, not blocks or filters.')
  return converted
}
/** Paused members keep receiving (KohakuTerrarium's warm pause); stopped and removed ones do not. */
const receives = (member: AgentTeamMember): boolean =>
  member.state === 'live' || member.state === 'paused'

/**
 * The running side of a team: KohakuTerrarium's group tools on MagicPot's roster and event inbox.
 * The lead is the one privileged creature; a member may build and retire a team of its own, and
 * acts on that team only. Every delivery is a team_message event: it wakes the
 * receiving conversation for a turn, and it never carries the user's authority.
 */
export class AgentTeamRuntime {
  private readonly automatic = new Map<string, number>()
  private readonly history = new Map<string, ChannelMessage[]>()

  constructor(private readonly deps: AgentTeamRuntimeDeps) {}

  private key(team: LLMTeamIdentity): string {
    return JSON.stringify([team.scope, team.thread, team.lead])
  }

  private session(caller: TeamCaller, conversationId: string): SessionRef {
    return { route: caller.route, storageScope: caller.team.scope, conversationId }
  }

  roster(team: LLMTeamIdentity): AgentTeamRoster | undefined {
    return this.deps.store().get(team)?.roster
  }

  isLead(caller: TeamCaller): boolean {
    return caller.self === caller.team.lead
  }

  /**
   * Whether this caller leads a live team: its roster exists, has not ended and still holds at
   * least one member row whose state is not `removed`. Read-only. A roster that cannot be read
   * (the team store is not ready) counts as no live team, because no member can run then.
   */
  leadsLiveTeam(caller: TeamCaller): boolean {
    if (!this.isLead(caller)) return false
    let roster: AgentTeamRoster | undefined
    try {
      roster = this.roster(caller.team)
    } catch {
      return false
    }
    return Boolean(
      roster && !roster.ended && roster.members.some((member) => member.state !== 'removed')
    )
  }

  /**
   * search_memory: the conversations a caller may search, by name. The lead may search itself and
   * every member row of its roster (any state, removed rows included while they still exist); a
   * member may search itself and the members it spawned, directly or through them (teamOf) — never
   * the lead and never a sibling. Ends at the roster: no conversation outside this team is reachable.
   */
  memorySearchChoices(caller: TeamCaller): TeamMemorySearch {
    const roster = this.roster(caller.team)
    if (!roster) return { ok: false, reason: 'no-team' }
    const own: TeamMemoryChoice | undefined = this.isLead(caller)
      ? { id: caller.self, name: AGENT_TEAM_LEAD_NAME }
      : (() => {
          const row = roster.members.find((member) => member.id === caller.self)
          return row ? { id: row.id, name: row.name, state: row.state } : undefined
        })()
    if (!own) return { ok: false, reason: 'no-team' }
    if (roster.ended) return { ok: false, reason: 'ended', own }
    if (this.isLead(caller)) {
      const members = roster.members
        .filter((row) => row.id !== caller.self)
        .map((row) => ({ id: row.id, name: row.name, state: row.state }))
      return { ok: true, own, choices: [own, ...members] }
    }
    const mine = this.teamOf(roster, caller.self)
    const members = roster.members
      .filter((row) => mine.has(row.id))
      .map((row) => ({ id: row.id, name: row.name, state: row.state }))
    return { ok: true, own, choices: [own, ...members] }
  }

  /** The user spoke in this team: its members may exchange messages again. */
  userTurn(caller: TeamCaller): void {
    this.automatic.delete(this.key(caller.team))
  }

  /** A team member of this pane that may not run now: its events wait. */
  isDormant(storageScope: string, route: AgentRouteLike, conversationId: string): boolean {
    if (!route.threadId) return false
    for (const { roster } of this.deps.store().listPane(storageScope, route.threadId)) {
      const member = roster.members.find((row) => row.id === conversationId)
      if (member) return roster.ended || member.state !== 'live'
    }
    return false
  }

  private live(caller: TeamCaller): AgentTeamRoster {
    this.deps.assertActive(caller.team)
    const roster = this.roster(caller.team)
    if (!roster) throw new Error('There is no team in this conversation yet.')
    if (roster.ended) throw new Error('Team has ended.')
    if (
      !this.isLead(caller) &&
      !roster.members.some((row) => row.id === caller.self && row.state !== 'removed')
    )
      throw new Error('This conversation is not in this team.')
    return roster
  }

  /** The roster to add to: the lead's is created on first use, a member's is the one it is in. */
  private own(caller: TeamCaller): AgentTeamRoster {
    if (!this.isLead(caller)) return this.live(caller)
    this.deps.assertActive(caller.team)
    const { roster } = this.deps.store().ensure(caller.team)
    if (roster.ended) throw new Error('Team has ended.')
    return roster
  }

  private requireLead(caller: TeamCaller): void {
    if (!this.isLead(caller)) throw new Error('Only the lead can do this.')
  }

  /** Everyone `self` added, directly or through one of them. Whoever left is no link any more. */
  private teamOf(roster: AgentTeamRoster, self: string): Set<string> {
    const team = new Set<string>()
    for (let size = -1; size !== team.size; ) {
      size = team.size
      for (const { id, parent, state } of roster.members)
        if (state !== 'removed' && parent && id !== self && (parent === self || team.has(parent)))
          team.add(id)
    }
    return team
  }

  /** The lead acts on the whole group, a member only on the team it built itself. */
  private requireMine(caller: TeamCaller, roster: AgentTeamRoster, id: string, verb: string): void {
    if (this.isLead(caller) || this.teamOf(roster, caller.self).has(id)) return
    throw new Error(
      `you can only ${verb} creatures you spawned, or that they spawned; '${this.nameOf(roster, id)}' is not one of them`
    )
  }

  /** Names of those on a channel a member has no say over. Nobody is out of the lead's reach. */
  private outsidersOn(caller: TeamCaller, roster: AgentTeamRoster, channel: AgentTeamChannel) {
    if (this.isLead(caller)) return []
    const mine = this.teamOf(roster, caller.self).add(caller.self)
    const users = new Set([...(channel.listeners ?? []), ...(channel.senders ?? [])])
    return [...users].filter((id) => !mine.has(id)).map((id) => this.nameOf(roster, id))
  }

  /** A member puts its team on a channel it is on itself, or that only its team uses. */
  private requireTeamChannel(
    caller: TeamCaller,
    roster: AgentTeamRoster,
    channel: AgentTeamChannel
  ): void {
    if ([...(channel.listeners ?? []), ...(channel.senders ?? [])].includes(caller.self)) return
    const outsiders = this.outsidersOn(caller, roster, channel)
    if (outsiders.length)
      throw new Error(
        `channel '${channel.name}' belongs to ${outsiders.join(', ')}, who are not on your team, and you are not on it; create a channel for your team`
      )
  }

  private nameOf(roster: AgentTeamRoster, id: string): string {
    if (id === roster.team.lead) return AGENT_TEAM_LEAD_NAME
    return roster.members.find((member) => member.id === id)?.name ?? id
  }

  /** A conversation id or a name; members that left the team are not found. */
  private resolve(roster: AgentTeamRoster, reference: string | undefined): string {
    const ref = reference?.trim()
    if (!ref) throw new Error('creature_id is required')
    if (ref === roster.team.lead || AGENT_TEAM_LEAD_NAMES.includes(ref)) return roster.team.lead
    const present = roster.members.filter((member) => member.state !== 'removed')
    const member = present.find((row) => row.id === ref) ?? present.find((row) => row.name === ref)
    if (!member)
      throw new Error(
        `creature ${JSON.stringify(ref)} is not in your group. Members: ${present.map((row) => row.name).join(', ') || 'none'}`
      )
    return member.id
  }

  private deliver(caller: TeamCaller, to: string, source: string, text: string): void {
    const key = this.key(caller.team)
    const sent = this.automatic.get(key) ?? 0
    if (sent >= TEAM_AUTOMATIC_DELIVERIES)
      throw new Error(
        `This team has sent ${TEAM_AUTOMATIC_DELIVERIES} messages since the user last spoke. Report what is done and wait for the user.`
      )
    this.deps.inbox.enqueue({
      ...this.session(caller, to),
      type: 'team_message',
      source,
      text: text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT - CUT.length) + CUT : text
    })
    this.automatic.set(key, sent + 1)
  }

  private heldByUser(caller: TeamCaller, conversationId: string): boolean {
    try {
      return this.deps.inbox.isSessionHeld(this.session(caller, conversationId))
    } catch {
      return false
    }
  }

  send(caller: TeamCaller, to: string, message: string) {
    const roster = this.live(caller)
    if (!message.trim()) throw new Error('message is required')
    const target = this.resolve(roster, to)
    if (target === caller.self) throw new Error('cannot send to yourself')
    const parent = roster.members.find((row) => row.id === caller.self)?.parent
    if (
      !this.isLead(caller) &&
      target !== roster.team.lead &&
      target !== parent &&
      !this.teamOf(roster, caller.self).has(target)
    )
      throw new Error(
        `you can only group_send to the lead, to the creature that spawned you and to creatures you spawned; '${this.nameOf(roster, target)}' is none of these. Use a channel you are wired to instead.`
      )
    const member = roster.members.find((row) => row.id === target)
    if (member && !receives(member))
      throw new Error(`creature '${member.name}' is not running; start it with group_start_node`)
    const from = this.nameOf(roster, caller.self)
    this.deliver(caller, target, from, `[direct from ${from}] ${message}`)
    return {
      delivered: true,
      to: target,
      message_id: shortId('direct'),
      ...(this.heldByUser(caller, target)
        ? {
            note: 'The user stopped this conversation. It reads the message once the user resumes it.'
          }
        : {})
    }
  }

  private channel(roster: AgentTeamRoster, name: string): AgentTeamChannel {
    const channel = roster.channels.find((row) => row.name === name)
    if (!channel)
      throw new Error(
        `channel '${name}' does not exist in your group; no channel was created. Available: ${roster.channels.map((row) => row.name).join(', ') || 'none'}. Create it first with group_channel(action "create"), or message one creature directly with group_send.`
      )
    return channel
  }

  sendChannel(
    caller: TeamCaller,
    input: {
      channel: string
      message: string
      metadata?: Record<string, unknown>
      reply_to?: string
    }
  ) {
    const roster = this.live(caller)
    const channel = this.channel(roster, input.channel)
    if (!input.message.trim()) throw new Error('message is required')
    if (!channel.senders?.includes(caller.self)) {
      const sends = roster.channels.filter((row) => row.senders?.includes(caller.self))
      throw new Error(
        `you are not wired as sender on '${channel.name}'; your outgoing channels: ${sends.map((row) => row.name).join(', ') || 'none'}. ${this.isLead(caller) ? 'Wire yourself' : 'Ask the lead to wire you'} with group_channel(action "wire", direction "send", creature_id "${this.nameOf(roster, caller.self)}").`
      )
    }
    const sender = this.nameOf(roster, caller.self)
    const id = shortId('msg')
    const missed: string[] = []
    const wake = (target: string, text: string) => {
      const member = roster.members.find((row) => row.id === target)
      // A channel is a broadcast: whoever is not running simply does not hear it.
      if (member && !receives(member)) return
      try {
        this.deliver(caller, target, sender, text)
      } catch (error) {
        missed.push(`${this.nameOf(roster, target)}: ${reason(error)}`)
      }
    }
    for (const listener of channel.listeners ?? [])
      if (listener !== caller.self)
        wake(listener, `[Channel '${channel.name}' from ${sender}]: ${input.message}`)
    for (const watch of channel.watches ?? []) {
      if (watch.member === caller.self) continue
      if (watch.filterSender && watch.filterSender !== caller.self) continue
      wake(
        watch.member,
        fill(watch.prompt ?? "[Channel '{channel}' from {sender}]: {content}", {
          channel: channel.name,
          sender,
          content: input.message,
          message_id: id,
          reply_to: input.reply_to ?? ''
        })
      )
    }
    this.remember(caller.team, channel.name, {
      message_id: id,
      sender,
      content: input.message,
      timestamp: Date.now(),
      ...(input.reply_to ? { reply_to: input.reply_to } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {})
    })
    return {
      channel: channel.name,
      message_id: id,
      caller_graph_id: caller.team.lead,
      ...(missed.length ? { not_delivered: missed } : {})
    }
  }

  private historyKey(team: LLMTeamIdentity, channel: string): string {
    return JSON.stringify([this.key(team), channel])
  }

  private remember(team: LLMTeamIdentity, channel: string, message: ChannelMessage): void {
    const key = this.historyKey(team, channel)
    const messages = [...(this.history.get(key) ?? []), message].slice(-HISTORY_PER_CHANNEL)
    this.history.delete(key)
    this.history.set(key, messages)
    if (this.history.size > HISTORY_CHANNELS)
      this.history.delete(this.history.keys().next().value as string)
  }

  private profile(selector: string | undefined): TeamProfile | undefined {
    const wanted = selector?.trim()
    if (!wanted) return undefined
    const profiles = this.deps.profiles()
    const byId = profiles.find((row) => row.id === wanted)
    if (byId) return byId
    const byName = profiles.filter((row) => row.name === wanted)
    if (byName.length === 1) return byName[0]
    throw new Error(
      `llm ${JSON.stringify(wanted)} ${byName.length ? 'matches several models; use its id' : 'is not a configured chat model'}. Available: ${profiles.map((row) => `${row.name} (${row.id})`).join(', ') || 'none'}`
    )
  }

  /** group_add_node, group_spawn_child and the user's /spawn. A member's children are its own team. */
  add(
    caller: TeamCaller,
    input: {
      config: string
      name?: string
      llm?: string
      pwd?: string
      task?: string
      channels?: string[]
    }
  ) {
    if (input.pwd?.trim())
      throw new Error(
        'pwd is not supported here: every member works in this conversation’s workspace. Name the folder in the task instead.'
      )
    const preset = resolveAgentTeamPreset(input.config.trim())
    if (!preset)
      throw new Error(
        `failed to spawn creature from ${JSON.stringify(input.config)}: no such creature. Available: ${AGENT_TEAM_PRESETS.map(agentTeamPresetRef).join(', ')}`
      )
    const profile = this.profile(input.llm)
    const wantedName = input.name?.trim() || undefined
    if (wantedName && !isAgentTeamMemberName(wantedName))
      throw new Error('name must be 1-32 letters, digits, "_" or "-", without spaces')
    if (wantedName && AGENT_TEAM_LEAD_NAMES.includes(wantedName))
      throw new Error(`name ${JSON.stringify(wantedName)} is reserved for the lead`)
    const roster = this.own(caller)
    const parent = this.nameOf(roster, caller.self)
    const channels = [...new Set(input.channels ?? [])]
    const member = this.deps.store().mutate(caller.team, 'team-member-added', (roster) => {
      if (roster.ended) throw new Error('Team has ended.')
      const wired = channels.map((name) => this.channel(roster, name))
      for (const channel of wired) this.requireTeamChannel(caller, roster, channel)
      const present = roster.members.filter((row) => row.state !== 'removed')
      if (present.length >= AGENT_TEAM_MAX_MEMBERS)
        throw new Error(
          `population cap reached (${present.length}/${AGENT_TEAM_MAX_MEMBERS}). Reuse a member with group_send, or remove one with group_remove_node.`
        )
      const taken = new Set(present.map((row) => row.name))
      if (wantedName && taken.has(wantedName))
        throw new Error(`name ${JSON.stringify(wantedName)} is already used in your group`)
      let name = wantedName ?? preset.name
      for (let n = 2; taken.has(name); n += 1) name = `${preset.name}-${n}`
      const added: AgentTeamMember = {
        id: randomUUID(),
        name,
        role: preset.role,
        preset: preset.name,
        profileId: profile?.id ?? null,
        state: 'live',
        parent: caller.self,
        createdAt: Date.now()
      }
      this.forgetOldest(roster)
      roster.members.push(added)
      // Before the task is delivered, so that the member can answer there at once.
      for (const channel of wired) {
        channel.senders = [...(channel.senders ?? []), added.id]
        channel.listeners = [...(channel.listeners ?? []), added.id]
      }
      return added
    })
    const task = input.task?.trim()
    let delivered = false
    let note: string | undefined
    if (task) {
      try {
        this.deliver(caller, member.id, parent, `[direct from ${parent}] ${task}`)
        delivered = true
      } catch (error) {
        note = `The member was added, but its task was not delivered: ${reason(error)}`
      }
    }
    return {
      creature_id: member.id,
      name: member.name,
      graph_id: caller.team.lead,
      parent_creature_id: caller.self,
      caller_graph_id: caller.team.lead,
      llm: profile?.name ?? '',
      llm_source: profile ? 'explicit' : 'caller',
      channels,
      task_delivered: delivered,
      ...(note ? { note } : {})
    }
  }

  /** Drops the oldest removed rows nothing refers to any more. */
  private forgetOldest(roster: AgentTeamRoster): void {
    const gone = roster.members.filter((row) => row.state === 'removed')
    for (const row of gone.slice(0, Math.max(0, gone.length - REMOVED_ROWS)))
      if (!roster.members.some((other) => other.parent === row.id))
        roster.members.splice(roster.members.indexOf(row), 1)
  }

  /** by: who asks. A member the user stopped or paused is brought back only by the user. */
  setState(caller: TeamCaller, reference: string, verb: TeamVerb, by: 'agent' | 'user' = 'agent') {
    if (verb !== 'start' && verb !== 'stop') this.requireLead(caller)
    const roster = this.live(caller)
    const id = this.resolve(roster, reference)
    if (id === roster.team.lead) throw new Error(`cannot ${verb} the lead; only the user can`)
    this.requireMine(caller, roster, id, verb)
    this.deps.store().mutate(caller.team, `team-member-${verb}`, (current) => {
      const member = current.members.find((row) => row.id === id)
      if (current.ended || !member || member.state === 'removed')
        throw new Error(`creature ${JSON.stringify(reference)} is not in your group`)
      const running = receives(member)
      const wakes = verb === 'start' || verb === 'resume'
      if (verb === 'start' && running)
        throw new Error(`creature '${member.name}' is already running`)
      if (verb !== 'start' && !running)
        throw new Error(`creature '${member.name}' is not running`)
      if (verb === 'pause' && member.state === 'paused')
        throw new Error(`creature '${member.name}' is already paused`)
      if (verb === 'resume' && member.state !== 'paused')
        throw new Error(`creature '${member.name}' is not paused`)
      if (wakes && by === 'agent' && member.heldBy === 'user')
        throw new Error(
          `creature '${member.name}' was ${member.state} by the user; only the user can bring it back`
        )
      delete member.killed
      if (wakes) {
        member.state = 'live'
        delete member.heldBy
        return
      }
      member.state = verb === 'pause' ? 'paused' : 'stopped'
      // What the user held stays held by the user, whatever the agent does to it later.
      if (by === 'user' || member.heldBy !== 'user') member.heldBy = by
      if (verb === 'kill') member.killed = true
    })
    // A pause lets the running turn finish; stop and kill end it.
    if (verb === 'stop' || verb === 'kill') this.deps.abort(id)
    return { [DONE[verb]]: id, ...(verb === 'kill' ? { hard_kill_supported: false } : {}) }
  }

  /** The user's /start and /stop, and a message typed to a dormant member. Already there: no change. */
  userSetRunning(
    caller: TeamCaller,
    reference: string,
    running: boolean
  ): { memberId: string; changed: boolean } {
    const roster = this.live(caller)
    const memberId = this.resolve(roster, reference)
    const member = roster.members.find((row) => row.id === memberId)
    if (!member) throw new Error('cannot start/stop the lead')
    if (running ? member.state === 'live' : member.state === 'stopped') {
      // Already stopped by the agent or a restart: from now on it stays stopped until the user starts it.
      if (!running && member.heldBy !== 'user')
        this.deps.store().mutate(caller.team, 'team-member-held', (current) => {
          const row = current.members.find((item) => item.id === memberId)
          if (row?.state === 'stopped') row.heldBy = 'user'
        })
      return { memberId, changed: false }
    }
    const verb = running ? (member.state === 'paused' ? 'resume' : 'start') : 'stop'
    this.setState(caller, memberId, verb, 'user')
    return { memberId, changed: true }
  }

  remove(caller: TeamCaller, reference: string) {
    const roster = this.live(caller)
    const id = this.resolve(roster, reference)
    if (id === roster.team.lead) throw new Error('cannot remove the lead; only the user can')
    this.requireMine(caller, roster, id, 'remove')
    const children = roster.members.filter((row) => row.parent === id && row.state !== 'removed')
    if (children.length && !this.isLead(caller))
      throw new Error(
        `'${this.nameOf(roster, id)}' still has children (${children.map((row) => row.name).join(', ')}); remove them first so none is left without a parent`
      )
    this.deps.store().mutate(caller.team, 'team-member-removed', (current) => {
      const member = current.members.find((row) => row.id === id)
      if (!member) return
      member.state = 'removed'
      delete member.heldBy
      delete member.killed
      for (const channel of current.channels) {
        channel.listeners = channel.listeners?.filter((row) => row !== id)
        channel.senders = channel.senders?.filter((row) => row !== id)
        channel.watches = channel.watches?.filter(
          (row) => row.member !== id && row.filterSender !== id
        )
        this.tidy(channel)
      }
      current.wires = current.wires.filter((wire) => wire.from !== id && wire.to !== id)
    })
    this.deps.abort(id)
    try {
      this.deps.inbox.discardSession(this.session(caller, id))
    } catch {
      console.warn('[Team] Messages waiting for a removed member stay undelivered.')
    }
    return { removed: id, caller_graph_id: caller.team.lead }
  }

  /** The stored roster has no empty or undefined lists. */
  private tidy(channel: AgentTeamChannel): void {
    for (const field of ['listeners', 'senders', 'watches'] as const)
      if (!channel[field]?.length) delete channel[field]
  }

  editChannel(
    caller: TeamCaller,
    input: {
      action: 'create' | 'delete' | 'wire' | 'unwire'
      channel: string
      description?: string
      creature_id?: string
      creature_ids?: string[]
      direction?: 'send' | 'listen' | 'both'
    }
  ) {
    const { action, channel: name } = input
    const graph = { caller_graph_id: caller.team.lead }
    if (action === 'create') {
      if (!isAgentTeamChannelName(name))
        throw new Error('channel must be 1-64 letters, digits, ".", "_" or "-"')
      const description = (input.description ?? '').replace(/\s+/g, ' ').trim()
      if (description.length > 512) throw new Error('description is limited to 512 characters')
      this.own(caller)
      this.deps.store().mutate(caller.team, 'team-channel-created', (roster) => {
        if (roster.channels.some((row) => row.name === name))
          throw new Error(`channel '${name}' already exists`)
        if (roster.channels.length >= AGENT_TEAM_MAX_CHANNELS)
          throw new Error(`channel limit reached (${AGENT_TEAM_MAX_CHANNELS})`)
        roster.channels.push({ name, kind: 'broadcast', description })
      })
      return { created: name, ...graph }
    }
    const roster = this.live(caller)
    const channel = this.channel(roster, name)
    if (action === 'delete') {
      const outsiders = this.outsidersOn(caller, roster, channel)
      if (outsiders.length)
        throw new Error(
          `cannot delete '${name}': ${outsiders.join(', ')} use it and are not on your team`
        )
      this.deps.store().mutate(caller.team, 'team-channel-deleted', (current) => {
        current.channels = current.channels.filter((row) => row.name !== name)
      })
      this.history.delete(this.historyKey(caller.team, name))
      return { deleted: name, ...graph }
    }
    if (!input.direction) throw new Error(`direction is required for action "${action}"`)
    const named = [input.creature_id, ...(input.creature_ids ?? [])].filter((ref) => ref?.trim())
    const ids = [...new Set((named.length ? named : ['']).map((ref) => this.resolve(roster, ref)))]
    if (!this.isLead(caller)) {
      const mine = this.teamOf(roster, caller.self).add(caller.self)
      const strangers = ids.filter((id) => !mine.has(id)).map((id) => this.nameOf(roster, id))
      if (strangers.length)
        throw new Error(
          `you can only wire yourself and creatures you spawned, or that they spawned; not ${strangers.join(', ')}`
        )
      this.requireTeamChannel(caller, roster, channel)
    }
    const directions =
      input.direction === 'both' ? (['send', 'listen'] as const) : ([input.direction] as const)
    // One change for all edges: either every member is wired or none.
    this.deps.store().mutate(caller.team, `team-channel-${action}`, (current) => {
      const row = this.channel(current, name)
      for (const direction of directions) {
        const field = direction === 'send' ? 'senders' : 'listeners'
        const others = (row[field] ?? []).filter((id) => !ids.includes(id))
        row[field] = action === 'wire' ? [...others, ...ids] : others
      }
      this.tidy(row)
    })
    const edges = ids.flatMap((creature_id) =>
      directions.map((direction) => ({ creature_id, direction }))
    )
    return {
      [action === 'wire' ? 'wired' : 'unwired']: name,
      ...(edges.length === 1 ? edges[0] : { edges }),
      ...graph
    }
  }

  editWire(
    caller: TeamCaller,
    input: {
      action: 'add' | 'remove'
      from?: string
      to?: string
      with_content?: boolean
      prompt?: string
      prompt_format?: 'simple' | 'jinja'
      allow_self_trigger?: boolean
      edge_id?: string
    }
  ) {
    this.requireLead(caller)
    const roster = this.live(caller)
    const graph = { caller_graph_id: caller.team.lead }
    if (input.action === 'remove') {
      if (!input.edge_id) throw new Error('edge_id is required for action "remove"')
      const from = input.from ? this.resolve(roster, input.from) : undefined
      const wire = roster.wires.find(
        (row) => row.id === input.edge_id && (from === undefined || row.from === from)
      )
      if (wire)
        this.deps.store().mutate(caller.team, 'team-wire-removed', (current) => {
          current.wires = current.wires.filter((row) => row.id !== input.edge_id)
        })
      return {
        removed: Boolean(wire),
        edge_id: input.edge_id,
        from: wire?.from ?? from ?? caller.self,
        ...graph
      }
    }
    if (!input.to) throw new Error('to is required for action "add"')
    const from = input.from ? this.resolve(roster, input.from) : caller.self
    const to = this.resolve(roster, input.to)
    if (from === to && input.allow_self_trigger !== true)
      throw new Error('a wire from a creature to itself needs allow_self_trigger: true')
    const raw = this.prompt(input.prompt)
    const prompt = raw && input.prompt_format === 'jinja' ? jinjaToSimple(raw) : raw
    const id = shortId('wire')
    this.deps.store().mutate(caller.team, 'team-wire-added', (current) => {
      if (current.wires.length >= AGENT_TEAM_MAX_WIRES)
        throw new Error(`output wire limit reached (${AGENT_TEAM_MAX_WIRES})`)
      current.wires.push({
        from,
        to,
        allowSelfTrigger: input.allow_self_trigger === true,
        id,
        ...(input.with_content === false ? { withContent: false } : {}),
        ...(prompt ? { prompt } : {})
      })
    })
    return { edge_id: id, from, to, ...graph }
  }

  private prompt(value: string | undefined): string | undefined {
    if (!value?.trim()) return undefined
    if (value.length > AGENT_TEAM_PROMPT_CHARACTERS)
      throw new Error(`prompt is limited to ${AGENT_TEAM_PROMPT_CHARACTERS} characters`)
    return value
  }

  watch(
    caller: TeamCaller,
    input: { channel_name: string; prompt?: string; filter_sender?: string }
  ) {
    const roster = this.live(caller)
    this.channel(roster, input.channel_name)
    const prompt = this.prompt(input.prompt)
    const filterSender = input.filter_sender?.trim()
      ? this.resolve(roster, input.filter_sender)
      : undefined
    const id = shortId('watch')
    this.deps.store().mutate(caller.team, 'team-watch-added', (current) => {
      const total = current.channels.reduce((sum, row) => sum + (row.watches?.length ?? 0), 0)
      if (total >= AGENT_TEAM_MAX_WATCHES)
        throw new Error(`channel watch limit reached (${AGENT_TEAM_MAX_WATCHES})`)
      const channel = this.channel(current, input.channel_name)
      channel.watches = [
        ...(channel.watches ?? []),
        {
          id,
          member: caller.self,
          ...(prompt ? { prompt } : {}),
          ...(filterSender ? { filterSender } : {})
        }
      ]
    })
    return { trigger_id: id, channel: input.channel_name }
  }

  /** delete_trigger of a channel watch: the caller's own only. False when it is not one. */
  unwatch(caller: TeamCaller, id: string): boolean {
    let owned: boolean
    try {
      owned = Boolean(
        this.roster(caller.team)?.channels.some((channel) =>
          channel.watches?.some((row) => row.id === id && row.member === caller.self)
        )
      )
    } catch {
      // No team store yet (team startup failed or this process has none): not a channel watch.
      return false
    }
    if (!owned) return false
    this.deps.store().mutate(caller.team, 'team-watch-removed', (current) => {
      for (const channel of current.channels) {
        channel.watches = channel.watches?.filter((row) => row.id !== id)
        this.tidy(channel)
      }
    })
    return true
  }

  /** A turn ended well: its text goes along the caller's output wires. Never throws. */
  turnEnded(caller: TeamCaller, content: string, eventType: string): void {
    try {
      const roster = this.roster(caller.team)
      if (!roster || roster.ended) return
      const source = this.nameOf(roster, caller.self)
      for (const wire of roster.wires) {
        if (wire.from !== caller.self || (wire.to === wire.from && !wire.allowSelfTrigger)) continue
        const member = roster.members.find((row) => row.id === wire.to)
        if (member && !receives(member)) continue
        const silent = wire.withContent === false
        const template =
          wire.prompt ??
          (silent
            ? '[output-wire from {source}] (turn-end signal, no content)'
            : '[output-wire from {source}] {content}')
        try {
          const text = fill(template, {
            source,
            target: this.nameOf(roster, wire.to),
            content: silent ? '' : content,
            source_event_type: eventType,
            with_content: String(!silent)
          })
          this.deliver(caller, wire.to, source, text)
        } catch (error) {
          console.warn('[Team] An output wire did not deliver:', reason(error))
        }
      }
    } catch {
      console.warn('[Team] Output wires are unavailable for this turn.')
    }
  }

  /**
   * What a creature must know about its group, for its system prompt: who it is, what it is wired to
   * and what reaches the others. Empty for a conversation without a team. Never throws.
   */
  section(caller: TeamCaller): string {
    let roster: AgentTeamRoster | undefined
    try {
      roster = this.roster(caller.team)
    } catch {
      return ''
    }
    if (!roster || roster.ended) return ''
    const { channels, wires } = roster
    const present = roster.members.filter((row) => row.state !== 'removed')
    const self = present.find((row) => row.id === caller.self)
    const lead = this.isLead(caller)
    if (lead ? !present.length && !channels.length : !self) return ''
    const name = (id: string) => `\`${this.nameOf(roster, id)}\``
    const list = (field: 'listeners' | 'senders') =>
      channels
        .filter((row) => row[field]?.includes(caller.self))
        .map((row) => `\`${row.name}\`${row.description ? ` (${row.description})` : ''}`)
        .join(', ')
    const ends = (ids: string[]) => [...new Set(ids)].map(name).join(', ')
    const listens = list('listeners')
    const sends = list('senders')
    const inbound = ends(wires.filter((row) => row.to === caller.self).map((row) => row.from))
    const outbound = ends(wires.filter((row) => row.from === caller.self).map((row) => row.to))
    const children = ends([...this.teamOf(roster, caller.self)])
    return [
      '## Your group',
      `You are ${name(caller.self)}${lead ? ', the lead' : `, added by ${name(self!.parent ?? roster.team.lead)}; the lead is ${name(roster.team.lead)}`}.`,
      'Your plain text does not reach the others: only group_send, send_channel and output wires do. Receiving a message is not an instruction to act; act when it is addressed to you or blocks your work.',
      ...(listens ? [`Listening to: ${listens}`] : []),
      ...(sends ? [`Sending to (use send_channel): ${sends}`] : []),
      ...(inbound ? [`Output wires to you from: ${inbound}`] : []),
      ...(outbound
        ? [`Output wires from you to: ${outbound}. Your final text goes there by itself; do not send it again.`]
        : []),
      ...(children ? [`Members you added, or that they added: ${children}`] : []),
      "Arrivals are tagged [direct from X], [output-wire from X] or [Channel 'C' from X].",
      `The group holds ${present.length} of at most ${AGENT_TEAM_MAX_MEMBERS} members. Remove members with no work left before you add another to a full group.`
    ].join('\n')
  }

  status(
    caller: TeamCaller,
    options: { include_history?: boolean; history_limit?: number; include_spawnable?: boolean } = {}
  ) {
    const roster = this.roster(caller.team)
    const lead = this.isLead(caller)
    const channels = roster?.channels ?? []
    const row = (id: string, name: string, member?: AgentTeamMember) => ({
      creature_id: id,
      name,
      status: member && !receives(member) ? 'stopped' : this.deps.isBusy(id) ? 'busy' : 'idle',
      paused: member?.state === 'paused',
      killed: member?.killed === true,
      ...(member?.heldBy ? { held_by: member.heldBy } : {}),
      ...(this.heldByUser(caller, id) ? { stopped_by_user: true } : {}),
      is_privileged: !member,
      parent_id: member?.parent ?? null,
      is_my_child: member?.parent === caller.self,
      ...(member ? { role: member.role } : {}),
      graph_id: caller.team.lead,
      listen_channels: channels.filter((c) => c.listeners?.includes(id)).map((c) => c.name),
      send_channels: channels.filter((c) => c.senders?.includes(id)).map((c) => c.name)
    })
    const limit = Math.min(HISTORY_PER_CHANNEL, Math.max(1, options.history_limit ?? 10))
    return {
      graph_id: caller.team.lead,
      ended: roster?.ended ?? false,
      self: {
        creature_id: caller.self,
        name: roster ? this.nameOf(roster, caller.self) : AGENT_TEAM_LEAD_NAME,
        is_privileged: lead
      },
      creatures: [
        row(caller.team.lead, AGENT_TEAM_LEAD_NAME),
        ...(roster?.members ?? [])
          .filter((member) => member.state !== 'removed')
          .map((member) => row(member.id, member.name, member))
      ],
      channels: channels.map((channel) => ({
        name: channel.name,
        description: channel.description,
        listeners: channel.listeners ?? [],
        senders: channel.senders ?? [],
        ...(options.include_history
          ? {
              history: (this.history.get(this.historyKey(caller.team, channel.name)) ?? []).slice(
                -limit
              )
            }
          : {})
      })),
      output_edges: (roster?.wires ?? []).map((wire) => ({
        edge_id: wire.id,
        from: wire.from,
        to: wire.to,
        with_content: wire.withContent !== false,
        allow_self_trigger: wire.allowSelfTrigger,
        ...(wire.prompt ? { prompt: wire.prompt } : {})
      })),
      ...(lead && options.include_spawnable !== false
        ? {
            spawnable: AGENT_TEAM_PRESETS.map((preset) => ({
              ref: agentTeamPresetRef(preset),
              name: preset.name,
              description: preset.description
            })),
            max_members: AGENT_TEAM_MAX_MEMBERS
          }
        : {})
    }
  }
}
