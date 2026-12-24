import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zh from '@shared/locales/zh-CN/renderer.json'
import {
  DEFAULT_CONFIG,
  type Config,
  type CustomSkill,
  type LLMAPIProfile
} from '@shared/config/config'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import type { LLMChatReq, LLMChatStreamResp } from '@shared/api/svcLLMProxy'
import type { ChatAttachment, ChatMessage } from '@shared/llm/types'
import ChatPage from './ChatPage'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'

type FixtureSession = {
  id: string
  title: string
  profileId: string
  createdAt: number
  messages: ChatMessage[]
  skillId?: string
  teamLeadId?: string
  sessionUrl?: string
  sessionProfileId?: string
  draft?: {
    inputValue: string
    pendingAttachments: ChatAttachment[]
    updatedAt: number
    queuedSends?: Array<{ content: string }>
  }
}

type FixtureStream = {
  request: LLMChatReq
  send: (chunk: LLMChatStreamResp) => void
  resolve: () => void
  reject: (error: Error) => void
}

const h = vi.hoisted(() => {
  const config: { value: Config | null } = { value: null }
  const sessions: { value: FixtureSession[] } = { value: [] }
  const api: { value: unknown } = { value: null }
  const streams: FixtureStream[] = []
  return {
    config,
    sessions,
    api,
    streams,
    shortenContext: { value: false },
    renderCount: { value: 0 },
    serviceCalls: [] as string[],
    notify: vi.fn(),
    navigate: vi.fn(),
    update: vi.fn(),
    configUtils: {},
    profiles: [
      {
        id: 'fixture-profile',
        model_name: 'fixture-model',
        model_use: 'chat',
        context_window_tokens: 128000,
        context_budget_tokens: undefined as number | undefined
      }
    ]
  }
})

vi.mock('react-i18next', () => {
  const lookup = (node: unknown, part: string): unknown =>
    node && typeof node === 'object'
      ? Object.entries(node).find(([name]) => name === part)?.[1]
      : undefined
  const t = (key: string, options?: Record<string, unknown>) => {
    const text = key.split('.').reduce<unknown>(lookup, zh)
    const fallback = options?.defaultValue
    const template = typeof text === 'string' ? text : typeof fallback === 'string' ? fallback : key
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(options?.[name] ?? '')
    )
  }
  const i18n = { language: 'zh-CN', resolvedLanguage: 'zh-CN' }
  return { useTranslation: () => ({ i18n, t }) }
})
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => h.navigate
}))
vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: h.config.value,
    isReady: true,
    buildEnv: DEFAULT_BUILD_ENV,
    configUtils: h.configUtils,
    updateConfig: h.update
  })
}))
vi.mock('@renderer/hooks/useRuntimeMcpStatus', () => ({
  useRuntimeMcpStatus: () => ({ runtimeMcpStatus: null })
}))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: h.notify,
    notifyError: h.notify,
    notifyWarning: h.notify,
    notifyInfo: h.notify
  })
}))
vi.mock('@renderer/utils/windowUtils', () => ({ api: () => h.api.value }))
vi.mock('./hooks/useChatProfiles', () => {
  // One stable empty array: the page memoizes on this reference, as the real hook does.
  const noRemoteProfiles: LLMAPIProfile[] = []
  return {
    useChatProfiles: () => {
      // A profile-selection loop would re-render the page forever; fail fast instead of
      // hanging the worker, so the offending test fails in seconds, not on a timeout.
      h.renderCount.value += 1
      if (h.renderCount.value > 500) {
        throw new Error(
          `ChatPage re-rendered ${h.renderCount.value} times: selection loop detected (useChatProfiles)`
        )
      }
      return { availableProfiles: h.profiles, remoteProfiles: noRemoteProfiles }
    }
  }
})
// The real projection, except when a test asks for a history shorter than the conversation.
vi.mock('./chatTaggingExecutionUtils', async (original) => {
  const actual = await original<typeof import('./chatTaggingExecutionUtils')>()
  return {
    ...actual,
    resolveSkillExecutionContext: (
      options: Parameters<typeof actual.resolveSkillExecutionContext>[0]
    ) => {
      const context = actual.resolveSkillExecutionContext(options)
      return h.shortenContext.value ? { ...context, historyMessages: [] } : context
    }
  }
})
vi.mock('./chatStorage', async (original) => {
  const actual = await original<typeof import('./chatStorage')>()
  return {
    ...actual,
    compareAndUpdateSessionInDB: vi.fn(async () => null),
    loadAllSessions: vi.fn(async () => structuredClone(h.sessions.value)),
    loadSessionFromDB: vi.fn(async (id: string) =>
      structuredClone(h.sessions.value.find((session) => session.id === id) ?? null)
    ),
    saveSessionToDB: vi.fn(async (session: FixtureSession) => {
      const index = h.sessions.value.findIndex((item) => item.id === session.id)
      if (index >= 0) h.sessions.value[index] = structuredClone(session)
      else h.sessions.value = [...h.sessions.value, structuredClone(session)]
    }),
    saveAllSessions: vi.fn(async () => undefined),
    migrateFromLocalStorage: vi.fn(async () => null),
    debouncedSaveSessions: vi.fn(),
    cancelDebouncedSessionSave: vi.fn(),
    hasSessionDeleteTombstone: vi.fn(() => false),
    readSessionDeleteTombstones: vi.fn(() => []),
    readSessionDraftBackup: vi.fn(),
    writeSessionDraftBackup: vi.fn(),
    deleteSessionDraftBackup: vi.fn()
  }
})
vi.mock('./components/ChatComposer', () => ({
  default: (props: {
    composerInputRef?: React.Ref<HTMLInputElement>
    inputValue: string
    onInputChange: (value: string) => void
    onSend: () => void
    onStopGenerating?: () => void
    inputSyncKey?: string | number
    pendingAttachments?: unknown[]
  }) => (
    <>
      <output data-testid="composer" data-sync-key={props.inputSyncKey}>
        {props.pendingAttachments?.length ?? 0}
      </output>
      <input
        ref={props.composerInputRef}
        data-testid="input"
        value={props.inputValue}
        onChange={(event) => props.onInputChange(event.target.value)}
      />
      <button onClick={props.onSend}>send fixture</button>
      <button onClick={props.onStopGenerating}>stop fixture</button>
    </>
  )
}))
vi.mock('./components/ChatMessageList', () => ({
  default: (props: {
    currentSession?: FixtureSession
    onSendEditedMessage: (
      content: string,
      attachments: undefined,
      hiddenContext: undefined,
      baseMessages: ChatMessage[]
    ) => void
    tail?: React.ReactNode
  }) => (
    <div>
      <pre data-testid="session">{props.currentSession?.id}</pre>
      <button onClick={() => props.onSendEditedMessage('edited', undefined, undefined, [])}>
        edit fixture
      </button>
      <div>{props.tail}</div>
    </div>
  )
}))
vi.mock('./components/SessionSidebar', () => ({ default: () => null }))
vi.mock('./components/SessionHistoryDialog', () => ({ default: () => null }))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))

const SCOPE = 'kt-send-fixture'
const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: SCOPE,
  threadId: 'pane'
} as const
const anyResult = {
  jobs: [],
  messages: [],
  entries: [],
  notes: [],
  skills: [],
  staleDisabledIds: [],
  documentToken: 'fixture-token',
  revision: 0
}

const chat = vi.fn(async () => anyResult)
const chatStream = vi.fn(
  (request: LLMChatReq, response: { onData: (chunk: LLMChatStreamResp) => void }) =>
    new Promise<void>((resolve, reject) => {
      h.streams.push({ request, send: response.onData, resolve, reject })
    })
)
/** Every service method answers with an empty result, apart from the two chat transports. */
const services = () => {
  const fallback = vi.fn(async () => anyResult)
  const named = new Map<string, unknown>([
    ['svcLLMProxy.chat', chat],
    ['svcLLMProxy.chatStream', chatStream]
  ])
  const record = (key: string): void => {
    h.serviceCalls.push(key)
  }
  return new Proxy(
    {},
    {
      get: (_target, service) =>
        service === 'then'
          ? undefined
          : new Proxy(
              {},
              {
                get: (_service, method) => {
                  if (method === 'then') return undefined
                  const key = `${String(service)}.${String(method)}`
                  const known = named.get(key)
                  if (known === undefined) {
                    const wrapped = () => {
                      record(key)
                      return fallback()
                    }
                    return wrapped
                  }
                  return known
                }
              }
            )
    }
  )
}

const picture = (name: string): ChatAttachment => ({
  type: 'image',
  url: `data:image/png;base64,${btoa(name)}`,
  fileName: `${name}.png`
})
const agentSkill: CustomSkill = {
  id: 'agent-skill',
  type: 'agent',
  category: 'fixture',
  skillName: 'Fixture agent',
  prompt: 'Reply.',
  apiAddress: 'http://127.0.0.1:9/agent',
  apiKey: ''
}
const chatSkill: CustomSkill = {
  id: 'chat-skill',
  type: 'normal',
  category: 'fixture',
  skillName: 'Fixture skill',
  prompt: 'Answer briefly.'
}
const draftWith = (...pendingAttachments: ChatAttachment[]) => ({
  inputValue: '',
  pendingAttachments,
  updatedAt: Date.now()
})
const keptTurn = (id: string, index: number, text = `question ${index}`): ChatMessage[] => [
  { role: 'user', content: text, ktUserKey: `${id}:key-${index}` },
  { role: 'assistant', content: `answer ${index}`, ktReply: true }
]
const oldMessages: ChatMessage[] = [
  { role: 'user', content: 'First question' },
  { role: 'assistant', content: 'First answer' }
]
const longTurns = (id: string) =>
  Array.from({ length: 6 }, (_item, index) =>
    keptTurn(id, index, `question ${index} ${'long words '.repeat(200)}`)
  ).flat()

const stored = (id = 'lead') => {
  const session = h.sessions.value.find((item) => item.id === id)
  if (!session) throw new Error(`no session ${id}`)
  return session
}
const stream = (index: number) => {
  const found = h.streams[index]
  if (!found) throw new Error(`no stream ${index}`)
  return found
}
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const streamsReach = async (count: number) => {
  await waitFor(() => expect(h.streams).toHaveLength(count))
}
const answer = async (
  index: number,
  extra: {
    fullContent?: string
    metadata?: Record<string, unknown>
    usage?: Record<string, unknown>
  } = {}
) => {
  await act(async () => {
    const chunk: LLMChatStreamResp & { usage?: Record<string, unknown> } = {
      type: 'done',
      delta: '',
      done: true,
      fullContent: 'fixture answer',
      finishReason: 'stop',
      ...extra
    }
    stream(index).send(chunk)
    stream(index).resolve()
  })
  await settle()
}
const lastStored = (id = 'lead') => stored(id).messages.at(-1)

const page = () => (
  <MemoryRouter>
    <ThemeProvider theme={createTheme()}>
      <ChatPage compact storageScope={SCOPE} route={route} />
    </ThemeProvider>
  </MemoryRouter>
)
const renderPage = async (id = 'lead') => {
  const view = render(page())
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent(id))
  await settle()
  return view
}
const type = (text: string) => {
  fireEvent.change(screen.getByTestId('input'), { target: { value: text } })
}
const send = (text: string) => {
  type(text)
  fireEvent.click(screen.getByRole('button', { name: 'send fixture' }))
}
/** The page commits typed text to its state after a short delay, so read it once it has settled. */
const inputShows = async (text: string) => {
  await waitFor(() => expect(screen.getByTestId('input')).toHaveValue(text))
}
const attachmentCount = () => screen.getByTestId('composer').textContent
/** The real composer keeps its own text and drops it only when this key changes. */
const syncKey = () => screen.getByTestId('composer').getAttribute('data-sync-key')
const switchTo = async (id: string) => {
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('chat:switchSession', { detail: { scope: SCOPE, sessionId: id } })
    )
  })
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent(id))
  await settle()
}
const use = (on: boolean) => {
  const config = h.config.value
  if (!config) throw new Error('no config')
  config.project_trace_config.enable_agent_kohakuterrarium = on
  return config
}
const refusalText = (reason: string) => {
  const entry = Object.entries(zh.chat).find(([name]) => name === `kt_refused_${reason}`)?.[1]
  if (typeof entry !== 'string') throw new Error(`no text for ${reason}`)
  return entry
}

const oldApi = Object.getOwnPropertyDescriptor(window, 'api')

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.clearAllMocks()
  h.streams.length = 0
  h.shortenContext.value = false
  h.renderCount.value = 0
  h.profiles[0] = {
    id: 'fixture-profile',
    model_name: 'fixture-model',
    model_use: 'chat',
    context_window_tokens: 128000,
    context_budget_tokens: undefined
  }
  h.profiles.length = 1
  h.serviceCalls.length = 0
  const config = structuredClone(DEFAULT_CONFIG)
  config.use_remote_llm = false
  config.llm_config.api_profiles = [
    {
      id: 'fixture-profile',
      model_name: 'fixture-model',
      model_use: 'chat',
      context_window_tokens: 128000,
      api_mode: 'chat-completions',
      base_url: 'http://127.0.0.1:9/v1/chat/completions',
      api_key: 'fixture-only'
    }
  ]
  h.config.value = config
  h.api.value = services()
  Object.defineProperty(window, 'api', { configurable: true, value: h.api.value })
  h.sessions.value = [
    { id: 'lead', title: 'Lead', profileId: 'fixture-profile', createdAt: 2, messages: [] },
    { id: 'other', title: 'Other', profileId: 'fixture-profile', createdAt: 1, messages: [] }
  ]
  localStorage.setItem(scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, SCOPE), 'lead')
})
afterEach(() => {
  cleanup()
  if (oldApi) Object.defineProperty(window, 'api', oldApi)
  else Reflect.deleteProperty(window, 'api')
  localStorage.clear()
  sessionStorage.clear()
})

describe('sending with KohakuTerrarium switched on', () => {
  it('sends the first message once, stores its key and marks the finished answer', async () => {
    use(true)
    await renderPage()
    send('hello there')
    await streamsReach(1)

    const { request } = stream(0)
    const keys = request.kohakuTerrarium?.userKeys ?? []
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatch(/^lead:.+/)
    const messages = stream(0).request.messages
    expect(messages).toHaveLength(1)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.content).toBe('hello there')
    expect(messages[0]?.attachments ?? undefined).toEqual([])
    expect('ktUserKey' in (messages[0] ?? {})).toBe(false)
    expect('ktReply' in (messages[0] ?? {})).toBe(false)
    expect(request.conversationId).toBe('lead')
    expect(request.imageHistoryPolicy).toBe('all')
    for (const absent of [
      'assistantPreset',
      'skillRuntime',
      'externalAgentSkill',
      'threadImageHistory',
      'threadImageReview'
    ])
      expect(request).not.toHaveProperty(absent)
    // Built without either, the payload still carries empty systemPrompt and sessionUrl keys.
    expect(request.systemPrompt ?? undefined).toBeUndefined()
    expect(request.sessionUrl ?? undefined).toBeUndefined()
    expect(screen.getByTestId('input')).toHaveValue('')

    await answer(0)
    await waitFor(() => expect(lastStored()?.content).toContain('fixture answer'))
    expect(lastStored()?.ktReply).toBe(true)
    expect(stored().messages[0]?.ktUserKey).toBe(keys[0])
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()
  })

  it('keeps the keys over a restart, drops the pictures it received and sends the new one', async () => {
    use(true)
    stored().draft = draftWith(picture('first'))
    const view = await renderPage()
    expect(attachmentCount()).toBe('1')
    send('one')
    await streamsReach(1)
    expect(stream(0).request.messages[0]?.attachments).toEqual([picture('first')])
    await answer(0)
    await waitFor(() => expect(lastStored()?.ktReply).toBe(true))

    view.unmount()
    await settle()
    stored().draft = draftWith(picture('second'))
    await renderPage()
    send('two')
    await streamsReach(2)

    const { request } = stream(1)
    expect(request.kohakuTerrarium?.userKeys).toEqual([
      stream(0).request.kohakuTerrarium?.userKeys[0],
      expect.stringMatching(/^lead:.+/)
    ])
    expect(request.kohakuTerrarium?.userKeys[1]).not.toBe(
      stream(0).request.kohakuTerrarium?.userKeys[0]
    )
    expect(request.messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(request.messages[0]?.attachments).toBeUndefined()
    expect(request.messages[1]?.attachments).toEqual([picture('second')])
  })

  it('carries the picture of a failed message again and never resends by itself', async () => {
    use(true)
    stored().draft = draftWith(picture('lost'))
    await renderPage()
    send('one')
    await streamsReach(1)
    await act(async () => {
      stream(0).reject(new Error('previous_response_id was not found'))
    })
    await waitFor(() => expect(lastStored()?.content).toContain('previous_response_id'))
    await settle()
    expect(lastStored()?.ktReply).toBeUndefined()
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()

    send('two')
    await streamsReach(2)
    expect(stream(1).request.kohakuTerrarium?.userKeys).toHaveLength(2)
    expect(stream(1).request.messages[0]?.attachments).toEqual([picture('lost')])
  })

  it('carries the picture of a stopped message again', async () => {
    use(true)
    stored().draft = draftWith(picture('stopped'))
    await renderPage()
    send('one')
    await streamsReach(1)
    fireEvent.click(screen.getByRole('button', { name: 'stop fixture' }))
    await waitFor(() => expect(lastStored()?.role).toBe('user'))
    await settle()

    send('two')
    await streamsReach(2)
    expect(stream(1).request.messages[0]?.attachments).toEqual([picture('stopped')])
    expect(stored().messages.some((message) => message.ktReply)).toBe(false)
  })

  it('sends several pictures in one request', async () => {
    use(true)
    stored().draft = draftWith(picture('a'), picture('b'), picture('c'))
    await renderPage()
    send('look at all of them')
    await streamsReach(1)
    expect(stream(0).request.messages).toHaveLength(1)
    expect(stream(0).request.messages[0]?.attachments).toEqual([
      picture('a'),
      picture('b'),
      picture('c')
    ])
    await answer(0)
    await waitFor(() => expect(lastStored()?.ktReply).toBe(true))
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()
  })

  it('neither compacts nor refuses a conversation far over the context budget', async () => {
    use(true)
    h.profiles[0].context_budget_tokens = 400
    stored().messages = longTurns('lead')
    await renderPage()
    send('and then?')
    await streamsReach(1)
    expect(stream(0).request.kohakuTerrarium?.userKeys).toHaveLength(7)
    expect(stream(0).request.messages).toHaveLength(7)
    await answer(0, { usage: { promptTokens: 1_000_000 } })
    await waitFor(() => expect(lastStored()?.ktReply).toBe(true))
    await settle()
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()
    // No compaction or summarization call was made: only the fixtures the page touches.
    const compactionCalls = h.serviceCalls.filter((call) =>
      /compact|summari[sz]e|context/i.test(call)
    )
    expect(compactionCalls).toEqual([])
  })

  it('takes the whole conversation even when the context projection is shorter', async () => {
    use(true)
    h.shortenContext.value = true
    stored().messages = [...keptTurn('lead', 0), ...keptTurn('lead', 1)]
    await renderPage()
    send('third')
    await streamsReach(1)
    expect(stream(0).request.kohakuTerrarium?.userKeys).toEqual([
      'lead:key-0',
      'lead:key-1',
      expect.stringMatching(/^lead:.+/)
    ])
    expect(stream(0).request.messages).toHaveLength(3)
  })

  it('sends a queued message without compacting it while another conversation is shown', async () => {
    use(true)
    h.profiles[0].context_budget_tokens = 400
    stored().messages = longTurns('lead')
    stored('other').messages = oldMessages
    await renderPage()
    send('first')
    await streamsReach(1)
    send('second')
    await settle()
    expect(h.streams).toHaveLength(1)
    await switchTo('other')

    await answer(0)
    await streamsReach(2)
    expect(stream(1).request.conversationId).toBe('lead')
    expect(stream(1).request.kohakuTerrarium?.userKeys).toHaveLength(8)
    await answer(1, { usage: { promptTokens: 1_000_000 } })
    await waitFor(() => expect(lastStored()?.ktReply).toBe(true))
    await settle()
    expect(chatStream).toHaveBeenCalledTimes(2)
    expect(chat).not.toHaveBeenCalled()
  })

  it('accepts a turn that only used tools', async () => {
    use(true)
    await renderPage()
    send('run it')
    await streamsReach(1)
    await answer(0, {
      fullContent: '',
      metadata: {
        toolHistory: [
          { runId: 'r', toolCallId: 'c', toolName: 'read', args: {}, status: 'completed' }
        ]
      }
    })
    await waitFor(() => expect(lastStored()?.ktReply).toBe(true))
    expect(lastStored()?.content).toBe('')
    expect(lastStored()?.toolHistory).toHaveLength(1)
    expect(h.notify).not.toHaveBeenCalled()
  })

  it.each<[string, string, () => void, string]>([
    ['the remote model is on', 'remote', () => void (use(true).use_remote_llm = true), 'keep me'],
    [
      'an external agent skill is selected',
      'skill',
      () => {
        use(true).llm_config.customSkills = [agentSkill]
        stored().skillId = agentSkill.id
      },
      'keep me'
    ],
    [
      'a chat skill is selected',
      'skill',
      () => {
        use(true).llm_config.customSkills = [chatSkill]
        stored().skillId = chatSkill.id
      },
      'keep me'
    ],
    [
      'the message is a direct tool command',
      'tool_command',
      () => void (stored().messages = oldMessages),
      '/tool echo {}'
    ],
    [
      'an attachment is not a picture',
      'attachment',
      () =>
        void (stored().draft = draftWith({
          type: 'file',
          url: 'data:text/plain;base64,aGk=',
          fileName: 'note.txt'
        })),
      'keep me'
    ],
    [
      'the conversation was held with the current Agent',
      'other_agent',
      () => void (stored().messages = oldMessages),
      'keep me'
    ]
  ])('refuses when %s and leaves everything as it was', async (_label, reason, arrange, text) => {
    use(true)
    arrange()
    const messages = structuredClone(stored().messages)
    await renderPage()
    const key = syncKey()
    const attachments = attachmentCount()
    send(text)
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(refusalText(reason)))
    await settle()
    await inputShows(text)
    expect(syncKey()).toBe(key)
    expect(attachmentCount()).toBe(attachments)
    expect(chatStream).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
    expect(stored().messages).toEqual(messages)
    expect(h.notify).toHaveBeenCalledTimes(1)
  })

  it('puts a refused first message of a new conversation into its composer', async () => {
    use(true)
    await renderPage()
    const file: ChatAttachment = {
      type: 'file',
      url: 'data:text/plain;base64,aGk=',
      fileName: 'note.txt'
    }
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('chat:newSession', {
          detail: { scope: SCOPE, initialMessage: 'keep me', initialAttachments: [file] }
        })
      )
    })
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(refusalText('attachment')))
    await inputShows('keep me')
    expect(attachmentCount()).toBe('1')
    const id = screen.getByTestId('session').textContent ?? ''
    expect(['lead', 'other']).not.toContain(id)
    expect(stored(id).messages).toEqual([])
    expect(chatStream).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
  })

  it('refuses to edit an old message and sends nothing', async () => {
    use(true)
    stored().messages = oldMessages
    await renderPage()
    type('keep me')
    const key = syncKey()
    fireEvent.click(screen.getByRole('button', { name: 'edit fixture' }))
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(refusalText('edit')))
    await settle()
    await inputShows('keep me')
    expect(syncKey()).toBe(key)
    expect(chatStream).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
    expect(stored().messages).toEqual(oldMessages)
  })

  it('leaves a team member to the current Agent', async () => {
    use(true)
    h.sessions.value[1] = { ...stored('other'), teamLeadId: 'lead' }
    localStorage.setItem(scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, SCOPE), 'other')
    await renderPage('other')
    send('report back')
    await streamsReach(1)
    expect(stream(0).request).not.toHaveProperty('kohakuTerrarium')
    expect(stream(0).request.teamMember?.member).toBe('other')
    await answer(0)
    await waitFor(() => expect(lastStored('other')?.content).toContain('fixture answer'))
    expect(lastStored('other')?.ktReply).toBeUndefined()
    expect(stored('other').messages[0]?.ktUserKey).toBeUndefined()
  })

  it('holds a program send for a conversation that KohakuTerrarium already answers', async () => {
    use(true)
    h.sessions.value[1] = {
      ...stored('other'),
      teamLeadId: 'lead',
      messages: keptTurn('other', 0)
    }
    localStorage.setItem(scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, SCOPE), 'other')
    await renderPage('other')
    send('report back')
    await settle()
    await settle()
    await inputShows('report back')
    expect(h.notify).not.toHaveBeenCalled()
    expect(chatStream).not.toHaveBeenCalled()
    expect(stored('other').messages).toHaveLength(2)
  })

  it('pauses a queued message refused in its turn, without retrying it', async () => {
    use(false)
    await renderPage()
    send('first')
    await streamsReach(1)
    // The conversation is busy now: this one is queued, not sent.
    send('second')
    await settle()
    expect(h.streams).toHaveLength(1)
    expect(stored().messages.filter((message) => message.content === 'second')).toHaveLength(0)

    // The switch is turned on before the queued item's turn comes: the queue then tries the
    // second message and refuses it, because the first message was not sent through KT.
    use(true)
    await answer(0)
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(refusalText('other_agent')))
    await settle()
    await settle()
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()
    // Nothing was added to the conversation and nothing is retried by itself.
    expect(stored().messages.filter((message) => message.content === 'second')).toHaveLength(0)
    expect(stored().messages.at(-1)?.role).not.toBe('user')
    // The refused message stays in the queue (paused), not dropped.
    const queued = stored().draft?.queuedSends ?? []
    expect(queued).toHaveLength(1)
    expect(queued[0]?.content).toBe('second')
  })
})

describe('sending with KohakuTerrarium switched off', () => {
  // Both expected requests were recorded from the page as it was before KohakuTerrarium was added.
  it('sends a new conversation with a picture exactly as before', async () => {
    use(false)
    stored().draft = draftWith(picture('off'))
    await renderPage()
    send('hello there')
    await streamsReach(1)
    const { cancellationId, ...request } = stream(0).request
    expect(typeof cancellationId).toBe('string')
    expect(request).toEqual(RECORDED_NEW)
    await answer(0)
    await waitFor(() => expect(lastStored()?.content).toContain('fixture answer'))
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()
    expect(Object.keys(stored().messages[0] ?? {}).sort()).toEqual([
      'attachments',
      'content',
      'role'
    ])
    expect(lastStored()).not.toHaveProperty('ktReply')
  })

  it('sends a conversation with history exactly as before', async () => {
    use(false)
    stored().messages = oldMessages
    await renderPage()
    send('second question')
    await streamsReach(1)
    const { cancellationId, ...request } = stream(0).request
    expect(typeof cancellationId).toBe('string')
    expect(request).toEqual(RECORDED_HISTORY)
    await answer(0)
    await waitFor(() => expect(lastStored()?.content).toContain('fixture answer'))
    expect(chatStream).toHaveBeenCalledTimes(1)
    expect(chat).not.toHaveBeenCalled()
  })
})

const RECORDED_NEW = JSON.parse(
  '{"messages":[{"role":"user","content":"hello there\\n\\n[Attached image] off.png\\nMetadata: fileName=\\"off.png\\"\\nimage attached: off.png","attachments":[{"type":"image","url":"data:image/png;base64,b2Zm","fileName":"off.png"}]}],"route":{"channel":"canvas","scopeType":"thread","scopeId":"kt-send-fixture","threadId":"pane"},"profileId":"fixture-profile","apiMode":"chat-completions","imageHistoryPolicy":"all","conversationId":"lead","isEdit":false,"expectedStreamDestination":"local"}'
)
const RECORDED_HISTORY = JSON.parse(
  '{"messages":[{"role":"user","content":"First question"},{"role":"assistant","content":"First answer"},{"role":"user","content":"second question","attachments":[]}],"route":{"channel":"canvas","scopeType":"thread","scopeId":"kt-send-fixture","threadId":"pane"},"profileId":"fixture-profile","apiMode":"chat-completions","imageHistoryPolicy":"all","conversationId":"lead","isEdit":false,"expectedStreamDestination":"local"}'
)
