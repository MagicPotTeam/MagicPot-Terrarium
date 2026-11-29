import React, { useState } from 'react'
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  act
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GoalEntry from './AgentThreadGoalEntry'
import type { AgentGoalView } from '@shared/api/agentThreadGoal'

const h = vi.hoisted(() => ({ revision: vi.fn(), bind: vi.fn(), list: vi.fn(), mutate: vi.fn() }))

vi.mock('../../../utils/windowUtils', () => ({
  api: () => ({
    svcLLMProxy: {
      agentGoalScopeRevision: h.revision,
      setAgentGoalScope: h.bind,
      listAgentGoals: h.list,
      mutateAgentGoal: h.mutate
    }
  })
}))

describe('thread goal entry', () => {
  type EntryProps = Omit<React.ComponentProps<typeof GoalEntry>, 'open' | 'onClose'>
  /** Stands in for ChatPage: "/goal" opens the view, the view asks to be closed. */
  function AgentThreadGoalEntry(props: EntryProps) {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>run /goal</button>
        <GoalEntry {...props} open={open} onClose={() => setOpen(false)} />
      </>
    )
  }
  const route = {
    channel: 'canvas',
    scopeType: 'thread',
    scopeId: 'project',
    threadId: 'pane'
  } as const
  const empty = { revision: 0, goals: [], untrustedData: true, grantsPermission: false }
  const props = { route, conversationId: 'first', active: true, remote: false }
  beforeEach(() => {
    vi.clearAllMocks()
    h.mutate.mockReset()
    h.revision.mockReset().mockResolvedValue({ revision: 0 })
    h.bind.mockReset().mockResolvedValue({ documentToken: 'token' })
    h.list.mockReset().mockResolvedValue(empty)
  })
  afterEach(async () => {
    cleanup()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('opens the real host for the current thread, and closes its binding', async () => {
    render(<AgentThreadGoalEntry {...props} />)
    expect(h.revision).not.toHaveBeenCalled()
    expect(screen.queryByTestId('agent-goal-view')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Goals' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
    await screen.findByText('No goals yet.')
    expect(h.list).toHaveBeenCalledWith({ route, conversationId: 'first', documentToken: 'token' })
    fireEvent.click(screen.getByRole('button', { name: 'Close goals' }))
    expect(screen.queryByLabelText('Thread goals')).toBeNull()
    await waitFor(() =>
      expect(h.bind).toHaveBeenCalledWith(
        expect.objectContaining({ route, conversationId: 'first', active: false })
      )
    )
  })
  it('reports a close by the person (button or Escape) as dismissed, and a stale close as not', async () => {
    const onClose = vi.fn()
    const page = render(<GoalEntry {...props} open onClose={onClose} />)
    await screen.findByText('No goals yet.')
    const view = screen.getByTestId('agent-goal-view')
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close goals' }), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close goals' }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenLastCalledWith(true)
    // Other keys, an input method's Escape and an Escape another handler consumed do not close.
    fireEvent.keyDown(view, { key: 'Enter' })
    fireEvent.keyDown(view, { key: 'Escape', isComposing: true })
    const consumed = createEvent.keyDown(view, { key: 'Escape' })
    consumed.preventDefault()
    fireEvent(view, consumed)
    expect(onClose).toHaveBeenCalledTimes(2)
    // The conversation changed under the open view: it asks to be closed, but nobody dismissed it.
    page.rerender(<GoalEntry {...props} conversationId="second" open onClose={onClose} />)
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(3))
    expect(onClose).toHaveBeenLastCalledWith()
  })
  it('in the Agent column draws the records into the body of a card, without a close button', async () => {
    const onClose = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      // The card is not there yet: nothing is drawn and nothing is bound.
      const page = render(<GoalEntry {...props} open onClose={onClose} cardHost={null} />)
      expect(h.revision).not.toHaveBeenCalled()
      page.rerender(<GoalEntry {...props} open onClose={onClose} cardHost={host} />)
      await screen.findByText('No goals yet.')
      expect(host).toContainElement(screen.getByRole('region', { name: 'Thread goals' }))
      expect(screen.queryByTestId('agent-goal-view')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Close goals' })).toBeNull()
      // The card names the view: the records do not repeat the heading.
      expect(screen.queryByText('Thread goals')).toBeNull()
      // A card has no close: Escape inside it does nothing.
      fireEvent.keyDown(screen.getByRole('button', { name: 'Create draft' }), { key: 'Escape' })
      expect(onClose).not.toHaveBeenCalled()
      // The conversation changed under the card: the view still asks to be closed.
      page.rerender(
        <GoalEntry {...props} conversationId="second" open onClose={onClose} cardHost={host} />
      )
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      expect(onClose).toHaveBeenLastCalledWith()
      expect(host).toBeEmptyDOMElement()
    } finally {
      host.remove()
    }
  })
  it('stays closed for remote, inactive or missing conversation and never binds these', async () => {
    const page = render(<AgentThreadGoalEntry {...props} remote />)
    fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
    page.rerender(<AgentThreadGoalEntry {...props} active={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
    page.rerender(<AgentThreadGoalEntry {...props} conversationId={undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
    expect(screen.queryByTestId('agent-goal-view')).toBeNull()
    expect(h.revision).not.toHaveBeenCalled()
  })
  it('does not show old thread records after switching conversation', async () => {
    const page = render(<AgentThreadGoalEntry {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
    await screen.findByText('No goals yet.')
    page.rerender(<AgentThreadGoalEntry {...props} conversationId="second" />)
    expect(screen.queryByLabelText('Thread goals')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
    await waitFor(() =>
      expect(h.list).toHaveBeenCalledWith({
        route,
        conversationId: 'second',
        documentToken: 'token'
      })
    )
  })
})

describe('manual goal entry lifecycle with synthetic service', () => {
  type EntryProps = Omit<React.ComponentProps<typeof GoalEntry>, 'open' | 'onClose'>
  /** Stands in for ChatPage: "/goal" opens the view, the view asks to be closed. */
  function Entry(props: EntryProps) {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>run /goal</button>
        <GoalEntry {...props} open={open} onClose={() => setOpen(false)} />
      </>
    )
  }

  const route = {
    channel: 'canvas',
    scopeType: 'thread',
    scopeId: 'synthetic-project',
    threadId: 'synthetic-pane'
  } as const
  const otherRoute = { ...route, threadId: 'other-pane' }
  const empty: AgentGoalView = {
    revision: 0,
    goals: [],
    untrustedData: true,
    grantsPermission: false
  }
  const old: AgentGoalView = {
    ...empty,
    revision: 1,
    goals: [
      {
        id: 'old',
        title: 'Old synthetic goal',
        generation: 1,
        status: 'draft',
        spec: {
          objective: 'Old objective',
          successCriteria: [],
          constraints: [],
          autonomy: 'manual',
          completionPolicy: 'user_confirm',
          budgets: { maxTurns: 1, maxToolCalls: 1, maxWalltimeSeconds: 60 }
        },
        createdAt: 1,
        updatedAt: 1,
        reason: ''
      }
    ]
  }
  const props = { route, conversationId: 'synthetic-a', active: true, remote: false }
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    h.revision.mockReset().mockResolvedValue({ revision: 0 })
    h.bind.mockReset().mockResolvedValue({ documentToken: 'synthetic-token' })
    h.list.mockReset().mockResolvedValue(empty)
    h.mutate.mockReset()
  })
  afterEach(async () => {
    cleanup()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  })

  it.each(['inactive', 'remote', 'route', 'conversation'] as const)(
    'closes on %s change and requires explicit reopen',
    async (mode) => {
      const page = render(<Entry {...props} />)
      try {
        fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
        await screen.findByText('No goals yet.')
        const changed =
          mode === 'inactive'
            ? { ...props, active: false }
            : mode === 'remote'
              ? { ...props, remote: true }
              : mode === 'route'
                ? { ...props, route: otherRoute }
                : { ...props, conversationId: 'synthetic-b' }
        page.rerender(<Entry {...changed} />)
        expect(screen.queryByLabelText('Thread goals')).not.toBeInTheDocument()
        expect(screen.queryByTestId('agent-goal-view')).not.toBeInTheDocument()
        await waitFor(() =>
          expect(
            h.bind.mock.calls.some(
              ([value]) => value.active === false && value.conversationId === 'synthetic-a'
            )
          ).toBe(true)
        )
        expect(h.list).toHaveBeenCalledTimes(1)
        expect(h.bind.mock.calls.filter(([value]) => value.active)).toHaveLength(1)
        if (mode === 'inactive' || mode === 'remote') page.rerender(<Entry {...props} />)
        expect(screen.queryByTestId('agent-goal-view')).not.toBeInTheDocument()
        expect(h.list).toHaveBeenCalledTimes(1)
        fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
        await screen.findByText('No goals yet.')
        expect(h.list).toHaveBeenCalledTimes(2)
        expect(h.list.mock.calls[1][0]).toMatchObject({
          route: changed.route,
          conversationId: changed.conversationId,
          documentToken: 'synthetic-token'
        })
        expect(h.mutate).not.toHaveBeenCalled()
      } finally {
        page.unmount()
        await act(async () => {})
      }
    }
  )

  it('waits for old list to settle before serial binding, then ignores its late data', async () => {
    const gate = deferred<AgentGoalView>()
    h.list.mockReturnValueOnce(gate.promise).mockResolvedValue(empty)
    const page = render(<Entry {...props} />)
    try {
      fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
      await waitFor(() => expect(h.list).toHaveBeenCalledOnce())
      page.rerender(<Entry {...props} conversationId="synthetic-b" />)
      expect(screen.queryByLabelText('Thread goals')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'run /goal' }))
      await act(async () => {})
      expect(h.bind.mock.calls.filter(([value]) => value.active)).toHaveLength(1)
      expect(h.list).toHaveBeenCalledOnce()
      await act(async () => gate.resolve(old))
      await screen.findByText('No goals yet.')
      expect(screen.queryByText('Old synthetic goal')).not.toBeInTheDocument()
      expect(h.list).toHaveBeenCalledTimes(2)
      expect(h.list.mock.calls[1][0]).toMatchObject({ conversationId: 'synthetic-b' })
      expect(h.mutate).not.toHaveBeenCalled()
    } finally {
      gate.resolve(old)
      page.unmount()
      await act(async () => {})
    }
  })
})
