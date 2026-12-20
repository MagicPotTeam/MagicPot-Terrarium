import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenAIAPICli, ClaudeAPICli, GeminiAPICli, OllamaAPICli } from './clients'
import type { LLMDeltaEvent, LLMChatParams, LLMCli } from './types'

describe('OpenAI capacity retry', () => {
  const sse = (events: unknown[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' }
    })
  const fail = {
    type: 'response.failed',
    response: {
      error: {
        code: 'server_overloaded',
        message: 'Our servers are currently overloaded. Please try again later.'
      }
    }
  }
  const completed = {
    type: 'response.completed',
    response: {
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }
      ]
    }
  }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  const client = (fetchImpl: typeof fetch, mode: 'responses' | 'chat-completions' = 'responses') =>
    new OpenAIAPICli(
      'owned',
      mode === 'responses' ? 'https://owned.test/v1' : 'https://owned.test/v1/chat/completions',
      'owned-model',
      { fetchImpl, apiMode: mode, enableHostedTools: false }
    )

  describe('interactive OpenAI-family capacity retry', () => {
    it('retries HTTP 503 with the same request body/key and respects Retry-After', async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          async () =>
            new Response('{"error":{"code":"server_overloaded"}}', {
              status: 503,
              headers: { 'retry-after': '3' }
            })
        )
        .mockImplementation(
          async () =>
            new Response('{"choices":[{"message":{"content":"ok"}}]}', {
              headers: { 'content-type': 'application/json' }
            })
        )
      const messages = [
        { role: 'user' as const, content: 'original context' },
        { role: 'assistant' as const, content: '[Tool Result] owned file contents' },
        { role: 'user' as const, content: 'continue' }
      ]
      const before = structuredClone(messages)
      const events: LLMDeltaEvent[] = []
      const pending = client(fetcher, 'chat-completions').chat({
        messages,
        retryCapacity: true,
        onDelta: (e) => events.push(e)
      })
      await vi.advanceTimersByTimeAsync(2999)
      expect(fetcher).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ content: 'ok' })
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(fetcher.mock.calls[0][1]?.body).toBe(fetcher.mock.calls[1][1]?.body)
      const keys = fetcher.mock.calls.map((c) => new Headers(c[1]?.headers).get('idempotency-key'))
      expect(keys[0]).toBeTruthy()
      expect(keys[0]).toBe(keys[1])
      expect(messages).toEqual(before)
      expect(events.filter((e) => e.type === 'retry')[0].retry?.delayMs).toBe(3000)
    })
    it('retries explicit SSE response.failed past three attempts without exposing duplicate text', async () => {
      let attempts = 0
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          ++attempts < 7
            ? sse([fail])
            : sse([{ type: 'response.output_text.delta', delta: 'ok' }, completed])
        )
      const events: LLMDeltaEvent[] = []
      const pending = client(fetcher).chat({
        messages: [{ role: 'user', content: 'hello' }],
        retryCapacity: true,
        onDelta: (e) => events.push(e)
      })
      for (let i = 0; i < 7; i++) await vi.advanceTimersByTimeAsync(60000)
      await expect(pending).resolves.toMatchObject({ content: 'ok' })
      expect(attempts).toBe(7)
      expect(
        events
          .filter((e) => e.type === 'text-delta')
          .map((e) => e.delta)
          .join('')
      ).toBe('ok')
    })
    it.each(['text', 'hosted-tool'])('does not replay after %s has started', async (mode) => {
      const initial =
        mode === 'text'
          ? { type: 'response.output_text.delta', delta: 'partial' }
          : { type: 'response.web_search_call.in_progress', item_id: 'owned' }
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => sse([initial, fail]))
      await expect(
        client(fetcher).chat({ messages: [], retryCapacity: true, onDelta: () => {} })
      ).rejects.toThrow('overloaded')
      expect(fetcher).toHaveBeenCalledOnce()
    })
    it('retains legacy noninteractive error behavior', async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => new Response('overloaded', { status: 503 }))
      await expect(client(fetcher).chat({ messages: [] })).rejects.toThrow('503')
      expect(fetcher).toHaveBeenCalledOnce()
    })
    it.each(['responses', 'chat-completions'] as const)(
      'stops after retryCapacityMaxRetries transient failures (%s)',
      async (mode) => {
        const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
          mode === 'responses'
            ? sse([fail])
            : new Response('{"error":{"code":"server_overloaded"}}', { status: 503 })
        )
        const pending = client(fetcher, mode).chat({
          messages: [{ role: 'user', content: 'hello' }],
          retryCapacity: true,
          retryCapacityMaxRetries: 2,
          onDelta: () => {}
        })
        const outcome = pending.then(
          () => 'resolved' as const,
          (error: unknown) => error
        )
        for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(60000)
        const thrown = await outcome
        expect(thrown).toBeInstanceOf(Error)
        expect(fetcher).toHaveBeenCalledTimes(3)
        expect(vi.getTimerCount()).toBe(0)
      }
    )
    it('refuses a retry cap on a read-only image review', async () => {
      const fetcher = vi.fn<typeof fetch>()
      await expect(
        client(fetcher).chat({
          messages: [],
          readOnlyImageReview: true,
          disableProviderTools: true,
          disableAutomaticImageGeneration: true,
          retryCapacityMaxRetries: 1
        })
      ).rejects.toThrow('Image review requires')
      expect(fetcher).not.toHaveBeenCalled()
    })
  })

  describe('OpenAI transport retries reported processing errors', () => {
    const message =
      'An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID 47ea0bfe-e93a-4fdc-adf0-80388e3c427a in your message.'
    it.each(['http500', 'sse-message', 'sse-code'] as const)(
      'retries %s using the same body and idempotency key',
      async (mode) => {
        let calls = 0
        const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
          if (++calls > 4)
            return sse([{ type: 'response.output_text.delta', delta: 'ok' }, completed])
          if (mode === 'http500')
            return new Response(JSON.stringify({ error: { message, type: 'server_error' } }), {
              status: 500
            })
          return sse([
            {
              type: 'response.failed',
              response: {
                error:
                  mode === 'sse-code'
                    ? { code: 'internal_error', message: 'Try later' }
                    : { message }
              }
            }
          ])
        })
        const events: LLMDeltaEvent[] = []
        const promise = client(fetcher).chat({
          messages: [{ role: 'user', content: 'continue from saved context' }],
          retryCapacity: true,
          onDelta: (event) => events.push(event)
        })
        const checked = promise.then(
          (result) => result.content,
          (error: Error) => error.message
        )
        for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(60000)
        expect(await checked).toBe('ok')
        expect(fetcher).toHaveBeenCalledTimes(5)
        expect(new Set(fetcher.mock.calls.map((entry) => entry[1]?.body)).size).toBe(1)
        const keys = fetcher.mock.calls.map((entry) =>
          new Headers(entry[1]?.headers).get('idempotency-key')
        )
        expect(keys[0]).toBeTruthy()
        expect(new Set(keys).size).toBe(1)
        expect(
          events
            .filter((event) => event.type === 'retry' && event.retry!.delayMs > 0)
            .map((event) => event.retry!.reason)
        ).toEqual(Array(4).fill('server-error'))
        expect(
          events
            .filter((event) => event.type === 'text-delta')
            .map((event) => event.delta)
            .join('')
        ).toBe('ok')
      }
    )
    it.each(['partial-text', 'hosted-tool'] as const)(
      'still refuses to replay server errors after %s',
      async (mode) => {
        const started =
          mode === 'partial-text'
            ? { type: 'response.output_text.delta', delta: 'already visible' }
            : { type: 'response.web_search_call.in_progress', item_id: 'owned' }
        const fetcher = vi
          .fn<typeof fetch>()
          .mockImplementation(async () =>
            sse([
              started,
              { type: 'response.failed', response: { error: { message, code: 'internal_error' } } }
            ])
          )
        await expect(
          client(fetcher).chat({ messages: [], retryCapacity: true, onDelta: () => {} })
        ).rejects.toThrow('processing your request')
        expect(fetcher).toHaveBeenCalledOnce()
      }
    )
  })
})

describe('non-OpenAI capacity retry', () => {
  type ProviderCase = {
    name: string
    create: (fetchImpl: typeof fetch, requestTimeoutMs?: number) => LLMCli
    success: () => Response
  }

  const transientFailure = () =>
    new Response(
      JSON.stringify({
        error: {
          code: 'server_overloaded',
          message: 'The selected model is currently at capacity.'
        }
      }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    )

  const providers: ProviderCase[] = [
    {
      name: 'Gemini',
      create: (fetchImpl, requestTimeoutMs) =>
        new GeminiAPICli('owned', 'https://gemini.test', 'gemini-2.5-flash', {
          fetchImpl,
          requestTimeoutMs
        }),
      success: () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gemini ok' }] } }] }),
          { headers: { 'content-type': 'application/json' } }
        )
    },
    {
      name: 'Claude',
      create: (fetchImpl, requestTimeoutMs) =>
        new ClaudeAPICli('owned', 'https://claude.test', 'claude-3-7-sonnet', {
          fetchImpl,
          requestTimeoutMs
        }),
      success: () =>
        new Response(JSON.stringify({ content: [{ type: 'text', text: 'claude ok' }] }), {
          headers: { 'content-type': 'application/json' }
        })
    },
    {
      name: 'Ollama',
      create: (fetchImpl, requestTimeoutMs) =>
        new OllamaAPICli('', 'https://ollama.test', 'llama3.2', { fetchImpl, requestTimeoutMs }),
      success: () =>
        new Response(JSON.stringify({ message: { content: 'ollama ok' } }), {
          headers: { 'content-type': 'application/json' }
        })
    }
  ]

  const baseParams = (overrides: Partial<LLMChatParams> = {}): LLMChatParams => ({
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides
  })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe.each(providers)('non-OpenAI $name provider capacity handling', (provider) => {
    it('retries a transient 503 and emits one text delta after success', async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(async () => transientFailure())
        .mockImplementation(async () => provider.success())
      const events: LLMDeltaEvent[] = []
      const pending = provider
        .create(fetcher)
        .chat(baseParams({ retryCapacity: true, onDelta: (event) => events.push(event) }))

      await vi.advanceTimersByTimeAsync(1999)
      expect(fetcher).toHaveBeenCalledOnce()
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'retry',
          retry: expect.objectContaining({ reason: 'server-overloaded', delayMs: 2000 })
        })
      )

      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ content: `${provider.name.toLowerCase()} ok` })
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(
        events.filter((event) => event.type === 'text-delta').map((event) => event.delta)
      ).toEqual([`${provider.name.toLowerCase()} ok`])
    })

    it('keeps unary output silent while structured output is pending validation', async () => {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => provider.success())
      const events: LLMDeltaEvent[] = []
      await expect(
        provider.create(fetcher).chat(
          baseParams({
            structuredOutput: { name: 'result', schema: { type: 'object' } },
            onDelta: (event) => events.push(event)
          })
        )
      ).resolves.toMatchObject({ content: `${provider.name.toLowerCase()} ok` })
      expect(events).toEqual([])
    })

    it('retries a tagged model deadline but does not replay the cancelled attempt', async () => {
      const signals: AbortSignal[] = []
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        signals.push(init!.signal as AbortSignal)
        if (signals.length === 1) return new Promise<Response>(() => undefined)
        return provider.success()
      })
      const events: LLMDeltaEvent[] = []
      const pending = provider
        .create(fetcher, 1_000)
        .chat(baseParams({ retryCapacity: true, onDelta: (event) => events.push(event) }))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(signals[0].aborted).toBe(true)
      expect(fetcher).toHaveBeenCalledOnce()
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'retry',
          retry: expect.objectContaining({ reason: 'request-timeout', delayMs: 2000 })
        })
      )
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(pending).resolves.toMatchObject({ content: `${provider.name.toLowerCase()} ok` })
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(signals).toHaveLength(2)
    })

    it('does not retry authentication errors', async () => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => new Response('invalid credentials', { status: 401 }))
      await expect(
        provider.create(fetcher).chat(baseParams({ retryCapacity: true }))
      ).rejects.toMatchObject({
        statusCode: 401
      })
      expect(fetcher).toHaveBeenCalledOnce()
    })

    it('propagates an onDelta failure without wrapping it as a provider error', async () => {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => provider.success())
      const callbackError = new Error('renderer callback failed')
      const callback = vi.fn(() => {
        throw callbackError
      })

      await expect(
        provider.create(fetcher).chat(baseParams({ retryCapacity: true, onDelta: callback }))
      ).rejects.toBe(callbackError)
      expect(fetcher).toHaveBeenCalledOnce()
    })

    it('stops after retryCapacityMaxRetries transient failures', async () => {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => transientFailure())
      const pending = provider
        .create(fetcher)
        .chat(baseParams({ retryCapacity: true, retryCapacityMaxRetries: 2 }))
      const outcome = pending.then(
        () => 'resolved' as const,
        (error: unknown) => error
      )
      for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(60000)
      const thrown = await outcome
      expect(thrown).toMatchObject({ statusCode: 503 })
      expect(fetcher).toHaveBeenCalledTimes(3)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('keeps retrying beyond six failures when no cap is given', async () => {
      let calls = 0
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => (++calls <= 6 ? transientFailure() : provider.success()))
      const pending = provider.create(fetcher).chat(baseParams({ retryCapacity: true }))
      for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(60000)
      await expect(pending).resolves.toMatchObject({ content: `${provider.name.toLowerCase()} ok` })
      expect(fetcher).toHaveBeenCalledTimes(7)
    })
  })

  it('stops non-OpenAI capacity retry during backoff when the caller aborts', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => transientFailure())
    const controller = new AbortController()
    const callbackEvents: LLMDeltaEvent[] = []
    const pending = new GeminiAPICli('owned', 'https://gemini.test', 'gemini-2.5-flash', {
      fetchImpl: fetcher
    }).chat(
      baseParams({
        retryCapacity: true,
        signal: controller.signal,
        onDelta: (event) => callbackEvents.push(event)
      })
    )

    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(callbackEvents.some((event) => event.type === 'retry')).toBe(true)
    const reason = new DOMException('caller cancelled', 'AbortError')
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetcher).toHaveBeenCalledOnce()
  })
})
