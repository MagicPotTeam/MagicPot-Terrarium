import React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AgentGoal, type AgentGoalView, AGENT_GOAL_LIMITS } from '@shared/api/agentThreadGoal'
import AgentThreadGoalRecordsPanel from './AgentThreadGoalRecordsPanel'

const getApi = vi.hoisted(() =>
  vi.fn(() => {
    throw Error('Panel must not access IPC')
  })
)

vi.mock('../../../utils/windowUtils', () => ({ api: getApi }))

describe('thread goal records pure panel', () => {
  const spec = {
    objective: 'Objective',
    successCriteria: [],
    constraints: [],
    autonomy: 'manual',
    completionPolicy: 'user_confirm',
    budgets: { maxTurns: 10, maxToolCalls: 50, maxWalltimeSeconds: 3600 }
  } as const
  const goal = (id: string, status: AgentGoal['status']): AgentGoal => ({
    id,
    title: id,
    status,
    generation: 1,
    spec: { ...spec, successCriteria: [], constraints: [] },
    createdAt: 1,
    updatedAt: 1,
    reason: ''
  })
  const view = (goals: AgentGoal[] = []): AgentGoalView => ({
    revision: 0,
    goals,
    untrustedData: true,
    grantsPermission: false
  })
  const callbacks = () => ({ onCreate: vi.fn(), onControl: vi.fn() })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('associates the panel with its visible title for assistive navigation', () => {
    const cb = callbacks()
    render(<AgentThreadGoalRecordsPanel view={view()} pending={false} error={null} {...cb} />)
    const heading = screen.getByText('Thread goals')
    const panel = heading.closest('section')
    expect(panel).not.toBeNull()
    expect(heading.id).toBeTruthy()
    expect(panel).toHaveAttribute('aria-labelledby', heading.id)
    expect(panel).not.toHaveAttribute('aria-label')
  })

  it('embedded in a command card draws no frame and no heading, and keeps its name', () => {
    render(
      <AgentThreadGoalRecordsPanel
        view={view()}
        pending={false}
        error={null}
        embedded
        {...callbacks()}
      />
    )
    const panel = screen.getByRole('region', { name: 'Thread goals' })
    // The card names the view in its header: the panel does not repeat it.
    expect(screen.queryByText('Thread goals')).toBeNull()
    expect(getComputedStyle(panel).borderStyle).not.toBe('solid')
    expect(panel).toHaveTextContent('A manual goal is a record: activating it runs nothing.')
    // Fields and the button share wrapping rows.
    const form = screen.getByRole('button', { name: 'Create draft' }).closest('form')!
    expect(form).toHaveStyle({ display: 'flex', flexWrap: 'wrap' })
    // Title, objective, and the user's own budgets (max turns pre-filled 10); autonomy and policy.
    expect(within(form).getAllByRole('textbox')).toHaveLength(5)
    expect(within(form).getByRole('textbox', { name: 'Max turns' })).toHaveValue('10')
    expect(within(form).getAllByRole('combobox')).toHaveLength(2)
  })

  it('renders empty and unavailable/error states without calling IPC', () => {
    const cb = callbacks(),
      page = render(
        <AgentThreadGoalRecordsPanel view={view()} pending={false} error={null} {...cb} />
      )
    expect(screen.getByText('No goals yet.')).toBeInTheDocument()
    expect(screen.getByText(/steps grant no permissions/)).toBeInTheDocument()
    page.rerender(
      <AgentThreadGoalRecordsPanel view={null} pending={false} error="Unavailable" {...cb} />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Unavailable')
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeDisabled()
    page.rerender(<AgentThreadGoalRecordsPanel view={null} pending={false} error={null} {...cb} />)
    expect(screen.getByText('Goals unavailable.')).toBeInTheDocument()
    expect(getApi).not.toHaveBeenCalled()
  })
  it('emits trimmed manual create intent only for nonempty input', () => {
    const cb = callbacks()
    render(<AgentThreadGoalRecordsPanel view={view()} pending={false} error={null} {...cb} />)
    const button = screen.getByRole('button', { name: 'Create draft' })
    expect(button).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Goal title'), { target: { value: '  title  ' } })
    fireEvent.change(screen.getByLabelText('Objective'), { target: { value: '  objective  ' } })
    fireEvent.click(button)
    expect(cb.onCreate).toHaveBeenCalledOnce()
    expect(cb.onCreate).toHaveBeenCalledWith({
      title: 'title',
      spec: { ...spec, objective: 'objective' }
    })
    expect(cb.onControl).not.toHaveBeenCalled()
  })
  it('distinguishes duplicate goal titles while keeping actions and drafts attached to their own IDs', () => {
    const first: AgentGoal = {
      ...goal('aaaaaaaa-0000-4000-8000-000000000001', 'active'),
      title: 'Shared',
      spec: { ...spec, objective: 'First objective', successCriteria: [], constraints: [] }
    }
    const second: AgentGoal = {
      ...goal('bbbbbbbb-0000-4000-8000-000000000002', 'active'),
      title: 'Shared',
      spec: { ...spec, objective: 'Second objective', successCriteria: [], constraints: [] }
    }
    const solo = { ...goal('solo', 'active'), title: 'Solo' }
    const cb = { ...callbacks(), onReport: vi.fn() }
    const page = render(
      <AgentThreadGoalRecordsPanel
        view={view([first, second, solo])}
        pending={false}
        error={null}
        {...cb}
      />
    )
    const firstRow = screen.getByRole('group', { name: 'Shared · aaaaaaaa' })
    const secondRow = screen.getByRole('group', { name: 'Shared · bbbbbbbb' })
    expect(firstRow).toHaveTextContent('First objective')
    expect(secondRow).toHaveTextContent('Second objective')
    expect(within(firstRow).getByText('Shared · aaaaaaaa')).toBeVisible()
    expect(within(secondRow).getByText('Shared · bbbbbbbb')).toBeVisible()
    const firstInput = screen.getByLabelText('Progress for Shared · aaaaaaaa')
    const secondInput = screen.getByLabelText('Progress for Shared · bbbbbbbb')
    fireEvent.change(firstInput, { target: { value: 'draft one' } })
    fireEvent.change(secondInput, { target: { value: 'draft two' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pause Shared · bbbbbbbb' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save progress for Shared · aaaaaaaa' }))
    expect(cb.onControl).toHaveBeenCalledExactlyOnceWith({ goalId: second.id, status: 'paused' })
    expect(cb.onReport).toHaveBeenCalledExactlyOnceWith({ goalId: first.id, summary: 'draft one' })
    page.rerender(
      <AgentThreadGoalRecordsPanel
        view={view([second, first, solo])}
        pending={false}
        error={null}
        {...cb}
      />
    )
    expect(screen.getByLabelText('Progress for Shared · bbbbbbbb')).toHaveValue('draft two')
    expect(screen.getByLabelText('Progress for Shared · aaaaaaaa')).toHaveValue('draft one')
    expect(screen.getByRole('button', { name: 'Pause Solo' })).toBeVisible()
    expect(screen.getByLabelText('Progress for Solo')).toHaveValue('')
    expect(getApi).not.toHaveBeenCalled()
  })
  it('extends same-title ID prefixes when the first eight characters collide', () => {
    const first = { ...goal('aaaaaaaa-1111-4000-8000-000000000001', 'draft'), title: 'Shared' }
    const second = { ...goal('aaaaaaaa-1111-4000-8000-000000000002', 'draft'), title: 'Shared' }
    const cb = callbacks()
    render(
      <AgentThreadGoalRecordsPanel
        view={view([first, second])}
        pending={false}
        error={null}
        {...cb}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: `Activate Shared · ${first.id}` }))
    fireEvent.click(screen.getByRole('button', { name: `Activate Shared · ${second.id}` }))
    expect(cb.onControl.mock.calls).toEqual([
      [{ goalId: first.id, status: 'active' }],
      [{ goalId: second.id, status: 'active' }]
    ])
    expect(getApi).not.toHaveBeenCalled()
  })
  it('avoids a generated duplicate-title label colliding with another goal title', () => {
    const first = { ...goal('aaaaaaaa-0000-4000-8000-000000000001', 'draft'), title: 'Shared' }
    const second = { ...goal('bbbbbbbb-0000-4000-8000-000000000002', 'draft'), title: 'Shared' }
    const third = {
      ...goal('cccccccc-0000-4000-8000-000000000003', 'draft'),
      title: 'Shared · aaaaaaaa'
    }
    const cb = callbacks()
    render(
      <AgentThreadGoalRecordsPanel
        view={view([first, second, third])}
        pending={false}
        error={null}
        {...cb}
      />
    )
    for (const entry of [first, second, third]) {
      const label = `${entry.title} · ${entry.id}`
      expect(screen.getByRole('group', { name: label })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Activate ${label}` }))
    }
    expect(cb.onControl.mock.calls).toEqual(
      [first, second, third].map((entry) => [{ goalId: entry.id, status: 'active' }])
    )
    expect(getApi).not.toHaveBeenCalled()
  })
  it('emits only valid control intents and disables all actions while pending', () => {
    const cb = callbacks(),
      data = view([
        goal('draft', 'draft'),
        goal('active', 'active'),
        goal('paused', 'paused'),
        goal('done', 'completed')
      ])
    const page = render(
      <AgentThreadGoalRecordsPanel view={data} pending={false} error={null} {...cb} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Activate draft' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pause active' }))
    fireEvent.click(screen.getByRole('button', { name: 'Activate paused' }))
    expect(cb.onControl.mock.calls).toEqual([
      [{ goalId: 'draft', status: 'active' }],
      [{ goalId: 'active', status: 'paused' }],
      [{ goalId: 'paused', status: 'active' }]
    ])
    expect(screen.queryByRole('button', { name: /done/ })).toBeNull()
    page.rerender(<AgentThreadGoalRecordsPanel view={data} pending error={null} {...cb} />)
    expect(screen.getByRole('button', { name: 'Activate draft' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Pause active' })).toBeDisabled()
    expect(screen.getByLabelText('Goal title')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeDisabled()
  })
})

describe('goal capacity explanation', () => {
  const spec = {
    objective: 'Synthetic objective',
    successCriteria: [],
    constraints: [],
    autonomy: 'manual' as const,
    completionPolicy: 'user_confirm' as const,
    budgets: { maxTurns: 1, maxToolCalls: 1, maxWalltimeSeconds: 60 }
  }
  const goal = (index: number) => ({
    id: `synthetic-${index}`,
    title: `Synthetic ${index}`,
    status: 'draft' as const,
    generation: 1,
    spec,
    createdAt: 1,
    updatedAt: 1,
    reason: ''
  })
  const view = (count: number): AgentGoalView => ({
    revision: count,
    goals: Array.from({ length: count }, (_, i) => goal(i)),
    untrustedData: true,
    grantsPermission: false
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('explains why a full, successfully loaded view cannot create a draft and leaves text intact if capacity changes', () => {
    const onCreate = vi.fn(),
      onControl = vi.fn()
    const page = render(
      <AgentThreadGoalRecordsPanel
        view={view(AGENT_GOAL_LIMITS.goals - 1)}
        pending={false}
        error={null}
        onCreate={onCreate}
        onControl={onControl}
      />
    )
    fireEvent.change(screen.getByLabelText('Goal title'), {
      target: { value: 'Unsubmitted title' }
    })
    fireEvent.change(screen.getByLabelText('Objective'), {
      target: { value: 'Unsubmitted objective' }
    })
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeEnabled()
    expect(screen.queryByText(/Goal limit reached/)).not.toBeInTheDocument()

    page.rerender(
      <AgentThreadGoalRecordsPanel
        view={view(AGENT_GOAL_LIMITS.goals)}
        pending={false}
        error={null}
        onCreate={onCreate}
        onControl={onControl}
      />
    )
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeDisabled()
    expect(screen.getByText(`Goal limit reached (${AGENT_GOAL_LIMITS.goals}).`)).toBeVisible()
    expect(screen.queryByText(/cannot delete/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Goal title')).toHaveValue('Unsubmitted title')
    expect(screen.getByLabelText('Objective')).toHaveValue('Unsubmitted objective')
    fireEvent.submit(screen.getByLabelText('Goal title').closest('form')!)
    expect(onCreate).not.toHaveBeenCalled()

    page.rerender(
      <AgentThreadGoalRecordsPanel
        view={view(AGENT_GOAL_LIMITS.goals - 1)}
        pending={false}
        error={null}
        onCreate={onCreate}
        onControl={onControl}
      />
    )
    expect(screen.queryByText(/Goal limit reached/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeEnabled()
    expect(screen.getByLabelText('Goal title')).toHaveValue('Unsubmitted title')
    expect(onControl).not.toHaveBeenCalled()
    expect(getApi).not.toHaveBeenCalled()
  })
  it('does not attribute an unavailable view or pending request to capacity', () => {
    const onCreate = vi.fn(),
      onControl = vi.fn()
    const page = render(
      <AgentThreadGoalRecordsPanel
        view={null}
        pending={false}
        error="Unavailable"
        onCreate={onCreate}
        onControl={onControl}
      />
    )
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeDisabled()
    expect(screen.queryByText(/Goal limit reached/)).not.toBeInTheDocument()
    page.rerender(
      <AgentThreadGoalRecordsPanel
        view={view(0)}
        pending
        error={null}
        onCreate={onCreate}
        onControl={onControl}
      />
    )
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeDisabled()
    expect(screen.queryByText(/Goal limit reached/)).not.toBeInTheDocument()
    expect(onCreate).not.toHaveBeenCalled()
    expect(getApi).not.toHaveBeenCalled()
  })
})
