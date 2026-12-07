import { fireEvent, render, screen, within } from '@testing-library/react'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { ThemeProvider } from '@mui/material'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'

import TitleBar from './TitleBar'
import { theme } from '@renderer/theme'
import layoutSlice from '@renderer/store/slices/layoutSlice'
import { PROJECT_CANVAS_ROUTE_PATH } from '../pages/ProjectCanvasPage/projectCanvasRouting'

const navigateMock = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          'menu.project': 'Project',
          'project.my': 'Projects',
          'project.new': 'New project',
          'menu.settings': 'Settings',
          'menu.custom_app': 'Custom App',
          'menu.models': 'Models',
          'titlebar.toggle_quickapp': 'Quick app',
          'titlebar.toggle_terminal': 'Terminal',
          'titlebar.toggle_agent': 'Agent'
        }) as Record<string, string>
      )[key] ?? key
  })
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    buildEnv: {
      env: {
        platform: 'windows'
      }
    }
  })
}))

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: vi.fn()
  }
})

function createMockStore(layoutOverrides: Partial<ReturnType<typeof layoutSlice.reducer>> = {}) {
  const baseLayoutState = layoutSlice.reducer(undefined, { type: '@@INIT' })
  return configureStore({
    reducer: {
      [layoutSlice.name]: layoutSlice.reducer
    },
    preloadedState: {
      layout: {
        ...baseLayoutState,
        openTabs: [
          {
            id: 'tab-project-1',
            label: 'Project 1',
            routePath: `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`,
            closable: true
          }
        ],
        activeTabId: 'tab-project-1',
        lastActiveProjectId: 'tab-project-1',
        ...layoutOverrides
      }
    }
  })
}

const projectTab = (n: number) => ({
  id: `tab-project-${n}`,
  label: `Project ${n}`,
  routePath: `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-${n}`,
  closable: true
})

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>
}

function renderTitleBar(store: ReturnType<typeof createMockStore>, initialEntry: string) {
  return render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <TitleBar />
          <LocationProbe />
        </MemoryRouter>
      </ThemeProvider>
    </Provider>
  )
}

function getTabCloseButton(label: string): HTMLElement {
  const tab = screen.getByText(label).parentElement as HTMLElement
  return within(tab).getByRole('button')
}

describe('TitleBar', () => {
  beforeEach(() => {
    navigateMock.mockReset()
    vi.mocked(useNavigate).mockReturnValue(navigateMock)
    Object.defineProperty(window, 'win', {
      configurable: true,
      value: {
        isMaximized: vi.fn(() => new Promise<boolean>(() => undefined)),
        onMaximizeChanged: vi.fn(() => vi.fn()),
        minimize: vi.fn(),
        toggleMaximize: vi.fn(),
        close: vi.fn()
      }
    })
  })

  it('opens the project home page when the titlebar logo is clicked from a canvas tab', () => {
    const store = createMockStore()

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <MemoryRouter initialEntries={[`${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`]}>
            <TitleBar />
          </MemoryRouter>
        </ThemeProvider>
      </Provider>
    )

    fireEvent.click(screen.getByTestId('titlebar-home-logo'))

    expect(store.getState().layout.activeTabId).toBe('tab-home')
    expect(store.getState().layout.openTabs.some((tab) => tab.id === 'tab-home')).toBe(true)
    expect(navigateMock).toHaveBeenCalledWith('/')
  })

  it('goes home when the only open tab is closed with its close button', async () => {
    const actualRouter =
      await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
    vi.mocked(useNavigate).mockImplementation(actualRouter.useNavigate)
    const store = createMockStore()

    renderTitleBar(store, `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`)
    expect(screen.getByTestId('location')).toHaveTextContent(
      `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`
    )

    fireEvent.click(getTabCloseButton('Project 1'))

    expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/)
    expect(store.getState().layout.openTabs).toEqual([])
    expect(store.getState().layout.activeTabId).toBe('')
  })

  it('opens the next tab when the active tab is closed and another tab is left', () => {
    const store = createMockStore({ openTabs: [projectTab(1), projectTab(2)] })

    renderTitleBar(store, `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`)
    fireEvent.click(getTabCloseButton('Project 1'))

    expect(navigateMock).toHaveBeenCalledWith(`${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-2`)
    expect(store.getState().layout.openTabs.map((tab) => tab.id)).toEqual(['tab-project-2'])
    expect(store.getState().layout.activeTabId).toBe('tab-project-2')
  })

  it('stays on the current route when an inactive tab is closed', () => {
    const store = createMockStore({ openTabs: [projectTab(1), projectTab(2)] })

    renderTitleBar(store, `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`)
    fireEvent.click(getTabCloseButton('Project 2'))

    expect(navigateMock).not.toHaveBeenCalled()
    expect(store.getState().layout.openTabs.map((tab) => tab.id)).toEqual(['tab-project-1'])
    expect(store.getState().layout.activeTabId).toBe('tab-project-1')
  })

  it('titles the designer tab as the custom app page', () => {
    const store = createMockStore({
      openTabs: [
        projectTab(1),
        { id: 'tab-design', label: 'Custom Workshop', routePath: '/qappdesign', closable: true }
      ],
      activeTabId: 'tab-design'
    })

    renderTitleBar(store, '/qappdesign')

    expect(screen.getByText('Custom App')).toBeInTheDocument()
    expect(screen.queryByText('Custom Workshop')).toBeNull()
  })

  it('keeps the tab rename open while an IME is composing', () => {
    const store = createMockStore()

    renderTitleBar(store, `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-1`)
    fireEvent.doubleClick(screen.getByText('Project 1'))
    const input = screen.getByDisplayValue('Project 1')
    fireEvent.change(input, { target: { value: 'Renamed' } })

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })

    expect(screen.getByDisplayValue('Renamed')).toBe(input)
    expect(store.getState().layout.openTabs[0].label).toBe('Project 1')

    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.queryByDisplayValue('Renamed')).toBeNull()
    expect(store.getState().layout.openTabs[0].label).toBe('Renamed')
  })
})
