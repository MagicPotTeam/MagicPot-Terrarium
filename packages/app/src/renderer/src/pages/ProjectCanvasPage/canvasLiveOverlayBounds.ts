import React from 'react'

import type { CanvasExportBounds } from './groupPlaybackUtils'
import {
  createCanvasDomOverlayLookupCache,
  findCanvasItemOverlayElement,
  type CanvasDomOverlayLookupCache
} from './canvasDomOverlayLookup'
import { getCanvasItemBounds } from './projectCanvasPageShared'
import type { CanvasItem } from './types'

export const CANVAS_LIVE_VISUAL_BOUNDS_CHANGE_EVENT = 'canvas:live-visual-bounds-change'
const CANVAS_LIVE_BOUNDS_MIN_REVISION_INTERVAL_MS = 32
const CANVAS_LIVE_BOUNDS_MAX_DEFERRED_FRAMES = 3

type CanvasViewportRect = {
  left: number
  top: number
}

type StageNodeLike = {
  getClientRect?: () => CanvasExportBounds
}

type StageLike = {
  findOne?: (selector: string) => StageNodeLike | null | undefined
}

type StageRefLike = {
  getStage?: () => StageLike | null
}

type SelectionOverlayGroupLike = {
  id: string
  bounds: CanvasExportBounds
  validItems: CanvasItem[]
}

type LiveBoundsChangeDetail = {
  itemIds?: string[]
}

export function dispatchCanvasLiveVisualBoundsChange(itemIds?: string[]) {
  window.dispatchEvent(
    new CustomEvent<LiveBoundsChangeDetail>(CANVAS_LIVE_VISUAL_BOUNDS_CHANGE_EVENT, {
      detail: itemIds && itemIds.length > 0 ? { itemIds } : undefined
    })
  )
}

/**
 * Per-pass DOM measurement memo for overlay bounds. Create one per synchronous pass and never keep
 * it across renders or awaits: overlays mount and unmount, and layout moves between passes.
 */
export type CanvasOverlayMeasurePass = {
  lookupCache: CanvasDomOverlayLookupCache
  getContainerRect: (container: HTMLElement) => CanvasViewportRect
  getElementRect: (element: HTMLElement) => DOMRect
}

export function createCanvasOverlayMeasurePass(): CanvasOverlayMeasurePass {
  const lookupCache = createCanvasDomOverlayLookupCache()
  const elementRects = new Map<HTMLElement, DOMRect>()
  let containerRectOwner: HTMLElement | null = null
  let containerRect: CanvasViewportRect | null = null

  return {
    lookupCache,
    getContainerRect: (container) => {
      if (containerRectOwner !== container || !containerRect) {
        const rect = container.getBoundingClientRect()
        containerRectOwner = container
        containerRect = { left: rect.left, top: rect.top }
      }
      return containerRect
    },
    getElementRect: (element) => {
      const cached = elementRects.get(element)
      if (cached) {
        return cached
      }
      const rect = element.getBoundingClientRect()
      elementRects.set(element, rect)
      return rect
    }
  }
}

export function measureCanvasOverlayStageRect(
  canvasContainer: HTMLElement | null,
  item: CanvasItem,
  pass?: CanvasOverlayMeasurePass
): CanvasExportBounds | null {
  if (!canvasContainer) return null

  const element = findCanvasItemOverlayElement(canvasContainer, item, pass?.lookupCache)
  if (!element) return null

  const containerRect = pass
    ? pass.getContainerRect(canvasContainer)
    : canvasContainer.getBoundingClientRect()
  const elementRect = pass ? pass.getElementRect(element) : element.getBoundingClientRect()

  return {
    x: elementRect.left - containerRect.left,
    y: elementRect.top - containerRect.top,
    width: elementRect.width,
    height: elementRect.height
  }
}

function stageRectToCanvasBounds(
  rect: CanvasExportBounds,
  stagePos: { x: number; y: number },
  stageScale: number
): CanvasExportBounds {
  const scale = Math.max(Math.abs(stageScale), 0.0001)
  return {
    x: (rect.x - stagePos.x) / scale,
    y: (rect.y - stagePos.y) / scale,
    width: rect.width / scale,
    height: rect.height / scale
  }
}

function getCanvasItemVisualBounds(
  item: CanvasItem,
  options: {
    canvasContainer: HTMLDivElement | null
    measurePass?: CanvasOverlayMeasurePass
    stagePos: { x: number; y: number }
    stageRef: React.RefObject<StageRefLike | null>
    stageScale: number
  }
): CanvasExportBounds | null {
  const { canvasContainer, stagePos, stageRef, stageScale } = options

  if (
    item.type === 'image' ||
    item.type === 'video' ||
    item.type === 'model3d' ||
    item.type === 'html'
  ) {
    const overlayRect = measureCanvasOverlayStageRect(canvasContainer, item, options.measurePass)
    if (overlayRect && overlayRect.width > 0 && overlayRect.height > 0) {
      return stageRectToCanvasBounds(overlayRect, stagePos, stageScale)
    }
  }

  const stage = stageRef.current?.getStage?.()
  const nodeRect = stage?.findOne?.(`#${item.id}`)?.getClientRect?.()
  if (nodeRect && nodeRect.width > 0 && nodeRect.height > 0) {
    return stageRectToCanvasBounds(nodeRect, stagePos, stageScale)
  }

  const fallback = getCanvasItemBounds(item)
  return {
    x: fallback.minX,
    y: fallback.minY,
    width: Math.max(1, fallback.maxX - fallback.minX),
    height: Math.max(1, fallback.maxY - fallback.minY)
  }
}

function getCanvasItemsVisualBounds(
  items: CanvasItem[],
  options: {
    canvasContainer: HTMLDivElement | null
    stagePos: { x: number; y: number }
    stageRef: React.RefObject<StageRefLike | null>
    stageScale: number
  }
): CanvasExportBounds | null {
  if (items.length === 0) return null

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const visualBoundsOptions = {
    ...options,
    measurePass: createCanvasOverlayMeasurePass()
  }

  for (const item of items) {
    const bounds = getCanvasItemVisualBounds(item, visualBoundsOptions)
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) continue
    minX = Math.min(minX, bounds.x)
    minY = Math.min(minY, bounds.y)
    maxX = Math.max(maxX, bounds.x + bounds.width)
    maxY = Math.max(maxY, bounds.y + bounds.height)
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return null
  }

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY
  }
}

export function useLiveSelectionOverlayGroups<TGroup extends SelectionOverlayGroupLike>(options: {
  canvasContainerRef: React.RefObject<HTMLDivElement | null>
  selectionOverlayGroups: TGroup[]
  stagePos: { x: number; y: number }
  stageRef: React.RefObject<StageRefLike | null>
  stageScale: number
}) {
  const { canvasContainerRef, selectionOverlayGroups, stagePos, stageRef, stageScale } = options
  const [revision, setRevision] = React.useState(0)
  const scheduledFrameRef = React.useRef<number | null>(null)
  const lastRevisionAtRef = React.useRef(Number.NEGATIVE_INFINITY)
  const deferredRevisionFrameCountRef = React.useRef(0)

  const trackedItemIds = React.useMemo(
    () =>
      new Set(selectionOverlayGroups.flatMap((group) => group.validItems.map((item) => item.id))),
    [selectionOverlayGroups]
  )

  React.useEffect(() => {
    const commitRevision = (timestamp: number) => {
      const now = Number.isFinite(timestamp) ? timestamp : performance.now()
      scheduledFrameRef.current = null

      if (
        now - lastRevisionAtRef.current < CANVAS_LIVE_BOUNDS_MIN_REVISION_INTERVAL_MS &&
        deferredRevisionFrameCountRef.current < CANVAS_LIVE_BOUNDS_MAX_DEFERRED_FRAMES
      ) {
        deferredRevisionFrameCountRef.current += 1
        scheduledFrameRef.current = window.requestAnimationFrame(commitRevision)
        return
      }

      deferredRevisionFrameCountRef.current = 0
      lastRevisionAtRef.current = now
      setRevision((current) => current + 1)
    }

    const scheduleRevision = () => {
      if (scheduledFrameRef.current !== null) return

      scheduledFrameRef.current = window.requestAnimationFrame(commitRevision)
    }

    const handleLiveBoundsChange = (event: Event) => {
      if (trackedItemIds.size === 0) return

      const detail = (event as CustomEvent<LiveBoundsChangeDetail>).detail
      const changedItemIds = detail?.itemIds
      if (
        Array.isArray(changedItemIds) &&
        changedItemIds.length > 0 &&
        !changedItemIds.some((itemId) => trackedItemIds.has(itemId))
      ) {
        return
      }

      scheduleRevision()
    }

    window.addEventListener(CANVAS_LIVE_VISUAL_BOUNDS_CHANGE_EVENT, handleLiveBoundsChange)
    return () => {
      window.removeEventListener(CANVAS_LIVE_VISUAL_BOUNDS_CHANGE_EVENT, handleLiveBoundsChange)
      if (scheduledFrameRef.current !== null) {
        window.cancelAnimationFrame(scheduledFrameRef.current)
        scheduledFrameRef.current = null
      }
      deferredRevisionFrameCountRef.current = 0
    }
  }, [trackedItemIds])

  return React.useMemo(
    () =>
      selectionOverlayGroups.map((group) => {
        const liveBounds = getCanvasItemsVisualBounds(group.validItems, {
          canvasContainer: canvasContainerRef.current,
          stagePos,
          stageRef,
          stageScale
        })

        return liveBounds ? { ...group, bounds: liveBounds } : group
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision invalidates cached live DOM measurements.
    [canvasContainerRef, revision, selectionOverlayGroups, stagePos, stageRef, stageScale]
  )
}
