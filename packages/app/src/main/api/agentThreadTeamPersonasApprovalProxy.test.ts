import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({
  data: '',
  fromId: vi.fn(),
  parent: vi.fn(),
  fetch: vi.fn(),
  runtime: undefined as import('../assistantRuntime/runtime').AssistantRuntime | undefined
}))
vi.mock('electron', () => ({
  net: {},
  app: { getPath: () => h.data, getAppPath: () => process.cwd(), isReady: () => true },
  webContents: { fromId: h.fromId },
  BrowserWindow: { fromWebContents: h.parent }
}))
vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => ({
    ...DEFAULT_BUILD_ENV,
    pathMap: { data: h.data, file: h.data, resources: '' }
  })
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
vi.mock(import('./teamEndStore'), async (original) => ({
  ...(await original()),
  getTeamEndStore: () => ({ assertActive: () => undefined, end: vi.fn() }) as never,
  assertTeamRequestActive: () => undefined
}))

import { buildCanvasThreadStorageScope } from '@shared/agent'
import { formatAgentThreadEventForModel } from '@shared/api/agentThreadInbox'
import type { LLMChatParams, LLMChatResult } from '@shared/llm/types'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { cliFromProfile } from '@shared/llm'
import { getConfig } from '../config/config'
import * as runtimeModule from '../assistantRuntime/runtime'
import { AssistantRuntime } from '../assistantRuntime/runtime'
import { AssistantSessionStore } from '../assistantRuntime/sessionStore'
import {
  buildAssistantContextSnapshot,
  ensureAssistantWorkspaceBinding,
  ensureAssistantWorkspaceState,
  getAssistantWorkspaceState,
  persistAssistantContextSnapshot
} from '../assistantRuntime/workspace'
import { LLMProxySvcImpl } from './svcLLMProxyImpl'
import { AgentTeamStore, closeAgentTeamStore, initializeAgentTeamStore } from './agentTeamStore'
import type { AgentThreadInbox } from './agentThreadInbox'
import { APPROVAL_DENIED_NOTE, DENIED_CALL_REFUSAL } from './agentToolFeedback'
import { teamPersonaPrompt } from './agentTeamPersonas'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import {
  getAssistantTerminalPolicyRuntime,
  closeAssistantTerminalPolicyRuntime
} from '../magicAgentPlatform2/productionRuntime'
import { stopMcpClientManager } from '../mcp/runtime'
import { stopMagicPotMcpPlatformRuntime } from '../mcp/platform/runtime'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'persona-approval-project',
  threadId: 'pane'
} as const
const scope = { route, conversationId: 'persona-approval-chat' }
const storageScope = buildCanvasThreadStorageScope(route.scopeId, route.threadId)
const url = 'file:///D:/owned/app/index.html#/canvas?id=persona-approval-project'
const invoke = (name: string) => ({
  methodName: `svcLLMProxy.${name}`,
  senderId: 96,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
let sender: EventEmitter, root: string, store: AssistantSessionStore, service: LLMProxySvcImpl

beforeEach(async () => {
  h.data = await fs.realpath(await createNodeTestArtifactDir('proxy-persona-approval'))
  const config = structuredClone(DEFAULT_CONFIG)
  config.mcp_config.client.servers = []
  config.llm_config.api_profiles = [
    {
      id: 'agent-profile',
      model_name: 'Agent Model',
      base_url: 'https://model.example/v1',
      api_key: 'not-used'
    }
  ]
  vi.mocked(getConfig).mockReturnValue(config)
  vi.stubEnv('MAGICPOT_MCP_STDIO_SERVER', '')
  h.fetch.mockReset().mockRejectedValue(Error('This fixture must not use the network.'))
  vi.stubGlobal('fetch', h.fetch)
  sender = Object.assign(new EventEmitter(), {
    id: 96,
    isDestroyed: () => false,
    getURL: () => url
  })
  registerMagicAgentTrustedRouteBinding(96, route, {
    trustedUrl: url,
    trustedWebContents: sender as never
  })
  h.fromId.mockReturnValue(sender)
  h.parent.mockReturnValue({ isDestroyed: () => false, webContents: sender })
  store = new AssistantSessionStore(path.join(h.data, 'sessions.json'))
  h.runtime = new AssistantRuntime({
    sessionStore: store,
    configProvider: getConfig,
    chatService: { chat: vi.fn() }
  })
  vi.spyOn(runtimeModule, 'getAssistantRuntime').mockReturnValue(h.runtime)
  root = await fs.realpath((await ensureAssistantWorkspaceState(route)).workspaceRootDir)
  const ws = getAssistantWorkspaceState(route)
  await ensureAssistantWorkspaceBinding(ws, route)
  await persistAssistantContextSnapshot(
    ws,
    buildAssistantContextSnapshot(route, getConfig(), ws.workspaceId)
  )
  // Only the registry's test auto-grant branch is disabled; the real production policy runs.
  getAssistantTerminalPolicyRuntime()
  vi.stubEnv('NODE_ENV', 'production')
  initializeAgentTeamStore(() => new AgentTeamStore(new MagicAgentEventStore(':memory:')))
  service = new LLMProxySvcImpl()
})
afterEach(async () => {
  sender?.emit('did-start-navigation')
  closeAssistantTerminalPolicyRuntime()
  closeAgentTeamStore()
  const inner = service as unknown as {
    threadInbox?: AgentThreadInbox
    threadTriggers?: { dispose(): void }
  }
  inner?.threadInbox?.dispose()
  inner?.threadTriggers?.dispose()
  await service?.cancelConversation(
    { conversationId: scope.conversationId },
    invoke('cancelConversation')
  )
  await h.runtime?.flush()
  await stopMcpClientManager()
  await stopMagicPotMcpPlatformRuntime()
  clearMagicAgentTrustedRouteBindingsForTest()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  h.runtime = undefined
  await fs.rm(h.data, { recursive: true, force: true })
  vi.clearAllMocks()
})
vi.setConfig({ testTimeout: 30_000 })

type SeenStep = Record<string, unknown>

/**
 * Model script for a denied write followed by a repeat of the same call and an unrelated read:
 * step 1 asks to edit (real approval prompt), step 2 repeats it (must be refused without a
 * second prompt), step 3 reads another file, step 4 answers. Every provider prompt is recorded.
 */
const makeDeniedWriteChat = (options: {
  prompts: string[]
  seen: SeenStep[]
  file: string
  editArgs: Record<string, unknown>
  otherFile: string
}) => {
  const chat = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
    const step = chat.mock.calls.length
    options.prompts.push(String(input.systemPrompt ?? ''))
    if (step > 1) {
      const raw = String(input.toolTurns!.at(-1)!.results[0]!.output)
      options.seen.push(JSON.parse(raw))
    }
    const script: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'files.edit', args: options.editArgs },
      { name: 'files.edit', args: options.editArgs },
      { name: 'files.read', args: { path: options.otherFile } }
    ]
    if (step > script.length) {
      expect(await fs.readFile(options.file, 'utf8')).toBe('original\n')
      return { content: 'I asked once and read something else.', finishReason: 'stop' }
    }
    const call = script[step - 1]
    const wire = input.tools!.findIndex((tool) => tool.name === call.name)
    expect(wire).toBeGreaterThanOrEqual(0)
    return {
      content: '',
      toolCalls: [
        {
          id: `step-${step}`,
          name: call.name,
          wireName: `mp_tool_${wire}`,
          arguments: JSON.stringify(call.args)
        }
      ]
    }
  })
  return chat
}

const expectDeniedOutputs = (seen: SeenStep[]) => {
  expect(seen[0]).toEqual({
    error: {
      message: 'Terminal execution was denied by the user.',
      code: 'TERMINAL_APPROVAL_DENIED'
    },
    note: APPROVAL_DENIED_NOTE
  })
  expect(seen[1]).toEqual({ error: { message: DENIED_CALL_REFUSAL } })
}

const denyPendingApproval = async (pending: Promise<{ content: string }>) => {
  const policy = getAssistantTerminalPolicyRuntime()
  await vi.waitFor(() => expect(policy.listPendingTerminalApprovals()).toHaveLength(1), {
    timeout: 10_000
  })
  const approval = policy.listPendingTerminalApprovals()[0]
  policy.resolvePendingTerminalApproval({
    approvalId: approval.approvalId,
    expectedRevision: approval.revision,
    approved: false
  })
  expect((await pending).content).toBe('I asked once and read something else.')
  expect(policy.listPendingTerminalApprovals()).toEqual([])
}

describe('E2b persona turns keep the real write approval, denial and refusal rules (native tools)', () => {
  it('a member turn with a stored preset asks real approval, denial writes nothing and is not retried or rerouted', async () => {
    const team = { scope: storageScope, thread: route.threadId, lead: scope.conversationId }
    const spawned = await service.agentTeamAction(
      {
        route,
        conversationId: scope.conversationId,
        team,
        action: { kind: 'spawn', configRef: 'swe', name: 'helper' }
      },
      invoke('agentTeamAction')
    )
    const memberId = spawned.memberId
    const file = path.join(root, 'member-denied.txt')
    const other = path.join(root, 'member-other.txt')
    await fs.writeFile(file, 'original\n')
    await fs.writeFile(other, 'other-member\n')
    const editArgs = {
      path: 'member-denied.txt',
      expectedSha256: hash('original\n'),
      replacements: [{ old: 'original', new: 'changed', expectedOccurrences: 1 }]
    }
    const policy = getAssistantTerminalPolicyRuntime()
    const approvalPrompts = vi.spyOn(policy, 'requestTerminalApproval')
    const runtimeCalls = vi.spyOn(h.runtime!, 'callTool')
    const prompts: string[] = []
    const seen: SeenStep[] = []
    const chat = makeDeniedWriteChat({
      prompts,
      seen,
      file,
      editArgs,
      otherFile: 'member-other.txt'
    })
    vi.mocked(cliFromProfile).mockReturnValue({
      chat,
      supportsNativeTools: true,
      supportsIsolatedReadOnlyTurns: true
    } as never)
    const request: LLMChatReq = {
      ...scope,
      conversationId: memberId,
      teamMember: { ...team, member: memberId },
      profileId: 'agent-profile',
      systemPrompt: 'You are team member helper. Your assigned role is: fixture role.',
      messages: [{ role: 'user', content: 'Edit it.' }]
    }
    await denyPendingApproval(service.chat(request, invoke('chat')))
    expect(approvalPrompts).toHaveBeenCalledOnce()
    expect(runtimeCalls).toHaveBeenCalledTimes(2)
    expect(chat).toHaveBeenCalledTimes(4)
    expect(await fs.readFile(file, 'utf8')).toBe('original\n')
    expectDeniedOutputs(seen)
    expect(JSON.stringify(seen[2])).toContain('other-member')
    const persona = teamPersonaPrompt('member', 'swe')
    for (const prompt of prompts) {
      expect(prompt.startsWith(`${persona}\n\n`)).toBe(true)
      expect(prompt).not.toContain('leads a team')
      expect(prompt).toContain('You are team member helper. Your assigned role is: fixture role.')
    }
  })

  it('a MAIN-admitted automatic turn asks real approval, denial writes nothing and is not retried or rerouted', async () => {
    const file = path.join(root, 'auto-denied.txt')
    const other = path.join(root, 'auto-other.txt')
    await fs.writeFile(file, 'original\n')
    await fs.writeFile(other, 'other-auto\n')
    const editArgs = {
      path: 'auto-denied.txt',
      expectedSha256: hash('original\n'),
      replacements: [{ old: 'original', new: 'changed', expectedOccurrences: 1 }]
    }
    const pane = { route, storageScope }
    const inbox = (service as unknown as { threadInbox: AgentThreadInbox }).threadInbox
    inbox.enqueue({
      route,
      storageScope,
      conversationId: scope.conversationId,
      type: 'trigger_fire',
      source: 'timer',
      text: 'Edit the file.'
    })
    const [event] = (await service.listAgentThreadEvents(pane, invoke('listAgentThreadEvents')))
      .events
    expect(event).toMatchObject({ conversationId: scope.conversationId, type: 'trigger_fire' })
    const claimed = (
      await service.claimAgentThreadEvent(
        { ...pane, conversationId: scope.conversationId, id: event.id },
        invoke('claimAgentThreadEvent')
      )
    ).event!
    const policy = getAssistantTerminalPolicyRuntime()
    const approvalPrompts = vi.spyOn(policy, 'requestTerminalApproval')
    const runtimeCalls = vi.spyOn(h.runtime!, 'callTool')
    const prompts: string[] = []
    const seen: SeenStep[] = []
    const chat = makeDeniedWriteChat({
      prompts,
      seen,
      file,
      editArgs,
      otherFile: 'auto-other.txt'
    })
    vi.mocked(cliFromProfile).mockReturnValue({
      chat,
      supportsNativeTools: true,
      supportsIsolatedReadOnlyTurns: true
    } as never)
    const request: LLMChatReq = {
      route,
      conversationId: scope.conversationId,
      profileId: 'agent-profile',
      messages: [{ role: 'user', content: formatAgentThreadEventForModel(event) }],
      threadEvent: { id: claimed.id, lease: claimed.lease! }
    }
    await denyPendingApproval(service.chat(request, invoke('chat')))
    expect(approvalPrompts).toHaveBeenCalledOnce()
    expect(runtimeCalls).toHaveBeenCalledTimes(2)
    expect(chat).toHaveBeenCalledTimes(4)
    expect(await fs.readFile(file, 'utf8')).toBe('original\n')
    expectDeniedOutputs(seen)
    expect(JSON.stringify(seen[2])).toContain('other-auto')
    const persona = teamPersonaPrompt('automatic')
    for (const prompt of prompts) {
      expect(prompt.startsWith(`${persona}\n\n`)).toBe(true)
      expect(prompt).toContain(
        'In this turn each write, edit or command asks the user for approval; a refused action must not be repeated or rerouted.'
      )
      expect(prompt).not.toContain('leads a team')
      expect(prompt).not.toContain('Software engineering')
    }
  })
})
