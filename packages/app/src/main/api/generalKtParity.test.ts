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
import { prepareCanvasAgentTools } from './canvasAgentTools'
import { AGENT_TEAM_PRESETS, agentTeamPresetRef } from './agentTeamPresets'
import { AGENT_TEAM_TOOL_NAMES } from './agentTeamTools'
import type { AgentTeamRuntime } from './agentTeamRuntime'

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

  it('asks before every shell and python execution and never remembers an approval', async () => {
    // Host level: this calls executeAgentThreadShell / executeAgentThreadScript directly. That an
    // ordinary conversation reaches them without any approval-free option is covered by the
    // 'stays approval-free with %s' cases in canvasAgentTools.test.ts (their shell, processes and
    // script groups get no approval-free switch).
    const policy = getAssistantTerminalPolicyRuntime()
    const approval = vi.spyOn(policy, 'requestTerminalApproval')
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

    // Counts the processes started. The conversation's job manager keeps the first adapter it
    // was given, so the count, not the pid, tells the runs apart.
    const spawned: number[] = []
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
          spawned.push(pid)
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

    const callShell = (pid: number) =>
      executeAgentThreadShell(
        {
          name: 'shell.execute',
          input: { code: 'echo hello' },
          route,
          conversationId: scope.conversationId,
          namespace: ns,
          workspaceRoot: root,
          signal: new AbortController().signal,
          assertLive: () => undefined
        },
        {
          config: () => config,
          runtime: policy,
          confinement: fakeConfinement('hello\n', pid) as never
        }
      )
    const callPython = (pid: number) =>
      executeAgentThreadScript(
        {
          name: 'python.execute',
          input: { code: 'print(123)' },
          route,
          conversationId: scope.conversationId,
          namespace: ns,
          workspaceRoot: root,
          signal: new AbortController().signal,
          assertLive: () => undefined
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
          confinement: fakeConfinement('123\n', pid) as never
        }
      )

    // A shell command asks first; refusing it executes nothing.
    const shellResult = callShell(99999)
    await vi.waitFor(() => expect(policy.listPendingTerminalApprovals()).toHaveLength(1))
    const shellApproval = policy.listPendingTerminalApprovals()[0]!
    expect(approval).toHaveBeenCalledTimes(1)
    policy.resolvePendingTerminalApproval({
      approvalId: shellApproval.approvalId,
      expectedRevision: shellApproval.revision,
      approved: false
    })
    await expect(shellResult).rejects.toThrow()
    expect(approval).toHaveBeenCalledTimes(1)
    expect(spawned).toEqual([])

    // Python asks and only runs once approved.
    const pyResult = callPython(99998)
    await vi.waitFor(() => expect(policy.listPendingTerminalApprovals()).toHaveLength(1))
    const pyApproval = policy.listPendingTerminalApprovals()[0]!
    expect(approval).toHaveBeenCalledTimes(2)
    policy.resolvePendingTerminalApproval({
      approvalId: pyApproval.approvalId,
      expectedRevision: pyApproval.revision,
      approved: true
    })
    await expect(pyResult).resolves.toMatchObject({ job: { state: 'completed', exitCode: 0 } })
    expect(spawned).toHaveLength(1)

    // The shell command refused in the first step asks again: a refusal is not remembered either.
    // This time it is approved and runs.
    const shellAgain = callShell(99997)
    await vi.waitFor(() => expect(policy.listPendingTerminalApprovals()).toHaveLength(1))
    const againApproval = policy.listPendingTerminalApprovals()[0]!
    expect(approval).toHaveBeenCalledTimes(3)
    policy.resolvePendingTerminalApproval({
      approvalId: againApproval.approvalId,
      expectedRevision: againApproval.revision,
      approved: true
    })
    await expect(shellAgain).resolves.toMatchObject({ state: 'completed', exitCode: 0 })
    expect(spawned).toHaveLength(2)

    // After being allowed, the same command still asks: an approval is never remembered.
    const shellAfterApproval = callShell(99996)
    await vi.waitFor(() => expect(policy.listPendingTerminalApprovals()).toHaveLength(1))
    const afterApproval = policy.listPendingTerminalApprovals()[0]!
    expect(approval).toHaveBeenCalledTimes(4)
    policy.resolvePendingTerminalApproval({
      approvalId: afterApproval.approvalId,
      expectedRevision: afterApproval.revision,
      approved: false
    })
    await expect(shellAfterApproval).rejects.toThrow()
    expect(spawned).toHaveLength(2)
  })

  it('offers the group tools by tier and returns the new group_status shape', async () => {
    const db = new MagicAgentEventStore(':memory:')
    initializeAgentTeamStore(() => new AgentTeamStore(db))
    const storageScope = `${route.scopeId}.${route.threadId}`
    const team = { scope: storageScope, thread: route.threadId, lead: scope.conversationId }
    seedLiveTeam(db, team, ['member-1'])
    const groupTools = (content: string) =>
      content
        .split('\n')
        .filter((line) => line.startsWith('- '))
        .map((line) => line.slice(2).split(':', 1)[0])
        .filter((name) => AGENT_TEAM_TOOL_NAMES.includes(name))
    const leadTier = [
      'group_status',
      'group_spawn_child',
      'group_add_node',
      'group_remove_node',
      'group_start_node',
      'group_stop_node',
      'group_pause_node',
      'group_resume_node',
      'group_kill_node',
      'group_channel',
      'group_wire',
      'group_send',
      'send_channel',
      'watch_channel'
    ]
    const memberTier = [
      'group_spawn_child',
      'group_remove_node',
      'group_start_node',
      'group_stop_node',
      'group_channel',
      'group_send',
      'send_channel',
      'watch_channel'
    ]

    // The lead holds the whole group surface.
    const leadTools = await service.chat(
      request({ messages: [{ role: 'user', content: '/tools' }] }),
      invoke('chat')
    )
    expect(groupTools(leadTools.content)).toEqual(leadTier)
    const leadRes = await service.chat(
      request({ messages: [{ role: 'user', content: '/tool group_status {}' }] }),
      invoke('chat')
    )
    expect(JSON.parse(leadRes.content)).toEqual({
      graph_id: scope.conversationId,
      ended: false,
      self: { creature_id: scope.conversationId, name: 'lead', is_privileged: true },
      creatures: [
        {
          creature_id: scope.conversationId,
          name: 'lead',
          status: 'busy',
          paused: false,
          killed: false,
          is_privileged: true,
          parent_id: null,
          is_my_child: false,
          graph_id: scope.conversationId,
          listen_channels: [],
          send_channels: []
        },
        {
          creature_id: 'member-1',
          name: 'member-1',
          status: 'idle',
          paused: false,
          killed: false,
          is_privileged: false,
          parent_id: null,
          is_my_child: false,
          role: 'fixture',
          graph_id: scope.conversationId,
          listen_channels: [],
          send_channels: []
        }
      ],
      channels: [],
      output_edges: [],
      spawnable: AGENT_TEAM_PRESETS.map((preset) => ({
        ref: agentTeamPresetRef(preset),
        name: preset.name,
        description: preset.description
      })),
      max_members: 6
    })

    // A member builds and retires its own team and exchanges messages; it has no status tool.
    const memberRequest = (content: string): LLMChatReq => ({
      route,
      conversationId: 'member-1',
      profileId: 'agent-profile',
      teamMember: { ...team, member: 'member-1' },
      messages: [{ role: 'user', content }]
    })
    const memberTools = await service.chat(memberRequest('/tools'), invoke('chat'))
    expect(groupTools(memberTools.content)).toEqual(memberTier)
    await expect(
      service.chat(memberRequest('/tool group_status {}'), invoke('chat'))
    ).rejects.toThrow(/not allowed/)

    // A chat without a team is its own lead: the same tier, with an empty group to start from.
    const plainTools = await service.chat(
      request({
        conversationId: 'plain-thread-no-team',
        messages: [{ role: 'user', content: '/tools' }]
      }),
      invoke('chat')
    )
    expect(groupTools(plainTools.content)).toEqual(leadTier)
    const plainStatus = JSON.parse(
      (
        await service.chat(
          request({
            conversationId: 'plain-thread-no-team',
            messages: [{ role: 'user', content: '/tool group_status {}' }]
          }),
          invoke('chat')
        )
      ).content
    )
    expect(plainStatus).toMatchObject({
      graph_id: 'plain-thread-no-team',
      ended: false,
      self: { creature_id: 'plain-thread-no-team', name: 'lead', is_privileged: true },
      creatures: [
        expect.objectContaining({
          creature_id: 'plain-thread-no-team',
          name: 'lead',
          is_privileged: true,
          status: 'busy'
        })
      ],
      channels: [],
      output_edges: []
    })

    // A goal step reads the group only: the read-only status tool and nothing that starts work.
    const teamRuntime = (service as unknown as { teamRuntime: AgentTeamRuntime }).teamRuntime
    const goalStep = prepareCanvasAgentTools(
      { ...request(), threadEventOrigin: 'drive_ready' },
      invoke('chat'),
      {
        local: true,
        terminalEnabled: false,
        listTools: () => [],
        team: teamRuntime,
        goalStep: { provider: { listTools: () => [], callTool: vi.fn() }, chargeToolCall: vi.fn() }
      }
    )
    try {
      const goalTools = goalStep.toolProvider!.listTools()
      expect(goalTools.map((tool) => tool.name).filter((name) => AGENT_TEAM_TOOL_NAMES.includes(name))).toEqual([
        'group_status'
      ])
      expect(goalTools.find((tool) => tool.name === 'group_status')?.description).toBe(
        'Read your group: its members, channels, output wires and their state.'
      )
    } finally {
      goalStep.dispose?.(true)
    }
  })
})
