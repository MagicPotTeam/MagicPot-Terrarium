import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zh from '@shared/locales/zh-CN/renderer.json'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import ChatPage from './ChatPage'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'

const h = vi.hoisted(() => ({
  config: { value: null as any },
  sessions: { value: [] as any[] },
  api: { value: null as any },
  calls: [] as string[],
  saves: [] as string[],
  profiles: [
    {
      id: 'fixture-profile',
      model_name: 'fixture-model',
      model_use: 'chat',
      context_window_tokens: 128000
    }
  ],
  notify: vi.fn(),
  navigate: vi.fn(),
  update: vi.fn(),
  configUtils: {}
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, opts?: Record<string, unknown>) => {
      const text = key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], zh)
      const template = typeof text === 'string' ? text : (opts?.defaultValue as string) || key
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(opts?.[name] ?? '')
      )
    }
  })
}))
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
vi.mock('./hooks/useChatProfiles', () => ({
  useChatProfiles: () => ({ availableProfiles: h.profiles, remoteProfiles: [] })
}))
vi.mock('./chatStorage', async (original) => {
  const actual = await original<typeof import('./chatStorage')>()
  return {
    ...actual,
    compareAndUpdateSessionInDB: vi.fn(async () => null),
    loadAllSessions: vi.fn(async () => structuredClone(h.sessions.value)),
    loadSessionFromDB: vi.fn(async (id: string) =>
      structuredClone(h.sessions.value.find((s) => s.id === id) ?? null)
    ),
    saveSessionToDB: vi.fn(async (session: { id: string }) => {
      h.saves.push(session.id)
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
  default: ({
    composerInputRef,
    inputValue,
    onInputChange,
    onSend,
    inputSyncKey,
    suggestionCommands,
    statusSlot,
    onCompressContext,
    disableCompressContext
  }: any) => (
    <>
      <output
        data-testid="offered"
        data-sync-key={inputSyncKey}
        data-status-slot={String(Boolean(statusSlot))}
        data-compress-disabled={String(disableCompressContext)}
      >
        {suggestionCommands?.map((command: { name: string }) => command.name).join(' ')}
      </output>
      <button onClick={onCompressContext}>compress fixture</button>
      <input
        ref={composerInputRef}
        data-testid="input"
        value={inputValue}
        onChange={(event) => onInputChange(event.target.value)}
      />
      <button onClick={onSend}>send fixture</button>
    </>
  )
}))
vi.mock('./components/AgentThreadGoalRecordsHost', () => ({
  default: ({ conversationId }: { conversationId?: string }) => (
    <div data-testid="goal-records-host">{conversationId}</div>
  )
}))
vi.mock('./components/ChatMessageList', () => ({
  default: ({ currentSession, tail, historyChangeUnavailable }: any) => (
    <div data-testid="list" data-unavailable={historyChangeUnavailable ?? 'no'}>
      <pre data-testid="session">{currentSession?.id}</pre>
      <div data-testid="tail">{tail}</div>
    </div>
  )
}))
vi.mock('./components/SessionSidebar', () => ({ default: () => null }))
vi.mock('./components/SessionHistoryDialog', () => ({ default: () => null }))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'kt-commands-fixture',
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
/** Every service method answers with an empty result unless `overrides` names it ("svc.method"). */
const services = (overrides: Record<string, unknown> = {}) => {
  const fallback = vi.fn(async () => anyResult)
  return new Proxy(
    {},
    {
      get: (_target, service) =>
        service === 'then'
          ? undefined
          : new Proxy(
              {},
              {
                get: (_service, method) =>
                  method === 'then'
                    ? undefined
                    : (() => {
                        h.calls.push(`${String(service)}.${String(method)}`)
                        return overrides[`${String(service)}.${String(method)}`] ?? fallback
                      })()
              }
            )
    }
  )
}
const installServices = (overrides: Record<string, unknown>) => {
  h.api.value = services(overrides)
  Object.defineProperty(window, 'api', { configurable: true, value: h.api.value })
}
const page = (props: { compact?: boolean; active?: boolean; storageScope?: string } = {}) => (
  <MemoryRouter>
    <ThemeProvider theme={createTheme()}>
      <ChatPage
        compact={props.compact ?? true}
        active={props.active}
        storageScope={props.storageScope ?? 'kt-commands-fixture'}
        route={route}
      />
    </ThemeProvider>
  </MemoryRouter>
)
const renderPage = async (id = 'lead') => {
  const view = render(page())
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent(id))
  await waitFor(() => expect(screen.getByTestId('offered')).not.toBeEmptyDOMElement())
  return view
}
const run = (command: string) => {
  fireEvent.change(screen.getByTestId('input'), { target: { value: command } })
  fireEvent.click(screen.getByRole('button', { name: 'send fixture' }))
}
const cards = () => screen.queryAllByTestId('chat-command-card')
const commands = () => cards().map((card) => card.getAttribute('data-command'))
const cardText = (index = -1) => {
  const card = cards().at(index)
  return card
    ? (within(card).queryByTestId('chat-command-card-text')?.textContent ?? card.textContent ?? '')
    : ''
}
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const translate = (key: string, options: Record<string, string | number> = {}) => {
  const text = key
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], zh)
  const template = typeof text === 'string' ? text : key
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options[name] ?? ''))
}

const UNAVAILABLE = translate('chat.command_unavailable_current')
const offered = () => (screen.getByTestId('offered').textContent ?? '').split(' ')
/** The real composer keeps its own text and drops it only when this key changes. */
const syncKey = () => screen.getByTestId('offered').getAttribute('data-sync-key')
const requests = () => h.calls.filter((call) => /^svcLLMProxy\.chat(Stream)?$/.test(call))
const BLOCKED = [
  ...['goal', 'spawn', 'start', 'btw', 'tool', 'compact', 'branch', 'regen', 'edit', 'fork'],
  ...['repair-images', 'skill', 'scratchpad', 'system_prompt']
]
const oldMessages = [
  { role: 'user', content: 'First question' },
  { role: 'assistant', content: 'First answer' }
]
const ktMessages = [
  { role: 'user', content: 'First question', ktUserKey: 'lead:one' },
  { role: 'assistant', content: 'First answer', ktReply: true }
]

describe('commands and buttons of a KohakuTerrarium conversation', () => {
  const oldApi = Object.getOwnPropertyDescriptor(window, 'api')
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    h.notify.mockClear()
    h.navigate.mockClear()
    h.calls = []
    h.saves = []
    h.config.value = structuredClone(DEFAULT_CONFIG)
    h.config.value.use_remote_llm = false
    h.config.value.llm_config.api_profiles = [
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
    installServices({})
    h.sessions.value = [
      {
        id: 'lead',
        title: 'Lead',
        profileId: 'fixture-profile',
        createdAt: 2,
        messages: [
          { role: 'user', content: 'First question' },
          { role: 'assistant', content: 'First answer' }
        ]
      },
      { id: 'other', title: 'Other', profileId: 'fixture-profile', createdAt: 1, messages: [] }
    ]
    localStorage.setItem(
      scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'kt-commands-fixture'),
      'lead'
    )
  })
  afterEach(() => {
    cleanup()
    if (oldApi) Object.defineProperty(window, 'api', oldApi)
    else Reflect.deleteProperty(window, 'api')
    localStorage.clear()
    sessionStorage.clear()
  })

  const arrange = (on: boolean, messages: unknown[]) => {
    if (on) h.config.value.project_trace_config.enable_agent_kohakuterrarium = true
    h.sessions.value[0].messages = messages
  }
  /** What the page offers with the switch off, for the same conversation. */
  const offeredWhenOff = async (id = 'lead') => {
    const view = await renderPage(id)
    const names = offered()
    view.unmount()
    return names
  }

  it.each([
    ['a new conversation', []],
    ['a conversation held with KohakuTerrarium', ktMessages]
  ])('offers only the commands that still work in %s', async (_label, messages) => {
    arrange(false, messages)
    const before = await offeredWhenOff()
    arrange(true, messages)
    await renderPage()
    expect(before).toEqual(expect.arrayContaining(['regen', 'compact', 'status', 'stop']))
    expect(offered()).toEqual(before.filter((name) => !BLOCKED.includes(name)))
    run('/help')
    await waitFor(() => expect(commands()).toEqual(['/help']))
    expect(cardText()).toContain('/status')
    for (const name of BLOCKED) expect(cardText()).not.toContain(`/${name}`)
  })

  it.each([
    ['a new conversation', []],
    ['a conversation held with KohakuTerrarium', ktMessages]
  ])('refuses the other commands in %s and keeps what was typed', async (_label, messages) => {
    arrange(true, messages)
    await renderPage()
    const key = syncKey()
    h.calls = []
    for (const name of [...BLOCKED, 'skills', 'pad', 'repair_images']) {
      h.notify.mockClear()
      run(`/${name} 1 text`)
      expect(h.notify.mock.calls, name).toEqual([[UNAVAILABLE]])
      await waitFor(() => expect(screen.getByTestId('input'), name).toHaveValue(`/${name} 1 text`))
      expect(syncKey(), name).toBe(key)
    }
    await settle()
    expect(cards()).toEqual([])
    expect(requests()).toEqual([])
  })

  it('still runs /status', async () => {
    arrange(true, ktMessages)
    await renderPage()
    const key = syncKey()
    run('/status')
    await waitFor(() => expect(commands()).toEqual(['/status']))
    expect(syncKey()).not.toBe(key)
    expect(h.notify).not.toHaveBeenCalledWith(UNAVAILABLE)
  })

  it('turns off editing, answering again and compressing', async () => {
    arrange(true, ktMessages)
    await renderPage()
    expect(screen.getByTestId('list')).toHaveAttribute('data-unavailable', UNAVAILABLE)
    expect(screen.getByTestId('offered')).toHaveAttribute('data-compress-disabled', 'true')
    expect(screen.getByTestId('offered')).toHaveAttribute('data-status-slot', 'false')
    h.calls = []
    fireEvent.click(screen.getByRole('button', { name: 'compress fixture' }))
    await settle()
    expect(h.notify.mock.calls).toEqual([[UNAVAILABLE]])
    expect(requests()).toEqual([])
  })

  it.each([
    ['the switch is off', false, ktMessages],
    ['the conversation was started with the original Agent', true, oldMessages],
    ['one message was sent with the original Agent', true, [...oldMessages, ...ktMessages]]
  ])('changes nothing when %s', async (_label, on, messages) => {
    arrange(false, messages)
    const before = await offeredWhenOff()
    arrange(on, messages)
    await renderPage()
    expect(offered()).toEqual(before)
    expect(screen.getByTestId('list')).toHaveAttribute('data-unavailable', 'no')
    expect(screen.getByTestId('offered')).toHaveAttribute('data-compress-disabled', 'false')
    expect(screen.getByTestId('offered')).toHaveAttribute('data-status-slot', 'true')
    for (const command of ['/stop', '/scratchpad']) {
      run(command)
      await settle()
    }
    expect(h.notify).not.toHaveBeenCalledWith(UNAVAILABLE)
  })

  /** Asks for /regen with the switch off, then confirms it, possibly after turning the switch on. */
  const confirmRegen = async (turnOn: boolean) => {
    arrange(false, ktMessages)
    const view = await renderPage()
    run('/regen')
    const card = await screen.findByTestId('chat-command-confirm-card')
    if (turnOn) {
      // Only the switch changes: the model settings stay the same object.
      h.config.value = {
        ...h.config.value,
        project_trace_config: {
          ...h.config.value.project_trace_config,
          enable_agent_kohakuterrarium: true
        }
      }
      view.rerender(page())
      await waitFor(() =>
        expect(screen.getByTestId('list')).toHaveAttribute('data-unavailable', UNAVAILABLE)
      )
    }
    const [confirm] = within(card).getAllByRole('button')
    expect(confirm).toHaveAttribute('data-option', 'confirm')
    fireEvent.click(confirm)
  }

  it('creates the separate conversation of a confirmed /regen while the switch is off', async () => {
    await confirmRegen(false)
    await waitFor(() => expect(screen.getByTestId('session')).not.toHaveTextContent('lead'))
  })

  it('creates none when the switch was turned on before the answer', async () => {
    await confirmRegen(true)
    await settle()
    expect(h.notify.mock.calls).toEqual([[translate('chat.conversation_settings_changed_reopen')]])
    expect(screen.getByTestId('session')).toHaveTextContent('lead')
    expect(h.sessions.value).toHaveLength(2)
  })

  it('offers side conversations, which the original Agent answers, only with the switch off', async () => {
    arrange(false, ktMessages)
    const view = await renderPage()
    expect(screen.getByTestId('agent-side-navigation')).toBeInTheDocument()
    view.unmount()
    arrange(true, ktMessages)
    await renderPage()
    expect(screen.queryByTestId('agent-side-navigation')).toBeNull()
  })

  it('changes nothing for a team member, which the original Agent answers', async () => {
    h.sessions.value[1] = { ...h.sessions.value[1], teamLeadId: 'lead', messages: [] }
    localStorage.setItem(
      scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'kt-commands-fixture'),
      'other'
    )
    const before = await offeredWhenOff('other')
    arrange(true, ktMessages)
    await renderPage('other')
    expect(before.some((name) => BLOCKED.includes(name))).toBe(true)
    expect(offered()).toEqual(before)
    expect(screen.getByTestId('list')).toHaveAttribute('data-unavailable', 'no')
  })
})
