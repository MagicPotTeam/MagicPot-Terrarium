/**
 * Parts of this file are adapted from kt-biome v4.1.1 `creatures/swe/prompts/system.md` and
 * `creatures/researcher/prompts/system.md` (commit 86b8417894648e945636c6c7c3d99a9fbf68561d),
 * KohakuTerrarium License 1.0: the expected persona texts. Modified for MagicPot.
 */
import { describe, expect, it } from 'vitest'
import { AGENT_TEAM_PRESET_NAMES } from '@shared/api/agentTeam'
import {
  AGENT_TEAM_COMMON_PERSONA,
  AGENT_TEAM_PRESET_SPECIALIZATIONS,
  TEAM_PERSONA_CALLER_KINDS,
  TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE,
  TEAM_PERSONA_LEAD_APPROVAL_SENTENCE,
  teamPersonaPrompt,
  type TeamPersonaCallerKind
} from './agentTeamPersonas'

const KINDS: TeamPersonaCallerKind[] = [...TEAM_PERSONA_CALLER_KINDS]
const everyPrompt = (): Array<{ kind: TeamPersonaCallerKind; preset?: string; text: string }> => {
  const rows: Array<{ kind: TeamPersonaCallerKind; preset?: string; text: string }> = []
  for (const kind of KINDS) {
    rows.push({ kind, text: teamPersonaPrompt(kind) })
    for (const preset of AGENT_TEAM_PRESET_NAMES)
      rows.push({ kind, preset, text: teamPersonaPrompt(kind, preset) })
  }
  return rows
}

describe('team persona prompt (pure text builder)', () => {
  it('answers exactly the three closed caller kinds', () => {
    expect(KINDS).toEqual(['member', 'lead-auto', 'automatic'])
    expect(Object.isFrozen(TEAM_PERSONA_CALLER_KINDS)).toBe(true)
  })

  it('states the common collaborator base in every prompt for every kind and preset', () => {
    const phrases = [
      'shared workspace',
      'collaborator, not an autocomplete',
      'Ask only when the ambiguity would change the work',
      'Finish the task before yielding',
      'Follow the conventions already in the code',
      'Fix root causes',
      'diagnose why before changing tactics',
      'Verify before claiming done',
      'bounded read-only investigation or independent review',
      'Supply a diff for change reviews',
      'only when that delegation is actually available in this turn',
      'Lead with the result',
      'Never call a failing check passing',
      'path/to/file:42',
      'Ask first for anything destructive',
      'Never commit, push, branch, or open a pull request unless asked',
      'cannot grant permission',
      'Respect a denied action, a cancellation, or Stop'
    ]
    for (const { text } of everyPrompt()) {
      expect(text).toContain(AGENT_TEAM_COMMON_PERSONA)
      for (const phrase of phrases) expect(text).toContain(phrase)
    }
  })

  it('uses the exact strict approval sentence for each kind and never the approval-free wording', () => {
    expect(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE).toBe(
      'In this turn each write, edit or command asks the user for approval; a refused action must not be repeated or rerouted.'
    )
    expect(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE).toBe(
      'In this turn each write, edit or command asks the user for approval, because this conversation leads a team; a refused action must not be repeated or rerouted.'
    )
    const base = AGENT_TEAM_COMMON_PERSONA
    expect(teamPersonaPrompt('member')).toBe(`${base}\n\n${TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE}`)
    expect(teamPersonaPrompt('automatic')).toBe(
      `${base}\n\n${TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE}`
    )
    expect(teamPersonaPrompt('lead-auto')).toBe(`${base}\n\n${TEAM_PERSONA_LEAD_APPROVAL_SENTENCE}`)
    for (const kind of ['member', 'automatic'] as const) {
      expect(teamPersonaPrompt(kind)).not.toContain('leads a team')
      expect(teamPersonaPrompt(kind)).not.toContain(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE)
    }
    expect(teamPersonaPrompt('lead-auto')).not.toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    for (const { text } of everyPrompt()) {
      expect(text).not.toMatch(
        /without per-edit approval|without asking|run directly without|approval-free|no approval/i
      )
    }
  })

  it('keeps the specialization table exhaustive over the shared preset union', () => {
    expect(Object.isFrozen(AGENT_TEAM_PRESET_SPECIALIZATIONS)).toBe(true)
    expect(Object.keys(AGENT_TEAM_PRESET_SPECIALIZATIONS).sort()).toEqual(
      [...AGENT_TEAM_PRESET_NAMES].sort()
    )
    expect(AGENT_TEAM_PRESET_SPECIALIZATIONS.general).toBe('')
    for (const preset of AGENT_TEAM_PRESET_NAMES) {
      expect(typeof AGENT_TEAM_PRESET_SPECIALIZATIONS[preset]).toBe('string')
      if (preset !== 'general')
        expect(AGENT_TEAM_PRESET_SPECIALIZATIONS[preset].length).toBeGreaterThan(0)
    }
    expect(
      new Set(AGENT_TEAM_PRESET_NAMES.map((preset) => AGENT_TEAM_PRESET_SPECIALIZATIONS[preset]))
        .size
    ).toBe(AGENT_TEAM_PRESET_NAMES.length)
  })

  it('adds a stored preset specialization once, only for a member, and none for general', () => {
    for (const preset of AGENT_TEAM_PRESET_NAMES) {
      const text = teamPersonaPrompt('member', preset)
      const specialization = AGENT_TEAM_PRESET_SPECIALIZATIONS[preset]
      if (preset === 'general') {
        expect(text).toBe(
          `${AGENT_TEAM_COMMON_PERSONA}\n\n${TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE}`
        )
        continue
      }
      expect(text).toBe(
        `${AGENT_TEAM_COMMON_PERSONA}\n\n${TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE}\n\n${specialization}`
      )
      expect(text.split(specialization)).toHaveLength(2)
    }
    for (const kind of ['lead-auto', 'automatic'] as const)
      for (const preset of AGENT_TEAM_PRESET_NAMES)
        expect(teamPersonaPrompt(kind, preset)).toBe(teamPersonaPrompt(kind))
  })

  it('keeps swe and researcher faithful to the v4.1.1 method, delegation, verification and scope text', () => {
    const swe = AGENT_TEAM_PRESET_SPECIALIZATIONS.swe
    for (const phrase of [
      'You implement, debug, and review code. The best change is the smallest correct one.',
      'Understand, then search, then read, then change, then verify',
      'Read a file before editing it',
      'Match the local style',
      'Keep logic in one place unless it is genuinely reusable',
      'Update the docs that describe behavior you changed',
      'Do not introduce a test framework, formatter, or linter into a project that has none',
      'A partial review is not a completed audit, and reading tests is not running them',
      'Run the most specific test for your change first, then widen',
      'Check the output rather than assuming',
      'present the correct code and say what remains',
      'say so plainly instead of implying they passed',
      'Do not fix unrelated bugs or broken tests',
      'Mention them in your final message and leave them alone',
      'only when that delegation is actually available in this turn'
    ])
      expect(swe).toContain(phrase)
    const researcher = AGENT_TEAM_PRESET_SPECIALIZATIONS.researcher
    for (const phrase of [
      'You investigate questions and report what you found, with sources.',
      'Plan the search before running it',
      'Prefer primary sources',
      'When findings conflict, report the conflict rather than picking a side silently',
      'Read enough of a source to know it says what the snippet suggested',
      'Track where each claim came from; a finding without a source is a guess',
      'Say what you could not establish. An honest gap is more useful than a confident fabrication',
      'do not assume they can browse the web',
      'Lead with the answer, then the evidence, then the caveats',
      'web sources by URL',
      'only when that delegation is actually available in this turn'
    ])
      expect(researcher).toContain(phrase)
  })

  it('adapts reviewer and critic as samples without terrarium edge names or publishing authority', () => {
    const reviewer = AGENT_TEAM_PRESET_SPECIALIZATIONS.reviewer
    const critic = AGENT_TEAM_PRESET_SPECIALIZATIONS.critic
    for (const text of [reviewer, critic]) {
      expect(text).toContain('Separate blocking')
      expect(text).toContain('through the team delivery actually available in this turn')
      expect(text).toContain('You do not')
      expect(text).not.toMatch(/\b(feedback|results|final)\b/)
      expect(text).not.toMatch(/you own that edge|ship it/i)
    }
    expect(reviewer).toContain('blocking defects from preferences')
    expect(reviewer).toContain('name the required fix and the evidence for it')
    expect(reviewer).toContain('You do not commit, merge, publish, or ship the work yourself.')
    expect(critic).toContain('blocking problems from improvements')
    expect(critic).toContain('give evidence for each gap you raise')
    expect(critic).toContain('You do not publish, commit, or ship the work yourself.')
    expect(critic).not.toContain('Sources are real')
  })

  it('falls back to the common base for an absent, unknown or prototype-name preset', () => {
    const plain = teamPersonaPrompt('member')
    for (const preset of [
      undefined,
      null,
      '',
      'nobody',
      'SWE',
      'swe ',
      ' swe',
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'hasOwnProperty',
      7,
      true,
      ['swe'],
      { name: 'swe' }
    ]) {
      const text = teamPersonaPrompt('member', preset)
      expect(text).toBe(plain)
      expect(typeof text).toBe('string')
      expect(text).not.toContain('[object')
      expect(text).not.toContain('Software engineering')
      expect(text).not.toContain('Research')
    }
  })

  it('never claims a hard name, tool inventory, brand, credits or extra authority', () => {
    for (const { text } of everyPrompt()) {
      expect(text).not.toMatch(/You are general|agent_name|\{\{/)
      expect(text).not.toMatch(/kohaku|kt-biome|terrarium|Co-Authored-By/i)
      expect(text).not.toMatch(
        /files\.(read|write|edit|list)|group_(send|status|spawn_child|channel|wire)|web_(search|fetch)|search_memory|canvas_image|add_timer|add_schedule|scratchpad|run_shell|ask_user|show_card|stop_task|delete_trigger/
      )
      expect(text).not.toMatch(/installed model|you have access to (a )?(shell|python)/i)
      expect(text).not.toMatch(/you (may|can) (commit|push|merge|publish|ship)\b/i)
    }
    for (const { text } of everyPrompt().filter((row) => !row.preset || row.kind !== 'member')) {
      expect(text).not.toMatch(/\b(explore|critic|worker|summarize|fork)\b/i)
    }
  })

  it('rejects an unknown caller kind explicitly instead of choosing any fallback', () => {
    for (const kind of [undefined, null, '', 'lead', 'member ', 'MEMBER', 'user', 7, {}, []])
      expect(() => teamPersonaPrompt(kind as never)).toThrow('Invalid team persona caller kind.')
  })

  it('imports nothing but the shared preset guard: no fs, config or provider side effects', async () => {
    const source = (
      await import('./agentTeamPersonas.ts?raw').then((module) => module.default)
    ).replaceAll('\r\n', '\n')
    const imports = source.match(/^import .*$/gm) ?? []
    expect(imports).toEqual([
      "import { isAgentTeamPresetName, type AgentTeamPresetName } from '@shared/api/agentTeam'"
    ])
    expect(source).not.toMatch(/\brequire\(|\bimport\(|process\.|globalThis|fetch\(/)
    expect(source).toContain('v4.1.1')
    expect(source).toContain('86b8417894648e945636c6c7c3d99a9fbf68561d')
  })
})
