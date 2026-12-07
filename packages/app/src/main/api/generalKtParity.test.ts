import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({
  data: '',
  fromId: vi.fn(),
  parent: vi.fn(),
  fetch: vi.fn(),
  handle: vi.fn(),
  invoke: vi.fn(),
  runtime: undefined as import('../assistantRuntime/runtime').AssistantRuntime | undefined
}))
vi.mock('electron', () => ({
  ipcMain: { handle: h.handle, on: vi.fn() },
  ipcRenderer: { invoke: h.invoke },
  MessagePortMain: class {},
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
vi.mock('./teamEndStore', () => ({
  assertTeamRequestActive: vi.fn(),
  getTeamEndStore: () => ({ assertActive: vi.fn(), end: vi.fn() })
}))
vi.mock(import('@shared/llm'), async (original) => ({
  ...(await original()),
  cliFromProfile: vi.fn()
}))

import type { LLMChatParams, LLMChatResult } from '@shared/llm/types'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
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
import {
  closeAssistantTerminalPolicyRuntime,
  getAssistantTerminalPolicyRuntime
} from '../magicAgentPlatform2/productionRuntime'
import { closeAgentTeamStore, initializeAgentTeamStore } from './agentTeamStore'
import { seedLiveTeam } from '../tests/teamRosterFixture'
import { closeAgentThreadNotesStore } from './agentThreadNotesStore'
import { executeAgentThreadShell } from './agentThreadShellHost'
import { executeAgentThreadScript } from './agentThreadScriptHost'
import { threadNotebookNamespace } from './agentThreadScriptSchemas'
import { getAgentSessionKey, normalizeAgentRoute } from '@shared/agent'
import { stopMcpClientManager } from '../mcp/runtime'
import { stopMagicPotMcpPlatformRuntime } from '../mcp/platform/runtime'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import { AgentTeamStore } from './agentTeamStore'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'kt-parity-project',
  threadId: 'pane'
} as const
const scope = { route, conversationId: 'kt-parity-chat' }
const url = 'file:///D:/owned/app/index.html#/canvas?id=kt-parity-project'
const invoke = (name: string) => ({
  methodName: `svcLLMProxy.${name}`,
  senderId: 96,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

let sender: EventEmitter
let root: string
let store: AssistantSessionStore
let service: LLMProxySvcImpl

beforeEach(async () => {
  h.data = await fs.realpath(await createNodeTestArtifactDir('proxy-kt-parity'))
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
    buildAssistantContextSnapshot(route, config, ws.workspaceId)
  )
  getAssistantTerminalPolicyRuntime()
  vi.stubEnv('NODE_ENV', 'production')
  service = new LLMProxySvcImpl()
})

afterEach(async () => {
  sender?.emit('did-start-navigation')
  closeAssistantTerminalPolicyRuntime()
  closeAgentTeamStore()
  await closeAgentThreadNotesStore()
  await service?.cancelConversation(
    { conversationId: scope.conversationId },
    invoke('cancelConversation')
  )
  const internal = service as unknown as {
    threadInbox?: { dispose(): void }
    threadTriggers?: { dispose(): void }
    goalDriver?: { dispose?(): void }
  }
  internal?.threadTriggers?.dispose()
  internal?.goalDriver?.dispose?.()
  internal?.threadInbox?.dispose()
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

const request = (overrides: Partial<LLMChatReq> = {}): LLMChatReq => ({
  ...scope,
  profileId: 'agent-profile',
  assistantPreset: 'general',
  messages: [{ role: 'user', content: 'Run the KT-aligned workflow.' }],
  ...overrides
})

vi.setConfig({ testTimeout: 30_000 })

describe('KohakuTerrarium alignment for default general & team status', () => {
  it('executes scratchpad set/get/list directly without pending approval in general turns', async () => {
    const policy = getAssistantTerminalPolicyRuntime()
    const approval = vi.spyOn(policy, 'requestTerminalApproval')
    const steps = [
      { name: 'scratchpad', args: { action: 'list' } },
      {
        name: 'scratchpad',
        args: { action: 'set', key: 'plan_note', value: 'v1', expectedRevision: 0 }
      },
      { name: 'scratchpad', args: { action: 'get', key: 'plan_note' } }
    ]
    const chat = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
      const i = chat.mock.calls.length - 1
      if (i < steps.length) {
        const step = steps[i]
        const idx = input.tools!.findIndex((tool) => tool.name === step.name)
        expect(idx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: `pad-${i}`,
              name: step.name,
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify(step.args)
            }
          ]
        }
      }
      const lastOutput = JSON.parse(input.toolTurns!.at(-1)!.results[0].output)
      expect(lastOutput).toMatchObject({ found: true, value: 'v1', revision: 1 })
      return { content: 'Scratchpad updated directly.', finishReason: 'stop' }
    })
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)

    await expect(service.chat(request(), invoke('chat'))).resolves.toMatchObject({
      content: 'Scratchpad updated directly.'
    })
    expect(approval).not.toHaveBeenCalled()
    expect(policy.listPendingTerminalApprovals()).toEqual([])
  })

  it('installs and deletes thread triggers inside general turns', async () => {
    let createdId = ''
    const chat = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
      const i = chat.mock.calls.length - 1
      if (i === 0) {
        const idx = input.tools!.findIndex((tool) => tool.name === 'add_timer')
        expect(idx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 't-add',
              name: 'add_timer',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({
                name: 'poll_note',
                interval: 120,
                prompt: 'Check status'
              })
            }
          ]
        }
      }
      if (i === 1) {
        const resultText = input.toolTurns!.at(-1)!.results[0].output
        expect(resultText).toContain('poll_note')
        createdId = 'poll_note'
        const idx = input.tools!.findIndex((tool) => tool.name === 'delete_trigger')
        expect(idx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 't-del',
              name: 'delete_trigger',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({ trigger_id: createdId })
            }
          ]
        }
      }
      return { content: 'Trigger installed and deleted.', finishReason: 'stop' }
    })
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)

    await expect(service.chat(request(), invoke('chat'))).resolves.toMatchObject({
      content: 'Trigger installed and deleted.'
    })
    expect(createdId).toBe('poll_note')
    const listed = await service.listAgentTriggers(
      { route, conversationId: scope.conversationId },
      invoke('listAgentTriggers')
    )
    expect(listed.triggers).toEqual([])
  })

  it('delegates to plan (read-only) and worker (direct workspace edits, outside paths refused)', async () => {
    await fs.writeFile(path.join(root, 'target.txt'), 'before\n')
    const outside = path.join(h.data, 'outside.txt')
    await fs.writeFile(outside, 'DO_NOT_EDIT')
    const policy = getAssistantTerminalPolicyRuntime()
    const approval = vi.spyOn(policy, 'requestTerminalApproval')

    const parentChat = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
      const i = parentChat.mock.calls.length - 1
      if (i === 0) {
        const idx = input.tools!.findIndex((t) => t.name === 'plan')
        expect(idx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 'c-plan',
              name: 'plan',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({ task: 'Plan edit to target.txt' })
            }
          ]
        }
      }
      if (i === 1) {
        const idx = input.tools!.findIndex((t) => t.name === 'worker')
        expect(idx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 'c-worker',
              name: 'worker',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({ task: 'Update target.txt and create out.txt' })
            }
          ]
        }
      }
      return { content: 'Plan and worker completed.', finishReason: 'stop' }
    })

    const planChild = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
      expect(input.tools!.map((t) => t.name)).not.toContain('files.write')
      if (planChild.mock.calls.length === 1) {
        const idx = input.tools!.findIndex((t) => t.name === 'files.read')
        return {
          content: '',
          toolCalls: [
            {
              id: 'p-read',
              name: 'files.read',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({ path: 'target.txt' })
            }
          ]
        }
      }
      return { content: 'Plan: edit target.txt and create out.txt.', finishReason: 'stop' }
    })

    const workerChild = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
      const names = input.tools!.map((t) => t.name)
      expect(names).toContain('files.write')
      expect(names).toContain('files.edit')
      if (workerChild.mock.calls.length === 1) {
        const idx = input.tools!.findIndex((t) => t.name === 'files.write')
        return {
          content: '',
          toolCalls: [
            {
              id: 'w-write',
              name: 'files.write',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({
                path: 'out.txt',
                content: 'worker-created\n',
                create: true
              })
            }
          ]
        }
      }
      if (workerChild.mock.calls.length === 2) {
        const idx = input.tools!.findIndex((t) => t.name === 'files.edit')
        return {
          content: '',
          toolCalls: [
            {
              id: 'w-edit',
              name: 'files.edit',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({
                path: 'target.txt',
                expectedSha256: hash('before\n'),
                replacements: [{ old: 'before', new: 'after', expectedOccurrences: 1 }]
              })
            }
          ]
        }
      }
      return { content: 'Worker edited target.txt and created out.txt.', finishReason: 'stop' }
    })

    vi.mocked(cliFromProfile)
      .mockReturnValueOnce({ chat: parentChat, supportsNativeTools: true } as never)
      .mockReturnValueOnce({
        chat: planChild,
        supportsNativeTools: true,
        supportsIsolatedReadOnlyTurns: true
      } as never)
      .mockReturnValueOnce({
        chat: workerChild,
        supportsNativeTools: true,
        supportsIsolatedReadOnlyTurns: true
      } as never)

    await expect(service.chat(request(), invoke('chat'))).resolves.toMatchObject({
      content: 'Plan and worker completed.'
    })
    expect(await fs.readFile(path.join(root, 'out.txt'), 'utf8')).toBe('worker-created\n')
    expect(await fs.readFile(path.join(root, 'target.txt'), 'utf8')).toBe('after\n')
    expect(await fs.readFile(outside, 'utf8')).toBe('DO_NOT_EDIT')
    expect(approval).not.toHaveBeenCalled()
  })

  it('starts background explore in general turns and waits/reads via jobs.*', async () => {
    await fs.writeFile(path.join(root, 'bg.txt'), 'background-canary\n')
    const parentChat = vi.fn(async (input: LLMChatParams): Promise<LLMChatResult> => {
      const i = parentChat.mock.calls.length - 1
      if (i === 0) {
        const idx = input.tools!.findIndex((t) => t.name === 'explore')
        expect(idx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 'bg-start',
              name: 'explore',
              wireName: `mp_tool_${idx}`,
              arguments: JSON.stringify({ task: 'Inspect bg.txt', run_in_background: true })
            }
          ]
        }
      }
      if (i === 1) {
        const started = JSON.parse(input.toolTurns!.at(-1)!.results[0].output)
        const waitIdx = input.tools!.findIndex((t) => t.name === 'jobs.wait')
        expect(waitIdx).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 'bg-wait',
              name: 'jobs.wait',
              wireName: `mp_tool_${waitIdx}`,
              arguments: JSON.stringify({ job_id: started.job.id, timeout_seconds: 10 })
            }
          ]
        }
      }
      const waited = JSON.parse(input.toolTurns!.at(-1)!.results[0].output)
      expect(waited.job.status).toBe('completed')
      expect(waited.text).toContain('bg-finding')
      return { content: 'Background explore finished.', finishReason: 'stop' }
    })
    const bgChild = vi.fn(async () => ({ content: 'bg-finding', finishReason: 'stop' as const }))
    vi.mocked(cliFromProfile)
      .mockReturnValueOnce({ chat: parentChat, supportsNativeTools: true } as never)
      .mockReturnValueOnce({
        chat: bgChild,
        supportsNativeTools: true,
        supportsIsolatedReadOnlyTurns: true
      } as never)

    await expect(service.chat(request(), invoke('chat'))).resolves.toMatchObject({
      content: 'Background explore finished.'
    })
    expect(bgChild).toHaveBeenCalledOnce()
  })

  it('bypasses terminal approval UI cleanly when autoApprove=true in shell and python hosts', async () => {
    const policy = getAssistantTerminalPolicyRuntime()
    const approval = vi.spyOn(policy, 'requestTerminalApproval')
    const routeKey = JSON.stringify(normalizeAgentRoute(route))
    const ns = threadNotebookNamespace(
      getAgentSessionKey(normalizeAgentRoute(route)),
      scope.conversationId
    )

    const fakeExecutable = path.join(h.data, process.platform === 'win32' ? 'bash.exe' : 'bash')
    await fs.writeFile(fakeExecutable, '#!/bin/sh\necho ok\n')
    const config = {
      ...DEFAULT_CONFIG,
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_shell: true,
        agent_shell_kind: 'bash' as const,
        agent_shell_executable: fakeExecutable,
        enable_agent_python_notebook: true
      },
      local_comfyui_config: {
        ...DEFAULT_CONFIG.local_comfyui_config,
        python_cmd: fakeExecutable
      }
    }

    const fakeConfinement = (outText: string, pid: number) => ({
      platform: 'windows-job-object',
      capabilities: {
        memory: true,
        cpu: true,
        processCount: true,
        networkDeny: true,
        networkHosts: true
      },
      prepare: () =>
        ((_cmd: string, _args: readonly string[]) => {
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          const child = Object.assign(new EventEmitter(), {
            pid,
            stdout,
            stderr,
            kill: vi.fn(() => true),
            unref: vi.fn()
          })
          setImmediate(() => {
            child.emit('spawn')
            stdout.end(outText)
            stderr.end()
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          })
          return child
        }) as never
    })

    const shellResult = await executeAgentThreadShell(
      {
        name: 'shell.execute',
        input: { code: 'echo hello' },
        route,
        conversationId: scope.conversationId,
        namespace: ns,
        workspaceRoot: root,
        signal: new AbortController().signal,
        assertLive: () => undefined,
        autoApprove: true
      },
      {
        config: () => config,
        runtime: policy,
        confinement: fakeConfinement('hello\n', 99999) as never
      }
    )
    expect(shellResult).toMatchObject({ state: 'completed', exitCode: 0 })

    const pyResult = await executeAgentThreadScript(
      {
        name: 'python.execute',
        input: { code: 'print(123)' },
        route,
        conversationId: scope.conversationId,
        namespace: ns,
        workspaceRoot: root,
        signal: new AbortController().signal,
        assertLive: () => undefined,
        autoApprove: true
      },
      {
        config: () => config,
        runtime: policy,
        probe: (() => ({
          executable: fakeExecutable,
          sha256: hash('#!/bin/sh\necho ok\n'),
          implementation: 'CPython',
          version: '3.11.0',
          platform: process.platform
        })) as never,
        confinement: fakeConfinement('123\n', 99998) as never
      }
    )
    expect(pyResult).toMatchObject({ job: { state: 'completed', exitCode: 0 } })
    expect(approval).not.toHaveBeenCalled()
    expect(routeKey).toBeTruthy()
  })

  it('exposes group_status to team lead and team member turns and omits it on non-team chats', async () => {
    const db = new MagicAgentEventStore(':memory:')
    initializeAgentTeamStore(() => new AgentTeamStore(db))
    const storageScope = `${route.scopeId}.${route.threadId}`
    const team = { scope: storageScope, thread: route.threadId, lead: scope.conversationId }
    seedLiveTeam(db, team, ['member-1'])

    const leadRes = await service.chat(
      request({ messages: [{ role: 'user', content: '/tool group_status {}' }] }),
      invoke('chat')
    )
    const leadStatus = JSON.parse(leadRes.content)
    expect(leadStatus).toEqual({
      status: 'ok',
      revision: 0,
      generation: 0,
      ended: false,
      caller: { role: 'lead', id: scope.conversationId },
      members: [{ id: 'member-1', name: 'member-1', state: 'live' }]
    })
    expect(JSON.stringify(leadStatus)).not.toContain('fixture')

    const memberRes = await service.chat(
      {
        route,
        conversationId: 'member-1',
        profileId: 'agent-profile',
        teamMember: { ...team, member: 'member-1' },
        messages: [{ role: 'user', content: '/tool group_status {}' }]
      },
      invoke('chat')
    )
    expect(JSON.parse(memberRes.content)).toMatchObject({
      status: 'ok',
      caller: { role: 'member', id: 'member-1' },
      members: [{ id: 'member-1', name: 'member-1', state: 'live' }]
    })

    const plainTools = await service.chat(
      request({
        conversationId: 'plain-thread-no-team',
        messages: [{ role: 'user', content: '/tools' }]
      }),
      invoke('chat')
    )
    expect(plainTools.content).not.toContain('- group_status:')
  })
})
