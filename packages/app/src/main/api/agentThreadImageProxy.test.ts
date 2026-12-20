import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MainLlmProxyExtensionV1 } from '../extensions/generatedRegistry'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({
  gifEnabled: false,
  data: '',
  fromId: vi.fn(),
  parent: vi.fn(),
  fetch: vi.fn(),
  createImageGenerator: vi.fn<NonNullable<MainLlmProxyExtensionV1['createThreadImageGenerator']>>(),
  generate: vi.fn(),
  edit: vi.fn(),
  acceptImage: vi.fn(),
  decode: vi.fn(),
  current: vi.fn(),
  runtime: undefined as import('../assistantRuntime/runtime').AssistantRuntime | undefined
}))
vi.mock('electron', () => ({
  MessagePortMain: class {},
  net: {},
  app: { getPath: () => h.data, getAppPath: () => process.cwd(), isReady: () => true },
  webContents: { fromId: h.fromId },
  BrowserWindow: { fromWebContents: h.parent },
  nativeImage: { createFromBuffer: h.decode }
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
vi.mock('../extensions/generatedRegistry', () => ({
  mainHostExtensionApiV1: {
    llmProxy: [
      {
        id: 'local-image-fixture',
        createThreadImageGenerator: h.createImageGenerator,
        createExplicitThreadImageGenerator: h.createImageGenerator
      }
    ]
  }
}))

import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG } from '@shared/config/config'
import type { LLMChatReq, LLMChatResp, LLMChatStreamResp } from '@shared/api/svcLLMProxy'
import type { LLMChatResult } from '@shared/llm'
import { getAgentSessionKey } from '@shared/agent'
import type { ToolResultAction } from '@shared/agent'
import { cliFromProfile } from '@shared/llm'
import { getConfig } from '../config/config'
import * as runtimeModule from '../assistantRuntime/runtime'
import { AssistantRuntime } from '../assistantRuntime/runtime'
import { AssistantSessionStore } from '../assistantRuntime/sessionStore'
import { CODEX_IMAGE_MODEL, ImageGenerationNotStarted } from './codexImageClient'
import {
  CodexImageModelCooldownStore,
  imageCooldownScope,
  closeImageModelCooldownStores
} from './codexImageModelCooldownStore'
import { LLMProxySvcImpl } from './svcLLMProxyImpl'
import { resetChatMediaDirCacheForTests } from '../llmProxy/chatMediaDir'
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
import { createBinaryChunkTransport } from '@shared/binaryChunkProtocol'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'image-project',
  threadId: 'pane'
} as const
const scope = { route, conversationId: 'image-chat' }
const url = 'file:///D:/owned/app/index.html#/canvas?id=image-project'
const invocation = (method: string) => ({
  methodName: `svcLLMProxy.${method}`,
  senderId: 97,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
// Actual one-pixel RGBA PNG with CRC-checked chunks and zlib-compressed scanline.
// Byte persistence is verified here; this is not an installed UI decode test.
const png = () =>
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg2JLyHwAD6AIYhAHF9gAAAABJRU5ErkJggg==',
    'base64'
  )
const gifOutputBytes = (count = 2) =>
  Buffer.concat([
    Buffer.from('47494638396101000100800000000000ffffff', 'hex'),
    Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex'),
    ...Array.from({ length: count }, () =>
      Buffer.from('21f904000a0000002c0000000001000100000202440100', 'hex')
    ),
    Buffer.from([0x3b])
  ])
const highBitGif = () => {
  const bytes = gifOutputBytes()
  for (let index = 0; index < 6; index++) bytes[index] |= 0x80
  return bytes
}
const gifResult = (bytes = gifOutputBytes()): LLMChatResult => ({
  content: '',
  finishReason: 'stop',
  attachments: [
    {
      type: 'image',
      mimeType: 'image/gif',
      url: `data:image/gif;base64,${bytes.toString('base64')}`
    }
  ]
})
const imageResult = (): LLMChatResult => ({
  content: '',
  finishReason: 'stop',
  attachments: [
    {
      type: 'image',
      mimeType: 'image/png',
      url: `data:image/png;base64,${png().toString('base64')}`
    }
  ]
})
let sender: EventEmitter
let store: AssistantSessionStore
let service: LLMProxySvcImpl
const modes = [
  ['chat', false],
  ['chat', true],
  ['chatStream', false],
  ['chatStream', true]
] as const
const args = { prompt: 'A fixture frog cutout', transparent_background: true }
const results = async () => {
  const session = await store.getSession(route)
  return (session?.eventLog ?? [])
    .map((event) => event.metadata?.agentAction as ToolResultAction | undefined)
    .filter((action) => action?.type === 'tool.result')
}

beforeEach(async () => {
  h.gifEnabled = false
  h.data = await fs.realpath(await createNodeTestArtifactDir('proxy-image-tool'))
  resetChatMediaDirCacheForTests()
  const config = structuredClone(DEFAULT_CONFIG)
  config.mcp_config.client.servers = []
  config.llm_config.api_profiles = [
    {
      id: 'agent-profile',
      model_name: 'Agent Model',
      base_url: 'https://text.fixture/v1',
      api_key: 'never-used',
      attachment_transports: ['request-data-url'],
      max_input_images: 5
    }
  ]
  vi.mocked(getConfig).mockReturnValue(config)
  vi.stubEnv('MAGICPOT_MCP_STDIO_SERVER', '')
  h.fetch.mockReset().mockRejectedValue(Error('No fixture may use a live network.'))
  vi.stubGlobal('fetch', h.fetch)
  h.createImageGenerator.mockReset().mockImplementation(() => ({
    gifEnabled: h.gifEnabled,
    approval: {
      backend: 'codex-json-api-key',
      endpoint: 'https://image.fixture/codex',
      profileId: 'agent-profile'
    },
    assertCurrent: h.current,
    generate: h.generate,
    edit: h.edit
  }))
  h.current.mockReset()
  h.generate.mockReset().mockImplementation(async () => imageResult())
  h.edit.mockReset().mockImplementation(async () => imageResult())
  h.acceptImage.mockReset()
  h.decode.mockReset().mockImplementation(() => ({
    isEmpty: () => false,
    getSize: () => ({ width: 1, height: 1 }),
    resize: () => {
      throw Error('One-pixel input must not be resized.')
    }
  }))
  sender = Object.assign(new EventEmitter(), {
    id: 97,
    isDestroyed: () => false,
    getURL: () => url
  })
  registerMagicAgentTrustedRouteBinding(97, route, {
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
  getAssistantTerminalPolicyRuntime()
  vi.stubEnv('NODE_ENV', 'production')
  service = new LLMProxySvcImpl()
})
afterEach(async () => {
  sender?.emit('did-start-navigation')
  closeAssistantTerminalPolicyRuntime()
  await service?.cancelConversation(
    { conversationId: scope.conversationId },
    invocation('cancelConversation')
  )
  await h.runtime?.flush()
  await stopMcpClientManager()
  await stopMagicPotMcpPlatformRuntime()
  clearMagicAgentTrustedRouteBindingsForTest()
  resetChatMediaDirCacheForTests()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  h.runtime = undefined
  closeImageModelCooldownStores()
  await fs.rm(h.data, { recursive: true, force: true })
  vi.clearAllMocks()
})

async function bindExplicitPane(current = scope) {
  const { revision } = await service.managedFirstRunPaneRevision(
    current,
    invocation('managedFirstRunPaneRevision')
  )
  await service.setManagedFirstRunPaneScope(
    { ...current, active: true, lifecycleRevision: revision + 1 },
    invocation('setManagedFirstRunPaneScope')
  )
}
const explicitRequest = () => ({
  scope,
  prompt: 'One fixture',
  profileId: 'agent-profile',
  cancellationId: 'click-1'
})
const explicit = (extra: Partial<Parameters<LLMProxySvcImpl['generateThreadImage']>[0]> = {}) =>
  service.generateThreadImage({ ...explicitRequest(), ...extra }, invocation('generateThreadImage'))
function directGenerator() {
  h.createImageGenerator.mockImplementation(() => ({
    directStillGeneration: true,
    approval: {
      backend: 'openai-images-api-key',
      endpoint: 'https://gateway.fixture/v1',
      profileId: 'agent-profile'
    },
    assertCurrent: h.current,
    generate: h.generate,
    edit: h.edit,
    acceptManagedResult: h.acceptImage
  }))
}
it('explicit image: a click journals exactly one scoped managed image and a repeated click restores it without generation', async () => {
  await bindExplicitPane()
  directGenerator()
  const generated = await explicit()
  expect(generated.attachments).toHaveLength(1)
  expect(generated.attachments![0]).toMatchObject({
    type: 'image',
    media: { kind: 'managed', sha256: createHash('sha256').update(png()).digest('hex') }
  })
  expect(h.acceptImage).toHaveBeenCalledOnce()
  expect((await explicit()).attachments).toEqual(generated.attachments)
  expect(h.generate).toHaveBeenCalledOnce()
  expect(h.acceptImage).toHaveBeenCalledOnce()
  await expect(explicit({ prompt: 'changed under same id' })).rejects.toThrow()
  expect(h.generate).toHaveBeenCalledOnce()
  expect(h.fetch).not.toHaveBeenCalled()
  expect(cliFromProfile).not.toHaveBeenCalled()
})
it('explicit image: authenticated frame, active conversation and pane are required, extra authority fields refused', async () => {
  await expect(explicit()).rejects.toThrow()
  await bindExplicitPane()
  directGenerator()
  for (const other of [
    { ...scope, conversationId: 'elsewhere' },
    { ...scope, route: { ...route, threadId: 'adjacent' } },
    { ...scope, route: { ...route, scopeId: 'wrong' } }
  ])
    await expect(explicit({ scope: other })).rejects.toThrow()
  for (const extra of [
    { messages: [] },
    { skillRuntime: {} },
    { teamMember: {} },
    { config: {} },
    { url: 'https://elsewhere.invalid' },
    { threadImageHistory: [{ path: 'x' }] },
    { threadImageHistory: Array(6).fill(null) }
  ])
    await expect(explicit(extra as never)).rejects.toThrow()
  await expect(
    service.generateThreadImage(explicitRequest(), {
      ...invocation('generateThreadImage'),
      isMainFrame: false
    })
  ).rejects.toThrow()
  sender.emit('did-start-navigation')
  await expect(explicit()).rejects.toThrow()
  expect(h.generate).not.toHaveBeenCalled()
  expect(h.edit).not.toHaveBeenCalled()
})
it.each(['direct', 'stop', 'navigate', 'switch', 'foreign-ref', 'missing-ref'] as const)(
  'explicit image: managed edit %s is authorized only on the exact bound scope',
  async (mode) => {
    await bindExplicitPane()
    directGenerator()
    const image = (await explicit()).attachments![0].media!
    const reference = {
      sha256: image.sha256!,
      mimeType: image.mimeType!,
      sizeBytes: image.sizeBytes!
    }
    const other = { ...scope, conversationId: 'other' }
    if (mode === 'foreign-ref') await bindExplicitPane(other)
    const started = Promise.withResolvers<void>(),
      late = Promise.withResolvers<LLMChatResult>()
    if (mode === 'stop' || mode === 'navigate' || mode === 'switch')
      h.edit.mockImplementationOnce(() => {
        started.resolve()
        return late.promise
      })
    const edited = explicit({
      scope: mode === 'foreign-ref' ? other : scope,
      cancellationId: 'edit-one',
      referenceCount: 1,
      threadImageHistory: [mode === 'missing-ref' ? null : reference]
    }).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error })
    )
    if (mode === 'foreign-ref' || mode === 'missing-ref') {
      expect((await edited).ok).toBe(false)
      expect(h.edit).not.toHaveBeenCalled()
      return
    }
    // The edit uploads directly: no formal approval is ever requested.
    if (mode !== 'direct') await started.promise
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    if (mode === 'stop') {
      for (const cancellationId of ['unrelated', undefined])
        expect(
          (
            await service.cancelConversation(
              { conversationId: scope.conversationId, cancellationId },
              invocation('cancelConversation')
            )
          ).cancelled
        ).toBe(false)
      expect(
        (
          await service.cancelConversation(
            { conversationId: scope.conversationId, cancellationId: 'edit-one' },
            invocation('cancelConversation')
          )
        ).cancelled
      ).toBe(true)
    }
    if (mode === 'navigate') sender.emit('did-start-navigation')
    if (mode === 'switch') await bindExplicitPane(other)
    late.resolve(imageResult())
    expect((await edited).ok).toBe(mode === 'direct')
    expect(h.edit).toHaveBeenCalledOnce()
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)
it('explicit image: Stop during a paid generation rejects overlap and drops a late provider result', async () => {
  await bindExplicitPane()
  directGenerator()
  const started = Promise.withResolvers<void>(),
    late = Promise.withResolvers<LLMChatResult>()
  h.generate.mockImplementationOnce(() => {
    started.resolve()
    return late.promise
  })
  const first = explicit().then(
    () => true,
    () => false
  )
  await started.promise
  await expect(explicit()).rejects.toThrow()
  const stop = await service.cancelConversation(
    { conversationId: scope.conversationId, cancellationId: 'click-1' },
    invocation('cancelConversation')
  )
  expect(stop.cancelled).toBe(true)
  expect(await first).toBe(false)
  late.resolve(imageResult())
  await new Promise((resolve) => setImmediate(resolve))
  await expect(explicit()).rejects.toThrow()
  expect(h.generate).toHaveBeenCalledOnce()
  expect(h.acceptImage).not.toHaveBeenCalled()
})
it.each(['batch', 'journal', 'invalid-still'] as const)(
  'explicit image: %s failure never acknowledges success or redispatches this click',
  async (mode) => {
    await bindExplicitPane()
    directGenerator()
    if (mode === 'batch') {
      const result = imageResult()
      result.attachments!.push(result.attachments![0])
      h.generate.mockResolvedValueOnce(result)
    } else if (mode === 'invalid-still')
      h.generate.mockResolvedValueOnce({
        content: '',
        attachments: [{ type: 'image', mimeType: 'image/png', url: 'data:image/png;base64,QUJD' }]
      })
    else {
      const append = AssistantSessionStore.prototype.appendEvents
      vi.spyOn(AssistantSessionStore.prototype, 'appendEvents').mockImplementation(function (
        this: AssistantSessionStore,
        route,
        events
      ) {
        if (
          events.some((e) => (e.metadata?.agentAction as ToolResultAction)?.type === 'tool.result')
        )
          throw Error('journal full')
        return append.call(this, route, events)
      })
    }
    await expect(explicit()).rejects.toThrow()
    await expect(explicit()).rejects.toThrow()
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.acceptImage).not.toHaveBeenCalled()
  }
)

function model(native: boolean, toolArgs: Record<string, unknown> = args) {
  const chat = vi.fn().mockImplementation(async (input) => {
    expect(input.disableAutomaticImageGeneration).toBe(true)
    if (chat.mock.calls.length > 1) {
      const output = native
        ? input.toolTurns.at(-1).results.at(-1).output
        : input.messages.at(-1).content
      const counts = `image_count=1; edited_images=${toolArgs.num_last_images_to_include ?? 0}`
      // Every fixture output is a real 1x1 raster, so the measured size is always reported.
      const summary = `Image generation completed. ${counts}${toolArgs.gif ? '; output_format=gif' : ''}; image_size=1x1.`
      if (native) expect(output).toBe(summary)
      else expect(output.split('\n').at(-1)).toBe(summary)
      expect(output).not.toMatch(/local-media:|base64,|relativePath|user-output/)
      return { content: 'Generated image receipt received.', finishReason: 'stop' }
    }
    const name = 'image_gen'
    const index = input.tools?.findIndex((tool: { name: string }) => tool.name === name)
    if (native) {
      expect(index, 'Ordinary native thread must discover image_gen.').toBeGreaterThanOrEqual(0)
      return {
        content: '',
        toolCalls: [
          {
            id: 'generate-once',
            name,
            wireName: `mp_tool_${index}`,
            arguments: JSON.stringify(toolArgs)
          }
        ]
      }
    }
    expect(input.systemPrompt).toContain('image_gen')
    return JSON.stringify({ toolName: name, args: toolArgs })
  })
  vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: native } as never)
  return chat
}
function start(
  method: 'chat' | 'chatStream',
  onData: (event: LLMChatStreamResp) => void,
  overrides: Partial<LLMChatReq> = {}
) {
  const req: LLMChatReq = {
    ...scope,
    profileId: 'agent-profile',
    messages: [{ role: 'user', content: 'Generate the reviewed picture once.' }],
    ...overrides
  }
  const call =
    method === 'chat'
      ? service.chat(req, invocation(method))
      : service.chatStream(req, { onData }, invocation(method))
  return call.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  )
}
async function approval() {
  const policy = getAssistantTerminalPolicyRuntime()
  await vi.waitFor(() => expect(policy.listPendingTerminalApprovals()).toHaveLength(1))
  const entry = policy.listPendingTerminalApprovals()[0]
  return {
    entry,
    resolve: (approved = true) =>
      policy.resolvePendingTerminalApproval({
        approvalId: entry.approvalId,
        expectedRevision: entry.revision,
        approved
      })
  }
}

it.each([false, true])('GIF schema is exposed only with MAIN capability=%s', async (enabled) => {
  const provider = await gifProvider(enabled)
  const schema = provider.listTools()[0].inputSchema
  if (enabled)
    expect(schema).toHaveProperty('properties.gif', {
      type: 'object',
      additionalProperties: false,
      properties: {
        frame_count: { type: 'integer', minimum: 2, maximum: 16 },
        frame_duration_ms: { type: 'integer', minimum: 20, maximum: 2000 }
      }
    })
  else expect(schema).not.toHaveProperty('properties.gif')
})

function gifProvider(
  enabled = true,
  messages: import('@shared/llm').ChatMessage[] = [],
  directStillGeneration = false
) {
  return import('./agentThreadImageTools').then(({ createAgentThreadImageTools }) =>
    createAgentThreadImageTools({
      ...scope,
      signal: new AbortController().signal,
      messages,
      generator: {
        gifEnabled: enabled,
        directStillGeneration,
        approval: {
          backend: enabled ? 'codex-json-api-key' : 'openai-images-api-key',
          endpoint: enabled ? 'https://image.fixture/codex' : 'https://image.fixture/v1',
          profileId: 'agent-profile'
        },
        assertCurrent: h.current,
        generate: h.generate,
        edit: h.edit,
        acceptManagedResult: h.acceptImage
      },
      assertLive: () => {},
      assertInvocation: () => {}
    })
  )
}
it.each([
  null,
  false,
  [],
  'gif',
  { frame_count: 1 },
  { frame_count: 17 },
  { frame_count: true },
  { frame_count: 2.5 },
  { frame_count: '2' },
  { frame_duration_ms: 19 },
  { frame_duration_ms: 2001 },
  { frame_duration_ms: false },
  { frame_duration_ms: 20.5 },
  { frameCount: 2 },
  { extra: 1 }
])('GIF invalid controls %j fail before approval or generation', async (gif) => {
  const provider = await gifProvider()
  await expect(
    provider.callTool('image_gen', { ...args, gif }, { route, runId: 'invalid-gif' })
  ).rejects.toThrow('Invalid image_gen')
  expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  expect(h.generate).not.toHaveBeenCalled()
  expect(h.edit).not.toHaveBeenCalled()
})
it('runs each text-only GIF directly, without a formal approval, on a direct backend', async () => {
  const provider = await gifProvider(true, [], true)
  h.generate.mockResolvedValue(gifResult())
  for (const id of ['first', 'second']) {
    await provider.callTool(
      'image_gen',
      { ...args, gif: {} },
      { route, runId: 'two-gifs', toolCallId: id }
    )
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
  expect(h.generate).toHaveBeenCalledTimes(2)
  expect(h.generate).toHaveBeenLastCalledWith(
    args.prompt,
    expect.objectContaining({ gif: {}, assertLive: expect.any(Function) })
  )
  expect(h.edit).not.toHaveBeenCalled()
})

it('a non-direct backend still asks for formal approval before a GIF', async () => {
  const provider = await gifProvider(true, [], false)
  h.generate.mockResolvedValue(gifResult())
  const pending = provider.callTool(
    'image_gen',
    { ...args, gif: {} },
    { route, runId: 'gated-gif', toolCallId: 'gated' }
  )
  const permit = await approval()
  expect(permit.entry.request.request.input).toMatchObject({ gif: {}, output_format: 'gif' })
  expect(h.generate).not.toHaveBeenCalled()
  const denied = expect(pending).rejects.toThrow(/denied by the user/i)
  permit.resolve(false)
  await denied
  expect(h.generate).not.toHaveBeenCalled()
})

it.each([false, true])(
  'a model cannot request GIF on a still-only backend (forged capability argument=%s)',
  async (forgeCapability) => {
    const provider = await gifProvider(false)
    await expect(
      provider.callTool(
        'image_gen',
        {
          ...args,
          gif: {},
          ...(forgeCapability ? { gifEnabled: true } : {})
        },
        { route, runId: 'off' }
      )
    ).rejects.toThrow('Invalid image_gen')
    expect(h.generate).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    [false, true].map((edits) => [method, native, edits] as const)
  )
)(
  'GIF %s native=%s edits=%s has exact approval, managed replay and no GIF input admission',
  async (method, native, edits) => {
    h.gifEnabled = true
    const gifArgs = {
      ...args,
      gif: edits ? {} : { frame_count: 2, frame_duration_ms: 100 },
      ...(edits ? { num_last_images_to_include: 1 } : {})
    }
    const gifBytes = gifOutputBytes()
    h.generate.mockResolvedValue(gifResult(gifBytes))
    h.edit.mockResolvedValue(gifResult(gifBytes))
    const chat = model(native, gifArgs)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const requestInputs: Partial<LLMChatReq> = edits
      ? {
          messages: [
            {
              role: 'user',
              content: 'Animate attached PNG.',
              attachments: [imageResult().attachments![0]]
            }
          ]
        }
      : {}
    const pending = start(method, onData, requestInputs)
    const permit = await Promise.race([
      approval(),
      pending.then((outcome) => {
        throw outcome.ok ? Error('No GIF approval') : outcome.error
      })
    ])
    expect(permit.entry.request.request.input).toMatchObject({ ...gifArgs, output_format: 'gif' })
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.edit).not.toHaveBeenCalled()
    permit.resolve()
    const outcome = await pending
    if (!outcome.ok) throw outcome.error
    const response =
      method === 'chat'
        ? (outcome.value as LLMChatResp)
        : onData.mock.calls.map(([e]) => e).findLast((e) => e.type === 'done')
    expect(response?.attachments).toHaveLength(1)
    expect(response?.attachments?.[0]).toMatchObject({
      mimeType: 'image/gif',
      fileName: 'generated-1.gif'
    })
    const generator = edits ? h.edit : h.generate
    if (edits)
      expect(h.edit).toHaveBeenCalledWith(
        args.prompt,
        [imageResult().attachments![0].url],
        expect.objectContaining({ gif: {} })
      )
    else
      expect(h.generate).toHaveBeenCalledWith(
        args.prompt,
        expect.objectContaining({ gif: { frameCount: 2, frameDurationMs: 100 } })
      )
    expect(generator).toHaveBeenCalledOnce()
    expect(chat).toHaveBeenCalledTimes(2)
    expect(h.decode).toHaveBeenCalledTimes(edits ? 1 : 0)
    const actions = await results()
    expect(actions).toHaveLength(1)
    expect(actions[0]?.payload.ok).toBe(true)
    const receipt = JSON.parse(actions[0]!.payload.content!)
    expect(receipt).toMatchObject({
      completed: true,
      output_format: 'gif',
      gif: gifArgs.gif,
      gif_outputs: [{ width: 1, height: 1, frameCount: 2, totalFramePixels: 2 }]
    })
    await store.flush()
    const reopened = new AssistantRuntime({
      sessionStore: new AssistantSessionStore(path.join(h.data, 'sessions.json')),
      configProvider: getConfig,
      chatService: { chat: vi.fn() }
    })
    vi.spyOn(h.runtime!, 'callTool').mockImplementation((requestedRoute, name, input, options) =>
      reopened.callTool(requestedRoute, name, input, {
        ...options,
        runId: actions[0]!.correlationId,
        toolCallId: actions[0]!.payload.toolCallId
      })
    )
    model(native, gifArgs)
    const replayEvents = vi.fn<(event: LLMChatStreamResp) => void>()
    const replay = await start(method, replayEvents, requestInputs)
    if (!replay.ok) throw replay.error
    const restored =
      method === 'chat'
        ? (replay.value as LLMChatResp)
        : replayEvents.mock.calls.map(([e]) => e).findLast((e) => e.type === 'done')
    expect(restored?.attachments).toEqual(response?.attachments)
    expect(generator).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    await reopened.flush()
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    ['deny', 'stop', 'navigation', 'changed'].map((ending) => [method, native, ending] as const)
  )
)(
  'GIF %s native=%s %s before dispatch never generates or publishes',
  async (method, native, ending) => {
    h.gifEnabled = true
    model(native, { ...args, gif: {} })
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(method, events)
    const permit = await approval()
    if (ending === 'stop')
      await service.cancelConversation(
        { conversationId: scope.conversationId },
        invocation('cancelConversation')
      )
    else if (ending === 'navigation') sender.emit('did-start-navigation')
    else {
      if (ending === 'changed')
        h.current.mockImplementation(() => {
          throw Error('Selected image backend changed.')
        })
      permit.resolve(ending !== 'deny')
    }
    const outcome = await pending
    if (method === 'chat') expect(outcome.ok).toBe(false)
    expect(
      events.mock.calls
        .map(([e]) => e)
        .filter((e) => e.type === 'attachment' || (e.type === 'done' && e.finishReason === 'stop'))
    ).toEqual([])
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.edit).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    const actions = await results()
    expect(actions).toHaveLength(1)
    expect(actions[0]?.payload.ok).toBe(false)
  }
)
it.each(
  modes.flatMap(([method, native]) =>
    ['stop', 'navigation', 'changed'].map((ending) => [method, native, ending] as const)
  )
)(
  'GIF %s native=%s %s after dispatch discards late output with no retry',
  async (method, native, ending) => {
    h.gifEnabled = true
    model(native, { ...args, gif: {} })
    let release!: (r: LLMChatResult) => void
    h.generate.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(method, events)
    const permit = await approval()
    permit.resolve()
    await vi.waitFor(() => expect(h.generate).toHaveBeenCalledOnce())
    if (ending === 'stop')
      await service.cancelConversation(
        { conversationId: scope.conversationId },
        invocation('cancelConversation')
      )
    else if (ending === 'navigation') sender.emit('did-start-navigation')
    else
      h.current.mockImplementation(() => {
        throw Error('Selected image backend changed.')
      })
    release(gifResult())
    const outcome = await pending
    if (method === 'chat') expect(outcome.ok).toBe(false)
    await vi.waitFor(async () => {
      const actions = await results()
      expect(actions).toHaveLength(1)
      expect(actions[0]?.payload).toMatchObject({
        ok: false,
        error: { code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' }
      })
    })
    expect(
      events.mock.calls
        .map(([e]) => e)
        .filter((e) => e.type === 'attachment' || (e.type === 'done' && e.finishReason === 'stop'))
    ).toEqual([])
    if (ending === 'navigation')
      expect(
        events.mock.calls.map(([e]) => e).filter((e) => e.type === 'done' || e.type === 'error')
      ).toEqual([])
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.edit).not.toHaveBeenCalled()
    await expect(fs.stat(path.join(h.data, '.chat_media'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  }
)

it.each([
  'still',
  'missing-frames',
  'wrong-count',
  'oversized',
  'invalid-second',
  'high-bit-signature',
  'high-bit-second',
  'unrequested'
] as const)(
  'GIF output %s fails after dispatch without managed publication or automatic retry',
  async (kind) => {
    const provider = await gifProvider()
    let output = gifResult()
    const input = { ...args, ...(kind !== 'unrequested' ? { gif: { frame_count: 2 } } : {}) }
    if (kind === 'still') output = imageResult()
    if (kind === 'missing-frames') output = gifResult(gifOutputBytes(1))
    if (kind === 'wrong-count') output = gifResult(gifOutputBytes(3))
    if (kind === 'oversized') {
      const bytes = gifOutputBytes()
      bytes.writeUInt16LE(4097, 6)
      output = gifResult(bytes)
    }
    if (kind === 'invalid-second')
      output.attachments!.push(gifResult(Buffer.from('GIF89a')).attachments![0])
    if (kind === 'high-bit-signature') output = gifResult(highBitGif())
    if (kind === 'high-bit-second')
      output.attachments!.push(gifResult(highBitGif()).attachments![0])
    h.generate.mockResolvedValue(output)
    const pending = provider
      .callTool('image_gen', input, { route, runId: kind, toolCallId: kind })
      .catch((error) => error)
    const permit = await approval()
    permit.resolve()
    expect(await pending).toMatchObject({
      code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      retryBlocked: true
    })
    expect(provider.completedAttachments()).toEqual([])
    expect(h.generate).toHaveBeenCalledOnce()
    await expect(fs.stat(path.join(h.data, '.chat_media'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  }
)

it.each(['response', 'store'] as const)(
  'keeps a safe, actionable %s failure after dispatch without releasing retry protection',
  async (stage) => {
    const provider = await gifProvider(false)
    if (stage === 'response')
      h.generate.mockRejectedValueOnce(
        Object.assign(new Error('SECRET_PAYLOAD'), {
          imageFailureStage: 'decode',
          imageHttpStatus: 200
        })
      )
    else
      h.generate.mockResolvedValueOnce({
        content: '',
        finishReason: 'stop',
        attachments: [{ type: 'image', mimeType: 'image/png', url: 'data:image/png;base64,QUJD' }]
      })
    const pending = provider
      .callTool('image_gen', args, { route, runId: 'image-diag', toolCallId: 'one' })
      .catch((e) => e)
    const permit = await approval()
    permit.resolve()
    const error = await pending
    expect(error).toMatchObject({ code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', retryBlocked: true })
    expect(error.message).toContain(stage === 'response' ? 'HTTP 200' : '本地图片库未完成保存')
    expect(error.message).not.toContain('SECRET_PAYLOAD')
    expect(error.message).not.toContain('base64')
    await expect(
      provider.callTool(
        'image_gen',
        { ...args, prompt: 'Revised fixture prompt' },
        {
          route,
          runId: 'image-diag',
          toolCallId: 'fresh-id'
        }
      )
    ).rejects.toMatchObject({ code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', retryBlocked: true })
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each(['chat', 'chatStream'] as const)(
  '%s ends after an uncertain Images POST even when another call has a fresh ID',
  async (method) => {
    const { codexMainLlmProxyExtension } = await import('../extensions/codexMainExtension')
    const config = getConfig()
    config.llm_config.api_profiles[0].codex_image_profile_id = 'image-backend'
    config.llm_config.api_profiles.push({
      id: 'image-backend',
      call_type: 'cliproxyapi',
      model_name: 'fixture-backend',
      base_url: 'https://images.fixture/v1',
      api_key: 'fixture-image-only-key'
    })
    h.createImageGenerator.mockImplementation(
      codexMainLlmProxyExtension.createThreadImageGenerator!
    )
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))

    const chat = vi.fn().mockImplementation(async (input) => {
      const name = 'image_gen'
      const index = input.tools.findIndex((tool: { name: string }) => tool.name === name)
      expect(index).toBeGreaterThanOrEqual(0)
      expect(input.disableAutomaticImageGeneration).toBe(true)
      const call = (id: string) => ({
        id,
        name,
        wireName: `mp_tool_${index}`,
        arguments: JSON.stringify({ ...args, prompt: `${method}: ${id}` })
      })
      return {
        content: '',
        finishReason: 'tool_call',
        toolCalls:
          chat.mock.calls.length === 1
            ? [call('first'), call('fresh-in-batch')]
            : [call('fresh-model-step')]
      }
    })
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const outcome = await start(method, onData)
    if (method === 'chat') {
      expect(outcome).toMatchObject({
        ok: false,
        error: {
          code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
          message: expect.stringContaining('HTTP 503')
        }
      })
    } else {
      expect(outcome.ok).toBe(true)
      const events = onData.mock.calls.map(([event]) => event)
      expect(events.filter((event) => event.type === 'error')).toMatchObject([
        { error: expect.stringContaining('HTTP 503') }
      ])
      expect(events.findLast((event) => event.type === 'done')?.finishReason).toBe('error')
      expect(events.some((event) => event.type === 'attachment')).toBe(false)
    }
    expect(chat).toHaveBeenCalledOnce() // No new model step, even to request a new tool ID.
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(
      'https://images.fixture/v1/images/generations',
      expect.objectContaining({ method: 'POST' })
    )
    expect(JSON.parse(String(h.fetch.mock.calls[0][1].body))).toMatchObject({
      model: CODEX_IMAGE_MODEL,
      prompt: `${method}: first`
    })
    expect((await results()).map((action) => action!.payload)).toMatchObject([
      { toolName: 'image_gen', ok: false, error: { code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' } }
    ])
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each([
  ['chat', 'saved'],
  ['chat', 'save refused'],
  ['chatStream', 'saved'],
  ['chatStream', 'save refused']
] as const)(
  '%s keeps the image cooldown until the tool receipt is durable (%s)',
  async (method, ending) => {
    const { codexMainLlmProxyExtension } = await import('../extensions/codexMainExtension')
    const config = getConfig()
    const endpoint = 'https://images.fixture/v1'
    const key = 'fixture-image-only-key'
    const imageBackend = {
      id: 'image-backend',
      call_type: 'cliproxyapi' as const,
      model_name: 'fixture',
      base_url: endpoint,
      api_key: key
    }
    config.llm_config.api_profiles[0].codex_image_profile_id = imageBackend.id
    config.llm_config.api_profiles.push(imageBackend)
    const database = () => path.join(h.data, 'codex-image-cooldown-v1.sqlite')
    const cooldownKey = await imageCooldownScope(endpoint, 'images-key', key, 'generations:still')
    const imageModel = CODEX_IMAGE_MODEL
    new CodexImageModelCooldownStore(database, () => Date.now() - 61_000).rejected(
      cooldownKey,
      imageModel
    )
    const cooldown = new CodexImageModelCooldownStore(database)
    const expired = cooldown.probe(cooldownKey, imageModel)
    expect(expired).toEqual({ cooling: false, revision: expect.any(String) })
    h.createImageGenerator.mockImplementation(
      codexMainLlmProxyExtension.createThreadImageGenerator!
    )
    h.fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: png().toString('base64') }] }))

    const appendEvents = store.appendEvents.bind(store)
    const finishWrite = Promise.withResolvers<void>()
    let journalWriteEntered = false
    vi.spyOn(store, 'appendEvents').mockImplementation(async (target, events) => {
      if (
        events.some((event) => {
          const action = event.metadata?.agentAction as ToolResultAction | undefined
          return (
            action?.type === 'tool.result' &&
            action.payload.toolName === 'image_gen' &&
            action.payload.ok
          )
        })
      ) {
        journalWriteEntered = true
        await finishWrite.promise
        if (ending === 'save refused') throw new Error('Fixture: image receipt write refused')
      }
      return appendEvents(target, events)
    })
    const prompt = `${method}: ${ending} — ${args.prompt}`
    const chat = model(true, { ...args, prompt })
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const request = start(method, onData)
    const fromDisk = async () =>
      (
        await new AssistantSessionStore(path.join(h.data, 'sessions.json')).getSession(route)
      )?.eventLog
        .map((event) => event.metadata?.agentAction as ToolResultAction | undefined)
        .filter((action) => action?.type === 'tool.result')
    try {
      await vi.waitFor(() => expect(journalWriteEntered).toBe(true))
      expect(await fromDisk()).toEqual([])
      expect(cooldown.probe(cooldownKey, imageModel)).toEqual(expired)
      expect(onData.mock.calls.some(([event]) => event.type === 'attachment')).toBe(false)
      finishWrite.resolve()
      const outcome = await request
      const events = onData.mock.calls.map(([event]) => event)
      if (ending === 'saved') {
        expect(outcome.ok).toBe(true)
        expect(await fromDisk()).toMatchObject([{ payload: { toolName: 'image_gen', ok: true } }])
        expect(cooldown.probe(cooldownKey, imageModel)).toEqual({ cooling: false, revision: null })
        expect(chat).toHaveBeenCalledTimes(2)
        if (method === 'chatStream')
          expect(events.filter((event) => event.type === 'attachment')).toHaveLength(1)
        else if (outcome.ok) expect((outcome.value as LLMChatResp).attachments).toHaveLength(1)
      } else {
        expect(await fromDisk()).toEqual([])
        expect(cooldown.probe(cooldownKey, imageModel)).toEqual(expired)
        expect(chat).toHaveBeenCalledOnce()
        if (method === 'chatStream') {
          expect(events.filter((event) => event.type === 'attachment')).toEqual([])
          expect(events.find((event) => event.type === 'error')).toMatchObject({
            error: expect.stringContaining('receipt write refused')
          })
        } else {
          expect(outcome).toMatchObject({
            ok: false,
            error: { message: expect.stringContaining('receipt write refused') }
          })
        }
      }
      expect(h.fetch).toHaveBeenCalledExactlyOnceWith(
        `${endpoint}/images/generations`,
        expect.objectContaining({ method: 'POST' })
      )
      expect(JSON.parse(String(h.fetch.mock.calls[0][1].body))).toMatchObject({
        model: imageModel,
        prompt
      })
      expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    } finally {
      finishWrite.resolve()
      await request
    }
  }
)

it.each(['busy', 'cooling'] as const)(
  'reports %s as not sent and refuses a new tool ID for this request',
  async (reason) => {
    const provider = await gifProvider(false, [], true)
    const notStarted = new ImageGenerationNotStarted(reason)
    h.generate.mockRejectedValueOnce(notStarted)
    const call = { route, runId: 'image-not-started', toolCallId: 'initial' }
    const error = await provider.callTool('image_gen', args, call).catch((failure) => failure)
    expect(error).toBe(notStarted)
    expect(error).toMatchObject({ retryBlocked: true })
    expect(error.message).toMatch(/no request sent/i)
    expect(error.code).not.toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
    await expect(provider.callTool('image_gen', args, { ...call, toolCallId: 'new' })).rejects.toBe(
      notStarted
    )
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.acceptImage).not.toHaveBeenCalled()
  }
)

it.each(['saved', 'second import fails', 'acknowledgement fails'] as const)(
  'acknowledges the original image result only after every managed import: %s',
  async (outcome) => {
    const media = await import('../llmProxy/managedMediaStore')
    const importManagedMediaStream = media.importManagedMediaStream
    const output = { ...imageResult(), attachments: [variant(3), variant(7)] }
    output.attachments[1] = { ...output.attachments[0] }
    h.generate.mockResolvedValueOnce(output)
    const importStream = vi.spyOn(media, 'importManagedMediaStream')
    let successfulImports = 0
    importStream.mockImplementation(async (...params) => {
      if (outcome === 'second import fails' && successfulImports === 1)
        throw new Error('Fixture denied second managed import.')
      const imported = await importManagedMediaStream(...params)
      successfulImports++
      return imported
    })
    h.acceptImage.mockImplementation(() => {
      if (outcome === 'acknowledgement fails')
        throw new Error('Fixture failed cooldown acknowledgement.')
    })
    const provider = await gifProvider(false, [], true)
    const call = { route, runId: 'image-managed-result', toolCallId: 'initial' }
    const result = provider.callTool('image_gen', args, call)
    if (outcome === 'second import fails') {
      await expect(result).rejects.toMatchObject({
        code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
        retryBlocked: true
      })
      expect(successfulImports).toBe(1)
      expect(h.acceptImage).not.toHaveBeenCalled()
      expect(provider.completedAttachments()).toEqual([])
      await expect(
        provider.callTool('image_gen', args, { ...call, toolCallId: 'new' })
      ).rejects.toMatchObject({
        code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
        retryBlocked: true
      })
    } else {
      const receipt = await result
      expect(h.acceptImage).not.toHaveBeenCalled()
      await provider.acceptCompletedResult(receipt)
      await provider.acceptCompletedResult(receipt)
      expect(provider.completedAttachments()).toHaveLength(2)
      expect(successfulImports).toBe(2)
      expect(h.acceptImage).toHaveBeenCalledOnce()
      expect(h.acceptImage.mock.calls[0][0]).toBe(output)
      expect(importStream.mock.invocationCallOrder[1]).toBeLessThan(
        h.acceptImage.mock.invocationCallOrder[0]
      )
    }
    expect(importStream).toHaveBeenCalledTimes(2)
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.edit).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(['fresh', 'replay'] as const)(
  'GIF %s owned output remains a newest input sentinel, never substitutes the older PNG',
  async (kind) => {
    const provider = await gifProvider(true, [
      { role: 'user', content: '', attachments: [imageResult().attachments![0]] }
    ])
    h.generate.mockResolvedValue(gifResult())
    const generated = provider.callTool(
      'image_gen',
      { ...args, gif: {} },
      { route, runId: 'gif', toolCallId: 'gif' }
    )
    const permit = await approval()
    permit.resolve()
    const result = await generated
    const restored =
      kind === 'fresh'
        ? provider
        : await gifProvider(true, [
            { role: 'user', content: '', attachments: [imageResult().attachments![0]] }
          ])
    await restored.acceptCompletedResult(result)
    await restored.acceptCompletedResult(result)
    expect(restored.completedAttachments()).toHaveLength(1)
    await expect(
      restored.callTool(
        'image_gen',
        { ...args, num_last_images_to_include: 1 },
        { route, runId: 'do-not-skip-gif' }
      )
    ).rejects.toThrow()
    expect(h.edit).not.toHaveBeenCalled()
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each([
  'still-only-backend',
  'forged-summary',
  'malformed-summary',
  'invalid-controls',
  'missing-output-mode',
  'wrong-scope',
  'missing-file'
] as const)('GIF replay %s never publishes, rereads input or regenerates', async (kind) => {
  const provider = await gifProvider()
  h.generate.mockResolvedValue(gifResult())
  const pending = provider.callTool(
    'image_gen',
    { ...args, gif: {} },
    { route, runId: 'source', toolCallId: 'source' }
  )
  const permit = await approval()
  permit.resolve()
  const result = await pending
  const receipt = JSON.parse(result.content)
  if (kind === 'forged-summary') receipt.gif_outputs[0].frameCount = 16
  if (kind === 'malformed-summary') receipt.gif_outputs[0] = null
  if (kind === 'invalid-controls') receipt.gif = { frame_count: true }
  if (kind === 'missing-output-mode') delete receipt.output_format
  if (kind === 'wrong-scope')
    receipt.images[0].media.relativePath = receipt.images[0].media.relativePath.replace(
      'user-output/',
      'thread-attachments/'
    )
  if (kind === 'missing-file')
    await fs.unlink(path.join(h.data, '.chat_media', receipt.images[0].media.relativePath))
  const restored = await gifProvider(kind !== 'still-only-backend')
  await expect(
    restored.acceptCompletedResult({ ...result, content: JSON.stringify(receipt) })
  ).rejects.toMatchObject({ code: 'IMAGE_RESULT_RESTORE_FAILED', retryBlocked: true })
  expect(restored.completedAttachments()).toEqual([])
  expect(h.generate).toHaveBeenCalledOnce()
  expect(h.edit).not.toHaveBeenCalled()
  expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
})

it.each([0, 1])(
  'GIF replay rejects integrity-matching high-bit signature at batch index %s without partial publication',
  async (index) => {
    const source = await gifProvider()
    h.generate.mockResolvedValue(gifResult())
    const pending = source.callTool(
      'image_gen',
      { ...args, gif: {} },
      { route, runId: 'legacy-signature', toolCallId: 'legacy-signature' }
    )
    const permit = await approval()
    permit.resolve()
    const result = await pending
    const receipt = JSON.parse(result.content)
    const [{ getChatMediaDir, getChatMediaNamespaceDir }, { importManagedMedia }] =
      await Promise.all([
        import('../llmProxy/chatMediaDir'),
        import('../llmProxy/managedMediaStore')
      ])
    // Model a legacy stored malformed GIF with valid store hash/metadata. The
    // unchanged store's ASCII sniff is not the Agent structural-signature barrier.
    const scopeHash = createHash('sha256')
      .update(JSON.stringify([getAgentSessionKey(route), scope.conversationId]))
      .digest('hex')
    const imported = await importManagedMedia(
      getChatMediaNamespaceDir('user-output', scopeHash),
      {
        bytes: highBitGif(),
        mimeType: 'image/gif',
        originalFileName: `generated-${index + 1}.gif`,
        provenance: { source: 'legacy-signature-fixture' }
      },
      { authorizedRoot: getChatMediaDir() }
    )
    const invalid = {
      type: 'image',
      media: imported.reference,
      mimeType: 'image/gif',
      url: imported.localMediaUrl,
      fileName: `generated-${index + 1}.gif`
    }
    if (index === 0) receipt.images[0] = invalid
    else {
      receipt.images.push(invalid)
      receipt.image_count = 2
      receipt.gif_outputs.push({ ...receipt.gif_outputs[0] })
    }
    const inspect = vi.spyOn(await import('./agentThreadImageGif'), 'inspectThreadImageGif')
    const restored = await gifProvider()
    await expect(
      restored.acceptCompletedResult({ ...result, content: JSON.stringify(receipt) })
    ).rejects.toMatchObject({ code: 'IMAGE_RESULT_RESTORE_FAILED', retryBlocked: true })
    expect(inspect).toHaveBeenLastCalledWith(highBitGif())
    expect(restored.completedAttachments()).toEqual([])
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.edit).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each(modes)(
  'provider mutation during %s native=%s cannot replace the captured image_gen input',
  async (method, native) => {
    const image = imageResult().attachments![0]
    const originalUrl = image.url
    const chat = model(native, { ...args, num_last_images_to_include: 1 })
    const respond = chat.getMockImplementation()!
    const replaced = vi.fn()
    chat.mockImplementation(async (input) => {
      // This models a careless provider-side in-place image replacement, not a
      // production transformer. The tool's original request snapshot must survive.
      const attachment = input.messages?.[0]?.attachments?.[0]
      if (attachment) {
        attachment.url = 'data:image/png;base64,AAAA'
        replaced(attachment.url)
      }
      return respond(input)
    })
    const pending = start(method, vi.fn(), {
      messages: [{ role: 'user', content: 'Use the original image.', attachments: [image] }]
    })
    const permit = await Promise.race([
      approval(),
      pending.then((outcome) => {
        throw outcome.ok ? Error('No image approval') : outcome.error
      })
    ])
    expect(replaced).toHaveBeenCalledWith('data:image/png;base64,AAAA')
    expect(permit.entry.request.request.input).toMatchObject({
      inputImages: [
        expect.objectContaining({
          sourceSha256: createHash('sha256').update(png()).digest('hex'),
          sha256: createHash('sha256').update(png()).digest('hex')
        })
      ]
    })
    permit.resolve()
    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw outcome.error
    expect(h.edit).toHaveBeenCalledWith(
      args.prompt,
      [originalUrl],
      expect.objectContaining({ transparentBackground: true, signal: expect.any(AbortSignal) })
    )
  }
)

it.each(modes)(
  'binary %s native=%s retains captured original bytes across provider mutation and approval',
  async (method, native) => {
    const original = png()
    const binary = await createBinaryChunkTransport(original, {
      mimeType: 'image/png',
      chunkSize: 32
    })
    const image = {
      type: 'image' as const,
      url: 'binary:reference-not-a-path',
      mimeType: 'image/png',
      binary: { transport: 'chunked-binary-v1' as const, ...binary }
    }
    const originalFrames = structuredClone(image.binary)
    const expectedUrl = `data:image/png;base64,${original.toString('base64')}`
    const chat = model(native, { ...args, num_last_images_to_include: 1 })
    const respond = chat.getMockImplementation()!
    const replaced = vi.fn()
    chat.mockImplementation(async (input) => {
      const attachment = input.messages?.[0]?.attachments?.[0]
      if (attachment) {
        attachment.url = 'data:image/png;base64,AAAA'
        replaced(attachment.url)
      }
      return respond(input)
    })
    const pending = start(method, vi.fn(), {
      messages: [{ role: 'user', content: 'Edit exact binary.', attachments: [image] }]
    })
    const permit = await Promise.race([
      approval(),
      pending.then((outcome) => {
        throw outcome.ok ? Error('No image approval') : outcome.error
      })
    ])
    expect(replaced).toHaveBeenCalledWith('data:image/png;base64,AAAA')
    const hash = createHash('sha256').update(original).digest('hex')
    expect(permit.entry.request.request.input).toMatchObject({
      inputImages: [
        expect.objectContaining({ sourceSha256: hash, sha256: hash, sizeBytes: original.length })
      ]
    })
    expect(image.binary).toEqual(originalFrames)
    permit.resolve()
    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw outcome.error
    expect(h.edit).toHaveBeenCalledWith(
      args.prompt,
      [expectedUrl],
      expect.objectContaining({ transparentBackground: true, signal: expect.any(AbortSignal) })
    )
  }
)

it('invalid newest sentinel in the direct tool-provider snapshot never falls back to an older image', async () => {
  const older = imageResult().attachments![0]
  const newest = {
    type: 'image' as const,
    url: `data:image/png;base64,${'A'.repeat(28_000_100)}`,
    mimeType: 'image/png'
  }
  const provider = await gifProvider(false, [
    { role: 'user', content: 'Use newest only.', attachments: [older, newest] }
  ])
  await expect(
    provider.callTool(
      'image_gen',
      { ...args, num_last_images_to_include: 1 },
      {
        route,
        runId: 'invalid-newest-sentinel'
      }
    )
  ).rejects.toThrow('Recent image')
  expect(h.edit).not.toHaveBeenCalled()
  expect(h.generate).not.toHaveBeenCalled()
  expect(h.decode).not.toHaveBeenCalled()
  expect(h.fetch).not.toHaveBeenCalled()
  expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
})

it.each(modes)(
  'recent %s native=%s edits a supplied image after exact upload approval',
  async (method, native) => {
    const editArgs = { ...args, num_last_images_to_include: 1 }
    const chat = model(native, editArgs)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const image = imageResult().attachments![0]
    const pending = start(method, onData, {
      messages: [{ role: 'user', content: 'Add the reviewed hat.', attachments: [image] }]
    })
    const permit = await Promise.race([
      approval(),
      pending.then((outcome) => {
        throw outcome.ok ? Error('Request ended without image upload approval.') : outcome.error
      })
    ])
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.edit).not.toHaveBeenCalled()
    const hash = createHash('sha256').update(png()).digest('hex')
    expect(permit.entry.request.request.input).toMatchObject({
      ...editArgs,
      endpoint: 'https://image.fixture/codex',
      inputImages: [
        expect.objectContaining({
          sourceSha256: hash,
          sha256: hash,
          sizeBytes: png().length,
          mimeType: 'image/png',
          width: 1,
          height: 1
        })
      ]
    })
    expect(JSON.stringify(permit.entry)).not.toContain('base64,')
    permit.resolve()
    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw outcome.error
    const response =
      method === 'chat'
        ? (outcome.value as LLMChatResp)
        : onData.mock.calls.map(([event]) => event).findLast((event) => event.type === 'done')
    expect(response?.attachments).toHaveLength(1)
    expect(response?.attachments?.[0].url).toMatch(/^local-media:/)
    expect(h.edit).toHaveBeenCalledOnce()
    expect(h.edit).toHaveBeenCalledWith(
      args.prompt,
      [image.url],
      expect.objectContaining({ transparentBackground: true, signal: expect.any(AbortSignal) })
    )
    expect(h.generate).not.toHaveBeenCalled()
    expect(chat).toHaveBeenCalledTimes(2)
    const actions = await results()
    expect(actions).toHaveLength(1)
    expect(JSON.parse(actions[0]!.payload.content!)).toMatchObject({
      completed: true,
      edited_images: 1,
      image_count: 1
    })
    await store.flush()
    const reopened = new AssistantRuntime({
      sessionStore: new AssistantSessionStore(path.join(h.data, 'sessions.json')),
      configProvider: getConfig,
      chatService: { chat: vi.fn() }
    })
    await expect(
      reopened.callTool(route, 'image_gen', editArgs, {
        runId: actions[0]!.correlationId,
        toolCallId: actions[0]!.payload.toolCallId,
        allowedToolNames: ['image_gen']
      })
    ).resolves.toMatchObject({ content: actions[0]!.payload.content })
    expect(h.edit).toHaveBeenCalledOnce()
    expect(h.generate).not.toHaveBeenCalled()
    // Conditional replay: MAIN supplies the original identity. Restoring output
    // does not re-read/re-decode/re-upload an input or grant a fresh edit permit.
    vi.spyOn(h.runtime!, 'callTool').mockImplementation((requestedRoute, name, input, options) =>
      reopened.callTool(requestedRoute, name, input, {
        ...options,
        runId: actions[0]!.correlationId,
        toolCallId: actions[0]!.payload.toolCallId
      })
    )
    const decodedBeforeReplay = h.decode.mock.calls.length
    model(native, editArgs)
    const replayData = vi.fn<(event: LLMChatStreamResp) => void>()
    const resumed = await start(method, replayData)
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) throw resumed.error
    const restored =
      method === 'chat'
        ? (resumed.value as LLMChatResp)
        : replayData.mock.calls.map(([event]) => event).findLast((event) => event.type === 'done')
    expect(restored?.attachments).toEqual(response?.attachments)
    expect(h.edit).toHaveBeenCalledOnce()
    expect(h.decode).toHaveBeenCalledTimes(decodedBeforeReplay)
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    await reopened.flush()
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

const sourceImage = () => imageResult().attachments![0]
const variant = (value: number) => {
  const data = Buffer.from(`fixture\0${value}`),
    part = Buffer.alloc(data.length + 12)
  part.writeUInt32BE(data.length)
  part.write('tEXt', 4)
  data.copy(part, 8)
  let crc = 0xffffffff
  for (const byte of part.subarray(4, -4)) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  part.writeUInt32BE((crc ^ 0xffffffff) >>> 0, part.length - 4)
  const bytes = png()
  return {
    ...sourceImage(),
    url: `data:image/png;base64,${Buffer.concat([bytes.subarray(0, -12), part, bytes.subarray(-12)]).toString('base64')}`
  }
}

it.each([false, true])(
  'image_gen follow-up %s native=%s strips images but keeps text/files; streamed output survives follow-up failure',
  async (native) => {
    const current = sourceImage()
    const historical = {
      ...sourceImage(),
      url: `data:image/png;base64,${Buffer.concat([png(), Buffer.from([0])]).toString('base64')}`
    }
    const file = {
      type: 'file' as const,
      url: 'file:///fixture/notes.txt',
      mimeType: 'text/plain',
      fileName: 'notes.txt'
    }
    const editArgs = { ...args, num_last_images_to_include: 1 }
    const imageHistory = [
      {
        sha256: createHash('sha256').update(png()).digest('hex'),
        mimeType: 'image/png',
        sizeBytes: png().length
      }
    ]
    const chat = vi.fn().mockImplementation(async (input) => {
      expect(input.disableAutomaticImageGeneration).toBe(true)
      expect(Object.hasOwn(input, 'threadImageHistory')).toBe(false)
      if (chat.mock.calls.length === 1) {
        expect(input.messages).toEqual([
          { role: 'assistant', content: 'Earlier picture.' },
          {
            role: 'user',
            content: 'Please edit this picture; keep these notes.',
            attachments: [current, file]
          }
        ])
        expect(JSON.stringify(input)).not.toContain(historical.url)
        if (native) {
          const index = input.tools.findIndex((tool: { name: string }) => tool.name === 'image_gen')
          expect(index).toBeGreaterThanOrEqual(0)
          return {
            content: '',
            toolCalls: [
              {
                id: 'edit-once',
                name: 'image_gen',
                wireName: `mp_tool_${index}`,
                arguments: JSON.stringify(editArgs)
              }
            ]
          }
        }
        return JSON.stringify({ toolName: 'image_gen', args: editArgs })
      }
      expect(
        input.messages.map(({ role, content, attachments }) => ({ role, content, attachments }))
      ).toEqual([
        { role: 'assistant', content: 'Earlier picture.', attachments: undefined },
        {
          role: 'user',
          content: 'Please edit this picture; keep these notes.',
          attachments: [file]
        },
        ...(native
          ? []
          : [
              {
                role: 'assistant',
                content: JSON.stringify({ toolName: 'image_gen', args: editArgs }),
                attachments: undefined
              },
              expect.objectContaining({ role: 'user', attachments: undefined })
            ])
      ])
      expect(JSON.stringify(input.messages)).not.toMatch(
        /data:image\/(?:png|jpeg|webp);base64,|local-media:/u
      )
      expect(JSON.stringify(input.messages)).toContain('notes.txt')
      expect(JSON.stringify(input.messages)).toContain(
        'Please edit this picture; keep these notes.'
      )
      expect(Object.hasOwn(input, 'threadImageHistory')).toBe(false)
      throw new Error('fixture follow-up provider failure')
    })
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: native } as never)
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start('chatStream', events, {
      imageHistoryPolicy: 'all',
      threadImageHistory: imageHistory,
      messages: [
        { role: 'assistant', content: 'Earlier picture.', attachments: [historical] },
        {
          role: 'user',
          content: 'Please edit this picture; keep these notes.',
          attachments: [current, file]
        }
      ]
    })
    const permit = await approval()
    expect(h.edit).not.toHaveBeenCalled()
    permit.resolve()
    const outcome = await pending
    expect(outcome.ok).toBe(true) // Streaming reports terminal failures as an error delta.
    expect(chat).toHaveBeenCalledTimes(2)
    expect(h.edit).toHaveBeenCalledOnce()
    expect(h.generate).not.toHaveBeenCalled()
    const streamEvents = events.mock.calls.map(([event]) => event)
    const published = streamEvents.filter((event) => event.type === 'attachment')
    expect(published).toHaveLength(1)
    expect(published[0].attachment?.url).toMatch(/^local-media:/u)
    expect(streamEvents.filter((event) => event.type === 'error')).toHaveLength(1)
    expect(streamEvents.some((event) => event.type === 'done')).toBe(true)
    expect(streamEvents.find((event) => event.type === 'done')?.finishReason).toBe('error')
    const actions = await results()
    expect(actions).toHaveLength(1)
    expect(actions[0]!.payload).toMatchObject({ ok: true, toolName: 'image_gen' })
    const savedReceipt = JSON.parse(actions[0]!.payload.content!)
    expect(savedReceipt).toMatchObject({ completed: true, image_count: 1, edited_images: 1 })
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

// The real runtime, desktop read callback and journal remain in the path. Only
// the model, image service and Electron document are fixtures.
it.each(['chat', 'chatStream'] as const)(
  'oversized desktop read: %s tells the model the failure and keeps the earlier managed image',
  async (method) => {
    const file = path.join(h.data, 'oversized-fixture.png')
    await fs.writeFile(file, Buffer.alloc(4 * 1024 * 1024))
    const chat = vi.fn().mockImplementation(async (input) => {
      const call = (name: string, toolArgs: Record<string, unknown>, id: string) => {
        const index = input.tools.findIndex((tool: { name: string }) => tool.name === name)
        expect(index).toBeGreaterThanOrEqual(0)
        return { id, name, wireName: `mp_tool_${index}`, arguments: JSON.stringify(toolArgs) }
      }
      if (chat.mock.calls.length === 1)
        return { content: '', toolCalls: [call('image_gen', args, 'image')] }
      if (chat.mock.calls.length === 2) {
        const content = 'Checking the saved file.'
        input.onDelta({ type: 'text-delta', delta: content })
        return {
          content,
          toolCalls: [
            call('files.read', { path: file }, 'read'),
            call('image_gen', args, 'second-image')
          ]
        }
      }
      // The failed read is a tool result the model answers from; the rest of the batch ran too.
      expect(input.toolTurns.at(-1).results).toMatchObject([
        { output: expect.stringContaining('FILE_TOO_LARGE') },
        { output: expect.stringContaining('image_count=1') }
      ])
      return { content: 'The saved file is too large to inspect.', finishReason: 'stop' }
    })
    vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: true } as never)
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(method, events, {
      messages: [
        {
          role: 'user',
          content:
            method === 'chat'
              ? '请生成图片并检查文件。'
              : 'Generate a picture and inspect the file.'
        }
      ]
    })
    ;(await approval()).resolve()
    // The remaining call in that batch still runs, under its own approval.
    ;(await approval()).resolve()
    const outcome = await pending
    if (!outcome.ok) throw outcome.error
    const response =
      method === 'chat'
        ? (outcome.value as LLMChatResp)
        : events.mock.calls.map(([e]) => e).findLast((e) => e.type === 'done')
    expect(response?.finishReason).toBe('stop')
    expect(response?.content).toBe('The saved file is too large to inspect.')
    expect(response?.content).not.toContain(file)
    expect(response?.attachments).toHaveLength(1)
    expect(response?.attachments?.[0].url).toMatch(/^local-media:/u)
    expect(response?.metadata?.toolHistory).toMatchObject([
      { toolName: 'image_gen', status: 'completed' },
      { toolName: 'files.read', status: 'failed' },
      { toolName: 'image_gen', status: 'completed' }
    ])
    expect((await results()).map((a) => a!.payload)).toMatchObject([
      { toolName: 'image_gen', ok: true },
      { toolName: 'files.read', ok: false, error: { code: 'FILE_TOO_LARGE' } },
      { toolName: 'image_gen', ok: true }
    ])
    expect(chat).toHaveBeenCalledTimes(3)
    expect(h.generate).toHaveBeenCalledTimes(2)
    expect(h.fetch).not.toHaveBeenCalled()
    if (method === 'chatStream') {
      expect(events.mock.calls.filter(([e]) => e.type === 'attachment').length).toBeGreaterThanOrEqual(
        1
      )
      expect(
        events.mock.calls
          .filter(([e]) => e.type === 'text-delta')
          .map(([e]) => e.delta)
          .join('')
      ).toBe('Checking the saved file.')
    }
  }
)

it.each([
  'path denial',
  'cancel after host size failure',
  'document revoked',
  'same-code impostor'
] as const)('oversized desktop read: %s is not converted to a completed reply', async (mode) => {
  const file =
    mode === 'path denial'
      ? path.join(h.data, 'sub') + '/../../../forbidden.png'
      : path.join(h.data, 'big-fixture.png')
  if (mode !== 'path denial') await fs.writeFile(file, Buffer.alloc(4 * 1024 * 1024))
  const abort = new AbortController()
  if (mode === 'cancel after host size failure' || mode === 'document revoked') {
    // Deliver Stop or navigation exactly after the failed result is journalled and before
    // the outer catch sees the same exception: cancellation must still win.
    const call = h.runtime!.callTool.bind(h.runtime!)
    vi.spyOn(h.runtime!, 'callTool').mockImplementation(async (...args) => {
      try {
        return await call(...args)
      } catch (error) {
        if (mode === 'document revoked') sender.emit('did-start-navigation')
        else abort.abort(new Error('fixture stopped'))
        throw error
      }
    })
  } else if (mode === 'same-code impostor') {
    const { AgentLocalFileError } = await import('@shared/api/svcAgentLocalFiles')
    vi.spyOn(h.runtime!, 'callTool').mockRejectedValue(new AgentLocalFileError('FILE_TOO_LARGE'))
  }
  const chat = vi.fn().mockImplementation(async (input) => {
    if (chat.mock.calls.length > 1) {
      // A settled tool failure is a result the model reads, not a silent success.
      const raw = String(input.messages.at(-1)?.content)
      expect(JSON.parse(raw.slice(raw.indexOf('\n\n') + 2))).toMatchObject({
        error: { code: 'PATH_DENIED' }
      })
      return { content: 'That path is not permitted.', finishReason: 'stop' }
    }
    return JSON.stringify({ toolName: 'files.read', args: { path: file } })
  })
  vi.mocked(cliFromProfile).mockReturnValue({ chat, supportsNativeTools: false } as never)
  const request = service.chat(
    {
      ...scope,
      profileId: 'agent-profile',
      messages: [{ role: 'user', content: 'Inspect file.' }]
    },
    { ...invocation('chat'), signal: abort.signal }
  )
  if (mode === 'path denial') {
    await expect(request).resolves.toMatchObject({
      content: 'That path is not permitted.',
      finishReason: 'stop'
    })
    expect(chat).toHaveBeenCalledTimes(2)
  } else if (mode === 'cancel after host size failure') {
    await expect(request).rejects.toThrow('fixture stopped')
  } else await expect(request).rejects.toThrow()
  if (mode !== 'path denial' && mode !== 'same-code impostor') expect(chat).toHaveBeenCalledOnce()
  if (mode !== 'same-code impostor')
    expect((await results()).map((a) => a!.payload)).toMatchObject([
      {
        toolName: 'files.read',
        ok: false,
        error: { code: mode === 'path denial' ? 'PATH_DENIED' : 'FILE_TOO_LARGE' }
      }
    ])
  expect(h.generate).not.toHaveBeenCalled()
  expect(h.fetch).not.toHaveBeenCalled()
})

const historyTuple = () => ({
  sha256: createHash('sha256').update(png()).digest('hex'),
  mimeType: 'image/png',
  sizeBytes: png().length
})
const historyCall = { route, runId: 'history-test', toolCallId: 'image' }
async function historyProvider(
  threadImageHistory: LLMChatReq['threadImageHistory'],
  messages: LLMChatReq['messages'] = [],
  conversationId = scope.conversationId,
  directStillGeneration = true
) {
  const { createAgentThreadImageTools } = await import('./agentThreadImageTools')
  return createAgentThreadImageTools({
    route,
    conversationId,
    messages,
    threadImageHistory,
    signal: new AbortController().signal,
    generator: {
      directStillGeneration,
      approval: {
        backend: 'codex-json-api-key',
        endpoint: 'https://image.fixture/codex',
        profileId: 'agent-profile'
      },
      assertCurrent: h.current,
      generate: h.generate,
      edit: h.edit
    },
    assertInvocation: () => {},
    assertLive: () => {}
  })
}

it('reference-only edit runs without upload approval, using same-run, current, then scoped history; no eager reads on generate', async () => {
  const store = await import('../llmProxy/managedMediaStore')
  const read = vi.spyOn(store, 'readManagedMediaBytes')
  const original = await historyProvider([])
  await original.callTool('image_gen', args, historyCall)
  const current = variant(2),
    sameRun = variant(3)
  const history = [historyTuple()]
  const next = await historyProvider(history, [
    { role: 'user', content: '', attachments: [current] }
  ])
  history[0].sha256 = '0'.repeat(64) // Snapshot binding, not mutable provider/request data.
  h.generate.mockResolvedValueOnce({ ...imageResult(), attachments: [sameRun] })
  const result = await next.callTool('image_gen', args, { ...historyCall, toolCallId: 'generate' })
  await next.acceptCompletedResult(result)
  expect(read).not.toHaveBeenCalled()
  // A direct backend uploads the user's images for an edit without a formal approval.
  await next.callTool(
    'image_gen',
    { ...args, num_last_images_to_include: 3 },
    { ...historyCall, toolCallId: 'edit' }
  )
  expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  expect(read).toHaveBeenCalledTimes(2)
  expect(h.edit).toHaveBeenCalledExactlyOnceWith(
    args.prompt,
    [sameRun.url, current.url, sourceImage().url],
    {
      transparentBackground: true,
      signal: expect.any(AbortSignal),
      assertLive: expect.any(Function)
    }
  )
})

it.each([
  [undefined, undefined],
  ['auto', undefined],
  ['3840x2160', '3840x2160'],
  ['3841x2161', '3840x2160'],
  ['512x512', '1024x1024']
])(
  'passes a requested size %j to the backend as %j and reports the actual size',
  async (size, sent) => {
    const provider = await historyProvider([])
    const result = await provider.callTool(
      'image_gen',
      { ...args, ...(size === undefined ? {} : { size }) },
      historyCall
    )
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    const params = h.generate.mock.calls[0][1]
    if (sent) expect(params.size).toBe(sent)
    else expect(params).not.toHaveProperty('size')
    // The tool result carries the measured pixel size of what the backend really returned.
    expect(JSON.parse(result.content!).image_sizes).toEqual(['1x1'])
  }
)

it.each(['4k', '3840*2160', 'x', '0x100', 3840])('refuses a malformed size %j', async (size) => {
  const provider = await historyProvider([])
  await expect(provider.callTool('image_gen', { ...args, size }, historyCall)).rejects.toThrow(
    'Invalid image_gen'
  )
  expect(h.generate).not.toHaveBeenCalled()
})

it('reference-only history preserves upload approval for a non-direct backend', async () => {
  await (await historyProvider([])).callTool('image_gen', args, historyCall)
  const provider = await historyProvider([historyTuple()], [], scope.conversationId, false)
  const pending = provider.callTool(
    'image_gen',
    { ...args, num_last_images_to_include: 1 },
    historyCall
  )
  const permit = await approval()
  expect(h.edit).not.toHaveBeenCalled()
  permit.resolve(false)
  await expect(pending).rejects.toThrow()
  expect(h.edit).not.toHaveBeenCalled()
})

it('reference-only edit of latest attachment runs without approval and ignores unavailable history without disk reads', async () => {
  const store = await import('../llmProxy/managedMediaStore')
  const read = vi.spyOn(store, 'readManagedMediaBytes')
  const current = variant(1)
  const provider = await historyProvider(
    [null],
    [{ role: 'user', content: '', attachments: [current] }]
  )
  await provider.callTool('image_gen', { ...args, num_last_images_to_include: 1 }, historyCall)
  expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  expect(read).not.toHaveBeenCalled()
  expect(h.edit).toHaveBeenCalledExactlyOnceWith(args.prompt, [current.url], expect.anything())
})

it.each([
  'null',
  'absent file',
  'wrong size',
  'wrong MIME',
  'foreign scope',
  'forged path',
  'oversized',
  'bad envelope'
] as const)(
  'reference-only edit refuses %s without using older references or inline history',
  async (mode) => {
    await (await historyProvider([])).callTool('image_gen', args, historyCall)
    const valid = historyTuple()
    const first =
      mode === 'null'
        ? null
        : mode === 'absent file'
          ? { ...valid, sha256: '0'.repeat(64) }
          : mode === 'wrong size'
            ? { ...valid, sizeBytes: valid.sizeBytes + 1 }
            : mode === 'wrong MIME'
              ? { ...valid, mimeType: 'image/webp' }
              : mode === 'forged path'
                ? { ...valid, relativePath: 'user-output/foreign/file.png' }
                : valid
    const entries =
      mode === 'oversized'
        ? Array(6).fill(valid)
        : mode === 'bad envelope'
          ? { 0: valid, length: 1 }
          : [first, valid]
    const provider = await historyProvider(
      entries as LLMChatReq['threadImageHistory'],
      [
        { role: 'assistant', content: '', attachments: [sourceImage()] },
        { role: 'user', content: 'Edit.' }
      ],
      mode === 'foreign scope' ? 'sibling' : scope.conversationId
    )
    await expect(
      provider.callTool('image_gen', { ...args, num_last_images_to_include: 1 }, historyCall)
    ).rejects.toThrow(/attach/i)
    expect(h.edit).not.toHaveBeenCalled()
    expect(h.decode).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each(['another conversation', 'mixed with an older upload'] as const)(
  'edits supplied images directly, without approval, for %s',
  async (boundary) => {
    const { createAgentThreadImageTools } = await import('./agentThreadImageTools')
    const make = (id: string, messages: import('@shared/llm').ChatMessage[]) =>
      createAgentThreadImageTools({
        route,
        conversationId: id,
        messages,
        signal: new AbortController().signal,
        generator: {
          directStillGeneration: true,
          approval: {
            backend: 'codex-json-api-key',
            endpoint: 'https://image.fixture/codex',
            profileId: 'agent-profile'
          },
          assertCurrent: h.current,
          generate: h.generate,
          edit: h.edit
        },
        assertInvocation: () => {},
        assertLive: () => {}
      })
    const original = make(scope.conversationId, [])
    const result = await original.callTool('image_gen', args, {
      route,
      runId: 'first',
      toolCallId: 'image'
    })
    await original.acceptCompletedResult(result)
    const [publication] = original.completedAttachments()
    const second = make(boundary === 'another conversation' ? 'sibling' : scope.conversationId, [
      { role: 'user', content: 'An older upload.', attachments: [variant(7)] },
      {
        role: 'assistant',
        content: 'Done.',
        attachments: [{ ...sourceImage(), media: publication.media }]
      },
      { role: 'user', content: 'Edit.' }
    ])
    const count = boundary === 'another conversation' ? 1 : 2
    // Edits no longer wait for a formal approval: supplied inputs are uploaded directly.
    await second.callTool(
      'image_gen',
      { ...args, num_last_images_to_include: count },
      { route, runId: 'next', toolCallId: 'edit' }
    )
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    expect(h.edit).toHaveBeenCalledOnce()
    expect(h.edit.mock.calls[0][1]).toHaveLength(count)
  }
)

it.each(['current', 'legacy'] as const)(
  'repeated acceptance of one %s durable result does not invent another recent image',
  async (format) => {
    const { createAgentThreadImageTools } = await import('./agentThreadImageTools')
    const provider = createAgentThreadImageTools({
      ...scope,
      messages: [{ role: 'user', content: '', attachments: [sourceImage()] }],
      signal: new AbortController().signal,
      generator: {
        approval: {
          backend: 'codex-json-api-key',
          endpoint: 'https://image.fixture/codex',
          profileId: 'agent-profile'
        },
        assertCurrent: h.current,
        generate: h.generate,
        edit: h.edit
      },
      assertLive: () => {},
      assertInvocation: () => {}
    })
    const first = provider.callTool('image_gen', args, {
      route,
      runId: 'first',
      toolCallId: 'generated'
    })
    const permit = await approval()
    permit.resolve()
    const generation = await first
    expect(generation.metadata!.imagePublicationId).toMatch(/^[a-f0-9]{64}$/u)
    const result =
      format === 'legacy' ? { ...generation, metadata: { ...generation.metadata } } : generation
    if (format === 'legacy') delete result.metadata!.imagePublicationId
    await provider.acceptCompletedResult(result)
    await provider.acceptCompletedResult(result)
    expect(provider.completedAttachments()).toHaveLength(1)
    const edit = provider
      .callTool(
        'image_gen',
        { ...args, num_last_images_to_include: 3 },
        { route, runId: 'edit', toolCallId: 'edit' }
      )
      .then(
        () => ({ error: undefined as unknown }),
        (error) => ({ error: error as unknown })
      )
    let settled = false
    void edit.then(() => {
      settled = true
    })
    await vi.waitFor(() =>
      expect(
        settled || getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals().length > 0
      ).toBe(true)
    )
    const unexpected = getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()[0]
    if (unexpected)
      getAssistantTerminalPolicyRuntime().resolvePendingTerminalApproval({
        approvalId: unexpected.approvalId,
        expectedRevision: unexpected.revision,
        approved: false
      })
    const outcome = await edit
    expect(outcome.error).toBeInstanceOf(Error)
    expect((outcome.error as Error).message).toContain('Only 2 recent image(s)')
    expect(h.edit).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
  }
)

it.each(modes)(
  'recent %s native=%s edits five distinct supplied images newest-first',
  async (method, native) => {
    const supplied = [variant(1), variant(2), variant(3), variant(4), variant(5)]
    const chat = model(native, { ...args, num_last_images_to_include: 5 })
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(method, onData, {
      messages: [
        {
          role: 'user',
          content: 'Edit all five in newest-first order.',
          attachments: supplied
        }
      ]
    })
    const permit = await approval()
    expect(permit.entry.request.request.input).toMatchObject({
      num_last_images_to_include: 5,
      inputImages: Array.from({ length: 5 }, () =>
        expect.objectContaining({ mimeType: 'image/png', width: 1, height: 1 })
      )
    })
    permit.resolve()
    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw outcome.error
    expect(h.edit.mock.calls[0][1]).toEqual(supplied.toReversed().map((image) => image.url))
    expect(h.generate).not.toHaveBeenCalled()
    expect(chat).toHaveBeenCalledTimes(2)
    expect(JSON.parse((await results())[0]!.payload.content!)).toMatchObject({
      completed: true,
      edited_images: 5
    })
  }
)

it.each(['valid', 'missing', 'corrupt'] as const)(
  'generate then edit current-loop owned managed image: %s',
  async (ending) => {
    let step = 0
    const first = model(true),
      original = first.getMockImplementation()!
    // After generation, ask for a new edit in the same live tool loop. Only the
    // provider's owned validated output may enter the read seam, not tool text.
    first.mockImplementation(async (input) => {
      step++
      if (step === 1) return original(input)
      if (step === 2) {
        const action = (await results())[0]!
        const receipt = JSON.parse(action.payload.content!)
        const filename = path.join(h.data, '.chat_media', receipt.images[0].media.relativePath)
        if (ending === 'missing') await fs.unlink(filename)
        if (ending === 'corrupt') {
          const bytes = png()
          bytes[bytes.length - 1] ^= 1
          await fs.writeFile(filename, bytes)
        }
        const tool = input.tools!.findIndex((tool: { name: string }) => tool.name === 'image_gen')
        expect(tool).toBeGreaterThanOrEqual(0)
        return {
          content: '',
          toolCalls: [
            {
              id: 'edit-current-loop',
              name: 'image_gen',
              wireName: `mp_tool_${tool}`,
              arguments: JSON.stringify({ ...args, num_last_images_to_include: 1 })
            }
          ],
          finishReason: 'tool_call'
        }
      }
      return { content: 'Owned edit complete.', finishReason: 'stop' }
    })
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start('chat', onData)
    const generationPermit = await approval()
    generationPermit.resolve()
    if (ending === 'valid') {
      // The first permit has already been consumed. Wait for a DIFFERENT approval,
      // not the just-resolved entry still completing its coordinator microtask.
      await Promise.race([
        pending.then((outcome) => {
          throw outcome.ok ? Error('No second approval.') : outcome.error
        }),
        vi.waitFor(() => {
          const approvals = getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()
          expect(approvals).toHaveLength(1)
          expect(approvals[0].approvalId).not.toBe(generationPermit.entry.approvalId)
        })
      ])
      const editPermit = await approval()
      expect(editPermit.entry.request.request.input).toMatchObject({
        num_last_images_to_include: 1
      })
      editPermit.resolve()
    }
    const outcome = await pending
    expect(outcome.ok).toBe(ending === 'valid')
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.edit).toHaveBeenCalledTimes(ending === 'valid' ? 1 : 0)
    if (ending === 'valid') expect(h.edit.mock.calls[0][1]).toEqual([sourceImage().url])
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(modes)(
  'ordinary %s native=%s approves, persists image and restores replayed final attachments without dispatch',
  async (method, native) => {
    const chat = model(native)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(method, onData)
    const permit = await approval()
    expect(h.generate).not.toHaveBeenCalled()
    expect(permit.entry.request.request.target.id).toBe('image_gen')
    expect(permit.entry.request.request.input).toMatchObject({
      ...args,
      conversationId: scope.conversationId,
      backend: 'codex-json-api-key',
      endpoint: 'https://image.fixture/codex',
      profileId: 'agent-profile'
    })
    permit.resolve()
    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw outcome.error
    const response =
      method === 'chat'
        ? (outcome.value as LLMChatResp)
        : onData.mock.calls.map(([event]) => event).findLast((event) => event.type === 'done')
    expect(response).toMatchObject({
      finishReason: 'stop',
      attachments: [
        expect.objectContaining({
          type: 'image',
          url: expect.stringMatching(/^local-media:/),
          media: expect.objectContaining({
            kind: 'managed',
            sha256: createHash('sha256').update(png()).digest('hex')
          })
        })
      ],
      metadata: {
        toolHistory: [expect.objectContaining({ toolName: 'image_gen', status: 'completed' })]
      }
    })
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.generate).toHaveBeenCalledWith(
      args.prompt,
      expect.objectContaining({ transparentBackground: true, signal: expect.any(AbortSignal) })
    )
    expect(chat).toHaveBeenCalledTimes(2)
    const actions = await results()
    expect(actions).toHaveLength(1)
    const action = actions[0]!
    expect(action.payload).toMatchObject({ ok: true, toolName: 'image_gen' })
    const receipt = JSON.parse(action.payload.content!)
    expect(response?.metadata?.toolHistory).toEqual([
      expect.objectContaining({
        content: action.payload.content,
        metadata: expect.objectContaining({ source: 'agent-thread-image-gen' })
      })
    ])
    expect(receipt).toMatchObject({ image_count: 1, edited_images: 0, completed: true })
    expect(JSON.stringify(receipt)).not.toContain('base64,')
    await expect(
      fs.readFile(path.join(h.data, '.chat_media', receipt.images[0].media.relativePath))
    ).resolves.toEqual(png())
    // A retained display URL is data, not a filesystem permit. Only the validated
    // managed reference may reconstruct the final attachment's canonical URL.
    receipt.images[0].url = 'local-media:///D:/unowned/forged-replay-image.png'
    action.payload.content = JSON.stringify(receipt)
    await store.appendEvents(route, [])
    await store.flush()
    const runtime = new AssistantRuntime({
      sessionStore: new AssistantSessionStore(path.join(h.data, 'sessions.json')),
      configProvider: getConfig,
      chatService: { chat: vi.fn() }
    })
    const replay = await runtime.callTool(route, 'image_gen', args, {
      runId: action.correlationId,
      toolCallId: action.payload.toolCallId,
      allowedToolNames: ['image_gen']
    })
    expect(replay.content).toBe(action.payload.content)
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    // Simulate MAIN's retained durable invocation identity, not a renderer-granted
    // retry flag: the entire second request still uses current thread admission,
    // model planning, real reopened journal/runtime and final result plumbing.
    vi.spyOn(h.runtime!, 'callTool').mockImplementation((requestedRoute, name, input, options) =>
      runtime.callTool(requestedRoute, name, input, {
        ...options,
        runId: action.correlationId,
        toolCallId: action.payload.toolCallId
      })
    )
    model(native)
    const replayData = vi.fn<(event: LLMChatStreamResp) => void>()
    const resumed = await start(method, replayData)
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) throw resumed.error
    const restored =
      method === 'chat'
        ? (resumed.value as LLMChatResp)
        : replayData.mock.calls.map(([event]) => event).findLast((event) => event.type === 'done')
    expect(restored?.attachments).toEqual(response?.attachments)
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    await runtime.flush()
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    (['deny', 'stop', 'navigation', 'changed'] as const).flatMap((ending) =>
      [false, true].map((edits) => [method, native, ending, edits] as const)
    )
  )
)(
  '%s native=%s %s edits=%s before dispatch never generates or publishes',
  async (method, native, ending, edits) => {
    const chat = model(native, edits ? { ...args, num_last_images_to_include: 1 } : args)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(
      method,
      onData,
      edits
        ? {
            messages: [
              { role: 'user', content: 'Edit this.', attachments: [imageResult().attachments![0]] }
            ]
          }
        : {}
    )
    const permit = await approval()
    if (ending === 'stop') {
      await service.cancelConversation(
        { conversationId: scope.conversationId },
        invocation('cancelConversation')
      )
    } else if (ending === 'navigation') sender.emit('did-start-navigation')
    else {
      if (ending === 'changed') {
        h.current.mockImplementation(() => {
          throw Error('Image backend changed.')
        })
      }
      permit.resolve(ending !== 'deny')
    }
    const outcome = await pending
    if (method === 'chat') expect(outcome.ok).toBe(false)
    const events = onData.mock.calls.map(([event]) => event)
    expect(events.filter((event) => event.type === 'attachment')).toEqual([])
    expect(
      events.filter((event) => event.type === 'done' && event.finishReason === 'stop')
    ).toEqual([])
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.edit).not.toHaveBeenCalled()
    expect(chat).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    (['stop', 'navigation'] as const).flatMap((ending) =>
      [false, true].map((edits) => [method, native, ending, edits] as const)
    )
  )
)(
  '%s native=%s %s edits=%s after dispatch drops late images and retains unknown outcome',
  async (method, native, ending, edits) => {
    const chat = model(native, edits ? { ...args, num_last_images_to_include: 1 } : args)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    let started!: () => void
    let release!: (result: LLMChatResult) => void
    const dispatch = new Promise<void>((resolve) => {
      started = resolve
    })
    const generate = edits ? h.edit : h.generate
    generate.mockImplementation(() => {
      started()
      return new Promise((resolve) => {
        release = resolve
      })
    })
    const pending = start(
      method,
      onData,
      edits
        ? {
            messages: [
              { role: 'user', content: 'Edit this.', attachments: [imageResult().attachments![0]] }
            ]
          }
        : {}
    )
    const permit = await approval()
    permit.resolve()
    await dispatch
    const signal = generate.mock.calls[0][edits ? 2 : 1].signal as AbortSignal
    if (ending === 'stop') {
      await service.cancelConversation(
        { conversationId: scope.conversationId },
        invocation('cancelConversation')
      )
    } else sender.emit('did-start-navigation')
    await pending
    expect(signal.aborted).toBe(true)
    expect(chat).toHaveBeenCalledOnce()
    release(imageResult())
    await vi.waitFor(async () => {
      const actions = await results()
      expect(actions).toHaveLength(1)
      expect(actions[0]?.payload).toMatchObject({
        ok: false,
        error: { code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' }
      })
    })
    expect(generate).toHaveBeenCalledOnce()
    expect(edits ? h.generate : h.edit).not.toHaveBeenCalled()
    expect(
      onData.mock.calls.map(([event]) => event).filter((event) => event.type === 'attachment')
    ).toEqual([])
    await expect(fs.stat(path.join(h.data, '.chat_media'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    [
      { ...args, confirmed: true },
      { ...args, base_url: 'https://model-selected.invalid' },
      { ...args, referenced_image_paths: ['secret.png'] },
      { ...args, num_last_images_to_include: 0 },
      { ...args, num_last_images_to_include: 6 },
      { ...args, num_last_images_to_include: 1.5 },
      { ...args, gif: {} }
    ].map((input) => [method, native, input] as const)
  )
)(
  '%s native=%s rejects unsupported or authority-bearing arguments %j before approval',
  async (method, native, input) => {
    const chat = model(native, input)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const outcome = await start(method, onData)
    if (method === 'chat') expect(outcome.ok).toBe(false)
    expect(chat).toHaveBeenCalledOnce()
    expect(h.generate).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    (['missing', 'corrupt', 'insufficient', 'unsupported', 'decode'] as const).map(
      (kind) => [method, native, kind] as const
    )
  )
)(
  '%s native=%s recent %s never substitutes another image or dispatches',
  async (method, native, kind) => {
    const supplied = imageResult().attachments![0]
    if (kind === 'corrupt') {
      const corrupt = png()
      corrupt[corrupt.length - 1] ^= 1
      supplied.url = `data:image/png;base64,${corrupt.toString('base64')}`
    }
    if (kind === 'unsupported') {
      supplied.url = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs='
      supplied.mimeType = 'image/gif'
    }
    if (kind === 'decode')
      h.decode.mockReturnValue({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) })
    const chat = model(native, {
      ...args,
      num_last_images_to_include: kind === 'insufficient' ? 2 : 1
    })
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const outcome = await start(method, events, {
      messages: [
        {
          role: 'user',
          content: 'Edit selected.',
          ...(kind === 'missing' ? {} : { attachments: [supplied] })
        }
      ]
    })
    if (method === 'chat') expect(outcome.ok).toBe(false)
    else expect(events.mock.calls.some(([event]) => event.type === 'error')).toBe(true)
    expect(chat).toHaveBeenCalledOnce()
    expect(h.edit).not.toHaveBeenCalled()
    expect(h.generate).not.toHaveBeenCalled()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    const actions = await results()
    expect(actions).toHaveLength(1)
    expect(actions[0]!.payload.ok).toBe(false)
    expect(actions[0]!.payload.error?.code).not.toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(modes)(
  '%s native=%s invalid image fails rather than reporting task or attachment success',
  async (method, native) => {
    h.generate.mockResolvedValue({
      content: 'submitted',
      attachments: [{ type: 'image', mimeType: 'image/png', url: 'data:image/png;base64,QUJD' }]
    })
    const chat = model(native)
    const onData = vi.fn<(event: LLMChatStreamResp) => void>()
    const pending = start(method, onData)
    const permit = await approval()
    permit.resolve()
    const outcome = await pending
    if (method === 'chat') expect(outcome.ok).toBe(false)
    expect(
      onData.mock.calls.map(([event]) => event).filter((event) => event.type === 'attachment')
    ).toEqual([])
    expect(chat).toHaveBeenCalledOnce()
    expect(h.generate).toHaveBeenCalledOnce()
    const actions = await results()
    expect(actions).toHaveLength(1)
    expect(actions[0]?.payload).toMatchObject({
      ok: false,
      error: { code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' }
    })
    await expect(
      h.runtime!.callTool(route, 'image_gen', args, {
        runId: actions[0]!.correlationId,
        toolCallId: actions[0]!.payload.toolCallId,
        allowedToolNames: ['image_gen']
      })
    ).rejects.toMatchObject({ code: 'TOOL_REPLAY_REQUIRES_REVIEW' })
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(
  modes.flatMap(([method, native]) =>
    (
      [
        'missing',
        'corrupt',
        'foreign-conversation',
        'forged-path',
        'second-missing',
        'stop',
        'navigation',
        'config'
      ] as const
    ).map((ending) => [method, native, ending] as const)
  )
)(
  '%s native=%s replay %s fails without regeneration, approval or partial attachments',
  async (method, native, ending) => {
    model(native)
    const firstData = vi.fn<(event: LLMChatStreamResp) => void>()
    const initial = start(method, firstData)
    const permit = await approval()
    permit.resolve()
    const first = await initial
    expect(first.ok).toBe(true)
    const [action] = await results()
    const receipt = JSON.parse(action!.payload.content!)
    const originalPath = path.join(h.data, '.chat_media', receipt.images[0].media.relativePath)
    if (ending === 'missing') await fs.unlink(originalPath)
    if (ending === 'corrupt') {
      const corrupt = Buffer.from(png())
      corrupt[45] ^= 1
      await fs.writeFile(originalPath, corrupt)
    }
    if (ending === 'forged-path') {
      receipt.images[0].media.relativePath = 'user-output/foreign/originals/../secret.png'
      action!.payload.content = JSON.stringify(receipt)
    }
    if (ending === 'second-missing') {
      const hash = 'a'.repeat(64)
      const extra = structuredClone(receipt.images[0])
      extra.media.sha256 = hash
      extra.media.relativePath = extra.media.relativePath.replace(
        /originals\/.+$/,
        `originals/aa/${hash}.png`
      )
      extra.media.originalFileName = 'generated-2.png'
      receipt.images.push(extra)
      receipt.image_count = 2
      action!.payload.content = JSON.stringify(receipt)
    }
    await store.appendEvents(route, [])
    await store.flush()
    const restoredStore = new AssistantSessionStore(path.join(h.data, 'sessions.json'))
    const reopened = new AssistantRuntime({
      sessionStore: restoredStore,
      configProvider: getConfig,
      chatService: { chat: vi.fn() }
    })
    const resolution = await import('../llmProxy/managedMediaStore')
    const actualResolve = resolution.resolveManagedMediaReference
    if (['stop', 'navigation', 'config'].includes(ending)) {
      vi.spyOn(resolution, 'resolveManagedMediaReference').mockImplementation(async (...input) => {
        const result = await actualResolve(...input)
        if (ending === 'stop')
          await service.cancelConversation(
            { conversationId: scope.conversationId },
            invocation('cancelConversation')
          )
        else if (ending === 'navigation') sender.emit('did-start-navigation')
        else
          h.current.mockImplementation(() => {
            throw Error('Image backend changed.')
          })
        return result
      })
    }
    vi.spyOn(h.runtime!, 'callTool').mockImplementation((requestedRoute, name, input, options) =>
      reopened.callTool(requestedRoute, name, input, {
        ...options,
        runId: action!.correlationId,
        toolCallId: action!.payload.toolCallId
      })
    )
    const chat = model(native)
    const replayData = vi.fn<(event: LLMChatStreamResp) => void>()
    const second = await start(
      method,
      replayData,
      ending === 'foreign-conversation' ? { conversationId: 'other-chat' } : {}
    )
    const events = replayData.mock.calls.map(([event]) => event)
    if (method === 'chat') {
      expect(second.ok).toBe(false)
      if (!second.ok && !['stop', 'navigation'].includes(ending))
        expect(second.error).toMatchObject({ code: 'IMAGE_RESULT_RESTORE_FAILED' })
    }
    // Navigation closes this document's channel; no terminal is sent to its new
    // owner. Stop has a cancelled terminal, other live failures have an error.
    else if (ending === 'navigation')
      expect(events.filter((event) => event.type === 'done' || event.type === 'error')).toEqual([])
    else
      expect(
        events.some(
          (event) =>
            event.type === 'error' || (event.type === 'done' && event.finishReason === 'cancelled')
        )
      ).toBe(true)
    if (method === 'chatStream' && !['stop', 'navigation'].includes(ending))
      expect(events.find((event) => event.type === 'error')?.error).toContain(
        'Saved image result is unavailable or invalid'
      )
    expect(events.filter((event) => event.type === 'attachment')).toEqual([])
    expect(
      events.filter((event) => event.type === 'done' && event.finishReason === 'stop')
    ).toEqual([])
    expect(chat).toHaveBeenCalledOnce()
    expect(h.generate).toHaveBeenCalledOnce()
    expect(getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()).toEqual([])
    const saved = await restoredStore.getSession(route)
    const settled = saved!.eventLog.filter(
      (event) =>
        (event.metadata?.agentAction as ToolResultAction | undefined)?.type === 'tool.result'
    )
    expect(settled).toHaveLength(1)
    expect((settled[0].metadata!.agentAction as ToolResultAction).payload.ok).toBe(true)
    await reopened.flush()
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(['chat', 'chatStream'] as const)(
  'reviews the previous generated image without reading it as text (%s)',
  async (method) => {
    // Only synthetic generation and approval, never a provider or the user's output.
    model(true)
    const generated = start('chat', vi.fn())
    ;(await approval()).resolve()
    const first = await generated
    if (!first.ok) throw first.error
    const published = (first.value as LLMChatResp).attachments![0]
    const { sha256, mimeType, sizeBytes } = published.media!
    if (!sha256 || !mimeType || !sizeBytes)
      throw new Error('expected a complete generated-media reference')
    const prompt = '你能自己找出问题吗'
    const chat = vi.fn(async (input: import('@shared/llm').LLMChatParams) => {
      expect(input.messages).toEqual([
        { role: 'user', content: prompt, attachments: [expect.objectContaining({ type: 'image' })] }
      ])
      const [preview] = input.messages[0].attachments!
      expect(preview).toEqual({
        type: 'image',
        mimeType: 'image/png',
        sizeBytes: expect.any(Number),
        url: expect.stringMatching(/^data:image\/png;base64,/)
      })
      expect(preview.sizeBytes).toBeLessThanOrEqual(1536 * 1024)
      expect(JSON.stringify(input)).not.toContain(published.url)
      expect(input).toMatchObject({
        readOnlyImageReview: true,
        disableProviderTools: true,
        disableAutomaticImageGeneration: true,
        imageGenerationOptions: { enabled: false },
        retryCapacity: false
      })
      for (const key of [
        'tools',
        'toolTurns',
        'sessionUrl',
        'threadImageReview',
        'threadImageHistory'
      ])
        expect(input).not.toHaveProperty(key)
      return { content: 'Visible detail in the upper right.', finishReason: 'stop' as const }
    })
    vi.mocked(cliFromProfile).mockReturnValue({
      chat,
      supportsToolFreeImageReview: true,
      toolFreeImageReviewEndpoint: 'https://text.fixture/v1'
    })
    const tool = vi.spyOn(h.runtime!, 'callTool')
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const outcome = await start(method, events, {
      threadImageReview: 'last-output',
      threadImageHistory: [{ sha256, mimeType, sizeBytes }],
      sessionUrl: 'unused-provider-continuation',
      messages: [
        { role: 'assistant', content: 'Earlier output.', attachments: [published] },
        { role: 'user', content: prompt }
      ]
    })
    if (!outcome.ok) throw outcome.error
    const reply =
      method === 'chat'
        ? outcome.value
        : events.mock.calls.map(([event]) => event).find((e) => e.type === 'done')
    expect(reply).toMatchObject({
      content: 'Visible detail in the upper right.',
      finishReason: 'stop'
    })
    expect(chat).toHaveBeenCalledOnce()
    expect(tool).not.toHaveBeenCalled()
    expect(h.generate).toHaveBeenCalledOnce()
    expect(h.edit).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(await results()).toHaveLength(1)
  }
)

it.each(['chat', 'chatStream'] as const)(
  'does not interrupt or replace a missing review image with a tools request (%s)',
  async (method) => {
    const chat = vi.fn()
    vi.mocked(cliFromProfile).mockReturnValue({
      chat,
      supportsToolFreeImageReview: true,
      toolFreeImageReviewEndpoint: 'https://text.fixture/v1'
    })
    const tool = vi.spyOn(h.runtime!, 'callTool')
    const events = vi.fn<(event: LLMChatStreamResp) => void>()
    const outcome = await start(method, events, {
      threadImageReview: 'last-output',
      threadImageHistory: [null, historyTuple()],
      messages: [{ role: 'user', content: '你能自己找出问题吗' }]
    })
    if (!outcome.ok) throw outcome.error
    const reply =
      method === 'chat'
        ? outcome.value
        : events.mock.calls.map(([event]) => event).find((e) => e.type === 'done')
    expect(reply).toMatchObject({
      finishReason: 'stop',
      content: expect.stringContaining('不能判断')
    })
    expect(events.mock.calls.some(([e]) => e.type === 'error')).toBe(false)
    expect(tool).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  }
)

it.each(['chat-completions', 'responses'] as const)(
  'serializes only the newest preview on one selected %s POST',
  async (mode) => {
    const { default: sharp } = await import('sharp')
    const { threadImageOutputScope } = await import('./agentThreadImageReview')
    const { getChatMediaDir, getChatMediaNamespaceDir } = await import('../llmProxy/chatMediaDir')
    const { importManagedMedia } = await import('../llmProxy/managedMediaStore')
    const outputDir = getChatMediaNamespaceDir(
      'user-output',
      threadImageOutputScope(route, scope.conversationId)
    )
    const newest = await sharp({
      create: {
        width: 1600,
        height: 800,
        channels: 4,
        background: { r: 77, g: 22, b: 101, alpha: 1 }
      }
    })
      .png()
      .toBuffer()
    async function publish(bytes: Buffer) {
      await importManagedMedia(
        outputDir,
        {
          bytes,
          mimeType: 'image/png',
          originalFileName: 'synthetic.png',
          provenance: { source: 'agent-thread-image-gen', conversationId: scope.conversationId }
        },
        { authorizedRoot: getChatMediaDir() }
      )
      return {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        mimeType: 'image/png',
        sizeBytes: bytes.length
      }
    }
    const older = await publish(png()),
      latest = await publish(newest)
    const profile = getConfig().llm_config.api_profiles[0]
    profile.api_mode = mode
    profile.base_url =
      mode === 'responses'
        ? 'https://text.fixture/chosen/v1'
        : 'https://text.fixture/chosen/chat/completions'
    const endpoint = mode === 'responses' ? `${profile.base_url}/responses` : profile.base_url
    const actual = await vi.importActual<typeof import('@shared/llm')>('@shared/llm')
    vi.mocked(cliFromProfile).mockImplementation(actual.cliFromProfile)
    const prompt = '你能自己找出问题吗'
    const reply = 'A violet rectangle is visible.'
    h.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      expect(url).toBe(endpoint)
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
      const body = JSON.parse(String(init.body))
      expect(body.model).toBe(profile.model_name)
      expect(body).not.toHaveProperty('tools')
      expect(body).not.toHaveProperty('previous_response_id')
      expect(JSON.stringify(body)).not.toMatch(
        /SECRET_HISTORY|SECRET_CONTINUATION|threadImageReview|threadImageHistory|user-output|local-media:/u
      )
      if (mode === 'responses') expect(body.input).toHaveLength(1)
      else expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user'])
      const user = mode === 'responses' ? body.input[0] : body.messages[1]
      expect(user.role).toBe('user')
      expect(user.content).toHaveLength(2)
      const [text, image] = user.content
      expect(text.text).toBe(prompt)
      const dataUrl: string = mode === 'responses' ? image.image_url : image.image_url.url
      expect(dataUrl).toMatch(/^data:image\/png;base64,/u)
      const preview = Buffer.from(dataUrl.split(',')[1], 'base64')
      expect(preview.length).toBeLessThanOrEqual(1536 * 1024)
      expect(await sharp(preview).metadata()).toMatchObject({
        width: 1024,
        height: 512,
        format: 'png'
      })
      expect(
        await sharp(preview).extract({ left: 500, top: 260, width: 1, height: 1 }).raw().toBuffer()
      ).toEqual(Buffer.from([77, 22, 101, 255]))
      return Response.json(
        mode === 'responses'
          ? {
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: reply }]
                }
              ]
            }
          : { choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }
      )
    })
    const tool = vi.spyOn(h.runtime!, 'callTool')
    const out = await start('chat', vi.fn(), {
      threadImageReview: 'last-output',
      threadImageHistory: [latest, older],
      sessionUrl: 'SECRET_CONTINUATION',
      messages: [
        { role: 'assistant', content: 'SECRET_HISTORY' },
        { role: 'user', content: prompt }
      ]
    })
    if (!out.ok) throw out.error
    expect(out.value).toMatchObject({ content: reply, finishReason: 'stop' })
    expect(h.fetch).toHaveBeenCalledOnce()
    expect(tool).not.toHaveBeenCalled()
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.edit).not.toHaveBeenCalled()
  }
)
