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

// Render churn of the page around its memoised message list: which renders reach the list, and
// how streamed deltas are committed. Hooks the page reads are stable, as in production
// (react-i18next caches `t`), so a list render here means one of its props really changed.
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
const hoisted = vi.hoisted(() => ({
  noop: () => undefined,
  listRenders: [] as Record<string, unknown>[]
}))
const translation = {
  t: (key: string) => key,
  i18n: { language: 'en', resolvedLanguage: 'en' }
}
const profiles = { availableProfiles: config.llm_config.api_profiles, remoteProfiles: [] }
const message = {
  notifySuccess: hoisted.noop,
  notifyError: hoisted.noop,
  notifyWarning: vi.fn(),
  notifyInfo: hoisted.noop
}
const configValue = {
  config,
  isReady: true,
  buildEnv: DEFAULT_BUILD_ENV,
  updateConfig: hoisted.noop
}
vi.mock('@renderer/hooks/useConfig', () => ({ useConfig: () => configValue }))
vi.mock('@renderer/hooks/useRuntimeMcpStatus', () => ({
  useRuntimeMcpStatus: () => ({ runtimeMcpStatus: null })
}))
vi.mock('@renderer/hooks/useMessage', () => ({ useMessage: () => message }))
vi.mock('react-i18next', () => ({ useTranslation: () => translation }))
vi.mock('./hooks/useChatProfiles', () => ({ useChatProfiles: () => profiles }))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))
vi.mock('./components/ChatMessageList', async () => {
  const { memo: memoise } = await import('react')
  const List = (props: { currentSession?: ChatSession; onRegenerateLatestReply?: () => void }) => {
    hoisted.listRenders.push({ ...props })
    return (
      <>
        <output data-testid="transcript" data-session={props.currentSession?.id}>
          {JSON.stringify(props.currentSession?.messages.at(-1) ?? null)}
        </output>
        {props.onRegenerateLatestReply ? (
          <button onClick={props.onRegenerateLatestReply}>Regenerate fixture</button>
        ) : null}
      </>
    )
  }
  return { default: memoise(List) }
})
vi.mock('./components/ChatComposer', async () => {
  const { memo } = await import('react')
  return {
    default: memo(function Composer({
      inputValue,
      onInputChange,
      onSend
    }: {
      inputValue: string
      onInputChange: (value: string) => void
      onSend: () => void
    }) {
      return (
        <>
          <input
            aria-label="Prompt"
            value={inputValue}
            onChange={(event) => onInputChange(event.target.value)}
          />
          <button onClick={onSend}>Send fixture</button>
        </>
      )
    })
  }
})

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
  hoisted.listRenders.length = 0
  message.notifyWarning.mockClear()
})

const sleep = (ms: number): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })

const changedKeys = (before: Record<string, unknown>, after: Record<string, unknown>): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => !Object.is(before[key], after[key])
  )

async function mountPage(scope: string, messages: ChatSession['messages'] = []) {
  type Receive = (frame: LLMChatStreamResp) => void
  const sinks: { receive: Receive; close: () => void }[] = []
  const stream = vi.fn((_request: unknown, sink: { onData: Receive }) => {
    return new Promise<void>((resolve) => {
      sinks.push({ receive: sink.onData, close: resolve })
    })
  })
  const empty = async () => ({ jobs: [], messages: [], entries: [], notes: [], skills: [] })
  const emptyService = new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : empty) })
  const llm = new Proxy(emptyService, {
    get: (target, key) => (key === 'chatStream' ? stream : Reflect.get(target, key))
  })
  const services = new Proxy({}, { get: (_, key) => (key === 'svcLLMProxy' ? llm : emptyService) })
  vi.stubGlobal('api', services)
  await saveSessionToDB(
    { id: 'thread', title: 'Fixture', profileId: 'fixture-model', messages },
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
  return {
    stream,
    live: () => JSON.parse(screen.getByTestId('transcript').textContent || 'null'),
    stored: async () => (await loadSessionFromDB('thread', scope))?.messages.at(-1),
    async send(text: string) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), {
        target: { value: text }
      })
      fireEvent.click(screen.getByText('Send fixture'))
      await waitFor(() => expect(sinks.length).toBeGreaterThan(0), { timeout: 5000 })
      const sink = sinks.at(-1)!
      // Each frame in its own act, as each IPC frame arrives in its own task.
      return {
        deliver(frame: LLMChatStreamResp) {
          act(() => {
            sink.receive(frame)
            if (frame.done) sink.close()
          })
        }
      }
    }
  }
}

const seeded: ChatSession['messages'] = [
  { role: 'user', content: 'Question' },
  { role: 'assistant', content: 'Answer' }
]

it('keeps the regenerate handler stable, so composer commits do not re-render the message list', async () => {
  await mountPage('render-churn-typing', seeded)
  await sleep(300)
  const regenerate = hoisted.listRenders.at(-1)?.onRegenerateLatestReply
  expect(regenerate).toBeTypeOf('function')
  const before = hoisted.listRenders.length
  const input = screen.getByRole('textbox', { name: 'Prompt' })
  for (const value of ['a', 'ab', 'abc']) {
    fireEvent.change(input, { target: { value } })
  }
  // Past the 80 ms composer commit and the 200 ms draft save.
  await sleep(450)
  const renders = hoisted.listRenders.slice(before - 1)
  for (let index = 1; index < renders.length; index += 1) {
    const changed = changedKeys(renders[index - 1], renders[index])
    // Every list render that remains has a real cause (the draft save replaces the session);
    // none is caused by a new regenerate handler alone.
    expect(changed).not.toContain('onRegenerateLatestReply')
    expect(changed.length).toBeGreaterThan(0)
  }
  // At most the draft save's session update reaches the list, not one render per commit.
  expect(renders.length - 1).toBeLessThanOrEqual(1)
  expect(hoisted.listRenders.at(-1)?.onRegenerateLatestReply).toBe(regenerate)
})

it('runs the latest regenerate body through the stable handler', async () => {
  await mountPage('render-churn-regen', seeded)
  await sleep(300)
  const tailBefore = hoisted.listRenders.at(-1)?.tail
  expect(tailBefore ?? null).toBeNull()
  fireEvent.click(screen.getByText('Regenerate fixture'))
  await waitFor(() => expect(hoisted.listRenders.at(-1)?.tail).toBeTruthy())
  expect(message.notifyWarning).not.toHaveBeenCalled()
})

it('commits the first delta at once and a burst of deltas in one throttled commit, with every delta kept', async () => {
  const page = await mountPage('render-churn-burst')
  const turn = await page.send('Stream please')
  // The burst arrives within one throttle window: freeze the clock, so a slow commit under load
  // cannot make a later frame look like a fresh leading edge.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  turn.deliver({ type: 'text-delta', delta: 'first', done: false })
  // Leading edge: the first delta is visible synchronously, as before.
  expect(page.live()).toMatchObject({ role: 'assistant', content: 'first' })
  const before = hoisted.listRenders.length
  let expected = 'first'
  for (let index = 0; index < 100; index += 1) {
    turn.deliver({ type: 'text-delta', delta: ` ${index}`, done: false })
    expected += ` ${index}`
  }
  // Without throttling each of these 100 frames would commit (and render the list) once.
  expect(hoisted.listRenders.length - before).toBeLessThanOrEqual(2)
  clock.mockRestore()
  await sleep(60)
  expect(page.live()).toMatchObject({ role: 'assistant', content: expected })
  expect(hoisted.listRenders.length - before).toBeLessThanOrEqual(3)
  turn.deliver({ type: 'done', delta: '', done: true, finishReason: 'stop' })
  await waitFor(async () => expect(await page.stored()).toMatchObject({ content: expected }))
  expect(page.live()).toMatchObject({ role: 'assistant', content: expected })
})

it('neither loses nor duplicates deferred text when the stream ends inside the window', async () => {
  const page = await mountPage('render-churn-done')
  const turn = await page.send('Stream please')
  turn.deliver({ type: 'text-delta', delta: 'Hello', done: false })
  turn.deliver({ type: 'text-delta', delta: ', ', done: false })
  turn.deliver({ type: 'text-delta', delta: 'world.', done: false })
  turn.deliver({ type: 'done', delta: '', done: true, finishReason: 'stop' })
  await waitFor(() => expect(page.live()).toMatchObject({ content: 'Hello, world.' }))
  // A pending throttled commit must not add anything after the final message.
  await sleep(80)
  expect(page.live()).toMatchObject({ role: 'assistant', content: 'Hello, world.' })
  await waitFor(async () => expect(await page.stored()).toMatchObject({ content: 'Hello, world.' }))
})
