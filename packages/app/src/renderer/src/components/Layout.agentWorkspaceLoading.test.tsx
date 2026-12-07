import React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout'
import layoutSlice, { type LayoutState } from '../store/slices/layoutSlice'

// The Agent column's module loads once per file, so these tests run in order: nothing loads it
// without a project tab, and an idle moment with a project tab loads it. The column itself then
// holds its first render on `chunk.held`, which stands for the code still loading.
const chunk = vi.hoisted(() => {
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  return { loads: 0, held, release: () => release() }
})
const idle = vi.hoisted(() => ({ callbacks: [] as Array<() => void> }))
let layout: LayoutState
vi.mock('../store', () => ({
  useAppDispatch: () => vi.fn(),
  useAppSelector: (selector: (state: { layout: LayoutState }) => unknown) => selector({ layout })
}))
vi.mock('react-i18next', async () => {
  const { scopedLocaleTranslator } = await import('@renderer/testUtils/localeTranslator')
  const translate = scopedLocaleTranslator('en', ['agent_workspace.'], (key) => key)
  return {
    useTranslation: () => ({
      i18n: { language: 'en' },
      t: (key: string, options?: Record<string, unknown>) => translate(key, options)
    })
  }
})
vi.mock('./TitleBar', () => ({ default: () => null }))
vi.mock('./ActivityBar', () => ({ default: () => null }))
vi.mock('./MainArea', () => ({ default: () => <main>Canvas</main> }))
vi.mock('./SidePanel', () => ({ default: () => null }))
vi.mock('./BottomPanel', () => ({ default: () => null }))
vi.mock('./AgentWorkspace', async () => {
  chunk.loads++
  const { use } = await import('react')
  function HeldAgentWorkspace() {
    use(chunk.held)
    return <div data-testid="agent-workspace" />
  }
  return { default: HeldAgentWorkspace }
})

function mount(route: string) {
  window.history.replaceState(null, '', `/#${route}`)
  const store = configureStore({
    reducer: { layout: layoutSlice.reducer },
    preloadedState: { layout }
  })
  render(
    <MemoryRouter initialEntries={[route]}>
      <Provider store={store}>
        <Layout />
      </Provider>
    </MemoryRouter>
  )
}
const runIdleCallbacks = () =>
  act(async () => {
    idle.callbacks.splice(0).forEach((callback) => callback())
    await Promise.resolve()
  })

beforeEach(() => {
  idle.callbacks = []
  vi.stubGlobal(
    'requestIdleCallback',
    vi.fn((callback: () => void) => idle.callbacks.push(callback))
  )
  vi.stubGlobal('cancelIdleCallback', vi.fn())
  layout = {
    ...layoutSlice.getInitialState(),
    activeSidePanel: null,
    rightPanelVisible: false,
    bottomPanelVisible: false,
    bottomPanelMaximized: false,
    openTabs: [
      {
        id: 'tab-project-existing',
        label: 'Existing',
        routePath: '/canvas?id=tab-project-existing',
        closable: true
      }
    ],
    activeTabId: 'tab-project-existing',
    lastActiveProjectId: 'tab-project-existing',
    lastRoutePath: '/canvas?id=tab-project-existing',
    startupRestorePending: false,
    startupRestoreSnapshot: null
  }
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Agent column loading', () => {
  it('does not load the Agent column while no project tab is open', async () => {
    layout.openTabs = [
      { id: 'tab-settings', label: 'Settings', routePath: '/settings', closable: true }
    ]
    layout.activeTabId = 'tab-settings'
    layout.lastActiveProjectId = null
    layout.lastRoutePath = '/settings'
    mount('/settings')
    await runIdleCallbacks()
    expect(chunk.loads).toBe(0)
  })

  it('starts loading the Agent column in an idle moment once a project tab is open', async () => {
    mount('/canvas?id=tab-project-existing')
    expect(screen.queryByTestId('agent-workspace-loading')).toBeNull()
    expect(chunk.loads).toBe(0)
    await runIdleCallbacks()
    await waitFor(() => expect(chunk.loads).toBe(1))
  })

  it('shows a loader, not an empty column, until the Agent column is ready', async () => {
    layout.rightPanelVisible = true
    mount('/canvas?id=tab-project-existing')
    const loader = await screen.findByTestId('agent-workspace-loading')
    expect(loader).toBeVisible()
    expect(screen.getByRole('progressbar', { name: 'Loading the Agent…' })).toBeInTheDocument()
    expect(screen.queryByTestId('agent-workspace')).toBeNull()

    await act(async () => {
      chunk.release()
      await chunk.held
    })
    expect(await screen.findByTestId('agent-workspace')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-workspace-loading')).toBeNull()
    expect(chunk.loads).toBe(1)
  })
})
