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
import type { ChatMessage } from '@shared/llm/types'
import ChatPage from './ChatPage'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'

// A conversation that uses an external agent skill has no chat model: its requests go to the
// skill's endpoint. With a chat model configured, session sync cleared the selected model and the
// availability effect selected the first available one again, so the page re-rendered without
// end. These tests open such a conversation in the real page.

type FixtureSession = {
  id: string
  title: string
  profileId: string
  createdAt: number
  messages: ChatMessage[]
  skillId?: string
}

type FixtureStream = {
  request: LLMChatReq
  send: (chunk: LLMChatStreamResp) => void
  resolve: () => void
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
        context_window_tokens: 128000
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
      // The page calls this hook on every render. A selection loop re-renders forever, so fail
      // fast instead of hanging the worker until it runs out of memory.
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
  }) => (
    <>
      <input
        ref={props.composerInputRef}
        data-testid="input"
        value={props.inputValue}
        onChange={(event) => props.onInputChange(event.target.value)}
      />
      <button onClick={props.onSend}>send fixture</button>
    </>
  )
}))
vi.mock('./components/ChatMessageList', () => ({
  default: (props: { currentSession?: FixtureSession }) => (
    <pre data-testid="session">{props.currentSession?.id}</pre>
  )
}))
vi.mock('./components/SessionSidebar', () => ({ default: () => null }))
vi.mock('./components/SessionHistoryDialog', () => ({ default: () => null }))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))

const SCOPE = 'agent-skill-model-fixture'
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
    new Promise<void>((resolve) => {
      h.streams.push({ request, send: response.onData, resolve })
    })
)
/** Every service method answers with an empty result, apart from the two chat transports. */
const services = () => {
  const fallback = vi.fn(async () => anyResult)
  const named = new Map<string, unknown>([
    ['svcLLMProxy.chat', chat],
    ['svcLLMProxy.chatStream', chatStream]
  ])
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
                  if (known !== undefined) return known
                  return () => {
                    h.serviceCalls.push(key)
                    return fallback()
                  }
                }
              }
            )
    }
  )
}

const agentSkill: CustomSkill = {
  id: 'agent-skill',
  type: 'agent',
  category: 'fixture',
  skillName: 'Fixture agent',
  prompt: 'Reply.',
  apiAddress: 'http://127.0.0.1:9/agent',
  apiKey: ''
}

const configured = () => {
  const config = h.config.value
  if (!config) throw new Error('no config')
  return config
}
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
const answer = async (index: number) => {
  await act(async () => {
    stream(index).send({
      type: 'done',
      delta: '',
      done: true,
      fullContent: 'fixture answer',
      finishReason: 'stop'
    })
    stream(index).resolve()
  })
  await settle()
}
const renderPage = async (id = 'lead') => {
  render(
    <MemoryRouter>
      <ThemeProvider theme={createTheme()}>
        <ChatPage compact storageScope={SCOPE} route={route} />
      </ThemeProvider>
    </MemoryRouter>
  )
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent(id))
  await settle()
}
const send = (text: string) => {
  fireEvent.change(screen.getByTestId('input'), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: 'send fixture' }))
}
const switchTo = async (id: string) => {
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('chat:switchSession', { detail: { scope: SCOPE, sessionId: id } })
    )
  })
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent(id))
  await settle()
}

const oldApi = Object.getOwnPropertyDescriptor(window, 'api')

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.clearAllMocks()
  h.streams.length = 0
  h.renderCount.value = 0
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
  config.llm_config.customSkills = [agentSkill]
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

describe('external agent skill conversation model selection', () => {
  it('settles instead of looping while an agent skill conversation is open with a chat model', async () => {
    stored().skillId = agentSkill.id
    await renderPage()
    // The hook mock throws past 500 renders, so getting here with a bounded count is the check.
    await settle()
    await settle()
    expect(h.renderCount.value).toBeGreaterThan(0)
    expect(h.renderCount.value).toBeLessThanOrEqual(500)
    expect(stored().skillId).toBe(agentSkill.id)
  })

  it('restores the conversation model after switching back from an agent skill conversation', async () => {
    // A second chat model, so that restoring the recorded one differs from picking the first.
    const config = configured()
    const [shown] = h.profiles
    const [first] = config.llm_config.api_profiles
    if (!shown || !first) throw new Error('no chat model')
    h.profiles[1] = { ...shown, id: 'second-profile', model_name: 'second-model' }
    config.llm_config.api_profiles = [
      first,
      { ...first, id: 'second-profile', model_name: 'second-model' }
    ]
    // One agent skill conversation and one ordinary conversation with a recorded model.
    h.sessions.value[1] = { ...stored('other'), skillId: agentSkill.id }
    stored().profileId = 'second-profile'
    await renderPage()
    await settle()

    await switchTo('other')
    await settle()
    expect(stored('other').skillId).toBe(agentSkill.id)

    // Back in the ordinary conversation, it sends with its own recorded model again.
    await switchTo('lead')
    await settle()
    expect(stored().profileId).toBe('second-profile')
    send('after the agent conversation')
    await waitFor(() => expect(h.streams).toHaveLength(1))
    expect(stream(0).request.profileId).toBe('second-profile')
    await answer(0)
    await waitFor(() => expect(stored().messages.at(-1)?.content).toContain('fixture answer'))
    expect(chatStream).toHaveBeenCalledTimes(1)
  })

  it('sends an agent skill conversation to its external agent while a chat model is configured', async () => {
    stored().skillId = agentSkill.id
    await renderPage()
    send('to the agent')
    await waitFor(() => expect(h.serviceCalls).toContain('svcLLMProxy.externalAgentStream'))
    await settle()
    expect(chatStream).not.toHaveBeenCalled()
    expect(chat).not.toHaveBeenCalled()
    expect(stored().messages[0]).toMatchObject({ role: 'user', content: 'to the agent' })
  })
})
