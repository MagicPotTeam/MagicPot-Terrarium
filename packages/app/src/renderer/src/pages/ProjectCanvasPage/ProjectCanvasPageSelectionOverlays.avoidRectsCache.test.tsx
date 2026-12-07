import React from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { ThemeProvider } from '@mui/material'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Stage as KonvaStage } from 'konva/lib/Stage'

import { theme } from '@renderer/theme'
import ProjectCanvasPageSelectionOverlays from './ProjectCanvasPageSelectionOverlays'
import type { CanvasDragPayload } from './projectCanvasPageShared'
import type { CanvasItem } from './types'

const layoutCalls = vi.hoisted(
  () =>
    [] as Array<{
      avoidRects: unknown
      preferredPlacement: unknown
      result: unknown
    }>
)

vi.mock('./canvasSelectionLayoutUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./canvasSelectionLayoutUtils')>()
  return {
    ...actual,
    resolveSelectionActionToolbarPosition: (
      ...args: Parameters<typeof actual.resolveSelectionActionToolbarPosition>
    ) => {
      const result = actual.resolveSelectionActionToolbarPosition(...args)
      layoutCalls.push({
        avoidRects: structuredClone(args[2]?.avoidRects ?? []),
        preferredPlacement: args[2]?.preferredPlacement,
        result: structuredClone(result)
      })
      return result
    }
  }
})

vi.mock('react-konva', () => ({
  Line: () => null
}))

vi.mock('konva', () => ({
  default: {}
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      language: 'en-US',
      resolvedLanguage: 'en-US'
    }
  })
}))

type Rect = { left: number; top: number; width: number; height: number }

function mockElementRect(element: HTMLElement, getRect: () => Rect) {
  const spy = vi.fn(() => {
    const rect = getRect()
    return {
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({})
    }
  })
  Object.defineProperty(element, 'getBoundingClientRect', { configurable: true, value: spy })
  return spy
}

function createImageItem(id: string, x: number, y: number): CanvasItem {
  return {
    id,
    type: 'image',
    src: `${id}.png`,
    x,
    y,
    width: 96,
    height: 96,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false
  }
}

const items: CanvasItem[] = [
  createImageItem('image-1', 300, 260),
  createImageItem('image-2', 460, 260),
  {
    id: 'text-1',
    type: 'text',
    text: 'Canvas text',
    fill: '#ffffff',
    fontSize: 24,
    fontFamily: 'system-ui',
    fontWeight: 'normal',
    x: 330,
    y: 150,
    width: 180,
    height: 72,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false
  },
  {
    id: 'caption-1',
    type: 'annotation',
    shape: 'text-anno',
    stroke: '#ef4444',
    fillOpacity: 0,
    strokeWidth: 2,
    label: '',
    text: 'caption',
    fontSize: 20,
    x: 300,
    y: 360,
    width: 96,
    height: 30,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 2,
    locked: false,
    attachedToId: 'image-1',
    attachmentPlacement: 'bottom-center'
  } as CanvasItem,
  ...Array.from({ length: 30 }, (_, index) =>
    createImageItem(`other-${index}`, (index % 10) * 120 - 200, Math.floor(index / 10) * 140 + 40)
  )
]
const selectedIds = new Set(['image-1', 'image-2'])

function createBoard(getCaptionRect: () => Rect) {
  const container = document.createElement('div')
  Object.defineProperty(container, 'clientWidth', { configurable: true, value: 1000 })
  Object.defineProperty(container, 'clientHeight', { configurable: true, value: 700 })
  mockElementRect(container, () => ({ left: 10, top: 20, width: 1000, height: 700 }))

  const textOverlay = document.createElement('div')
  textOverlay.dataset.canvasItemId = 'text-1'
  textOverlay.dataset.canvasOverlay = 'text'
  const textRectSpy = mockElementRect(textOverlay, () => ({
    left: 340,
    top: 150,
    width: 180,
    height: 72
  }))
  const captionOverlay = document.createElement('div')
  captionOverlay.dataset.canvasItemId = 'caption-1'
  captionOverlay.dataset.canvasOverlay = 'annotation'
  const captionRectSpy = mockElementRect(captionOverlay, getCaptionRect)
  container.append(textOverlay, captionOverlay)
  document.body.appendChild(container)

  return {
    container,
    textRectSpy,
    captionRectSpy,
    // Props stay referentially stable between frames, as they do during a real drag.
    canvasContainerRef: { current: container as HTMLDivElement },
    stagePos: { x: 0, y: 0 },
    stageRef: {
      current: { getStage: () => null }
    } as unknown as React.RefObject<KonvaStage | null>,
    stageSize: { width: 1000, height: 700 },
    stagePosRef: { current: { x: 0, y: 0 } },
    stageScaleRef: { current: 1 }
  }
}

type Board = ReturnType<typeof createBoard>
type Bounds = { x: number; y: number; width: number; height: number }

function renderOverlays(board: Board, liveMultiSelectionBounds: Bounds | null, key = 'live') {
  return (
    <ThemeProvider theme={theme} key={key}>
      <ProjectCanvasPageSelectionOverlays
        tool="select"
        selectionOverlayGroups={[]}
        exactSelectedGroup={null}
        liveMultiSelectionBounds={liveMultiSelectionBounds}
        stagePos={board.stagePos}
        stagePosRef={board.stagePosRef}
        stageScale={1}
        stageScaleRef={board.stageScaleRef}
        stageSize={board.stageSize}
        selectedIds={selectedIds}
        items={items}
        stageRef={board.stageRef}
        canvasContainerRef={board.canvasContainerRef}
        canvasContainerElement={board.container as HTMLDivElement}
        lastClickedId="image-1"
        mediaCaptionActionLabel="Edit caption"
        legacySelectionToolbarEnabled={false}
        groupCreateLabel="Group"
        handleFocusGroup={vi.fn()}
        buildCanvasDragPayload={vi.fn((): CanvasDragPayload => ({ sourceCanvasId: 'canvas-1' }))}
        setCanvasDragPayload={vi.fn()}
        handleFlipImage={vi.fn()}
        handleCropImage={vi.fn()}
        handleCopyCanvasImage={vi.fn()}
        handleDownloadCanvasImage={vi.fn()}
        handleOpenAgentSendMenu={vi.fn()}
        handleOpenMediaCaptionEditor={vi.fn()}
        handleSendCanvasItemsToAgent={vi.fn()}
        handleToggleVideoPlayback={vi.fn()}
        handleOpenModel3DViewer={vi.fn()}
        handleOpenDccExportMenu={vi.fn()}
        handleDownloadBlobItem={vi.fn()}
        handleCopyCanvasItemsAsImage={vi.fn()}
        handleDownloadCanvasItemsAsImage={vi.fn()}
        getQuickCanvasItemsImageUrl={vi.fn(() => null)}
        prepareQuickCanvasItemsImageUrl={vi.fn(async () => null)}
        handleGenerateCanvasItems={vi.fn()}
        handleCreateGroup={vi.fn()}
        Model3DIcon={() => null}
        ExportIcon={() => null}
      />
    </ThemeProvider>
  )
}

function lastMultiSelectionLayoutCall() {
  const call = layoutCalls.filter((entry) => entry.preferredPlacement === 'above').at(-1)
  expect(call).toBeDefined()
  return call!
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  layoutCalls.length = 0
})

describe('ProjectCanvasPageSelectionOverlays multi-selection avoid rects', () => {
  it('measures unselected items once per live drag and matches the uncached layout each frame', () => {
    let frame = 0
    // The caption is attached to a selected image, so it moves with the drag.
    const captionRect = () => ({
      left: 310 + frame * 12,
      top: 370 + frame * 9,
      width: 96,
      height: 30
    })
    const cachedBoard = createBoard(captionRect)
    const freshBoard = createBoard(captionRect)
    const liveBoundsAt = (index: number): Bounds => ({
      x: 300 + index * 12,
      y: 200 + index * 9,
      width: 256,
      height: 96
    })

    const cached = render(renderOverlays(cachedBoard, liveBoundsAt(0)))
    const fresh = render(renderOverlays(freshBoard, liveBoundsAt(0), 'fresh-0'))
    const textReadsAfterFirstFrame = cachedBoard.textRectSpy.mock.calls.length
    expect(textReadsAfterFirstFrame).toBeGreaterThan(0)

    for (frame = 1; frame < 10; frame += 1) {
      if (frame === 6) {
        // A live pan moves the stage refs without new props: the cache must be rebuilt.
        cachedBoard.stagePosRef.current = { x: 40, y: -30 }
        freshBoard.stagePosRef.current = { x: 40, y: -30 }
      }
      const captionReadsBefore = cachedBoard.captionRectSpy.mock.calls.length
      act(() => {
        cached.rerender(renderOverlays(cachedBoard, liveBoundsAt(frame)))
      })
      const cachedCall = lastMultiSelectionLayoutCall()
      act(() => {
        fresh.rerender(renderOverlays(freshBoard, liveBoundsAt(frame), `fresh-${frame}`))
      })
      const freshCall = lastMultiSelectionLayoutCall()

      expect(cachedCall.avoidRects).toEqual(freshCall.avoidRects)
      expect(cachedCall.result).toEqual(freshCall.result)
      expect(cachedBoard.captionRectSpy.mock.calls.length).toBeGreaterThan(captionReadsBefore)
      expect(cachedBoard.textRectSpy.mock.calls.length).toBe(
        frame < 6 ? textReadsAfterFirstFrame : textReadsAfterFirstFrame + 1
      )
    }

    // Ending the live session measures fresh again, and so does the next session.
    const textReadsBeforeEnd = cachedBoard.textRectSpy.mock.calls.length
    act(() => {
      cached.rerender(renderOverlays(cachedBoard, null))
    })
    expect(cachedBoard.textRectSpy.mock.calls.length).toBeGreaterThan(textReadsBeforeEnd)
    const textReadsAfterEnd = cachedBoard.textRectSpy.mock.calls.length
    act(() => {
      cached.rerender(renderOverlays(cachedBoard, liveBoundsAt(3)))
    })
    expect(cachedBoard.textRectSpy.mock.calls.length).toBeGreaterThan(textReadsAfterEnd)
  })
})
