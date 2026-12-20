import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({
  data: '',
  fromId: vi.fn(),
  parent: vi.fn(),
  fetch: vi.fn(),
  runtime: undefined as import('../assistantRuntime/runtime').AssistantRuntime | undefined,
  teamEndStore: undefined as import('./teamEndStore').TeamEndStore | undefined,
  teamEndDb: undefined as
    import('../magicAgentPlatform2/persistence/eventStore').MagicAgentEventStore | undefined,
  decodeGate: undefined as
    | {
        entered: () => void
        release: () => void
        released: Promise<void>
        enteredPromise: Promise<void>
      }
    | undefined
}))
vi.mock('electron', () => ({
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
vi.mock(import('@shared/llm'), async (original) => ({
  ...(await original()),
  cliFromProfile: vi.fn()
}))
// The real TeamEndStore class on an owned in-memory event store, reset for every test:
// service.endTeam and assertTeamRequestActive exercise the actual End contract.
vi.mock('./teamEndStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./teamEndStore')>()
  return {
    ...actual,
    getTeamEndStore: () => {
      if (!h.teamEndStore) throw new Error('TeamEndStore fixture is not initialized.')
      return h.teamEndStore
    },
    assertTeamRequestActive: (req: { teamMember?: unknown }) => {
      if (Object.hasOwn(req, 'teamMember')) h.teamEndStore!.assertActive(req.teamMember)
    }
  }
})
// The real sharp decode runs; only the async toBuffer await can be held open by a test.
vi.mock('sharp', async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>()
  const actual = (mod.default ?? mod) as unknown as (...args: never[]) => {
    raw: () => { toBuffer: (...args: unknown[]) => Promise<unknown> }
  }
  const wrapped = ((input: unknown, options?: unknown) => {
    const instance = actual(input as never, options as never) as unknown as {
      raw: () => { toBuffer: (...args: unknown[]) => Promise<unknown> }
    }
    if (options && typeof options === 'object' && 'pages' in options) {
      const rawInstance = instance.raw()
      const original = rawInstance.toBuffer.bind(rawInstance)
      rawInstance.toBuffer = async (...args: unknown[]) => {
        const gate = h.decodeGate
        if (gate) {
          gate.entered()
          await gate.released
        }
        return original(...args)
      }
      return rawInstance
    }
    return instance
  }) as unknown as typeof import('sharp').default
  Object.assign(wrapped, mod.default ?? mod)
  return { ...mod, default: wrapped }
})

import type { LLMChatParams, LLMChatResult } from '@shared/llm/types'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import type { LLMChatStreamResp, LLMChatReq, LLMChatResp } from '@shared/api/svcLLMProxy'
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
import { TeamEndStore } from './teamEndStore'
import { seedLiveTeam } from '../tests/teamRosterFixture'
import { buildCanvasThreadStorageScope } from '@shared/agent'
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
import { resetChatMediaDirCacheForTests } from '../llmProxy/chatMediaDir'
import { threadImageOutputScope } from './agentThreadImageReview'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'canvas-image-project',
  threadId: 'pane'
} as const
const scope = { route, conversationId: 'canvas-image-chat' }
const url = 'file:///D:/owned/app/index.html#/canvas?id=canvas-image-project'
const invoke = (name: string) => ({
  methodName: `svcLLMProxy.${name}`,
  senderId: 96,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
let sender: EventEmitter, root: string, store: AssistantSessionStore, service: LLMProxySvcImpl

const png = () =>
  sharp(Buffer.from([9, 20, 30, 255, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255]), {
    raw: { width: 2, height: 2, channels: 4 }
  })
    .png()
    .toBuffer()

beforeEach(async () => {
  h.data = await fs.realpath(await createNodeTestArtifactDir('proxy-canvas-image'))
  h.decodeGate = undefined
  h.teamEndDb = new MagicAgentEventStore(':memory:')
  h.teamEndStore = new TeamEndStore(h.teamEndDb)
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
  getAssistantTerminalPolicyRuntime()
  vi.stubEnv('NODE_ENV', 'production')
  resetChatMediaDirCacheForTests()
  service = new LLMProxySvcImpl()
  const ws = getAssistantWorkspaceState(route)
  await ensureAssistantWorkspaceBinding(ws, route)
  await persistAssistantContextSnapshot(
    ws,
    buildAssistantContextSnapshot(route, getConfig(), ws.workspaceId)
  )
})
afterEach(async () => {
  sender?.emit('did-start-navigation')
  closeAssistantTerminalPolicyRuntime()
  await service?.cancelConversation(
    { conversationId: scope.conversationId },
    invoke('cancelConversation')
  )
  await h.runtime?.flush()
  await stopMcpClientManager()
  await stopMagicPotMcpPlatformRuntime()
  closeAgentTeamStore()
  clearMagicAgentTrustedRouteBindingsForTest()
  resetChatMediaDirCacheForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  h.runtime = undefined
  h.decodeGate = undefined
  h.teamEndDb?.close()
  h.teamEndDb = undefined
  h.teamEndStore = undefined
  await fs.rm(h.data, { recursive: true, force: true })
  vi.clearAllMocks()
})

vi.setConfig({ testTimeout: 30_000 })

const generalRequest = (content = 'Show me the picture.'): LLMChatReq => ({
  ...scope,
  profileId: 'agent-profile',
  assistantPreset: 'general',
  messages: [{ role: 'user', content }]
})

function script(chat: ReturnType<typeof vi.fn>, native: boolean, calls: Array<[string, unknown]>) {
  return async (input: LLMChatParams): Promise<LLMChatResult | string> => {
    const index = chat.mock.calls.length - 1
    if (index === calls.length) return { content: 'Done.', finishReason: 'stop' }
    const [name, args] = calls[index]
    if (native) {
      const at = input.tools!.findIndex((tool) => tool.name === name)
      expect(at).toBeGreaterThanOrEqual(0)
      return {
        content: '',
        finishReason: 'tool_call' as const,
        toolCalls: [
          {
            id: `call-${index}`,
            name,
            wireName: `mp_tool_${at}`,
            arguments: JSON.stringify(args)
          }
        ]
      }
    }
    return JSON.stringify({ toolName: name, args })
  }
}

const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

const mediaOriginals = (conversationId = scope.conversationId) =>
  path.join(
    h.data,
    '.chat_media',
    'user-output',
    threadImageOutputScope(route, conversationId),
    'originals'
  )

const toolActions = async () =>
  ((await store.getSession(route))?.eventLog ?? [])
    .map(
      (event) => event.metadata?.agentAction as import('@shared/agent').ToolResultAction | undefined
    )
    .filter(
      (action): action is import('@shared/agent').ToolResultAction => action?.type === 'tool.result'
    )

const mediaFiles = async (dir: string, base = dir): Promise<string[]> => {
  const out: string[] = []
  let entries: Array<{ name: string; isDirectory: () => boolean }>
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await mediaFiles(full, base)))
    else out.push(path.relative(base, full))
  }
  return out.sort()
}

const installDecodeGate = () => {
  let resolveEntered!: () => void
  let resolveRelease!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    resolveEntered = resolve
  })
  const released = new Promise<void>((resolve) => {
    resolveRelease = resolve
  })
  const gate = {
    entered: () => resolveEntered(),
    release: () => resolveRelease(),
    released,
    enteredPromise
  }
  h.decodeGate = gate
  return gate
}

describe('canvas_image through the real proxy, filesystem, decoder and managed store', () => {
  it.each(
    (['chat', 'chatStream'] as const).flatMap((method) =>
      ([true, false] as const).map((native) => ({ method, native }))
    )
  )(
    'general $method native=$native: offers canvas_image without an image backend and returns one display-only attachment',
    async ({ method, native }) => {
      await fs.writeFile(path.join(root, 'pic.png'), await png())
      const chat = vi.fn()
      const run = script(chat, native, [['canvas_image', { path: 'pic.png' }]])
      chat.mockImplementation(async (input: LLMChatParams) => {
        const index = chat.mock.calls.length - 1
        if (index === 0) {
          expect(input.systemPrompt).toContain('canvas_image')
          expect(input.systemPrompt).toContain('display-only chat attachment')
          if (native) expect(input.tools!.map((tool) => tool.name)).toContain('canvas_image')
        }
        if (index === 1) {
          const output = native
            ? input.toolTurns!.at(-1)!.results[0].output
            : input.messages.at(-1)!.content
          expect(output).toContain('Canvas: pic.png (')
          expect(output).toContain(', png)')
          expect(JSON.stringify(input.messages)).not.toContain('data:image')
          expect(JSON.stringify(input.toolTurns ?? [])).not.toContain('base64')
        }
        return run(input)
      })
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: native } as never)
      const events: LLMChatStreamResp[] = []
      let list: NonNullable<LLMChatResp['attachments']> = []
      if (method === 'chat') {
        const result = await service.chat(generalRequest(), invoke(method))
        list = result.attachments ?? []
      } else {
        await service.chatStream(
          generalRequest(),
          { onData: (event) => events.push(event) },
          invoke(method)
        )
        list = events
          .filter((event) => event.type === 'attachment')
          .map((event) => event.attachment!)
      }
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({
        type: 'image',
        mimeType: 'image/png',
        fileName: 'canvas-image.png',
        metadata: { source: 'canvas_image', displayOnly: true }
      })
      expect(list[0].url).toMatch(/^local-media:\/\//)
      const sha = createHash('sha256')
        .update(await fs.readFile(path.join(root, 'pic.png')))
        .digest('hex')
      expect(list[0].media).toMatchObject({
        kind: 'managed',
        sha256: sha,
        relativePath: `user-output/${threadImageOutputScope(route, scope.conversationId)}/originals/${sha.slice(0, 2)}/${sha}.png`
      })
      if (method === 'chatStream')
        expect(events.filter((event) => event.type === 'attachment')).toHaveLength(1)
      expect(chat).toHaveBeenCalledTimes(2)
      expect(h.fetch).not.toHaveBeenCalled()
      expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
      const stored = path.join(
        h.data,
        '.chat_media',
        `user-output/${threadImageOutputScope(route, scope.conversationId)}/originals/${sha.slice(0, 2)}/${sha}.png`
      )
      expect(
        createHash('sha256')
          .update(await fs.readFile(stored))
          .digest('hex')
      ).toBe(sha)
    }
  )

  it('a member turn gets canvas_image and its attachment without any image backend', async () => {
    await fs.writeFile(path.join(root, 'member.png'), await png())
    const db = new MagicAgentEventStore(':memory:')
    initializeAgentTeamStore(() => new AgentTeamStore(db))
    const team = {
      scope: buildCanvasThreadStorageScope(route.scopeId, route.threadId),
      thread: route.threadId,
      lead: scope.conversationId
    }
    seedLiveTeam(db, team, ['member-1'])
    try {
      const chat = vi.fn()
      const run = script(chat, true, [['canvas_image', { path: 'member.png' }]])
      chat.mockImplementation(async (input: LLMChatParams) => {
        const index = chat.mock.calls.length - 1
        if (index === 0) expect(input.tools!.map((tool) => tool.name)).toContain('canvas_image')
        return run(input)
      })
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
      const result = await service.chat(
        {
          route,
          conversationId: 'member-1',
          profileId: 'agent-profile',
          teamMember: { ...team, member: 'member-1' },
          messages: [{ role: 'user', content: 'Show the member picture.' }]
        },
        invoke('chat')
      )
      expect(result.attachments).toHaveLength(1)
      expect(result.attachments![0].metadata).toEqual({ source: 'canvas_image', displayOnly: true })
      expect(result.attachments![0].fileName).toBe('canvas-image.png')
    } finally {
      closeAgentTeamStore()
    }
  })

  it('feeds a failed path back to the model as an ordinary non-paid tool error and keeps the turn', async () => {
    const chat = vi.fn()
    const run = script(chat, true, [['canvas_image', { path: 'missing.png' }]])
    chat.mockImplementation(async (input: LLMChatParams) => {
      const index = chat.mock.calls.length - 1
      if (index === 1) {
        const output = input.toolTurns!.at(-1)!.results[0].output
        expect(output).toContain('does not exist')
      }
      return run(input)
    })
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
    const result = await service.chat(generalRequest(), invoke('chat'))
    expect(result.content).toBe('Done.')
    expect(result.attachments ?? []).toHaveLength(0)
    expect(chat).toHaveBeenCalledTimes(2)
    expect(h.fetch).not.toHaveBeenCalled()
    const originals = path.join(
      h.data,
      '.chat_media',
      'user-output',
      threadImageOutputScope(route, scope.conversationId),
      'originals'
    )
    await expect(fs.stat(originals)).rejects.toThrow()
  })

  it('explicit /tool canvas_image returns one display-only attachment without a model call', async () => {
    await fs.writeFile(path.join(root, 'slash.png'), await png())
    const result = await service.chat(
      {
        ...generalRequest(),
        messages: [
          { role: 'user', content: '/tool canvas_image ' + JSON.stringify({ path: 'slash.png' }) }
        ]
      },
      invoke('chat')
    )
    expect(result.content).toContain('Canvas: slash.png (')
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments![0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      fileName: 'canvas-image.png',
      metadata: { source: 'canvas_image', displayOnly: true }
    })
    expect(result.attachments![0].url).toMatch(/^local-media:\/\//)
    expect(cliFromProfile).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each(['chat', 'chatStream'] as const)(
    'repeated publication of the same image in one request yields one attachment (%s)',
    async (method) => {
      await fs.writeFile(path.join(root, 'same.png'), await png())
      const chat = vi.fn()
      const run = script(chat, true, [
        ['canvas_image', { path: 'same.png' }],
        ['canvas_image', { path: 'same.png' }]
      ])
      chat.mockImplementation(async (input: LLMChatParams) => {
        const index = chat.mock.calls.length - 1
        if (index === 2) {
          const output = input.toolTurns!.at(-1)!.results[0].output
          expect(output).toContain('Canvas: same.png (')
        }
        return run(input)
      })
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
      const events: LLMChatStreamResp[] = []
      let list: NonNullable<LLMChatResp['attachments']> = []
      if (method === 'chat') {
        list = (await service.chat(generalRequest(), invoke(method))).attachments ?? []
      } else {
        await service.chatStream(
          generalRequest(),
          { onData: (event) => events.push(event) },
          invoke(method)
        )
        list = events
          .filter((event) => event.type === 'attachment')
          .map((event) => event.attachment!)
      }
      expect(list).toHaveLength(1)
      expect(chat).toHaveBeenCalledTimes(3)
    }
  )
})

describe('canvas_image cross-layer durable replay and pending-decode lifecycle', () => {
  it.each([
    ['chat', true],
    ['chat', false],
    ['chatStream', true],
    ['chatStream', false]
  ] as const)(
    'durable journal replay restores one displayOnly attachment after the source is gone (%s native=%s)',
    async (method, native) => {
      await fs.writeFile(path.join(root, 'pic.png'), await png())
      const chat = vi.fn()
      const run = script(chat, native, [['canvas_image', { path: 'pic.png' }]])
      chat.mockImplementation(run)
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: native } as never)
      const events: LLMChatStreamResp[] = []
      let first: NonNullable<LLMChatResp['attachments']> = []
      if (method === 'chat') {
        first = (await service.chat(generalRequest(), invoke(method))).attachments ?? []
      } else {
        await service.chatStream(
          generalRequest(),
          { onData: (event) => events.push(event) },
          invoke(method)
        )
        first = events
          .filter((event) => event.type === 'attachment')
          .map((event) => event.attachment!)
      }
      expect(first).toHaveLength(1)
      await store.appendEvents(route, [])
      await store.flush()
      const [action] = await toolActions()
      expect(action?.payload).toMatchObject({ ok: true, toolName: 'canvas_image' })
      expect(action?.payload.content).toMatch(/^Canvas: pic\.png \(\d+KB, png\)$/)
      expect((action!.payload.metadata as Record<string, unknown>).source).toBe(
        'agent-thread-canvas-image'
      )
      const mediaRoot = path.join(h.data, '.chat_media')
      const beforeFiles = await mediaFiles(mediaRoot)
      const media = (
        action!.payload.metadata as { media: { relativePath: string; sha256: string } }
      ).media
      const managedPath = path.join(mediaRoot, media.relativePath)
      const managedSha = sha256Hex(await fs.readFile(managedPath))
      const sourcePath = path.join(root, 'pic.png')
      await fs.rm(sourcePath)
      // A reopened runtime + session store replays the durable result of the same invocation.
      const reopened = new AssistantRuntime({
        sessionStore: new AssistantSessionStore(path.join(h.data, 'sessions.json')),
        configProvider: getConfig,
        chatService: { chat: vi.fn() }
      })
      const replayed = await reopened.callTool(
        route,
        'canvas_image',
        { path: 'pic.png' },
        {
          runId: action!.correlationId,
          toolCallId: action!.payload.toolCallId,
          allowedToolNames: ['canvas_image']
        }
      )
      expect(replayed.content).toBe(action!.payload.content)
      vi.spyOn(h.runtime!, 'callTool').mockImplementation((requestedRoute, name, input, options) =>
        reopened.callTool(requestedRoute, name, input, {
          ...options,
          runId: action!.correlationId,
          toolCallId: action!.payload.toolCallId
        })
      )
      const replayChat = vi.fn()
      const replayRun = script(replayChat, native, [['canvas_image', { path: 'pic.png' }]])
      replayChat.mockImplementation(async (input: LLMChatParams) => {
        const index = replayChat.mock.calls.length - 1
        if (index === 1) {
          const output = native
            ? input.toolTurns!.at(-1)!.results[0].output
            : input.messages.at(-1)!.content
          expect(output).toContain(action!.payload.content)
          expect(JSON.stringify(input.messages)).not.toContain('data:image')
          expect(JSON.stringify(input.toolTurns ?? [])).not.toContain('base64')
        }
        return replayRun(input)
      })
      vi.mocked(cliFromProfile).mockReturnValue({
        chat: replayChat,
        supportsNativeTools: native
      } as never)
      const openSpy = vi.spyOn(fs, 'open')
      const replayEvents: LLMChatStreamResp[] = []
      let restored: NonNullable<LLMChatResp['attachments']> = []
      if (method === 'chat') {
        restored = (await service.chat(generalRequest(), invoke(method))).attachments ?? []
      } else {
        await service.chatStream(
          generalRequest(),
          { onData: (event) => replayEvents.push(event) },
          invoke(method)
        )
        restored = replayEvents
          .filter((event) => event.type === 'attachment')
          .map((event) => event.attachment!)
      }
      expect(restored).toEqual(first)
      expect(restored).toHaveLength(1)
      expect(restored[0].metadata).toEqual({ source: 'canvas_image', displayOnly: true })
      if (method === 'chatStream')
        expect(replayEvents.filter((event) => event.type === 'attachment')).toHaveLength(1)
      expect(replayChat).toHaveBeenCalledTimes(2)
      // No source reopen (the file is gone; any read would have errored).
      expect(openSpy.mock.calls.filter(([target]) => String(target) === sourcePath)).toEqual([])
      // No new import: the managed store is unchanged and nothing was opened for writing there.
      expect(await mediaFiles(mediaRoot)).toEqual(beforeFiles)
      expect(sha256Hex(await fs.readFile(managedPath))).toBe(managedSha)
      expect(
        openSpy.mock.calls.filter(
          ([target, flags]) =>
            String(target).includes('.chat_media') &&
            typeof flags === 'string' &&
            /[wa+]/.test(flags)
        )
      ).toEqual([])
      await reopened.flush()
      expect(h.fetch).not.toHaveBeenCalled()
      expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    }
  )

  it.each(
    (['chat', 'chatStream'] as const).flatMap((method) =>
      (['missing', 'corrupt', 'forged-path'] as const).map((ending) => ({ method, ending }))
    )
  )(
    'durable replay with a $ending managed artifact refuses without a path fallback ($method)',
    async ({ method, ending }) => {
      await fs.writeFile(path.join(root, 'refuse.png'), await png())
      const chat = vi.fn()
      const run = script(chat, true, [['canvas_image', { path: 'refuse.png' }]])
      chat.mockImplementation(run)
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
      const firstEvents: LLMChatStreamResp[] = []
      if (method === 'chat') await service.chat(generalRequest(), invoke(method))
      else
        await service.chatStream(
          generalRequest(),
          { onData: (event) => firstEvents.push(event) },
          invoke(method)
        )
      await store.appendEvents(route, [])
      await store.flush()
      const [action] = await toolActions()
      const media = (action!.payload.metadata as { media: { relativePath: string } }).media
      const mediaRoot = path.join(h.data, '.chat_media')
      const managedPath = path.join(mediaRoot, media.relativePath)
      if (ending === 'missing') await fs.rm(managedPath)
      if (ending === 'corrupt') {
        const corrupt = Buffer.from(await fs.readFile(managedPath))
        corrupt[45] ^= 1
        await fs.writeFile(managedPath, corrupt)
      }
      if (ending === 'forged-path') {
        media.relativePath = `user-output/foreign/originals/aa/${'a'.repeat(64)}.png`
      }
      await store.appendEvents(route, [])
      await store.flush()
      const beforeFiles = await mediaFiles(mediaRoot)
      const reopened = new AssistantRuntime({
        sessionStore: new AssistantSessionStore(path.join(h.data, 'sessions.json')),
        configProvider: getConfig,
        chatService: { chat: vi.fn() }
      })
      vi.spyOn(h.runtime!, 'callTool').mockImplementation((requestedRoute, name, input, options) =>
        reopened.callTool(requestedRoute, name, input, {
          ...options,
          runId: action!.correlationId,
          toolCallId: action!.payload.toolCallId
        })
      )
      const replayChat = vi.fn()
      const replayRun = script(replayChat, true, [['canvas_image', { path: 'refuse.png' }]])
      replayChat.mockImplementation(replayRun)
      vi.mocked(cliFromProfile).mockReturnValue({
        chat: replayChat,
        supportsNativeTools: true
      } as never)
      const openSpy = vi.spyOn(fs, 'open')
      const replayEvents: LLMChatStreamResp[] = []
      if (method === 'chat') {
        await expect(service.chat(generalRequest(), invoke(method))).rejects.toMatchObject({
          code: 'CANVAS_IMAGE_RESULT_RESTORE_FAILED'
        })
      } else {
        await service.chatStream(
          generalRequest(),
          { onData: (event) => replayEvents.push(event) },
          invoke(method)
        )
        expect(replayEvents.find((event) => event.type === 'error')?.error).toContain(
          'Saved canvas image result is unavailable or invalid.'
        )
      }
      expect(replayEvents.filter((event) => event.type === 'attachment')).toEqual([])
      expect(
        replayEvents.filter((event) => event.type === 'done' && event.finishReason === 'stop')
      ).toEqual([])
      expect(replayChat).toHaveBeenCalledTimes(1)
      expect(h.fetch).not.toHaveBeenCalled()
      // The source file stays in place; a fallback would have found it. Nothing opens or imports.
      const sourcePath = path.join(root, 'refuse.png')
      await expect(fs.stat(sourcePath)).resolves.toBeTruthy()
      expect(openSpy.mock.calls.filter(([target]) => String(target) === sourcePath)).toEqual([])
      expect(await mediaFiles(mediaRoot)).toEqual(beforeFiles)
      expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
      await reopened.flush()
    }
  )

  it('Stop while the real sharp decode is pending leaves no import, receipt, attachment or follow-up', async () => {
    await fs.writeFile(path.join(root, 'stop.png'), await png())
    const chat = vi.fn()
    const run = script(chat, true, [['canvas_image', { path: 'stop.png' }]])
    chat.mockImplementation(run)
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
    const gate = installDecodeGate()
    const events: LLMChatStreamResp[] = []
    const pending = service.chatStream(
      generalRequest(),
      { onData: (event) => events.push(event) },
      invoke('chatStream')
    )
    await gate.enteredPromise
    await service.cancelConversation(
      { conversationId: scope.conversationId },
      invoke('cancelConversation')
    )
    gate.release()
    await pending
    expect(events.filter((event) => event.type === 'attachment')).toEqual([])
    expect(
      events.some(
        (event) =>
          event.type === 'error' || (event.type === 'done' && event.finishReason === 'cancelled')
      )
    ).toBe(true)
    expect(chat).toHaveBeenCalledTimes(1)
    await expect(fs.stat(mediaOriginals())).rejects.toThrow()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  })

  it('a member stopped while the real sharp decode is pending publishes nothing and starts no follow-up', async () => {
    await fs.writeFile(path.join(root, 'member-stop.png'), await png())
    const db = new MagicAgentEventStore(':memory:')
    initializeAgentTeamStore(() => new AgentTeamStore(db))
    const team = {
      scope: buildCanvasThreadStorageScope(route.scopeId, route.threadId),
      thread: route.threadId,
      lead: scope.conversationId
    }
    seedLiveTeam(db, team, ['member-1'])
    try {
      const chat = vi.fn()
      const run = script(chat, true, [['canvas_image', { path: 'member-stop.png' }]])
      chat.mockImplementation(run)
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
      const gate = installDecodeGate()
      const events: LLMChatStreamResp[] = []
      const pending = service.chatStream(
        {
          route,
          conversationId: 'member-1',
          profileId: 'agent-profile',
          teamMember: { ...team, member: 'member-1' },
          messages: [{ role: 'user', content: 'Show it.' }]
        },
        { onData: (event) => events.push(event) },
        invoke('chatStream')
      )
      await gate.enteredPromise
      const stopped = await service.agentTeamAction(
        {
          route,
          conversationId: scope.conversationId,
          team,
          action: { kind: 'stop', member: 'member-1' }
        },
        invoke('agentTeamAction')
      )
      expect(stopped.changed).toBe(true)
      gate.release()
      await pending
      expect(events.filter((event) => event.type === 'attachment')).toEqual([])
      expect(
        events.some((event) => event.type === 'done' && event.finishReason === 'cancelled')
      ).toBe(true)
      expect(chat).toHaveBeenCalledTimes(1)
      await expect(fs.stat(mediaOriginals('member-1'))).rejects.toThrow()
      expect(h.fetch).not.toHaveBeenCalled()
    } finally {
      closeAgentTeamStore()
    }
  })

  it('Team End while the real sharp decode is pending publishes no import, attachment or follow-up', async () => {
    await fs.writeFile(path.join(root, 'team-end.png'), await png())
    const db = new MagicAgentEventStore(':memory:')
    initializeAgentTeamStore(() => new AgentTeamStore(db))
    const team = {
      scope: buildCanvasThreadStorageScope(route.scopeId, route.threadId),
      thread: route.threadId,
      lead: scope.conversationId
    }
    seedLiveTeam(db, team, ['member-1'])
    try {
      const chat = vi.fn()
      const run = script(chat, true, [['canvas_image', { path: 'team-end.png' }]])
      chat.mockImplementation(run)
      vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
      const gate = installDecodeGate()
      const events: LLMChatStreamResp[] = []
      const pending = service.chatStream(
        {
          route,
          conversationId: 'member-1',
          profileId: 'agent-profile',
          teamMember: { ...team, member: 'member-1' },
          messages: [{ role: 'user', content: 'Show it.' }]
        },
        { onData: (event) => events.push(event) },
        invoke('chatStream')
      )
      await gate.enteredPromise
      await service.endTeam(team)
      gate.release()
      await pending
      expect(events.filter((event) => event.type === 'attachment')).toEqual([])
      await expect(fs.stat(mediaOriginals('member-1'))).rejects.toThrow()
      expect(chat).toHaveBeenCalledTimes(1)
      expect(h.fetch).not.toHaveBeenCalled()
    } finally {
      closeAgentTeamStore()
    }
  })
})
