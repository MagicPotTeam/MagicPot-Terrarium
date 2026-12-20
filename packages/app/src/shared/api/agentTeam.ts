import type { AgentThreadInteractionScope } from './agentThreadInteraction'
import type { LLMTeamIdentity } from './svcLLMProxy'

/**
 * S6 team roster (KohakuTerrarium 2.2.3 graph manifest, MagicPot shape). MAIN owns it; it is data
 * only, never an authorization or a permission. Member conversations stay in the renderer's chat
 * storage: the roster only names them by session id.
 */

/** Same cap as the renderer's TEAM_MAX_MEMBERS (MagicPot decision: keep 6; KT's default is unlimited). */
export const AGENT_TEAM_MAX_MEMBERS = 6
export const AGENT_TEAM_MAX_CHANNELS = 16
export const AGENT_TEAM_MAX_WIRES = 32
export const AGENT_TEAM_MAX_WATCHES = 32
export const AGENT_TEAM_PROMPT_CHARACTERS = 2000
/** The name the lead is addressed by; 'root' is KohakuTerrarium's name for the same creature. */
export const AGENT_TEAM_LEAD_NAME = 'lead'
export const AGENT_TEAM_LEAD_NAMES: readonly string[] = [AGENT_TEAM_LEAD_NAME, 'root']
export const AGENT_TEAM_ROSTER_VERSION = 1
/**
 * The builtin creature presets a member row may name, in the preset table's order. A member's
 * preset is persona identity chosen from MAIN's resolved config_ref at spawn — never derived from
 * a role, a name or renderer data, and never a tool or permission. Rows stored before it existed
 * (and legacy imports) carry no preset.
 */
export const AGENT_TEAM_PRESET_NAMES = Object.freeze([
  'general',
  'swe',
  'researcher',
  'reviewer',
  'critic'
] as const)
export type AgentTeamPresetName = (typeof AGENT_TEAM_PRESET_NAMES)[number]
export const isAgentTeamPresetName = (value: unknown): value is AgentTeamPresetName =>
  typeof value === 'string' && (AGENT_TEAM_PRESET_NAMES as readonly string[]).includes(value)
/** MAIN ends the running turn of a team member it stopped as cancelled with this message. */
export const TEAM_MEMBER_STOPPED_MESSAGE = 'Team member stopped.'

/**
 * live: may run turns. paused / stopped: runs nothing and is shown as a dormant row. Who held it
 * decides who may undo it: a member the user held is resumed only by the user (S6-2/S6-3).
 * removed: no longer in the team; the conversation and its history stay.
 */
export type AgentTeamMemberState = 'live' | 'paused' | 'stopped' | 'removed'
/** restart: the app restarted (or the member came in by the legacy import) while the user had not held it. */
export type AgentTeamHolder = 'user' | 'agent' | 'restart'

export type AgentTeamMember = {
  /** The member's conversation (chat session) id. */
  id: string
  /** Display name and the name tools address it by: unique among the members still in the team. */
  name: string
  role: string
  /** The builtin preset chosen at spawn from MAIN's resolved config_ref. Persona identity only; not a permission. */
  preset?: AgentTeamPresetName
  /** A profile the user already has, by id; null uses the lead's model. */
  profileId: string | null
  state: AgentTeamMemberState
  /** Present exactly when state is paused or stopped. */
  heldBy?: AgentTeamHolder
  /** Who spawned this one (the lead or a member); absent for members that came in by the import. */
  parent?: string
  /** group_kill_node: force-stopped and marked; cleared when the member starts again. */
  killed?: true
  createdAt: number
}

/** watch_channel: wakes `member` on a channel message, with its own prompt and sender filter. */
export type AgentTeamWatch = { id: string; member: string; prompt?: string; filterSender?: string }
export type AgentTeamChannel = {
  name: string
  kind: 'queue' | 'broadcast'
  description: string
  /** Conversation ids (the lead's included) wired with group_channel. */
  listeners?: string[]
  senders?: string[]
  watches?: AgentTeamWatch[]
}
/** A group_wire output wire: from's turn output is delivered to `to`. A self-wire needs allowSelfTrigger. */
export type AgentTeamWire = {
  from: string
  to: string
  allowSelfTrigger: boolean
  id?: string
  /** false: a turn-end signal without the text. */
  withContent?: boolean
  prompt?: string
}

export type AgentTeamRoster = {
  version: typeof AGENT_TEAM_ROSTER_VERSION
  team: LLMTeamIdentity
  /** The renderer's lead generation at import (teamGeneration). */
  generation: number
  ended: boolean
  members: AgentTeamMember[]
  channels: AgentTeamChannel[]
  wires: AgentTeamWire[]
  /** Where the roster came from: the one-time import of the renderer's chat storage fields, or MAIN. */
  origin: 'legacy-import' | 'main'
}

export type AgentTeamRosterView = { roster: AgentTeamRoster; revision: number }

/** Interaction scope (pane authorization) plus the team it asks about. */
export type AgentTeamScope = AgentThreadInteractionScope & { team: LLMTeamIdentity }

/**
 * The renderer's chat storage team fields of one lead and its members, as stored today
 * (chatStorage.ts teamLeadId / teamMemberName / teamRole / teamGeneration / teamMemberGeneration /
 * memberModelChoice / teamEnded). Read once into the roster; the fields themselves are not changed.
 */
export type AgentTeamLegacySnapshot = {
  lead: { id: string; teamGeneration?: number; teamEnded?: boolean }
  members: Array<{
    id: string
    teamLeadId: string
    title: string
    teamMemberName?: string
    teamRole?: string
    teamMemberGeneration?: number
    memberModelChoice?: { version: 1; profileId: string }
    archived?: boolean
    createdAt?: number
  }>
}
export type AgentTeamImportReq = AgentTeamScope & { snapshot: AgentTeamLegacySnapshot }
export type AgentTeamImportResp = AgentTeamRosterView & { imported: boolean }

/** Every team of one pane. `since` is the version of the last answer: unchanged teams are not sent again. */
export type AgentTeamListReq = AgentThreadInteractionScope & { storageScope: string; since?: string }
export type AgentTeamListResp = { version: string; teams?: AgentTeamRosterView[] }

/** The user's own team commands: /spawn, /start, /stop and a message typed to a member that is not running. */
export type AgentTeamUserAction =
  | { kind: 'spawn'; configRef: string; name?: string }
  | { kind: 'start' | 'stop'; member: string }
export type AgentTeamActionReq = AgentTeamScope & { action: AgentTeamUserAction }
export type AgentTeamActionResp = { team: AgentTeamRosterView; memberId: string; changed: boolean }

const MEMBER_NAME = /^[\p{L}\p{N}_-]{1,32}$/u
const CHANNEL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const hasControl = (value: string) =>
  Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
export const isAgentTeamId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 512 &&
  value.trim() === value &&
  !hasControl(value)
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype
const exactKeys = (value: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) < Number.MAX_SAFE_INTEGER
export const isAgentTeamMemberName = (value: unknown): value is string =>
  typeof value === 'string' && MEMBER_NAME.test(value)
export const isAgentTeamChannelName = (value: unknown): value is string =>
  typeof value === 'string' && CHANNEL_NAME.test(value)
const isPrompt = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= AGENT_TEAM_PROMPT_CHARACTERS
const isWatch = (value: unknown, ends: ReadonlySet<unknown>): value is AgentTeamWatch =>
  isRecord(value) &&
  exactKeys(value, ['id', 'member'], ['prompt', 'filterSender']) &&
  isAgentTeamId(value.id) &&
  ends.has(value.member) &&
  (value.prompt === undefined || isPrompt(value.prompt)) &&
  (value.filterSender === undefined || isAgentTeamId(value.filterSender))
/** Absent, or distinct conversation ids of this team. */
const areEnds = (value: unknown, ends: ReadonlySet<unknown>): boolean =>
  value === undefined ||
  (Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((id) => ends.has(id)))
const isRole = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim() === value &&
  value.length > 0 &&
  value.length <= 256 &&
  !hasControl(value)
const isProfileId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  value.trim() === value &&
  !hasControl(value)

export function validateAgentTeamIdentity(value: unknown): asserts value is LLMTeamIdentity {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['scope', 'thread', 'lead']) ||
    ![value.scope, value.thread, value.lead].every(isAgentTeamId)
  )
    throw new Error('Invalid team identity.')
}

function validateMember(value: unknown, lead: string): asserts value is AgentTeamMember {
  if (
    !isRecord(value) ||
    !exactKeys(
      value,
      ['id', 'name', 'role', 'profileId', 'state', 'createdAt'],
      ['heldBy', 'parent', 'killed', 'preset']
    )
  )
    throw new Error('Invalid team member.')
  const held = value.state === 'paused' || value.state === 'stopped'
  if (
    !isAgentTeamId(value.id) ||
    value.id === lead ||
    !isAgentTeamMemberName(value.name) ||
    !isRole(value.role) ||
    (value.profileId !== null && !isProfileId(value.profileId)) ||
    !['live', 'paused', 'stopped', 'removed'].includes(value.state as string) ||
    held !== Object.hasOwn(value, 'heldBy') ||
    (held && !['user', 'agent', 'restart'].includes(value.heldBy as string)) ||
    (Object.hasOwn(value, 'parent') &&
      (!isAgentTeamId(value.parent) || value.parent === value.id)) ||
    (Object.hasOwn(value, 'killed') && (value.killed !== true || value.state !== 'stopped')) ||
    (Object.hasOwn(value, 'preset') && !isAgentTeamPresetName(value.preset)) ||
    !isCount(value.createdAt)
  )
    throw new Error('Invalid team member.')
}

/** Strict: own plain properties only, no extra keys, bounded, unique ids, unique names among members still in the team. */
export function validateAgentTeamRoster(value: unknown): asserts value is AgentTeamRoster {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'version',
      'team',
      'generation',
      'ended',
      'members',
      'channels',
      'wires',
      'origin'
    ])
  )
    throw new Error('Invalid team roster.')
  if (
    value.version !== AGENT_TEAM_ROSTER_VERSION ||
    !isCount(value.generation) ||
    typeof value.ended !== 'boolean' ||
    !['legacy-import', 'main'].includes(value.origin as string)
  )
    throw new Error('Invalid team roster.')
  validateAgentTeamIdentity(value.team)
  const lead = value.team.lead
  if (
    !Array.isArray(value.members) ||
    !Array.isArray(value.channels) ||
    !Array.isArray(value.wires)
  )
    throw new Error('Invalid team roster.')
  // Removed members keep their row (history, names of past senders) but leave the cap; the total is bounded anyway.
  if (value.members.length > AGENT_TEAM_MAX_MEMBERS * 8) throw new Error('Invalid team roster.')
  for (const member of value.members) validateMember(member, lead)
  const members = value.members as AgentTeamMember[]
  const present = members.filter((member) => member.state !== 'removed')
  if (
    present.length > AGENT_TEAM_MAX_MEMBERS ||
    new Set(members.map((m) => m.id)).size !== members.length ||
    new Set(present.map((m) => m.name)).size !== present.length ||
    members.some(
      (m) =>
        m.parent !== undefined &&
        m.parent !== lead &&
        !members.some((other) => other.id === m.parent)
    )
  )
    throw new Error('Invalid team members.')
  if (value.channels.length > AGENT_TEAM_MAX_CHANNELS) throw new Error('Invalid team channels.')
  const ends = new Set<unknown>([lead, ...members.map((m) => m.id)])
  const watchIds: string[] = []
  for (const channel of value.channels) {
    if (
      !isRecord(channel) ||
      !exactKeys(
        channel,
        ['name', 'kind', 'description'],
        ['listeners', 'senders', 'watches']
      ) ||
      !isAgentTeamChannelName(channel.name) ||
      !areEnds(channel.listeners, ends) ||
      !areEnds(channel.senders, ends) ||
      (channel.watches !== undefined &&
        !(
          Array.isArray(channel.watches) && channel.watches.every((watch) => isWatch(watch, ends))
        )) ||
      !['queue', 'broadcast'].includes(channel.kind as string) ||
      typeof channel.description !== 'string' ||
      channel.description.length > 512 ||
      hasControl(channel.description)
    )
      throw new Error('Invalid team channels.')
    for (const watch of (channel.watches as AgentTeamWatch[] | undefined) ?? [])
      watchIds.push(watch.id)
  }
  if (watchIds.length > AGENT_TEAM_MAX_WATCHES || new Set(watchIds).size !== watchIds.length)
    throw new Error('Invalid team channels.')
  if (
    new Set((value.channels as AgentTeamChannel[]).map((c) => c.name)).size !==
    value.channels.length
  )
    throw new Error('Invalid team channels.')
  if (value.wires.length > AGENT_TEAM_MAX_WIRES) throw new Error('Invalid team wires.')
  for (const wire of value.wires) {
    if (
      !isRecord(wire) ||
      !exactKeys(wire, ['from', 'to', 'allowSelfTrigger'], ['id', 'withContent', 'prompt']) ||
      (wire.id !== undefined && !isAgentTeamId(wire.id)) ||
      (wire.withContent !== undefined && typeof wire.withContent !== 'boolean') ||
      (wire.prompt !== undefined && !isPrompt(wire.prompt)) ||
      !ends.has(wire.from) ||
      !ends.has(wire.to) ||
      typeof wire.allowSelfTrigger !== 'boolean' ||
      (wire.from === wire.to && wire.allowSelfTrigger !== true)
    )
      throw new Error('Invalid team wires.')
  }
  if (
    new Set((value.wires as AgentTeamWire[]).map((w) => w.id ?? `${w.from}\u0000${w.to}`)).size !==
    value.wires.length
  )
    throw new Error('Invalid team wires.')
}

/**
 * The roster a legacy snapshot describes, exactly as the renderer shows the team today: members of
 * this lead, not archived, of the lead's current generation. Members come in held by 'restart'
 * (dormant): nothing ran before the import and nothing runs because of it. Throws on any field the
 * renderer could not have stored; the import then does nothing and the old fields stay in use.
 */
export function agentTeamRosterFromLegacy(
  team: LLMTeamIdentity,
  snapshot: unknown,
  now: number
): AgentTeamRoster {
  validateAgentTeamIdentity(team)
  if (
    !isRecord(snapshot) ||
    !exactKeys(snapshot, ['lead', 'members']) ||
    !isRecord(snapshot.lead) ||
    !Array.isArray(snapshot.members)
  )
    throw new Error('Invalid legacy team.')
  const lead = snapshot.lead
  if (
    !exactKeys(lead, ['id'], ['teamGeneration', 'teamEnded']) ||
    lead.id !== team.lead ||
    (lead.teamGeneration !== undefined && !isCount(lead.teamGeneration)) ||
    (lead.teamEnded !== undefined && typeof lead.teamEnded !== 'boolean') ||
    snapshot.members.length > 256
  )
    throw new Error('Invalid legacy team.')
  const generation = (lead.teamGeneration as number | undefined) ?? 0
  const members: AgentTeamMember[] = []
  for (const raw of snapshot.members) {
    if (
      !isRecord(raw) ||
      !exactKeys(
        raw,
        ['id', 'teamLeadId', 'title'],
        [
          'teamMemberName',
          'teamRole',
          'teamMemberGeneration',
          'memberModelChoice',
          'archived',
          'createdAt'
        ]
      ) ||
      !isAgentTeamId(raw.id) ||
      raw.teamLeadId !== team.lead ||
      typeof raw.title !== 'string' ||
      (raw.teamMemberGeneration !== undefined && !isCount(raw.teamMemberGeneration)) ||
      (raw.archived !== undefined && typeof raw.archived !== 'boolean') ||
      (raw.createdAt !== undefined && !isCount(raw.createdAt)) ||
      (raw.teamRole !== undefined && typeof raw.teamRole !== 'string')
    )
      throw new Error('Invalid legacy team member.')
    if (raw.archived || ((raw.teamMemberGeneration as number | undefined) ?? 0) !== generation)
      continue
    const choice = raw.memberModelChoice
    if (
      choice !== undefined &&
      (!isRecord(choice) ||
        !exactKeys(choice, ['version', 'profileId']) ||
        choice.version !== 1 ||
        !isProfileId(choice.profileId))
    )
      throw new Error('Invalid legacy team member.')
    const name = raw.teamMemberName ?? raw.title
    // The renderer checks only trim and length (a pasted tab passes): the roster's copy turns control
    // characters into spaces, so every role the renderer could have stored imports.
    const cleanRole =
      typeof raw.teamRole === 'string'
        ? Array.from(raw.teamRole, (c) =>
            c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c
          )
            .join('')
            .replace(/ {2,}/g, ' ')
            .trim()
        : ''
    const role = cleanRole || 'team member'
    if (!isAgentTeamMemberName(name) || !isRole(role))
      throw new Error('Invalid legacy team member.')
    members.push({
      id: raw.id,
      name,
      role,
      profileId: choice ? (choice.profileId as string) : null,
      state: 'stopped',
      heldBy: 'restart',
      createdAt: (raw.createdAt as number | undefined) ?? now
    })
  }
  const ended = lead.teamEnded === true
  const roster: AgentTeamRoster = {
    version: AGENT_TEAM_ROSTER_VERSION,
    team: { scope: team.scope, thread: team.thread, lead: team.lead },
    generation,
    ended,
    members: ended ? [] : members,
    channels: [],
    wires: [],
    origin: 'legacy-import'
  }
  validateAgentTeamRoster(roster)
  return roster
}
