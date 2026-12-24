/**
 * Parts of this file are adapted from kt-biome v4.1.1 `creatures/general/prompts/system.md` and
 * `creatures/researcher/prompts/system.md` (commit 86b8417894648e945636c6c7c3d99a9fbf68561d),
 * KohakuTerrarium License 1.0: the expected persona texts. Modified for MagicPot.
 */
import { describe, expect, it } from 'vitest'
import { AGENT_TEAM_PRESET_NAMES } from '@shared/api/agentTeam'
import { AGENT_TEAM_PRESETS, agentTeamPresetRef, resolveAgentTeamPreset } from './agentTeamPresets'

const preset = (name: string) => {
  const found = AGENT_TEAM_PRESETS.find((row) => row.name === name)
  if (!found) throw new Error(`missing preset ${name}`)
  return found
}

describe('team presets', () => {
  it('keeps every role within what a roster member accepts', () => {
    // shared/api/agentTeam.ts isRole: trimmed, no control character, at most 256 characters.
    // The renderer's createTeamMember has the same bound, so a preset role must never exceed it.
    for (const row of AGENT_TEAM_PRESETS) {
      expect(row.role).toBe(row.role.trim())
      expect(row.role.length).toBeGreaterThan(0)
      expect(row.role.length).toBeLessThanOrEqual(256)
      expect(
        Array.from(row.role).some((character) => {
          const code = character.charCodeAt(0)
          return code < 32 || code === 127
        })
      ).toBe(false)
      expect(row.description.trim()).toBe(row.description)
      expect(row.description.length).toBeGreaterThan(0)
    }
  })

  it('names each preset once and resolves its short name or kt-biome reference', () => {
    const names = AGENT_TEAM_PRESETS.map((row) => row.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toEqual(expect.arrayContaining(['general', 'swe', 'researcher']))
    for (const row of AGENT_TEAM_PRESETS) {
      expect(agentTeamPresetRef(row)).toBe(`@kt-biome/creatures/${row.name}`)
      expect(resolveAgentTeamPreset(row.name)).toEqual(row)
      expect(resolveAgentTeamPreset(agentTeamPresetRef(row))).toEqual(row)
      expect(resolveAgentTeamPreset(row.name.toUpperCase())).toEqual(row)
    }
    expect(resolveAgentTeamPreset('nobody')).toBeUndefined()
    expect(resolveAgentTeamPreset('@kt-biome/creatures/nobody')).toBeUndefined()
  })

  it('matches the shared preset-name list exactly, in order', () => {
    expect(AGENT_TEAM_PRESETS.map((row) => row.name)).toEqual([...AGENT_TEAM_PRESET_NAMES])
    expect(new Set(AGENT_TEAM_PRESET_NAMES).size).toBe(AGENT_TEAM_PRESET_NAMES.length)
  })

  it('carries the general collaborator guidance', () => {
    const role = preset('general').role
    expect(role).toContain('underspecified')
    expect(role).toContain('root causes')
    expect(role).toContain('verify before claiming done')
    expect(role).toContain('delegate')
    expect(role).toContain('destructive, shared or published changes')
  })

  it('carries the software engineering method, delegation, verification and scope', () => {
    const role = preset('swe').role
    expect(role).toContain('smallest correct change')
    expect(role).toContain('Read before editing')
    expect(role).toContain('match local style')
    expect(role).toContain('add no new framework')
    expect(role).toContain('most specific test first')
    expect(role).toContain('say if tests cannot run')
    expect(role).toContain('unrelated bugs')
    expect(role).toContain('Delegate bounded review')
    // KT's own terms that MagicPot has no tool for must not be promised here.
    expect(role).not.toContain('git blame')
    expect(role).not.toContain('graph creature')
  })

  it('carries the research method, conflicts, citations and honest gaps', () => {
    const role = preset('researcher').role
    expect(role).toContain('Plan the search')
    expect(role).toContain('primary sources')
    expect(role).toContain('conflicts')
    expect(role).toContain('cite each claim')
    expect(role).toContain('what you could not establish')
    expect(role).toContain('Answer first')
    expect(role).toContain('path:line')
    expect(role).toContain('URLs')
    expect(role).not.toContain('graph creature')
  })
})
