import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectCanvasComfyUIView from './ProjectCanvasComfyUIView'
import {
  CANVAS_COMFYUI_OPEN_EXTERNAL_EVENT,
  CANVAS_COMFYUI_RELOAD_EVENT
} from './canvasComfyViewState'

const ORIGIN = 'http://127.0.0.1:8188'

const h = vi.hoisted(() => ({
  canStart: true,
  isRunning: false,
  startComfyUI: vi.fn(),
  dispatch: vi.fn(),
  navigate: vi.fn(),
  openExternal: vi.fn(),
  fetch: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }))
vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    configUtils: {
      getComfyUIOrigin: () => ORIGIN,
      isManagedComfyUICommandAvailable: () => h.canStart
    }
  })
}))
vi.mock('@renderer/hooks/useStartComfyUI', () => ({
  COMFYUI_READY_EVENT: 'comfyui:ready',
  useStartComfyUI: () => ({ startComfyUI: h.startComfyUI, isRunning: h.isRunning })
}))
vi.mock('@renderer/store', () => ({ useAppDispatch: () => h.dispatch }))
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcShell: { openExternal: h.openExternal } })
}))

beforeEach(() => {
  h.canStart = true
  h.isRunning = false
  h.startComfyUI.mockReset()
  h.dispatch.mockReset()
  h.navigate.mockReset()
  h.openExternal.mockReset().mockResolvedValue(undefined)
  h.fetch.mockReset()
  vi.stubGlobal('fetch', h.fetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const frame = () => screen.queryByTitle('ComfyUI')

describe('ProjectCanvasComfyUIView', () => {
  it('loads nothing until it is first shown', () => {
    h.fetch.mockResolvedValue({})
    render(<ProjectCanvasComfyUIView active={false} />)

    expect(screen.queryByTestId('canvas-comfyui-view')).toBeNull()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('shows the ComfyUI page when the server answers, and keeps it while the canvas is in front', async () => {
    h.fetch.mockResolvedValue({})
    const { rerender } = render(<ProjectCanvasComfyUIView active />)

    await waitFor(() => expect(frame()).not.toBeNull())
    const shown = frame()
    expect(shown).toHaveAttribute('src', ORIGIN)
    // Without the last one a frame of another origin cannot focus itself (main/appRuntime.ts).
    expect(shown).toHaveAttribute(
      'allow',
      'clipboard-read; clipboard-write; fullscreen; focus-without-user-activation'
    )
    expect(h.fetch).toHaveBeenCalledWith(ORIGIN, expect.objectContaining({ mode: 'no-cors' }))

    rerender(<ProjectCanvasComfyUIView active={false} />)
    expect(frame()).toBe(shown)
    expect(screen.getByTestId('canvas-comfyui-view')).toHaveAttribute('aria-hidden', 'true')
  })

  it('offers to start the local ComfyUI and to show its log when nothing answers', async () => {
    h.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<ProjectCanvasComfyUIView active />)

    const start = await screen.findByRole('button', { name: 'canvas_comfyui.start' })
    expect(screen.getByText(ORIGIN)).toBeInTheDocument()
    fireEvent.click(start)
    expect(h.startComfyUI).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'canvas_comfyui.show_log' }))
    expect(h.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: 'comfyui',
        type: expect.stringContaining('setBottomPanelTab')
      })
    )
  })

  it('points to the environment settings when there is no local ComfyUI to start', async () => {
    h.canStart = false
    h.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<ProjectCanvasComfyUIView active />)

    fireEvent.click(await screen.findByRole('button', { name: 'canvas_comfyui.open_settings' }))
    expect(h.navigate).toHaveBeenCalledWith('/settings', { state: { tab: 'environment' } })
    expect(screen.queryByRole('button', { name: 'canvas_comfyui.start' })).toBeNull()
  })

  it('shows the page once ComfyUI reports it is ready', async () => {
    h.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<ProjectCanvasComfyUIView active />)
    await screen.findByRole('button', { name: 'canvas_comfyui.start' })

    h.fetch.mockResolvedValue({})
    act(() => {
      window.dispatchEvent(new CustomEvent('comfyui:ready'))
    })

    await waitFor(() => expect(frame()).not.toBeNull())
  })

  it('reloads the page and opens it in the browser on the toolbar requests', async () => {
    h.fetch.mockResolvedValue({})
    render(<ProjectCanvasComfyUIView active />)
    await waitFor(() => expect(frame()).not.toBeNull())
    const first = frame()

    act(() => {
      window.dispatchEvent(new CustomEvent(CANVAS_COMFYUI_RELOAD_EVENT))
    })
    await waitFor(() => expect(frame()).not.toBe(first))
    expect(frame()).not.toBeNull()

    act(() => {
      window.dispatchEvent(new CustomEvent(CANVAS_COMFYUI_OPEN_EXTERNAL_EVENT))
    })
    expect(h.openExternal).toHaveBeenCalledWith(ORIGIN)
  })
})
