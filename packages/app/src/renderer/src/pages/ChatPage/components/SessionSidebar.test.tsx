import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentType, ReactNode } from 'react'
import i18n from '../../../i18n'
import type { ChatSession } from '../chatStorage'
import SessionSidebar from './SessionSidebar'

// Every row renders exactly one ListItemText, so counting its renders counts row renders.
const rowRenders = vi.hoisted(() => ({ count: 0 }))
vi.mock('@mui/material', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mui/material')>()
  const Original = actual.ListItemText as unknown as ComponentType<Record<string, unknown>>
  const ListItemText = (props: Record<string, unknown>): ReactNode => {
    rowRenders.count += 1
    return <Original {...props} />
  }
  return { ...actual, ListItemText }
})

const CREATED_AT = Date.UTC(2026, 4, 17, 9, 41)

const makeSessions = (count: number): ChatSession[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `session-${index}`,
    title: `Title ${index}`,
    createdAt: CREATED_AT + index * 60_000,
    messages: [
      { role: 'user', content: `question ${index}` },
      { role: 'assistant', content: `answer ${index}` }
    ]
  })) as unknown as ChatSession[]

const withContent = (
  sessions: ChatSession[],
  index: number,
  update: (session: ChatSession) => ChatSession
): ChatSession[] => sessions.map((session, at) => (at === index ? update(session) : session))

const display = (title?: string | null): string => title || 'Untitled'

describe('SessionSidebar rows', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  afterEach(async () => {
    if (i18n.language !== 'zh-CN') await i18n.changeLanguage('zh-CN')
  })

  const setup = (sessions: ChatSession[], currentSessionId: string | null = 'session-0') => {
    const onSelectSession = vi.fn()
    const onDeleteSession = vi.fn()
    const props = {
      sessions,
      visibleSessions: sessions,
      currentSessionId,
      searchKeyword: '',
      onSearchChange: vi.fn(),
      onCreateSession: vi.fn(),
      onSelectSession,
      onDeleteSession,
      getDisplaySessionTitle: display
    }
    const view = render(<SessionSidebar {...props} />)
    return { view, props, onSelectSession, onDeleteSession }
  }

  it('re-renders no row when a new array only changes one session’s message content', () => {
    const sessions = makeSessions(200)
    const { view, props } = setup(sessions)
    expect(rowRenders.count).toBeGreaterThanOrEqual(200)
    rowRenders.count = 0
    // A streamed token: a new array, a new session object and messages, same count and title.
    const next = withContent(sessions, 0, (session) => ({
      ...session,
      messages: session.messages.map((message, index) =>
        index === session.messages.length - 1
          ? { ...message, content: `${String(message.content)} more` }
          : message
      )
    }))
    view.rerender(<SessionSidebar {...props} sessions={next} visibleSessions={next} />)
    expect(rowRenders.count).toBe(0)
    view.unmount()
  }, 20_000)

  it('re-renders only the rows whose count, title or selection changed', () => {
    const sessions = makeSessions(20)
    const { view, props } = setup(sessions)
    rowRenders.count = 0
    const counted = withContent(sessions, 3, (session) => ({
      ...session,
      messages: [...session.messages, { role: 'user', content: 'again' } as never]
    }))
    view.rerender(<SessionSidebar {...props} sessions={counted} visibleSessions={counted} />)
    expect(rowRenders.count).toBe(1)
    expect(screen.getByText('Title 3').closest('li')?.textContent).toContain('3')

    rowRenders.count = 0
    const renamed = withContent(counted, 5, (session) => ({ ...session, title: 'Renamed' }))
    view.rerender(<SessionSidebar {...props} sessions={renamed} visibleSessions={renamed} />)
    expect(rowRenders.count).toBe(1)
    expect(screen.getByText('Renamed')).toBeTruthy()

    rowRenders.count = 0
    view.rerender(
      <SessionSidebar
        {...props}
        sessions={renamed}
        visibleSessions={renamed}
        currentSessionId="session-7"
      />
    )
    // The old selection and the new one.
    expect(rowRenders.count).toBe(2)
    view.unmount()
  })

  it('selects on a row click and deletes without selecting', () => {
    const { view, onSelectSession, onDeleteSession } = setup(makeSessions(3))
    const row = screen.getByText('Title 2').closest('li') as HTMLElement
    fireEvent.click(screen.getByText('Title 2'))
    expect(onSelectSession).toHaveBeenCalledWith('session-2')
    onSelectSession.mockClear()
    fireEvent.click(within(row).getAllByRole('button').at(-1) as HTMLElement)
    expect(onDeleteSession).toHaveBeenCalledWith('session-2')
    expect(onSelectSession).not.toHaveBeenCalled()
    view.unmount()
  })

  it('shows the created date and time exactly as toLocaleDateString and toLocaleTimeString do', () => {
    const sessions = makeSessions(2)
    const { view } = setup(sessions)
    const date = new Date(sessions[1].createdAt as number)
    const expected = `${date.toLocaleDateString()} ${date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit'
    })}`
    const row = screen.getByText('Title 1').closest('li') as HTMLElement
    expect(within(row).getByText(expected)).toBeTruthy()
    view.unmount()
  })

  it('re-renders the memoised rows when the language changes', async () => {
    const { view } = setup(makeSessions(2))
    const row = (): HTMLElement => screen.getByText('Title 1').closest('li') as HTMLElement
    expect(row().textContent).toContain(i18n.t('chat.messages'))
    await act(async () => {
      await i18n.changeLanguage('en-US')
    })
    const english = i18n.t('chat.messages')
    expect(row().textContent).toContain(`2 ${english}`)
    view.unmount()
  })
})
