import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { LLMChatStreamResp } from '@shared/api/svcLLMProxy'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { createFakeChatIndexedDb } from '../../testUtils/fakeChatIndexedDb'
import ChatPage from './ChatPage'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'
import { loadSessionFromDB, saveSessionToDB, type ChatSession } from './chatStorage'

const config = structuredClone(DEFAULT_CONFIG)
config.use_remote_llm = false
config.llm_config.api_profiles = [
  {
    id: 'fixture-model',
    model_name: 'fixture-model',
    model_use: 'chat',
    api_mode: 'chat-completions',
    base_url: 'https://fixture.invalid',
    api_key: 'fixture-only'
  }
]
const noop = vi.fn()
const translation = { t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }
vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({ config, isReady: true, buildEnv: DEFAULT_BUILD_ENV, updateConfig: noop })
}))
vi.mock('@renderer/hooks/useRuntimeMcpStatus', () => ({
  useRuntimeMcpStatus: () => ({ runtimeMcpStatus: null })
}))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: noop,
    notifyError: noop,
    notifyWarning: noop,
    notifyInfo: noop
  })
}))
vi.mock('react-i18next', () => ({ useTranslation: () => translation }))
vi.mock('./hooks/useChatProfiles', () => ({
  useChatProfiles: () => ({ availableProfiles: config.llm_config.api_profiles, remoteProfiles: [] })
}))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))
vi.mock('./components/ChatMessageList', () => ({
  default: ({ currentSession }: { currentSession?: ChatSession }) => (
    <output data-testid="transcript" data-session={currentSession?.id}>
      {JSON.stringify(currentSession?.messages.at(-1) ?? null)}
    </output>
  )
}))
vi.mock('./components/ChatComposer', () => ({
  default: ({
    inputValue,
    onInputChange,
    onSend
  }: {
    inputValue: string
    onInputChange: (value: string) => void
    onSend: () => void
  }) => (
    <>
      <input
        aria-label="Prompt"
        value={inputValue}
        onChange={(event) => onInputChange(event.target.value)}
      />
      <button onClick={onSend}>Send fixture</button>
    </>
  )
}))

// Leave the request pipeline, ChatPage and session storage real. Only the IPC endpoint and
// IndexedDB run in memory. Each case seeds a different scope on the same storage connection.
const originalRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange')
beforeAll(() => createFakeChatIndexedDb().install(vi.stubGlobal))
afterAll(() => {
  vi.unstubAllGlobals()
  if (originalRange) Object.defineProperty(globalThis, 'IDBKeyRange', originalRange)
  else Reflect.deleteProperty(globalThis, 'IDBKeyRange')
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

async function startTurn(scope: string) {
  type Receive = (frame: LLMChatStreamResp) => void
  let receive!: Receive
  let close!: () => void
  const stream = vi.fn((_request: unknown, sink: { onData: Receive }) => {
    receive = sink.onData
    return new Promise<void>((resolve) => {
      close = resolve
    })
  })
  // Non-chat service reads performed by the surrounding page have no records.
  const empty = async () => ({ jobs: [], messages: [], entries: [], notes: [], skills: [] })
  const emptyService = new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : empty) })
  const llm = new Proxy(emptyService, {
    get: (target, key) => (key === 'chatStream' ? stream : Reflect.get(target, key))
  })
  const services = new Proxy({}, { get: (_, key) => (key === 'svcLLMProxy' ? llm : emptyService) })
  vi.stubGlobal('api', services)
  await saveSessionToDB(
    { id: 'thread', title: 'Fixture', profileId: 'fixture-model', messages: [] },
    scope
  )
  localStorage.setItem(scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, scope), 'thread')
  render(
    <MemoryRouter>
      <ThemeProvider theme={createTheme()}>
        <ChatPage compact storageScope={scope} />
      </ThemeProvider>
    </MemoryRouter>
  )
  await waitFor(() =>
    expect(screen.getByTestId('transcript')).toHaveAttribute('data-session', 'thread')
  )
  fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), {
    target: { value: 'An ordinary question' }
  })
  fireEvent.click(screen.getByText('Send fixture'))
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(1))

  // Control only the timestamp of synchronous IPC delivery, without replacing UI/IDB timers.
  const epoch = Date.now()
  return {
    deliver(frame: LLMChatStreamResp, elapsed: number) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch + elapsed)
      try {
        act(() => {
          receive(frame)
          if (frame.done) close()
        })
      } finally {
        clock.mockRestore()
      }
    },
    live: () => JSON.parse(screen.getByTestId('transcript').textContent || 'null'),
    stored: async () => (await loadSessionFromDB('thread', scope))?.messages.at(-1)
  }
}

it('keeps reasoning-only IPC deltas live and persists duration at the first visible answer, not at done', async () => {
  const turn = await startTurn('reasoning-stream')
  turn.deliver({ type: 'text-delta', delta: '', reasoningDelta: 'Read', done: false }, 0)
  turn.deliver({ type: 'text-delta', delta: '', reasoningDelta: ' carefully.', done: false }, 35)
  expect(turn.live()).toMatchObject({
    role: 'assistant',
    content: '',
    reasoningContent: 'Read carefully.'
  })
  turn.deliver({ type: 'text-delta', delta: 'Answer.', done: false }, 240)
  const expected = {
    role: 'assistant',
    content: 'Answer.',
    reasoningContent: 'Read carefully.',
    reasoningDurationMs: 240
  }
  expect(turn.live()).toMatchObject(expected)
  // No terminal reasoning or content: both have to survive finalization of the streaming message.
  turn.deliver({ type: 'done', delta: '', done: true, finishReason: 'stop' }, 970)
  await waitFor(async () => expect(await turn.stored()).toMatchObject(expected))
})

it('persists a provider summary carried only on the terminal IPC frame', async () => {
  const turn = await startTurn('reasoning-terminal')
  turn.deliver(
    { type: 'done', delta: '', done: true, content: 'Answer.', reasoningContent: 'Summary.' },
    0
  )
  await waitFor(async () =>
    expect(await turn.stored()).toMatchObject({
      role: 'assistant',
      content: 'Answer.',
      reasoningContent: 'Summary.'
    })
  )
})
