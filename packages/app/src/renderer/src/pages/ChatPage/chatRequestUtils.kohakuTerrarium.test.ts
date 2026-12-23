import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { LLMChatStreamResp, LLMProxySvc } from '@shared/api/svcLLMProxy'
import { requestChatCompletion, requestChatCompletionStream } from './chatRequestUtils'

const config: Config = {
  ...DEFAULT_CONFIG,
  use_remote_llm: false,
  llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: [] }
}

type StreamResponse = {
  onData: (event: LLMChatStreamResp) => void
  abortReceiver: { onAbort: (handler: () => void) => void; isAborted: () => boolean }
}

const doneChunk = (content: string): LLMChatStreamResp => ({
  type: 'done',
  delta: '',
  done: true,
  fullContent: content,
  finishReason: 'stop'
})

const baseMessages = [
  { role: 'user' as const, content: 'u1', ktUserKey: 'conv-1:aaa' },
  { role: 'assistant' as const, content: 'a1', ktReply: true as const },
  { role: 'user' as const, content: 'u2', ktUserKey: 'conv-1:bbb' }
]

const baseInput = () => ({
  config,
  messages: baseMessages,
  conversationId: 'conv-1',
  route: { channel: 'canvas', scopeType: 'thread', scopeId: 'p1' },
  kohakuTerrarium: { userKeys: ['conv-1:aaa', 'conv-1:bbb'] },
  onEvent: vi.fn(),
  signal: new AbortController().signal
})

const installApi = (implementations: {
  chatStream?: (request: unknown, response: StreamResponse) => Promise<void>
  chat?: (request: unknown) => Promise<unknown>
}): { chatStream: ReturnType<typeof vi.fn>; chat: ReturnType<typeof vi.fn> } => {
  const chatStream = vi.fn(implementations.chatStream)
  const chat = vi.fn(implementations.chat)
  window.api = {
    svcManagedMedia: {},
    svcReportBundles: {
      verify: vi.fn().mockResolvedValue({
        results: [
          {
            binding: 'rb1.' + 'A'.repeat(43),
            status: 'verified',
            imageCount: 0
          }
        ]
      })
    },
    svcLLMProxy: {
      chatStream: chatStream as never,
      chat: chat as never,
      cancelConversation: vi.fn().mockResolvedValue({ cancelled: true }),
      remoteFetch: vi.fn()
    }
  } as unknown as Window['api']
  return { chatStream, chat }
}

const streamOk = async (_request: unknown, response: StreamResponse): Promise<void> => {
  response.onData(doneChunk('kt answer'))
}

afterEach(() => {
  vi.restoreAllMocks()
  window.api = undefined as unknown as Window['api']
})

describe('request without the KohakuTerrarium field is byte-identical to before', () => {
  it('sends the same chatStream body it sent before this change', async () => {
    const { chatStream } = installApi({ chatStream: streamOk })
    await requestChatCompletionStream({
      config,
      messages: [
        { role: 'system' as const, content: 'sys' },
        { role: 'user' as const, content: 'u1' },
        { role: 'assistant' as const, content: 'a1' },
        {
          role: 'user' as const,
          content: 'u2',
          attachments: [{ type: 'image' as const, url: 'data:image/png;base64,QQ==' }]
        }
      ],
      conversationId: 'baseline-conv',
      route: { channel: 'canvas', scopeType: 'thread', scopeId: 'p1' },
      systemPrompt: 'sysprompt',
      threadImageHistory: [{ sha256: 'a'.repeat(64), mimeType: 'image/png', sizeBytes: 4 }],
      onEvent: vi.fn(),
      signal: new AbortController().signal
    })
    expect(chatStream).toHaveBeenCalledOnce()
    const request: Record<string, unknown> = chatStream.mock.calls[0][0]
    // Recorded by running the unmodified chatRequestUtils.ts before this change: the exact
    // pre-change body for this input.
    const expected = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        {
          role: 'user',
          content: 'u2\n\n[Attached image] unnamed-image\nimage attached: unnamed-image',
          attachments: [{ type: 'image', url: 'data:image/png;base64,QQ==' }]
        }
      ],
      route: { channel: 'canvas', scopeType: 'thread', scopeId: 'p1' },
      systemPrompt: 'sysprompt',
      conversationId: 'baseline-conv',
      threadImageHistory: [{ sha256: 'a'.repeat(64), mimeType: 'image/png', sizeBytes: 4 }]
    }
    const { cancellationId, ...rest } = request
    expect(cancellationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(rest).toEqual(expected)
    expect('kohakuTerrarium' in request).toBe(false)
  })
})

describe('request with the KohakuTerrarium field', () => {
  it('sends exactly one chatStream with the field and strips ktUserKey/ktReply from messages', async () => {
    const { chatStream, chat } = installApi({ chatStream: streamOk })
    await requestChatCompletionStream({
      ...baseInput(),
      systemPrompt: 'should not be stripped here'
    })
    expect(chatStream).toHaveBeenCalledOnce()
    expect(chat).not.toHaveBeenCalled()
    const request: {
      kohakuTerrarium?: { userKeys: (string | null)[] }
      messages: Array<Record<string, unknown>>
    } = chatStream.mock.calls[0][0]
    expect(request.kohakuTerrarium).toEqual({ userKeys: ['conv-1:aaa', 'conv-1:bbb'] })
    for (const message of request.messages) {
      expect('ktUserKey' in message).toBe(false)
      expect('ktReply' in message).toBe(false)
    }
    expect(request.messages).toEqual(
      baseMessages.map((message) => ({ role: message.role, content: message.content }))
    )
  })

  it('omits assistantPreset, threadImageHistory and threadImageReview', async () => {
    const { chatStream } = installApi({ chatStream: streamOk })
    await requestChatCompletionStream({
      ...baseInput(),
      assistantPreset: 'general' as const,
      threadImageHistory: [{ sha256: 'a'.repeat(64), mimeType: 'image/png', sizeBytes: 4 }],
      threadImageReview: 'last-output' as const
    })
    const request: Record<string, unknown> = chatStream.mock.calls[0][0]
    expect('assistantPreset' in request).toBe(false)
    expect('threadImageHistory' in request).toBe(false)
    expect('threadImageReview' in request).toBe(false)
  })

  it.each([
    ['use_remote_llm', { config: { ...config, use_remote_llm: true } }],
    [
      'externalAgentSkill',
      {
        externalAgentSkill: {
          id: 'x',
          type: 'agent' as const,
          category: 'fixture',
          skillName: 'Fixture agent',
          prompt: 'Reply.',
          apiAddress: 'https://fixture.invalid',
          apiKey: ''
        }
      }
    ],
    ['skillRuntime', { skillRuntime: { execution: { outputMode: 'text' } } }],
    ['teamMember', { teamMember: { scope: 's', thread: 't', lead: 'l', member: 'm' } }],
    ['teamMessageHop', { teamMessageHop: 1 as const }],
    ['threadEvent', { threadEvent: { id: 'e', lease: 'l' } }],
    ['goalProgressToken', { goalProgressToken: 'tok' }],
    ['sessionUrl', { sessionUrl: 'https://cont.example/s' }],
    ['isEdit', { isEdit: true }]
  ])('throws before any IPC when combined with %s', async (_label, overrides) => {
    const { chatStream, chat } = installApi({ chatStream: streamOk })
    await expect(
      requestChatCompletionStream({
        ...baseInput(),
        ...overrides,
        onEvent: vi.fn(),
        signal: new AbortController().signal
      })
    ).rejects.toThrow('KohakuTerrarium requires one plain local request.')
    expect(chatStream).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
  })

  it('the non-streaming requestChatCompletion rejects the field as well', async () => {
    const { chatStream, chat } = installApi({ chatStream: streamOk })
    const { onEvent, ...unaryInput } = baseInput()
    void onEvent
    await expect(requestChatCompletion(unaryInput)).rejects.toThrow(
      'KohakuTerrarium requires one plain local request.'
    )
    expect(chat).not.toHaveBeenCalled()
    expect(chatStream).not.toHaveBeenCalled()
  })

  it('skips the report-inline capability probe when set and probes without the field', async () => {
    const reportAttachment = {
      type: 'file' as const,
      url: 'data:application/pdf;base64,QQ==',
      fileName: 'report.pdf',
      reportBundleRole: 'primary-report' as const,
      reportBundleBinding: 'rb1.' + 'A'.repeat(43)
    }
    const messagesWithReport = [
      ...baseMessages,
      { role: 'user' as const, content: 'report', attachments: [reportAttachment] }
    ]
    const probe = async (_request: unknown): Promise<{ content: string }> => ({
      content: 'probe answer'
    })
    const withKt = installApi({ chatStream: streamOk, chat: probe })
    await requestChatCompletionStream({
      ...baseInput(),
      messages: messagesWithReport,
      kohakuTerrarium: { userKeys: ['conv-1:aaa', 'conv-1:bbb', 'conv-1:ccc'] }
    })
    expect(withKt.chat).not.toHaveBeenCalled()
    expect(withKt.chatStream).toHaveBeenCalledOnce()

    window.api = undefined as unknown as Window['api']
    const withoutKt = installApi({ chatStream: streamOk, chat: probe })
    await requestChatCompletionStream({
      ...baseInput(),
      messages: messagesWithReport,
      kohakuTerrarium: undefined
    })
    expect(withoutKt.chat).toHaveBeenCalledOnce()
    expect(withoutKt.chatStream).toHaveBeenCalledOnce()
  })

  it('does not leak the field to an external-agent request', async () => {
    const externalAgentSkill = {
      id: 'fixture-agent',
      type: 'agent' as const,
      category: 'fixture',
      skillName: 'Fixture agent',
      prompt: 'Reply to the fixture.',
      apiAddress: 'https://fixture.invalid/agent',
      apiKey: ''
    }
    const externalAgentStream = vi.fn(async (_request: unknown, response: StreamResponse) => {
      response.onData(doneChunk('fixture'))
    })
    const remoteFetch = vi.fn(async (_request: unknown) => ({
      status: 200,
      statusText: 'OK',
      body: '{"content":"fixture"}'
    }))
    window.api = {
      svcManagedMedia: {},
      svcLLMProxy: {
        chatStream: vi.fn(),
        chat: vi.fn(),
        cancelConversation: vi.fn(),
        remoteFetch,
        externalAgentStream: externalAgentStream as never
      }
    } as unknown as Window['api']
    // The plain external-agent request (no KT field) must not carry the field.
    await requestChatCompletionStream({
      config,
      externalAgentSkill,
      messages: [{ role: 'user' as const, content: 'external fixture' }],
      onEvent: vi.fn(),
      signal: new AbortController().signal
    })
    expect(externalAgentStream).toHaveBeenCalledOnce()
    expect(JSON.stringify(externalAgentStream.mock.calls)).not.toContain('kohakuTerrarium')

    // A KT turn can never be routed to an external agent: refused before any IPC.
    window.api = {
      svcManagedMedia: {},
      svcLLMProxy: {
        chatStream: vi.fn(),
        chat: vi.fn(),
        cancelConversation: vi.fn(),
        remoteFetch,
        externalAgentStream: externalAgentStream as never
      }
    } as unknown as Window['api']
    await expect(
      requestChatCompletionStream({
        config,
        externalAgentSkill,
        messages: [{ role: 'user' as const, content: 'external fixture' }],
        kohakuTerrarium: { userKeys: ['conv-1:aaa'] },
        onEvent: vi.fn(),
        signal: new AbortController().signal
      })
    ).rejects.toThrow('KohakuTerrarium requires one plain local request.')
    expect(externalAgentStream).toHaveBeenCalledOnce()
    expect(remoteFetch).not.toHaveBeenCalled()
  })

  it('does not leak the field to a remote request', async () => {
    const bodies: string[] = []
    const fetchMock = vi.fn(async (input: unknown, init?: { body?: string }) => {
      if (typeof init?.body === 'string') bodies.push(init.body)
      return new Response('{"content":"fixture"}', {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    window.api = {
      svcManagedMedia: {},
      svcLLMProxy: {
        chatStream: vi.fn(),
        chat: vi.fn(),
        cancelConversation: vi.fn(),
        remoteFetch: vi.fn()
      }
    } as unknown as Window['api']
    await requestChatCompletionStream({
      config: {
        ...config,
        use_remote_llm: true,
        remote_llm_server_config: {
          server_origin: 'https://remote-fixture.invalid',
          access_token: ''
        }
      },
      messages: [{ role: 'user' as const, content: 'remote fixture' }],
      onEvent: vi.fn(),
      signal: new AbortController().signal
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(bodies).toHaveLength(1)
    expect(JSON.parse(bodies[0] ?? '{}')).not.toHaveProperty('kohakuTerrarium')
  })

  it('does not resend when the single chatStream fails', async () => {
    const failing = async (_request: unknown, response: StreamResponse): Promise<void> => {
      response.onData({
        type: 'error',
        delta: '',
        done: false,
        error: 'kt stream failed'
      })
      throw new Error('kt stream failed')
    }
    const { chatStream, chat } = installApi({ chatStream: failing })
    await expect(
      requestChatCompletionStream({ ...baseInput(), onEvent: vi.fn() })
    ).rejects.toThrow()
    expect(chatStream).toHaveBeenCalledOnce()
    expect(chat).not.toHaveBeenCalled()
  })
})
