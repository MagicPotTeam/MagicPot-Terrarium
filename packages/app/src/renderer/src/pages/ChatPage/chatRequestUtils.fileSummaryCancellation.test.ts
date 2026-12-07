import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { requestChatCompletion, requestChatCompletionStream } from './chatRequestUtils'
import {
  augmentMessageContentWithFileAttachments,
  expandReportBundleAttachments
} from './chatAttachmentPromptUtils'
import { createReportBundleRegistryFixture } from './__fixtures__/reportBundleFixtures'

describe('file summary cancellation', () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe.each([false, true])('file summary cancellation (stream=%s)', (stream) => {
    it.each(
      (['plain-file', 'report'] as const).flatMap((kind) =>
        (['fetch', 'text'] as const).flatMap((phase) =>
          (['string', 'dom-exception'] as const).map((reason) => [kind, phase, reason] as const)
        )
      )
    )(
      'stops while reading the first %s at %s with %s cancellation and never reads the next',
      async (kind, phase, reasonType) => {
        const fetchGate = deferred<Response>()
        const textGate = deferred<string>()
        let cleaning = false
        const text = vi.fn(() => textGate.promise)
        const response = { ok: true, text } as unknown as Response
        const fetchMock = vi.fn((_url: string, _options?: RequestInit): Promise<Response> => {
          if (cleaning)
            return Promise.resolve({ ok: true, text: async () => 'fixture cleanup' } as Response)
          return phase === 'fetch' ? fetchGate.promise : Promise.resolve(response)
        })
        vi.stubGlobal('fetch', fetchMock)
        const chat = vi.fn()
        const chatStream = vi.fn()
        const cancelConversation = vi.fn()
        // The fixture registry verifies these blob: primaries; production MAIN would refuse any
        // primary that is not the registered file (or its exact bytes as a data: URL).
        const reports = createReportBundleRegistryFixture()
        vi.stubGlobal('api', {
          svcManagedMedia: {},
          svcLLMProxy: { chat, chatStream, cancelConversation },
          svcReportBundles: reports.svcReportBundles
        })
        const controller = new AbortController()
        const request = {
          config: {
            ...DEFAULT_CONFIG,
            use_remote_llm: false,
            llm_config: {
              ...DEFAULT_CONFIG.llm_config,
              api_profiles: [
                {
                  id: 'summary-fixture',
                  provider: 'openai' as const,
                  deployment: 'cloud' as const,
                  model_use: 'chat' as const,
                  model_name: 'fixture',
                  base_url: 'https://fixture.invalid/v1',
                  api_key: 'fixture',
                  api_mode: 'chat-completions' as const,
                  attachment_transports: ['request-data-url' as const]
                }
              ]
            }
          },
          profileId: 'summary-fixture',
          externalAgentSkill: {
            id: 'fixture-external',
            type: 'agent' as const,
            category: 'owned',
            skillName: 'Fixture',
            prompt: 'Summarize',
            apiAddress: 'https://never-called.invalid',
            apiKey: ''
          },
          conversationId: 'summary-owner',
          signal: controller.signal,
          messages: [
            {
              role: 'user' as const,
              content: 'Summarize',
              attachments: [0, 1].map((index) => {
                const attachment = {
                  type: 'file' as const,
                  url: `blob:summary-${index}.txt`,
                  fileName: `summary-${index}.txt`,
                  mimeType: 'text/plain',
                  ...(kind === 'report' ? { reportBundleRole: 'primary-report' as const } : {})
                }
                return kind === 'report'
                  ? reports.register(attachment, 'summary-owner')
                  : attachment
              })
            }
          ]
        }
        const pending = (
          stream
            ? requestChatCompletionStream({ ...request, onEvent: vi.fn() })
            : requestChatCompletion(request)
        ).catch((error: unknown) => error)
        const settled = vi.fn()
        void pending.then(settled)
        try {
          await vi.waitFor(() =>
            expect(fetchMock, String(settled.mock.calls[0]?.[0])).toHaveBeenCalledOnce()
          )
          if (phase === 'text') await vi.waitFor(() => expect(text).toHaveBeenCalledOnce())
          expect(String(fetchMock.mock.calls[0][0])).toContain('summary-0.txt')
          const reason =
            reasonType === 'string'
              ? 'Chat session cancelled.'
              : new DOMException('summary cancelled', 'AbortError')
          controller.abort(reason)
          await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 500 })
          expect(await pending).toMatchObject({
            name: 'AbortError',
            message: reasonType === 'string' ? reason : 'summary cancelled'
          })
          if (reasonType !== 'string') expect(await pending).toBe(reason)
          expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal)
          fetchGate.resolve(response)
          textGate.resolve('The late first report or file text')
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(fetchMock).toHaveBeenCalledOnce()
          expect(text).toHaveBeenCalledTimes(phase === 'text' ? 1 : 0)
          expect(chat).not.toHaveBeenCalled()
          expect(chatStream).not.toHaveBeenCalled()
          expect(cancelConversation).not.toHaveBeenCalled()
        } finally {
          cleaning = true
          fetchGate.resolve(response)
          textGate.resolve('The late first report or file text')
          await pending
        }
      }
    )
  })

  describe('file summary fallback compatibility', () => {
    it.each(['plain-file', 'report'] as const)(
      'keeps the existing fallback after a live %s read fails and continues to later attachments',
      async (kind) => {
        const controller = new AbortController()
        const first = {
          type: 'file' as const,
          url: 'blob:first.txt',
          fileName: 'first.txt',
          mimeType: 'text/plain',
          ...(kind === 'report' ? { reportBundleRole: 'primary-report' as const } : {})
        }
        const second = {
          type: 'file' as const,
          url: 'blob:second.txt',
          fileName: 'second.txt',
          mimeType: 'text/plain'
        }
        const reader = vi.fn(async (url: string) => {
          if (url === first.url) throw new Error('fixture read failed')
          return 'second file contents'
        })
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const content = await augmentMessageContentWithFileAttachments(
          [first, second],
          'Summarize',
          reader,
          {
            role: 'user',
            signal: controller.signal
          }
        )
        expect(reader.mock.calls.map(([url]) => url)).toEqual([first.url, second.url])
        expect(content).toContain(
          kind === 'report' ? 'report attached: first.txt' : 'file attached: first.txt'
        )
        expect(content).toContain('second file contents')
        expect(warn).toHaveBeenCalledOnce()
      }
    )
  })
})

describe('report cancellation', () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe.each([false, true])('report expansion cancellation (stream=%s)', (stream) => {
    it.each(
      (['preflight', 'preparation'] as const).flatMap((stage) =>
        (['fetch', 'text'] as const).flatMap((phase) =>
          (['dom-exception', 'string'] as const).map((reason) => [stage, phase, reason] as const)
        )
      )
    )(
      'stops during %s manifest %s with %s cancellation and does not read later manifests',
      async (stage, phase, reasonType) => {
        const firstManifest = deferred<string>()
        const fetchGate = deferred<Response>()
        let cleaning = false
        const firstText = vi.fn(() => firstManifest.promise)
        const response = { ok: true, text: firstText } as unknown as Response
        const fetchMock = vi.fn((_url: string, _options?: RequestInit): Promise<Response> => {
          if (cleaning) {
            return Promise.resolve({
              ok: true,
              text: async () => '{"version":1,"bundleId":"fixture","entries":[]}'
            } as unknown as Response)
          }
          return phase === 'fetch' ? fetchGate.promise : Promise.resolve(response)
        })
        vi.stubGlobal('fetch', fetchMock)
        const chat = vi.fn()
        const chatStream = vi.fn()
        const cancelConversation = vi.fn()
        const reports = createReportBundleRegistryFixture()
        vi.stubGlobal('api', {
          svcManagedMedia: {},
          svcLLMProxy: { chat, chatStream, cancelConversation },
          svcReportBundles: reports.svcReportBundles
        })
        const profile = {
          id: 'report-cancel-fixture',
          provider: 'openai' as const,
          deployment: 'cloud' as const,
          model_use: 'chat' as const,
          model_name: 'fixture',
          base_url: 'https://api.openai.com/v1',
          api_key: 'fixture',
          api_mode: (stage === 'preflight' ? 'responses' : 'chat-completions') as
            'responses' | 'chat-completions',
          attachment_transports: ['request-data-url' as const]
        }
        const controller = new AbortController()
        const request = {
          config: {
            ...DEFAULT_CONFIG,
            use_remote_llm: false,
            llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: [profile] }
          },
          profileId: profile.id,
          conversationId: 'report-cancel',
          signal: controller.signal,
          messages: [
            {
              role: 'user' as const,
              content: 'Read the reports',
              attachments: [0, 1].map((index) =>
                reports.register(
                  {
                    type: 'file' as const,
                    url: 'data:text/plain;base64,YQ==',
                    fileName: `report-${index}.txt`,
                    reportBundleRole: 'primary-report' as const,
                    reportBundleId: `report-${index}`,
                    reportBundleManifestUrl: `local-media:///fixture/manifest-${index}.json`
                  },
                  'report-cancel'
                )
              )
            }
          ]
        }
        const pending = (
          stream
            ? requestChatCompletionStream({ ...request, onEvent: vi.fn() })
            : requestChatCompletion(request)
        ).catch((error: unknown) => error)
        const settled = vi.fn()
        void pending.then(settled)
        try {
          await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
          if (phase === 'text') await vi.waitFor(() => expect(firstText).toHaveBeenCalledOnce())
          expect(String(fetchMock.mock.calls[0][0])).toContain('manifest-0')
          const reason =
            reasonType === 'string'
              ? 'Chat session cancelled.'
              : new DOMException('cancel report', 'AbortError')
          controller.abort(reason)
          await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 500 })
          expect(await pending).toMatchObject({
            name: 'AbortError',
            message: reasonType === 'string' ? reason : 'cancel report'
          })
          if (reasonType !== 'string') expect(await pending).toBe(reason)
          expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal)
          fetchGate.resolve(response)
          firstManifest.resolve('{"version":1,"bundleId":"report-0","entries":[]}')
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(fetchMock).toHaveBeenCalledOnce()
          expect(firstText).toHaveBeenCalledTimes(phase === 'text' ? 1 : 0)
          expect(chat).not.toHaveBeenCalled()
          expect(chatStream).not.toHaveBeenCalled()
          expect(cancelConversation).not.toHaveBeenCalled()
        } finally {
          cleaning = true
          fetchGate.resolve(response)
          firstManifest.resolve('{"version":1,"bundleId":"report-0","entries":[]}')
          await pending
        }
      }
    )
  })

  describe('best-effort report expansion compatibility', () => {
    it.each([false, true])(
      'continues to a second manifest on a normal failure (live signal=%s)',
      async (withSignal) => {
        const primary = (id: string) => ({
          type: 'file' as const,
          url: `file:///report-${id}.txt`,
          reportBundleRole: 'primary-report' as const,
          reportBundleId: id,
          reportBundleManifestUrl: `file:///${id}/manifest.json`
        })
        const inputs = [primary('a'), primary('b')]
        const failure = new Error('fixture manifest unavailable')
        const reader = vi.fn(async (url: string) => {
          if (url.includes('/a/')) throw failure
          return JSON.stringify({
            version: 1,
            bundleId: 'b',
            entries: [{ role: 'report-image', fileName: 'image.png', relativePath: 'image.png' }]
          })
        })
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const signal = withSignal ? new AbortController().signal : undefined
        const output = await expandReportBundleAttachments(inputs, reader, signal)
        expect(reader.mock.calls.map(([url]) => url)).toEqual([
          'file:///a/manifest.json',
          'file:///b/manifest.json'
        ])
        expect(output?.slice(0, 2)).toEqual(inputs)
        expect(output?.[2]).toMatchObject({
          type: 'image',
          reportBundleId: 'b',
          fileName: 'image.png'
        })
        expect(warn).toHaveBeenCalledOnce()
      }
    )
  })
})
