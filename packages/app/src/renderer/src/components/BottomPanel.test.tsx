import React from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import BottomPanel from './BottomPanel'
import { MAX_COMFY_OUTPUT_LINES } from '@renderer/store/slices/comfyProcess'
import { normalizeLogBatch } from '@renderer/utils/logText'

const dispatchMock = vi.fn()
const clearOutputMock = vi.fn()
const setPidMock = vi.fn()
const setIsRunningMock = vi.fn()
const setIsManagedMock = vi.fn()
const addOutputMock = vi.fn()
const comfyPortDetectMock = vi.fn()
const startComfyUIMock = vi.fn()
const killSubProcessMock = vi.fn()
let bottomPanelActiveTab = 'elements'
const idleComfyState = {
  isRunning: false,
  isManaged: false,
  pid: 0,
  output: ['[comfyui] previous run line']
}
let comfyState = idleComfyState

vi.mock('../store', () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      layout: {
        bottomPanelVisible: true,
        bottomPanelActiveTab,
        bottomPanelMaximized: false
      }
    })
}))

vi.mock('../store/slices/layoutSlice', () => ({
  toggleBottomPanel: () => ({ type: 'toggleBottomPanel' }),
  toggleBottomPanelMaximized: () => ({ type: 'toggleBottomPanelMaximized' }),
  setBottomPanelTab: (value: unknown) => ({ type: 'setBottomPanelTab', payload: value })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcLog: {
      watchAppLogs: vi.fn(async () => undefined)
    },
    svcHyper: {
      comfyPortDetect: comfyPortDetectMock,
      startComfyUI: startComfyUIMock,
      killSubProcess: killSubProcessMock
    }
  })
}))

vi.mock('@renderer/store/hooks/comfyProcess', () => ({
  useComfyProcess: () => ({
    state: comfyState,
    setPid: setPidMock,
    setIsRunning: setIsRunningMock,
    setIsManaged: setIsManagedMock,
    addOutput: addOutputMock,
    clearOutput: clearOutputMock
  }),
  useComfyProcessActions: () => ({
    setPid: setPidMock,
    setIsRunning: setIsRunningMock,
    setIsManaged: setIsManagedMock,
    addOutput: addOutputMock,
    clearOutput: clearOutputMock
  }),
  useComfyProcessSelector: (selector: (state: typeof comfyState) => unknown) => selector(comfyState)
}))

function expectRowValue(label: string, value: string): void {
  const rows = screen
    .getAllByText(label)
    .map((element) => element.parentElement)
    .filter((element): element is HTMLElement => Boolean(element))
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.some((row) => within(row).queryByText(value))).toBe(true)
}

describe('BottomPanel log rendering', () => {
  it('keeps only the bounded ComfyUI log window for rendering', () => {
    const lines = normalizeLogBatch(
      Array.from({ length: 20_000 }, (_, index) => `line-${index}`),
      MAX_COMFY_OUTPUT_LINES
    )

    expect(lines[0]).toBe(`line-${20_000 - MAX_COMFY_OUTPUT_LINES}`)
    expect(lines.at(-1)).toBe('line-19999')
    expect(lines).not.toContain('line-8999')
    expect(lines).toHaveLength(MAX_COMFY_OUTPUT_LINES)
  })
})

describe('BottomPanel element info', () => {
  beforeEach(() => {
    dispatchMock.mockClear()
    clearOutputMock.mockClear()
    setPidMock.mockClear()
    setIsRunningMock.mockClear()
    setIsManagedMock.mockClear()
    addOutputMock.mockClear()
    comfyPortDetectMock.mockReset()
    startComfyUIMock.mockReset()
    killSubProcessMock.mockReset()
    bottomPanelActiveTab = 'elements'
    comfyState = idleComfyState
  })

  it('renders richer image, video, and 3D inspection fields with fallback values', async () => {
    render(<BottomPanel />)

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('canvas:selection-info', {
          detail: {
            canvasId: 'canvas-1',
            projectName: 'Project',
            selectionCount: 3,
            structure: {
              selection: {
                itemIds: ['img-1', 'video-1', 'model-1'],
                groupIds: [],
                bounds: { x: 12, y: 24, width: 640, height: 360 }
              },
              selectionItems: [
                {
                  id: 'img-1',
                  type: 'image',
                  x: 12,
                  y: 24,
                  width: 320,
                  height: 213.33,
                  zIndex: 1,
                  locked: false,
                  bounds: { x: 12, y: 24, width: 320, height: 213.33 },
                  fileName: 'hero.png',
                  provenance: {
                    kind: 'external',
                    sourceFileName: 'concept-sheet.psd'
                  }
                },
                {
                  id: 'video-1',
                  type: 'video',
                  x: 360,
                  y: 24,
                  width: 320,
                  height: 180,
                  zIndex: 2,
                  locked: false,
                  bounds: { x: 360, y: 24, width: 320, height: 180 },
                  fileName: 'shot.mp4'
                },
                {
                  id: 'model-1',
                  type: 'model3d',
                  x: 40,
                  y: 280,
                  width: 220,
                  height: 220,
                  zIndex: 3,
                  locked: true,
                  bounds: { x: 40, y: 280, width: 220, height: 220 },
                  fileName: 'character.glb'
                }
              ],
              references: [],
              documents: []
            },
            assetMetadata: [
              {
                itemId: 'img-1',
                type: 'image',
                fileName: 'hero.png',
                mimeType: 'image/png',
                sizeBytes: 1536,
                sourceUrl: 'data:image/png;base64,AAAA',
                extra: {
                  originalFileName: 'concept-sheet.psd',
                  localFileName: 'hero.png',
                  fileFormat: 'PNG',
                  resourceKind: 'data-url',
                  displayAspectRatio: 1.5,
                  rotation: 0,
                  scaleX: 1,
                  scaleY: 1,
                  locked: false,
                  sourceWidth: 1536,
                  sourceHeight: 1024,
                  sourceAspectRatio: 1.5,
                  crop: null,
                  hasAlpha: false,
                  colorSpace: null,
                  textureUsage: null
                }
              },
              {
                itemId: 'video-1',
                type: 'video',
                fileName: 'shot.mp4',
                mimeType: 'video/mp4',
                sourceUrl: 'blob:video-1',
                extra: {
                  originalFileName: 'shot.mp4',
                  localFileName: 'shot.mp4',
                  fileFormat: 'MP4',
                  resourceKind: 'blob-url',
                  displayAspectRatio: 1.778,
                  rotation: 0,
                  scaleX: 1,
                  scaleY: 1,
                  locked: false,
                  sourceWidth: null,
                  sourceHeight: null,
                  sourceAspectRatio: null,
                  durationSeconds: 12.5,
                  currentTimeSeconds: 2.1,
                  fps: null,
                  codec: null,
                  bitrateKbps: null,
                  playing: false,
                  muted: true,
                  volume: 0.5,
                  loop: true,
                  colorSpace: null,
                  audioChannels: null
                }
              },
              {
                itemId: 'model-1',
                type: 'model3d',
                fileName: 'character.glb',
                mimeType: 'model/gltf-binary',
                sourceUrl: 'blob:model-1',
                textures: ['albedo.png', 'normal.png'],
                extra: {
                  originalFileName: 'character.glb',
                  localFileName: 'character.glb',
                  fileFormat: 'GLB',
                  resourceKind: 'blob-url',
                  displayAspectRatio: 1,
                  rotation: 0,
                  scaleX: 1,
                  scaleY: 1,
                  locked: true,
                  textureCount: 2,
                  vertexCount: 4096,
                  faceCount: 2048,
                  materialCount: 3,
                  animationCount: 2,
                  boneCount: 64,
                  uvSetCount: 2,
                  normalData: true,
                  tangentData: false
                }
              }
            ],
            layerIndexByItemId: {
              'img-1': 1,
              'video-1': 2,
              'model-1': 3
            }
          }
        })
      )
    })

    expectRowValue('bottom_panel.element.original_file_name', 'concept-sheet.psd')
    expectRowValue('bottom_panel.element.local_file_name', 'hero.png')
    expectRowValue('bottom_panel.element.size_bytes', '1.5 KB')
    expect(screen.getByText('1536 x 1024')).toBeTruthy()
    expectRowValue('bottom_panel.element.alpha_channel', 'bottom_panel.element.no')
    expectRowValue('bottom_panel.element.duration', '0:13')
    expectRowValue('bottom_panel.element.texture_count', '2')
    expectRowValue('bottom_panel.element.vertex_count', '4096')
    expectRowValue('bottom_panel.element.face_count', '2048')
    expectRowValue('bottom_panel.element.material_count', '3')
    expectRowValue('bottom_panel.element.animation_count', '2')
    expectRowValue('bottom_panel.element.bone_count', '64')
    expectRowValue('bottom_panel.element.uv_set_count', '2')
    expectRowValue('bottom_panel.element.normal_data', 'bottom_panel.element.yes')
    expectRowValue('bottom_panel.element.tangent_data', 'bottom_panel.element.no')
  })

  it('caps rendered element detail cards for huge selections', async () => {
    render(<BottomPanel />)

    const selectionItems = Array.from({ length: 75 }, (_, index) => ({
      id: `img-${index + 1}`,
      type: 'image',
      x: index * 12,
      y: index * 8,
      width: 320,
      height: 180,
      zIndex: index,
      locked: false,
      bounds: { x: index * 12, y: index * 8, width: 320, height: 180 },
      fileName: `image-${index + 1}.png`
    }))

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('canvas:selection-info', {
          detail: {
            canvasId: 'canvas-large-selection',
            projectName: 'Project',
            selectionCount: selectionItems.length,
            structure: {
              selection: {
                itemIds: selectionItems.map((item) => item.id),
                groupIds: [],
                bounds: { x: 0, y: 0, width: 2400, height: 1600 }
              },
              selectionItems,
              references: [],
              documents: []
            },
            assetMetadata: [],
            layerIndexByItemId: {}
          }
        })
      )
    })

    expect(screen.getAllByTestId('element-info-card')).toHaveLength(60)
    expect(screen.getByTestId('element-panel-render-limit').textContent).toBe(
      'bottom_panel.element.render_limit'
    )
  })

  it('marks an already-running ComfyUI process as running', async () => {
    bottomPanelActiveTab = 'comfyui'
    comfyPortDetectMock.mockResolvedValue({ pid: 15756 })

    render(<BottomPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'terminal.btn_start' }))

    await act(async () => {})

    expect(setPidMock).toHaveBeenCalledWith(15756)
    expect(setIsRunningMock).toHaveBeenCalledWith(true)
    expect(setIsManagedMock).toHaveBeenCalledWith(false)
    expect(startComfyUIMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'terminal.btn_stop' })).toBeDisabled()
  })

  it('stops a managed ComfyUI process and marks it as stopped', async () => {
    bottomPanelActiveTab = 'comfyui'
    comfyState = { ...idleComfyState, isRunning: true, isManaged: true, pid: 4321 }
    killSubProcessMock.mockResolvedValue(undefined)

    render(<BottomPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'terminal.btn_stop' }))

    await act(async () => {})

    expect(killSubProcessMock).toHaveBeenCalledWith({ pid: 4321 })
    expect(addOutputMock.mock.calls.map(([line]) => line)).toEqual([
      'terminal.stopping_server',
      'terminal.server_stopped'
    ])
    expect(setIsRunningMock).toHaveBeenCalledWith(false)
  })

  it('logs a failed stop and keeps the ComfyUI process marked as running', async () => {
    bottomPanelActiveTab = 'comfyui'
    comfyState = { ...idleComfyState, isRunning: true, isManaged: true, pid: 4321 }
    killSubProcessMock.mockRejectedValue(new Error('access denied'))

    render(<BottomPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'terminal.btn_stop' }))

    await act(async () => {})

    expect(killSubProcessMock).toHaveBeenCalledWith({ pid: 4321 })
    expect(addOutputMock.mock.calls.map(([line]) => line)).toEqual([
      'terminal.stopping_server',
      'ERROR> access denied'
    ])
    expect(setIsRunningMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'terminal.btn_stop' })).toBeEnabled()
  })

  it('allows clearing the dedicated ComfyUI log panel', () => {
    bottomPanelActiveTab = 'comfyui'

    render(<BottomPanel />)

    fireEvent.click(screen.getByRole('button', { name: 'terminal.clear' }))

    expect(clearOutputMock).toHaveBeenCalledTimes(1)
  })
})

describe('BottomPanel tab strip', () => {
  beforeEach(() => {
    dispatchMock.mockClear()
    bottomPanelActiveTab = 'elements'
    comfyState = idleComfyState
  })

  it('exposes the panels as tabs with a roving tabIndex', () => {
    const view = render(<BottomPanel />)

    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'terminal.terminal_log',
      'ComfyUI',
      'bottom_panel.element.tab_label'
    ])
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true'])
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, -1, 0])
    const panel = screen.getByRole('tabpanel')
    expect(tabs[2].getAttribute('aria-controls')).toBe(panel.id)
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs[2].id)

    bottomPanelActiveTab = 'comfyui'
    view.rerender(<BottomPanel />)

    const updated = screen.getAllByRole('tab')
    expect(updated.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false'
    ])
    expect(updated.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1])
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(updated[1].id)
  })

  it('moves focus with the arrow keys (wrapping) and selects only on Enter or Space', () => {
    render(<BottomPanel />)
    const tabs = screen.getAllByRole('tab')

    tabs[2].focus()
    fireEvent.keyDown(tabs[2], { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabs[0])
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tabs[2])
    fireEvent.keyDown(tabs[2], { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tabs[1])
    expect(dispatchMock).not.toHaveBeenCalled()

    fireEvent.keyDown(tabs[1], { key: 'Enter' })
    expect(dispatchMock).toHaveBeenLastCalledWith({ type: 'setBottomPanelTab', payload: 'comfyui' })

    fireEvent.keyDown(tabs[1], { key: 'Home' })
    expect(document.activeElement).toBe(tabs[0])
    fireEvent.keyDown(tabs[0], { key: ' ' })
    expect(dispatchMock).toHaveBeenLastCalledWith({
      type: 'setBottomPanelTab',
      payload: 'terminal'
    })
    expect(dispatchMock).toHaveBeenCalledTimes(2)
  })
})
