import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { useCanvasGroupPlayback } from './useCanvasGroupPlayback'
import type { CanvasExportBounds } from './groupPlaybackUtils'
import type { CanvasGroup, CanvasImageItem, CanvasItem } from './types'

function createImageItem(id: string, x: number): CanvasImageItem {
  return {
    id,
    type: 'image',
    x,
    y: 0,
    width: 10,
    height: 10,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false,
    src: `https://example.com/${id}.png`
  }
}

function createGroup(id: string, itemIds: string[]): CanvasGroup {
  return { id, name: id, itemIds, createdAt: '2026-01-01T00:00:00.000Z' }
}

function renderGroupPlayback(
  selectedIds: Set<string>,
  getCanvasItemsVisualBounds: (items: CanvasItem[]) => CanvasExportBounds | null
) {
  const items = ['a1', 'a2', 'b1', 'b2', 'c1'].map((id, index) => createImageItem(id, index * 20))
  const groups = [
    createGroup('group-a', ['a1', 'a2']),
    createGroup('group-b', ['b1', 'b2']),
    createGroup('group-c', ['c1'])
  ]
  const noop = vi.fn()
  return renderHook(() =>
    useCanvasGroupPlayback({
      groups,
      items,
      selectedIds,
      getCanvasItemsVisualBounds,
      canvasBoundsToStageRect: (bounds) => bounds,
      focusCanvasBounds: noop,
      handleCloseGroupMenu: noop,
      lastClickedIdRef: { current: null },
      setItems: noop,
      setModel3DViewerItemId: noop,
      setSelectedIds: noop,
      setSelectionRect: noop,
      setTool: noop,
      notifyInfo: noop,
      notifySuccess: noop,
      notifyError: noop,
      t: ((key: string) => key) as never,
      isChineseUi: false
    })
  )
}

function boundsOf(items: CanvasItem[]): CanvasExportBounds {
  const minX = Math.min(...items.map((item) => item.x))
  const maxX = Math.max(...items.map((item) => item.x + item.width))
  return { x: minX, y: 0, width: maxX - minX, height: 10 }
}

afterEach(() => {
  cleanup()
})

describe('useCanvasGroupPlayback selection bounds', () => {
  it('does not measure groups when no group member is selected', () => {
    const getCanvasItemsVisualBounds = vi.fn(boundsOf)
    const { result } = renderGroupPlayback(new Set(['unrelated']), getCanvasItemsVisualBounds)

    expect(getCanvasItemsVisualBounds).not.toHaveBeenCalled()
    expect(result.current.selectionOverlayGroups).toEqual([])
    expect(result.current.exactSelectedGroup).toBeNull()
  })

  it('measures only the groups that contain a selected member', () => {
    const getCanvasItemsVisualBounds = vi.fn(boundsOf)
    const { result } = renderGroupPlayback(new Set(['b2']), getCanvasItemsVisualBounds)

    expect(getCanvasItemsVisualBounds).toHaveBeenCalledTimes(1)
    expect(getCanvasItemsVisualBounds.mock.calls[0][0].map((item) => item.id)).toEqual(['b1', 'b2'])
    expect(result.current.selectionOverlayGroups).toHaveLength(1)
    expect(result.current.selectionOverlayGroups[0]).toMatchObject({
      id: 'group-b',
      bounds: { x: 40, y: 0, width: 30, height: 10 },
      selectedMemberIds: ['b2']
    })
    expect(result.current.exactSelectedGroup).toBeNull()
  })

  it('still drops a selected group whose bounds cannot be measured', () => {
    const getCanvasItemsVisualBounds = vi.fn(() => null)
    const { result } = renderGroupPlayback(new Set(['c1']), getCanvasItemsVisualBounds)

    expect(getCanvasItemsVisualBounds).toHaveBeenCalledTimes(1)
    expect(result.current.selectionOverlayGroups).toEqual([])
    expect(result.current.exactSelectedGroup).toBeNull()
  })

  it('keeps the exact selected group', () => {
    const getCanvasItemsVisualBounds = vi.fn(boundsOf)
    const { result } = renderGroupPlayback(new Set(['a1', 'a2']), getCanvasItemsVisualBounds)

    expect(getCanvasItemsVisualBounds).toHaveBeenCalledTimes(1)
    expect(result.current.exactSelectedGroup).toMatchObject({
      id: 'group-a',
      bounds: { x: 0, y: 0, width: 30, height: 10 },
      selectedMemberIds: ['a1', 'a2']
    })
    // Multi-selections never show group chips.
    expect(result.current.selectionOverlayGroups).toEqual([])
  })
})
