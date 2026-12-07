import React from 'react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { zhLocaleText } from '../../../testUtils/localeTranslator'
import ChatMessageList from './ChatMessageList'
import { areAllChatPrismLanguagesLoaded } from './chatPrismLanguages'
import type { ChatSession } from '../chatStorage'

// The chunk with every grammar: fails while `fail` is set, and counts the attempts to load it.
const chunk = vi.hoisted(() => ({ fail: true, attempts: 0 }))
vi.mock('react-syntax-highlighter/dist/esm/prism', async (importOriginal) => {
  chunk.attempts += 1
  if (chunk.fail) throw new Error('grammar chunk failed to load')
  return importOriginal()
})
vi.mock('./ChatToolCalls', () => ({ default: () => null }))
const translate = (key: string, options?: Record<string, unknown>): string =>
  (options?.defaultValue as string | undefined) ?? zhLocaleText(key)
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() })
}))

const theme = createTheme()
const view = (reply: string, isLoading = false): React.ReactElement => {
  const session: ChatSession = {
    id: 'prism-load',
    title: 'prism load',
    messages: [
      { role: 'user', content: 'Question' },
      { role: 'assistant', content: reply }
    ]
  }
  return (
    <ThemeProvider theme={theme}>
      <ChatMessageList
        currentSession={session}
        isLoading={isLoading}
        editingMessageIndex={null}
        editingContent=""
        onSetEditingIndex={vi.fn()}
        onSetEditingContent={vi.fn()}
        onSendEditedMessage={vi.fn()}
        onPreviewImage={vi.fn()}
        onImageContextMenu={vi.fn()}
        onDownloadAttachment={vi.fn()}
        onSendModelToDcc={vi.fn()}
        chatContainerRef={React.createRef<HTMLDivElement>()}
        messagesEndRef={React.createRef<HTMLDivElement>()}
      />
    </ThemeProvider>
  )
}

const HASKELL = '```haskell\nmain :: IO ()\nmain = putStrLn "hi"\n```'
// `r` is not preloaded, and is the start of preloaded names (ruby, rust...).
const R_BLOCK = '```r\nx <- c(1, 2)\nprint(x)\n```'
const code = () => document.querySelector('code') as HTMLElement
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)))

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => unhandled.push(reason)
beforeAll(() => {
  process.on('unhandledRejection', onUnhandled)
})
afterAll(() => {
  process.off('unhandledRejection', onUnhandled)
})
afterEach(() => {
  cleanup()
})

describe('ChatMessageList lazy grammar loading', () => {
  it('asks for the full set at once for a finished reply, even with a partial-looking name', async () => {
    render(view(R_BLOCK))
    await flush()
    expect(chunk.attempts).toBe(1)
    // The load failed: the code stays plain text, and nothing is left unhandled.
    expect(code().textContent).toBe('x <- c(1, 2)\nprint(x)')
    expect(code().querySelector('span.token')).toBeNull()
    expect(areAllChatPrismLanguagesLoaded()).toBe(false)
    expect(unhandled).toEqual([])
  })

  it('waits a moment before asking for a language name that may still be streaming', async () => {
    const before = chunk.attempts
    render(view(`Streaming\n\n${R_BLOCK}`, true))
    await flush()
    expect(chunk.attempts).toBe(before)
    await waitFor(() => expect(chunk.attempts).toBe(before + 1))
    expect(code().querySelector('span.token')).toBeNull()
    expect(unhandled).toEqual([])
  })

  it('tries again on a later mount and highlights once the set loads', async () => {
    render(view(HASKELL))
    await flush()
    const failedAttempts = chunk.attempts
    expect(code().querySelector('span.token')).toBeNull()
    cleanup()
    chunk.fail = false
    render(view(HASKELL))
    await waitFor(() => expect(code().querySelectorAll('span.token').length).toBeGreaterThan(3))
    expect(chunk.attempts).toBe(failedAttempts + 1)
    expect(code().textContent).toBe('main :: IO ()\nmain = putStrLn "hi"')
    expect(areAllChatPrismLanguagesLoaded()).toBe(true)
    expect(unhandled).toEqual([])
  })
})
