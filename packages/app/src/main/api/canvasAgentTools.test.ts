import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import type { LLMChatReq, LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import { buildCanvasThreadStorageScope } from '@shared/agent'
import { agentTeamRosterFromLegacy, type AgentTeamRoster } from '@shared/api/agentTeam'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import { AgentTeamStore } from './agentTeamStore'
import { AgentTeamRuntime } from './agentTeamRuntime'
import {
  prepareCanvasAgentTools,
  isCanvasApprovalToolInvocation,
  CANVAS_WORKSPACE_READ_TOOL_NAMES,
  CANVAS_WRITE_TOOL_NAMES
} from './canvasAgentTools'
import { CANVAS_CREATIVE_TOOL_NAMES } from './canvasCreativeTools'
import {
  registerMagicAgentTrustedRouteBinding,
  clearMagicAgentTrustedRouteBindingsForTest
} from '../magicAgentRuntime/trustedRouteBinding'
import { authorizeMagicPotMcpToolInvocation } from '../mcp/platform/runtime'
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
// Record the approval-free decision each canvas tool group still receives. The shell,
// process and script groups no longer take one: they always ask, whatever the turn.
const factoryOptions = vi.hoisted(() => [] as Array<{ group: string; autoApprove: unknown }>)
const memoryFiles = vi.hoisted(() => ({
  openSession: undefined as undefined | ((input: unknown) => Promise<unknown>),
  approve: undefined as undefined | ((payload: unknown, signal: AbortSignal) => Promise<unknown>)
}))
vi.mock('./agentThreadScratchpadTools', async (orig) => {
  const actual = await orig<typeof import('./agentThreadScratchpadTools')>()
  return {
    ...actual,
    createAgentThreadScratchpadTools: (options: { autoApprove?: boolean }) => {
      factoryOptions.push({ group: 'scratchpad', autoApprove: options.autoApprove })
      return actual.createAgentThreadScratchpadTools(options as never)
    }
  }
})
vi.mock('./agentThreadProcessTools', async (orig) => {
  const actual = await orig<typeof import('./agentThreadProcessTools')>()
  return {
    ...actual,
    createAgentThreadProcessTools: (options: object) => {
      factoryOptions.push({ group: 'processes', autoApprove: 'autoApprove' in options })
      return actual.createAgentThreadProcessTools(options as never)
    }
  }
})
vi.mock('./agentThreadShellTools', async (orig) => {
  const actual = await orig<typeof import('./agentThreadShellTools')>()
  return {
    ...actual,
    createAgentThreadShellTools: (options: object) => {
      factoryOptions.push({ group: 'shell', autoApprove: 'autoApprove' in options })
      return actual.createAgentThreadShellTools(options as never)
    }
  }
})
vi.mock('./agentThreadScriptTools', async (orig) => {
  const actual = await orig<typeof import('./agentThreadScriptTools')>()
  return {
    ...actual,
    createAgentThreadScriptTools: (options: object) => {
      factoryOptions.push({ group: 'script', autoApprove: 'autoApprove' in options })
      return actual.createAgentThreadScriptTools(options as never)
    }
  }
})
vi.mock('./agentThreadMcpTools', async (orig) => {
  const actual = await orig<typeof import('./agentThreadMcpTools')>()
  return {
    ...actual,
    createAgentThreadMcpTools: (options: { autoApprove?: boolean }) => {
      factoryOptions.push({ group: 'mcpTools', autoApprove: options.autoApprove })
      return actual.createAgentThreadMcpTools(options as never)
    }
  }
})
vi.mock('./agentThreadMcpConnections', async (orig) => {
  const actual = await orig<typeof import('./agentThreadMcpConnections')>()
  return {
    ...actual,
    createAgentThreadMcpConnectionTools: (options: { autoApprove?: boolean }) => {
      factoryOptions.push({ group: 'mcpConnections', autoApprove: options.autoApprove })
      return actual.createAgentThreadMcpConnectionTools(options as never)
    }
  }
})
vi.mock('./agentThreadMemoryFiles', async (orig) => {
  const actual = await orig<typeof import('./agentThreadMemoryFiles')>()
  return {
    ...actual,
    createAgentThreadMemoryFiles: (options: {
      openSession: (input: unknown) => Promise<unknown>
    }) => {
      memoryFiles.openSession = options.openSession
      return actual.createAgentThreadMemoryFiles(options as never)
    }
  }
})
vi.mock('./agentThreadMemoryFileHost', async (orig) => {
  const actual = await orig<typeof import('./agentThreadMemoryFileHost')>()
  return {
    ...actual,
    createMemoryFileSession: (options: {
      approve: (payload: unknown, signal: AbortSignal) => Promise<unknown>
    }) => {
      memoryFiles.approve = options.approve
      return { listTools: () => [], callTool: vi.fn(), close: vi.fn() }
    }
  }
})
vi.mock('./agentThreadMemoryFileApproval', async (orig) => {
  const actual = await orig<typeof import('./agentThreadMemoryFileApproval')>()
  return {
    ...actual,
    approveMemoryFileWrite: async (
      _route: unknown,
      _payload: unknown,
      _signal: unknown,
      options?: { autoApprove?: boolean }
    ) => {
      factoryOptions.push({ group: 'memoryFiles', autoApprove: options?.autoApprove })
      return { authorizationId: 'a', grantId: 'g', expectedGrantUseCount: 0 }
    }
  }
})
const url = 'file:///D:/owned/app/out/renderer/index.html#/canvas?id=owned-project'
const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'owned-project',
  threadId: 'pane-a'
} as const
const invocation = () => ({
  methodName: 'svcLLMProxy.chatStream',
  senderId: 83,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
const request = (): LLMChatReq => ({
  route,
  conversationId: 'owned-chat',
  messages: [{ role: 'user', content: 'Write a file' }]
})
const settings = { local: true, terminalEnabled: true }
function trust() {
  registerMagicAgentTrustedRouteBinding(83, route, {
    trustedUrl: url,
    trustedWebContents: { id: 83, isDestroyed: () => false }
  })
}
const decision = (tool = 'files.write', r: typeof route = route) =>
  authorizeMagicPotMcpToolInvocation({
    actor: 'assistant:owned',
    action: 'tool.invoke',
    target: 'chat.tool.' + tool,
    metadata: { route: r }
  })
const openedStores: AgentTeamStore[] = []
afterEach(() => {
  for (const store of openedStores.splice(0)) store.close()
  electron.fromId.mockReset()
  electron.parent.mockReset()
  clearMagicAgentTrustedRouteBindingsForTest()
})
describe('main-owned canvas approval admission', () => {
  it('exposes approval-backed tools only on an eligible local canvas request without mutating its input', () => {
    trust()
    const original = request()
    const before = JSON.stringify(original)
    const prepared = prepareCanvasAgentTools(original, invocation(), settings)
    expect(prepared.request.skillRuntime?.bindings?.[0]?.toolNames).toEqual(
      expect.arrayContaining([
        'files.read',
        'files.write',
        'files.edit',
        'files.json.write',
        'agent.terminal.run',
        'web_search',
        'web_fetch'
      ])
    )
    expect(prepared.request.systemPrompt).toContain('fresh user approval')
    expect(JSON.stringify(original)).toBe(before)
    expect(decision().allowed).toBe(false)
  })
  it.each([
    'remote',
    'missing-sender',
    'foreign-project',
    'iframe',
    'explicit-skill',
    'ordinary-chat',
    'external-agent',
    'image',
    'comparison'
  ])('does not issue admission for %s', (kind) => {
    trust()
    const req = request()
    const ctx = invocation()
    const opts = { ...settings }
    if (kind === 'remote') opts.local = false
    if (kind === 'foreign-project') ctx.frameUrl = url.replace('owned-project', 'other-project')
    if (kind === 'iframe') ctx.isMainFrame = false
    if (kind === 'explicit-skill')
      req.skillRuntime = { bindings: [{ appId: 'restricted', toolNames: [] }] }
    if (kind === 'ordinary-chat') req.route = { ...route, channel: 'generic' }
    if (kind === 'external-agent') req.skillRuntime = { skillId: 'external-agent' }
    if (kind === 'image') req.imageGenerationOptions = { enabled: true }
    if (kind === 'comparison') req.comparisonRouting = 'configured'
    const prepared = prepareCanvasAgentTools(req, kind === 'missing-sender' ? undefined : ctx, opts)
    expect(prepared.admission).toBeUndefined()
    expect(prepared.toolProvider).toBeUndefined()
  })
  it('keeps terminal disabled when the main-owned feature setting is off', async () => {
    trust()
    const p = prepareCanvasAgentTools(request(), invocation(), {
      ...settings,
      terminalEnabled: false
    })
    expect(p.request.skillRuntime?.bindings?.[0]?.toolNames).not.toContain('agent.terminal.run')
    await p.admission!.run('agent.terminal.run', undefined, async () => {
      expect(decision('agent.terminal.run').allowed).toBe(false)
    })
  })
  it('admits only the exact live invocation and thread, not a cloned request flag', async () => {
    trust()
    const p = prepareCanvasAgentTools(request(), invocation(), settings)
    const cloned = structuredClone(p.request) as LLMChatReq & { canvasToolAdmission?: unknown }
    cloned.canvasToolAdmission = { approved: true }
    expect(prepareCanvasAgentTools(cloned, undefined, settings).admission).toBeUndefined()
    await p.admission!.run('files.write', undefined, async () => {
      await Promise.resolve()
      expect(decision()).toEqual({
        allowed: true,
        policyId: 'magicpot-assistant-canvas-approval-required'
      })
      expect(decision('agent.terminal.run').allowed).toBe(false)
      expect(isCanvasApprovalToolInvocation({ ...route, threadId: 'pane-b' }, 'files.write')).toBe(
        false
      )
      expect(decision('workspace.attach').allowed).toBe(false)
    })
    expect(decision().allowed).toBe(false)
  })
  it('revokes scope on cancellation and completion, including inherited late async callbacks', async () => {
    trust()
    const p = prepareCanvasAgentTools(request(), invocation(), settings)
    const c = new AbortController()
    let release!: () => void
    let late!: Promise<boolean>
    await p.admission!.run('files.write', c.signal, async () => {
      late = new Promise<void>((r) => {
        release = r
      }).then(() => decision().allowed)
      expect(decision().allowed).toBe(true)
      c.abort()
      expect(decision().allowed).toBe(false)
    })
    release()
    expect(await late).toBe(false)
    const fn = vi.fn(async () => true)
    await expect(p.admission!.run('files.write', c.signal, fn)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(fn).not.toHaveBeenCalled()
  })
  it('isolates overlapping thread invocations and restores the outer context', async () => {
    trust()
    const a = prepareCanvasAgentTools(request(), invocation(), settings)
    const b = prepareCanvasAgentTools(
      { ...request(), route: { ...route, threadId: 'pane-b' } },
      invocation(),
      settings
    )
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const task = a.admission!.run('files.write', undefined, async () => {
      await gate
      expect(isCanvasApprovalToolInvocation(route, 'files.write')).toBe(true)
      expect(isCanvasApprovalToolInvocation({ ...route, threadId: 'pane-b' }, 'files.write')).toBe(
        false
      )
    })
    await b.admission!.run('files.edit', undefined, async () => {
      expect(isCanvasApprovalToolInvocation(route, 'files.write')).toBe(false)
      expect(isCanvasApprovalToolInvocation({ ...route, threadId: 'pane-b' }, 'files.edit')).toBe(
        true
      )
      release()
      await task
    })
    expect(decision().allowed).toBe(false)
  })
  it.each([...CANVAS_WORKSPACE_READ_TOOL_NAMES, ...CANVAS_WRITE_TOOL_NAMES])(
    'admits %s only in this trusted request and keeps the default policy closed',
    async (tool) => {
      trust()
      const p = prepareCanvasAgentTools(request(), invocation(), settings)
      expect(p.request.skillRuntime?.bindings?.[0]?.toolNames).toContain(tool)
      expect(decision(tool).allowed).toBe(false)
      await p.admission!.run(tool, undefined, async () => {
        expect(decision(tool).allowed).toBe(true)
        expect(isCanvasApprovalToolInvocation({ ...route, threadId: 'foreign' }, tool)).toBe(false)
      })
      expect(decision(tool).allowed).toBe(false)
    }
  )
  it('exposes a per-request business provider but no arbitrary terminal or MCP tool', async () => {
    trust()
    const p = prepareCanvasAgentTools(request(), invocation(), settings)
    const names = p.toolProvider!.listTools().map((tool) => tool.name)
    expect(names).toEqual([...CANVAS_CREATIVE_TOOL_NAMES])
    expect(names).not.toContain('terminal.run')
    expect(names).not.toContain('mcp.tool.call')
    const call = () => p.toolProvider!.callTool('comfyui.status', {}, { route, runId: 'run' })
    await expect(call()).rejects.toThrow('live Agent thread invocation')
    p.dispose!()
    await expect(p.admission!.run('comfyui.status', undefined, call)).rejects.toThrow(
      'request has ended'
    )
  })
  it('does not borrow admission from another request in the same thread', async () => {
    trust()
    const first = prepareCanvasAgentTools(request(), invocation(), settings)
    const second = prepareCanvasAgentTools(request(), invocation(), settings)
    await second.admission!.run('comfyui.status', undefined, async () => {
      await expect(
        first.toolProvider!.callTool('comfyui.status', {}, { route, runId: 'wrong-owner' })
      ).rejects.toThrow('live Agent thread invocation')
    })
  })
  it('checks renderer liveness again at execution time', async () => {
    trust()
    const p = prepareCanvasAgentTools(request(), invocation(), settings)
    clearMagicAgentTrustedRouteBindingsForTest()
    const fn = vi.fn(async () => 1)
    await expect(p.admission!.run('files.write', undefined, fn)).rejects.toThrow('not trusted')
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('paid generation failures end the turn', () => {
  it('names image_gen and the offered creative-provider tools, nothing else', () => {
    trust()
    const prepared = prepareCanvasAgentTools(request(), invocation(), settings)
    const endsTurn = prepared.toolFailureEndsTurn!
    expect(endsTurn('image_gen')).toBe(true)
    const offered = prepared.toolProvider!.listTools().map((tool) => tool.name)
    const creativeOffered = offered.filter((name) =>
      (CANVAS_CREATIVE_TOOL_NAMES as readonly string[]).includes(name)
    )
    expect(creativeOffered).toEqual([...CANVAS_CREATIVE_TOOL_NAMES])
    for (const name of CANVAS_CREATIVE_TOOL_NAMES) expect(endsTurn(name)).toBe(true)
    for (const name of [
      'files.read',
      'files.edit',
      'files.write',
      'shell.execute',
      'mcp_call',
      'web_search'
    ])
      expect(endsTurn(name)).toBe(false)
    expect(endsTurn('canvas_image')).toBe(false)
  })
})

describe('canvas_image is offered without an image backend', () => {
  const liveSender = () => {
    const live = Object.assign(new EventEmitter(), {
      id: 83,
      isDestroyed: () => false,
      getURL: () => url
    })
    electron.fromId.mockReturnValue(live)
    electron.parent.mockReturnValue({ isDestroyed: () => false, webContents: live })
  }
  const generalSettings = {
    ...settings,
    shellToolsEnabled: () => false,
    scriptToolsEnabled: () => false,
    mcpConfig: () => structuredClone(DEFAULT_CONFIG),
    general: () => {},
    createMemoryClient: async () => ({}),
    commitMemoryFile: async () => ({})
  }
  it('offers canvas_image in general turns without any image generator and keeps failure non-paid', () => {
    trust()
    liveSender()
    const prepared = prepareCanvasAgentTools(
      { ...request(), assistantPreset: 'general' },
      invocation(),
      generalSettings as never
    )
    const canvas = prepared.toolProvider!.listTools().find((tool) => tool.name === 'canvas_image')
    expect(canvas).toBeTruthy()
    expect(canvas!.description).toContain('display-only')
    expect(prepared.toolFailureEndsTurn!('image_gen')).toBe(true)
    expect(prepared.toolFailureEndsTurn!('canvas_image')).toBe(false)
    expect(prepared.imageAttachments).toBeTypeOf('function')
    prepared.dispose?.()
  })
  it('offers canvas_image on a non-general turn only when a workspace resolver exists', () => {
    trust()
    liveSender()
    const withResolver = prepareCanvasAgentTools(request(), invocation(), {
      ...settings,
      resolveSkillWorkspace: async () => process.cwd()
    })
    expect(withResolver.toolProvider!.listTools().map((tool) => tool.name)).toContain(
      'canvas_image'
    )
    withResolver.dispose?.()
    const withoutResolver = prepareCanvasAgentTools(request(), invocation(), settings)
    expect(withoutResolver.toolProvider!.listTools().map((tool) => tool.name)).not.toContain(
      'canvas_image'
    )
    withoutResolver.dispose?.()
  })
})

describe('a general turn that leads a live team asks for approval', () => {
  const general = (team?: AgentTeamRuntime) => ({
    ...settings,
    shellToolsEnabled: () => true,
    scriptToolsEnabled: () => true,
    mcpConfig: () => structuredClone(DEFAULT_CONFIG),
    general: () => {},
    createMemoryClient: async () => ({}),
    commitMemoryFile: async () => ({}),
    ...(team ? { team } : {})
  })
  const generalRequest = (): LLMChatReq => ({ ...request(), assistantPreset: 'general' })
  const teamOf = (): LLMTeamIdentity => ({
    scope: buildCanvasThreadStorageScope(route.scopeId, route.threadId),
    thread: route.threadId,
    lead: 'owned-chat'
  })
  const runtimeWith = (
    members: Array<{ id: string; state?: 'live' | 'removed' }>,
    ended = false
  ): AgentTeamRuntime => {
    const db = new MagicAgentEventStore(':memory:')
    const store = new AgentTeamStore(db)
    openedStores.push(store)
    const team = teamOf()
    const id = createHash('sha256')
      .update(JSON.stringify([team.scope, team.thread, team.lead]))
      .digest('hex')
    const roster: AgentTeamRoster = {
      ...agentTeamRosterFromLegacy(team, { lead: { id: team.lead }, members: [] }, 1),
      origin: 'main',
      ended,
      members: members.map((member) => ({
        id: member.id,
        name: member.id,
        role: 'fixture',
        state: member.state ?? 'live',
        profileId: null,
        createdAt: 1
      }))
    }
    db.mutateResource({
      operation: 'create',
      kind: 'llm-team-roster-v1',
      id,
      state: roster,
      createdAt: 1,
      idempotencyKey: `fixture:${id}`,
      event: {
        protocolVersion: '2.0.0',
        id: randomUUID(),
        type: 'fixture-team-live',
        createdAt: 1,
        payload: {},
        envelopeKind: 'event',
        streamId: `fixture:${id}`,
        sequence: 0
      }
    })
    return new AgentTeamRuntime({
      store: () => store,
      inbox: {
        enqueue: () => ({ id: 'event' }),
        discardSession: () => undefined,
        isSessionHeld: () => false
      },
      isBusy: () => false,
      abort: () => undefined,
      profiles: () => [],
      assertActive: () => undefined
    } as never)
  }
  const decisions = async (team: AgentTeamRuntime): Promise<Record<string, unknown>> => {
    trust()
    const live = Object.assign(new EventEmitter(), {
      id: 83,
      isDestroyed: () => false,
      getURL: () => url
    })
    electron.fromId.mockReturnValue(live)
    electron.parent.mockReturnValue({ isDestroyed: () => false, webContents: live })
    factoryOptions.length = 0
    memoryFiles.openSession = undefined
    memoryFiles.approve = undefined
    const prepared = prepareCanvasAgentTools(generalRequest(), invocation(), general(team) as never)
    const result: Record<string, unknown> = {
      generalApprovalFree: prepared.generalApprovalFree === true
    }
    for (const entry of factoryOptions) result[entry.group] = entry.autoApprove
    await memoryFiles.openSession!({
      writable: true,
      childRunId: 'child',
      parentRunId: 'parent',
      parentToolCallId: 'call',
      signal: new AbortController().signal,
      assertLive: () => {}
    })
    await memoryFiles.approve!({}, new AbortController().signal)
    result.memoryFiles = factoryOptions.find((entry) => entry.group === 'memoryFiles')?.autoApprove
    prepared.dispose?.()
    return result
  }

  it('is not approval-free for a lead with a present member, in every tool group', async () => {
    expect(await decisions(runtimeWith([{ id: 'member-1' }]))).toEqual({
      generalApprovalFree: false,
      scratchpad: false,
      memoryFiles: false,
      processes: false,
      shell: false,
      script: false,
      mcpTools: false,
      mcpConnections: false
    })
  })

  it.each([
    ['no roster yet', () => runtimeWith([])],
    ['an ended roster', () => runtimeWith([{ id: 'member-1' }], true)],
    ['only removed rows', () => runtimeWith([{ id: 'member-1', state: 'removed' }])]
  ] as const)('stays approval-free with %s', async (_name, make) => {
    expect(await decisions(make())).toEqual({
      generalApprovalFree: true,
      scratchpad: true,
      memoryFiles: true,
      // The shell, process and script groups no longer take an approval-free switch at
      // all: they ask the user every time, in every kind of turn.
      processes: false,
      shell: false,
      script: false,
      mcpTools: true,
      mcpConnections: true
    })
  })

  it('stays approval-free when the roster cannot be read (team store not ready)', async () => {
    const team = new AgentTeamRuntime({
      store: () => {
        throw new Error('Team runtime is not ready.')
      },
      inbox: {
        enqueue: () => ({ id: 'event' }),
        discardSession: () => undefined,
        isSessionHeld: () => false
      },
      isBusy: () => false,
      abort: () => undefined,
      profiles: () => [],
      assertActive: () => undefined
    } as never)
    expect(await decisions(team)).toMatchObject({ generalApprovalFree: true })
  })
})

describe('non-general search_memory note', () => {
  it('tells the model about query or anchor, the anchor window and per-asker anchors', () => {
    trust()
    const live = Object.assign(new EventEmitter(), {
      id: 83,
      isDestroyed: () => false,
      getURL: () => url
    })
    electron.fromId.mockReturnValue(live)
    electron.parent.mockReturnValue({ isDestroyed: () => false, webContents: live })
    const prepared = prepareCanvasAgentTools(request(), invocation(), settings)
    expect(prepared.request.systemPrompt).toContain('Give exactly one of query or anchor.')
    expect(prepared.request.systemPrompt).toContain('Every hit carries an opaque anchor')
    expect(prepared.request.systemPrompt).toContain('before/after/offset/scope require anchor')
    expect(prepared.request.systemPrompt).toContain(
      'Anchors belong to the asking conversation and fail as unknown-or-expired when dropped or used by another asker.'
    )
    prepared.dispose?.()
  })
})
