import { describe, expect, it, vi } from 'vitest'
import { OpenAIAPICli, ClaudeAPICli, GeminiAPICli, OllamaAPICli } from './clients'
import type { ChatAttachment, ChatMessage, LLMImageHistoryPolicy } from './types'

describe('image detail', () => {
  const apiModes = ['responses', 'chat-completions'] as const
  type ApiMode = (typeof apiModes)[number]
  type RequestMessage = { role: string; content: string | Record<string, unknown>[] }

  const captureRequest = async (
    apiMode: ApiMode,
    messages: ChatMessage[],
    imageHistoryPolicy: LLMImageHistoryPolicy = 'all'
  ): Promise<RequestMessage[]> => {
    const response =
      apiMode === 'responses'
        ? { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }
        : { choices: [{ message: { content: 'ok' } }] }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(response), {
        headers: { 'content-type': 'application/json' }
      })
    )
    const client = new OpenAIAPICli('', 'https://provider.example.test/v1', 'vision-model', {
      apiMode,
      enableHostedTools: false,
      fetchImpl: fetchMock
    })

    await expect(client.chat({ messages, imageHistoryPolicy })).resolves.toMatchObject({
      content: 'ok'
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    return apiMode === 'responses' ? body.input : body.messages
  }

  const imageParts = (messages: RequestMessage[]) =>
    messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part) => part.type === 'input_image' || part.type === 'image_url')
        : []
    )

  describe.each(apiModes)('%s input image detail', (apiMode) => {
    it.each(['user', 'assistant'] as const)(
      'serializes only the explicit low opt-in from %s attachments',
      async (role) => {
        const low: ChatAttachment = {
          type: 'image',
          url: 'https://images.example.test/low.png',
          imageDetail: 'low'
        }
        const omitted: ChatAttachment = {
          type: 'image',
          url: 'https://images.example.test/default.png'
        }
        const invalidDetails: unknown[] = [
          undefined,
          null,
          '',
          'auto',
          'high',
          'LOW',
          ' low ',
          false,
          0,
          { detail: 'low' }
        ]
        const invalid = invalidDetails.map((imageDetail, index): ChatAttachment => ({
          type: 'image',
          url: `https://images.example.test/invalid-${index}.png`,
          imageDetail: imageDetail as ChatAttachment['imageDetail']
        }))
        const messages: ChatMessage[] = [
          { role, content: 'Inspect selected elements.', attachments: [low, omitted, ...invalid] }
        ]
        const original = structuredClone(messages)

        const serialized = await captureRequest(apiMode, messages)

        expect(imageParts(serialized)).toEqual([
          apiMode === 'responses'
            ? { type: 'input_image', image_url: low.url, detail: 'low' }
            : { type: 'image_url', image_url: { url: low.url, detail: 'low' } },
          ...[omitted, ...invalid].map((attachment) =>
            apiMode === 'responses'
              ? { type: 'input_image', image_url: attachment.url }
              : { type: 'image_url', image_url: { url: attachment.url } }
          )
        ])
        expect(messages).toEqual(original)
        if (role === 'assistant') {
          expect(serialized[0]).toEqual({
            role: 'assistant',
            content:
              apiMode === 'responses'
                ? [{ type: 'output_text', text: 'Inspect selected elements.' }]
                : 'Inspect selected elements.'
          })
          expect(serialized[1].role).toBe('user')
        }
      }
    )

    it('does not retain a low-detail historical image outside the selected image history', async () => {
      const messages: ChatMessage[] = [
        {
          role: 'user',
          content: 'Earlier context',
          attachments: [
            { type: 'image', url: 'https://images.example.test/old.png', imageDetail: 'low' }
          ]
        },
        {
          role: 'user',
          content: 'Current context',
          attachments: [{ type: 'image', url: 'https://images.example.test/current.png' }]
        }
      ]

      const serialized = await captureRequest(apiMode, messages, 'latest-user-turn')

      expect(imageParts(serialized)).toEqual([
        apiMode === 'responses'
          ? { type: 'input_image', image_url: 'https://images.example.test/current.png' }
          : { type: 'image_url', image_url: { url: 'https://images.example.test/current.png' } }
      ])
    })
  })
})

describe('multi-image provider conversion', () => {
  const providers = ['gemini', 'claude', 'ollama'] as const
  const secret = 'https://secret.invalid/private-image'
  const image = (url: string) => ({ type: 'image' as const, url, mimeType: 'image/png' })

  function setup(provider: (typeof providers)[number]) {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method !== 'POST') throw new Error(`private failure: ${secret}`)
      const payload =
        provider === 'gemini'
          ? { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }
          : provider === 'claude'
            ? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }
            : { message: { content: 'ok' }, done: true }
      return new Response(JSON.stringify(payload), {
        headers: { 'content-type': 'application/json' }
      })
    })
    const client =
      provider === 'gemini'
        ? new GeminiAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
        : provider === 'claude'
          ? new ClaudeAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
          : new OllamaAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
    return { client, fetchImpl }
  }

  it.each(providers)(
    '%s fails closed without exposing source on second image failure',
    async (provider) => {
      const { client, fetchImpl } = setup(provider)
      let failure: unknown
      try {
        await client.chat({
          messages: [
            {
              role: 'user',
              content: 'compare',
              attachments: [image('data:image/png;base64,QQ=='), image(secret)]
            }
          ]
        })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toBe(
        'Unable to prepare an image attachment for the model.'
      )
      expect(String((failure as Error).stack)).not.toContain(secret)
      expect((failure as Error & { cause?: unknown }).cause).toBeUndefined()
      expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
    }
  )

  it.each(providers)(
    '%s aborts without a POST when a downloaded image stream fails',
    async (provider) => {
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        if (init?.method === 'POST') throw new Error('unexpected POST')
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error(`private stream failure: ${secret}`))
          }
        })
        return new Response(body, { headers: { 'content-type': 'image/png' } })
      })
      const client =
        provider === 'gemini'
          ? new GeminiAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
          : provider === 'claude'
            ? new ClaudeAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
            : new OllamaAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
      let failure: unknown
      try {
        await client.chat({
          messages: [{ role: 'user', content: 'compare', attachments: [image(secret)] }]
        })
      } catch (error) {
        failure = error
      }
      expect((failure as Error).message).toBe(
        'Unable to prepare an image attachment for the model.'
      )
      expect(String((failure as Error).stack)).not.toContain(secret)
      expect((failure as Error & { cause?: unknown }).cause).toBeUndefined()
      expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
    }
  )

  it.each(providers)('%s preserves cancellation reason during conversion', async (provider) => {
    const controller = new AbortController()
    const reason = new Error('user cancelled')
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      controller.abort(reason)
      throw new Error('internal')
    })
    const client =
      provider === 'gemini'
        ? new GeminiAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
        : provider === 'claude'
          ? new ClaudeAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
          : new OllamaAPICli('key', 'https://provider.invalid', 'model', { fetchImpl })
    await expect(
      client.chat({
        signal: controller.signal,
        messages: [{ role: 'user', content: 'compare', attachments: [image(secret)] }]
      })
    ).rejects.toBe(reason)
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
  })

  it.each(providers)('%s retains image order and text on success', async (provider) => {
    const { client, fetchImpl } = setup(provider)
    await client.chat({
      messages: [
        {
          role: 'user',
          content: 'compare',
          attachments: [image('data:image/png;base64,QQ=='), image('data:image/png;base64,Qg==')]
        }
      ]
    })
    const posts = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(1)
    const body = JSON.parse(String(posts[0][1]?.body))
    if (provider === 'gemini')
      expect(body.contents[0].parts).toEqual([
        { inlineData: { mimeType: 'image/png', data: 'QQ==' } },
        { inlineData: { mimeType: 'image/png', data: 'Qg==' } },
        { text: 'compare' }
      ])
    if (provider === 'claude')
      expect(body.messages[0].content).toEqual([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QQ==' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Qg==' } },
        { type: 'text', text: 'compare' }
      ])
    if (provider === 'ollama')
      expect(body.messages[0]).toEqual({
        role: 'user',
        content: 'compare',
        images: ['QQ==', 'Qg==']
      })
  })
})
