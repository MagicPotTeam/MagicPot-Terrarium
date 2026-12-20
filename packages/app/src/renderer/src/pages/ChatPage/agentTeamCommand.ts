import {
  AGENT_TEAM_LEAD_NAME,
  AGENT_TEAM_LEAD_NAMES,
  type AgentTeamRoster
} from '@shared/api/agentTeam'

/** KohakuTerrarium's team commands: /spawn <recipe>, /start [name], /stop [name], /channels [name]. */
export type AgentTeamCommand =
  | { kind: 'spawn'; recipe: string }
  | { kind: 'start' | 'stop' | 'channels'; target?: string }

const COMMAND = /^\/(spawn|start|stop|channels?)(?:\s+(\S[\s\S]*))?$/i

export const isAgentTeamCommand = (text: string): boolean =>
  /^\/(?:spawn|start|stop|channels?)(?:\s|$)/i.test(text.trimStart())

/** Undefined for other text; throws a usage error for a command with the wrong arguments. */
export function parseAgentTeamCommand(text: string): AgentTeamCommand | undefined {
  if (!isAgentTeamCommand(text)) return undefined
  const match = COMMAND.exec(text.trim())!
  const name = match[1].toLowerCase()
  const argument = match[2]?.trim()
  if (argument && /\s/.test(argument))
    throw new Error(name === 'spawn' ? 'usage: /spawn <recipe>' : `usage: /${name} [name]`)
  if (name === 'spawn') {
    if (!argument) throw new Error('usage: /spawn <recipe>')
    return { kind: 'spawn', recipe: argument }
  }
  return {
    kind: name === 'start' || name === 'stop' ? name : 'channels',
    ...(argument ? { target: argument.replace(/^@/, '') } : {})
  }
}

export type AgentTeamCommandTarget = { id: string; name: string; lead: boolean }

/** By conversation id first, then by name; without a name, the open conversation itself. */
export function resolveAgentTeamCommandTarget(
  target: string | undefined,
  currentId: string,
  leadId: string,
  roster: AgentTeamRoster | undefined
): AgentTeamCommandTarget | undefined {
  const wanted = target ?? currentId
  if (wanted === leadId || AGENT_TEAM_LEAD_NAMES.includes(wanted))
    return { id: leadId, name: AGENT_TEAM_LEAD_NAME, lead: true }
  const members = roster?.members.filter((member) => member.state !== 'removed') ?? []
  const member =
    members.find((item) => item.id === wanted) ?? members.find((item) => item.name === wanted)
  return member && { id: member.id, name: member.name, lead: false }
}

/** KohakuTerrarium's /channels text for one creature. */
export function formatAgentTeamChannels(
  { id, name }: AgentTeamCommandTarget,
  roster: AgentTeamRoster | undefined
): string {
  const wired = (side: 'listeners' | 'senders') =>
    roster?.channels.filter((channel) => channel[side]?.includes(id)).map(({ name }) => name) ?? []
  const listen = wired('listeners')
  const send = wired('senders')
  if (!listen.length && !send.length) return `${name}: no channels (single-creature setup?)`
  return [
    `Channels for ${name}:`,
    ...(listen.length ? [`  listen: ${listen.join(', ')}`] : []),
    ...(send.length ? [`  send:   ${send.join(', ')}`] : [])
  ].join('\n')
}
