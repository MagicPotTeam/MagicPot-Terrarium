import React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '../i18n'
import Layout from './Layout'
import layoutSlice, { type LayoutState } from '../store/slices/layoutSlice'

const probes = vi.hoisted(() => ({
  dispatch: vi.fn(),
  scheduleDevReload: vi.fn(),
  navigate: null as null | ((path: string) => void),
  // Routes (pathname + search) whose page throws while rendering.
  crashingRoutes: new Set<string>()
}))
let layout: LayoutState
vi.mock('../store', () => ({
  useAppDispatch: () => probes.dispatch,
  useAppSelector: (selector: (state: { layout: LayoutState }) => unknown) => selector({ layout })
}))
vi.mock('../utils/devReload', () => ({ scheduleDevReload: probes.scheduleDevReload }))
vi.mock('../routes', async () => {
  const { lazy } = await import('react')
  return {
    routes: [
      {
        id: 'canvas',
        path: '/canvas',
        Page: function CanvasPageProbe() {
          const location = useLocation()
          if (probes.crashingRoutes.has(location.pathname + location.search)) {
            throw new Error(`canvas page failed for ${location.search}`)
          }
          return <div data-testid="canvas-page">{location.search}</div>
        }
      },
      {
        id: 'broken',
        path: '/broken',
        Page: lazy(() => Promise.reject(new Error('page chunk failed to load')))
      }
    ]
  }
})
vi.mock('./TitleBar', () => ({
  default: function TitleBarStub() {
    probes.navigate = useNavigate()
    return <div data-testid="title-bar" />
  }
}))
vi.mock('./ActivityBar', () => ({ default: () => <div data-testid="activity-bar" /> }))
vi.mock('./AgentWorkspace', () => ({ default: () => <div data-testid="agent-workspace" /> }))
vi.mock('./SidePanel', () => ({ default: () => <div data-testid="side-panel" /> }))
vi.mock('./BottomPanel', () => ({ default: () => <div data-testid="bottom-panel" /> }))

const ROUTE_A = '/canvas?id=a'
const ROUTE_B = '/canvas?id=b'

function LayoutWithNavigationStore() {
  const [store] = React.useState(() =>
    configureStore({ reducer: { layout: layoutSlice.reducer }, preloadedState: { layout } })
  )
  return (
    <Provider store={store}>
      <Layout />
    </Provider>
  )
}

function renderLayoutAt(route: string) {
  window.history.replaceState(null, '', `/#${route}`)
  return render(
    <MemoryRouter initialEntries={[route]}>
      <LayoutWithNavigationStore />
    </MemoryRouter>
  )
}

// Keeps the window hash in step, as the app's HashRouter does, so Layout's hash/route sync
// does not send the router back to the previous route.
function navigateTo(route: string) {
  window.history.replaceState(null, '', `/#${route}`)
  act(() => {
    probes.navigate?.(route)
  })
}

async function findRouteFallback(): Promise<HTMLElement> {
  const title = await screen.findByRole('heading', { name: 'Something went wrong' })
  return title.closest('[role="alert"]') as HTMLElement
}

beforeEach(async () => {
  vi.clearAllMocks()
  probes.crashingRoutes.clear()
  // React and the boundary both report caught errors; keep the test output readable.
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await i18n.changeLanguage('en-US')
  layout = {
    activeSidePanel: null,
    sidePanelWidth: 460,
    projectEntrySidePanelIntent: null,
    rightPanelVisible: true,
    bottomPanelVisible: true,
    bottomPanelActiveTab: 'terminal',
    bottomPanelMaximized: false,
    openTabs: [
      { id: 'a', label: 'A', routePath: ROUTE_A, closable: true },
      { id: 'b', label: 'B', routePath: ROUTE_B, closable: true }
    ],
    activeTabId: 'a',
    lastActiveProjectId: 'a',
    lastRoutePath: ROUTE_A,
    startupRestorePending: false,
    startupRestoreSnapshot: null
  }
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MainArea route error boundary', () => {
  it('shows a translated fallback inside the main area and keeps the rest of the layout', async () => {
    probes.crashingRoutes.add(ROUTE_A)
    renderLayoutAt(ROUTE_A)

    const fallback = await findRouteFallback()
    const mainArea = document.querySelector('[data-workbench-module="canvas"]') as HTMLElement
    expect(mainArea).toContainElement(fallback)
    expect(within(fallback).getByText('canvas page failed for ?id=a')).toBeInTheDocument()
    expect(within(fallback).getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(within(fallback).getByRole('button', { name: 'Reload app' })).toBeInTheDocument()

    // The stack and component stack sit in a collapsed disclosure.
    const details = fallback.querySelector('details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(within(details).getByText('Details')).toBeInTheDocument()
    expect(details.querySelector('pre')?.textContent).toContain('CanvasPageProbe')

    // Sibling layout stays mounted.
    expect(screen.getByTestId('title-bar')).toBeInTheDocument()
    expect(screen.getByTestId('activity-bar')).toBeInTheDocument()
    expect(screen.queryByTestId('canvas-page')).toBeNull()

    // The smoke test and canvas benchmarks fail on console errors that say 'Renderer crashed'.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Renderer crashed'),
      expect.objectContaining({ message: 'canvas page failed for ?id=a' })
    )
    expect(console.error).toHaveBeenCalledWith(
      '[ErrorBoundary] Component stack:',
      expect.stringContaining('CanvasPageProbe')
    )
    expect(probes.scheduleDevReload).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'canvas page failed for ?id=a' })
    )
  })

  it('re-renders the page when Try again is clicked after the error clears', async () => {
    probes.crashingRoutes.add(ROUTE_A)
    renderLayoutAt(ROUTE_A)
    const fallback = await findRouteFallback()

    probes.crashingRoutes.clear()
    await userEvent.click(within(fallback).getByRole('button', { name: 'Try again' }))

    expect(await screen.findByTestId('canvas-page')).toHaveTextContent('?id=a')
    expect(screen.queryByRole('heading', { name: 'Something went wrong' })).toBeNull()
  })

  it('clears an error shown for /canvas?id=a after switching to /canvas?id=b', async () => {
    probes.crashingRoutes.add(ROUTE_A)
    renderLayoutAt(ROUTE_A)
    await findRouteFallback()

    navigateTo(ROUTE_B)

    expect(await screen.findByTestId('canvas-page')).toHaveTextContent('?id=b')
    expect(screen.queryByRole('heading', { name: 'Something went wrong' })).toBeNull()
  })

  it('keeps the fallback when the page for the new route fails as well', async () => {
    probes.crashingRoutes.add(ROUTE_A)
    probes.crashingRoutes.add(ROUTE_B)
    renderLayoutAt(ROUTE_A)
    await findRouteFallback()

    navigateTo(ROUTE_B)

    await waitFor(() =>
      expect(screen.getByText('canvas page failed for ?id=b')).toBeInTheDocument()
    )
    expect(screen.queryByTestId('canvas-page')).toBeNull()
  })

  it('catches a lazy page chunk that fails to load', async () => {
    renderLayoutAt('/broken')

    const fallback = await findRouteFallback()
    expect(within(fallback).getByText('page chunk failed to load')).toBeInTheDocument()
    expect(screen.getByTestId('title-bar')).toBeInTheDocument()
  })

  it('uses the zh-CN copy when that language is selected', async () => {
    await i18n.changeLanguage('zh-CN')
    probes.crashingRoutes.add(ROUTE_A)
    renderLayoutAt(ROUTE_A)

    expect(await screen.findByRole('heading', { name: '出错了' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeInTheDocument()
  })
})
