import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config, type CustomSkill } from '@shared/config/config'
import type { LLMChatStreamResp, LLMProxySvc } from '@shared/api/svcLLMProxy'
import {
  requestChatCompletion,
  requestChatCompletionStream,
  supportsStreamingChatCompletion
} from './chatRequestUtils'
import type {
  ChatAttachment,
  ChatMessage
} from '../QuickAppPage/QAppExecutePanel/qAppExecuteInputs/api/LLM'

describe('external-agent and IPC stream completion gates', () => {
  const createConfig = (): Config => ({
    ...DEFAULT_CONFIG,
    use_remote_llm: false,
    llm_config: {
      ...DEFAULT_CONFIG.llm_config,
      api_profiles: []
    }
  })

  const externalAgentSkill: CustomSkill = {
    id: 'stream-fixture-agent',
    type: 'agent',
    category: 'fixture',
    skillName: 'Stream fixture agent',
    prompt: 'Reply to the fixture.',
    apiAddress: 'https://fixture.invalid/agent',
    apiKey: ''
  }

  type StreamResponse = {
    onData: (event: LLMChatStreamResp) => void
    abortReceiver: { onAbort: (handler: () => void) => void; isAborted: () => boolean }
  }

  type TestApi = {
    svcManagedMedia: Record<string, never>
    svcLLMProxy: Partial<LLMProxySvc> & {
      externalAgentStream?: (request: unknown, response: StreamResponse) => Promise<void>
    }
  }

  const installApi = (svcLLMProxy: TestApi['svcLLMProxy']): void => {
    window.api = {
      svcManagedMedia: {},
      svcLLMProxy
    } as unknown as Window['api']
  }

  const waitFor = async (predicate: () => boolean): Promise<void> => {
    for (let index = 0; index < 100 && !predicate(); index += 1) {
      await Promise.resolve()
    }
    expect(predicate()).toBe(true)
  }

  const delta = (value: string): LLMChatStreamResp => ({
    type: 'text-delta',
    delta: value,
    done: false
  })

  const done = (content: string): LLMChatStreamResp => ({
    type: 'done',
    delta: '',
    done: true,
    fullContent: content,
    finishReason: 'stop'
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([false, true])(
    'never sends the default general preference to an external agent (stream=%s)',
    async (stream) => {
      const remoteFetch = vi.fn(async (_req: unknown) => ({
        status: 200,
        statusText: 'OK',
        body: '{"content":"fixture"}'
      }))
      const externalAgentStream = vi.fn(async (_req: unknown, response: StreamResponse) => {
        response.onData(done('fixture'))
      })
      installApi({ remoteFetch, externalAgentStream })
      const input = {
        config: createConfig(),
        assistantPreset: 'general' as const,
        externalAgentSkill,
        messages: [{ role: 'user' as const, content: 'External skill fixture' }]
      }
      if (stream) await requestChatCompletionStream({ ...input, onEvent: vi.fn() })
      else await requestChatCompletion(input)
      const calls = stream ? externalAgentStream.mock.calls : remoteFetch.mock.calls
      expect(calls).toHaveLength(1)
      const sent = calls[0][0] as { url: string; body: string }
      expect(sent.url).toBe(externalAgentSkill.apiAddress)
      expect(sent).not.toHaveProperty('assistantPreset')
      expect(JSON.parse(sent.body)).toMatchObject({ systemPrompt: externalAgentSkill.prompt })
      expect(JSON.parse(sent.body)).not.toHaveProperty('assistantPreset')
      expect(stream ? remoteFetch : externalAgentStream).not.toHaveBeenCalled()
    }
  )

  it('fails an IPC stream that resolves without a terminal done event', async () => {
    let stream!: StreamResponse
    let resolveStream!: () => void
    const chatStream = vi.fn((_request: unknown, response: StreamResponse) => {
      stream = response
      return new Promise<void>((resolve) => {
        resolveStream = resolve
      })
    })
    installApi({ chatStream })

    const events: LLMChatStreamResp[] = []
    const request = requestChatCompletionStream({
      config: createConfig(),
      messages: [{ role: 'user', content: 'partial only' }],
      onEvent: (event) => {
        if (event.type === 'text-delta') events.push(delta(event.delta))
      }
    })

    await waitFor(() => Boolean(stream))
    stream.onData(delta('partial'))
    resolveStream!()

    await expect(request).rejects.toThrow(/incomplete-stream/i)
    expect(events).toEqual([delta('partial')])
  })

  it('does not publish a late success or event after caller abort', async () => {
    let stream!: StreamResponse
    let resolveStream!: () => void
    const chatStream = vi.fn((_request: unknown, response: StreamResponse) => {
      stream = response
      return new Promise<void>((resolve) => {
        resolveStream = resolve
      })
    })
    const cancelConversation = vi.fn(() => Promise.resolve({ cancelled: true }))
    installApi({ chatStream, cancelConversation })

    const controller = new AbortController()
    const onEvent = vi.fn()
    const request = requestChatCompletionStream({
      config: createConfig(),
      messages: [{ role: 'user', content: 'abort me' }],
      conversationId: 'stream-abort-fixture',
      signal: controller.signal,
      onEvent
    })

    await waitFor(() => Boolean(stream))
    const reason = new Error('fixture abort')
    controller.abort(reason)
    await expect(request).rejects.toBe(reason)

    stream.onData(delta('late'))
    stream.onData(done('late'))
    resolveStream!()
    await Promise.resolve()

    expect(onEvent).not.toHaveBeenCalled()
    expect(cancelConversation).toHaveBeenCalledWith({
      conversationId: 'stream-abort-fixture',
      cancellationId: (chatStream.mock.calls[0][0] as { cancellationId: string }).cancellationId
    })
  })

  it('uses the same capability gate as the UI and delivers the first external chunk before done', async () => {
    let stream!: StreamResponse
    let resolveStream!: () => void
    const externalAgentStream = vi.fn((_request: unknown, response: StreamResponse) => {
      stream = response
      return new Promise<void>((resolve) => {
        resolveStream = resolve
      })
    })
    const remoteFetch = vi.fn(() =>
      Promise.resolve({
        status: 200,
        statusText: 'OK',
        body: JSON.stringify({ content: 'unary fallback must not be selected' })
      })
    )
    installApi({ externalAgentStream, remoteFetch })

    const input = {
      config: createConfig(),
      messages: [{ role: 'user' as const, content: 'stream externally' }],
      externalAgentSkill,
      conversationId: 'external-capability-fixture'
    }
    expect(supportsStreamingChatCompletion(input)).toBe(true)

    const emitted: unknown[] = []
    let settled = false
    const request = requestChatCompletionStream({
      ...input,
      onEvent: (event) => emitted.push(event)
    }).then((result) => {
      settled = true
      return result
    })

    await waitFor(() => Boolean(stream))
    stream.onData(delta('first'))
    await waitFor(() => emitted.length > 0)
    expect(emitted).toContainEqual({ type: 'text-delta', delta: 'first' })
    expect(settled).toBe(false)
    expect(remoteFetch).not.toHaveBeenCalled()

    stream.onData(done('first'))
    resolveStream!()
    await expect(request).resolves.toMatchObject({ response: 'first' })
  })

  it('keeps the legacy unary path when the external stream RPC is unavailable', async () => {
    const remoteFetch = vi.fn(() =>
      Promise.resolve({
        status: 200,
        statusText: 'OK',
        body: JSON.stringify({ content: 'unary fallback' })
      })
    )
    installApi({ remoteFetch })

    const input = {
      config: createConfig(),
      messages: [{ role: 'user' as const, content: 'legacy runtime' }],
      externalAgentSkill
    }
    expect(supportsStreamingChatCompletion(input)).toBe(false)

    const events: unknown[] = []
    await expect(
      requestChatCompletionStream({
        ...input,
        onEvent: (event) => events.push(event)
      })
    ).resolves.toMatchObject({ response: 'unary fallback' })
    expect(remoteFetch).toHaveBeenCalledTimes(1)
    expect(events).toEqual([{ type: 'text-delta', delta: 'unary fallback' }, { type: 'done' }])
  })

  it('preserves tool history and last-step usage metadata when the stream fails after a tool step', async () => {
    let stream!: StreamResponse
    let rejectStream!: (reason: unknown) => void
    const chatStream = vi.fn((_request: unknown, response: StreamResponse) => {
      stream = response
      return new Promise<void>((_resolve, reject) => {
        rejectStream = reject
      })
    })
    installApi({ chatStream })

    const metadata = {
      toolHistory: [
        {
          runId: 'fixture-run-2',
          toolCallId: 'fixture-call-2',
          toolName: 'audit.write',
          status: 'failed',
          error: 'owned tool failure'
        }
      ],
      lastStepUsage: { inputTokens: 13, outputTokens: 0 }
    }
    const upstreamError = new Error('fixture stream failure')
    const request = requestChatCompletionStream({
      config: createConfig(),
      messages: [{ role: 'user', content: 'fail after tool' }],
      onEvent: vi.fn()
    })

    await waitFor(() => Boolean(stream))
    stream.onData({ type: 'text-delta', delta: 'before failure', done: false, metadata })
    rejectStream!(upstreamError)

    await expect(request).rejects.toBe(upstreamError)
    expect((upstreamError as Error & { partialContent?: string }).partialContent).toBe(
      'before failure'
    )
    expect((upstreamError as Error & { metadata?: unknown }).metadata).toEqual(metadata)
  })
})

describe('external-agent image-history request policy', () => {
  const PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOwbDn0HwAE+AJ/CEh6/AAAAABJRU5ErkJggg=='

  const createConfig = (): Config => ({
    ...DEFAULT_CONFIG,
    use_remote_llm: false,
    llm_config: {
      ...DEFAULT_CONFIG.llm_config,
      api_profiles: [
        {
          id: 'probe-vision',
          provider: 'openai',
          deployment: 'cloud',
          model_use: 'vision',
          model_name: 'owned-probe',
          base_url: 'https://never-called.invalid/v1',
          api_key: '',
          attachment_transports: ['request-data-url'],
          supports_session_continuation: true
        }
      ]
    }
  })

  const externalAgentSkill: CustomSkill = {
    id: 'owned-agent',
    type: 'agent',
    category: 'owned',
    skillName: 'Owned agent',
    prompt: 'Analyze the provided reference.',
    apiAddress: 'https://never-called.invalid/agent',
    apiKey: ''
  }

  const history = (): ChatMessage[] => [
    {
      role: 'user',
      content: 'Describe this image',
      attachments: [
        {
          type: 'image',
          url: PNG_DATA_URL,
          fileName: 'owned-reference.png',
          mimeType: 'image/png'
        }
      ]
    },
    { role: 'assistant', content: 'Description' },
    { role: 'user', content: 'What color was in the previous image?' }
  ]

  const installRemoteFetch = () => {
    const bodies: Array<Record<string, unknown>> = []
    const remoteFetch = vi.fn(async (request: { body: string }) => {
      bodies.push(JSON.parse(request.body) as Record<string, unknown>)
      return {
        status: 200,
        statusText: 'OK',
        body: JSON.stringify({ content: 'owned answer' })
      }
    })

    window.api = {
      svcManagedMedia: {},
      svcLLMProxy: { remoteFetch }
    } as unknown as Window['api']

    return { bodies, remoteFetch }
  }

  const findImageUrl = (body: Record<string, unknown>): string | undefined => {
    const messages = Array.isArray(body.messages) ? body.messages : []
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue
      const attachments = (message as { attachments?: unknown }).attachments
      if (!Array.isArray(attachments)) continue
      for (const attachment of attachments) {
        if (!attachment || typeof attachment !== 'object') continue
        const value = (attachment as ChatAttachment).url
        if (typeof value === 'string' && value.startsWith('data:image/png;base64,')) return value
      }
    }
    return undefined
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps the exact historical PNG when continuation optimization has no usable transport', async () => {
    const messages = history()
    const before = JSON.stringify(messages)
    const { bodies } = installRemoteFetch()

    await requestChatCompletion({
      config: createConfig(),
      profileId: 'probe-vision',
      externalAgentSkill,
      messages,
      imageHistoryPolicy: 'latest-user-turn',
      sessionUrl: 'https://never-called.invalid/session/owned'
    })

    expect(bodies).toHaveLength(1)
    expect(findImageUrl(bodies[0])).toBe(PNG_DATA_URL)
    expect(bodies[0]).not.toHaveProperty('sessionUrl')
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('does not produce the no-history/no-continuation outcome for a prior-image request', async () => {
    const { bodies } = installRemoteFetch()

    await requestChatCompletion({
      config: createConfig(),
      profileId: 'probe-vision',
      externalAgentSkill,
      messages: history(),
      imageHistoryPolicy: 'latest-user-turn',
      sessionUrl: 'https://never-called.invalid/session/owned'
    })

    const body = bodies[0]
    const carriesOriginal = findImageUrl(body) === PNG_DATA_URL
    const carriesContinuation = body.sessionUrl === 'https://never-called.invalid/session/owned'
    expect({ carriesOriginal, carriesContinuation }).not.toEqual({
      carriesOriginal: false,
      carriesContinuation: false
    })
    expect(carriesOriginal).toBe(true)
    expect(carriesContinuation).toBe(false)
  })

  it('preserves explicit all-history PNG projection without mutating stored messages', async () => {
    const messages = history()
    const before = JSON.stringify(messages)
    const { bodies } = installRemoteFetch()

    await requestChatCompletion({
      config: createConfig(),
      profileId: 'probe-vision',
      externalAgentSkill,
      messages,
      imageHistoryPolicy: 'all',
      conversationId: 'owned-request-all'
    })

    expect(bodies).toHaveLength(1)
    expect(findImageUrl(bodies[0])).toBe(PNG_DATA_URL)
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('fails before sending when the selected local image is unavailable', async () => {
    const { remoteFetch } = installRemoteFetch()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('owned missing file')
      })
    )
    const messages = history()
    const attachment = messages[0]?.attachments?.[0]
    if (!attachment) throw new Error('fixture image is missing')
    attachment.url = 'local-media:///owned-probe/missing.png'

    await expect(
      requestChatCompletion({
        config: createConfig(),
        profileId: 'probe-vision',
        externalAgentSkill,
        messages,
        imageHistoryPolicy: 'all',
        conversationId: 'owned-request-missing'
      })
    ).rejects.toThrow(/Unable to prepare image attachment/)
    expect(remoteFetch).not.toHaveBeenCalled()
    expect(messages[0]?.attachments).toHaveLength(1)
  })
})
