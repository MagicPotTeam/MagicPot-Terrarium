import { describe, expect, it } from 'vitest'
import {
  AGENT_TEAM_PRESET_NAMES,
  AGENT_TEAM_ROSTER_VERSION,
  agentTeamRosterFromLegacy,
  validateAgentTeamRoster
} from './agentTeam'

const team = { scope: 'canvas-synthetic', thread: 'thread-1', lead: 'lead-1' }
const member = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'member-1',
  name: 'worker',
  role: 'drafts text',
  profileId: null,
  state: 'live',
  createdAt: 10,
  ...patch
})
const roster = (members: unknown[]) => ({
  version: AGENT_TEAM_ROSTER_VERSION,
  team,
  generation: 0,
  ended: false,
  members,
  channels: [],
  wires: [],
  origin: 'main'
})
const accepts = (value: unknown) =>
  expect(() => validateAgentTeamRoster(roster([value]))).not.toThrow()
const rejects = (value: unknown) =>
  expect(() => validateAgentTeamRoster(roster([value]))).toThrow('Invalid team member.')

describe('agent team preset identity on roster members', () => {
  it('pins the five builtin preset names in order and keeps the list readonly', () => {
    expect([...AGENT_TEAM_PRESET_NAMES]).toEqual([
      'general',
      'swe',
      'researcher',
      'reviewer',
      'critic'
    ])
    expect(Object.isFrozen(AGENT_TEAM_PRESET_NAMES)).toBe(true)
    expect(AGENT_TEAM_ROSTER_VERSION).toBe(1)
  })

  it('accepts every builtin preset name as the optional member preset', () => {
    for (const preset of AGENT_TEAM_PRESET_NAMES) accepts(member({ preset }))
  })

  it('rejects a present preset that is undefined, null, empty, unknown, mis-cased, non-string or a prototype key', () => {
    const bad: unknown[] = [
      undefined,
      null,
      '',
      'swe ',
      ' swe',
      'SWE',
      'nobody',
      '@kt-biome/creatures/swe',
      7,
      true,
      ['swe'],
      { name: 'swe' },
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'hasOwnProperty'
    ]
    for (const preset of bad) rejects(member({ preset }))
  })

  it('keeps the field optional so older stored rows without a preset stay valid', () => {
    const old: Record<string, unknown> = member()
    expect(Object.hasOwn(old, 'preset')).toBe(false)
    accepts(old)
    accepts(member({ state: 'removed' }))
    accepts(member({ state: 'stopped', heldBy: 'user' }))
  })

  it('does not accept a preset inherited from a prototype or a member that is not a plain object', () => {
    const inherited = Object.assign(Object.create({ preset: 'swe' }), member())
    rejects(inherited)
    rejects([member({ preset: 'swe' })])
    expect(() =>
      validateAgentTeamRoster(roster([member({ preset: 'swe' }), member({ preset: 'swe' })]))
    ).toThrow()
  })

  it('keeps the role bound and never reads the role text as a preset', () => {
    accepts(member({ role: 'a'.repeat(256) }))
    rejects(member({ role: 'a'.repeat(257) }))
    accepts(member({ role: 'swe' }))
    const valid = roster([member({ role: 'swe' })])
    validateAgentTeamRoster(valid)
    expect(Object.hasOwn(valid.members[0], 'preset')).toBe(false)
  })

  it('rejects preset or configRef claims inside a legacy renderer snapshot', () => {
    for (const extra of [{ preset: 'swe' }, { configRef: 'swe' }, { preset: undefined }]) {
      const snapshot = {
        lead: { id: 'lead-1' },
        members: [{ id: 'm-1', teamLeadId: 'lead-1', title: 'Writer', teamRole: 'swe', ...extra }]
      }
      expect(() => agentTeamRosterFromLegacy(team, snapshot, 100)).toThrow(
        'Invalid legacy team member.'
      )
    }
  })

  it('imports a legacy member with the swe role text without gaining a preset', () => {
    const snapshot = {
      lead: { id: 'lead-1' },
      members: [
        {
          id: 'm-1',
          teamLeadId: 'lead-1',
          title: 'Writer',
          teamMemberName: 'writer',
          teamRole: 'swe',
          teamMemberGeneration: 0
        }
      ]
    }
    const imported = agentTeamRosterFromLegacy(team, snapshot, 100)
    expect(imported.members).toHaveLength(1)
    expect(imported.members[0].role).toBe('swe')
    expect(Object.hasOwn(imported.members[0], 'preset')).toBe(false)
  })
})
