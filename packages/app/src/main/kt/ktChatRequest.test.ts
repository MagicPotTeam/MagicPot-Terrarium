import { describe, expect, it } from 'vitest'
import type { ChatAttachment, ChatMessage, LLMChatReq } from '@shared/api/svcLLMProxy'
import type { LLMAPIProfile } from '@shared/config/config'
import { chatCompletionsEndpoint } from '@shared/llm/clients'
import { cliFromProfile } from '@shared/llm'
import { parseKtUserKeys, prepareKtChatRequest } from './ktChatRequest'

const baseProfile = (overrides: Partial<LLMAPIProfile> = {}): LLMAPIProfile => ({
  id: 'profile-1',
  model_name: 'gpt-4o-mini',
  base_url: 'https://proxy.example/v1',
  api_key: 'sk-test-secret',
  ...overrides
})

const baseReq = (overrides: Partial<LLMChatReq> = {}): LLMChatReq => ({
  conversationId: 'conv-1',
  messages: [{ role: 'user', content: 'hello' }],
  ...overrides
})

const imageAttachment = (url: string, fileName?: string): ChatAttachment => ({
  type: 'image',
  url,
  ...(fileName === undefined ? {} : { fileName })
})

const fileAttachment = (
  fileName?: string,
  type: ChatAttachment['type'] = 'file'
): ChatAttachment => ({
  type,
  url: 'https://files.example/report.pdf',
  ...(fileName === undefined ? {} : { fileName })
})

const userMessage = (content: string, attachments?: ChatAttachment[]): ChatMessage => ({
  role: 'user',
  content,
  ...(attachments === undefined ? {} : { attachments })
})

const rejectionMessage = (fn: () => unknown): string => {
  try {
    fn()
  } catch (error) {
    if (error instanceof Error) return error.message
    return String(error)
  }
  throw new Error('expected function to throw')
}

describe('parseKtUserKeys', () => {
  it('accepts null entries before the last key and returns a fresh array', () => {
    const input: unknown[] = ['first-key', null, 'x'.repeat(256)]
    const parsed = parseKtUserKeys(input)
    expect(parsed).toEqual(['first-key', null, 'x'.repeat(256)])
    expect(parsed).not.toBe(input)
    input[0] = 'changed'
    expect(parsed[0]).toBe('first-key')

    const max = new Array(10000).fill(null)
    max[9999] = 'last-key'
    const maxParsed = parseKtUserKeys(max)
    expect(maxParsed).toHaveLength(10000)
    expect(maxParsed[0]).toBeNull()
    expect(maxParsed[9999]).toBe('last-key')
  })

  it('rejects malformed arrays, entries, and a null last entry', () => {
    const badValues: unknown[] = [
      undefined,
      null,
      'key',
      {},
      [],
      [''],
      [123],
      [{}],
      ['x'.repeat(257)],
      [null],
      ['ok', null],
      new Array(10001).fill('k')
    ]
    for (const value of badValues) {
      const message = rejectionMessage(() => parseKtUserKeys(value))
      expect(message).toContain('userKeys')
      expect(message).not.toContain('x'.repeat(257))
    }
    expect(rejectionMessage(() => parseKtUserKeys(['ok', null]))).toBe(
      'The last userKeys entry cannot be null.'
    )
  })
})

describe('prepareKtChatRequest model and endpoint', () => {
  it('returns only content, model, and contextTokens with the existing chat-completions endpoint', () => {
    const prepared = prepareKtChatRequest({
      req: baseReq(),
      profile: baseProfile({
        base_url: '  https://proxy.example/v1/chat/completions/  ',
        api_key: 'sk-real',
        model_name: 'custom-model'
      }),
      missed: 0
    })
    expect(Object.keys(prepared).sort()).toEqual(['content', 'contextTokens', 'model'])
    expect(prepared.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(prepared.model).toEqual({
      endpoint: 'https://proxy.example/v1/chat/completions',
      apiKey: 'sk-real',
      model: 'custom-model'
    })
    expect(prepared.contextTokens).toBe(128000)
  })

  it('keeps the same endpoint behavior for trailing slashes and full paths', () => {
    const baseUrls = [
      'https://proxy.example/v1',
      'https://proxy.example/v1/',
      'https://proxy.example/v1/chat/completions',
      'https://proxy.example/v1/chat/completions/',
      'https://proxy.example/v1/messages'
    ]
    for (const baseUrl of baseUrls) {
      const prepared = prepareKtChatRequest({
        req: baseReq(),
        profile: baseProfile({ base_url: baseUrl, model_name: 'gpt-4o-mini' }),
        missed: 0
      })
      expect(prepared.model.endpoint).toBe(chatCompletionsEndpoint(baseUrl))
    }
    expect(
      prepareKtChatRequest({
        req: baseReq(),
        profile: baseProfile({ base_url: 'https://proxy.example/v1/chat/completions/' }),
        missed: 0
      }).model.endpoint
    ).toBe('https://proxy.example/v1/chat/completions')
  })

  it('passes validateProviderBaseUrl errors through unchanged', () => {
    const cases = [
      {
        base_url: 'http://api.example.com/v1',
        message: 'Public provider endpoints must use HTTPS.'
      },
      {
        base_url: 'https://proxy.example/v1?a=1',
        message: 'Provider endpoint must not contain a query or fragment.'
      },
      {
        base_url: 'https://u:p@proxy.example/v1',
        message: 'Provider endpoint must not contain embedded credentials.'
      },
      {
        base_url: 'proxy.example/v1',
        message: 'Provider endpoint must be an absolute HTTP(S) URL.'
      },
      { base_url: 'ftp://proxy.example/v1', message: 'Provider endpoint must use HTTP or HTTPS.' },
      { base_url: '   ', message: 'Provider endpoint must be a non-empty URL.' }
    ]
    for (const item of cases) {
      expect(
        rejectionMessage(() =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ base_url: item.base_url }),
            missed: 0
          })
        )
      ).toBe(item.message)
    }
    expect(() =>
      prepareKtChatRequest({
        req: baseReq(),
        profile: baseProfile({ base_url: 'http://127.0.0.1:1234/v1/chat/completions' }),
        missed: 0
      })
    ).not.toThrow()
    expect(() =>
      prepareKtChatRequest({
        req: baseReq(),
        profile: baseProfile({ base_url: 'http://192.168.1.9:1234/v1/chat/completions' }),
        missed: 0
      })
    ).not.toThrow()
  })

  it('rejects opencode Zen and allows a local OpenAI-compatible profile without an API key', () => {
    expect(
      rejectionMessage(() =>
        prepareKtChatRequest({
          req: baseReq(),
          profile: baseProfile({ base_url: 'https://opencode.ai/zen/v1', model_name: 'gpt-5' }),
          missed: 0
        })
      )
    ).toBe('opencode Zen models are not supported with KohakuTerrarium.')
    const local = prepareKtChatRequest({
      req: baseReq(),
      profile: baseProfile({
        api_key: '',
        base_url: 'http://127.0.0.1:1234/v1/chat/completions'
      }),
      missed: 0
    })
    expect(local.model).toEqual({
      endpoint: 'http://127.0.0.1:1234/v1/chat/completions',
      apiKey: '',
      model: 'gpt-4o-mini'
    })
  })

  it('uses context_window_tokens only when it is a positive integer', () => {
    for (const value of [200000, 1, 128001]) {
      expect(
        prepareKtChatRequest({
          req: baseReq(),
          profile: baseProfile({ context_window_tokens: value }),
          missed: 0
        }).contextTokens
      ).toBe(value)
    }
    for (const value of [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        prepareKtChatRequest({
          req: baseReq(),
          profile: baseProfile({ context_window_tokens: value }),
          missed: 0
        }).contextTokens
      ).toBe(128000)
    }
  })

  it('rejects API OpenAI default Responses but allows an explicit chat-completions configuration', () => {
    const defaultOfficial = rejectionMessage(() =>
      prepareKtChatRequest({
        req: baseReq(),
        profile: baseProfile({ base_url: 'https://api.openai.com/v1' }),
        missed: 0
      })
    )
    expect(defaultOfficial).toBe(
      'The selected model profile does not use the Chat Completions API.'
    )
    const explicit = prepareKtChatRequest({
      req: baseReq(),
      profile: baseProfile({
        base_url: 'https://api.openai.com/v1',
        api_mode: 'chat-completions'
      }),
      missed: 0
    })
    expect(explicit.model.endpoint).toBe('https://api.openai.com/v1')
    const requestOverride = prepareKtChatRequest({
      req: baseReq({ apiMode: 'chat-completions' }),
      profile: baseProfile({ base_url: 'https://api.openai.com/v1' }),
      missed: 0
    })
    expect(requestOverride.model.endpoint).toBe('https://api.openai.com/v1')
  })

  it('uses each distinct unsupported reason for model, flags, messages, and attachments', () => {
    const cases: Array<{ message: string; run: () => unknown }> = [
      {
        message: 'KohakuTerrarium supports only API-key authentication.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ auth_mode: 'codex_oauth' }),
            missed: 0
          })
      },
      {
        message: 'Provider endpoint must be a non-empty URL.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ base_url: '   ' }),
            missed: 0
          })
      },
      {
        message: 'The selected model profile is missing a model name.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ model_name: '' }),
            missed: 0
          })
      },
      {
        message: 'The selected model profile is missing an API key.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ api_key: '' }),
            missed: 0
          })
      },
      {
        message: 'The selected model profile is not OpenAI-compatible.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ provider: 'gemini' }),
            missed: 0
          })
      },
      {
        message: 'opencode Zen models are not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ base_url: 'https://opencode.ai/zen/v1', model_name: 'glm-4.6' }),
            missed: 0
          })
      },
      {
        message: 'The selected model profile does not use the Chat Completions API.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ api_mode: 'responses' }),
            missed: 0
          })
      },
      {
        message: 'The selected model profile does not use the Chat Completions API.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ call_type: 'cliproxyapi' }),
            missed: 0
          })
      },
      {
        message: 'Editing messages is not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ isEdit: true }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Regenerating messages is not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ isRegenerate: true }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'The last message must be a user message.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ messages: [{ role: 'assistant', content: 'hi' }] }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'The last user message has no text or images.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ messages: [userMessage('')] }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Only image attachments are supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({
              messages: [userMessage('see attached', [fileAttachment('report.pdf')])]
            }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Image attachments must use a data:image/ URL.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({
              messages: [
                userMessage('see attached', [imageAttachment('https://files.example/a.png')])
              ]
            }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Structured output is not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ structuredOutput: { name: 'result', schema: {} } }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Goal progress is not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ goalProgressToken: 'token' }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Team member requests are not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ teamMember: { scope: 's', thread: 't', lead: 'l', member: 'm' } }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Thread event requests are not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ threadEventOrigin: 'trigger_fire' }),
            profile: baseProfile(),
            missed: 0
          })
      },
      {
        message: 'Thread image review is not supported with KohakuTerrarium.',
        run: () =>
          prepareKtChatRequest({
            req: baseReq({ threadImageReview: 'last-output' }),
            profile: baseProfile(),
            missed: 0
          })
      }
    ]
    const messages = cases.map((item) => rejectionMessage(item.run))
    expect(messages).toEqual(cases.map((item) => item.message))
    expect(new Set(messages).size).toBeGreaterThanOrEqual(15)
  })

  it('checks auth_mode the same way existing profile routing does', () => {
    for (const auth of ['api_key', undefined]) {
      expect(() =>
        prepareKtChatRequest({
          req: baseReq(),
          profile: baseProfile({ auth_mode: auth }),
          missed: 0
        })
      ).not.toThrow()
    }
    for (const auth of ['codex_oauth', 'chatgpt', 'other']) {
      expect(
        rejectionMessage(() =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile({ auth_mode: auth }),
            missed: 0
          })
        )
      ).toBe('KohakuTerrarium supports only API-key authentication.')
    }
  })
})

describe('prepareKtChatRequest content and missed window', () => {
  it('returns full content for missed 0, 1, and all user messages', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'system' },
      userMessage('first   \n', [
        imageAttachment('data:image/png;base64,ONE'),
        fileAttachment('report.pdf'),
        imageAttachment('https://remote.example/img.png', 'remote.png')
      ]),
      { role: 'assistant', content: 'assistant' },
      userMessage('second', [fileAttachment(undefined, 'file')]),
      userMessage('last', [imageAttachment('data:image/jpeg;base64,TWO')])
    ]
    const lastOnly = prepareKtChatRequest({
      req: baseReq({ messages }),
      profile: baseProfile(),
      missed: 0
    })
    expect(lastOnly.content).toEqual([
      { type: 'text', text: 'last' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,TWO' } }
    ])

    const previousAndLast = prepareKtChatRequest({
      req: baseReq({ messages }),
      profile: baseProfile(),
      missed: 1
    })
    expect(previousAndLast.content).toEqual([
      { type: 'text', text: 'second' },
      { type: 'text', text: '[Attachment not included: file]' },
      { type: 'text', text: 'last' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,TWO' } }
    ])

    const allMessages = prepareKtChatRequest({
      req: baseReq({ messages }),
      profile: baseProfile(),
      missed: 2
    })
    expect(allMessages.content).toEqual([
      { type: 'text', text: 'first   \n' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,ONE' } },
      { type: 'text', text: '[Attachment not included: report.pdf]' },
      { type: 'text', text: '[Attachment not included: remote.png]' },
      { type: 'text', text: 'second' },
      { type: 'text', text: '[Attachment not included: file]' },
      { type: 'text', text: 'last' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,TWO' } }
    ])
  })

  it('does not add an empty text block for an image-only last message at any missed count', () => {
    const messages = [
      userMessage('first'),
      userMessage('', [imageAttachment('data:image/png;base64,IMG')])
    ]
    expect(
      prepareKtChatRequest({
        req: baseReq({ messages }),
        profile: baseProfile(),
        missed: 0
      }).content
    ).toEqual([{ type: 'image_url', image_url: { url: 'data:image/png;base64,IMG' } }])
    expect(
      prepareKtChatRequest({
        req: baseReq({ messages }),
        profile: baseProfile(),
        missed: 1
      }).content
    ).toEqual([
      { type: 'text', text: 'first' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG' } }
    ])
  })

  it('accepts exactly enough user messages and throws when one message is missing', () => {
    const twoMessages = [userMessage('one'), userMessage('two')]
    expect(
      prepareKtChatRequest({
        req: baseReq({ messages: twoMessages }),
        profile: baseProfile(),
        missed: 1
      }).content
    ).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' }
    ])
    expect(
      rejectionMessage(() =>
        prepareKtChatRequest({
          req: baseReq({ messages: twoMessages }),
          profile: baseProfile(),
          missed: 2
        })
      )
    ).toBe('The request does not include enough user messages for the requested missed count.')
    expect(
      rejectionMessage(() =>
        prepareKtChatRequest({
          req: baseReq({ messages: [userMessage('only')] }),
          profile: baseProfile(),
          missed: 1
        })
      )
    ).toBe('The request does not include enough user messages for the requested missed count.')
  })

  it('rejects a missed value that is not a non-negative integer', () => {
    for (const missed of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        rejectionMessage(() =>
          prepareKtChatRequest({
            req: baseReq(),
            profile: baseProfile(),
            missed
          })
        )
      ).toBe('missed must be a non-negative integer.')
    }
  })

  it('rejects the same PDF when it is in the last user message', () => {
    const message = rejectionMessage(() =>
      prepareKtChatRequest({
        req: baseReq({
          messages: [userMessage('look', [fileAttachment('report.pdf')])]
        }),
        profile: baseProfile(),
        missed: 0
      })
    )
    expect(message).toBe('Only image attachments are supported with KohakuTerrarium.')
  })

  it('rejects non-data image URLs and other unsupported attachment types in the last message', () => {
    for (const attachment of [
      imageAttachment('http://example.com/a.png'),
      imageAttachment('data:text/plain;base64,TEXT'),
      fileAttachment('a.bin', 'video'),
      fileAttachment('b.obj', 'model3d'),
      fileAttachment('c.pdf', 'file')
    ]) {
      const message = rejectionMessage(() =>
        prepareKtChatRequest({
          req: baseReq({ messages: [userMessage('text', [attachment])] }),
          profile: baseProfile(),
          missed: 0
        })
      )
      expect(
        message === 'Only image attachments are supported with KohakuTerrarium.' ||
          message === 'Image attachments must use a data:image/ URL.'
      ).toBe(true)
    }
  })

  it('does not share mutable arrays or objects with the request, profile, or another call', () => {
    const attachment = imageAttachment('data:image/png;base64,ORIGINAL')
    const message = userMessage('original text', [attachment])
    const req = baseReq({ messages: [message] })
    const profile = baseProfile()
    const prepared = prepareKtChatRequest({ req, profile, missed: 0 })

    message.content = 'changed text'
    attachment.url = 'data:image/png;base64,CHANGED'
    profile.base_url = 'https://changed.example/v1'
    profile.model_name = 'changed-model'
    profile.api_key = 'changed-key'

    expect(prepared.model).toEqual({
      endpoint: 'https://proxy.example/v1',
      apiKey: 'sk-test-secret',
      model: 'gpt-4o-mini'
    })
    expect(prepared.content).toEqual([
      { type: 'text', text: 'original text' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,ORIGINAL' } }
    ])
    const firstBlock = prepared.content[0]
    if (firstBlock !== undefined && firstBlock.type === 'text') firstBlock.text = 'mutated'
    expect(prepared.content[1]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,ORIGINAL' }
    })
    const other = prepareKtChatRequest({ req, profile, missed: 0 })
    expect(other.content).not.toBe(prepared.content)
  })

  it('keeps secrets and image data out of error messages', () => {
    const secret = 'sk-super-secret-value'
    const imageData = 'data:image/png;base64,SECRETIMAGE'
    const attachmentMessage = rejectionMessage(() =>
      prepareKtChatRequest({
        req: baseReq({
          messages: [
            userMessage('x', [
              imageAttachment(`https://example.invalid/${imageData}`),
              fileAttachment('x')
            ])
          ]
        }),
        profile: baseProfile({ api_key: secret }),
        missed: 0
      })
    )
    expect(attachmentMessage).not.toContain(secret)
    expect(attachmentMessage).not.toContain(imageData)
    const modelMessage = rejectionMessage(() =>
      prepareKtChatRequest({
        req: baseReq(),
        profile: baseProfile({ api_key: secret, model_name: '' }),
        missed: 0
      })
    )
    expect(modelMessage).not.toContain(secret)
  })
})

describe('prepareKtChatRequest vs cliFromProfile', () => {
  it('matches the existing client address, model, and authorization for at least 12 profiles', async () => {
    const profiles: Array<{ name: string; overrides: Partial<LLMAPIProfile>; ktAccepts: boolean }> =
      [
        { name: 'full address', overrides: {}, ktAccepts: true },
        {
          name: 'trailing slash',
          overrides: { base_url: 'https://api.example.com/v1/chat/completions/' },
          ktAccepts: true
        },
        {
          name: 'only /v1',
          overrides: { base_url: 'https://api.example.com/v1' },
          ktAccepts: true
        },
        {
          name: 'spaces around',
          overrides: { base_url: '  https://api.example.com/v1/chat/completions ' },
          ktAccepts: true
        },
        {
          name: 'local http',
          overrides: { base_url: 'http://127.0.0.1:1234/v1/chat/completions' },
          ktAccepts: true
        },
        {
          name: 'lan http',
          overrides: { base_url: 'http://192.168.1.9:1234/v1/chat/completions' },
          ktAccepts: true
        },
        {
          name: 'official forced chat',
          overrides: {
            base_url: 'https://api.openai.com/v1/chat/completions',
            api_mode: 'chat-completions'
          },
          ktAccepts: true
        },
        {
          name: 'no key local',
          overrides: {
            api_key: '',
            base_url: 'http://127.0.0.1:1234/v1/chat/completions'
          },
          ktAccepts: true
        },
        {
          name: 'spaces in model',
          overrides: { model_name: ' some-model ' },
          ktAccepts: true
        },
        {
          name: 'spaces in key',
          overrides: { api_key: ' KEY-1 ' },
          ktAccepts: true
        },
        {
          name: 'public http',
          overrides: { base_url: 'http://api.example.com/v1/chat/completions' },
          ktAccepts: false
        },
        {
          name: 'query',
          overrides: { base_url: 'https://api.example.com/v1/chat/completions?a=1' },
          ktAccepts: false
        },
        {
          name: 'credentials',
          overrides: { base_url: 'https://u:p@api.example.com/v1/chat/completions' },
          ktAccepts: false
        },
        { name: 'not a url', overrides: { base_url: 'api.example.com/v1' }, ktAccepts: false },
        { name: 'ftp', overrides: { base_url: 'ftp://api.example.com/v1' }, ktAccepts: false },
        {
          name: 'official',
          overrides: { base_url: 'https://api.openai.com/v1' },
          ktAccepts: false
        },
        { name: 'responses', overrides: { api_mode: 'responses' }, ktAccepts: false },
        { name: 'images', overrides: { api_mode: 'images' }, ktAccepts: false },
        { name: 'image model', overrides: { model_name: 'gpt-image-1' }, ktAccepts: false },
        { name: 'image use', overrides: { model_use: 'image' }, ktAccepts: false },
        { name: 'cliproxyapi', overrides: { call_type: 'cliproxyapi' }, ktAccepts: false },
        { name: 'codex', overrides: { call_type: 'codex' }, ktAccepts: false },
        { name: 'codex oauth', overrides: { auth_mode: 'codex_oauth' }, ktAccepts: false },
        { name: 'no key public', overrides: { api_key: '' }, ktAccepts: false },
        {
          name: 'ollama',
          overrides: { base_url: 'http://127.0.0.1:11434' },
          ktAccepts: false
        },
        {
          name: 'claude',
          overrides: { base_url: 'https://api.anthropic.com/v1/messages' },
          ktAccepts: false
        },
        {
          name: 'gemini',
          overrides: { base_url: 'https://generativelanguage.googleapis.com/v1beta' },
          ktAccepts: false
        },
        {
          name: 'zen glm',
          overrides: { base_url: 'https://opencode.ai/zen/v1', model_name: 'glm-4.6' },
          ktAccepts: false
        },
        {
          name: 'zen gpt',
          overrides: { base_url: 'https://opencode.ai/zen/v1', model_name: 'gpt-5' },
          ktAccepts: false
        }
      ]

    const modelFromBody = (body: BodyInit | null | undefined): string => {
      if (typeof body !== 'string') return ''
      try {
        const parsed: unknown = JSON.parse(body)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
        const descriptor = Object.getOwnPropertyDescriptor(parsed, 'model')
        return descriptor !== undefined && typeof descriptor.value === 'string'
          ? descriptor.value
          : ''
      } catch {
        return ''
      }
    }

    const authorizationFromHeaders = (headers: HeadersInit | undefined): string | null => {
      if (headers === undefined) return null
      if (headers instanceof Headers) return headers.get('authorization')
      if (Array.isArray(headers)) {
        for (const entry of headers) {
          if (entry.length >= 2 && entry[0].toLowerCase() === 'authorization') return entry[1]
        }
        return null
      }
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() !== 'authorization') continue
        const descriptor = Object.getOwnPropertyDescriptor(headers, key)
        return descriptor !== undefined && typeof descriptor.value === 'string'
          ? descriptor.value
          : null
      }
      return null
    }

    for (const item of profiles) {
      const profile = baseProfile({
        model_name: 'some-model',
        base_url: 'https://api.example.com/v1/chat/completions',
        api_key: 'KEY-1',
        ...item.overrides
      })
      const seenRequests: Array<{ url: string; model: string; authorization: string | null }> = []
      const fetchImpl: typeof fetch = async (input, init) => {
        if (seenRequests.length === 0) {
          seenRequests.push({
            url: String(input),
            model: modelFromBody(init?.body),
            authorization: authorizationFromHeaders(init?.headers)
          })
        }
        return new Response('{"error":{"message":"stop","code":"x"}}', {
          status: 400,
          headers: { 'content-type': 'application/json' }
        })
      }

      let clientRefused = false
      try {
        const cli = cliFromProfile(profile, { fetchImpl })
        if (cli === undefined) {
          clientRefused = true
        } else {
          try {
            await cli.chat({ messages: [{ role: 'user', content: 'hi' }] })
          } catch {
            /* the fake upstream always returns 400 */
          }
        }
      } catch {
        clientRefused = true
      }
      const seen = seenRequests[0]
      if (seen === undefined) clientRefused = true

      let prepared: ReturnType<typeof prepareKtChatRequest> | undefined
      try {
        prepared = prepareKtChatRequest({ req: baseReq(), profile, missed: 0 })
      } catch {
        prepared = undefined
      }

      if (clientRefused) {
        expect(prepared, `${item.name}: client refused but KT accepted`).toBeUndefined()
      }
      expect(prepared !== undefined, `${item.name}: ktAccepts expectation`).toBe(item.ktAccepts)
      if (prepared !== undefined) {
        const request = seenRequests[0]
        if (request === undefined) throw new Error(`${item.name}: client did not send a request`)
        expect(prepared.model.endpoint, `${item.name}: endpoint`).toBe(request.url)
        expect(prepared.model.model, `${item.name}: model`).toBe(request.model)
        const expectedAuth = prepared.model.apiKey === '' ? null : `Bearer ${prepared.model.apiKey}`
        expect(request.authorization, `${item.name}: authorization`).toBe(expectedAuth)
      }
    }
    expect(profiles.length).toBeGreaterThanOrEqual(12)
  })
})
