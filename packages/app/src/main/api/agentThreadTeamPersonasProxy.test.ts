import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.unmock('node:fs')
const h = vi.hoisted(() => ({ data: '', senders: new Map<number, unknown>() }))
vi.mock('electron', () => ({
  net: {},
  webContents: { fromId: (id: number) => h.senders.get(id) },
  BrowserWindow: {
    fromWebContents: (sender: unknown) => ({ isDestroyed: () => false, webContents: sender })
  }
}))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => ({ pathMap: { data: h.data } }) }))
vi.mock('../config/config', () => ({
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  onConfigCommitted: vi.fn()
}))
vi.mock(import('@shared/llm'), async (original) => ({
  ...(await original()),
  cliFromProfile: vi.fn()
}))
vi.mock('../assistantRuntime/runtime', () => ({
  getAssistantRuntime: () => ({ listTools: vi.fn(() => []), callTool: vi.fn() })
}))
vi.mock('../mcp/runtime', () => ({ syncMcpClientManager: vi.fn() }))
vi.mock(import('./teamEndStore'), async (original) => ({
  ...(await original()),
  getTeamEndStore: () => ({ assertActive: () => undefined, end: vi.fn() }) as never,
  assertTeamRequestActive: () => undefined
}))
import { buildCanvasThreadStorageScope } from '@shared/agent'
import { AGENT_TEAM_PRESET_NAMES } from '@shared/api/agentTeam'
import {
  formatAgentThreadEventForModel,
  type AgentThreadEventView
} from '@shared/api/agentThreadInbox'
import type { LLMChatReq, LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { cliFromProfile } from '@shared/llm'
import { getConfig } from '../config/config'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import {
  AGENT_TEAM_COMMON_PERSONA,
  AGENT_TEAM_PRESET_SPECIALIZATIONS,
  TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE,
  TEAM_PERSONA_LEAD_APPROVAL_SENTENCE,
  teamPersonaPrompt
} from './agentTeamPersonas'
import { resolveAgentTeamPreset } from './agentTeamPresets'
import type { AgentTeamRuntime } from './agentTeamRuntime'
import { AgentTeamStore, closeAgentTeamStore, initializeAgentTeamStore } from './agentTeamStore'
import type { AgentThreadInbox } from './agentThreadInbox'
import type { AgentThreadTriggers } from './agentThreadTriggers'
import { LLMProxySvcImpl } from './svcLLMProxyImpl'

const url = 'file:///fixture#/canvas?id=project'
const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'project',
  threadId: 'pane'
} as const
const team: LLMTeamIdentity = {
  scope: buildCanvasThreadStorageScope('project', 'pane'),
  thread: 'pane',
  lead: 'lead'
}
const pane = { route, storageScope: team.scope }
const legacyRoute = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'project',
  threadId: 'pane-legacy'
} as const
const legacyTeam: LLMTeamIdentity = {
  scope: buildCanvasThreadStorageScope('project', 'pane-legacy'),
  thread: 'pane-legacy',
  lead: 'lead-legacy'
}
const invoke = (method: string) => ({
  senderId: 1,
  methodName: `svcLLMProxy.${method}`,
  senderUrl: url,
  frameUrl: url,
  isMainFrame: true
})
type Inner = {
  threadInbox: AgentThreadInbox
  threadTriggers: AgentThreadTriggers
  teamRuntime: AgentTeamRuntime
}
let svc: LLMProxySvcImpl
let inner: Inner
let provider: ReturnType<typeof vi.fn>
beforeEach(() => {
  h.data = mkdtempSync(join(realpathSync(tmpdir()), 'team-personas-'))
  const window = Object.assign(new EventEmitter(), {
    id: 1,
    isDestroyed: () => false,
    getURL: () => url
  })
  h.senders.set(1, window)
  registerMagicAgentTrustedRouteBinding(1, route, {
    trustedUrl: url,
    trustedWebContents: window as never
  })
  initializeAgentTeamStore(() => new AgentTeamStore(new MagicAgentEventStore(':memory:')))
  const config = structuredClone(DEFAULT_CONFIG)
  config.llm_config.api_profiles = [
    {
      id: 'profile',
      model_name: 'model',
      base_url: 'https://example.invalid/v1',
      api_key: 'unused'
    }
  ]
  vi.mocked(getConfig).mockReturnValue(config)
  provider = vi.fn(async (_input: unknown) => 'synthetic reply')
  vi.mocked(cliFromProfile)
    .mockReset()
    .mockReturnValue({ chat: provider, supportsNativeTools: false } as never)
  svc = new LLMProxySvcImpl()
  inner = svc as unknown as Inner
})
afterEach(() => {
  vi.restoreAllMocks()
  clearMagicAgentTrustedRouteBindingsForTest()
  h.senders.clear()
  inner.threadInbox.dispose()
  inner.threadTriggers.dispose()
  closeAgentTeamStore()
  rmSync(h.data, { recursive: true, force: true })
})

const spawn = async (preset: string, name: string) =>
  (
    await svc.agentTeamAction(
      { route, conversationId: 'lead', team, action: { kind: 'spawn', configRef: preset, name } },
      invoke('agentTeamAction')
    )
  ).memberId
const waiting = async () =>
  (await svc.listAgentThreadEvents(pane, invoke('listAgentThreadEvents'))).events
const claim = async (event: AgentThreadEventView) =>
  (
    await svc.claimAgentThreadEvent(
      { ...pane, conversationId: event.conversationId, id: event.id },
      invoke('claimAgentThreadEvent')
    )
  ).event!
const baseRequest = (
  conversationId: string,
  content: string,
  patch: Partial<LLMChatReq> = {}
): LLMChatReq => ({
  profileId: 'profile',
  messages: [{ role: 'user', content }],
  route,
  conversationId,
  ...patch
})
const memberTurn = (
  memberId: string,
  content: string,
  roleText: string,
  patch: Partial<LLMChatReq> = {}
): LLMChatReq =>
  baseRequest(memberId, content, {
    teamMember: { ...team, member: memberId },
    systemPrompt: `You are team member. Your assigned role is: ${roleText}`,
    ...patch
  })
const run = async (method: 'chat' | 'chatStream', req: LLMChatReq) =>
  method === 'chat'
    ? svc.chat(req, invoke('chat'))
    : svc.chatStream(req, { onData: vi.fn() } as never, invoke('chatStream'))
const runEvent = async (
  method: 'chat' | 'chatStream',
  event: AgentThreadEventView,
  patch: Partial<LLMChatReq> = {}
) => {
  const { id, lease } = await claim(event)
  return run(method, {
    ...baseRequest(event.conversationId, formatAgentThreadEventForModel(event), patch),
    threadEvent: { id, lease: lease! }
  })
}
const promptAt = (index = 0) =>
  String(
    (provider.mock.calls[index]?.[0] as { systemPrompt?: string } | undefined)?.systemPrompt ?? ''
  )

describe.each([
  { method: 'chat', native: false },
  { method: 'chat', native: true },
  { method: 'chatStream', native: false },
  { method: 'chatStream', native: true }
] as const)('E2b persona prompts through $method (native=$native)', ({ method, native }) => {
  beforeEach(() => {
    vi.mocked(cliFromProfile).mockReturnValue({
      chat: provider,
      supportsNativeTools: native
    } as never)
  })

  it('wakes each stored preset member with its own persona exactly once', async () => {
    for (const preset of AGENT_TEAM_PRESET_NAMES) {
      const id = await spawn(preset, `helper_${preset}`)
      provider.mockClear()
      await run(method, memberTurn(id, `Work for ${preset}`, `${preset} role sentence`))
      const prompt = promptAt()
      expect(prompt.startsWith(`${teamPersonaPrompt('member', preset)}\n\n`)).toBe(true)
      expect(prompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
      expect(prompt).toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
      expect(prompt).not.toContain('leads a team')
      expect(prompt).not.toContain(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE)
      expect(prompt).toContain(`${preset} role sentence`)
      if (preset === 'general') {
        expect(prompt).not.toContain('Software engineering')
        expect(prompt).not.toContain('Understand, then search, then read, then change, then verify')
      } else expect(prompt.split(AGENT_TEAM_PRESET_SPECIALIZATIONS[preset])).toHaveLength(2)
    }
  })

  it('gives a legacy imported member the common base and its old role, never a preset', async () => {
    const roleText = resolveAgentTeamPreset('swe')!.role
    const imported = await svc.importAgentTeam(
      {
        route: legacyRoute,
        conversationId: 'lead-legacy',
        team: legacyTeam,
        snapshot: {
          lead: { id: 'lead-legacy' },
          members: [
            {
              id: 'legacy-1',
              teamLeadId: 'lead-legacy',
              title: 'Legacy',
              teamMemberName: 'legacy',
              teamRole: roleText
            }
          ]
        }
      },
      invoke('importAgentTeam')
    )
    expect(imported.imported).toBe(true)
    await svc.agentTeamAction(
      {
        route: legacyRoute,
        conversationId: 'lead-legacy',
        team: legacyTeam,
        action: { kind: 'start', member: 'legacy' }
      },
      invoke('agentTeamAction')
    )
    provider.mockClear()
    await run(
      method,
      baseRequest('legacy-1', 'Do legacy work', {
        route: legacyRoute,
        teamMember: { ...legacyTeam, member: 'legacy-1' },
        systemPrompt: `You are team member. Your assigned role is: ${roleText}`
      })
    )
    const prompt = promptAt()
    expect(prompt.startsWith(`${teamPersonaPrompt('member')}\n\n`)).toBe(true)
    expect(prompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
    expect(prompt).toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    expect(prompt).not.toContain('leads a team')
    expect(prompt).not.toContain('Software engineering')
    expect(prompt).not.toContain('Understand, then search, then read, then change, then verify')
    expect(prompt).toContain(roleText)
  })

  it('uses the lead strict sentence for a live lead auto turn and the generic one for a plain event', async () => {
    const id = await spawn('general', 'helper')
    const lead = { team, route, self: 'lead' }
    inner.teamRuntime.editWire(lead, { action: 'add', from: 'helper', to: 'lead' })
    inner.teamRuntime.send(lead, 'helper', 'Find the answer')
    const [task] = await waiting()
    expect(task).toMatchObject({ conversationId: id, type: 'team_message', source: 'lead' })
    provider.mockResolvedValueOnce('The answer is 42')
    await runEvent(method, task, { teamMember: { ...team, member: id } })
    const [result] = await waiting()
    expect(result).toMatchObject({ conversationId: 'lead', source: 'helper' })
    provider.mockClear()
    await runEvent(method, result)
    const leadPrompt = promptAt()
    expect(leadPrompt.startsWith(`${teamPersonaPrompt('lead-auto')}\n\n`)).toBe(true)
    expect(leadPrompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
    expect(leadPrompt).toContain(TEAM_PERSONA_LEAD_APPROVAL_SENTENCE)
    expect(leadPrompt).not.toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    inner.threadInbox.enqueue({
      route,
      storageScope: team.scope,
      conversationId: 'plain-1',
      type: 'trigger_fire',
      source: 'timer',
      text: 'Ping from the timer'
    })
    const [ping] = await waiting()
    expect(ping).toMatchObject({ conversationId: 'plain-1', type: 'trigger_fire' })
    provider.mockClear()
    await runEvent(method, ping)
    const plainPrompt = promptAt()
    expect(plainPrompt.startsWith(`${teamPersonaPrompt('automatic')}\n\n`)).toBe(true)
    expect(plainPrompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
    expect(plainPrompt).toContain(TEAM_PERSONA_GENERIC_APPROVAL_SENTENCE)
    expect(plainPrompt).not.toContain('leads a team')
  })

  it('gives plain non-roster triggered, job-done and team-message events the common base only', async () => {
    for (const type of ['trigger_fire', 'job_done', 'team_message'] as const) {
      inner.threadInbox.enqueue({
        route,
        storageScope: team.scope,
        conversationId: `plain-${type}`,
        type,
        source: 'timer',
        text: `Ping ${type}`
      })
      const event = (await waiting()).find((row) => row.conversationId === `plain-${type}`)!
      provider.mockClear()
      await runEvent(method, event)
      const prompt = promptAt()
      expect(prompt.startsWith(`${teamPersonaPrompt('automatic')}\n\n`)).toBe(true)
      expect(prompt.split(AGENT_TEAM_COMMON_PERSONA)).toHaveLength(2)
      expect(prompt).not.toContain('leads a team')
      expect(prompt).not.toContain('Software engineering')
    }
  })

  it('never adds persona from forged origin or assistantPreset fields', async () => {
    const id = await spawn('swe', 'helper')
    provider.mockClear()
    await run(
      method,
      baseRequest('plain-forged', 'hello', {
        threadEventOrigin: 'trigger_fire',
        assistantPreset: 'general'
      })
    )
    expect(promptAt()).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    expect(promptAt()).not.toContain('You are general')
    provider.mockClear()
    await run(
      method,
      baseRequest('lead', 'triggered but unclaimed', {
        threadEventOrigin: 'trigger_fire',
        assistantPreset: 'general'
      })
    )
    expect(promptAt()).not.toContain(AGENT_TEAM_COMMON_PERSONA)
    expect(promptAt()).not.toContain('You are general')
    provider.mockClear()
    await run(method, memberTurn(id, 'Do the work', 'swe role', { assistantPreset: 'general' }))
    const memberPrompt = promptAt()
    expect(memberPrompt.startsWith(`${teamPersonaPrompt('member', 'swe')}\n\n`)).toBe(true)
    expect(memberPrompt).not.toContain('You are general')
  })
})
