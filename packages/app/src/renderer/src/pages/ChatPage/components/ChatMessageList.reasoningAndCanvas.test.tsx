import React from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatMessageList from './ChatMessageList'
import type { ChatAttachment, ChatMessage } from '@shared/api/svcLLMProxy'
import type { ChatSession } from '../chatStorage'
import { formatToolDurationMs } from '../chatToolCallDisplay'
import { getAgentColumnTokens } from '@renderer/components/agentColumnTokens'
import zhRenderer from '@shared/locales/zh-CN/renderer.json'
import enRenderer from '@shared/locales/en-US/renderer.json'

// The real list with the real Chinese strings; only i18n, notifications and the jsdom
// clipboard are doubles. A missing locale key renders as the bare key and fails the test.
const { notifySuccessMock, notifyErrorMock } = vi.hoisted(() => ({
  notifySuccessMock: vi.fn(),
  notifyErrorMock: vi.fn()
}))

const lookup = (locale: unknown, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale)

const translate = (key: string, options?: Record<string, unknown>) => {
  const value = lookup(zhRenderer, key)
  const template =
    typeof value === 'string' ? value : ((options?.defaultValue as string | undefined) ?? key)
  return template.replace(/{{(\w+)}}/g, (_match, name: string) => String(options?.[name] ?? ''))
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifySuccess: notifySuccessMock, notifyError: notifyErrorMock })
}))

const theme = createTheme({ palette: { mode: 'dark' } })
const tokens = getAgentColumnTokens(theme)
const writeTextMock = vi.fn<(text: string) => Promise<void>>()
let clipboardDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  notifySuccessMock.mockReset()
  notifyErrorMock.mockReset()
  writeTextMock.mockReset().mockResolvedValue(undefined)
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: writeTextMock }
  })
})
afterEach(() => {
  cleanup()
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

const THINKING = '思考中...'
const THOUGHT = '已思考'
const thoughtFor = (ms: number) => `已思考 ${formatToolDurationMs(ms)}`
const COPY_REPLY = zhRenderer.chat.copy_reply
const PLACE_ON_CANVAS = '贴到画布'

const sessionOf = (...messages: ChatMessage[]): ChatSession => ({
  id: 'reasoning-canvas',
  title: 'Reasoning and canvas',
  messages: [{ role: 'user', content: 'Draw a cat' }, ...messages]
})

const renderList = (
  session: ChatSession,
  options: {
    columnStyle?: boolean
    isLoading?: boolean
    onPlaceAttachmentOnCanvas?: (attachments: readonly ChatAttachment[]) => void
  } = {}
) => {
  const props = {
    columnStyle: options.columnStyle ?? true,
    currentSession: session,
    isLoading: options.isLoading ?? false,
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
    messagesEndRef: React.createRef<HTMLDivElement>(),
    ...(options.onPlaceAttachmentOnCanvas
      ? { onPlaceAttachmentOnCanvas: options.onPlaceAttachmentOnCanvas }
      : {})
  }
  return render(
    <ThemeProvider theme={theme}>
      <ChatMessageList {...props} />
    </ThemeProvider>
  )
}

const toggle = () => screen.getByTestId('chat-reasoning-toggle')
const markdown = () => screen.getByTestId('assistant-markdown-content')

const clickCopyReply = async () => {
  const actions = screen.getByTestId('assistant-reply-actions')
  await act(async () => {
    fireEvent.click(within(actions).getByRole('button', { name: COPY_REPLY }))
    await Promise.resolve()
  })
}

describe('locale keys for 1.0.122', () => {
  it.each([
    ['chat.reasoning.thinking', '思考中...', 'Thinking...'],
    ['chat.reasoning.thought', '已思考', 'Thought process'],
    ['chat.reasoning.thought_for', '已思考 {{duration}}', 'Thought for {{duration}}'],
    ['chat.place_on_canvas', '贴到画布', 'Place on canvas'],
    ['chat.placed_on_canvas', '已贴入画布', 'Placed on canvas'],
    ['chat.canvas_selection.count', '已选画布 {{count}} 项', '{{count}} canvas items selected'],
    ['chat.canvas_selection.attach', '引用到对话', 'Add to chat']
  ])('%s exists in zh-CN and en-US', (key, zh, en) => {
    expect(lookup(zhRenderer, key)).toBe(zh)
    expect(lookup(enRenderer, key)).toBe(en)
  })
})

describe('ChatMessageList reasoning block', () => {
  it('is collapsed by default and labelled with the formatted thinking duration', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'Final answer',
        reasoningContent: 'I compared both options.',
        reasoningDurationMs: 37_100
      })
    )

    const button = toggle()
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).toHaveTextContent(thoughtFor(37_100))
    expect(screen.queryByTestId('chat-reasoning-content')).toBeNull()
    expect(screen.queryByText('I compared both options.')).toBeNull()
    expect(markdown()).toHaveTextContent('Final answer')
  })

  it('expands on click to show the reasoning, and collapses again', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'Final answer',
        reasoningContent: 'Line one\nLine two',
        reasoningDurationMs: 4_200
      })
    )

    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    const body = screen.getByTestId('chat-reasoning-content')
    expect(body.textContent).toContain('Line one\nLine two')
    expect(markdown()).not.toHaveTextContent('Line one')

    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('chat-reasoning-content')).toBeNull()
  })

  it('says only "已思考" without a duration, and for a duration under 100ms', () => {
    renderList(
      sessionOf(
        { role: 'assistant', content: 'First', reasoningContent: 'No timing' },
        { role: 'user', content: 'Again' },
        { role: 'assistant', content: 'Second', reasoningContent: 'Fast', reasoningDurationMs: 99 }
      )
    )
    const toggles = screen.getAllByTestId('chat-reasoning-toggle')
    expect(toggles).toHaveLength(2)
    for (const button of toggles) {
      expect(button.textContent?.trim()).toBe(THOUGHT)
    }
  })

  it('uses the duration label from 100ms on', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'A',
        reasoningContent: 'R',
        reasoningDurationMs: 100
      })
    )
    expect(toggle()).toHaveTextContent(thoughtFor(100))
  })

  it('shows "思考中..." while an unclosed <think> streams, with no raw tag in the answer', () => {
    const view = renderList(
      sessionOf({ role: 'assistant', content: '<think>Still weighing the options' }),
      { isLoading: true }
    )

    expect(toggle()).toHaveTextContent(THINKING)
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    const parts = screen.getByTestId('assistant-message-parts')
    expect(parts.textContent).not.toContain('<think>')
    expect(view.container.textContent).not.toContain('Still weighing the options')

    fireEvent.click(toggle())
    expect(screen.getByTestId('chat-reasoning-content')).toHaveTextContent(
      'Still weighing the options'
    )
  })

  it('shows "思考中..." while structured reasoning streams before any answer', () => {
    renderList(
      sessionOf({ role: 'assistant', content: '', reasoningContent: 'Planning the reply' }),
      { isLoading: true }
    )
    expect(toggle()).toHaveTextContent(THINKING)
  })

  it('is not "thinking" once the message has finished streaming', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'Done',
        reasoningContent: 'R',
        reasoningDurationMs: 1500
      }),
      { isLoading: false }
    )
    expect(toggle()).not.toHaveTextContent(THINKING)
    expect(toggle()).toHaveTextContent(thoughtFor(1500))
  })

  it('renders a closed <think> block as reasoning and only the rest as the answer', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: '<think>Hidden chain</think>\n\n**Visible** answer'
      })
    )

    expect(markdown()).toHaveTextContent('Visible answer')
    expect(markdown()).not.toHaveTextContent('Hidden chain')
    expect(markdown().textContent).not.toMatch(/<\/?think>/)
    fireEvent.click(toggle())
    expect(screen.getByTestId('chat-reasoning-content')).toHaveTextContent('Hidden chain')
  })

  it('copies only the clean visible answer: no <think> block and no reasoningContent', async () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: '<think>Secret plan</think>\n\nClean answer',
        reasoningContent: 'Structured summary',
        reasoningDurationMs: 2_000
      })
    )

    await clickCopyReply()
    expect(writeTextMock).toHaveBeenCalledTimes(1)
    const copied = writeTextMock.mock.calls[0][0]
    expect(copied).toBe('Clean answer')
    expect(copied).not.toContain('<think>')
    expect(copied).not.toContain('Secret plan')
    expect(copied).not.toContain('Structured summary')
  })

  it('shows one block for identical reasoningContent and <think> text', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: '<think>Same idea</think>Answer',
        reasoningContent: 'Same idea'
      })
    )
    expect(screen.getAllByTestId('chat-reasoning-toggle')).toHaveLength(1)
    fireEvent.click(toggle())
    expect(screen.getByTestId('chat-reasoning-content').textContent?.trim()).toBe('Same idea')
  })

  it('sits above the tool calls inside assistant-message-parts', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'Answer',
        reasoningContent: 'Why the tool',
        toolHistory: [
          {
            runId: 'run',
            toolCallId: 'call-1',
            toolName: 'grep',
            args: { path: 'src/a.ts' },
            status: 'completed',
            content: 'RESULT'
          }
        ]
      })
    )
    const parts = screen.getByTestId('assistant-message-parts')
    expect(parts).toContainElement(toggle())
    const line = parts.querySelector('[data-chat-tool-line]')
    expect(line).not.toBeNull()
    expect(toggle().compareDocumentPosition(line!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it.each([
    ['plain text', { role: 'assistant', content: 'Just an answer' }],
    ['blank reasoningContent', { role: 'assistant', content: 'Answer', reasoningContent: '   ' }],
    ['an inline <think> mention', { role: 'assistant', content: 'Use a <think> tag like this.' }]
  ] as Array<[string, ChatMessage]>)('renders no block for %s', (_name, message) => {
    renderList(sessionOf(message))
    expect(screen.queryByTestId('chat-reasoning-toggle')).toBeNull()
  })

  it('copies plain answers unchanged', async () => {
    renderList(sessionOf({ role: 'assistant', content: 'Plain **markdown** answer' }))
    await clickCopyReply()
    expect(writeTextMock).toHaveBeenCalledWith('Plain **markdown** answer')
  })

  it('uses the column tokens for the toggle and the expanded body', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'A',
        reasoningContent: 'R',
        reasoningDurationMs: 500
      })
    )
    expect(toggle()).toHaveStyle({
      minHeight: '28px',
      padding: '5px 10px',
      borderRadius: `${tokens.radius.content}px`
    })
    fireEvent.click(toggle())
    expect(screen.getByTestId('chat-reasoning-content')).toHaveStyle({
      maxHeight: '14rem',
      overflowY: 'auto',
      fontSize: '12px',
      whiteSpace: 'pre-wrap'
    })
  })

  it('also renders, collapsed, outside the Agent column', () => {
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'A',
        reasoningContent: 'R',
        reasoningDurationMs: 500
      }),
      { columnStyle: false }
    )
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(toggle()).toHaveStyle({ borderRadius: '8px' })
  })
})

describe('ChatMessageList place-on-canvas action', () => {
  const image: ChatAttachment = { type: 'image', url: 'local-media://cat.png', fileName: 'cat.png' }
  const video: ChatAttachment = { type: 'video', url: 'local-media://cat.mp4', fileName: 'cat.mp4' }
  const model: ChatAttachment = {
    type: 'model3d',
    url: 'local-media://cat.glb',
    fileName: 'cat.glb'
  }
  const file: ChatAttachment = {
    type: 'file',
    url: 'local-media://notes.pdf',
    fileName: 'notes.pdf'
  }
  const placeButton = () => screen.getByTestId('assistant-place-on-canvas-btn')

  it('appears in the reply actions of an image reply and places that image', () => {
    const onPlace = vi.fn()
    renderList(sessionOf({ role: 'assistant', content: 'Here is the cat', attachments: [image] }), {
      onPlaceAttachmentOnCanvas: onPlace
    })

    const actions = screen.getByTestId('assistant-reply-actions')
    expect(actions).toContainElement(placeButton())
    expect(placeButton()).toHaveAttribute('aria-label', PLACE_ON_CANVAS)
    expect(within(placeButton()).getByTestId('AddPhotoAlternateOutlinedIcon')).toBeInTheDocument()

    fireEvent.click(placeButton())
    expect(onPlace).toHaveBeenCalledTimes(1)
    expect(onPlace.mock.calls[0][0]).toEqual([image])
  })

  it('passes only the placeable media of a mixed reply', () => {
    const onPlace = vi.fn()
    renderList(
      sessionOf({
        role: 'assistant',
        content: 'Assets',
        attachments: [image, file, video, model]
      }),
      { onPlaceAttachmentOnCanvas: onPlace }
    )

    fireEvent.click(placeButton())
    const placed = onPlace.mock.calls[0][0] as ChatAttachment[]
    expect(placed).toHaveLength(3)
    expect(placed).toEqual(expect.arrayContaining([image, video, model]))
    expect(placed.some((attachment) => attachment.type === 'file')).toBe(false)
  })

  it.each([
    ['video', video],
    ['model3d', model]
  ])('appears for a %s reply without any text', (_type, attachment) => {
    const onPlace = vi.fn()
    renderList(sessionOf({ role: 'assistant', content: '', attachments: [attachment] }), {
      onPlaceAttachmentOnCanvas: onPlace
    })

    fireEvent.click(placeButton())
    expect(onPlace).toHaveBeenCalledWith([attachment])
  })

  it('never places attachments hidden from the chat view', () => {
    const onPlace = vi.fn()
    const hidden: ChatAttachment = {
      ...image,
      url: 'local-media://hidden.png',
      hiddenFromChatView: true
    }
    renderList(sessionOf({ role: 'assistant', content: 'One', attachments: [hidden, video] }), {
      onPlaceAttachmentOnCanvas: onPlace
    })
    fireEvent.click(placeButton())
    expect(onPlace).toHaveBeenCalledWith([video])
  })

  it('still offers the manual place-on-canvas action for a display-only canvas_image attachment', () => {
    const onPlace = vi.fn()
    const displayOnly: ChatAttachment = {
      type: 'image',
      url: 'local-media://pic.png',
      fileName: 'canvas-image.png',
      metadata: { source: 'canvas_image', displayOnly: true }
    }
    renderList(
      sessionOf({ role: 'assistant', content: 'Here is the picture', attachments: [displayOnly] }),
      { onPlaceAttachmentOnCanvas: onPlace }
    )
    fireEvent.click(placeButton())
    expect(onPlace).toHaveBeenCalledWith([displayOnly])
  })

  it.each([
    ['a text-only reply', { role: 'assistant', content: 'Only words' }],
    ['a file-only reply', { role: 'assistant', content: 'See file', attachments: [file] }],
    [
      'a reply with only hidden media',
      {
        role: 'assistant',
        content: 'Hidden',
        attachments: [{ ...image, hiddenFromChatView: true }]
      }
    ]
  ] as Array<[string, ChatMessage]>)('is absent for %s', (_name, message) => {
    renderList(sessionOf(message), { onPlaceAttachmentOnCanvas: vi.fn() })
    expect(screen.queryByTestId('assistant-place-on-canvas-btn')).toBeNull()
  })

  it('is absent without onPlaceAttachmentOnCanvas, even for media replies', () => {
    renderList(sessionOf({ role: 'assistant', content: 'Cat', attachments: [image, video] }))
    expect(screen.queryByTestId('assistant-place-on-canvas-btn')).toBeNull()
  })

  it('is absent from user messages with images', () => {
    renderList(
      {
        id: 'user-image',
        title: 'User image',
        messages: [{ role: 'user', content: 'Mine', attachments: [image] }]
      },
      { onPlaceAttachmentOnCanvas: vi.fn() }
    )
    expect(screen.queryByTestId('assistant-place-on-canvas-btn')).toBeNull()
  })

  it('keeps every column reply action 22px square with a 4px radius', () => {
    renderList(sessionOf({ role: 'assistant', content: 'Cat', attachments: [image] }), {
      onPlaceAttachmentOnCanvas: vi.fn()
    })
    const actions = screen.getByTestId('assistant-reply-actions')
    const buttons = within(actions).getAllByRole('button')
    expect(buttons).toContain(placeButton())
    for (const button of buttons) {
      expect(button).toHaveStyle({ width: '22px', height: '22px', borderRadius: '4px' })
    }
  })

  it('offers one button per media reply, each placing its own media', () => {
    const onPlace = vi.fn()
    renderList(
      sessionOf(
        { role: 'assistant', content: 'First', attachments: [image] },
        { role: 'user', content: 'Now a video' },
        { role: 'assistant', content: 'Second', attachments: [video] }
      ),
      { onPlaceAttachmentOnCanvas: onPlace }
    )
    const buttons = screen.getAllByTestId('assistant-place-on-canvas-btn')
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[1])
    expect(onPlace).toHaveBeenLastCalledWith([video])
    fireEvent.click(buttons[0])
    expect(onPlace).toHaveBeenLastCalledWith([image])
  })
})
