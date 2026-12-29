import React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  status: vi.fn(),
  workspace: vi.fn()
}))
vi.mock('@renderer/hooks/useConfig', () => ({ useConfig: () => ({ config: mocks.config }) }))
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcKtPanel: { status: mocks.status } })
}))
vi.mock('../AgentWorkspace', () => ({
  default: (props: unknown) => {
    mocks.workspace(props)
    return <div>present panel</div>
  }
}))
vi.mock('./KtPanel', () => ({
  default: ({ projectId }: { projectId: string }) => <div>kt panel {projectId}</div>
}))

import AgentColumn from './AgentColumn'
import { takeCanvasSends } from './canvasSend'

type Props = React.ComponentProps<typeof AgentColumn>
const on = (over: Record<string, unknown> = {}) => ({
  project_trace_config: { enable_agent_kohakuterrarium: true },
  use_remote_llm: false,
  ...over
})

describe('AgentColumn', () => {
  beforeEach(() => {
    mocks.config = on()
    mocks.status.mockResolvedValue({ available: true, newPanel: true })
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('holds no canvas send that the present panel takes itself', async () => {
    mocks.config = on({ project_trace_config: {} })
    const send = () =>
      window.dispatchEvent(new CustomEvent('send-to-agent', { detail: { text: 'x' } }))
    const taken = vi.fn()
    const soon = () => new Promise((resolve) => setTimeout(resolve, 10))
    const view = render(<AgentColumn projectId="project-1" />)
    send()
    const stop = takeCanvasSends('project-1', taken)
    await soon()
    expect(taken).not.toHaveBeenCalled()
    // Without a panel, as while the column is closed, a send is held for the next one.
    view.unmount()
    send()
    await soon()
    expect(taken).toHaveBeenCalledWith([{ text: 'x' }])
    stop()
  })

  it('shows the page of KohakuTerrarium, and never starts the other panel', async () => {
    render(<AgentColumn projectId="project-1" />)
    expect(await screen.findByText('kt panel project-1')).toBeTruthy()
    expect(mocks.workspace).not.toHaveBeenCalled()
  })

  it('keeps the present panel, unasked, while switched off or with a remote model service', () => {
    for (const config of [on({ project_trace_config: {} }), on({ use_remote_llm: true }), {}]) {
      mocks.config = config
      const view = render(<AgentColumn projectId="project-1" projectName="One" />)
      expect(screen.getByText('present panel')).toBeTruthy()
      expect(mocks.workspace).toHaveBeenLastCalledWith({
        projectId: 'project-1',
        projectName: 'One'
      })
      view.unmount()
    }
    expect(mocks.status).not.toHaveBeenCalled()
  })

  it('says when it holds the page of KohakuTerrarium, and when it no longer does', async () => {
    const held = vi.fn()
    const column = () => <AgentColumn projectId="project-1" onPageHeld={held} />
    const view = render(column())
    await screen.findByText('kt panel project-1')
    // Told from an effect, which may run after the text is found on a busy machine.
    await waitFor(() => expect(held.mock.calls).toEqual([['project-1', true]]))
    mocks.config = on({ project_trace_config: {} })
    view.rerender(column())
    expect(held.mock.calls.at(-1)).toEqual(['project-1', false])
    // The other panel is not given what is only the column's business.
    expect(mocks.workspace).toHaveBeenLastCalledWith({ projectId: 'project-1' })
    held.mockClear()
    view.unmount()
    render(column())
    expect(held).not.toHaveBeenCalled()
  })

  it('keeps it when KohakuTerrarium is not installed or cannot be asked', async () => {
    mocks.status.mockResolvedValueOnce({ available: false, newPanel: false })
    const view = render(<AgentColumn projectId="project-1" />)
    expect(await screen.findByText('present panel')).toBeTruthy()
    view.unmount()
    mocks.status.mockRejectedValueOnce(new Error('no'))
    render(<AgentColumn projectId="project-1" />)
    expect(await screen.findByText('present panel')).toBeTruthy()
  })

  it('follows the switch both ways', async () => {
    const view = render(<AgentColumn projectId="project-1" />)
    await screen.findByText('kt panel project-1')
    mocks.config = on({ project_trace_config: { enable_agent_kohakuterrarium: false } })
    view.rerender(<AgentColumn projectId="project-1" />)
    expect(screen.getByText('present panel')).toBeTruthy()
    mocks.config = on()
    view.rerender(<AgentColumn projectId="project-1" />)
    expect(await screen.findByText('kt panel project-1')).toBeTruthy()
  })

  it('shows a conversation opened from elsewhere in the panel that has it', async () => {
    const adapter = (request?: unknown) =>
      ({ coordinator: {}, request }) as unknown as Props['existingConversationOpen']
    const view = render(<AgentColumn projectId="project-1" existingConversationOpen={adapter()} />)
    await screen.findByText('kt panel project-1')
    view.rerender(<AgentColumn projectId="project-1" existingConversationOpen={adapter({})} />)
    await waitFor(() => expect(screen.getByText('present panel')).toBeTruthy())
    view.rerender(<AgentColumn projectId="project-1" existingConversationOpen={adapter()} />)
    expect(screen.getByText('present panel')).toBeTruthy()
  })
})
