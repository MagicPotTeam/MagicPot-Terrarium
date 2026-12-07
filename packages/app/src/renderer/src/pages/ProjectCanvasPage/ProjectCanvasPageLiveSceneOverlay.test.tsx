import React from 'react'
import { act, render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { createCanvasDrawingDraftStore, type CanvasDrawingDraft } from './canvasDrawingDraftStore'
import ProjectCanvasPageLiveSceneOverlay from './ProjectCanvasPageLiveSceneOverlay'
import { ProjectCanvasPageSceneOverlay } from './ProjectCanvasPageSceneDecorations'

const overlayProps = {
  annotationColor: '#ef4444',
  annotationFillOpacity: 0,
  exactSelectedGroup: null,
  isFillableShape: () => false,
  selectionOverlayGroups: [],
  selectionRect: null,
  stagePos: { x: 0, y: 0 },
  stageScale: 1,
  tool: 'annotate'
}

function readPreview(container: HTMLElement) {
  const preview = container.querySelector('svg:not([data-canvas-selection-rect])')
  // The arrow marker id comes from useId, so it differs between two mounted overlays.
  return preview ? preview.outerHTML.replace(/«[^»]*»|:r[0-9a-z]+:|_r_[0-9a-z]+_/g, 'ID') : null
}

function renderReference(drawingState: CanvasDrawingDraft | null, stageScale = 1) {
  const { container, unmount } = render(
    <ProjectCanvasPageSceneOverlay
      {...overlayProps}
      stageScale={stageScale}
      drawingState={drawingState}
    />
  )
  const html = readPreview(container)
  unmount()
  return html
}

const rectStart: CanvasDrawingDraft = {
  shape: 'rect',
  startX: 10,
  startY: 20,
  x: 10,
  y: 20,
  w: 0,
  h: 0
}

describe('ProjectCanvasPageLiveSceneOverlay', () => {
  it('draws the live draft exactly as the scene overlay draws the same drawing state', () => {
    const store = createCanvasDrawingDraftStore()
    let parentRenders = 0
    function Parent() {
      parentRenders += 1
      return (
        <ProjectCanvasPageLiveSceneOverlay
          {...overlayProps}
          drawingDraftStore={store}
          drawingState={rectStart}
        />
      )
    }
    const { container } = render(<Parent />)
    expect(readPreview(container)).toBeNull()

    const drafts: CanvasDrawingDraft[] = [
      { ...rectStart, x: 10, y: 20, w: 40, h: 30 },
      { ...rectStart, shape: 'rounded-rect', x: 4, y: 8, w: 120, h: 60 },
      { ...rectStart, shape: 'ellipse', x: 4, y: 8, w: 50, h: 70 },
      { ...rectStart, shape: 'arrow', endX: 90, endY: 140 },
      { ...rectStart, shape: 'freedraw', points: [10, 20, 30, 25, 60, 80, 65, 90] }
    ]
    for (const draft of drafts) {
      act(() => store.set(draft))
      expect(readPreview(container), draft.shape).toBe(renderReference(draft))
      expect(readPreview(container), draft.shape).not.toBeNull()
    }
    expect(parentRenders).toBe(1)
  })

  it('keeps the live geometry when the stage re-renders mid-stroke with a new scale', () => {
    const store = createCanvasDrawingDraftStore()
    const { container, rerender } = render(
      <ProjectCanvasPageLiveSceneOverlay
        {...overlayProps}
        drawingDraftStore={store}
        drawingState={rectStart}
      />
    )
    const draft = { ...rectStart, w: 80, h: 50 }
    act(() => store.set(draft))

    rerender(
      <ProjectCanvasPageLiveSceneOverlay
        {...overlayProps}
        stageScale={2}
        drawingDraftStore={store}
        drawingState={rectStart}
      />
    )

    expect(readPreview(container)).toBe(renderReference(draft, 2))
  })

  it('shows the drawingState prop when there is no live draft', () => {
    const drawn = { ...rectStart, w: 40, h: 30 }
    const { container } = render(
      <ProjectCanvasPageLiveSceneOverlay
        {...overlayProps}
        drawingDraftStore={createCanvasDrawingDraftStore()}
        drawingState={drawn}
      />
    )
    expect(readPreview(container)).toBe(renderReference(drawn))

    const withoutStore = render(
      <ProjectCanvasPageLiveSceneOverlay {...overlayProps} drawingState={drawn} />
    )
    expect(readPreview(withoutStore.container)).toBe(renderReference(drawn))
  })

  it('clears the preview when the draft ends', () => {
    const store = createCanvasDrawingDraftStore()
    const { container, rerender } = render(
      <ProjectCanvasPageLiveSceneOverlay
        {...overlayProps}
        drawingDraftStore={store}
        drawingState={rectStart}
      />
    )
    act(() => store.set({ ...rectStart, w: 40, h: 30 }))
    expect(readPreview(container)).not.toBeNull()

    act(() => {
      store.set(null)
      rerender(
        <ProjectCanvasPageLiveSceneOverlay
          {...overlayProps}
          drawingDraftStore={store}
          drawingState={null}
        />
      )
    })
    expect(readPreview(container)).toBeNull()
  })
})
