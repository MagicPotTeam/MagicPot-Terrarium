import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zh from '@shared/locales/zh-CN/renderer.json'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import ChatPage from './ChatPage'
import { listComposerCommands } from './composerCommandCatalog'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'

const h = vi.hoisted(() => ({
  config: { value: null as any },
  sessions: { value: [] as any[] },
  api: { value: null as any },
  calls: [] as string[],
  saves: [] as string[],
  profiles: [{ id: 'fixture-profile', model_name: 'fixture-model', model_use: 'chat' }],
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
  default: ({ composerInputRef, inputValue, onInputChange, onSend }: any) => (
    <>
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
  default: ({ currentSession, tail }: any) => (
    <div data-testid="list" data-messages={currentSession?.messages.length}>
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
  scopeId: 'newcmds-fixture',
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
        storageScope={props.storageScope ?? 'newcmds-fixture'}
        route={route}
      />
    </ThemeProvider>
  </MemoryRouter>
)
const renderPage = async (props: { compact?: boolean } = {}) => {
  const view = render(page(props))
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('lead'))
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
const sessionTitles = () => h.sessions.value.map((session) => session.title)
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

const everyCommand = () =>
  listComposerCommands({
    remote: false,
    canvasThread: true,
    scratchpad: true,
    boundTools: true,
    teamMember: false,
    kohakuTerrarium: false
  })

describe('the /help, /fork, /plugin and /drives commands', () => {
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
      scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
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

  it('/help lists every command of the catalog in catalog order, and /help <name> shows just one', async () => {
    await renderPage()
    h.calls = []
    run('/help')
    await waitFor(() => expect(commands()).toEqual(['/help']))
    expect(screen.getByTestId('input')).toHaveValue('')
    const listed = everyCommand()
    expect(listed.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['help', 'fork', 'plugin', 'drives', 'goal', 'tool'])
    )
    const text = cardText()
    let last = -1
    for (const entry of listed) {
      const index = text.indexOf(`/${entry.name}`)
      expect(index).toBeGreaterThan(last)
      last = index
      expect(text).toContain(translate(entry.descriptionKey))
    }
    const fork = listed.find((entry) => entry.name === 'fork')!
    expect(text).toContain(translate(fork.argumentHintKey!))

    run('/help fork')
    await waitFor(() => expect(commands()).toEqual(['/help', '/help']))
    expect(cardText()).toContain('/fork')
    expect(cardText()).toContain(translate('chat.composer_suggestions.command_fork'))
    expect(cardText()).not.toContain('/status')

    run('/help graph')
    await waitFor(() => expect(commands()).toEqual(['/help', '/help', '/help']))
    expect(cardText()).toContain('/team')
    expect(cardText()).not.toContain('/status')

    run('/help nope')
    await waitFor(() => expect(commands()).toEqual(['/help', '/help', '/help', '/help']))
    expect(cardText()).toBe(translate('chat.agent_help.unknown', { name: 'nope' }))
    expect(cardText()).not.toContain('/status')

    const helpLine = `/help ${translate('chat.composer_suggestions.hint_help')} (${translate('chat.agent_help.aliases')}: /h, /?) — ${translate('chat.composer_suggestions.command_help')}`
    run('/help ?')
    await waitFor(() => expect(commands()).toHaveLength(5))
    expect(cardText()).toBe(helpLine)
    run('/help /?')
    await waitFor(() => expect(commands()).toHaveLength(6))
    expect(cardText()).toBe(helpLine)
    expect(
      h.calls.filter((call) => call === 'svcLLMProxy.chat' || call === 'svcLLMProxy.chatStream')
    ).toEqual([])
  })

  it('/help still answers while a turn of this conversation is running', async () => {
    installServices({
      'svcLLMProxy.chat': vi.fn(() => new Promise(() => {})),
      'svcLLMProxy.chatStream': vi.fn(() => new Promise(() => {}))
    })
    await renderPage()
    run('hello while running')
    await waitFor(() => expect(h.calls).toContain('svcLLMProxy.chatStream'))
    run('/help')
    await waitFor(() => expect(commands()).toEqual(['/help']))
    expect(cardText()).toContain('/fork')
    expect(screen.getByTestId('input')).toHaveValue('')
  })

  it('/fork copies the whole conversation into a new conversation without switching, and names it', async () => {
    installServices({
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(async () => ({ approvals: [] }))
    })
    await renderPage()
    run('/fork')
    await waitFor(() =>
      expect(h.notify).toHaveBeenCalledWith(
        translate('chat.agent_fork.forked', { title: 'Lead (fork)' })
      )
    )
    const fork = h.sessions.value.find((session) => session.title === 'Lead (fork)')
    expect(fork).toBeTruthy()
    expect(fork.id).not.toBe('lead')
    expect(fork.profileId).toBe('fixture-profile')
    expect(fork.messages.map((message: { content: string }) => message.content)).toEqual([
      'First question',
      'First answer'
    ])
    // The pane stays on the source conversation.
    expect(screen.getByTestId('session')).toHaveTextContent('lead')
    expect(screen.getByTestId('input')).toHaveValue('')
    expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('Could not'))
  })

  it('/fork n copies only the first n messages and --name sets the title', async () => {
    installServices({
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(async () => ({ approvals: [] }))
    })
    await renderPage()
    run('/fork 1 --name My cut')
    await waitFor(() => expect(sessionTitles()).toContain('My cut'))
    const fork = h.sessions.value.find((session) => session.title === 'My cut')
    expect(fork.messages.map((message: { content: string }) => message.content)).toEqual([
      'First question'
    ])
    expect(screen.getByTestId('session')).toHaveTextContent('lead')
    expect(h.notify).toHaveBeenCalledWith(translate('chat.agent_fork.forked', { title: 'My cut' }))
  })

  it('/fork refuses a message number the conversation does not have and a broken name', async () => {
    await renderPage()
    run('/fork 9')
    await waitFor(() =>
      expect(h.notify).toHaveBeenCalledWith(
        translate('chat.agent_fork.invalid_message', { count: 2 })
      )
    )
    expect(sessionTitles()).toEqual(['Lead', 'Other'])
    run('/fork 0')
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(translate('chat.agent_fork.usage')))
    run('/fork 1 2')
    await waitFor(() =>
      expect(
        h.notify.mock.calls.filter(([message]) => message === translate('chat.agent_fork.usage'))
          .length
      ).toBeGreaterThanOrEqual(2)
    )
    expect(sessionTitles()).toEqual(['Lead', 'Other'])
    expect(screen.getByTestId('session')).toHaveTextContent('lead')
  })

  it('/fork strips the team, provider, draft and archived fields from the copy', async () => {
    h.sessions.value[0] = {
      ...h.sessions.value[0],
      teamGeneration: 2,
      teamRole: 'role',
      teamChannel: [{ id: 'c1' }],
      teamTasks: [{ id: 't1' }],
      teamSettings: { model: 'x' },
      teamMemberGeneration: 2,
      teamMessageReceipts: [{ id: 'r1' }],
      sessionUrl: 'https://example.invalid/session',
      sessionProfileId: 'profile-1',
      sessionRouteFingerprint: 'fingerprint',
      archived: false
    }
    h.sessions.value[0].draft = {
      inputValue: 'draft',
      pendingAttachments: [],
      pendingHiddenContext: '',
      savedAt: 1
    }
    installServices({
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(async () => ({ approvals: [] }))
    })
    await renderPage()
    run('/fork')
    await waitFor(() => expect(sessionTitles()).toContain('Lead (fork)'))
    const fork = h.sessions.value.find((session) => session.title === 'Lead (fork)')
    for (const field of [
      'teamLeadId',
      'teamGeneration',
      'teamRole',
      'teamChannel',
      'teamTasks',
      'teamSettings',
      'teamMemberGeneration',
      'teamMessageReceipts',
      'sessionUrl',
      'sessionProfileId',
      'sessionRouteFingerprint',
      'draft',
      'archived'
    ])
      expect(fork).not.toHaveProperty(field)
    // The original conversation keeps everything.
    expect(h.sessions.value.find((session) => session.id === 'lead')).toMatchObject({
      teamGeneration: 2,
      teamRole: 'role',
      sessionUrl: 'https://example.invalid/session'
    })
  })

  it('/fork refuses while a turn of this conversation is running', async () => {
    installServices({
      'svcLLMProxy.chat': vi.fn(() => new Promise(() => {})),
      'svcLLMProxy.chatStream': vi.fn(() => new Promise(() => {})),
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(async () => ({ approvals: [] }))
    })
    await renderPage()
    run('hello while running')
    await waitFor(() => expect(h.calls).toContain('svcLLMProxy.chatStream'))
    run('/fork')
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(translate('chat.agent_fork.busy')))
    expect(sessionTitles()).toEqual(['Lead', 'Other'])
    expect(screen.getByTestId('session')).toHaveTextContent('lead')
  })

  it('/fork refuses while an approval is pending for this conversation, and forks again once it clears', async () => {
    const approval = {
      request: {
        request: { sessionId: 'lead', route: { ...route } }
      }
    }
    const listPendingApprovals = vi.fn(async () => ({ approvals: [approval] }))
    installServices({ 'svcMagicAgentPlatform.listPendingApprovals': listPendingApprovals })
    await renderPage()
    run('/fork')
    await waitFor(() =>
      expect(h.notify).toHaveBeenCalledWith(translate('chat.agent_fork.approval_pending'))
    )
    expect(sessionTitles()).toEqual(['Lead', 'Other'])
    expect(screen.getByTestId('session')).toHaveTextContent('lead')
    listPendingApprovals.mockResolvedValue({ approvals: [] })
    run('/fork')
    await waitFor(() => expect(sessionTitles()).toContain('Lead (fork)'))
  })

  it('/fork re-checks busy after the approval lookup and does not fork when a turn started meanwhile', async () => {
    const approvals = deferred<{ approvals: unknown[] }>()
    installServices({
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(() => approvals.promise),
      'svcLLMProxy.chat': vi.fn(() => new Promise(() => {})),
      'svcLLMProxy.chatStream': vi.fn(() => new Promise(() => {}))
    })
    await renderPage()
    run('/fork')
    await waitFor(() => expect(h.calls).toContain('svcMagicAgentPlatform.listPendingApprovals'))
    run('a turn starts while the lookup is pending')
    await waitFor(() => expect(h.calls).toContain('svcLLMProxy.chatStream'))
    approvals.resolve({ approvals: [] })
    await waitFor(() => expect(h.notify).toHaveBeenCalledWith(translate('chat.agent_fork.busy')))
    expect(sessionTitles()).toEqual(['Lead', 'Other'])
    expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('(fork)'))
  })

  it('/fork publishes nothing when the pane or the scope changed during the approval lookup', async () => {
    for (const change of ['pane', 'scope'] as const) {
      cleanup()
      localStorage.clear()
      h.calls = []
      h.saves = []
      h.notify.mockClear()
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
        scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
        'lead'
      )
      const approvals = deferred<{ approvals: unknown[] }>()
      installServices({
        'svcMagicAgentPlatform.listPendingApprovals': vi.fn(() => approvals.promise)
      })
      const view = await renderPage()
      run('/fork')
      await waitFor(() => expect(h.calls).toContain('svcMagicAgentPlatform.listPendingApprovals'))
      if (change === 'pane') view.rerender(page({ active: false }))
      else view.rerender(page({ storageScope: 'other-scope' }))
      approvals.resolve({ approvals: [] })
      await settle()
      expect(sessionTitles()).not.toContain('Lead (fork)')
      expect(h.saves.filter((id) => id !== 'lead' && id !== 'other')).toEqual([])
      expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('(fork)'))
    }
  })

  it('/fork publishes nothing when the current conversation changed during the approval lookup', async () => {
    const approvals = deferred<{ approvals: unknown[] }>()
    installServices({
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(() => approvals.promise)
    })
    await renderPage()
    run('/fork')
    await waitFor(() => expect(h.calls).toContain('svcMagicAgentPlatform.listPendingApprovals'))
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('chat:switchSession', {
          detail: { scope: 'newcmds-fixture', sessionId: 'other' }
        })
      )
    })
    await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('other'))
    approvals.resolve({ approvals: [] })
    await settle()
    expect(sessionTitles()).not.toContain('Lead (fork)')
    expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('(fork)'))
  })

  it.each([
    ['pane', 'success'],
    ['pane', 'error'],
    ['conversation', 'success'],
    ['conversation', 'error'],
    ['scope', 'success'],
    ['scope', 'error']
  ] as const)(
    '/fork drops a pending approval lookup after %s moved away and back (%s)',
    async (change, outcome) => {
      cleanup()
      localStorage.clear()
      h.calls = []
      h.saves = []
      h.notify.mockClear()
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
        scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
        'lead'
      )
      const approvals = deferred<{ approvals: unknown[] }>()
      const lookup = vi.fn(() => approvals.promise)
      installServices({ 'svcMagicAgentPlatform.listPendingApprovals': lookup })
      const view = await renderPage()
      run('/fork')
      await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
      if (change === 'pane') {
        await act(async () => {
          view.rerender(page({ active: false }))
        })
        await act(async () => {
          view.rerender(page({ active: true }))
        })
      } else if (change === 'scope') {
        await act(async () => {
          view.rerender(page({ storageScope: 'other-scope' }))
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        await act(async () => {
          view.rerender(page({ storageScope: 'newcmds-fixture' }))
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      } else {
        await act(async () => {
          window.dispatchEvent(
            new CustomEvent('chat:switchSession', {
              detail: { scope: 'newcmds-fixture', sessionId: 'other' }
            })
          )
        })
        await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('other'))
        await act(async () => {
          window.dispatchEvent(
            new CustomEvent('chat:switchSession', {
              detail: { scope: 'newcmds-fixture', sessionId: 'lead' }
            })
          )
        })
        await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('lead'))
      }
      h.notify.mockClear()
      await act(async () => {
        if (outcome === 'success') approvals.resolve({ approvals: [] })
        else approvals.reject(new Error('ipc down'))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(sessionTitles()).not.toContain('Lead (fork)')
      expect(h.saves.filter((id) => id !== 'lead' && id !== 'other')).toEqual([])
      expect(h.notify).not.toHaveBeenCalled()
    }
  )

  it('/fork clones the latest source, not the snapshot taken before the approval lookup', async () => {
    const approvals = deferred<{ approvals: unknown[] }>()
    installServices({
      'svcMagicAgentPlatform.listPendingApprovals': vi.fn(() => approvals.promise)
    })
    await renderPage()
    run('/fork')
    await waitFor(() => expect(h.calls).toContain('svcMagicAgentPlatform.listPendingApprovals'))
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('chat:append-message', {
          detail: {
            scope: 'newcmds-fixture',
            sessionId: 'lead',
            role: 'user',
            content: 'Appended during the lookup'
          }
        })
      )
    })
    await waitFor(() => expect(screen.getByTestId('list')).toHaveAttribute('data-messages', '3'))
    approvals.resolve({ approvals: [] })
    await waitFor(() =>
      expect(h.notify).toHaveBeenCalledWith(
        translate('chat.agent_fork.forked', { title: 'Lead (fork)' })
      )
    )
    const fork = h.sessions.value.find((session) => session.title === 'Lead (fork)')
    expect(fork.messages.map((message: { content: string }) => message.content)).toEqual([
      'First question',
      'First answer',
      'Appended during the lookup'
    ])
  })

  it('/fork fails closed when the approval lookup rejects or returns a malformed snapshot', async () => {
    await renderPage()
    for (const lookup of [
      vi.fn(async () => {
        throw new Error('ipc down')
      }),
      vi.fn(async () => undefined),
      vi.fn(async () => ({})),
      vi.fn(async () => ({ approvals: 'not a list' }))
    ]) {
      h.notify.mockClear()
      installServices({ 'svcMagicAgentPlatform.listPendingApprovals': lookup })
      run('/fork')
      await waitFor(() =>
        expect(h.notify).toHaveBeenCalledWith(translate('chat.agent_fork.failed'))
      )
      expect(sessionTitles()).toEqual(['Lead', 'Other'])
      expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('(fork)'))
    }
  })

  it('/plugin lists the capability states from config and any argument only points at /module', async () => {
    h.config.value.project_trace_config = {
      ...h.config.value.project_trace_config,
      enable_agent_shell: true,
      enable_agent_python_notebook: false
    }
    h.config.value.mcp_config = {
      ...h.config.value.mcp_config,
      client: {
        ...h.config.value.mcp_config.client,
        servers: [
          { id: 'a', name: 'a', enabled: true, transport: 'stdio', command: 'x' },
          { id: 'b', name: 'b', enabled: false, transport: 'stdio', command: 'y' }
        ]
      }
    }
    h.config.value.llm_config.customSkills = [{ id: 's1' }, { id: 's2' }] as never
    await renderPage()
    const before = JSON.stringify(h.config.value)
    run('/plugin')
    await waitFor(() => expect(commands()).toEqual(['/plugin']))
    const text = cardText()
    expect(text).toContain(translate('chat.agent_plugin.title'))
    expect(text).toContain(
      `${translate('chat.agent_plugin.shell')}: ${translate('chat.agent_plugin.on')}`
    )
    expect(text).toContain(
      `${translate('chat.agent_plugin.python')}: ${translate('chat.agent_plugin.off')}`
    )
    expect(text).toContain(translate('chat.agent_plugin.mcp_state', { configured: 2, enabled: 1 }))
    expect(text).toContain(translate('chat.agent_plugin.skills_state', { count: 2 }))
    expect(text).toContain(translate('chat.agent_plugin.module_hint'))

    run('/plugin enable shell')
    await waitFor(() => expect(commands()).toEqual(['/plugin', '/plugin']))
    expect(cardText()).toBe(translate('chat.agent_plugin.module_only'))
    expect(JSON.stringify(h.config.value)).toBe(before)
    expect(h.update).not.toHaveBeenCalled()
    expect(
      h.calls.filter((call) => /svcMagicAgentPlatform\.(set|update|write)/.test(call))
    ).toEqual([])
  })

  const goalView = {
    revision: 5,
    goals: [
      {
        id: 'goal-1',
        generation: 1,
        title: 'Ship it',
        status: 'active',
        spec: { objective: 'Finish the release' },
        progress: { summary: 'two of three' }
      }
    ]
  }
  const goalSnapshotServices = () => {
    const agentGoalSnapshot = vi.fn(async () => goalView)
    return { agentGoalSnapshot, overrides: { 'svcLLMProxy.agentGoalSnapshot': agentGoalSnapshot } }
  }
  const goalServiceCalls = () =>
    h.calls.filter((call) =>
      [
        'svcLLMProxy.agentGoalSnapshot',
        'svcLLMProxy.setAgentGoalScope',
        'svcLLMProxy.agentGoalScopeRevision',
        'svcLLMProxy.listAgentGoals',
        'svcLLMProxy.mutateAgentGoal'
      ].includes(call)
    )

  it('/drives lists this conversation’s thread goals with one snapshot call and no goal-scope or list call', async () => {
    const goal = goalSnapshotServices()
    installServices(goal.overrides)
    await renderPage()
    h.calls = []
    run('/drives')
    await waitFor(() => expect(commands()).toEqual(['/drives']))
    const text = cardText()
    expect(text).toContain(translate('chat.agent_drives.list_title'))
    expect(text).toContain('Ship it')
    expect(text).toContain('goal-1')
    expect(text).toContain(translate('chat.agent_goal.status_active'))
    expect(goal.agentGoalSnapshot).toHaveBeenCalledTimes(1)
    expect(goal.agentGoalSnapshot).toHaveBeenCalledWith({ route, conversationId: 'lead' })
    expect(goalServiceCalls()).toEqual(['svcLLMProxy.agentGoalSnapshot'])
  })

  it('/drives list and show work back to back with no goal panel open and no goal-scope calls', async () => {
    const goal = goalSnapshotServices()
    installServices(goal.overrides)
    await renderPage()
    h.calls = []
    run('/drives')
    await waitFor(() => expect(commands()).toEqual(['/drives']))
    run('/drives show goal-1')
    await waitFor(() => expect(commands()).toEqual(['/drives', '/drives']))
    expect(cardText()).toContain('Finish the release')
    expect(cardText()).toContain('two of three')
    expect(goal.agentGoalSnapshot).toHaveBeenCalledTimes(2)
    expect(goal.agentGoalSnapshot).toHaveBeenNthCalledWith(1, { route, conversationId: 'lead' })
    expect(goal.agentGoalSnapshot).toHaveBeenNthCalledWith(2, { route, conversationId: 'lead' })
    expect(goalServiceCalls()).toEqual([
      'svcLLMProxy.agentGoalSnapshot',
      'svcLLMProxy.agentGoalSnapshot'
    ])
  })

  it('/drives reads concurrently: two pending snapshots both display', async () => {
    const pending: Array<(value: typeof goalView) => void> = []
    const agentGoalSnapshot = vi.fn(
      () => new Promise<typeof goalView>((resolve) => pending.push(resolve))
    )
    installServices({ 'svcLLMProxy.agentGoalSnapshot': agentGoalSnapshot })
    await renderPage()
    h.calls = []
    run('/drives')
    run('/drives show goal-1')
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(commands()).toEqual([])
    await act(async () => {
      pending[1](goalView)
    })
    await waitFor(() => expect(commands()).toEqual(['/drives']))
    expect(cardText()).toContain('Finish the release')
    await act(async () => {
      pending[0](goalView)
    })
    await waitFor(() => expect(commands()).toEqual(['/drives', '/drives']))
    expect(cardText(0)).toContain('Finish the release')
    expect(cardText(1)).toContain(translate('chat.agent_drives.list_title'))
    expect(goalServiceCalls()).toEqual([
      'svcLLMProxy.agentGoalSnapshot',
      'svcLLMProxy.agentGoalSnapshot'
    ])
  })

  it('/drives drops a snapshot result that arrives after the conversation, scope or pane moved', async () => {
    for (const change of ['conversation', 'scope', 'pane'] as const) {
      cleanup()
      localStorage.clear()
      h.calls = []
      h.notify.mockClear()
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
        scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
        'lead'
      )
      let resolveSnapshot!: (value: typeof goalView) => void
      const agentGoalSnapshot = vi.fn(
        () =>
          new Promise<typeof goalView>((resolve) => {
            resolveSnapshot = resolve
          })
      )
      installServices({ 'svcLLMProxy.agentGoalSnapshot': agentGoalSnapshot })
      const view = await renderPage()
      run('/drives')
      await waitFor(() => expect(agentGoalSnapshot).toHaveBeenCalled())
      if (change === 'conversation') {
        await act(async () => {
          window.dispatchEvent(
            new CustomEvent('chat:switchSession', {
              detail: { scope: 'newcmds-fixture', sessionId: 'other' }
            })
          )
        })
        await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('other'))
      } else if (change === 'scope') view.rerender(page({ storageScope: 'other-scope' }))
      else view.rerender(page({ active: false }))
      await act(async () => {
        resolveSnapshot(goalView)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(commands()).toEqual([])
      expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('Ship it'))
    }
  })

  const deferredGoalSnapshot = () => {
    const calls: Array<{
      resolve: (value: typeof goalView) => void
      reject: (reason?: unknown) => void
    }> = []
    const agentGoalSnapshot = vi.fn(
      () =>
        new Promise<typeof goalView>((resolve, reject) => {
          calls.push({ resolve, reject })
        })
    )
    return { calls, agentGoalSnapshot }
  }
  const settleDrives = async (finish: () => void) => {
    await act(async () => {
      finish()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  it('/drives drops a pending snapshot after the pane goes inactive and active again', async () => {
    for (const outcome of ['success', 'error'] as const) {
      cleanup()
      localStorage.clear()
      h.calls = []
      h.notify.mockClear()
      h.sessions.value = [
        {
          id: 'lead',
          title: 'Lead',
          profileId: 'fixture-profile',
          createdAt: 2,
          messages: [{ role: 'user', content: 'First question' }]
        },
        { id: 'other', title: 'Other', profileId: 'fixture-profile', createdAt: 1, messages: [] }
      ]
      localStorage.setItem(
        scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
        'lead'
      )
      const goal = deferredGoalSnapshot()
      installServices({ 'svcLLMProxy.agentGoalSnapshot': goal.agentGoalSnapshot })
      const view = await renderPage()
      run('/drives')
      await waitFor(() => expect(goal.calls).toHaveLength(1))
      await act(async () => {
        view.rerender(page({ active: false }))
      })
      await act(async () => {
        view.rerender(page({ active: true }))
      })
      await settleDrives(() => {
        if (outcome === 'success') goal.calls[0].resolve(goalView)
        else goal.calls[0].reject(new Error('denied'))
      })
      expect(commands()).toEqual([])
      expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('Ship it'))
      expect(h.notify).not.toHaveBeenCalledWith(translate('chat.agent_drives.unavailable'))
    }
  })

  it('/drives drops a pending snapshot after the conversation switches away and back', async () => {
    for (const outcome of ['success', 'error'] as const) {
      cleanup()
      localStorage.clear()
      h.calls = []
      h.notify.mockClear()
      h.sessions.value = [
        {
          id: 'lead',
          title: 'Lead',
          profileId: 'fixture-profile',
          createdAt: 2,
          messages: [{ role: 'user', content: 'First question' }]
        },
        { id: 'other', title: 'Other', profileId: 'fixture-profile', createdAt: 1, messages: [] }
      ]
      localStorage.setItem(
        scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
        'lead'
      )
      const goal = deferredGoalSnapshot()
      installServices({ 'svcLLMProxy.agentGoalSnapshot': goal.agentGoalSnapshot })
      await renderPage()
      run('/drives')
      await waitFor(() => expect(goal.calls).toHaveLength(1))
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('chat:switchSession', {
            detail: { scope: 'newcmds-fixture', sessionId: 'other' }
          })
        )
      })
      await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('other'))
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('chat:switchSession', {
            detail: { scope: 'newcmds-fixture', sessionId: 'lead' }
          })
        )
      })
      await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('lead'))
      await settleDrives(() => {
        if (outcome === 'success') goal.calls[0].resolve(goalView)
        else goal.calls[0].reject(new Error('denied'))
      })
      expect(commands()).toEqual([])
      expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('Ship it'))
      expect(h.notify).not.toHaveBeenCalledWith(translate('chat.agent_drives.unavailable'))
    }
  })

  it('/drives drops a pending snapshot after the storage scope changes away and back', async () => {
    for (const outcome of ['success', 'error'] as const) {
      cleanup()
      localStorage.clear()
      h.calls = []
      h.notify.mockClear()
      h.sessions.value = [
        {
          id: 'lead',
          title: 'Lead',
          profileId: 'fixture-profile',
          createdAt: 2,
          messages: [{ role: 'user', content: 'First question' }]
        },
        { id: 'other', title: 'Other', profileId: 'fixture-profile', createdAt: 1, messages: [] }
      ]
      localStorage.setItem(
        scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, 'newcmds-fixture'),
        'lead'
      )
      const goal = deferredGoalSnapshot()
      installServices({ 'svcLLMProxy.agentGoalSnapshot': goal.agentGoalSnapshot })
      const view = await renderPage()
      run('/drives')
      await waitFor(() => expect(goal.calls).toHaveLength(1))
      await act(async () => {
        view.rerender(page({ storageScope: 'other-scope' }))
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await act(async () => {
        view.rerender(page({ storageScope: 'newcmds-fixture' }))
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await settleDrives(() => {
        if (outcome === 'success') goal.calls[0].resolve(goalView)
        else goal.calls[0].reject(new Error('denied'))
      })
      expect(commands()).toEqual([])
      expect(h.notify).not.toHaveBeenCalledWith(expect.stringContaining('Ship it'))
      expect(h.notify).not.toHaveBeenCalledWith(translate('chat.agent_drives.unavailable'))
    }
  })

  it('/drives does not let a stale non-compact inspection result overwrite a newer one', async () => {
    const goal = deferredGoalSnapshot()
    installServices({ 'svcLLMProxy.agentGoalSnapshot': goal.agentGoalSnapshot })
    const view = await renderPage({ compact: false })
    run('/drives')
    await waitFor(() => expect(goal.calls).toHaveLength(1))
    await act(async () => {
      view.rerender(page({ compact: false, active: false }))
    })
    await act(async () => {
      view.rerender(page({ compact: false, active: true }))
    })
    run('/drives')
    await waitFor(() => expect(goal.calls).toHaveLength(2))
    await settleDrives(() =>
      goal.calls[1].resolve({
        revision: 6,
        goals: [
          {
            id: 'goal-new',
            generation: 1,
            title: 'New goal',
            status: 'active',
            spec: { objective: 'Fresh objective' },
            progress: { summary: 'fresh' }
          }
        ]
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId('agent-inspection-view')).toHaveTextContent('New goal')
    )
    await settleDrives(() =>
      goal.calls[0].resolve({
        revision: 5,
        goals: [
          {
            id: 'goal-old',
            generation: 1,
            title: 'Old goal',
            status: 'active',
            spec: { objective: 'Stale objective' },
            progress: { summary: 'stale' }
          }
        ]
      })
    )
    const inspection = screen.getByTestId('agent-inspection-view')
    expect(inspection).toHaveTextContent('New goal')
    expect(inspection).not.toHaveTextContent('Old goal')
  })

  it('/drives show reports a missing goal id', async () => {
    const goal = goalSnapshotServices()
    installServices(goal.overrides)
    await renderPage()
    run('/drives show nope')
    await waitFor(() => expect(commands()).toEqual(['/drives']))
    expect(cardText()).toBe(translate('chat.agent_drives.not_found', { id: 'nope' }))
  })

  it('/drives sends every mutation subcommand to /goal without touching any goal service', async () => {
    const goal = goalSnapshotServices()
    installServices(goal.overrides)
    await renderPage()
    h.calls = []
    for (const text of [
      '/drives pause goal-1',
      '/drives create --title x',
      '/drives cancel goal-1'
    ]) {
      run(text)
      await waitFor(() =>
        expect(
          h.notify.mock.calls.filter(
            ([message]) => message === translate('chat.agent_drives.use_goal')
          ).length
        ).toBeGreaterThan(0)
      )
    }
    expect(h.notify).toHaveBeenLastCalledWith(translate('chat.agent_drives.use_goal'))
    expect(goal.agentGoalSnapshot).not.toHaveBeenCalled()
    expect(goalServiceCalls()).toEqual([])
    expect(commands()).toEqual([])
  })
})
