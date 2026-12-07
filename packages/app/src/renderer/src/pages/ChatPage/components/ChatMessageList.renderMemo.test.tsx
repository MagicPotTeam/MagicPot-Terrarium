import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { zhLocaleText } from '../../../testUtils/localeTranslator'
import ChatMessageList from './ChatMessageList'
import { appendAssistantDeltaToSession } from '../chatSessionUtils'
import { areAllChatPrismLanguagesLoaded, loadAllChatPrismLanguages } from './chatPrismLanguages'
import type { ChatSession } from '../chatStorage'
import type { ChatMessage } from '@shared/api/svcLLMProxy'

// What each list render costs: markdown parses, highlighted code blocks and message rows
// (every assistant row renders ChatToolCalls once).
const counts = vi.hoisted(() => ({ markdown: 0, prism: 0, assistantRows: 0 }))
// The length of the Markdown text each parse reads.
const parsedLengths = vi.hoisted((): number[] => [])

vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>()
  const { createElement } = await import('react')
  const CountingMarkdown = (props: Parameters<typeof actual.default>[0]) => {
    counts.markdown += 1
    parsedLengths.push(String(props.children ?? '').length)
    return createElement(actual.default, props)
  }
  return { ...actual, default: CountingMarkdown }
})
vi.mock('./chatPrismLanguages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chatPrismLanguages')>()
  const { createElement } = await import('react')
  const CountingPrism = (props: React.ComponentProps<typeof actual.ChatPrismLight>) => {
    counts.prism += 1
    return createElement(actual.ChatPrismLight, props)
  }
  return { ...actual, ChatPrismLight: CountingPrism }
})
vi.mock('./ChatToolCalls', () => ({
  default: () => {
    counts.assistantRows += 1
    return null
  }
}))

// A stable `t`, as react-i18next gives until the language changes.
const translate = (key: string, options?: Record<string, unknown>): string => {
  const template = (options?.defaultValue as string | undefined) ?? zhLocaleText(key)
  return template.replace(/{{(\w+)}}/g, (_match, name: string) => String(options?.[name] ?? ''))
}
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }))
const notifySuccess = vi.fn()
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifySuccess, notifyError: notifySuccess })
}))

type ListProps = React.ComponentProps<typeof ChatMessageList>

const lightTheme = createTheme()
const darkTheme = createTheme({ palette: { mode: 'dark' } })

const stableProps = {
  isLoading: false,
  editingMessageIndex: null,
  editingContent: '',
  onSetEditingIndex: vi.fn(),
  onSetEditingContent: vi.fn(),
  onSendEditedMessage: vi.fn(),
  onPreviewImage: vi.fn(),
  onImageContextMenu: vi.fn(),
  onDownloadAttachment: vi.fn(),
  onSendModelToDcc: vi.fn(),
  chatContainerRef: React.createRef<HTMLDivElement>(),
  messagesEndRef: React.createRef<HTMLDivElement>()
}

const view = (
  session: ChatSession,
  overrides: Partial<ListProps> = {},
  theme = lightTheme
): React.ReactElement => (
  <ThemeProvider theme={theme}>
    <ChatMessageList {...stableProps} currentSession={session} {...overrides} />
  </ThemeProvider>
)

const reply = (index: number): string =>
  [
    `Reply ${index} explains the change in a few sentences, with **bold** and \`inline\` code.`,
    '',
    '```ts',
    `export const value${index} = compute(${index}, { retries: 3 })`,
    `console.log(value${index})`,
    '```',
    '',
    '- first point',
    '- second point'
  ].join('\n')

const makeSession = (pairs: number, lastReply = reply(pairs - 1)): ChatSession => {
  const messages: ChatMessage[] = []
  for (let index = 0; index < pairs; index += 1) {
    messages.push({ role: 'user', content: `Question ${index}` })
    messages.push({ role: 'assistant', content: index === pairs - 1 ? lastReply : reply(index) })
  }
  return { id: 'memo-session', title: 'memo', messages }
}

const appendDelta = (session: ChatSession, delta: string): ChatSession =>
  appendAssistantDeltaToSession([session], { sessionId: session.id, delta })[0]

const resetCounts = () => {
  counts.markdown = 0
  counts.prism = 0
  counts.assistantRows = 0
  parsedLengths.length = 0
}

beforeEach(() => {
  resetCounts()
})

afterEach(() => {
  cleanup()
})

describe('ChatMessageList render cost', () => {
  it('highlights the preloaded grammars on the first render', () => {
    // Before anything loads the full grammar set (the lazy test below does).
    expect(areAllChatPrismLanguagesLoaded()).toBe(false)
    render(view(makeSession(1)))
    const code = screen.getByText(
      (_, element) => element?.tagName === 'CODE' && /value0/.test(element.textContent ?? '')
    )
    expect(code.querySelectorAll('span.token').length).toBeGreaterThan(3)
  })

  it('re-parses and re-renders only the streaming reply per token', () => {
    let session = makeSession(5, `${reply(4)}\n\nStreaming tail`)
    const { rerender } = render(view(session, { isLoading: true }))
    const firstBlock = document.querySelector('[data-chat-message-index="1"] code')!.parentElement!
    const firstBlockHtml = firstBlock.outerHTML
    resetCounts()
    for (const delta of [' one', ' two', ' three']) {
      session = appendDelta(session, delta)
      rerender(view(session, { isLoading: true }))
    }
    // One parse of the streaming reply per token; its finished code block is not highlighted again.
    expect(counts.markdown).toBe(3)
    expect(counts.prism).toBe(0)
    expect(counts.assistantRows).toBe(3)
    expect(screen.getByText(/Streaming tail one two three/)).toBeTruthy()
    // Unchanged rows keep exactly their output.
    expect(
      document.querySelector('[data-chat-message-index="1"] code')!.parentElement!.outerHTML
    ).toBe(firstBlockHtml)
  })

  it('renders no row on scroll and resize events while the list is not virtualized', () => {
    render(view(makeSession(10)))
    const list = screen.getByTestId('chat-message-list')
    resetCounts()
    for (let index = 0; index < 20; index += 1) {
      list.scrollTop = index * 10
      fireEvent.scroll(list)
    }
    for (let index = 0; index < 5; index += 1) fireEvent(window, new Event('resize'))
    expect(counts).toEqual({ markdown: 0, prism: 0, assistantRows: 0 })
  })

  it('passes a new active state to code blocks without parsing or highlighting again', () => {
    const session = makeSession(3)
    const { rerender } = render(view(session, { active: true }))
    const copyButtons = () => screen.getAllByRole('button', { name: 'Copy code' })
    expect(copyButtons().every((button) => !button.hasAttribute('disabled'))).toBe(true)
    resetCounts()
    rerender(view(session, { active: false }))
    expect(counts.markdown).toBe(0)
    expect(counts.prism).toBe(0)
    expect(copyButtons().length).toBe(3)
    expect(copyButtons().every((button) => button.hasAttribute('disabled'))).toBe(true)
  })

  it('updates the code colours when the theme changes', () => {
    const session = makeSession(1)
    const { rerender } = render(view(session))
    const pre = () =>
      [...document.querySelectorAll('code')].find((code) =>
        code.textContent?.includes('export const')
      )!.parentElement as HTMLElement
    expect(pre().style.backgroundColor).toBe('rgb(255, 255, 255)')
    const lightHtml = pre().innerHTML
    rerender(view(session, {}, darkTheme))
    expect(pre().style.backgroundColor).toBe('rgb(30, 30, 30)')
    expect(pre().innerHTML).not.toBe(lightHtml)
  })

  it('renders only the streaming row of a virtualized list per token', () => {
    let session = makeSession(25)
    const { rerender } = render(view(session, { isLoading: true }))
    expect(document.querySelector('[data-chat-message-index="49"]')).not.toBeNull()
    resetCounts()
    session = appendDelta(session, ' more')
    rerender(view(session, { isLoading: true }))
    expect(counts.assistantRows).toBe(1)
    expect(counts.markdown).toBe(1)
  })

  it('starts a list that becomes virtualized from its current scroll position', () => {
    const container = { height: 600 }
    const session = makeSession(20)
    const { rerender } = render(view(session))
    const list = screen.getByTestId('chat-message-list')
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => container.height })
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 41 * 112 })
    list.scrollTop = 40 * 112 - container.height
    fireEvent.scroll(list)
    resetCounts()
    const longer: ChatSession = {
      ...session,
      messages: [...session.messages, { role: 'user', content: 'Question 20' }]
    }
    rerender(view(longer))
    // The window is around the end at once: no rows from the top are mounted on the way.
    expect(screen.getByTestId('chat-virtual-top-spacer')).toBeTruthy()
    expect(document.querySelector('[data-chat-message-index="40"]')).not.toBeNull()
    expect(document.querySelector('[data-chat-message-index="0"]')).toBeNull()
    expect(counts.assistantRows).toBe(0)
  })

  it('renders a long streaming reply in blocks with the same result as whole', () => {
    const paragraphs = Array.from(
      { length: 40 },
      (_, index) =>
        `Paragraph ${index} has enough words to make the reply long, with **bold**, a [link](https://example.com/${index}) and \`code\`.`
    )
    const code = (index: number) => ['```ts', `const block${index} = ${index}`, '```'].join('\n')
    const longReply = [
      '# Long reply',
      ...paragraphs.slice(0, 10),
      code(1),
      '| a | b |\n| --- | --- |\n| 1 | 2 |',
      ...paragraphs.slice(10, 20),
      '> quoted\n> > nested',
      code(2),
      ...paragraphs.slice(20, 30),
      code(3),
      ...paragraphs.slice(30),
      '1. one\n\n2. two',
      'Tail'
    ].join('\n\n')
    expect(longReply.length).toBeGreaterThan(4000)
    const props = { columnStyle: true, isLoading: true }
    let session = makeSession(1, longReply)
    const { rerender, unmount } = render(view(session, props))
    // A reply that is not growing (yet) is rendered whole.
    expect(counts.markdown).toBe(1)
    // The reply goes to blocks once it grows while loading.
    session = appendDelta(session, ' then')
    rerender(view(session, props))
    resetCounts()
    for (const delta of [' grows', ' word', ' by', ' word.']) {
      session = appendDelta(session, delta)
      rerender(view(session, props))
    }
    // Only the last block is parsed per token, and no finished code block is highlighted again.
    expect(counts.markdown).toBe(4)
    expect(counts.prism).toBe(0)
    // Each of those parses reads the last block only, not the whole reply.
    expect(parsedLengths).toHaveLength(4)
    for (const length of parsedLengths) expect(length).toBeLessThan(longReply.length / 20)
    const body = () => document.querySelector('.chat-md-body')!.innerHTML
    const streamingHtml = body()

    rerender(view(session, { ...props, isLoading: false }))
    const finishedHtml = body()
    unmount()
    render(view(session, { columnStyle: true, isLoading: false }))
    // The finished reply is today's whole-document render, and so was the streaming one.
    expect(finishedHtml).toBe(body())
    expect(streamingHtml).toBe(body())
  })

  it('shows a grammar outside the preloaded set as text, then highlights it', async () => {
    const session = makeSession(1, '```haskell\nmain :: IO ()\nmain = putStrLn "hi"\n```')
    render(view(session))
    const code = () => document.querySelector('code') as HTMLElement
    expect(code().textContent).toBe('main :: IO ()\nmain = putStrLn "hi"')
    expect(code().querySelector('span.token')).toBeNull()
    await act(async () => {
      await loadAllChatPrismLanguages()
    })
    expect(code().textContent).toBe('main :: IO ()\nmain = putStrLn "hi"')
    expect(code().querySelectorAll('span.token').length).toBeGreaterThan(3)
  })
})
