import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatMessageList from './ChatMessageList'
import type { ChatSession } from '../chatStorage'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() })
}))

const REASON = 'not available here'
const session: ChatSession = {
  id: 'one',
  title: 'One',
  messages: [
    { role: 'user', content: 'Question' },
    { role: 'assistant', content: 'Answer' }
  ]
}
const renderList = (columnStyle: boolean, historyChangeUnavailable?: string) => {
  const onEdit = vi.fn()
  const onRegenerate = vi.fn()
  render(
    <ThemeProvider theme={createTheme()}>
      <ChatMessageList
        columnStyle={columnStyle}
        currentSession={session}
        isLoading={false}
        editingMessageIndex={null}
        editingContent=""
        onSetEditingIndex={onEdit}
        onSetEditingContent={vi.fn()}
        onSendEditedMessage={vi.fn()}
        onPreviewImage={vi.fn()}
        onImageContextMenu={vi.fn()}
        onDownloadAttachment={vi.fn()}
        onSendModelToDcc={vi.fn()}
        onRegenerateLatestReply={onRegenerate}
        historyChangeUnavailable={historyChangeUnavailable}
        chatContainerRef={React.createRef<HTMLDivElement>()}
        messagesEndRef={React.createRef<HTMLDivElement>()}
      />
    </ThemeProvider>
  )
  return {
    onEdit,
    onRegenerate,
    edit: screen.getByRole('button', { name: 'chat.edit_message' }),
    regenerate: screen.getByRole('button', { name: 'chat.regenerate_reply' })
  }
}

afterEach(cleanup)

describe.each([
  ['the Agent column', true],
  ['the chat page', false]
])('edit and regenerate buttons in %s', (_label, columnStyle) => {
  it('are off and say why when the history cannot be changed', async () => {
    const { edit, regenerate, onEdit, onRegenerate } = renderList(columnStyle, REASON)
    for (const button of [edit, regenerate]) {
      expect(button).toBeDisabled()
      fireEvent.click(button)
      const wrapper = button.parentElement
      if (!wrapper) throw new Error('The button has no wrapper.')
      fireEvent.mouseOver(wrapper)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON)
      fireEvent.mouseLeave(wrapper)
    }
    expect(onEdit).not.toHaveBeenCalled()
    expect(onRegenerate).not.toHaveBeenCalled()
  })

  it('work as before without a reason', () => {
    const { edit, regenerate, onEdit, onRegenerate } = renderList(columnStyle)
    for (const button of [edit, regenerate]) {
      expect(button).toBeEnabled()
      expect(button.parentElement?.tagName).toBe('DIV')
      fireEvent.click(button)
    }
    expect(onEdit).toHaveBeenCalledWith(0)
    expect(onRegenerate).toHaveBeenCalledTimes(1)
  })
})
