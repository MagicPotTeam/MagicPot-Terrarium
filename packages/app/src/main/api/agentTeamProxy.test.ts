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
vi.mock('./agentThreadScope', () => ({
  authorizeAgentThreadScope: (
    _scope: unknown,
    invocation: { senderId: number; methodName: string } | undefined,
    method: string
  ) => {
    if (invocation?.methodName !== `svcLLMProxy.${method}`) throw Error('unauthorized')
    return invocation.senderId
  }
}))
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
import { DEFAULT_CONFIG } from '@shared/config/config'
import {
  formatAgentThreadEventForModel,
  type AgentThreadEventView
} from '@shared/api/agentThreadInbox'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import { cliFromProfile } from '@shared/llm'
import { getConfig } from '../config/config'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import type { AgentTeamRuntime } from './agentTeamRuntime'
import { AgentTeamStore, closeAgentTeamStore, initializeAgentTeamStore } from './agentTeamStore'
import type { AgentThreadInbox } from './agentThreadInbox'
import type { AgentThreadTriggers } from './agentThreadTriggers'
import { LLMProxySvcImpl } from './svcLLMProxyImpl'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'project',
  threadId: 'pane'
} as const
const team = { scope: 'project.pane', thread: 'pane', lead: 'lead' }
const pane = { route, storageScope: team.scope }
const invoke = (method: string) => ({
  senderId: 1,
  methodName: `svcLLMProxy.${method}`,
  senderUrl: 'file:///fixture',
  frameUrl: 'file:///fixture',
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
  h.data = mkdtempSync(join(realpathSync(tmpdir()), 'team-turns-'))
  const window = Object.assign(new EventEmitter(), {
    id: 1,
    isDestroyed: () => false,
    getURL: () => 'file:///fixture'
  })
  h.senders.set(1, window)
  registerMagicAgentTrustedRouteBinding(1, route, {
    trustedUrl: 'file:///fixture',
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

const action = (kind: 'start' | 'stop', member: string) =>
  svc.agentTeamAction(
    { route, conversationId: 'lead', team, action: { kind, member } },
    invoke('agentTeamAction')
  )
const spawn = async (name: string) =>
  (
    await svc.agentTeamAction(
      { route, conversationId: 'lead', team, action: { kind: 'spawn', configRef: 'general', name } },
      invoke('agentTeamAction')
    )
  ).memberId
const waiting = async () => (await svc.listAgentThreadEvents(pane, invoke('listAgentThreadEvents'))).events
const claim = async (event: AgentThreadEventView) =>
  (
    await svc.claimAgentThreadEvent(
      { ...pane, conversationId: event.conversationId, id: event.id },
      invoke('claimAgentThreadEvent')
    )
  ).event!
const request = (conversationId: string, content: string): LLMChatReq => ({
  profileId: 'profile',
  messages: [{ role: 'user', content }],
  route,
  conversationId,
  ...(conversationId === 'lead' ? {} : { teamMember: { ...team, member: conversationId } })
})
/** One waiting event runs as a turn of its own session, the way the renderer's pump runs it. */
const run = async (method: 'chat' | 'chatStream', event: AgentThreadEventView) => {
  const { id, lease } = await claim(event)
  const req = {
    ...request(event.conversationId, formatAgentThreadEventForModel(event)),
    threadEvent: { id, lease: lease! }
  }
  return method === 'chat'
    ? svc.chat(req, invoke('chat'))
    : svc.chatStream(req, { onData: vi.fn() } as never, invoke('chatStream'))
}

describe.each(['chat', 'chatStream'] as const)('a team at work (%s)', (method) => {
  it('wakes the member with its task and the lead with the result', async () => {
    const id = await spawn('helper')
    const lead = { team, route, self: 'lead' }
    inner.teamRuntime.editWire(lead, { action: 'add', from: 'helper', to: 'lead' })
    inner.teamRuntime.send(lead, 'helper', 'Find the answer')
    const [task] = await waiting()
    expect(task).toMatchObject({ conversationId: id, type: 'team_message', source: 'lead' })
    provider.mockResolvedValueOnce('The answer is 42')
    await run(method, task)
    expect(JSON.stringify(provider.mock.calls[0])).toContain('Find the answer')
    const [result] = await waiting()
    expect(result).toMatchObject({
      conversationId: 'lead',
      source: 'helper',
      text: '[output-wire from helper] The answer is 42'
    })
    await run(method, result)
    expect(JSON.stringify(provider.mock.calls[1])).toContain('The answer is 42')
    expect(await waiting()).toEqual([])
  })

  it('sends nothing along a wire when the turn failed', async () => {
    const id = await spawn('helper')
    inner.teamRuntime.editWire(
      { team, route, self: 'lead' },
      { action: 'add', from: 'helper', to: 'lead' }
    )
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    provider.mockRejectedValue(new Error('synthetic failure'))
    const req = request(id, 'hello')
    await (method === 'chat'
      ? svc.chat(req, invoke('chat')).catch(() => undefined)
      : svc.chatStream(req, { onData: vi.fn() } as never, invoke('chatStream')))
    expect(provider).toHaveBeenCalled()
    expect(await waiting()).toEqual([])
  })
})

describe('stopping a member', () => {
  it('holds its messages, refuses its turns, and runs them after the user starts it', async () => {
    const id = await spawn('helper')
    inner.teamRuntime.send({ team, route, self: 'lead' }, 'helper', 'Later please')
    const [event] = await waiting()
    await action('stop', 'helper')
    expect(await waiting()).toEqual([])
    expect(await claim(event)).toBeUndefined()
    await expect(svc.chat(request(id, 'hi'), invoke('chat'))).rejects.toThrow('not live')
    expect(provider).not.toHaveBeenCalled()
    await action('start', 'helper')
    expect((await waiting()).map((row) => row.id)).toEqual([event.id])
    await run('chat', event)
    expect(provider).toHaveBeenCalledOnce()
  })

  it('ends the running turn of a stopped member', async () => {
    const id = await spawn('helper')
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    provider.mockImplementation(
      (input: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => reject(input.signal!.reason))
          started()
        })
    )
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const turn = svc.chat(request(id, 'work'), invoke('chat'))
    const failed = expect(turn).rejects.toThrow('Team member stopped.')
    await running
    await action('stop', 'helper')
    await failed
  })
})

describe('the renderer side', () => {
  it('lists the pane once per change and only with its own method', async () => {
    const list = (since?: string) =>
      svc.listAgentTeams(
        { ...pane, conversationId: 'lead', ...(since ? { since } : {}) },
        invoke('listAgentTeams')
      )
    await spawn('helper')
    const first = await list()
    expect(first.teams).toHaveLength(1)
    expect(first.teams![0].roster.members[0]).toMatchObject({ name: 'helper', state: 'live' })
    expect(await list(first.version)).toEqual({ version: first.version })
    await action('stop', 'helper')
    expect((await list(first.version)).teams![0].roster.members[0].state).toBe('stopped')
    await expect(
      svc.listAgentTeams({ ...pane, conversationId: 'lead' }, invoke('chat'))
    ).rejects.toThrow('unauthorized')
    await expect(
      svc.listAgentTeams(
        { ...pane, storageScope: 'other.pane', conversationId: 'lead' },
        invoke('listAgentTeams')
      )
    ).rejects.toThrow('denied')
  })

  it('takes no team command from a member conversation', async () => {
    const id = await spawn('helper')
    await expect(
      svc.agentTeamAction(
        { route, conversationId: id, team, action: { kind: 'stop', member: 'helper' } },
        invoke('agentTeamAction')
      )
    ).rejects.toThrow('denied')
  })
})
