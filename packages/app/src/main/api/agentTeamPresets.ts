import type { AgentTeamPresetName } from '@shared/api/agentTeam'

/** The members a lead can spawn, under the names KohakuTerrarium's bundled creatures use. */
export type AgentTeamPreset = Readonly<{
  name: AgentTeamPresetName
  description: string
  role: string
}>

const PREFIX = '@kt-biome/creatures/'
export const AGENT_TEAM_PRESETS: readonly AgentTeamPreset[] = Object.freeze([
  {
    name: 'general',
    description: 'General-purpose teammate for any self-contained part of the work.',
    role: 'General collaborator. Infer the next action when a request is underspecified; fix root causes, add nothing unrequested; verify before claiming done; say what you could not verify; delegate bounded work; ask before destructive, shared or published changes.'
  },
  {
    name: 'swe',
    description: 'Software engineer: reads, changes and verifies code in the workspace.',
    role: 'Software engineer. The smallest correct change. Read before editing, match local style, update docs, add no new framework. Run the most specific test first, check output, say if tests cannot run. Leave unrelated bugs; mention them. Delegate bounded review.'
  },
  {
    name: 'researcher',
    description: 'Researcher: gathers facts from files and the web and cites where they came from.',
    role: "Researcher. Plan the search and evidence; prefer primary sources; confirm what a source really says; cite each claim; report conflicts, don't pick a side; say what you could not establish. Answer first, evidence, caveats; cite path:line and URLs."
  },
  {
    name: 'reviewer',
    description: 'Reviewer: checks finished work against its requirements; does not change it.',
    role: 'Reviewer. Check the work against its requirements and report concrete problems with evidence. Do not change it.'
  },
  {
    name: 'critic',
    description: 'Critic: challenges a plan or a result and looks for what was missed.',
    role: 'Critic. Challenge the plan or result, look for gaps and wrong assumptions, and say what would change your mind.'
  }
])

export const agentTeamPresetRef = (preset: AgentTeamPreset): string => `${PREFIX}${preset.name}`

/** Accepts the short name or the KohakuTerrarium reference of one of the presets above. */
export function resolveAgentTeamPreset(reference: string): AgentTeamPreset | undefined {
  const name = reference.startsWith(PREFIX) ? reference.slice(PREFIX.length) : reference
  return AGENT_TEAM_PRESETS.find((preset) => preset.name === name.toLowerCase())
}
