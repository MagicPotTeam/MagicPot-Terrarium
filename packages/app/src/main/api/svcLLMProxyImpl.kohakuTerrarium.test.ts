// The branch to KohakuTerrarium inside chatStream. KohakuTerrarium itself is a stand-in here.
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config, type LLMAPIProfile } from '@shared/config/config'
import type {
  ChatAttachment,
  LLMChatReq,
  LLMChatStreamReq,
  LLMChatStreamResp
} from '@shared/api/svcLLMProxy'
import type { KtAgent } from '@magicpot/terrarium-core'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { LLMProxySvcImpl } from './svcLLMProxyImpl'

type AgentTurn = Parameters<KtAgent['runTurn']>[0]

const h = vi.hoisted(() => ({
  config: undefined as Config | undefined,
  loaded: [] as string[],
  runTurn: vi.fn(),
  modelChat: vi.fn(),
  cli: vi.fn(),
  callTool: vi.fn(),
  approve: vi.fn(),
  fromId: vi.fn(),
  windowOf: vi.fn(),
  fetch: vi.fn(),
  loadCatalog: vi.fn(async () => ({ skills: [], truncated: false })),
  projectContextReads: [] as string[],
  assemble: vi.fn()
}))
vi.mock('../config/buildEnv', () => ({
  isDev: () => true,
  getBuildEnv: () => ({ pathMap: { data: '/kt-dispatch-test' } })
}))
vi.mock('../config/config', () => ({
  getConfig: () => h.config,
  saveConfig: vi.fn(),
  onConfigCommitted: () => () => undefined
}))
vi.mock(import('@shared/llm'), async (original) => ({
  ...(await original()),
  cliFromProfile: h.cli
}))
vi.mock('../assistantRuntime/runtime', () => ({
  getAssistantRuntime: () => ({ listTools: () => [], callTool: h.callTool })
}))
vi.mock('../mcp/runtime', () => ({
  syncMcpClientManager: vi.fn(async () => undefined),
  getMcpClientManager: () => ({
    listPinnedTools: () => [],
    listConnections: () => [],
    isConnectionSuppressed: () => false
  })
}))
vi.mock('../extensions/generatedRegistry', () => ({
  mainHostExtensionApiV1: { apiServices: [], llmProxy: [] }
}))
vi.mock('electron', () => ({
  net: { fetch: h.fetch },
  webContents: { fromId: h.fromId },
  BrowserWindow: { fromWebContents: h.windowOf }
}))
vi.mock(import('../magicAgentRuntime/creativeToolApproval'), async (original) => ({
  ...(await original()),
  requestCreativeToolApproval: h.approve
}))
vi.mock(import('../customSkill/catalog'), async (original) => ({
  ...(await original()),
  loadUserProceduralCatalog: h.loadCatalog
}))
vi.mock(import('./agentContextFiles'), async (original) => ({
  ...(await original()),
  readProjectContextFiles: async (root: string) => {
    h.projectContextReads.push(root)
    return 'PROJECT CONTEXT SECTION'
  }
}))
vi.mock(import('@shared/binaryChunkProtocol'), async (original) => ({
  ...(await original()),
  assembleBinaryChunks: h.assemble
}))
vi.mock(import('../kt/ktCanvasChat'), async (original) => {
  h.loaded.push('ktCanvasChat')
  return await original()
})
vi.mock('../kt/ktService', () => {
  h.loaded.push('ktService')
  return { getKtAgent: async () => ({ runTurn: h.runTurn }) }
})

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'kt-project',
  threadId: 'pane'
} as const
const url = 'file:///D:/owned/app/out/renderer/index.html#/canvas?id=kt-project'
const invocation = {
  methodName: 'svcLLMProxy.chatStream',
  senderId: 61,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
}
const profiles: LLMAPIProfile[] = ['first', 'second'].map((id) => ({
  id,
  model_name: `${id}-model`,
  base_url: `https://${id}.example/v1/chat/completions`,
  api_key: `${id}-key`
}))

const configure = (
  overrides: Partial<Config> = {},
  on?: boolean,
  api_profiles = profiles
): Config => {
  const base: Config = {
    ...DEFAULT_CONFIG,
    ...overrides,
    llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles }
  }
  if (on === undefined) {
    delete base.project_trace_config?.enable_agent_kohakuterrarium
    return base
  }
  return {
    ...base,
    project_trace_config: {
      ...base.project_trace_config,
      enable_agent_kohakuterrarium: on
    }
  }
}

const plain = (extra: Partial<LLMChatStreamReq> = {}): LLMChatStreamReq => ({
  conversationId: 'kt-conversation',
  route,
  messages: [{ role: 'user', content: 'hello there' }],
  ...extra
})
const marked = (extra: Partial<LLMChatStreamReq> = {}): LLMChatStreamReq =>
  plain({ kohakuTerrarium: { userKeys: ['key-one'] }, ...extra })

type StreamOptions = { invoked?: boolean; service?: LLMProxySvcImpl }
const stream = async (
  req: LLMChatStreamReq,
  o: StreamOptions = {}
): Promise<LLMChatStreamResp[]> => {
  const events: LLMChatStreamResp[] = []
  const service = o.service ?? new LLMProxySvcImpl({ retryModelCapacity: false })
  await service.chatStream(
    req,
    { onData: (event) => events.push(event) },
    o.invoked === false ? undefined : invocation
  )
  return events
}
const endings = (events: LLMChatStreamResp[]): LLMChatStreamResp[] =>
  events.filter((event) => event.done)
/** The one ending of a request that must fail. */
const failureOf = async (req: LLMChatStreamReq, o?: StreamOptions): Promise<string | undefined> => {
  const ends = endings(await stream(req, o))
  expect(ends).toEqual([expect.objectContaining({ finishReason: 'error' })])
  return ends[0].error
}
const lastTurn = (): AgentTurn => h.runTurn.mock.calls.at(-1)?.[0]

/** Random UUIDs in correlationId / requestId differ per request; compare them as fixed text. */
const replaceRandomIds = (value: unknown): unknown => {
  const text = JSON.stringify(value)
  if (text === undefined) return value
  return JSON.parse(
    text.replace(
      /["\u0022][0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[^"\u0022]*["\u0022]/giu,
      '"<random-id>"'
    )
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  h.loaded.length = 0
  h.projectContextReads.length = 0
  h.config = configure({}, true)
  h.modelChat.mockResolvedValue('from the current agent')
  h.cli.mockReturnValue({ chat: h.modelChat })
  h.callTool.mockReset().mockResolvedValue({ content: 'tool result' })
  h.approve.mockResolvedValue(undefined)
  h.runTurn.mockReset().mockImplementation(async (turn: AgentTurn) => {
    turn.prepare(0)
    turn.onEvent({ type: 'text', text: 'from KohakuTerrarium' })
    return 'completed'
  })
  const sender = Object.assign(new EventEmitter(), {
    id: 61,
    isDestroyed: () => false,
    getURL: () => url
  })
  registerMagicAgentTrustedRouteBinding(61, route, {
    trustedUrl: url,
    trustedWebContents: sender
  })
  h.fromId.mockReturnValue(sender)
  h.windowOf.mockReturnValue({ isDestroyed: () => false, webContents: sender })
})
afterEach(() => {
  clearMagicAgentTrustedRouteBindingsForTest()
  vi.unstubAllGlobals()
})

describe('an unmarked request', () => {
  it('is sent exactly as before, whatever the switch says, and loads nothing', async () => {
    const seen: unknown[] = []
    for (const on of [undefined, false, true]) {
      h.config = configure({}, on)
      h.modelChat.mockClear()
      expect(endings(await stream(plain()))).toEqual([
        expect.objectContaining({ type: 'done', content: 'from the current agent' })
      ])
      expect(h.modelChat).toHaveBeenCalledOnce()
      seen.push(replaceRandomIds(JSON.parse(JSON.stringify(h.modelChat.mock.calls[0][0]))))
    }
    expect(JSON.stringify(seen[0])).toContain('hello there')
    expect(seen[1]).toEqual(seen[0])
    expect(seen[2]).toEqual(seen[0])
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(h.loaded).toEqual([])
  })
})

describe('a request marked for KohakuTerrarium', () => {
  it('is answered by it, with one ending and nothing sent by the current agent', async () => {
    const events = await stream(marked())
    expect(events.filter((event) => event.type === 'text-delta')).toHaveLength(1)
    expect(endings(events)).toEqual([
      expect.objectContaining({
        type: 'done',
        content: 'from KohakuTerrarium',
        finishReason: 'stop'
      })
    ])
    expect(h.cli).not.toHaveBeenCalled()
    const turn = lastTurn()
    expect(turn.conversationId).toBe('kt-conversation')
    expect(turn.userKeys).toEqual(['key-one'])
    expect(turn.workDir.length).toBeGreaterThan(0)
    const prepared = JSON.stringify(turn.prepare(0))
    expect(prepared).toContain('hello there')
    expect(prepared).not.toContain('key-one')
  })

  it('is refused when the switch is not on', async () => {
    for (const on of [undefined, false]) {
      h.config = configure({}, on)
      expect(await failureOf(marked())).toBe('KohakuTerrarium is turned off.')
    }
    expect(h.loaded).toEqual([])
    expect(h.cli).not.toHaveBeenCalled()
  })

  it('never goes to a remote server, even when that setting changes meanwhile', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const message = 'KohakuTerrarium is not available while a remote LLM server is used.'
    h.config = configure({ use_remote_llm: true }, true)
    expect(await failureOf(marked())).toBe(message)

    let checked = false
    let reads = 0
    const base = configure({}, true)
    h.config = {
      ...base,
      project_trace_config: {
        ...base.project_trace_config,
        get enable_agent_kohakuterrarium() {
          checked = true
          return true
        }
      },
      get use_remote_llm() {
        if (checked) reads += 1
        return reads > 1
      }
    }
    expect(await failureOf(marked())).toBe(message)
    expect(reads).toBeGreaterThan(1)
    expect(network).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.runTurn).not.toHaveBeenCalled()
  })

  it('must be an ordinary message in an Agent conversation, and streamed', async () => {
    const ordinary = 'KohakuTerrarium only answers ordinary messages.'
    expect(await failureOf(marked({ profileScope: 'qapp' }))).toBe(ordinary)
    expect(await failureOf(marked({ threadImageReview: 'last-output' }))).toBe(ordinary)
    const panel = 'KohakuTerrarium is only available in an Agent conversation.'
    expect(await failureOf(marked(), { invoked: false })).toBe(panel)
    expect(await failureOf(marked({ route: undefined }))).toBe(panel)
    const unary: LLMChatReq = marked()
    await expect(new LLMProxySvcImpl().chat(unary)).rejects.toThrow(
      'KohakuTerrarium requires a streaming request.'
    )
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(h.cli).not.toHaveBeenCalled()
  })

  it('refuses user keys that are not what the panel sends', async () => {
    for (const userKeys of [[], [null]])
      expect(await failureOf(marked({ kohakuTerrarium: { userKeys } }))).toBeTruthy()
    expect(h.runTurn).not.toHaveBeenCalled()
  })

  it('uses the profile the current agent would use, or fails the same way', async () => {
    for (const profileId of [undefined, 'second']) {
      await stream(plain({ profileId }))
      const chosen: LLMAPIProfile = h.cli.mock.calls.at(-1)?.[0]
      expect(chosen.model_name).toBe(`${profileId ?? 'first'}-model`)
      await stream(marked({ profileId }))
      const model = JSON.stringify(lastTurn().prepare(0).model)
      expect(model).toContain(chosen.model_name)
      expect(model).toContain(chosen.api_key)
    }
    h.runTurn.mockClear()
    for (const extra of [{ profileId: 'missing' }, { expectedProfileRevision: 'outdated' }]) {
      const usual = await failureOf(plain(extra))
      expect(usual).toBeTruthy()
      expect(await failureOf(marked(extra))).toBe(usual)
    }
    h.config = configure({}, true, [])
    expect(await failureOf(marked())).toBe(await failureOf(plain()))
    expect(h.runTurn).not.toHaveBeenCalled()
  })

  it('refuses an OCR model', async () => {
    h.config = configure({}, true, [
      {
        id: 'ocr',
        model_name: 'glm-ocr',
        base_url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
        api_key: 'k'
      }
    ])
    expect(await failureOf(marked())).toBe(
      'OCR and tagging models are not supported with KohakuTerrarium.'
    )
  })

  it('reads neither the skill catalog nor the project instructions, where a normal turn reads both', async () => {
    const skilled = configure({}, true)
    h.config = {
      ...skilled,
      llm_config: {
        ...skilled.llm_config,
        proceduralSkillContext: { index: true, paths: false }
      }
    }
    await stream(marked({ assistantPreset: 'general' }))
    expect(h.loadCatalog).not.toHaveBeenCalled()
    expect(h.projectContextReads).toEqual([])
    expect(h.runTurn).toHaveBeenCalledOnce()

    h.runTurn.mockClear()
    h.loadCatalog.mockClear()
    const plainEvents = await stream(plain({ assistantPreset: 'general' }))
    expect(endings(plainEvents)).toEqual([
      expect.objectContaining({ type: 'done', content: 'from the current agent' })
    ])
    expect(h.loadCatalog).toHaveBeenCalled()
    expect(h.projectContextReads.length).toBeGreaterThan(0)
    expect(h.runTurn).not.toHaveBeenCalled()
  })

  it('is refused before anything of KohakuTerrarium is started when a remote host forwards it', async () => {
    expect(await failureOf(marked(), { invoked: false })).toBe(
      'KohakuTerrarium is only available in an Agent conversation.'
    )
    expect(h.loaded).toEqual([])
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(h.cli).not.toHaveBeenCalled()
    expect(h.projectContextReads).toEqual([])
  })

  it('is refused at the top of chat, before any preparation', async () => {
    const unary: LLMChatReq = marked()
    await expect(new LLMProxySvcImpl({ retryModelCapacity: false }).chat(unary)).rejects.toThrow(
      'KohakuTerrarium requires a streaming request.'
    )
    expect(h.loaded).toEqual([])
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(h.cli).not.toHaveBeenCalled()
    expect(h.modelChat).not.toHaveBeenCalled()
  })

  it('keeps the marker and its user keys out of everything the model receives', async () => {
    await stream(marked())
    const turn = lastTurn()
    const prepared = JSON.stringify(turn.prepare(0))
    expect(prepared).not.toContain('kohakuTerrarium')
    expect(prepared).not.toContain('userKeys')
    expect(prepared).not.toContain('key-one')
    expect(h.cli).not.toHaveBeenCalled()

    h.runTurn.mockClear()
    h.modelChat.mockClear()
    await stream(plain())
    expect(h.modelChat).toHaveBeenCalledOnce()
    const sentToModel = JSON.stringify(h.modelChat.mock.calls[0][0])
    expect(sentToModel).not.toContain('kohakuTerrarium')
    expect(sentToModel).not.toContain('userKeys')
    expect(sentToModel).not.toContain('key-one')
  })

  it('materializes a chunked image attachment before KohakuTerrarium sees it and leaves the request untouched', async () => {
    h.assemble.mockResolvedValueOnce(Uint8Array.of(1, 2, 3))
    const binary: NonNullable<ChatAttachment['binary']> = {
      transport: 'chunked-binary-v1',
      reference: {
        version: 1,
        kind: 'content-addressed-binary',
        sha256: 'a'.repeat(64),
        sizeBytes: 3,
        mimeType: 'image/png',
        chunkSize: 3,
        chunkCount: 1
      },
      chunks: [
        {
          version: 1,
          kind: 'content-addressed-binary-chunk',
          sha256: 'a'.repeat(64),
          index: 0,
          chunkCount: 1,
          bytesBase64: 'AQID'
        }
      ]
    }
    const request = marked({
      messages: [
        {
          role: 'user',
          content: 'a picture',
          attachments: [{ type: 'image', url: 'placeholder', binary }]
        }
      ]
    })
    const before = structuredClone(request)
    const events = await stream(request)
    expect(endings(events)).toEqual([
      expect.objectContaining({ type: 'done', content: 'from KohakuTerrarium' })
    ])
    expect(h.assemble).toHaveBeenCalledOnce()
    const turn = lastTurn()
    const content = JSON.stringify(turn.prepare(0))
    expect(content).toContain('data:image/png;base64,AQID')
    expect(content).not.toContain('placeholder')
    expect(content).not.toContain('chunked-binary-v1')
    expect(request).toEqual(before)
  })

  it('rejects a retired profile the same way whether or not the request is marked, without starting KohakuTerrarium', async () => {
    const retired = configure({}, true, [
      {
        id: 'retired',
        model_name: ['chat', 'gpt', '-web'].join(''),
        base_url: 'https://retired.example/v1/chat/completions',
        api_key: 'retired-key'
      }
    ])
    const expected =
      'This browser-based model provider has been removed. Choose a supported API or Codex profile; saved conversations and login data have not been deleted.'
    h.config = retired
    h.runTurn.mockClear()
    h.loaded.length = 0
    expect(await failureOf(marked({ profileId: 'retired' }))).toBe(expected)
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(h.loaded).toEqual([])

    h.runTurn.mockClear()
    h.loaded.length = 0
    expect(await failureOf(plain({ profileId: 'retired' }))).toBe(expected)
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(h.cli).not.toHaveBeenCalled()
  })

  it.each([undefined, 'general'] as const)('can use canvas tools, preset %s', async (preset) => {
    h.runTurn.mockImplementation(async (turn: AgentTurn) => {
      const args = { projectId: 'kt-project' }
      const result = await turn.callTool('canvas.status', args, new AbortController().signal)
      turn.onEvent({ type: 'text', text: `saw ${result}` })
      return 'completed'
    })
    const [end] = endings(await stream(marked({ assistantPreset: preset })))
    expect(end).toMatchObject({ type: 'done', content: 'saw tool result' })
    expect(h.callTool).toHaveBeenCalledOnce()
    expect(h.callTool.mock.calls[0].slice(0, 3)).toEqual([
      expect.objectContaining(route),
      'canvas.status',
      { projectId: 'kt-project' }
    ])
  })

  it('ends once with the error of a failed generation, and closes the canvas', async () => {
    h.callTool.mockRejectedValue(new Error('no credit left'))
    h.runTurn.mockImplementation(async (turn: AgentTurn) => {
      await turn.callTool('image.create', {}, new AbortController().signal).catch(() => undefined)
      return turn.signal.aborted ? 'cancelled' : 'completed'
    })
    expect(await failureOf(marked())).toBe('no credit left')
    await expect(
      lastTurn().callTool('canvas.status', {}, new AbortController().signal)
    ).rejects.toThrow()
    expect(h.callTool).toHaveBeenCalledOnce()
  })

  it('runs no canvas tool once the turn is over', async () => {
    await stream(marked())
    await expect(
      lastTurn().callTool('canvas.status', {}, new AbortController().signal)
    ).rejects.toThrow()
    expect(h.callTool).not.toHaveBeenCalled()
  })

  it('asks in the usual window about tools of KohakuTerrarium', async () => {
    h.runTurn.mockImplementation(async (turn: AgentTurn) => {
      const ok = await turn.confirm(
        { id: 'ask', prompt: 'Allow read?', detail: '{"path":"a.txt"}' },
        new AbortController().signal
      )
      turn.onEvent({ type: 'text', text: ok ? 'allowed' : 'refused' })
      return 'completed'
    })
    expect(endings(await stream(marked()))[0]).toMatchObject({ content: 'allowed' })
    expect(h.approve).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'read',
        args: { path: 'a.txt' },
        route: expect.objectContaining(route)
      })
    )
  })

  it('ends as cancelled when the user stops the conversation', async () => {
    const service = new LLMProxySvcImpl({ retryModelCapacity: false })
    h.runTurn.mockImplementation(async (turn: AgentTurn) => {
      turn.onEvent({ type: 'text', text: 'half an ans' })
      const stopped = new Promise<void>((resolve) =>
        turn.signal.addEventListener('abort', () => resolve(), { once: true })
      )
      const { cancelled } = await service.cancelConversation(
        { conversationId: 'kt-conversation' },
        {
          ...invocation,
          methodName: 'svcLLMProxy.cancelConversation'
        }
      )
      expect(cancelled).toBe(true)
      await stopped
      return 'cancelled'
    })
    expect(endings(await stream(marked(), { service }))).toEqual([
      expect.objectContaining({
        type: 'done',
        finishReason: 'cancelled',
        content: 'half an ans'
      })
    ])
  })
})
