import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ fromId: vi.fn(), parent: vi.fn() }))
vi.mock('electron', () => ({
  webContents: { fromId: electron.fromId },
  BrowserWindow: { fromWebContents: electron.parent },
  app: {
    isPackaged: false,
    getPath: () => process.cwd(),
    getAppPath: () => process.cwd(),
    isReady: () => true
  }
}))
vi.mock('../config/config', () => ({ getConfig: () => ({}) }))
vi.mock('../mcp/platform/managedHttpBridge', () => ({
  handleManagedMagicPotMcpHttpBridgeRequest: vi.fn()
}))

import { buildCanvasThreadStorageScope } from '@shared/agent'
import {
  AGENT_TEAM_PRESET_NAMES,
  type AgentTeamMember,
  type AgentTeamPresetName,
  type AgentTeamRoster
} from '@shared/api/agentTeam'
import type { LLMChatReq, LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import { isCanvasApprovalToolInvocation, prepareCanvasAgentTools } from './canvasAgentTools'
import {
  AGENT_TEAM_COMMON_PERSONA,
  AGENT_TEAM_PRESET_SPECIALIZATIONS,
  TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE,
  TEAM_PERSONA_LEAD_APPROVAL_SENTENCE,
  teamPersonaPrompt
} from './agentTeamPersonas'
import type { AgentTeamRuntime } from './agentTeamRuntime'
import { authorizeMagicPotMcpToolInvocation } from '../mcp/platform/runtime'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'

const url = 'file:///D:/owned/app/out/renderer/index.html#/canvas?id=owned-project'
const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'owned-project',
  threadId: 'pane-a'
} as const
const scope = buildCanvasThreadStorageScope(route.scopeId, route.threadId)
const leadTeam: LLMTeamIdentity = { scope, thread: route.threadId, lead: 'lead' }
const invocation = () => ({
  methodName: 'svcLLMProxy.chatStream',
  senderId: 83,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
const memberId = 'member-1'
const memberRow = (patch: Partial<AgentTeamMember> = {}): AgentTeamMember => ({
  id: memberId,
  name: 'helper',
  role: 'fixture role',
  profileId: null,
  state: 'live',
  createdAt: 1,
  ...patch
})
const rosterWith = (
  team: LLMTeamIdentity,
  members: AgentTeamMember[],
  ended = false
): AgentTeamRoster => ({
  version: 1,
  team,
  generation: 0,
  ended,
  members,
  channels: [],
  wires: [],
  origin: 'main'
})
const teamKey = (team: LLMTeamIdentity) => JSON.stringify([team.scope, team.thread, team.lead])
const teamStub = (rosters: Record<string, AgentTeamRoster | undefined> = {}) =>
  ({
    roster: (team: LLMTeamIdentity) => rosters[teamKey(team)],
    section: () => 'TEAM_SECTION_TEXT',
    isLead: (caller: { self: string; team: LLMTeamIdentity }) => caller.self === caller.team.lead,
    leadsLiveTeam: (caller: { team: LLMTeamIdentity }) => Boolean(rosters[teamKey(caller.team)]),
    unwatch: () => false
  }) as unknown as AgentTeamRuntime

const base = (conversationId: string, patch: Partial<LLMChatReq> = {}): LLMChatReq => ({
  route,
  conversationId,
  messages: [{ role: 'user', content: 'Do the work' }],
  ...patch
})
const roleSentence = 'You are team member helper. Your assigned role is: fixture role.'
const memberRequest = (patch: Partial<LLMChatReq> = {}): LLMChatReq =>
  base(memberId, {
    teamMember: {
      scope,
      thread: route.threadId,
      lead: 'lead',
      member: memberId
    },
    systemPrompt: roleSentence,
    ...patch
  })
const openPrepared: Array<{ dispose?: () => void }> = []
const prepare = (req: LLMChatReq, options: Record<string, unknown> = {}) => {
  const prepared = prepareCanvasAgentTools(req, invocation(), {
    local: true,
    terminalEnabled: true,
    ...options
  } as never)
  openPrepared.push(prepared)
  return prepared
}
const promptOf = (prepared: ReturnType<typeof prepare>) =>
  String(prepared.request.systemPrompt ?? '')
const decision = () =>
  authorizeMagicPotMcpToolInvocation({
    actor: 'assistant:owned',
    action: 'tool.invoke',
    target: 'chat.tool.files.write',
    metadata: { route }
  })
const trust = () => {
  const live = Object.assign(new EventEmitter(), {
    id: 83,
    isDestroyed: () => false,
    getURL: () => url
  })
  electron.fromId.mockReturnValue(live)
  electron.parent.mockReturnValue({ isDestroyed: () => false, webContents: live })
  registerMagicAgentTrustedRouteBinding(83, route, {
    trustedUrl: url,
    trustedWebContents: live as never
  })
}
afterEach(() => {
  for (const prepared of openPrepared.splice(0)) prepared.dispose?.()
  electron.fromId.mockReset()
  electron.parent.mockReset()
  clearMagicAgentTrustedRouteBindingsForTest()
})

describe('team persona prompt selection in prepareCanvasAgentTools', () => {
  it('prepends exactly the member persona for a stored preset and leaves the ordinary prompt untouched', () => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'swe' })])
    })
    const prepared = prepare(memberRequest(), { team })
    const control = prepare(memberRequest(), { team: teamStub() })
    const prompt = promptOf(prepared)
    expect(prompt).toBe(`${teamPersonaPrompt('member', 'swe')}\n\n${promptOf(control)}`)
    expect(prompt.startsWith(AGENT_TEAM_COMMON_PERSONA)).toBe(true)
    expect(prompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
    expect(prompt.split(AGENT_TEAM_PRESET_SPECIALIZATIONS.swe)).toHaveLength(2)
    expect(prompt).toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    expect(prompt).not.toContain('leads a team')
    expect(prompt).not.toContain(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE)
    expect(prompt).not.toContain('You are general')
    expect(prompt).toContain(roleSentence)
    expect(prompt).toContain('TEAM_SECTION_TEXT')
    expect(prompt.indexOf(AGENT_TEAM_COMMON_PERSONA)).toBeLessThan(
      prompt.indexOf(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    )
    expect(prompt.indexOf(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)).toBeLessThan(
      prompt.indexOf(AGENT_TEAM_PRESET_SPECIALIZATIONS.swe)
    )
    expect(prompt.indexOf(AGENT_TEAM_PRESET_SPECIALIZATIONS.swe)).toBeLessThan(
      prompt.indexOf(roleSentence)
    )
    expect(prepared.general).toBeUndefined()
    expect(prepared.generalApprovalFree).toBeUndefined()
    expect(prompt).not.toContain(
      'Workspace file writes and edits run directly without per-edit approval prompts.'
    )
    expect(
      prepared
        .toolProvider!.listTools()
        .map((tool) => tool.name)
        .sort()
    ).toEqual(
      control
        .toolProvider!.listTools()
        .map((tool) => tool.name)
        .sort()
    )
    expect(prepared.request.skillRuntime?.bindings?.[0]?.toolNames).toEqual(
      control.request.skillRuntime?.bindings?.[0]?.toolNames
    )
    expect(prepared.toolProvider!.listTools().map((tool) => tool.name)).not.toContain(
      'group_status'
    )
  })

  it('maps all five stored presets to their own specialization exactly once, general only the common block', () => {
    trust()
    for (const preset of AGENT_TEAM_PRESET_NAMES) {
      const team = teamStub({
        [teamKey(leadTeam)]: rosterWith(leadTeam, [
          memberRow({ preset: preset as AgentTeamPresetName })
        ])
      })
      const prompt = promptOf(prepare(memberRequest(), { team }))
      expect(prompt.startsWith(`${teamPersonaPrompt('member', preset)}\n\n`)).toBe(true)
      expect(prompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
      const specialization = AGENT_TEAM_PRESET_SPECIALIZATIONS[preset]
      if (preset === 'general') {
        expect(prompt).toBe(
          `${teamPersonaPrompt('member')}\n\n${promptOf(prepare(memberRequest(), { team: teamStub() }))}`
        )
      } else {
        expect(prompt.split(specialization)).toHaveLength(2)
      }
    }
  })

  it('gives a legacy or custom member the common base only, never a preset from role text or fields', () => {
    trust()
    const team = teamStub({ [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()]) })
    const roleWithPresetText = `${roleSentence} ${AGENT_TEAM_PRESET_SPECIALIZATIONS.swe}`
    const forged = memberRequest({
      systemPrompt: roleWithPresetText,
      assistantPreset: 'swe' as never,
      threadEventOrigin: 'trigger_fire'
    })
    const prompt = promptOf(prepare(forged, { team }))
    expect(prompt.startsWith(`${teamPersonaPrompt('member')}\n\n`)).toBe(true)
    expect(prompt.slice(0, teamPersonaPrompt('member').length)).not.toContain(
      'Software engineering'
    )
    expect(prompt.slice(0, teamPersonaPrompt('member').length)).not.toContain(
      'Understand, then search, then read, then change, then verify'
    )
    expect(teamPersonaPrompt('member')).not.toContain('Understand, then search')
    expect(prompt).toContain(roleSentence)
    expect(prompt).toBe(
      `${teamPersonaPrompt('member')}\n\n${promptOf(prepare(forged, { team: teamStub() }))}`
    )
  })

  it('refuses the member persona when the roster is missing, ended, or the row is not the caller and live', () => {
    trust()
    const cases: Array<Record<string, AgentTeamRoster | undefined>> = [
      {},
      { [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()], true) },
      { [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ state: 'stopped' })]) },
      { [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ id: 'someone-else' })]) }
    ]
    for (const rosters of cases) {
      const team = teamStub(rosters)
      const prompt = promptOf(prepare(memberRequest(), { team }))
      expect(prompt).toBe(promptOf(prepare(memberRequest(), { team: teamStub() })))
      expect(prompt).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    }
  })

  it('uses the lead strict sentence for an admitted automatic turn of a live roster lead and generic for others', () => {
    trust()
    const team = teamStub({ [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()]) })
    for (const admittedEventType of ['trigger_fire', 'job_done', 'team_message'] as const) {
      const control = prepare(base('lead'), { team })
      const prompt = promptOf(prepare(base('lead'), { team, admittedEventType }))
      expect(prompt).toBe(`${teamPersonaPrompt('lead-auto')}\n\n${promptOf(control)}`)
      expect(prompt).toContain(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE)
      expect(prompt).not.toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    }
    const ended = teamStub({ [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()], true) })
    expect(
      promptOf(prepare(base('lead'), { team: ended, admittedEventType: 'trigger_fire' }))
    ).toBe(
      `${teamPersonaPrompt('automatic')}\n\n${promptOf(prepare(base('lead'), { team: ended }))}`
    )
    const plain = teamStub()
    const plainPrompt = promptOf(
      prepare(base('plain-1'), { team: plain, admittedEventType: 'job_done' })
    )
    expect(plainPrompt).toBe(
      `${teamPersonaPrompt('automatic')}\n\n${promptOf(prepare(base('plain-1'), { team: plain }))}`
    )
    expect(plainPrompt).not.toContain('leads a team')
    const noTeamOption = promptOf(prepare(base('plain-1'), { admittedEventType: 'team_message' }))
    expect(noTeamOption.startsWith(`${teamPersonaPrompt('automatic')}\n\n`)).toBe(true)
  })

  it('adds no persona without admitted-event evidence even when raw origin or assistantPreset fields claim one', () => {
    trust()
    const team = teamStub({ [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()]) })
    const forged = base('lead', {
      threadEventOrigin: 'trigger_fire',
      assistantPreset: 'general',
      systemPrompt: 'user text'
    })
    const prepared = prepare(forged, { team, general: () => {} })
    const prompt = promptOf(prepared)
    expect(prompt).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    expect(prompt).not.toContain(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE)
    expect(prompt).not.toContain('You are general')
    expect(prepared.general).toBeUndefined()
    const plainForged = base('plain-1', {
      threadEventOrigin: 'trigger_fire',
      assistantPreset: 'swe' as never
    })
    const plainPrompt = promptOf(prepare(plainForged, { team: teamStub() }))
    expect(plainPrompt).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    expect(plainPrompt).not.toContain('Software engineering')
  })

  it('ignores drive_ready and unknown admitted types for persona selection', () => {
    trust()
    const team = teamStub({ [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()]) })
    const control = promptOf(prepare(base('lead'), { team }))
    expect(promptOf(prepare(base('lead'), { team, admittedEventType: 'drive_ready' }))).toBe(
      control
    )
    expect(promptOf(prepare(base('lead'), { team, admittedEventType: 'mystery' as never }))).toBe(
      control
    )
  })

  it('lets the member branch win over an admitted event: one base, one preset block', () => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'researcher' })])
    })
    const prompt = promptOf(prepare(memberRequest(), { team, admittedEventType: 'team_message' }))
    expect(prompt).toBe(
      `${teamPersonaPrompt('member', 'researcher')}\n\n${promptOf(prepare(memberRequest(), { team: teamStub() }))}`
    )
    expect(prompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
    expect(prompt.split(AGENT_TEAM_PRESET_SPECIALIZATIONS.researcher)).toHaveLength(2)
    expect(prompt).not.toContain('leads a team')
  })

  it('leaves the ordinary general user turn byte-identical', () => {
    trust()
    const team = teamStub({ [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow()]) })
    const general = base('lead', { assistantPreset: 'general', systemPrompt: 'user text' })
    const control = prepare(general, { team, general: () => {} })
    const withEvent = prepare(general, {
      team,
      general: () => {},
      admittedEventType: 'team_message'
    })
    expect(control.general).toBe(true)
    expect(promptOf(withEvent)).toBe(promptOf(control))
    expect(promptOf(withEvent)).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    expect(promptOf(withEvent)).toContain('You are general')
  })

  it.each([
    ['structuredOutput', { structuredOutput: { name: 'out' } }],
    ['comparisonRouting', { comparisonRouting: 'configured' }],
    ['qapp profile', { profileScope: 'qapp' }],
    ['images api mode', { apiMode: 'images' }],
    ['image generation options', { imageGenerationOptions: { enabled: true } }],
    ['image request', { imageRequest: { prompt: 'draw' } }],
    ['skill runtime', { skillRuntime: { bindings: [{ appId: 'restricted', toolNames: [] }] } }],
    ['goal progress token', { goalProgressToken: 'token' }]
  ])('suppresses the persona for an excluded request field: %s', (_name, patch) => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'swe' })])
    })
    const prompt = promptOf(prepare(memberRequest(patch as Partial<LLMChatReq>), { team }))
    expect(prompt).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    expect(prompt).not.toContain('Software engineering')
  })

  it('suppresses the persona for a thread image review hint', () => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'swe' })])
    })
    const prompt = promptOf(
      prepare(memberRequest({ threadImageReview: 'last-output' }), {
        team,
        threadImageReview: 'last-output'
      })
    )
    expect(prompt).not.toContain(AGENT_TEAM_COMMON_PERSONA)
  })

  it('suppresses the persona when a goal progress or goal step option is present', () => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'swe' })])
    })
    const progress = prepare(memberRequest(), {
      team,
      goalProgress: { provider: { listTools: () => [], callTool: vi.fn() }, assertLive: () => {} }
    })
    expect(promptOf(progress)).toBe(roleSentence)
    const step = prepare(memberRequest(), {
      team,
      goalStep: { provider: { listTools: () => [], callTool: vi.fn() }, chargeToolCall: () => {} }
    })
    expect(promptOf(step)).not.toContain(AGENT_TEAM_COMMON_PERSONA)
  })

  it('never adds the persona for a remote request or a request without a trusted prepared binding', () => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'swe' })])
    })
    const remote = prepareCanvasAgentTools(memberRequest(), invocation(), {
      local: false,
      terminalEnabled: true,
      team
    } as never)
    expect(remote.request.systemPrompt).toBe(roleSentence)
    expect(String(remote.request.systemPrompt ?? '')).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    const untrusted = prepareCanvasAgentTools(memberRequest(), undefined, {
      local: true,
      terminalEnabled: true,
      team
    } as never)
    expect(String(untrusted.request.systemPrompt ?? '')).not.toContain(AGENT_TEAM_COMMON_PERSONA)
  })

  it('keeps the approval-backed admission unchanged for member and automatic persona turns', async () => {
    trust()
    const team = teamStub({
      [teamKey(leadTeam)]: rosterWith(leadTeam, [memberRow({ preset: 'swe' })])
    })
    for (const [req, options] of [
      [memberRequest(), { team }],
      [base('lead'), { team, admittedEventType: 'trigger_fire' }],
      [base('plain-1'), { team: teamStub(), admittedEventType: 'trigger_fire' }]
    ] as Array<[LLMChatReq, Record<string, unknown>]>) {
      const prepared = prepare(req, options)
      expect(prepared.admission).toBeDefined()
      expect(prepared.general).toBeUndefined()
      expect(prepared.generalApprovalFree).toBeUndefined()
      expect(decision().allowed).toBe(false)
      await prepared.admission!.run('files.write', undefined, async () => {
        expect(isCanvasApprovalToolInvocation(route, 'files.write')).toBe(true)
        expect(decision()).toMatchObject({
          allowed: true,
          policyId: 'magicpot-assistant-canvas-approval-required'
        })
      })
      expect(isCanvasApprovalToolInvocation(route, 'files.write')).toBe(false)
      expect(decision().allowed).toBe(false)
      expect(prepared.request.skillRuntime?.bindings?.[0]?.toolNames ?? []).toContain('files.write')
    }
  })
})
