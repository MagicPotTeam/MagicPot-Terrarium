/* eslint-disable @typescript-eslint/no-explicit-any */
import React from 'react'
import {
  STAGE_VIEWPORT_LAYER_BASE_STYLE,
  useStageViewportTransformDriver
} from './useStageViewportTransformDriver'
import { Box } from '@mui/material'
import MaxSizeLayout from '../../components/MaxSizeLayout'
import CanvasItemPlaceholder from './components/CanvasItemPlaceholder'
import CanvasAnimatedImageDomLayer from './components/CanvasAnimatedImageDomLayer'
import CanvasHighResolutionImageDomLayer from './components/CanvasHighResolutionImageDomLayer'
import { CanvasTextOverlayContent, CanvasTextOverlayFrame } from './components/CanvasTextOverlay'
import ProjectCanvasImageCropOverlay from './components/ProjectCanvasImageCropOverlay'
import ProjectCanvasImageInteractionOverlay from './components/ProjectCanvasImageInteractionOverlay'
import ProjectCanvasMultiSelectionTransformOverlay from './components/ProjectCanvasMultiSelectionTransformOverlay'
import ProjectCanvasRectItemInteractionOverlay, {
  type ProjectCanvasRectItemInteractionHandle,
  type ProjectCanvasRectItemTransform
} from './components/ProjectCanvasRectItemInteractionOverlay'
import { cancelCanvasSync, scheduleCanvasSync } from './components/canvasSync'
import {
  dispatchCanvasLiveVisualBoundsChange,
  useLiveSelectionOverlayGroups
} from './canvasLiveOverlayBounds'
import { CANVAS_NEW_RESULT_HINT_EVENT, type CanvasNewResultHintDetail } from './canvasNewResultHint'
import { measureCanvasAnnotationTextHeight, measureCanvasTextBoxHeight } from './canvasTextLayout'
import ProjectCanvasPageLiveSceneOverlay from './ProjectCanvasPageLiveSceneOverlay'
import ProjectCanvasWebGLImageLayer, {
  PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT,
  PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE,
  PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
  type ProjectCanvasWebGLImageLayerHandle,
  type ProjectCanvasWebGLImageLayerMetrics
} from './components/ProjectCanvasWebGLImageLayer'
import ProjectCanvasCanvas2DFallbackLayer, {
  type ProjectCanvasCanvas2DFallbackLayerHandle
} from './components/ProjectCanvasCanvas2DFallbackLayer'
import {
  CANVAS_LAYOUT_RESIZE_INTERACTION_EVENT,
  getCanvasLayoutResizeInteractionState,
  type CanvasLayoutResizeInteractionDetail
} from './canvasLayoutResizeInteraction'
import {
  deriveProjectCanvasRenderBoundary,
  resolveProjectCanvasImageInteractionMode,
  type ProjectCanvasImagePreview
} from './projectCanvasRenderBoundary'
import { getCanvasItemBounds, isFillableAnnotationShape } from './projectCanvasPageShared'
import { getCanvasThumbnailRuntimeMetrics } from './canvasThumbnailWorkerClient'
import {
  areProjectCanvasSetsEqual,
  areProjectCanvasWebGLRuntimeMetricsEqual,
  buildProjectCanvasMetricsSnapshot,
  createProjectCanvasWebGLPendingRuntimeState,
  queueProjectCanvasWebGLPendingRuntimeIds,
  queueProjectCanvasWebGLPendingRuntimeMetrics,
  takeProjectCanvasWebGLPendingRuntimeState
} from './projectCanvasWebGLRuntimeState'
import { resolveCanvasImageLodDecision } from './canvasImageLodPolicy'
import { isAnimatedGifCanvasImage } from './canvasAnimatedImageUtils'
import { isCanvasItemTransientlyHidden } from './canvasTransientVisibility'
import {
  CANVAS_CROP_SOURCE_EVIDENCE_MAX_BYTES,
  createCropSourceRecord,
  getCanvasCropOverlaySpace,
  hasVerifiableCrop,
  isConfirmedIdentityCrop,
  readCanvasImageSourceEvidence,
  resolveCanvasCropInSourceSpace
} from './canvasCropProvenance'
import { drawVerifiedCanvasImageCropPng } from './canvasAgentAttachmentUtils'
import {
  isCanvasProvenCropDrawable,
  type CanvasProvenCropRegistry
} from './canvasProvenCropRegistry'
import { useStableEventHandler } from './useStableEventHandler'
import type {
  CanvasAnnotationItem,
  CanvasFileItem,
  CanvasImageItem,
  CanvasItem,
  CanvasModel3DItem,
  CanvasTextItem,
  CanvasVideoItem
} from './types'
import type { AttachedCaptionAnnotation } from './canvasAttachedCaptionUtils'

const CANVAS_TEXT_TRANSFORM_MIN_WIDTH = 60
const CANVAS_TEXT_TRANSFORM_MIN_HEIGHT = 30
const CANVAS_TEXT_TRANSFORM_MIN_FONT_SIZE = 8
const CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE = 20
const CANVAS_ANNOTATION_TEXT_TRANSFORM_MIN_FONT_SIZE = 8
const PROJECT_CANVAS_DENSE_WEBGL_IMAGE_PROXY_LIMIT = 256
const PROJECT_CANVAS_SELECTION_RECT_ACTIVE_THRESHOLD_PX = 3
const PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_MIN_SOURCE_RATIO = 1.25
const PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_VIEWPORT_PIXEL_BUDGET_MULTIPLIER = 8
const PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_MIN_VISIBLE_SCREEN_AREA = 160 * 160
const PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_SOURCE_PIXEL_BUDGET = 96 * 1024 * 1024
const PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_DENSE_VIEW_MAX_SCALE = 1
const PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_DENSE_VIEW_CANDIDATE_LIMIT = 16
const PROJECT_CANVAS_NEW_RESULT_HINT_DURATION_MS = 8000
const PROJECT_CANVAS_NEW_RESULT_HINT_OUTLINE_SCREEN_PX = 4
/**
 * Set on the stage layer root while the viewport pans or zooms. Proxies and selection chrome stay
 * mounted through a gesture (no remount at its start or end); this class only makes them inert.
 */
export const PROJECT_CANVAS_VIEWPORT_INTERACTING_CLASS = 'is-viewport-interacting'
const PROJECT_CANVAS_STAGE_LAYER_ROOT_SX = {
  position: 'relative',
  width: '100%',
  height: '100%',
  [`&.${PROJECT_CANVAS_VIEWPORT_INTERACTING_CLASS} [data-project-canvas-proxy-layer="dom"] *`]: {
    pointerEvents: 'none !important'
  },
  // The multi-selection outline stays visible while the viewport moves; its handles are hidden
  // and its drag surfaces are inert until the gesture ends (as when the overlay was unmounted).
  [`&.${PROJECT_CANVAS_VIEWPORT_INTERACTING_CLASS} [data-canvas-multi-select-drag-surface]`]: {
    pointerEvents: 'none !important'
  },
  [`&.${PROJECT_CANVAS_VIEWPORT_INTERACTING_CLASS} [data-canvas-multi-select-handle]`]: {
    visibility: 'hidden',
    pointerEvents: 'none !important'
  }
} as const
// After a layout panel drag ends, the WebGL runtime reports are committed together once no report
// came for this long, and at the latest after the max window. The layer throttles its metrics
// reports to one per 250 ms while it uploads the newly visible images, so the quiet period must be
// clearly longer than that.
export const PROJECT_CANVAS_LAYOUT_RESIZE_SETTLE_MS = 500
export const PROJECT_CANVAS_LAYOUT_RESIZE_MAX_SETTLE_MS = 1500
// The scene overlay is clipped to the stage by this fixed box. The follower inside it gets the
// live-viewport transform during a gesture, so only the content moves: on a zoom-out the clip box
// stays the size of the stage and outlines near its edges are not cut off.
const PROJECT_CANVAS_SCENE_OVERLAY_CLIP_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none'
}
const PROJECT_CANVAS_SCENE_OVERLAY_FOLLOWER_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  overflow: 'visible',
  pointerEvents: 'none',
  transformOrigin: '0 0'
}

function isSameCanvasCrop(
  left: CanvasImageItem['crop'] | undefined,
  right: NonNullable<CanvasImageItem['crop']>
): boolean {
  return Boolean(
    left &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  )
}

function areCanvasItemListsShallowEqual(left: readonly CanvasItem[], right: readonly CanvasItem[]) {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function getProjectCanvasDomImageDeviceScale() {
  return Math.min(4, Math.max(1, window.devicePixelRatio || 1))
}

type CanvasPlanePoint = {
  x: number
  y: number
}

type CanvasBounds = {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

type CanvasPlaceholderItem = CanvasImageItem | CanvasModel3DItem | CanvasVideoItem
const VIDEO_CONTROL_STRIP_HEIGHT_RATIO = 0.22
const VIDEO_CONTROL_STRIP_MIN_HEIGHT = 28
const VIDEO_CONTROL_STRIP_MAX_HEIGHT = 56

type CanvasRectInteractionOverlayItem = {
  id: string
  x: number
  y: number
  width: number
  height: number
  rotation: number
  scaleX: number
  scaleY: number
  zIndex: number
}

type CanvasAnnotationInteractionOverlayItem = CanvasRectInteractionOverlayItem
type CanvasPlaceholderInteractionOverlayItem = CanvasRectInteractionOverlayItem

const PROJECT_CANVAS_INLINE_TEXT_EDITOR_SELECTOR = '[data-project-canvas-inline-text-editor="true"]'
const CANVAS_POINTER_BRIDGE_HANDLED_KEY = '__projectCanvasPointerBridgeHandled'
const STAGE_MARQUEE_FALLBACK_BLOCKING_SELECTORS = [
  '[data-canvas-item-id][data-canvas-overlay]',
  '[data-project-canvas-crop-overlay="dom"]',
  '[data-canvas-crop-box]',
  '[data-canvas-crop-handle]',
  '[data-project-canvas-multi-selection-transform-overlay="true"]',
  '[data-canvas-multi-select-drag-surface="true"]',
  '[data-canvas-multi-select-handle]',
  PROJECT_CANVAS_INLINE_TEXT_EDITOR_SELECTOR,
  '.image-action-toolbar',
  '.blob-item-action-toolbar',
  '.file-action-toolbar',
  '.file-item-action-toolbar',
  '.group-action-toolbar',
  '.text-item-action-toolbar',
  '.textlike-action-toolbar',
  '.selection-action-stack'
] as const

function resolveCanvasAnnotationShape(item: CanvasAnnotationItem) {
  return item.shape || 'rect'
}

function rotateCanvasPoint(point: CanvasPlanePoint, rotation: number): CanvasPlanePoint {
  const radians = (rotation * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  return {
    x: point.x * cos - point.y * sin,
    y: point.x * sin + point.y * cos
  }
}

function addCanvasPoints(left: CanvasPlanePoint, right: CanvasPlanePoint): CanvasPlanePoint {
  return {
    x: left.x + right.x,
    y: left.y + right.y
  }
}

function getCanvasPointBounds(
  points: CanvasPlanePoint[]
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (points.length === 0) {
    return null
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const point of points) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return null
  }

  return { minX, minY, maxX, maxY }
}

function getCanvasPlaceholderLocalMinCorner(
  item: Pick<CanvasPlaceholderItem, 'width' | 'height' | 'scaleX' | 'scaleY'>
): CanvasPlanePoint {
  return {
    x: Math.min(0, item.width * item.scaleX),
    y: Math.min(0, item.height * item.scaleY)
  }
}

function isCanvasPlaceholderDomRectInteractionEligible(item: CanvasPlaceholderItem) {
  return Math.abs(item.scaleX) > 0.0001 && Math.abs(item.scaleY) > 0.0001
}

function getCanvasPlaceholderInteractionOverlayItem(
  item: CanvasPlaceholderItem
): CanvasPlaceholderInteractionOverlayItem {
  const localMinCorner = getCanvasPlaceholderLocalMinCorner(item)
  const offset = rotateCanvasPoint(localMinCorner, item.rotation)

  return {
    id: item.id,
    x: item.x + offset.x,
    y: item.y + offset.y,
    width: Math.max(1, Math.abs(item.width * item.scaleX)),
    height: Math.max(1, Math.abs(item.height * item.scaleY)),
    rotation: item.rotation,
    scaleX: 1,
    scaleY: 1,
    zIndex: item.zIndex
  }
}

function buildCanvasImageDomTransform(
  item: Pick<CanvasImageItem, 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY'>
) {
  return `translate3d(${item.x}px, ${item.y}px, 0) rotate(${item.rotation}deg) scale(${item.scaleX}, ${item.scaleY})`
}

function resolveNewResultHintOutlineWidth(stageScale: number) {
  const safeScale = Math.max(0.001, Math.abs(stageScale))
  return PROJECT_CANVAS_NEW_RESULT_HINT_OUTLINE_SCREEN_PX / safeScale
}

function CanvasNewResultHintOverlay({
  item,
  stageScale
}: {
  item: CanvasImageItem
  stageScale: number
}) {
  const overlayItem = React.useMemo(() => getCanvasPlaceholderInteractionOverlayItem(item), [item])
  const outlineWidth = resolveNewResultHintOutlineWidth(stageScale)

  return (
    <Box
      data-canvas-overlay="new-result-hint"
      data-canvas-item-id={item.id}
      sx={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: overlayItem.width,
        height: overlayItem.height,
        transform: buildCanvasImageDomTransform(overlayItem),
        transformOrigin: '0 0',
        pointerEvents: 'none',
        zIndex: overlayItem.zIndex + 2,
        borderRadius: `${Math.max(2, 4 / Math.max(0.001, Math.abs(stageScale)))}px`,
        outline: `${outlineWidth}px solid rgba(245, 158, 11, 0.98)`,
        boxShadow: [
          `0 0 0 ${outlineWidth * 0.55}px rgba(255, 255, 255, 0.92)`,
          `0 0 ${outlineWidth * 5}px ${outlineWidth}px rgba(245, 158, 11, 0.44)`
        ].join(', '),
        boxSizing: 'border-box'
      }}
    />
  )
}

function shouldUseHighResolutionDomSourcePreview(item: CanvasImageItem, stageScale: number) {
  const sourceWidth = item.sourceWidth ?? item.width
  const sourceHeight = item.sourceHeight ?? item.height
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return false
  }

  const sourceMaxSide = Math.max(sourceWidth, sourceHeight)
  if (
    sourceMaxSide <=
    PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE *
      PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_MIN_SOURCE_RATIO
  ) {
    return false
  }

  return resolveCanvasImageLodDecision({
    item,
    image: item.image,
    stageScale,
    isVisible: true,
    deviceScale: getProjectCanvasDomImageDeviceScale()
  }).shouldUseSourceTexture
}

function getCanvasViewportBounds({
  stagePos,
  stageScale,
  stageSize
}: {
  stagePos: { x: number; y: number }
  stageScale: number
  stageSize?: { width: number; height: number } | null
}): CanvasBounds | null {
  const scale = Math.max(Math.abs(stageScale), 0.0001)
  const width = stageSize?.width ?? 0
  const height = stageSize?.height ?? 0

  if (width <= 0 || height <= 0) {
    return null
  }

  return {
    minX: -stagePos.x / scale,
    minY: -stagePos.y / scale,
    maxX: (-stagePos.x + width) / scale,
    maxY: (-stagePos.y + height) / scale
  }
}

function getCanvasBoundsIntersectionArea(left: CanvasBounds, right: CanvasBounds) {
  const width = Math.max(0, Math.min(left.maxX, right.maxX) - Math.max(left.minX, right.minX))
  const height = Math.max(0, Math.min(left.maxY, right.maxY) - Math.max(left.minY, right.minY))
  return width * height
}

function getCanvasItemVisibleScreenArea(
  item: CanvasImageItem,
  viewportBounds: CanvasBounds,
  stageScale: number
) {
  const itemBounds = getCanvasItemBounds(item)
  const canvasArea = getCanvasBoundsIntersectionArea(itemBounds, viewportBounds)
  return canvasArea * Math.max(Math.abs(stageScale), 0.0001) ** 2
}

function getCanvasImageSourcePixelArea(item: CanvasImageItem) {
  const sourceWidth = item.sourceWidth ?? item.width
  const sourceHeight = item.sourceHeight ?? item.height
  const sourcePixelArea = sourceWidth * sourceHeight

  return Number.isFinite(sourcePixelArea) && sourcePixelArea > 0 ? sourcePixelArea : 0
}

function getCanvasPlaceholderInteractionTransformCommit(
  item: CanvasPlaceholderItem,
  transform: ProjectCanvasRectItemTransform
): Pick<CanvasPlaceholderItem, 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotation'> {
  const signX = item.scaleX < 0 ? -1 : 1
  const signY = item.scaleY < 0 ? -1 : 1
  const nextScaleX = Math.max(0.0001, Math.abs(item.scaleX || 1) * Math.abs(transform.scaleX || 1))
  const nextScaleY = Math.max(0.0001, Math.abs(item.scaleY || 1) * Math.abs(transform.scaleY || 1))
  const nextSignedScaleX = nextScaleX * signX
  const nextSignedScaleY = nextScaleY * signY
  const localMinCorner = getCanvasPlaceholderLocalMinCorner({
    width: item.width,
    height: item.height,
    scaleX: nextSignedScaleX,
    scaleY: nextSignedScaleY
  })
  const offset = rotateCanvasPoint(localMinCorner, transform.rotation)

  return {
    x: transform.x - offset.x,
    y: transform.y - offset.y,
    rotation: transform.rotation,
    scaleX: nextSignedScaleX,
    scaleY: nextSignedScaleY
  }
}

function getCanvasAnnotationLocalPoints(item: CanvasAnnotationItem): CanvasPlanePoint[] | null {
  const shape = resolveCanvasAnnotationShape(item)

  if ((shape === 'arrow' || shape === 'line') && item.endX != null && item.endY != null) {
    return [
      { x: 0, y: 0 },
      { x: item.endX - item.x, y: item.endY - item.y }
    ]
  }

  if (shape === 'freedraw' && item.points && item.points.length >= 2) {
    const points: CanvasPlanePoint[] = []
    for (let index = 0; index < item.points.length; index += 2) {
      points.push({
        x: item.points[index] - item.x,
        y: item.points[index + 1] - item.y
      })
    }
    return points
  }

  return null
}

function getCanvasAnnotationLocalBounds(
  item: CanvasAnnotationItem
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const points = getCanvasAnnotationLocalPoints(item)
  return points ? getCanvasPointBounds(points) : null
}

function getCanvasAnnotationRectLocalMinCorner(
  item: Pick<CanvasAnnotationItem, 'width' | 'height' | 'scaleX' | 'scaleY'>
): CanvasPlanePoint {
  return {
    x: Math.min(0, item.width * item.scaleX),
    y: Math.min(0, item.height * item.scaleY)
  }
}

function getCanvasAnnotationVisualLocalPoints(
  item: CanvasAnnotationItem
): CanvasPlanePoint[] | null {
  const points = getCanvasAnnotationLocalPoints(item)
  if (!points) {
    return null
  }

  return points.map((point) => ({
    x: point.x * item.scaleX,
    y: point.y * item.scaleY
  }))
}

function getCanvasAnnotationVisualLocalBounds(
  item: CanvasAnnotationItem
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const points = getCanvasAnnotationVisualLocalPoints(item)
  return points ? getCanvasPointBounds(points) : null
}

function getCanvasAnnotationInteractionOverlayItem(
  item: CanvasAnnotationItem
): CanvasAnnotationInteractionOverlayItem {
  const shape = resolveCanvasAnnotationShape(item)

  if (shape === 'arrow' || shape === 'line' || shape === 'freedraw') {
    const localBounds = getCanvasAnnotationVisualLocalBounds(item)
    if (localBounds) {
      const offset = rotateCanvasPoint(
        {
          x: localBounds.minX,
          y: localBounds.minY
        },
        item.rotation
      )

      return {
        id: item.id,
        x: item.x + offset.x,
        y: item.y + offset.y,
        width: Math.max(1, localBounds.maxX - localBounds.minX),
        height: Math.max(1, localBounds.maxY - localBounds.minY),
        rotation: item.rotation,
        scaleX: 1,
        scaleY: 1,
        zIndex: item.zIndex
      }
    }
  }

  const localMinCorner = getCanvasAnnotationRectLocalMinCorner(item)
  const offset = rotateCanvasPoint(localMinCorner, item.rotation)

  return {
    id: item.id,
    x: item.x + offset.x,
    y: item.y + offset.y,
    width: Math.max(1, Math.abs(item.width * item.scaleX)),
    height: Math.max(1, Math.abs(item.height * item.scaleY)),
    rotation: item.rotation,
    scaleX: 1,
    scaleY: 1,
    zIndex: item.zIndex
  }
}

function isCanvasAnnotationDomRectInteractionEligible(
  item: CanvasAnnotationItem,
  itemIdSet: Set<string>
) {
  if (item.attachedToId && itemIdSet.has(item.attachedToId)) {
    return false
  }

  if (Math.abs(item.scaleX) <= 0.0001 || Math.abs(item.scaleY) <= 0.0001) {
    return false
  }

  return true
}

function getCanvasTextTransformMetrics(
  item: CanvasTextItem,
  transform: ProjectCanvasRectItemTransform,
  handle: ProjectCanvasRectItemInteractionHandle | null
): {
  width: number
  height: number
  fontSize: number
} {
  const scaleX = Math.abs(transform.scaleX || 1)
  const scaleY = Math.abs(transform.scaleY || 1)
  const isHorizontalEdge = handle === 'middle-left' || handle === 'middle-right'
  const isVerticalEdge = handle === 'top-center' || handle === 'bottom-center'

  let width = item.width
  let height = item.height
  let fontSize = item.fontSize

  if (isHorizontalEdge) {
    width = Math.max(CANVAS_TEXT_TRANSFORM_MIN_WIDTH, item.width * scaleX)
  } else if (isVerticalEdge) {
    height = Math.max(CANVAS_TEXT_TRANSFORM_MIN_HEIGHT, item.height * scaleY)
    fontSize = Math.max(CANVAS_TEXT_TRANSFORM_MIN_FONT_SIZE, item.fontSize * scaleY)
  } else if (handle && handle !== 'drag' && handle !== 'rotate') {
    const scale = Math.max(scaleX, scaleY)
    width = Math.max(CANVAS_TEXT_TRANSFORM_MIN_WIDTH, item.width * scale)
    height = Math.max(CANVAS_TEXT_TRANSFORM_MIN_HEIGHT, item.height * scale)
    fontSize = Math.max(CANVAS_TEXT_TRANSFORM_MIN_FONT_SIZE, item.fontSize * scale)
  }

  return {
    width,
    height,
    fontSize
  }
}

function getCanvasTextTransformCommit(
  item: CanvasTextItem,
  transform: ProjectCanvasRectItemTransform,
  handle: ProjectCanvasRectItemInteractionHandle | null
): Partial<CanvasTextItem> {
  const metrics = getCanvasTextTransformMetrics(item, transform, handle)

  return {
    x: transform.x,
    y: transform.y,
    width: metrics.width,
    height: measureCanvasTextBoxHeight({
      text: item.text,
      fontSize: metrics.fontSize,
      fontFamily: item.fontFamily,
      width: metrics.width
    }),
    fontSize: metrics.fontSize,
    rotation: transform.rotation
  }
}

function updateCanvasTextLiveBoundsDisplay(
  item: CanvasTextItem,
  transform: ProjectCanvasRectItemTransform | null,
  handle: ProjectCanvasRectItemInteractionHandle | null
) {
  const display = document.getElementById('live-bounds-display')
  if (!display) {
    return
  }

  if (!transform || !handle || handle === 'drag') {
    display.textContent = ''
    return
  }

  const metrics = getCanvasTextTransformMetrics(item, transform, handle)
  display.textContent = `Width: ${Math.round(metrics.width)}px | Height: ${Math.round(metrics.height)}px | Font: ${Math.round(metrics.fontSize)}px`
}

function getCanvasAnnotationTextTransformMetrics(
  item: CanvasAnnotationItem,
  transform: ProjectCanvasRectItemTransform,
  handle: ProjectCanvasRectItemInteractionHandle | null
): {
  width: number
  height: number
  fontSize: number
} {
  const scaleX = Math.abs(item.scaleX || 1) * Math.abs(transform.scaleX || 1)
  const scaleY = Math.abs(item.scaleY || 1) * Math.abs(transform.scaleY || 1)
  const fontSize = item.fontSize || 36
  const isHorizontalEdge = handle === 'middle-left' || handle === 'middle-right'
  const isVerticalEdge = handle === 'top-center' || handle === 'bottom-center'

  let width = item.width
  let height = item.height
  let nextFontSize = fontSize

  if (isHorizontalEdge) {
    width = Math.max(CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE, item.width * scaleX)
  } else if (isVerticalEdge) {
    height = Math.max(CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE, item.height * scaleY)
    nextFontSize = Math.max(CANVAS_ANNOTATION_TEXT_TRANSFORM_MIN_FONT_SIZE, fontSize * scaleY)
  } else if (handle && handle !== 'drag') {
    const scale = Math.max(scaleX, scaleY)
    width = Math.max(CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE, item.width * scale)
    height = Math.max(CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE, item.height * scale)
    nextFontSize = Math.max(CANVAS_ANNOTATION_TEXT_TRANSFORM_MIN_FONT_SIZE, fontSize * scale)
  }

  return {
    width,
    height,
    fontSize: nextFontSize
  }
}

function getCanvasAnnotationLineLikeTransformCommit(
  item: CanvasAnnotationItem,
  transform: ProjectCanvasRectItemTransform
): Partial<CanvasAnnotationItem> {
  const localPoints = getCanvasAnnotationVisualLocalPoints(item)
  const localBounds = getCanvasAnnotationVisualLocalBounds(item)

  if (!localPoints || !localBounds) {
    const bounds = getCanvasItemBounds(item)
    return {
      x: transform.x,
      y: transform.y,
      width: Math.max(CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE, bounds.maxX - bounds.minX),
      height: Math.max(CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE, bounds.maxY - bounds.minY),
      rotation: transform.rotation,
      scaleX: 1,
      scaleY: 1
    }
  }

  const origin = addCanvasPoints(
    { x: transform.x, y: transform.y },
    rotateCanvasPoint(
      {
        x: -localBounds.minX * Math.abs(transform.scaleX || 1),
        y: -localBounds.minY * Math.abs(transform.scaleY || 1)
      },
      transform.rotation
    )
  )

  if (
    resolveCanvasAnnotationShape(item) === 'arrow' ||
    resolveCanvasAnnotationShape(item) === 'line'
  ) {
    const endPoint = localPoints[1] ?? { x: 0, y: 0 }
    return {
      x: origin.x,
      y: origin.y,
      width: Math.max(1, (localBounds.maxX - localBounds.minX) * Math.abs(transform.scaleX)),
      height: Math.max(1, (localBounds.maxY - localBounds.minY) * Math.abs(transform.scaleY)),
      endX: origin.x + endPoint.x * Math.abs(transform.scaleX || 1),
      endY: origin.y + endPoint.y * Math.abs(transform.scaleY || 1),
      rotation: transform.rotation,
      scaleX: 1,
      scaleY: 1
    }
  }

  const nextPoints = localPoints.flatMap((point) => [
    origin.x + point.x * Math.abs(transform.scaleX || 1),
    origin.y + point.y * Math.abs(transform.scaleY || 1)
  ])

  return {
    x: origin.x,
    y: origin.y,
    width: Math.max(1, (localBounds.maxX - localBounds.minX) * Math.abs(transform.scaleX)),
    height: Math.max(1, (localBounds.maxY - localBounds.minY) * Math.abs(transform.scaleY)),
    points: nextPoints,
    rotation: transform.rotation,
    scaleX: 1,
    scaleY: 1
  }
}

function getCanvasAnnotationTransformCommit(
  item: CanvasAnnotationItem,
  transform: ProjectCanvasRectItemTransform,
  handle: ProjectCanvasRectItemInteractionHandle | null
): Partial<CanvasAnnotationItem> {
  const shape = resolveCanvasAnnotationShape(item)
  const overlayItem = getCanvasAnnotationInteractionOverlayItem(item)

  if (shape === 'arrow' || shape === 'line' || shape === 'freedraw') {
    return getCanvasAnnotationLineLikeTransformCommit(item, transform)
  }

  if (resolveCanvasAnnotationShape(item) === 'text-anno') {
    const metrics = getCanvasAnnotationTextTransformMetrics(item, transform, handle)

    return {
      x: transform.x,
      y: transform.y,
      width: metrics.width,
      height: measureCanvasAnnotationTextHeight({
        text: item.text || '',
        width: metrics.width,
        fontSize: metrics.fontSize,
        fontWeight: item.fontWeight
      }),
      fontSize: metrics.fontSize,
      rotation: transform.rotation,
      scaleX: 1,
      scaleY: 1
    }
  }

  return {
    x: transform.x,
    y: transform.y,
    width: Math.max(
      CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE,
      overlayItem.width * Math.abs(transform.scaleX || 1)
    ),
    height: Math.max(
      CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE,
      overlayItem.height * Math.abs(transform.scaleY || 1)
    ),
    rotation: transform.rotation,
    scaleX: 1,
    scaleY: 1
  }
}

function getCanvasAnnotationDragCommit(
  item: CanvasAnnotationItem,
  overlayItem: CanvasAnnotationInteractionOverlayItem,
  nextX: number,
  nextY: number
): Partial<CanvasAnnotationItem> {
  const dx = nextX - overlayItem.x
  const dy = nextY - overlayItem.y
  const shape = resolveCanvasAnnotationShape(item)

  if ((shape === 'arrow' || shape === 'line') && item.endX != null && item.endY != null) {
    return {
      x: item.x + dx,
      y: item.y + dy,
      endX: item.endX + dx,
      endY: item.endY + dy
    }
  }

  if (shape === 'freedraw' && item.points) {
    return {
      x: item.x + dx,
      y: item.y + dy,
      points: item.points.map((value, index) => (index % 2 === 0 ? value + dx : value + dy))
    }
  }

  return {
    x: item.x + dx,
    y: item.y + dy
  }
}

function updateCanvasAnnotationLiveBoundsDisplay(
  item: CanvasAnnotationItem,
  transform: ProjectCanvasRectItemTransform | null,
  handle: ProjectCanvasRectItemInteractionHandle | null
) {
  const display = document.getElementById('live-bounds-display')
  if (!display) {
    return
  }

  if (!transform || !handle || handle === 'drag') {
    display.textContent = ''
    return
  }

  if (resolveCanvasAnnotationShape(item) !== 'text-anno') {
    const overlayItem = getCanvasAnnotationInteractionOverlayItem(item)
    display.textContent = `${Math.round(Math.abs(overlayItem.width * transform.scaleX))} x ${Math.round(Math.abs(overlayItem.height * transform.scaleY))}`
    return
  }

  const metrics = getCanvasAnnotationTextTransformMetrics(item, transform, handle)
  display.textContent = `Width: ${Math.round(metrics.width)}px | Font: ${Math.round(metrics.fontSize)}px`
}

export default function ProjectCanvasPageStageScene(props: any) {
  const {
    activeOcrHover,
    annotationColor,
    annotationFillOpacity,
    bgColor,
    canvasContainerRef,
    canvasActiveRef,
    croppingImageId,
    extractingImageId,
    cropOverlayRef,
    cursorStyle,
    drawingDraftStore,
    drawingState,
    exactSelectedGroup,
    handleDragEnd,
    handleDragOver,
    handleDrop,
    handleImageContextMenu,
    handleExtractImageRegion,
    handleOpenFileDialog,
    handleOpenModel3DViewer,
    handleResize,
    handleStageMouseDown,
    handleStageMouseMove,
    handleStageMouseUp,
    handleStageWheel,
    handleTransformEnd,
    itemIdSet,
    isFillableAnnotationShape: isFillableAnnotationShapeProp,
    isMiddleMouseRef,
    isViewportInteracting = false,
    isCanvasPerformanceThrottled = false,
    lastClickedIdRef,
    dragContextRef,
    onLiveMultiSelectionBoundsChange,
    onSelectionRectElementsChange,
    selectedIds,
    selectionOverlayGroups,
    selectionRect,
    selectionRectRenderMode = 'react',
    setActiveOcrHover,
    setCanvasContainerElement,
    setCroppingImageId,
    setExtractingImageId,
    setInlineTextEdit,
    setItemsWithHistory,
    setItemsWithoutHistory,
    attestCanvasItems,
    provenCropRegistry,
    setLabelDialogItemId,
    setLabelDialogOpen,
    setLabelDialogText,
    setSelectedIds,
    setTool,
    shouldForceShapeCreationCrosshair,
    stagePos,
    stagePosRef,
    stageRef,
    stageSize,
    stageScale,
    stageScaleRef,
    suppressSelectionChromeAfterMarquee = false,
    tool,
    transparentPattern,
    visibleItems,
    // Optional: page-level viewport driver (shared with interaction hook for zero-render pan/zoom).
    registerViewportLayer: registerViewportLayerProp
  } = props

  const renderCommitCountRef = React.useRef(0)
  renderCommitCountRef.current += 1

  const propItems = (props as { items?: unknown }).items
  const allCanvasItems = React.useMemo<CanvasItem[]>(() => {
    if (Array.isArray(propItems)) {
      return propItems as CanvasItem[]
    }
    return visibleItems
  }, [propItems, visibleItems])
  const interactionPaintRankById = React.useMemo(
    () =>
      new Map(
        [...allCanvasItems]
          .sort((left, right) => (left.zIndex ?? 0) - (right.zIndex ?? 0))
          .map((item, index) => [item.id, index + 1])
      ),
    [allCanvasItems]
  )
  const [transformControlsPortal, setTransformControlsPortal] =
    React.useState<HTMLDivElement | null>(null)
  const totalCanvasItemCount =
    typeof itemIdSet?.size === 'number' ? itemIdSet.size : allCanvasItems.length
  const totalCanvasImageItemCount = React.useMemo(
    () => allCanvasItems.reduce((count, item) => count + (item.type === 'image' ? 1 : 0), 0),
    [allCanvasItems]
  )
  const [newResultHintIds, setNewResultHintIds] = React.useState<Set<string>>(new Set())
  const newResultHintTimersRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  React.useEffect(() => {
    const hintTimers = newResultHintTimersRef.current

    const removeHint = (itemId: string) => {
      setNewResultHintIds((previousIds) => {
        if (!previousIds.has(itemId)) {
          return previousIds
        }
        const nextIds = new Set(previousIds)
        nextIds.delete(itemId)
        return nextIds
      })
    }

    const handleNewResultHint = (event: Event) => {
      const detail = (event as CustomEvent<CanvasNewResultHintDetail>).detail
      if (!detail?.itemId) {
        return
      }

      setNewResultHintIds((previousIds) => {
        const nextIds = new Set(previousIds)
        nextIds.add(detail.itemId)
        return nextIds
      })

      const previousTimer = hintTimers.get(detail.itemId)
      if (previousTimer != null) {
        clearTimeout(previousTimer)
      }
      const timer = setTimeout(() => {
        hintTimers.delete(detail.itemId)
        removeHint(detail.itemId)
      }, PROJECT_CANVAS_NEW_RESULT_HINT_DURATION_MS)
      hintTimers.set(detail.itemId, timer)
    }

    window.addEventListener(CANVAS_NEW_RESULT_HINT_EVENT, handleNewResultHint)

    return () => {
      window.removeEventListener(CANVAS_NEW_RESULT_HINT_EVENT, handleNewResultHint)
      hintTimers.forEach((timer) => clearTimeout(timer))
      hintTimers.clear()
    }
  }, [])

  const newResultHintItems = React.useMemo(
    () =>
      allCanvasItems
        .filter(
          (item): item is CanvasImageItem => item.type === 'image' && newResultHintIds.has(item.id)
        )
        .sort((left, right) => left.zIndex - right.zIndex),
    [allCanvasItems, newResultHintIds]
  )
  const domPreviewSyncParentIdSet = React.useMemo(() => {
    const parentIds = new Set<string>()
    for (const item of allCanvasItems) {
      if (
        item.type === 'image' &&
        typeof item.teamImageLabel === 'string' &&
        item.teamImageLabel.trim()
      ) {
        parentIds.add(item.id)
      }
      if (item.type !== 'annotation') {
        continue
      }
      const attachedToId = (item as Partial<AttachedCaptionAnnotation>).attachedToId
      if (typeof attachedToId === 'string' && attachedToId.length > 0) {
        parentIds.add(attachedToId)
      }
    }
    return parentIds
  }, [allCanvasItems])

  const isFillableShape = isFillableAnnotationShapeProp || isFillableAnnotationShape
  // Use page-level driver if available (driven by interaction hook, zero React renders during pan/zoom).
  // Fall back to local driver for standalone use (tests, etc.).
  const localDriver = useStageViewportTransformDriver()
  const registerViewportLayer = registerViewportLayerProp ?? localDriver.registerViewportLayer
  // Extract registerViewportCallback from page-level driver if provided via props,
  // otherwise fall back to the local driver's callback registration.
  const registerViewportCallback =
    (props as any).registerViewportCallback ?? localDriver.registerViewportCallback
  const registerViewportInteractionCallback =
    (props as any).registerViewportInteractionCallback ??
    localDriver.registerViewportInteractionCallback
  React.useLayoutEffect(() => {
    if (!registerViewportLayerProp) {
      localDriver.applyViewportTransform(stagePos, stageScale)
    }
  }, [localDriver, registerViewportLayerProp, stagePos, stageScale])
  const stageSizeRef = React.useRef(stageSize)
  React.useLayoutEffect(() => {
    stageSizeRef.current = stageSize
  }, [stageSize])
  const [webglImageLayerReady, setWebglImageLayerReady] = React.useState(false)
  const [webglResidentImageIds, setWebglResidentImageIds] = React.useState<Set<string>>(new Set())
  const [webglResolvedImageIds, setWebglResolvedImageIds] = React.useState<Set<string>>(new Set())
  const [webglFailedImageIds, setWebglFailedImageIds] = React.useState<Set<string>>(new Set())
  const [webglMetrics, setWebglMetrics] =
    React.useState<ProjectCanvasWebGLImageLayerMetrics | null>(null)
  const [canvas2DResolvedImageIds, setCanvas2DResolvedImageIds] = React.useState<Set<string>>(
    new Set()
  )
  const [canvas2DFailedImageIds, setCanvas2DFailedImageIds] = React.useState<Set<string>>(new Set())
  const webglImageLayerRef = React.useRef<ProjectCanvasWebGLImageLayerHandle | null>(null)
  const canvas2DFallbackLayerRef = React.useRef<ProjectCanvasCanvas2DFallbackLayerHandle | null>(
    null
  )
  // A layout panel drag (Agent column, side or bottom panel) is followed through refs and the
  // layers' imperative setViewportInteracting, not React state: its start and end must not
  // re-render the stage.
  const isCanvasLayoutResizeInteracting = getCanvasLayoutResizeInteractionState().active
  const isCanvasPerformanceThrottledRef = React.useRef(isCanvasPerformanceThrottled)
  const isCanvasLayoutResizeInteractionActiveRef = React.useRef(isCanvasLayoutResizeInteracting)
  const isViewportInteractionActiveRef = React.useRef(isViewportInteracting)
  const isWebglRuntimeStateDeferredRef = React.useRef(
    isViewportInteracting || isCanvasPerformanceThrottled || isCanvasLayoutResizeInteracting
  )
  const pendingWebglRuntimeStateRef = React.useRef(
    createProjectCanvasWebGLPendingRuntimeState<ProjectCanvasWebGLImageLayerMetrics>()
  )
  const commitWebglResidentIds = React.useCallback((residentIds: ReadonlySet<string>) => {
    setWebglResidentImageIds((previousResidentIds) =>
      areProjectCanvasSetsEqual(previousResidentIds, residentIds)
        ? previousResidentIds
        : new Set(residentIds)
    )
  }, [])
  const commitWebglResolvedIds = React.useCallback((resolvedIds: ReadonlySet<string>) => {
    setWebglResolvedImageIds((previousResolvedIds) =>
      areProjectCanvasSetsEqual(previousResolvedIds, resolvedIds)
        ? previousResolvedIds
        : new Set(resolvedIds)
    )
  }, [])
  const commitWebglFailedIds = React.useCallback((failedIds: ReadonlySet<string>) => {
    setWebglFailedImageIds((previousFailedIds) =>
      areProjectCanvasSetsEqual(previousFailedIds, failedIds)
        ? previousFailedIds
        : new Set(failedIds)
    )
  }, [])
  const commitWebglMetrics = React.useCallback((metrics: ProjectCanvasWebGLImageLayerMetrics) => {
    setWebglMetrics((previousMetrics) =>
      areProjectCanvasWebGLRuntimeMetricsEqual(previousMetrics, metrics)
        ? previousMetrics
        : { ...metrics }
    )
  }, [])
  const handleCanvas2DResolvedIdsChange = React.useCallback((resolvedIds: Set<string>) => {
    setCanvas2DResolvedImageIds((previousResolvedIds) =>
      areProjectCanvasSetsEqual(previousResolvedIds, resolvedIds)
        ? previousResolvedIds
        : new Set(resolvedIds)
    )
  }, [])
  const handleCanvas2DFailedIdsChange = React.useCallback((failedIds: Set<string>) => {
    if (failedIds.size === 0) {
      return
    }

    setCanvas2DFailedImageIds((previousFailedIds) => {
      const nextFailedIds = new Set(previousFailedIds)
      for (const itemId of failedIds) {
        nextFailedIds.add(itemId)
      }
      return areProjectCanvasSetsEqual(previousFailedIds, nextFailedIds)
        ? previousFailedIds
        : nextFailedIds
    })
  }, [])
  // After a layout panel drag (Agent column, side or bottom panel) the stage commits its new size,
  // then the WebGL layer resizes and reports its resident ids and metrics several times while the
  // newly visible images settle. Those reports stay queued, as during the drag, until none came for
  // a short while (or the max window ran out), and are then committed together: the stage
  // re-renders once for its new size and once for the new runtime state, not once per report.
  const isCanvasLayoutResizeSettlingRef = React.useRef(false)
  const layoutResizeSettleTimerRef = React.useRef<number | null>(null)
  const layoutResizeSettleDeadlineRef = React.useRef(0)
  const finishLayoutResizeSettleRef = React.useRef<() => void>(() => {})
  const clearLayoutResizeSettleTimer = React.useCallback(() => {
    if (layoutResizeSettleTimerRef.current !== null) {
      window.clearTimeout(layoutResizeSettleTimerRef.current)
      layoutResizeSettleTimerRef.current = null
    }
  }, [])
  const armLayoutResizeSettleTimer = React.useCallback(() => {
    clearLayoutResizeSettleTimer()
    const remainingMs = Math.max(0, layoutResizeSettleDeadlineRef.current - Date.now())
    layoutResizeSettleTimerRef.current = window.setTimeout(
      () => {
        layoutResizeSettleTimerRef.current = null
        finishLayoutResizeSettleRef.current()
      },
      Math.min(PROJECT_CANVAS_LAYOUT_RESIZE_SETTLE_MS, remainingMs)
    )
  }, [clearLayoutResizeSettleTimer])
  // A deferred WebGL report pushes the end of the settle window back.
  const noteDeferredWebglRuntimeReport = React.useCallback(() => {
    if (isCanvasLayoutResizeSettlingRef.current) {
      armLayoutResizeSettleTimer()
    }
  }, [armLayoutResizeSettleTimer])
  React.useEffect(() => clearLayoutResizeSettleTimer, [clearLayoutResizeSettleTimer])
  const flushPendingWebglRuntimeState = React.useCallback(() => {
    const { pending, next } = takeProjectCanvasWebGLPendingRuntimeState(
      pendingWebglRuntimeStateRef.current
    )
    pendingWebglRuntimeStateRef.current = next

    if (pending.residentIds) {
      commitWebglResidentIds(pending.residentIds)
    }
    if (pending.resolvedIds) {
      commitWebglResolvedIds(pending.resolvedIds)
    }
    if (pending.failedIds) {
      commitWebglFailedIds(pending.failedIds)
    }
    if (pending.metrics) {
      commitWebglMetrics(pending.metrics)
    }
  }, [commitWebglFailedIds, commitWebglMetrics, commitWebglResidentIds, commitWebglResolvedIds])
  const handleWebglResidentIdsChange = React.useCallback(
    (residentIds: Set<string>) => {
      if (isWebglRuntimeStateDeferredRef.current) {
        pendingWebglRuntimeStateRef.current = queueProjectCanvasWebGLPendingRuntimeIds(
          pendingWebglRuntimeStateRef.current,
          'residentIds',
          residentIds
        )
        noteDeferredWebglRuntimeReport()
        return
      }

      commitWebglResidentIds(residentIds)
    },
    [commitWebglResidentIds, noteDeferredWebglRuntimeReport]
  )
  const handleWebglResolvedIdsChange = React.useCallback(
    (resolvedIds: Set<string>) => {
      if (isWebglRuntimeStateDeferredRef.current) {
        pendingWebglRuntimeStateRef.current = queueProjectCanvasWebGLPendingRuntimeIds(
          pendingWebglRuntimeStateRef.current,
          'resolvedIds',
          resolvedIds
        )
        noteDeferredWebglRuntimeReport()
        return
      }

      commitWebglResolvedIds(resolvedIds)
    },
    [commitWebglResolvedIds, noteDeferredWebglRuntimeReport]
  )
  const handleWebglFailedIdsChange = React.useCallback(
    (failedIds: Set<string>) => {
      if (isWebglRuntimeStateDeferredRef.current) {
        pendingWebglRuntimeStateRef.current = queueProjectCanvasWebGLPendingRuntimeIds(
          pendingWebglRuntimeStateRef.current,
          'failedIds',
          failedIds
        )
        noteDeferredWebglRuntimeReport()
        return
      }

      commitWebglFailedIds(failedIds)
    },
    [commitWebglFailedIds, noteDeferredWebglRuntimeReport]
  )
  const handleWebglMetricsChange = React.useCallback(
    (metrics: ProjectCanvasWebGLImageLayerMetrics) => {
      if (isWebglRuntimeStateDeferredRef.current) {
        pendingWebglRuntimeStateRef.current = queueProjectCanvasWebGLPendingRuntimeMetrics(
          pendingWebglRuntimeStateRef.current,
          metrics
        )
        noteDeferredWebglRuntimeReport()
        return
      }

      commitWebglMetrics(metrics)
    },
    [commitWebglMetrics, noteDeferredWebglRuntimeReport]
  )
  React.useEffect(() => {
    isCanvasPerformanceThrottledRef.current = isCanvasPerformanceThrottled
    isViewportInteractionActiveRef.current = isViewportInteracting
    const shouldDeferRuntimeState =
      isViewportInteracting ||
      isCanvasPerformanceThrottled ||
      isCanvasLayoutResizeInteractionActiveRef.current ||
      isCanvasLayoutResizeSettlingRef.current
    isWebglRuntimeStateDeferredRef.current = shouldDeferRuntimeState
    if (!shouldDeferRuntimeState) {
      flushPendingWebglRuntimeState()
    }
  }, [flushPendingWebglRuntimeState, isCanvasPerformanceThrottled, isViewportInteracting])
  React.useEffect(() => {
    finishLayoutResizeSettleRef.current = () => {
      isCanvasLayoutResizeSettlingRef.current = false
      const shouldDeferRuntimeState =
        isViewportInteractionActiveRef.current ||
        isCanvasPerformanceThrottledRef.current ||
        isCanvasLayoutResizeInteractionActiveRef.current
      isWebglRuntimeStateDeferredRef.current = shouldDeferRuntimeState
      if (!shouldDeferRuntimeState) {
        flushPendingWebglRuntimeState()
      }
    }
  }, [flushPendingWebglRuntimeState])
  React.useEffect(() => {
    const handleCanvasLayoutResizeInteraction = (event: Event) => {
      const detail = (event as CustomEvent<CanvasLayoutResizeInteractionDetail>).detail
      const active = Boolean(detail?.active)
      isCanvasLayoutResizeInteractionActiveRef.current = active
      if (active) {
        isCanvasLayoutResizeSettlingRef.current = false
        clearLayoutResizeSettleTimer()
      } else {
        // Keep the runtime reports queued until the stage has resized and the layer settled.
        isCanvasLayoutResizeSettlingRef.current = true
        layoutResizeSettleDeadlineRef.current =
          Date.now() + PROJECT_CANVAS_LAYOUT_RESIZE_MAX_SETTLE_MS
        armLayoutResizeSettleTimer()
      }
      isWebglRuntimeStateDeferredRef.current =
        active ||
        isCanvasLayoutResizeSettlingRef.current ||
        isViewportInteractionActiveRef.current ||
        isCanvasPerformanceThrottledRef.current
      if (
        webglImageLayerReady &&
        typeof webglImageLayerRef.current?.setViewportInteracting === 'function'
      ) {
        webglImageLayerRef.current.setViewportInteracting(
          active || isViewportInteractionActiveRef.current
        )
      }
      canvas2DFallbackLayerRef.current?.setViewportInteracting(
        active || isViewportInteractionActiveRef.current
      )
    }

    window.addEventListener(
      CANVAS_LAYOUT_RESIZE_INTERACTION_EVENT,
      handleCanvasLayoutResizeInteraction
    )
    return () => {
      window.removeEventListener(
        CANVAS_LAYOUT_RESIZE_INTERACTION_EVENT,
        handleCanvasLayoutResizeInteraction
      )
    }
  }, [armLayoutResizeSettleTimer, clearLayoutResizeSettleTimer, webglImageLayerReady])
  // ProjectCanvasPage does not hand its live stage refs down, so the proxies' memo comparators
  // could not use them and every proxy re-rendered for each committed pan or zoom. These refs hold
  // the committed viewport, and the live one while the driver moves it.
  const fallbackStagePosRef = React.useRef(stagePos)
  const fallbackStageScaleRef = React.useRef(stageScale)
  const fallbackCommittedViewportRef = React.useRef({ pos: stagePos, scale: stageScale })
  if (
    fallbackCommittedViewportRef.current.pos !== stagePos ||
    fallbackCommittedViewportRef.current.scale !== stageScale
  ) {
    fallbackCommittedViewportRef.current = { pos: stagePos, scale: stageScale }
    fallbackStagePosRef.current = stagePos
    fallbackStageScaleRef.current = stageScale
  }
  const proxyStagePosRef = stagePosRef ?? fallbackStagePosRef
  const proxyStageScaleRef = stageScaleRef ?? fallbackStageScaleRef
  // The scene overlay (group outlines, drawing preview, marquee) stays mounted through a gesture.
  // It is laid out for the committed viewport, so while the viewport moves its wrapper gets the
  // transform from the committed to the live viewport. Only done when it shows something.
  const sceneOverlayFollowerRef = React.useRef<HTMLDivElement | null>(null)
  const sceneOverlayCommittedViewportRef = React.useRef({
    x: stagePos.x,
    y: stagePos.y,
    scale: stageScale
  })
  const sceneOverlayLiveViewportRef = React.useRef<{ x: number; y: number; scale: number } | null>(
    null
  )
  const sceneOverlayHasContentRef = React.useRef(false)
  const syncSceneOverlayFollowerTransform = React.useCallback(() => {
    const follower = sceneOverlayFollowerRef.current
    if (!follower) {
      return
    }

    const committed = sceneOverlayCommittedViewportRef.current
    const live = sceneOverlayLiveViewportRef.current
    if (
      !sceneOverlayHasContentRef.current ||
      !live ||
      !(committed.scale > 0) ||
      (live.x === committed.x && live.y === committed.y && live.scale === committed.scale)
    ) {
      if (follower.style.transform) {
        follower.style.removeProperty('transform')
      }
      return
    }

    const relativeScale = live.scale / committed.scale
    follower.style.transform = `translate3d(${live.x - relativeScale * committed.x}px, ${
      live.y - relativeScale * committed.y
    }px, 0) scale(${relativeScale})`
  }, [])
  React.useEffect(() => {
    if (!registerViewportCallback) {
      return
    }

    return registerViewportCallback((pos, scale) => {
      const syncViewport = webglImageLayerRef.current?.syncViewport
      if (typeof syncViewport === 'function') {
        syncViewport(pos, scale)
      }
      canvas2DFallbackLayerRef.current?.syncViewport(pos, scale)
      sceneOverlayLiveViewportRef.current = { x: pos.x, y: pos.y, scale }
      fallbackStagePosRef.current = pos
      fallbackStageScaleRef.current = scale
      syncSceneOverlayFollowerTransform()
    })
  }, [registerViewportCallback, syncSceneOverlayFollowerTransform])
  const stageLayerRootRef = React.useRef<HTMLDivElement | null>(null)
  const isViewportInteractingClassActiveRef = React.useRef(isViewportInteracting)
  const syncViewportInteractingClass = React.useCallback((active: boolean) => {
    isViewportInteractingClassActiveRef.current = active
    stageLayerRootRef.current?.classList.toggle(PROJECT_CANVAS_VIEWPORT_INTERACTING_CLASS, active)
  }, [])
  React.useLayoutEffect(() => {
    syncViewportInteractingClass(isViewportInteracting)
  }, [isViewportInteracting, syncViewportInteractingClass])
  React.useLayoutEffect(() => {
    // The class is written outside React; keep it if a render ever rewrites the root's className.
    syncViewportInteractingClass(isViewportInteractingClassActiveRef.current)
  })
  React.useEffect(() => {
    if (!registerViewportInteractionCallback) {
      return
    }

    return registerViewportInteractionCallback((active) => {
      // The driver reports the gesture before React commits it: make proxies inert at once.
      syncViewportInteractingClass(active)
      isViewportInteractionActiveRef.current = active
      isWebglRuntimeStateDeferredRef.current =
        active ||
        isCanvasPerformanceThrottledRef.current ||
        isCanvasLayoutResizeInteractionActiveRef.current ||
        isCanvasLayoutResizeSettlingRef.current
      const webglImageLayer = webglImageLayerRef.current
      if (typeof webglImageLayer?.setViewportInteracting === 'function') {
        webglImageLayer.setViewportInteracting(
          active || isCanvasLayoutResizeInteractionActiveRef.current
        )
      }
      canvas2DFallbackLayerRef.current?.setViewportInteracting(
        active || isCanvasLayoutResizeInteractionActiveRef.current
      )
      if (
        !active &&
        !isCanvasPerformanceThrottledRef.current &&
        !isCanvasLayoutResizeInteractionActiveRef.current &&
        !isCanvasLayoutResizeSettlingRef.current
      ) {
        flushPendingWebglRuntimeState()
      }
    })
  }, [
    flushPendingWebglRuntimeState,
    registerViewportInteractionCallback,
    syncViewportInteractingClass
  ])
  const regionSelectionTargetId =
    tool === 'crop-select' ? croppingImageId : tool === 'extract-select' ? extractingImageId : null
  const cropTargetId = regionSelectionTargetId
  const effectiveFailedImageIds = React.useMemo(() => {
    if (canvas2DFailedImageIds.size === 0) {
      return webglFailedImageIds
    }
    return new Set([...webglFailedImageIds, ...canvas2DFailedImageIds])
  }, [canvas2DFailedImageIds, webglFailedImageIds])
  React.useEffect(() => {
    const itemIds = new Set(allCanvasItems.map((item) => item.id))
    setCanvas2DFailedImageIds((previousFailedIds) => {
      if (previousFailedIds.size === 0) {
        return previousFailedIds
      }

      const nextFailedIds = new Set<string>()
      for (const itemId of previousFailedIds) {
        if (itemIds.has(itemId)) {
          nextFailedIds.add(itemId)
        }
      }
      return areProjectCanvasSetsEqual(previousFailedIds, nextFailedIds)
        ? previousFailedIds
        : nextFailedIds
    })
    setCanvas2DResolvedImageIds((previousResolvedIds) => {
      if (previousResolvedIds.size === 0) {
        return previousResolvedIds
      }

      const nextResolvedIds = new Set<string>()
      for (const itemId of previousResolvedIds) {
        if (itemIds.has(itemId)) {
          nextResolvedIds.add(itemId)
        }
      }
      return areProjectCanvasSetsEqual(previousResolvedIds, nextResolvedIds)
        ? previousResolvedIds
        : nextResolvedIds
    })
  }, [allCanvasItems])
  const generatedCooldownImageIds = newResultHintIds
  const renderBoundaryDerivation = React.useMemo(
    () =>
      deriveProjectCanvasRenderBoundary({
        items: visibleItems,
        cropTargetId,
        webglReady: webglImageLayerReady,
        loadedImageIds: webglResolvedImageIds,
        residentImageIds: webglResidentImageIds,
        failedImageIds: effectiveFailedImageIds,
        generatedCooldownImageIds,
        selectedIds,
        stagePos: stagePosRef?.current ?? stagePos,
        stageScale: stageScaleRef?.current ?? stageScale,
        stageSize: stageSizeRef.current
      }),
    [
      cropTargetId,
      effectiveFailedImageIds,
      generatedCooldownImageIds,
      selectedIds,
      stagePos,
      stagePosRef,
      stageScale,
      stageScaleRef,
      visibleItems,
      webglImageLayerReady,
      webglResolvedImageIds,
      webglResidentImageIds
    ]
  )
  const resolvedRenderBoundaryItems = renderBoundaryDerivation.resolvedItems
  const renderableMediaItems = resolvedRenderBoundaryItems
  const imageRuntimeRouteById = renderBoundaryDerivation.imageRuntimeRouteById
  const imageFallbackReasonById = renderBoundaryDerivation.imageFallbackReasonById
  const renderSurfaceSummary = renderBoundaryDerivation.renderSurfaceSummary
  const fallbackImageSummary = renderBoundaryDerivation.fallbackImageSummary
  const webglPrimaryImageCount = renderBoundaryDerivation.webglPrimaryImageCount
  const sortedAllImageItems = React.useMemo(
    () =>
      allCanvasItems
        .filter(
          (item): item is CanvasImageItem =>
            item.type === 'image' && !isCanvasItemTransientlyHidden(item.id)
        )
        .sort((left, right) => left.zIndex - right.zIndex),
    [allCanvasItems]
  )
  const animatedGifImageItems = React.useMemo(
    () => sortedAllImageItems.filter(isAnimatedGifCanvasImage),
    [sortedAllImageItems]
  )
  const animatedGifImageIdSet = React.useMemo(
    () => new Set(animatedGifImageItems.map((item) => item.id)),
    [animatedGifImageItems]
  )
  const webglImageItems = React.useMemo(
    () =>
      sortedAllImageItems.filter(
        (item) =>
          item.id !== cropTargetId &&
          !generatedCooldownImageIds.has(item.id) &&
          !animatedGifImageIdSet.has(item.id)
      ),
    [animatedGifImageIdSet, cropTargetId, generatedCooldownImageIds, sortedAllImageItems]
  )
  const canvas2DFallbackImageItems = React.useMemo(
    () =>
      visibleItems.filter(
        (item): item is CanvasImageItem =>
          item.type === 'image' &&
          imageRuntimeRouteById.get(item.id) === 'fallback-image-proxy' &&
          !animatedGifImageIdSet.has(item.id) &&
          !canvas2DFailedImageIds.has(item.id) &&
          // Selected loaded fallbacks are drawn by their DOM interaction/placeholder
          // owner; keep unloaded items in 2D until that owner has an image asset.
          !(tool === 'select' && selectedIds.has(item.id) && Boolean(item.image))
      ),
    [
      animatedGifImageIdSet,
      canvas2DFailedImageIds,
      imageRuntimeRouteById,
      selectedIds,
      tool,
      visibleItems
    ]
  )
  const canvas2DFallbackImageIdSet = React.useMemo(
    () => new Set(canvas2DFallbackImageItems.map((item) => item.id)),
    [canvas2DFallbackImageItems]
  )
  const canvas2DVisualOwnerImageIdSet = React.useMemo(
    () =>
      new Set(
        [...canvas2DResolvedImageIds].filter((itemId) => canvas2DFallbackImageIdSet.has(itemId))
      ),
    [canvas2DFallbackImageIdSet, canvas2DResolvedImageIds]
  )
  const highResolutionDomImagePreviewItems = React.useMemo(() => {
    // Kept through pan, zoom and panel resizes: the layer moves with the viewport transform, and
    // emptying it at a gesture start meant unmounting and decoding the source images again at the
    // end. It is only recomputed from the committed viewport.
    if (isCanvasPerformanceThrottled) {
      return []
    }

    const currentStageScale = stageScaleRef?.current ?? stageScale
    const viewportBounds = getCanvasViewportBounds({
      stagePos: stagePosRef?.current ?? stagePos,
      stageScale: currentStageScale,
      stageSize
    })
    if (!viewportBounds) {
      return []
    }

    const viewportPixelBudget =
      (stageSize?.width ?? 0) *
      (stageSize?.height ?? 0) *
      PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_VIEWPORT_PIXEL_BUDGET_MULTIPLIER
    if (viewportPixelBudget <= 0) {
      return []
    }

    const visibleWebglImageCandidateCount = visibleItems.reduce((count, item) => {
      if (item.type !== 'image' || imageRuntimeRouteById.get(item.id) !== 'webgl-primary') {
        return count
      }

      return count + 1
    }, 0)
    if (
      currentStageScale < PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_DENSE_VIEW_MAX_SCALE &&
      visibleWebglImageCandidateCount > PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_DENSE_VIEW_CANDIDATE_LIMIT
    ) {
      return []
    }

    let usedPixelBudget = 0
    let usedSourcePixelBudget = 0
    const budgetedItems: CanvasImageItem[] = []
    const candidates = visibleItems
      .flatMap((item) => {
        if (
          item.type !== 'image' ||
          imageRuntimeRouteById.get(item.id) !== 'webgl-primary' ||
          !shouldUseHighResolutionDomSourcePreview(item, currentStageScale)
        ) {
          return []
        }

        const visibleScreenArea = getCanvasItemVisibleScreenArea(
          item,
          viewportBounds,
          currentStageScale
        )
        if (visibleScreenArea < PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_MIN_VISIBLE_SCREEN_AREA) {
          return []
        }

        const sourcePixelArea = getCanvasImageSourcePixelArea(item)
        if (sourcePixelArea <= 0) {
          return []
        }

        return [
          {
            item,
            visibleScreenArea,
            sourcePixelArea,
            selectedRank: selectedIds.has(item.id) ? 1 : 0
          }
        ]
      })
      .sort((left, right) => {
        if (left.selectedRank !== right.selectedRank) {
          return right.selectedRank - left.selectedRank
        }
        if (left.item.zIndex !== right.item.zIndex) {
          return right.item.zIndex - left.item.zIndex
        }
        return right.visibleScreenArea - left.visibleScreenArea
      })

    for (const candidate of candidates) {
      const nextBudget = usedPixelBudget + candidate.visibleScreenArea
      const nextSourcePixelBudget = usedSourcePixelBudget + candidate.sourcePixelArea
      if (
        budgetedItems.length > 0 &&
        (nextBudget > viewportPixelBudget ||
          nextSourcePixelBudget > PROJECT_CANVAS_HIGH_RES_DOM_IMAGE_SOURCE_PIXEL_BUDGET)
      ) {
        continue
      }

      usedPixelBudget = nextBudget
      usedSourcePixelBudget = nextSourcePixelBudget
      budgetedItems.push(candidate.item)
    }

    return budgetedItems
  }, [
    imageRuntimeRouteById,
    isCanvasPerformanceThrottled,
    selectedIds,
    stagePos,
    stagePosRef,
    stageScale,
    stageScaleRef,
    stageSize,
    visibleItems
  ])
  const highResolutionDomImagePreviewIdSet = React.useMemo(
    () => new Set(highResolutionDomImagePreviewItems.map((item) => item.id)),
    [highResolutionDomImagePreviewItems]
  )
  const shouldUseDenseWebglImageProxyBudget =
    webglImageItems.length > PROJECT_CANVAS_DENSE_WEBGL_IMAGE_PROXY_LIMIT ||
    webglPrimaryImageCount > PROJECT_CANVAS_DENSE_WEBGL_IMAGE_PROXY_LIMIT
  const getImageRuntimeRoute = React.useCallback(
    (item: CanvasImageItem) => imageRuntimeRouteById.get(item.id) ?? 'fallback-image-proxy',
    [imageRuntimeRouteById]
  )
  const activePlaceholderDragItemId = dragContextRef?.current?.draggingId ?? null
  const { interactiveImageOverlayItems, placeholderProxyImageItems, renderableMediaItemMap } =
    React.useMemo(() => {
      const nextRenderableMediaItemMap = new Map<string, (typeof renderableMediaItems)[number]>()
      const nextInteractiveImageOverlayItems: CanvasImageItem[] = []
      const nextPlaceholderProxyImageItems: CanvasImageItem[] = []

      for (const renderableItem of renderableMediaItems) {
        nextRenderableMediaItemMap.set(renderableItem.id, renderableItem)

        if (renderableItem.kind !== 'image') {
          continue
        }

        const runtimeRoute = imageRuntimeRouteById.get(renderableItem.id)
        if (runtimeRoute === 'crop-excluded') {
          continue
        }

        const isActivePlaceholderDrag = activePlaceholderDragItemId === renderableItem.id
        const isSingleSelectedImage =
          tool === 'select' && selectedIds.size === 1 && selectedIds.has(renderableItem.id)
        const imageFallbackReason = imageFallbackReasonById.get(renderableItem.id)
        const shouldKeepFallbackProxy =
          runtimeRoute === 'fallback-image-proxy' &&
          (!webglImageLayerReady ||
            imageFallbackReason === 'failed' ||
            imageFallbackReason === 'unsupported')
        const activeRuntimeRoute = runtimeRoute ?? 'fallback-image-proxy'
        if (
          shouldUseDenseWebglImageProxyBudget &&
          !shouldKeepFallbackProxy &&
          !isSingleSelectedImage &&
          !isActivePlaceholderDrag &&
          tool !== 'select'
        ) {
          continue
        }

        const interactionMode = isActivePlaceholderDrag
          ? 'placeholder-hit-proxy'
          : resolveProjectCanvasImageInteractionMode({
              item: renderableItem.item,
              runtimeRoute: activeRuntimeRoute,
              tool,
              isSingleSelected: isSingleSelectedImage
            })

        if (interactionMode === 'dom-image-overlay') {
          nextInteractiveImageOverlayItems.push(renderableItem.item)
        } else if (interactionMode === 'placeholder-hit-proxy') {
          nextPlaceholderProxyImageItems.push(renderableItem.item)
        }
      }

      return {
        interactiveImageOverlayItems: nextInteractiveImageOverlayItems,
        placeholderProxyImageItems: nextPlaceholderProxyImageItems,
        renderableMediaItemMap: nextRenderableMediaItemMap
      }
    }, [
      activePlaceholderDragItemId,
      imageFallbackReasonById,
      imageRuntimeRouteById,
      renderableMediaItems,
      selectedIds,
      shouldUseDenseWebglImageProxyBudget,
      tool,
      webglImageLayerReady
    ])
  const placeholderProxyImageIdSet = React.useMemo(
    () => new Set(placeholderProxyImageItems.map((item) => item.id)),
    [placeholderProxyImageItems]
  )
  const shouldSuppressSelectionChromeForSelectionRect =
    selectionRect != null &&
    (selectionRect.w > PROJECT_CANVAS_SELECTION_RECT_ACTIVE_THRESHOLD_PX ||
      selectionRect.h > PROJECT_CANVAS_SELECTION_RECT_ACTIVE_THRESHOLD_PX)
  const shouldSuppressSelectionChrome =
    shouldSuppressSelectionChromeForSelectionRect || suppressSelectionChromeAfterMarquee
  const shouldRenderImageInteractionLayer = interactiveImageOverlayItems.length > 0
  const { activeRegionSelectionImageItem, multiSelectionTransformItems, selectedSingleItem } =
    React.useMemo(() => {
      let nextActiveRegionSelectionImageItem: CanvasImageItem | null = null
      let nextSelectedSingleItem: CanvasItem | null = null
      const nextMultiSelectionTransformItems: CanvasItem[] = []
      const shouldResolveSingleSelection = tool === 'select' && selectedIds.size === 1
      const cropTargetItemId = cropTargetId

      for (const item of visibleItems) {
        if (
          cropTargetItemId &&
          nextActiveRegionSelectionImageItem == null &&
          item.type === 'image' &&
          item.id === cropTargetItemId
        ) {
          nextActiveRegionSelectionImageItem = item
        }

        if (!selectedIds.has(item.id)) {
          continue
        }

        if (shouldResolveSingleSelection && nextSelectedSingleItem == null) {
          nextSelectedSingleItem = item
        }

        if (
          suppressSelectionChromeAfterMarquee ||
          item.id === cropTargetItemId ||
          item.type === 'html'
        ) {
          continue
        }

        if (renderableMediaItemMap.get(item.id)?.interactionProxy === 'html-overlay') {
          continue
        }

        nextMultiSelectionTransformItems.push(item)
      }

      return {
        activeRegionSelectionImageItem: nextActiveRegionSelectionImageItem,
        multiSelectionTransformItems: nextMultiSelectionTransformItems,
        selectedSingleItem: nextSelectedSingleItem
      }
    }, [
      cropTargetId,
      renderableMediaItemMap,
      selectedIds,
      suppressSelectionChromeAfterMarquee,
      tool,
      visibleItems
    ])
  const selectedSingleFileItem = React.useMemo<CanvasFileItem | null>(
    () =>
      tool === 'select' &&
      selectedSingleItem?.type === 'file' &&
      activePlaceholderDragItemId !== selectedSingleItem.id
        ? (selectedSingleItem as CanvasFileItem)
        : null,
    [activePlaceholderDragItemId, selectedSingleItem, tool]
  )
  const selectedSingleTextItem = React.useMemo<CanvasTextItem | null>(
    () =>
      tool === 'select' &&
      selectedSingleItem?.type === 'text' &&
      activePlaceholderDragItemId !== selectedSingleItem.id
        ? (selectedSingleItem as CanvasTextItem)
        : null,
    [activePlaceholderDragItemId, selectedSingleItem, tool]
  )
  const selectedSingleAnnotationItem = React.useMemo<CanvasAnnotationItem | null>(() => {
    if (
      tool !== 'select' ||
      selectedSingleItem?.type !== 'annotation' ||
      activePlaceholderDragItemId === selectedSingleItem.id
    ) {
      return null
    }

    const annotationItem = selectedSingleItem as CanvasAnnotationItem

    if (!isCanvasAnnotationDomRectInteractionEligible(annotationItem, itemIdSet)) {
      return null
    }

    return annotationItem
  }, [activePlaceholderDragItemId, itemIdSet, selectedSingleItem, tool])
  const selectedSingleAnnotationOverlayItem =
    React.useMemo<CanvasAnnotationInteractionOverlayItem | null>(
      () =>
        selectedSingleAnnotationItem
          ? getCanvasAnnotationInteractionOverlayItem(selectedSingleAnnotationItem)
          : null,
      [selectedSingleAnnotationItem]
    )
  React.useEffect(() => {
    if (tool !== 'select' || multiSelectionTransformItems.length <= 1) {
      onLiveMultiSelectionBoundsChange?.(null)
    }
  }, [multiSelectionTransformItems.length, onLiveMultiSelectionBoundsChange, tool])
  // visibleItems is a new array after every committed viewport change; keep the same selection
  // array when it holds the same items so the selection chrome does not re-render at gesture end.
  const stableMultiSelectionTransformItemsRef = React.useRef<CanvasItem[]>(
    multiSelectionTransformItems
  )
  if (
    !areCanvasItemListsShallowEqual(
      stableMultiSelectionTransformItemsRef.current,
      multiSelectionTransformItems
    )
  ) {
    stableMultiSelectionTransformItemsRef.current = multiSelectionTransformItems
  }
  const stableMultiSelectionTransformItems = stableMultiSelectionTransformItemsRef.current
  const handleMultiSelectionTransformEnd = React.useCallback(
    (updates: Array<{ id: string; attrs: Partial<CanvasItem> }>) => {
      const updateById = new Map(updates.map((update) => [update.id, update]))
      setItemsWithHistory((prev: CanvasItem[]) =>
        prev.map((item) => {
          const update = updateById.get(item.id)
          return update ? ({ ...item, ...update.attrs } as CanvasItem) : item
        })
      )
    },
    [setItemsWithHistory]
  )
  // The multi-selection overlay keeps its callbacks through skipped renders too (see the hit
  // proxies below): give it stable handlers that call the latest committed ones.
  const handleStableMultiSelectionTransformEnd = useStableEventHandler(
    handleMultiSelectionTransformEnd
  )
  const handleStableLiveMultiSelectionBoundsChange = useStableEventHandler(
    onLiveMultiSelectionBoundsChange
  )
  const multiSelectionLivePreviewSyncItemIds = React.useMemo(() => {
    const itemIds = new Set<string>()

    for (const item of stableMultiSelectionTransformItems) {
      if (item.type === 'image') {
        if (domPreviewSyncParentIdSet.has(item.id)) {
          itemIds.add(item.id)
        }
        continue
      }

      if (item.type !== 'file') {
        itemIds.add(item.id)
      }
    }

    return itemIds
  }, [domPreviewSyncParentIdSet, stableMultiSelectionTransformItems])
  const selectedSinglePlaceholderItem = React.useMemo<CanvasPlaceholderItem | null>(() => {
    if (
      tool !== 'select' ||
      !selectedSingleItem ||
      activePlaceholderDragItemId === selectedSingleItem.id ||
      selectedSingleItem.type === 'file' ||
      selectedSingleItem.type === 'text' ||
      selectedSingleItem.type === 'annotation' ||
      selectedSingleItem.type === 'html'
    ) {
      return null
    }

    const renderableItem = renderableMediaItemMap.get(selectedSingleItem.id)
    if (
      !renderableItem ||
      (renderableItem.interactionProxy !== 'canvas-image-node' &&
        renderableItem.interactionProxy !== 'canvas-placeholder')
    ) {
      return null
    }

    if (selectedSingleItem.type === 'image') {
      return null
    }

    if (
      !isCanvasPlaceholderDomRectInteractionEligible(selectedSingleItem as CanvasPlaceholderItem)
    ) {
      return null
    }

    return selectedSingleItem as CanvasPlaceholderItem
  }, [activePlaceholderDragItemId, renderableMediaItemMap, selectedSingleItem, tool])
  const selectedSinglePlaceholderOverlayItem =
    React.useMemo<CanvasPlaceholderInteractionOverlayItem | null>(
      () =>
        selectedSinglePlaceholderItem
          ? getCanvasPlaceholderInteractionOverlayItem(selectedSinglePlaceholderItem)
          : null,
      [selectedSinglePlaceholderItem]
    )
  const thumbnailCacheMetrics = getCanvasThumbnailRuntimeMetrics()
  const webglResidentImageCount = webglMetrics?.residentImageCount ?? 0
  const webglResidentTextureBytes = webglMetrics?.residentTextureBytes ?? 0
  const webglResidentTextureBudgetBytes =
    webglMetrics?.residentTextureBudgetBytes ?? PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES
  const webglResidentCandidateTextureBytes = webglMetrics?.residentCandidateTextureBytes ?? 0
  const webglResidentRemainingCapacity = Math.max(
    0,
    PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT - webglResidentImageCount
  )
  const webglResidentTextureRemainingBytes = Math.max(
    0,
    webglResidentTextureBudgetBytes - webglResidentTextureBytes
  )
  const webglResidentCountBudgetFull =
    webglResidentImageCount >= PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT
  const webglResidentTextureBudgetFull =
    webglResidentTextureBytes >= webglResidentTextureBudgetBytes
  const webglResidentBudgetState = !webglMetrics?.isInitialized
    ? 'uninitialized'
    : webglResidentCountBudgetFull && webglResidentTextureBudgetFull
      ? 'count-and-texture-full'
      : webglResidentCountBudgetFull
        ? 'count-full'
        : webglResidentTextureBudgetFull
          ? 'texture-full'
          : webglResidentImageCount > 0
            ? 'available'
            : 'empty'
  const metricsSnapshot = React.useMemo(
    () =>
      buildProjectCanvasMetricsSnapshot({
        stageScale,
        stagePos,
        reactCommits: renderCommitCountRef.current,
        totalItemCount: totalCanvasItemCount,
        totalImageItemCount: totalCanvasImageItemCount,
        visibleItemCount: visibleItems.length,
        visibleImageItemCount: renderSurfaceSummary.imageItems,
        renderSurface: renderSurfaceSummary,
        fallbackImages: fallbackImageSummary,
        thumbnailCacheMetrics,
        webglMetrics,
        residentLimit: PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT,
        residentRemainingCapacity: webglResidentRemainingCapacity,
        residentTextureRemainingBytes: webglResidentTextureRemainingBytes,
        residentBudgetState: webglResidentBudgetState
      }),
    [
      fallbackImageSummary,
      renderSurfaceSummary,
      stagePos,
      stageScale,
      thumbnailCacheMetrics,
      totalCanvasImageItemCount,
      totalCanvasItemCount,
      visibleItems.length,
      webglMetrics,
      webglResidentBudgetState,
      webglResidentRemainingCapacity,
      webglResidentTextureRemainingBytes
    ]
  )
  const metricsSnapshotText = React.useMemo(
    () => JSON.stringify(metricsSnapshot),
    [metricsSnapshot]
  )
  const pendingCanvasFocusFrameRef = React.useRef<number | null>(null)
  const activateCanvas = React.useCallback(() => {
    if (canvasActiveRef) {
      canvasActiveRef.current = true
    }

    const container = canvasContainerRef.current
    if (!container) return
    if (container === document.activeElement || container.contains(document.activeElement)) return
    if (pendingCanvasFocusFrameRef.current != null) return

    pendingCanvasFocusFrameRef.current = window.requestAnimationFrame(() => {
      pendingCanvasFocusFrameRef.current = null
      if (
        container.isConnected &&
        container !== document.activeElement &&
        !container.contains(document.activeElement)
      ) {
        container.focus({ preventScroll: true })
      }
    })
  }, [canvasActiveRef, canvasContainerRef])
  React.useEffect(() => {
    return () => {
      if (pendingCanvasFocusFrameRef.current != null) {
        window.cancelAnimationFrame(pendingCanvasFocusFrameRef.current)
        pendingCanvasFocusFrameRef.current = null
      }
    }
  }, [])

  const selectItem = React.useCallback(
    (itemId: string, allowAnnotate = false, additiveSelection = false) => {
      if (tool !== 'select' && (!allowAnnotate || tool !== 'annotate')) return
      if (isMiddleMouseRef.current) return

      activateCanvas()
      lastClickedIdRef.current = itemId
      setSelectedIds((prev: Set<string>) => {
        if (additiveSelection) {
          const next = new Set(prev)
          if (next.has(itemId)) next.delete(itemId)
          else next.add(itemId)
          return next
        }
        if (prev.size === 1 && prev.has(itemId)) {
          return prev
        }
        return new Set([itemId])
      })
    },
    [activateCanvas, isMiddleMouseRef, lastClickedIdRef, setSelectedIds, tool]
  )

  const syncWebGLImagePreview = React.useCallback(
    (itemId: string, preview: ProjectCanvasImagePreview | null) => {
      webglImageLayerRef.current?.syncItemPreview(itemId, preview)
      // The 2D fallback layer only owns fallback-route images. Avoid scheduling a
      // full-canvas redraw for every WebGL drag preview frame.
      if (canvas2DFallbackImageIdSet.has(itemId)) {
        canvas2DFallbackLayerRef.current?.syncItemPreview(itemId, preview)
      }
      dispatchCanvasLiveVisualBoundsChange([itemId])
    },
    [canvas2DFallbackImageIdSet]
  )
  const handlePlaceholderRectOverlayPreviewChange = React.useCallback(
    (_itemId: string, preview: ProjectCanvasRectItemTransform | null) => {
      if (!selectedSinglePlaceholderItem) {
        return
      }

      const mappedPreview = preview
        ? getCanvasPlaceholderInteractionTransformCommit(selectedSinglePlaceholderItem, preview)
        : null

      if (mappedPreview) {
        scheduleCanvasSync(selectedSinglePlaceholderItem.id, mappedPreview)
      } else {
        cancelCanvasSync(selectedSinglePlaceholderItem.id)
      }

      dispatchCanvasLiveVisualBoundsChange([selectedSinglePlaceholderItem.id])
    },
    [selectedSinglePlaceholderItem]
  )
  const handlePlaceholderRectOverlayDragEnd = React.useCallback(
    (itemId: string, x: number, y: number, evt?: PointerEvent) => {
      if (!selectedSinglePlaceholderItem || !selectedSinglePlaceholderOverlayItem) {
        return
      }

      const mappedTransform = getCanvasPlaceholderInteractionTransformCommit(
        selectedSinglePlaceholderItem,
        {
          x,
          y,
          scaleX: selectedSinglePlaceholderOverlayItem.scaleX,
          scaleY: selectedSinglePlaceholderOverlayItem.scaleY,
          rotation: selectedSinglePlaceholderOverlayItem.rotation
        }
      )

      handleDragEnd(itemId, mappedTransform.x, mappedTransform.y, evt)
    },
    [handleDragEnd, selectedSinglePlaceholderItem, selectedSinglePlaceholderOverlayItem]
  )
  const handlePlaceholderDragStart = React.useCallback(
    (itemId: string) => {
      if (!dragContextRef?.current) {
        return
      }

      dragContextRef.current.draggingId = itemId
    },
    [dragContextRef]
  )
  const handlePlaceholderDragEnd = React.useCallback(
    (itemId: string, x: number, y: number, evt?: PointerEvent) => {
      if (dragContextRef?.current?.draggingId === itemId) {
        dragContextRef.current.draggingId = null
      }

      handleDragEnd(itemId, x, y, evt)
    },
    [dragContextRef, handleDragEnd]
  )
  const handleAnnotationPlaceholderPreviewChange = React.useCallback(
    (
      item: CanvasAnnotationItem,
      overlayItem: CanvasAnnotationInteractionOverlayItem,
      preview: ProjectCanvasRectItemTransform | null
    ) => {
      if (preview) {
        const dragPreview = getCanvasAnnotationDragCommit(item, overlayItem, preview.x, preview.y)
        scheduleCanvasSync(item.id, {
          x: dragPreview.x ?? item.x,
          y: dragPreview.y ?? item.y,
          rotation: preview.rotation,
          scaleX: preview.scaleX,
          scaleY: preview.scaleY
        })
      } else {
        cancelCanvasSync(item.id)
      }

      dispatchCanvasLiveVisualBoundsChange([item.id])
    },
    []
  )
  const handleAnnotationPlaceholderDragEnd = React.useCallback(
    (
      item: CanvasAnnotationItem,
      overlayItem: CanvasAnnotationInteractionOverlayItem,
      itemId: string,
      x: number,
      y: number,
      evt?: PointerEvent
    ) => {
      if (dragContextRef?.current?.draggingId === itemId) {
        dragContextRef.current.draggingId = null
      }

      cancelCanvasSync(itemId)
      const updates = getCanvasAnnotationDragCommit(item, overlayItem, x, y)
      const shape = resolveCanvasAnnotationShape(item)

      if (shape === 'arrow' || shape === 'line' || shape === 'freedraw') {
        handleTransformEnd(itemId, updates)
        return
      }

      handleDragEnd(itemId, updates.x ?? item.x, updates.y ?? item.y, evt)
    },
    [dragContextRef, handleDragEnd, handleTransformEnd]
  )
  const handleSelectedTextOverlayPreviewChange = React.useCallback(
    (
      item: CanvasTextItem,
      preview: ProjectCanvasRectItemTransform | null,
      handle: ProjectCanvasRectItemInteractionHandle | null
    ) => {
      updateCanvasTextLiveBoundsDisplay(item, preview, handle)

      if (preview && handle === 'drag') {
        const syncDetail = {
          x: preview.x,
          y: preview.y,
          rotation: preview.rotation,
          scaleX: preview.scaleX,
          scaleY: preview.scaleY
        }
        cancelCanvasSync(item.id)
        window.dispatchEvent(new CustomEvent(`canvas-sync-${item.id}`, { detail: syncDetail }))
        dispatchCanvasLiveVisualBoundsChange([item.id])
        return
      }

      cancelCanvasSync(item.id)
      dispatchCanvasLiveVisualBoundsChange([item.id])
    },
    []
  )
  const handleSelectedTextOverlayDragEnd = React.useCallback(
    (itemId: string, x: number, y: number, evt?: PointerEvent) => {
      cancelCanvasSync(itemId)
      handleDragEnd(itemId, x, y, evt)
    },
    [handleDragEnd]
  )
  const handlePlaceholderRectOverlayTransformEnd = React.useCallback(
    (itemId: string, attrs: ProjectCanvasRectItemTransform) => {
      if (!selectedSinglePlaceholderItem) {
        return
      }

      handleTransformEnd(
        itemId,
        getCanvasPlaceholderInteractionTransformCommit(selectedSinglePlaceholderItem, attrs)
      )
    },
    [handleTransformEnd, selectedSinglePlaceholderItem]
  )
  const handleSelectedAnnotationOverlayPreviewChange = React.useCallback(
    (
      item: CanvasAnnotationItem,
      overlayItem: CanvasAnnotationInteractionOverlayItem | null,
      preview: ProjectCanvasRectItemTransform | null,
      handle: ProjectCanvasRectItemInteractionHandle | null
    ) => {
      updateCanvasAnnotationLiveBoundsDisplay(item, preview, handle)

      if (preview && handle === 'drag' && overlayItem) {
        const dragPreview = getCanvasAnnotationDragCommit(item, overlayItem, preview.x, preview.y)
        const syncDetail = {
          x: dragPreview.x ?? item.x,
          y: dragPreview.y ?? item.y,
          rotation: preview.rotation,
          scaleX: preview.scaleX,
          scaleY: preview.scaleY
        }
        cancelCanvasSync(item.id)
        window.dispatchEvent(new CustomEvent(`canvas-sync-${item.id}`, { detail: syncDetail }))
        dispatchCanvasLiveVisualBoundsChange([item.id])
        return
      }

      cancelCanvasSync(item.id)
      dispatchCanvasLiveVisualBoundsChange([item.id])
    },
    []
  )
  const handleAnnotationRectOverlayDragEnd = React.useCallback(
    (itemId: string, x: number, y: number, evt?: PointerEvent) => {
      if (!selectedSingleAnnotationItem || !selectedSingleAnnotationOverlayItem) {
        return
      }

      cancelCanvasSync(itemId)
      const updates = getCanvasAnnotationDragCommit(
        selectedSingleAnnotationItem,
        selectedSingleAnnotationOverlayItem,
        x,
        y
      )
      const shape = resolveCanvasAnnotationShape(selectedSingleAnnotationItem)

      if (shape === 'arrow' || shape === 'line' || shape === 'freedraw') {
        handleTransformEnd(itemId, updates)
        return
      }

      handleDragEnd(
        itemId,
        updates.x ?? selectedSingleAnnotationItem.x,
        updates.y ?? selectedSingleAnnotationItem.y,
        evt
      )
    },
    [
      handleDragEnd,
      handleTransformEnd,
      selectedSingleAnnotationItem,
      selectedSingleAnnotationOverlayItem
    ]
  )
  const handleCanvasContainerRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      if ('current' in canvasContainerRef) {
        canvasContainerRef.current = node
      }
      setCanvasContainerElement?.(node)
    },
    [canvasContainerRef, setCanvasContainerElement]
  )
  const openCanvasTextInlineEditor = React.useCallback(
    (textItem: CanvasTextItem) => {
      setSelectedIds(new Set())
      const fontSize = textItem.fontSize ?? 36
      const absW = Math.max(10, textItem.width * Math.abs(textItem.scaleX))
      const absH = Math.max(10, textItem.height * Math.abs(textItem.scaleY))
      const sy = textItem.scaleY

      setInlineTextEdit({
        id: textItem.id,
        x: textItem.x,
        y: textItem.y,
        w: absW,
        h: absH,
        text: textItem.text,
        isNew: false,
        fontSize: fontSize * Math.abs(sy),
        fontFamily: textItem.fontFamily,
        fontWeight: textItem.fontWeight,
        fill: textItem.fill
      })
    },
    [setInlineTextEdit, setSelectedIds]
  )
  // Crop source records are attached in the background after a confirm; the
  // fence below drops a read once the scene unmounts, the same item is cropped
  // again, or its source changes.
  const cropSourceMountedRef = React.useRef(true)
  const cropSourceReadTokenByIdRef = React.useRef(new Map<string, number>())
  const latestCanvasItemsForCropSourceRef = React.useRef<CanvasItem[]>(allCanvasItems)
  React.useEffect(() => {
    latestCanvasItemsForCropSourceRef.current = allCanvasItems
  }, [allCanvasItems])
  React.useEffect(() => {
    cropSourceMountedRef.current = true
    return () => {
      cropSourceMountedRef.current = false
    }
  }, [])
  const attachConfirmedCropSource = React.useCallback(
    async (item: CanvasImageItem, crop: NonNullable<CanvasImageItem['crop']>) => {
      if (typeof setItemsWithoutHistory !== 'function') return
      // The space the overlay measured the crop in; unknown means no record.
      const cropSpace = getCanvasCropOverlaySpace(item)
      if (!cropSpace) return
      const expected = {
        id: item.id,
        src: item.src,
        sourceWidth: item.sourceWidth,
        sourceHeight: item.sourceHeight,
        crop: { x: crop.x, y: crop.y, width: crop.width, height: crop.height }
      }
      const tokens = cropSourceReadTokenByIdRef.current
      const token = (tokens.get(item.id) ?? 0) + 1
      tokens.set(item.id, token)
      const registry = provenCropRegistry as CanvasProvenCropRegistry | undefined
      // The registry fill leaves this item to the read below.
      const endPending = registry?.beginPending(item.id)
      try {
        // The source size the record update writes when none was stored, and
        // the crop in that space (scaled when the overlay measured a thumbnail).
        let attestedSourceSize: { width: number; height: number } | null = null
        let attestedCrop: NonNullable<CanvasImageItem['crop']> | null = null
        const findLatest = () =>
          latestCanvasItemsForCropSourceRef.current.find(
            (candidate) => candidate.id === expected.id
          )
        const isCurrent = () => {
          if (!cropSourceMountedRef.current || tokens.get(expected.id) !== token) return false
          const latest = findLatest()
          if (!latest || latest.type !== 'image' || latest.src !== expected.src) return false
          if (
            latest.sourceWidth === expected.sourceWidth &&
            latest.sourceHeight === expected.sourceHeight
          ) {
            return true
          }
          return Boolean(
            attestedSourceSize &&
            expected.sourceWidth === undefined &&
            expected.sourceHeight === undefined &&
            latest.sourceWidth === attestedSourceSize.width &&
            latest.sourceHeight === attestedSourceSize.height
          )
        }
        // The confirmed crop is the one on the canvas: only its pixels may be
        // registered, and only then is the draw worth doing.
        const isShownCrop = () => {
          if (!isCurrent()) return false
          const latest = findLatest()
          if (latest?.type !== 'image') return false
          return (
            isSameCanvasCrop(latest.crop, expected.crop) ||
            Boolean(attestedCrop && isSameCanvasCrop(latest.crop, attestedCrop))
          )
        }
        const evidence = await readCanvasImageSourceEvidence(expected.src, isCurrent, {
          maxBytes: CANVAS_CROP_SOURCE_EVIDENCE_MAX_BYTES
        })
        if (!evidence || !isCurrent()) return
        // The same read measures the source: a crop drawn on a thumbnail (no
        // stored source size) is scaled into the source space; any other
        // mismatch between the overlay space and the bytes gets no record.
        const inSource = resolveCanvasCropInSourceSpace(item, expected.crop, cropSpace, evidence)
        if (!inSource) return
        const sourceCrop = inSource.crop
        const cropSource = createCropSourceRecord(evidence, 'confirm')
        if (!cropSource) return
        attestedSourceSize = { width: cropSource.width, height: cropSource.height }
        attestedCrop = sourceCrop
        // The record is a fact about these bytes and this crop, not an edit: it
        // goes to the present items and to every undo/redo snapshot that shows
        // the same crop on the same source, so neither an undo to a snapshot
        // taken before it landed nor an undo/redo during the read loses it.
        const attest = (candidate: CanvasItem): CanvasItem => {
          if (candidate.id !== expected.id || candidate.type !== 'image') return candidate
          if (
            candidate.src !== expected.src ||
            candidate.sourceWidth !== expected.sourceWidth ||
            candidate.sourceHeight !== expected.sourceHeight ||
            candidate.cropSource !== undefined ||
            !isSameCanvasCrop(candidate.crop, expected.crop)
          ) {
            return candidate
          }
          // Every display path must read the crop in the record's space.
          const attested: CanvasImageItem = {
            ...candidate,
            sourceWidth: candidate.sourceWidth ?? cropSource.width,
            sourceHeight: candidate.sourceHeight ?? cropSource.height,
            crop: { ...sourceCrop },
            cropSource
          }
          return hasVerifiableCrop(attested) ? attested : candidate
        }
        if (typeof attestCanvasItems === 'function') {
          attestCanvasItems(attest)
        } else {
          setItemsWithoutHistory((prev: CanvasItem[]) => {
            let changed = false
            const next = prev.map((candidate) => {
              const attested = attest(candidate)
              if (attested !== candidate) changed = true
              return attested
            })
            return changed ? next : prev
          })
        }
        // Keep the crop's pixels, drawn from the decode of the verified bytes, so
        // a drag start (synchronous, cannot hash) can carry only what is visible.
        if (!registry) return
        const provenItem: CanvasImageItem = {
          ...item,
          src: expected.src,
          sourceWidth: expected.sourceWidth ?? cropSource.width,
          sourceHeight: expected.sourceHeight ?? cropSource.height,
          crop: sourceCrop,
          cropSource
        }
        if (!hasVerifiableCrop(provenItem) || !isCanvasProvenCropDrawable(provenItem)) return
        // A newer confirm, an undo of this crop or an unmount throws the draw away.
        if (!isShownCrop()) return
        const png = await drawVerifiedCanvasImageCropPng(provenItem, evidence)
        if (!png || !isShownCrop()) return
        registry.register(provenItem, png.blob, png)
      } finally {
        endPending?.()
      }
    },
    [attestCanvasItems, provenCropRegistry, setItemsWithoutHistory]
  )
  const handleCropConfirm = React.useCallback(
    (item: CanvasImageItem, updates: Partial<CanvasImageItem>) => {
      lastClickedIdRef.current = item.id
      setSelectedIds(new Set([item.id]))
      // Dimensions alone cannot authenticate the coordinate system of a crop.
      // Keep the source and crop together rather than destructively flattening
      // against possibly backfilled source-size hints. A changed crop drops its
      // old record; the background read below attests the source again.
      const cropChanged = Object.prototype.hasOwnProperty.call(updates, 'crop')
      setItemsWithHistory((prev: CanvasItem[]) =>
        prev.map((i) => {
          if (i.id === item.id) {
            const merged = { ...i, ...updates } as CanvasImageItem
            if (!cropChanged || merged.cropSource === undefined) return merged
            const { cropSource: _replacedCropSource, ...withoutRecord } = merged
            return withoutRecord
          }
          // A sibling's full-image crop is removed only when its record proves it;
          // size hints never do.
          if (i.type === 'image' && isConfirmedIdentityCrop(i)) {
            const { crop: _identityCrop, cropSource: _identityCropSource, ...uncropped } = i
            return uncropped
          }
          return i
        })
      )
      setTool('select')
      setCroppingImageId(null)
      const confirmedCrop = updates.crop ?? item.crop
      if (confirmedCrop) {
        void attachConfirmedCropSource(item, confirmedCrop).catch(() => undefined)
      }
    },
    [
      attachConfirmedCropSource,
      lastClickedIdRef,
      setCroppingImageId,
      setItemsWithHistory,
      setSelectedIds,
      setTool
    ]
  )
  const handleCropCancel = React.useCallback(() => {
    setTool('select')
    setCroppingImageId(null)
  }, [setCroppingImageId, setTool])
  const handleExtractConfirm = React.useCallback(
    (item: CanvasImageItem, updates: Partial<CanvasImageItem>) => {
      if (!updates.crop) {
        return
      }

      setSelectedIds(new Set([item.id]))
      lastClickedIdRef.current = item.id
      void handleExtractImageRegion?.(item, updates.crop)
    },
    [handleExtractImageRegion, lastClickedIdRef, setSelectedIds]
  )
  const handleExtractCancel = React.useCallback(() => {
    setTool('select')
    setExtractingImageId?.(null)
  }, [setExtractingImageId, setTool])
  const shouldCaptureStageMarqueeSelection =
    tool === 'select' || tool === 'export-select' || tool === 'target-select'
  const isMarqueeCaptureRef = React.useRef(false)
  const isPointerGestureActiveRef = React.useRef(false)
  const pointerGestureMouseGuardRef = React.useRef<number | null>(null)
  const clearPointerGestureMouseGuard = React.useCallback(() => {
    if (pointerGestureMouseGuardRef.current != null) {
      window.clearTimeout(pointerGestureMouseGuardRef.current)
      pointerGestureMouseGuardRef.current = null
    }
    isPointerGestureActiveRef.current = false
  }, [])
  const beginPointerGestureMouseGuard = React.useCallback(() => {
    if (pointerGestureMouseGuardRef.current != null) {
      window.clearTimeout(pointerGestureMouseGuardRef.current)
      pointerGestureMouseGuardRef.current = null
    }
    isPointerGestureActiveRef.current = true
  }, [])
  const armPointerGestureMouseGuard = React.useCallback(() => {
    pointerGestureMouseGuardRef.current = window.setTimeout(() => {
      pointerGestureMouseGuardRef.current = null
      isPointerGestureActiveRef.current = false
    }, 0)
  }, [])
  React.useEffect(() => clearPointerGestureMouseGuard, [clearPointerGestureMouseGuard])
  const shouldIgnoreMouseCompatEvent = React.useCallback(
    (_event: React.MouseEvent<HTMLDivElement>) =>
      isPointerGestureActiveRef.current || pointerGestureMouseGuardRef.current != null,
    []
  )
  const isSupportedStagePointerEvent = React.useCallback(
    (event: PointerEvent) => event.pointerType !== 'touch',
    []
  )
  const handleStageSurfaceMouseDown = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (shouldIgnoreMouseCompatEvent(event)) {
        return
      }

      isMarqueeCaptureRef.current = shouldCaptureStageMarqueeSelection && event.button === 0
      handleStageMouseDown({
        evt: event.nativeEvent,
        type: event.type
      })
    },
    [handleStageMouseDown, shouldCaptureStageMarqueeSelection, shouldIgnoreMouseCompatEvent]
  )
  const handleStageSurfaceMouseMove = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (shouldIgnoreMouseCompatEvent(event)) {
        return
      }

      handleStageMouseMove({
        evt: event.nativeEvent,
        type: event.type
      })
    },
    [handleStageMouseMove, shouldIgnoreMouseCompatEvent]
  )
  const handleStageSurfaceMouseUp = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (shouldIgnoreMouseCompatEvent(event)) {
        return
      }

      if (event.type === 'mouseleave' && (event.buttons >= 1 || isMarqueeCaptureRef.current)) {
        return
      }

      handleStageMouseUp({
        evt: event.nativeEvent,
        type: event.type
      })
      isMarqueeCaptureRef.current = false
    },
    [handleStageMouseUp, shouldIgnoreMouseCompatEvent]
  )
  const liveSelectionOverlayGroups = useLiveSelectionOverlayGroups({
    canvasContainerRef,
    selectionOverlayGroups,
    stagePos,
    stageRef,
    stageScale
  })
  const sceneOverlayHasContent = liveSelectionOverlayGroups.length > 0 || drawingState != null
  React.useLayoutEffect(() => {
    sceneOverlayCommittedViewportRef.current = { x: stagePos.x, y: stagePos.y, scale: stageScale }
    sceneOverlayHasContentRef.current = sceneOverlayHasContent
    syncSceneOverlayFollowerTransform()
  }, [
    sceneOverlayHasContent,
    stagePos.x,
    stagePos.y,
    stageScale,
    syncSceneOverlayFollowerTransform
  ])
  const isHandToolCaptureRef = React.useRef(false)
  React.useEffect(() => {
    const container = canvasContainerRef.current
    if (!container || !handleStageWheel) {
      return
    }

    const handleNativeWheelCapture = (event: WheelEvent) => {
      activateCanvas()
      handleStageWheel({
        evt: event,
        type: event.type
      })
    }

    container.addEventListener('wheel', handleNativeWheelCapture, {
      capture: true,
      passive: false
    })

    return () => {
      container.removeEventListener('wheel', handleNativeWheelCapture, true)
    }
  }, [activateCanvas, canvasContainerRef, handleStageWheel])
  const isStageEventLayerTarget = React.useCallback((target: EventTarget | null) => {
    if (!(target instanceof Element)) {
      return false
    }

    return Boolean(target.closest('[data-project-canvas-stage-event-layer="dom"]'))
  }, [])
  const getStageMarqueeFallbackBlockReason = React.useCallback(
    (target: EventTarget | null) => {
      if (!(target instanceof Element)) {
        return 'non-element'
      }

      if (isStageEventLayerTarget(target)) {
        return 'stage-event-layer'
      }

      return (
        STAGE_MARQUEE_FALLBACK_BLOCKING_SELECTORS.find((selector) =>
          Boolean(target.closest(selector))
        ) ?? null
      )
    },
    [isStageEventLayerTarget]
  )
  const isStageMarqueeFallbackTarget = React.useCallback(
    (target: EventTarget | null) => getStageMarqueeFallbackBlockReason(target) == null,
    [getStageMarqueeFallbackBlockReason]
  )
  const handleStageRootMouseDownCapture = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (shouldIgnoreMouseCompatEvent(event)) {
        return
      }

      if (
        event.target instanceof Element &&
        event.target.closest(PROJECT_CANVAS_INLINE_TEXT_EDITOR_SELECTOR)
      ) {
        return
      }

      activateCanvas()

      const isStageLayerTarget = isStageEventLayerTarget(event.target)
      const shouldCaptureMarqueeFromRootFallback =
        shouldCaptureStageMarqueeSelection &&
        event.button === 0 &&
        !isStageLayerTarget &&
        isStageMarqueeFallbackTarget(event.target)

      if (shouldCaptureMarqueeFromRootFallback) {
        event.preventDefault()
        event.stopPropagation()
        isMarqueeCaptureRef.current = true
        handleStageMouseDown({
          evt: event.nativeEvent,
          type: event.type
        })
        return
      }

      if (event.button === 0 && !isStageLayerTarget) {
        isMarqueeCaptureRef.current = false
      }
      const shouldCaptureHandToolPan = tool === 'hand' && event.button === 0 && !isStageLayerTarget
      if (shouldCaptureHandToolPan) {
        event.preventDefault()
        event.stopPropagation()
        isHandToolCaptureRef.current = true
        handleStageMouseDown({
          evt: event.nativeEvent,
          type: event.type
        })
        return
      }

      if (event.button !== 1 || isStageLayerTarget) {
        return
      }

      handleStageMouseDown({
        evt: event.nativeEvent,
        type: event.type
      })
    },
    [
      activateCanvas,
      handleStageMouseDown,
      isStageEventLayerTarget,
      isStageMarqueeFallbackTarget,
      shouldIgnoreMouseCompatEvent,
      shouldCaptureStageMarqueeSelection,
      tool
    ]
  )
  const handleStageRootMouseMoveCapture = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (shouldIgnoreMouseCompatEvent(event)) {
        return
      }

      if (isHandToolCaptureRef.current) {
        event.preventDefault()
        event.stopPropagation()
        handleStageMouseMove({
          evt: event.nativeEvent,
          type: event.type
        })
        return
      }

      if (isMarqueeCaptureRef.current && !isStageEventLayerTarget(event.target)) {
        event.preventDefault()
        event.stopPropagation()
        handleStageMouseMove({
          evt: event.nativeEvent,
          type: event.type
        })
        return
      }

      if (!isMiddleMouseRef.current || isStageEventLayerTarget(event.target)) {
        return
      }

      handleStageMouseMove({
        evt: event.nativeEvent,
        type: event.type
      })
    },
    [handleStageMouseMove, isMiddleMouseRef, isStageEventLayerTarget, shouldIgnoreMouseCompatEvent]
  )
  const handleStageRootMouseUpCapture = React.useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (shouldIgnoreMouseCompatEvent(event)) {
        return
      }

      if (isHandToolCaptureRef.current) {
        event.preventDefault()
        event.stopPropagation()
        isHandToolCaptureRef.current = false
        handleStageMouseUp({
          evt: event.nativeEvent,
          type: event.type
        })
        return
      }

      if (isMarqueeCaptureRef.current && !isStageEventLayerTarget(event.target)) {
        event.preventDefault()
        event.stopPropagation()
        handleStageMouseUp({
          evt: event.nativeEvent,
          type: event.type
        })
        isMarqueeCaptureRef.current = false
        return
      }

      if (!isMiddleMouseRef.current || isStageEventLayerTarget(event.target)) {
        return
      }

      handleStageMouseUp({
        evt: event.nativeEvent,
        type: event.type
      })
    },
    [handleStageMouseUp, isMiddleMouseRef, isStageEventLayerTarget, shouldIgnoreMouseCompatEvent]
  )
  React.useEffect(() => {
    const describeTarget = (target: EventTarget | null) => {
      if (!(target instanceof Element)) {
        return null
      }

      return (
        target.getAttribute('data-project-canvas-stage-event-layer') ||
        target.getAttribute('data-project-canvas-scene-overlay') ||
        target.getAttribute('data-project-canvas-proxy-layer') ||
        target.getAttribute('data-testid') ||
        target.getAttribute('aria-label') ||
        target.className ||
        target.tagName
      )
    }
    const pushPointerBridgeTrace = (
      phase: string,
      nativeEvent: PointerEvent,
      extra?: Record<string, unknown>
    ) => {
      const traceWindow = window as Window & {
        __canvasStagePointerBridgeTrace?: Array<Record<string, unknown>>
      }
      if (!traceWindow.__canvasStagePointerBridgeTrace) {
        traceWindow.__canvasStagePointerBridgeTrace = []
      }

      traceWindow.__canvasStagePointerBridgeTrace.push({
        phase,
        type: nativeEvent.type,
        button: nativeEvent.button,
        buttons: nativeEvent.buttons,
        pointerType: nativeEvent.pointerType,
        target: describeTarget(nativeEvent.target),
        ...extra
      })
      if (traceWindow.__canvasStagePointerBridgeTrace.length > 80) {
        traceWindow.__canvasStagePointerBridgeTrace.shift()
      }
    }
    const handleNativePointerDownCapture = (nativeEvent: PointerEvent) => {
      if (!isSupportedStagePointerEvent(nativeEvent)) {
        pushPointerBridgeTrace('pointer-down-unsupported', nativeEvent)
        return
      }

      const container = canvasContainerRef.current
      if (
        !container ||
        !(nativeEvent.target instanceof Node) ||
        !container.contains(nativeEvent.target)
      ) {
        pushPointerBridgeTrace('pointer-down-outside-container', nativeEvent)
        return
      }

      const isStageLayerTarget = isStageEventLayerTarget(nativeEvent.target)
      const shouldCaptureMarqueeFromRootFallback =
        shouldCaptureStageMarqueeSelection &&
        nativeEvent.button === 0 &&
        !isStageLayerTarget &&
        isStageMarqueeFallbackTarget(nativeEvent.target)
      const shouldCaptureStageSurfaceGesture = isStageLayerTarget
      const shouldCaptureHandToolPan = tool === 'hand' && nativeEvent.button === 0
      const shouldCaptureMiddleMousePan = nativeEvent.button === 1

      if (
        !shouldCaptureStageSurfaceGesture &&
        !shouldCaptureMarqueeFromRootFallback &&
        !shouldCaptureHandToolPan &&
        !shouldCaptureMiddleMousePan
      ) {
        pushPointerBridgeTrace('pointer-down-skip', nativeEvent, {
          isStageLayerTarget,
          marqueeFallbackBlockReason: getStageMarqueeFallbackBlockReason(nativeEvent.target),
          shouldCaptureMarqueeFromRootFallback,
          shouldCaptureStageSurfaceGesture,
          shouldCaptureHandToolPan,
          shouldCaptureMiddleMousePan
        })
        return
      }

      beginPointerGestureMouseGuard()
      activateCanvas()
      pushPointerBridgeTrace('pointer-down-capture', nativeEvent, {
        isStageLayerTarget,
        marqueeFallbackBlockReason: getStageMarqueeFallbackBlockReason(nativeEvent.target),
        shouldCaptureMarqueeFromRootFallback,
        shouldCaptureStageSurfaceGesture,
        shouldCaptureHandToolPan,
        shouldCaptureMiddleMousePan
      })

      if (shouldCaptureStageSurfaceGesture) {
        isMarqueeCaptureRef.current = shouldCaptureStageMarqueeSelection && nativeEvent.button === 0
        handleStageMouseDown({
          evt: nativeEvent,
          type: nativeEvent.type
        })
        return
      }

      if (shouldCaptureMarqueeFromRootFallback) {
        nativeEvent.preventDefault()
        isMarqueeCaptureRef.current = true
        handleStageMouseDown({
          evt: nativeEvent,
          type: nativeEvent.type
        })
        return
      }

      if (nativeEvent.button === 0 && !isStageLayerTarget) {
        isMarqueeCaptureRef.current = false
      }

      if (shouldCaptureHandToolPan && !isStageLayerTarget) {
        isHandToolCaptureRef.current = true
        handleStageMouseDown({
          evt: nativeEvent,
          type: nativeEvent.type
        })
        return
      }

      if (shouldCaptureMiddleMousePan && !isStageLayerTarget) {
        handleStageMouseDown({
          evt: nativeEvent,
          type: nativeEvent.type
        })
      }
    }

    const handleNativePointerMoveCapture = (nativeEvent: PointerEvent) => {
      if (!isSupportedStagePointerEvent(nativeEvent)) {
        return
      }

      if (
        !isPointerGestureActiveRef.current &&
        !isHandToolCaptureRef.current &&
        !isMarqueeCaptureRef.current &&
        !isMiddleMouseRef.current
      ) {
        return
      }

      pushPointerBridgeTrace('pointer-move-forward', nativeEvent, {
        isPointerGestureActive: isPointerGestureActiveRef.current,
        isHandToolCapture: isHandToolCaptureRef.current,
        isMarqueeCapture: isMarqueeCaptureRef.current,
        isMiddleMouse: isMiddleMouseRef.current
      })
      // The interaction hook also has a window-level pointermove fallback. Mark
      // this event before forwarding so that fallback listener does not apply
      // the same delta a second time.
      ;(nativeEvent as PointerEvent & { [CANVAS_POINTER_BRIDGE_HANDLED_KEY]?: boolean })[
        CANVAS_POINTER_BRIDGE_HANDLED_KEY
      ] = true
      handleStageMouseMove({
        evt: nativeEvent,
        type: nativeEvent.type
      })
    }

    const handleNativePointerUpCapture = (nativeEvent: PointerEvent) => {
      if (!isSupportedStagePointerEvent(nativeEvent)) {
        armPointerGestureMouseGuard()
        return
      }

      const hadActiveGesture =
        isPointerGestureActiveRef.current ||
        isHandToolCaptureRef.current ||
        isMarqueeCaptureRef.current ||
        isMiddleMouseRef.current

      if (!hadActiveGesture) {
        pushPointerBridgeTrace('pointer-up-no-active-gesture', nativeEvent)
        armPointerGestureMouseGuard()
        return
      }

      pushPointerBridgeTrace('pointer-up-forward', nativeEvent, {
        isPointerGestureActive: isPointerGestureActiveRef.current,
        isHandToolCapture: isHandToolCaptureRef.current,
        isMarqueeCapture: isMarqueeCaptureRef.current,
        isMiddleMouse: isMiddleMouseRef.current
      })
      const wasHandToolCapture = isHandToolCaptureRef.current
      const wasMarqueeCapture = isMarqueeCaptureRef.current
      if (wasHandToolCapture) {
        isHandToolCaptureRef.current = false
      }
      if (wasMarqueeCapture) {
        isMarqueeCaptureRef.current = false
      }

      // The interaction hook installs a window-level pointer-up fallback for
      // browsers without the capture bridge. Mark this event before forwarding
      // so that fallback can tear down without committing the same gesture a
      // second time.
      ;(nativeEvent as PointerEvent & { [CANVAS_POINTER_BRIDGE_HANDLED_KEY]?: boolean })[
        CANVAS_POINTER_BRIDGE_HANDLED_KEY
      ] = true
      handleStageMouseUp({
        evt: nativeEvent,
        type: nativeEvent.type
      })
      armPointerGestureMouseGuard()
    }

    window.addEventListener('pointerdown', handleNativePointerDownCapture, true)
    window.addEventListener('pointermove', handleNativePointerMoveCapture, true)
    window.addEventListener('pointerup', handleNativePointerUpCapture, true)
    window.addEventListener('pointercancel', handleNativePointerUpCapture, true)

    return () => {
      window.removeEventListener('pointerdown', handleNativePointerDownCapture, true)
      window.removeEventListener('pointermove', handleNativePointerMoveCapture, true)
      window.removeEventListener('pointerup', handleNativePointerUpCapture, true)
      window.removeEventListener('pointercancel', handleNativePointerUpCapture, true)
    }
  }, [
    activateCanvas,
    armPointerGestureMouseGuard,
    beginPointerGestureMouseGuard,
    canvasContainerRef,
    handleStageMouseDown,
    handleStageMouseMove,
    handleStageMouseUp,
    isMiddleMouseRef,
    isStageEventLayerTarget,
    getStageMarqueeFallbackBlockReason,
    isStageMarqueeFallbackTarget,
    isSupportedStagePointerEvent,
    shouldCaptureStageMarqueeSelection,
    tool
  ])
  React.useEffect(() => {
    const forwardWindowMarqueeMouseMove = (nativeEvent: MouseEvent) => {
      if (!isMarqueeCaptureRef.current) {
        return
      }

      const container = canvasContainerRef.current
      if (
        container &&
        nativeEvent.target instanceof Node &&
        container.contains(nativeEvent.target)
      ) {
        return
      }

      handleStageMouseMove({
        evt: nativeEvent,
        type: nativeEvent.type
      })
    }

    const forwardWindowMarqueeMouseUp = (nativeEvent: MouseEvent) => {
      if (!isMarqueeCaptureRef.current) {
        return
      }

      const container = canvasContainerRef.current
      if (
        container &&
        nativeEvent.target instanceof Node &&
        container.contains(nativeEvent.target)
      ) {
        return
      }

      isMarqueeCaptureRef.current = false
      handleStageMouseUp({
        evt: nativeEvent,
        type: nativeEvent.type
      })
    }

    window.addEventListener('mousemove', forwardWindowMarqueeMouseMove, true)
    window.addEventListener('mouseup', forwardWindowMarqueeMouseUp, true)

    return () => {
      window.removeEventListener('mousemove', forwardWindowMarqueeMouseMove, true)
      window.removeEventListener('mouseup', forwardWindowMarqueeMouseUp, true)
    }
  }, [canvasContainerRef, handleStageMouseMove, handleStageMouseUp])
  const proxyLayerCandidateItems = React.useMemo(() => {
    const candidates: CanvasItem[] = []

    for (const item of visibleItems) {
      if (activeRegionSelectionImageItem?.id === item.id) {
        continue
      }

      const renderableMediaItem = renderableMediaItemMap.get(item.id)

      if (item.type === 'image') {
        if (
          renderableMediaItem?.interactionProxy === 'canvas-image-node' &&
          placeholderProxyImageIdSet.has(item.id)
        ) {
          candidates.push(item)
        }
        continue
      }

      if (item.type === 'text' || item.type === 'file' || item.type === 'annotation') {
        candidates.push(item)
        continue
      }

      if (
        renderableMediaItem?.interactionProxy === 'canvas-placeholder' &&
        renderableMediaItem.kind !== 'video'
      ) {
        candidates.push(item)
      }
    }

    return candidates
  }, [
    activeRegionSelectionImageItem?.id,
    placeholderProxyImageIdSet,
    renderableMediaItemMap,
    visibleItems
  ])
  // Hit proxies skip renders through their memo comparator (a gesture end, a selection or tool
  // change that does not touch their own props), so a callback passed to them can outlive the
  // render that created it. Every proxy callback goes through a stable handler that calls the
  // latest committed one: a proxy can never act on an old selection, tool or item list.
  const handleProxySelectItem = useStableEventHandler(selectItem)
  const handleProxyContextMenu = useStableEventHandler(
    (event: MouseEvent | PointerEvent, item: CanvasItem) => handleImageContextMenu?.(event, item)
  )
  const handleProxyDragStart = useStableEventHandler(handlePlaceholderDragStart)
  const handleProxyDragEnd = useStableEventHandler(handlePlaceholderDragEnd)
  const handleProxyTransformEnd = useStableEventHandler(
    (itemId: string, attrs: Partial<CanvasItem>) => handleTransformEnd?.(itemId, attrs)
  )
  const handleProxyImagePreviewChange = useStableEventHandler(
    (itemId: string, preview: ProjectCanvasImagePreview | null) => {
      // Only the select tool drags images. A proxy rendered under the select tool can keep this
      // handler after a tool change, so check the latest tool here; a clear (null) always goes
      // through.
      if (preview && tool !== 'select') {
        return
      }
      syncWebGLImagePreview(itemId, preview)
    }
  )
  const handleProxyOpenTextEditor = useStableEventHandler(openCanvasTextInlineEditor)
  const handleProxyOpenFileDialog = useStableEventHandler((itemId: string) =>
    handleOpenFileDialog?.(itemId)
  )
  const handleProxyOpenModel3DViewer = useStableEventHandler((itemId: string) =>
    handleOpenModel3DViewer?.(itemId)
  )
  const handleProxyAnnotationPreviewChange = useStableEventHandler(
    handleAnnotationPlaceholderPreviewChange
  )
  const handleProxyAnnotationDragEnd = useStableEventHandler(handleAnnotationPlaceholderDragEnd)
  const handleProxyAnnotationHoverChange = useStableEventHandler(
    (annoItem: CanvasAnnotationItem, isHovering: boolean) => {
      setActiveOcrHover(
        isHovering && annoItem.ocrBundleId && annoItem.ocrBoxId
          ? {
              bundleId: annoItem.ocrBundleId,
              bboxIds: [annoItem.ocrBoxId],
              cellIds: annoItem.ocrCellIds || []
            }
          : null
      )
    }
  )
  const handleProxyAnnotationDoubleClick = useStableEventHandler(
    (annoItem: CanvasAnnotationItem) => {
      setSelectedIds(new Set())
      if (annoItem.shape === 'text-anno') {
        const absW = Math.max(10, (annoItem.width || 150) * Math.abs(annoItem.scaleX))
        const absH = Math.max(10, (annoItem.height || 40) * Math.abs(annoItem.scaleY))
        const sy = annoItem.scaleY
        setInlineTextEdit({
          id: annoItem.id,
          x: annoItem.x,
          y: annoItem.y,
          w: absW,
          h: absH,
          text: annoItem.text || '',
          isNew: false,
          fontSize: (annoItem.fontSize || 36) * Math.abs(sy),
          attachedToId: (annoItem as AttachedCaptionAnnotation).attachedToId,
          attachmentPlacement: (annoItem as AttachedCaptionAnnotation).attachmentPlacement
        })
      } else {
        setLabelDialogItemId(annoItem.id)
        setLabelDialogText(annoItem.label)
        setLabelDialogOpen(true)
      }
    }
  )
  const proxyLayerElements = React.useMemo(() => {
    return proxyLayerCandidateItems.map((item: CanvasItem) => {
      const isSelected = selectedIds.has(item.id) && tool === 'select'
      const renderableMediaItem = renderableMediaItemMap.get(item.id)

      if (renderableMediaItem?.interactionProxy === 'canvas-image-node') {
        if (item.type === 'image' && !placeholderProxyImageIdSet.has(item.id)) {
          return null
        }

        if (item.type === 'image') {
          const imageItem = item as CanvasImageItem
          const imageRuntimeRoute = getImageRuntimeRoute(imageItem)
          const imageFallbackReason = imageFallbackReasonById.get(item.id)
          const canRenderImagePreview =
            Boolean(imageItem.image) || (tool === 'select' && !!imageItem.src)
          const imageProxyVisualVariant =
            animatedGifImageIdSet.has(item.id) ||
            imageRuntimeRoute === 'webgl-primary' ||
            (canvas2DVisualOwnerImageIdSet.has(item.id) && !isSelected) ||
            (!canRenderImagePreview && imageFallbackReason === 'unloaded')
              ? 'transparent'
              : 'image-fallback'
          return (
            <CanvasItemPlaceholder
              key={item.id}
              canvasContainerRef={canvasContainerRef}
              item={imageItem}
              isSelected={isSelected}
              isDraggable={tool === 'select' && !(item as CanvasImageItem).locked}
              allowPointerPassthrough={tool === 'hand'}
              renderMode="dom-placeholder-proxy"
              visualVariant={imageProxyVisualVariant}
              stagePos={stagePos}
              stageScale={stageScale}
              stagePosRef={proxyStagePosRef}
              stageScaleRef={proxyStageScaleRef}
              onPreviewChange={tool === 'select' ? handleProxyImagePreviewChange : undefined}
              onDragStart={handleProxyDragStart}
              onSelect={(additiveSelection) => {
                handleProxySelectItem(item.id, false, Boolean(additiveSelection))
              }}
              onDragEnd={handleProxyDragEnd}
              onTransformEnd={handleProxyTransformEnd as any}
              onContextMenu={(event) => handleProxyContextMenu(event as any, item)}
            />
          )
        }
      }
      if (item.type === 'text') {
        const textItem = item as CanvasTextItem
        const useDomRectOverlay = selectedSingleTextItem?.id === textItem.id
        return (
          <CanvasItemPlaceholder
            key={item.id}
            canvasContainerRef={canvasContainerRef}
            item={textItem}
            isSelected={false}
            isDraggable={tool === 'select' && !textItem.locked && !useDomRectOverlay}
            allowPointerPassthrough={tool === 'hand'}
            renderMode="dom-text-proxy"
            stagePos={stagePos}
            stageScale={stageScale}
            stagePosRef={proxyStagePosRef}
            stageScaleRef={proxyStageScaleRef}
            onDragStart={handleProxyDragStart}
            onSelect={(additiveSelection?: boolean) => {
              handleProxySelectItem(item.id, false, Boolean(additiveSelection))
            }}
            onDragEnd={handleProxyDragEnd}
            onTransformEnd={handleProxyTransformEnd}
            onContextMenu={(event) => handleProxyContextMenu(event as any, item)}
            onDoubleClick={() => handleProxyOpenTextEditor(textItem)}
          />
        )
      }
      if (item.type === 'file') {
        const fileItem = item as CanvasFileItem
        const useDomRectOverlay = selectedSingleFileItem?.id === fileItem.id
        return (
          <CanvasItemPlaceholder
            key={item.id}
            canvasContainerRef={canvasContainerRef}
            item={fileItem}
            isSelected={false}
            isDraggable={tool === 'select' && !fileItem.locked && !useDomRectOverlay}
            allowPointerPassthrough={tool === 'hand'}
            renderMode="dom-file-proxy"
            stagePos={stagePos}
            stageScale={stageScale}
            onDragStart={handleProxyDragStart}
            onSelect={(additiveSelection) => {
              handleProxySelectItem(item.id, false, Boolean(additiveSelection))
            }}
            onDragEnd={handleProxyDragEnd}
            onTransformEnd={handleProxyTransformEnd as any}
            onDoubleClick={() => handleProxyOpenFileDialog(fileItem.id)}
            onContextMenu={(event) => handleProxyContextMenu(event as any, item)}
          />
        )
      }
      if (item.type === 'annotation') {
        const annoItem = item as CanvasAnnotationItem
        const attachedCaption = annoItem as AttachedCaptionAnnotation
        const hasAttachedParent = Boolean(
          attachedCaption.attachedToId && itemIdSet.has(attachedCaption.attachedToId)
        )
        const useDomRectOverlay = selectedSingleAnnotationItem?.id === annoItem.id
        const proxyRect = getCanvasAnnotationInteractionOverlayItem(annoItem)
        return (
          <CanvasItemPlaceholder
            key={item.id}
            canvasContainerRef={canvasContainerRef}
            item={annoItem}
            isSelected={isSelected && !useDomRectOverlay}
            isDraggable={
              tool === 'select' && !annoItem.locked && !hasAttachedParent && !useDomRectOverlay
            }
            allowPointerPassthrough={tool === 'hand'}
            renderMode="dom-annotation-proxy"
            proxyRect={proxyRect}
            stagePos={stagePos}
            stageScale={stageScale}
            stagePosRef={proxyStagePosRef}
            stageScaleRef={proxyStageScaleRef}
            onDragStart={handleProxyDragStart}
            onRectPreviewChange={(_itemId, preview) => {
              handleProxyAnnotationPreviewChange(annoItem, proxyRect, preview)
            }}
            onSelect={(additiveSelection) => {
              handleProxySelectItem(item.id, true, Boolean(additiveSelection))
            }}
            onDragEnd={(itemId, x, y, evt) => {
              handleProxyAnnotationDragEnd(annoItem, proxyRect, itemId, x, y, evt)
            }}
            onTransformEnd={handleProxyTransformEnd}
            onContextMenu={(event) => handleProxyContextMenu(event as any, item)}
            onHoverChange={
              annoItem.ocrBundleId && annoItem.ocrBoxId
                ? (isHovering) => handleProxyAnnotationHoverChange(annoItem, isHovering)
                : undefined
            }
            onDoubleClick={() => handleProxyAnnotationDoubleClick(annoItem)}
          />
        )
      }
      if (renderableMediaItem?.interactionProxy === 'canvas-placeholder') {
        if (renderableMediaItem.kind === 'video') {
          return null
        }

        const useDomRectOverlay = selectedSinglePlaceholderItem?.id === item.id
        return (
          <CanvasItemPlaceholder
            key={item.id}
            canvasContainerRef={canvasContainerRef}
            item={renderableMediaItem.item}
            isSelected={isSelected && !useDomRectOverlay}
            isDraggable={
              tool === 'select' && !renderableMediaItem.item.locked && !useDomRectOverlay
            }
            allowPointerPassthrough={tool === 'hand'}
            renderMode="dom-model3d-proxy"
            stagePos={stagePos}
            stageScale={stageScale}
            stagePosRef={proxyStagePosRef}
            stageScaleRef={proxyStageScaleRef}
            onDragStart={handleProxyDragStart}
            onSelect={(additiveSelection) => {
              handleProxySelectItem(item.id, false, Boolean(additiveSelection))
            }}
            onDragEnd={handleProxyDragEnd}
            onDoubleClick={
              renderableMediaItem.kind === 'model3d'
                ? () => handleProxyOpenModel3DViewer(item.id)
                : undefined
            }
            onTransformEnd={handleProxyTransformEnd}
            onContextMenu={(event) => handleProxyContextMenu(event as any, item)}
          />
        )
      }

      return null
    })
  }, [
    animatedGifImageIdSet,
    canvasContainerRef,
    getImageRuntimeRoute,
    handleProxyAnnotationDoubleClick,
    handleProxyAnnotationDragEnd,
    handleProxyAnnotationHoverChange,
    handleProxyAnnotationPreviewChange,
    handleProxyContextMenu,
    handleProxyDragEnd,
    handleProxyDragStart,
    handleProxyImagePreviewChange,
    handleProxyOpenFileDialog,
    handleProxyOpenModel3DViewer,
    handleProxyOpenTextEditor,
    handleProxySelectItem,
    handleProxyTransformEnd,
    imageFallbackReasonById,
    canvas2DVisualOwnerImageIdSet,
    itemIdSet,
    renderableMediaItemMap,
    selectedIds,
    placeholderProxyImageIdSet,
    proxyLayerCandidateItems,
    selectedSingleAnnotationItem?.id,
    selectedSingleFileItem?.id,
    selectedSinglePlaceholderItem?.id,
    selectedSingleTextItem?.id,
    stagePos,
    proxyStagePosRef,
    stageScale,
    proxyStageScaleRef,
    tool
  ])
  const hasProxyLayerElements = proxyLayerElements.some(Boolean)

  return (
    <Box
      ref={handleCanvasContainerRef}
      tabIndex={0}
      data-testid="project-canvas-stage-root"
      data-project-canvas-drop-surface="true"
      data-stage-scale={stageScale}
      data-stage-pos-x={stagePos.x}
      data-stage-pos-y={stagePos.y}
      data-project-canvas-react-commit-count={renderCommitCountRef.current}
      data-project-canvas-total-item-count={totalCanvasItemCount}
      data-project-canvas-total-image-item-count={totalCanvasImageItemCount}
      data-project-canvas-visible-item-count={visibleItems.length}
      data-project-canvas-visible-image-item-count={renderSurfaceSummary.imageItems}
      data-project-canvas-image-interaction-overlay-count={interactiveImageOverlayItems.length}
      data-project-canvas-proxy-layer-candidate-count={proxyLayerCandidateItems.length}
      data-project-canvas-placeholder-image-proxy-count={placeholderProxyImageItems.length}
      data-project-canvas-dense-webgl-image-proxy-mode={String(shouldUseDenseWebglImageProxyBudget)}
      data-project-canvas-metrics-snapshot={metricsSnapshotText}
      data-project-canvas-thumbnail-cache-count={thumbnailCacheMetrics.thumbnailCount}
      data-project-canvas-thumbnail-cache-hit-count={thumbnailCacheMetrics.cacheHitCount}
      data-project-canvas-thumbnail-cache-generated-count={thumbnailCacheMetrics.generatedCount}
      data-project-canvas-thumbnail-cache-stale-count={thumbnailCacheMetrics.staleCount}
      data-project-canvas-render-surface-summary={JSON.stringify(renderSurfaceSummary)}
      data-project-canvas-webgl-primary-image-count={renderSurfaceSummary.webglImageItems}
      data-project-canvas-high-res-dom-image-count={highResolutionDomImagePreviewItems.length}
      data-project-canvas-canvas2d-fallback-image-count={canvas2DFallbackImageItems.length}
      data-project-canvas-canvas2d-resolved-image-count={canvas2DResolvedImageIds.size}
      data-project-canvas-canvas2d-failed-image-count={canvas2DFailedImageIds.size}
      data-project-canvas-new-result-hint-count={newResultHintItems.length}
      data-project-canvas-budget-downgraded-image-count={
        renderSurfaceSummary.budgetDowngradedImageItems
      }
      data-project-canvas-fallback-image-count={renderSurfaceSummary.fallbackImageItems}
      data-project-canvas-crop-excluded-image-count={renderSurfaceSummary.cropExcludedImageItems}
      data-project-canvas-tool={tool}
      data-project-canvas-cropping-image-id={cropTargetId || ''}
      data-project-canvas-active-crop-image-id={activeRegionSelectionImageItem?.id || ''}
      data-project-canvas-webgl-initialized={String(Boolean(webglMetrics?.isInitialized))}
      data-project-canvas-webgl-loaded-image-count={webglMetrics?.loadedImageCount ?? 0}
      data-project-canvas-webgl-failed-image-count={webglMetrics?.failedImageCount ?? 0}
      data-project-canvas-unloaded-fallback-image-count={fallbackImageSummary.unloadedImageItems}
      data-project-canvas-failed-fallback-image-count={fallbackImageSummary.failedImageItems}
      data-project-canvas-unsupported-fallback-image-count={
        fallbackImageSummary.unsupportedImageItems
      }
      data-project-canvas-webgl-unavailable-fallback-image-count={
        fallbackImageSummary.webglUnavailableImageItems
      }
      data-project-canvas-generated-cooldown-fallback-image-count={
        fallbackImageSummary.generatedCooldownImageItems
      }
      data-project-canvas-webgl-pending-image-count={webglMetrics?.pendingImageCount ?? 0}
      data-project-canvas-webgl-sprite-count={webglMetrics?.spriteCount ?? 0}
      data-project-canvas-webgl-resident-image-count={webglResidentImageCount}
      data-project-canvas-webgl-resident-candidate-image-count={
        webglMetrics?.residentCandidateImageCount ?? 0
      }
      data-project-canvas-webgl-viewport-culled-image-count={
        webglMetrics?.viewportCulledImageCount ?? 0
      }
      data-project-canvas-webgl-sprite-reconcile-pass-count={
        webglMetrics?.spriteReconcilePassCount ?? 0
      }
      data-project-canvas-webgl-last-sprite-reconcile-duration-ms={
        webglMetrics?.lastSpriteReconcileDurationMs != null
          ? String(webglMetrics.lastSpriteReconcileDurationMs)
          : ''
      }
      data-project-canvas-webgl-last-sprite-reconcile-candidate-count={
        webglMetrics?.lastSpriteReconcileCandidateCount ?? 0
      }
      data-project-canvas-webgl-last-sprite-reconcile-target-count={
        webglMetrics?.lastSpriteReconcileTargetCount ?? 0
      }
      data-project-canvas-webgl-last-sprite-reconcile-created-count={
        webglMetrics?.lastSpriteReconcileCreatedCount ?? 0
      }
      data-project-canvas-webgl-last-sprite-reconcile-reused-count={
        webglMetrics?.lastSpriteReconcileReusedCount ?? 0
      }
      data-project-canvas-webgl-last-sprite-reconcile-removed-count={
        webglMetrics?.lastSpriteReconcileRemovedCount ?? 0
      }
      data-project-canvas-webgl-last-sprite-reconcile-deferred-count={
        webglMetrics?.lastSpriteReconcileDeferredCount ?? 0
      }
      data-project-canvas-webgl-using-preview-image-count={
        webglMetrics?.usingPreviewImageCount ?? 0
      }
      data-project-canvas-webgl-using-source-image-count={webglMetrics?.usingSourceImageCount ?? 0}
      data-project-canvas-webgl-thumbnail-preview-image-count={
        webglMetrics?.thumbnailPreviewImageCount ?? 0
      }
      data-project-canvas-webgl-placeholder-image-count={webglMetrics?.placeholderImageCount ?? 0}
      data-project-canvas-webgl-source-upgrade-suppressed-image-count={
        webglMetrics?.sourceUpgradeSuppressedImageCount ?? 0
      }
      data-project-canvas-webgl-source-upgradeable-preview-image-count={
        webglMetrics?.sourceUpgradeablePreviewImageCount ?? 0
      }
      data-project-canvas-webgl-source-upgrade-pending-image-count={
        webglMetrics?.sourceUpgradePendingImageCount ?? 0
      }
      data-project-canvas-webgl-source-upgrade-failed-image-count={
        webglMetrics?.sourceUpgradeFailedImageCount ?? 0
      }
      data-project-canvas-webgl-missing-image-count={webglMetrics?.missingImageCount ?? 0}
      data-project-canvas-webgl-resident-limit={PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT}
      data-project-canvas-webgl-resident-remaining-capacity={webglResidentRemainingCapacity}
      data-project-canvas-webgl-resident-texture-bytes={webglResidentTextureBytes}
      data-project-canvas-webgl-resident-texture-budget-bytes={webglResidentTextureBudgetBytes}
      data-project-canvas-webgl-resident-texture-remaining-bytes={
        webglResidentTextureRemainingBytes
      }
      data-project-canvas-webgl-resident-candidate-texture-bytes={
        webglResidentCandidateTextureBytes
      }
      data-project-canvas-webgl-resident-budget-state={webglResidentBudgetState}
      data-project-canvas-webgl-render-count={webglMetrics?.renderCount ?? 0}
      data-project-canvas-performance-throttled={String(isCanvasPerformanceThrottled)}
      data-project-canvas-webgl-last-render-duration-ms={
        webglMetrics?.lastRenderDurationMs != null ? String(webglMetrics.lastRenderDurationMs) : ''
      }
      data-project-canvas-webgl-last-update-reason={webglMetrics?.lastUpdateReason || ''}
      sx={{
        flex: 1,
        minHeight: 0,
        position: 'relative',
        zIndex: 0,
        overflow: 'hidden',
        cursor: cursorStyle,
        ...(shouldForceShapeCreationCrosshair && {
          '&, & *': {
            cursor: 'crosshair !important'
          }
        }),
        outline: 'none',
        backgroundColor: bgColor === 'transparent' ? undefined : bgColor,
        ...(bgColor === 'transparent' && {
          backgroundImage: transparentPattern,
          backgroundSize: '20px 20px'
        }),
        '&[data-project-canvas-marquee-active="true"] [data-project-canvas-image-interaction-layer="dom"]':
          {
            pointerEvents: 'none'
          },
        '&[data-project-canvas-marquee-active="true"] [data-project-canvas-proxy-layer="dom"]': {
          pointerEvents: 'none'
        },
        '&[data-project-canvas-marquee-active="true"] [data-project-canvas-high-res-image-layer="dom"]':
          {
            pointerEvents: 'none'
          },
        '&[data-project-canvas-marquee-active="true"] [data-canvas-overlay="image-interaction"], &[data-project-canvas-marquee-active="true"] [data-canvas-overlay="rect-interaction"]':
          {
            pointerEvents: 'none !important',
            outline: 'none !important',
            boxShadow: 'none !important'
          },
        '&[data-project-canvas-marquee-active="true"] [data-canvas-image-handle], &[data-project-canvas-marquee-active="true"] [data-canvas-image-rotate-hotspot], &[data-project-canvas-marquee-active="true"] [data-canvas-rect-handle], &[data-project-canvas-marquee-active="true"] [data-canvas-rect-rotate-hotspot]':
          {
            display: 'none'
          },
        '&[data-project-canvas-marquee-active="true"] [data-project-canvas-multi-selection-transform-overlay="true"]':
          {
            display: 'none'
          }
      }}
      onMouseDownCapture={handleStageRootMouseDownCapture}
      onMouseMoveCapture={handleStageRootMouseMoveCapture}
      onMouseUpCapture={handleStageRootMouseUpCapture}
      onFocus={() => {
        if (canvasActiveRef) {
          canvasActiveRef.current = true
        }
      }}
      onBlur={(event) => {
        const nextTarget = event.relatedTarget as Node | null
        if (!nextTarget) return

        if (canvasActiveRef && !event.currentTarget.contains(nextTarget)) {
          canvasActiveRef.current = false
        }
      }}
      onDropCapture={handleDrop}
      onDragOverCapture={handleDragOver}
    >
      <MaxSizeLayout onResize={handleResize}>
        <Box
          ref={stageLayerRootRef}
          data-project-canvas-stage-layer-root="true"
          sx={PROJECT_CANVAS_STAGE_LAYER_ROOT_SX}
        >
          <ProjectCanvasWebGLImageLayer
            ref={webglImageLayerRef}
            items={webglImageItems}
            selectedIds={selectedIds}
            stagePos={stagePos}
            stageScale={stageScale}
            stageSize={stageSize}
            isViewportInteracting={isViewportInteracting}
            isPerformanceThrottled={isCanvasPerformanceThrottled}
            onReadyChange={setWebglImageLayerReady}
            onResidentIdsChange={handleWebglResidentIdsChange}
            onResolvedIdsChange={handleWebglResolvedIdsChange}
            onFailedIdsChange={handleWebglFailedIdsChange}
            onMetricsChange={handleWebglMetricsChange}
          />
          {canvas2DFallbackImageItems.length > 0 && (
            <ProjectCanvasCanvas2DFallbackLayer
              ref={canvas2DFallbackLayerRef}
              items={canvas2DFallbackImageItems}
              selectedIds={selectedIds}
              stagePos={stagePos}
              stageScale={stageScale}
              stageSize={stageSize}
              isViewportInteracting={isViewportInteracting}
              isPerformanceThrottled={isCanvasPerformanceThrottled}
              onResolvedIdsChange={handleCanvas2DResolvedIdsChange}
              onFailedIdsChange={handleCanvas2DFailedIdsChange}
            />
          )}
          <CanvasAnimatedImageDomLayer
            items={animatedGifImageItems}
            stageScale={stageScale}
            registerViewportLayer={registerViewportLayer}
          />
          <CanvasHighResolutionImageDomLayer
            items={highResolutionDomImagePreviewItems}
            stageScale={stageScale}
            registerViewportLayer={registerViewportLayer}
          />
          {newResultHintItems.length > 0 && (
            <Box
              data-project-canvas-new-result-hint-layer="dom"
              sx={{
                position: 'absolute',
                inset: 0,
                overflow: 'visible',
                pointerEvents: 'none'
              }}
            >
              <div ref={registerViewportLayer} style={STAGE_VIEWPORT_LAYER_BASE_STYLE}>
                {newResultHintItems.map((imageItem) => (
                  <CanvasNewResultHintOverlay
                    key={imageItem.id}
                    item={imageItem}
                    stageScale={stageScale}
                  />
                ))}
              </div>
            </Box>
          )}
          <Box
            data-project-canvas-stage-event-layer="dom"
            sx={{
              position: 'absolute',
              inset: 0,
              pointerEvents: 'auto'
            }}
            onMouseDown={handleStageSurfaceMouseDown}
            onMouseMove={handleStageSurfaceMouseMove}
            onMouseUp={handleStageSurfaceMouseUp}
            onMouseLeave={handleStageSurfaceMouseUp}
          />
          {activeRegionSelectionImageItem && (
            <ProjectCanvasImageCropOverlay
              ref={cropOverlayRef}
              item={activeRegionSelectionImageItem}
              stagePos={stagePos}
              stageScale={stageScale}
              stagePosRef={stagePosRef}
              stageScaleRef={stageScaleRef}
              registerViewportLayer={registerViewportLayer}
              onConfirm={(updates) => {
                if (tool === 'extract-select') {
                  handleExtractConfirm(activeRegionSelectionImageItem, updates)
                  return
                }

                void handleCropConfirm(activeRegionSelectionImageItem, updates)
              }}
              onCancel={tool === 'extract-select' ? handleExtractCancel : handleCropCancel}
            />
          )}
          {/* Share one stacking context so selection cannot cover a higher painted item. */}
          <div
            data-project-canvas-item-interaction-viewport="true"
            ref={registerViewportLayer}
            style={STAGE_VIEWPORT_LAYER_BASE_STYLE}
          >
            {hasProxyLayerElements && (
              <Box
                data-project-canvas-proxy-layer="dom"
                sx={{
                  position: 'absolute',
                  inset: 0,
                  overflow: 'visible',
                  pointerEvents: 'none'
                }}
              >
                {proxyLayerElements.map((element, index) => {
                  if (!element) return null
                  const item = proxyLayerCandidateItems[index]
                  return (
                    <div
                      key={item.id}
                      data-project-canvas-proxy-item-id={item.id}
                      style={{
                        position: 'absolute',
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        overflow: 'visible',
                        pointerEvents: 'none',
                        zIndex: interactionPaintRankById.get(item.id)
                      }}
                    >
                      {element}
                    </div>
                  )
                })}
              </Box>
            )}
            {shouldRenderImageInteractionLayer && (
              <Box
                data-project-canvas-image-interaction-layer="dom"
                sx={{
                  position: 'absolute',
                  inset: 0,
                  overflow: 'visible',
                  pointerEvents: 'none'
                }}
              >
                {interactiveImageOverlayItems.map((imageItem) => {
                  const isSelected = selectedIds.has(imageItem.id) && tool === 'select'
                  const imageRuntimeRoute = getImageRuntimeRoute(imageItem)
                  const suppressDomImagePreview =
                    animatedGifImageIdSet.has(imageItem.id) ||
                    imageRuntimeRoute === 'webgl-primary' ||
                    (canvas2DVisualOwnerImageIdSet.has(imageItem.id) && !isSelected)
                  const shouldShowSelectionChrome = isSelected && !shouldSuppressSelectionChrome

                  return (
                    <Box
                      key={imageItem.id}
                      data-project-canvas-image-interaction-item-id={imageItem.id}
                      sx={{
                        position: 'absolute',
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        overflow: 'visible',
                        transformOrigin: '0 0',
                        pointerEvents: 'none',
                        zIndex: interactionPaintRankById.get(imageItem.id)
                      }}
                    >
                      <ProjectCanvasImageInteractionOverlay
                        canvasContainerRef={canvasContainerRef}
                        item={imageItem}
                        transformControlsPortal={transformControlsPortal}
                        isSelected={shouldShowSelectionChrome}
                        selectedCount={selectedIds.size}
                        renderMode={imageRuntimeRoute}
                        suppressImagePreview={suppressDomImagePreview}
                        preferDomImagePreview={false}
                        showTransformer={
                          tool === 'select' &&
                          selectedIds.size === 1 &&
                          isSelected &&
                          !shouldSuppressSelectionChrome
                        }
                        isDraggable={
                          tool === 'select' && !imageItem.locked && !shouldSuppressSelectionChrome
                        }
                        allowPointerPassthrough={tool === 'hand' || shouldSuppressSelectionChrome}
                        stagePos={stagePos}
                        stageScale={stageScale}
                        stagePosRef={stagePosRef}
                        stageScaleRef={stageScaleRef}
                        onPreviewChange={tool === 'select' ? syncWebGLImagePreview : undefined}
                        broadcastDomPreviewSync={
                          domPreviewSyncParentIdSet.has(imageItem.id) ||
                          highResolutionDomImagePreviewIdSet.has(imageItem.id)
                        }
                        onSelect={(additiveSelection) => {
                          selectItem(imageItem.id, false, Boolean(additiveSelection))
                        }}
                        onDragEnd={handleDragEnd}
                        onTransformEnd={handleTransformEnd}
                        onContextMenu={(event) => handleImageContextMenu(event, imageItem)}
                      />
                    </Box>
                  )
                })}
              </Box>
            )}
            {selectedSinglePlaceholderItem && selectedSinglePlaceholderOverlayItem && (
              <Box
                data-project-canvas-rect-interaction-layer="dom-placeholder"
                sx={{
                  position: 'absolute',
                  inset: 0,
                  overflow: 'visible',
                  pointerEvents: 'none',
                  zIndex: interactionPaintRankById.get(selectedSinglePlaceholderItem.id)
                }}
              >
                <ProjectCanvasRectItemInteractionOverlay
                  canvasContainerRef={canvasContainerRef}
                  item={selectedSinglePlaceholderOverlayItem}
                  transformControlsPortal={transformControlsPortal}
                  isSelected
                  showTransformer={!selectedSinglePlaceholderItem.locked}
                  isDraggable={!selectedSinglePlaceholderItem.locked}
                  lockCornerAspectRatio={false}
                  stagePos={stagePos}
                  stageScale={stageScale}
                  stagePosRef={stagePosRef}
                  stageScaleRef={stageScaleRef}
                  overlayRole="placeholder-interaction"
                  floatingToolbarSelector={
                    selectedSinglePlaceholderItem.type === 'model3d' ||
                    selectedSinglePlaceholderItem.type === 'video'
                      ? '.blob-item-action-toolbar'
                      : undefined
                  }
                  allowPointerPassthrough={tool === 'hand'}
                  contentPointerPassthrough={selectedSinglePlaceholderItem.type === 'video'}
                  contentDragSurfaceInset={
                    selectedSinglePlaceholderItem.type === 'video'
                      ? {
                          bottom: Math.min(
                            VIDEO_CONTROL_STRIP_MAX_HEIGHT,
                            Math.max(
                              VIDEO_CONTROL_STRIP_MIN_HEIGHT,
                              Math.round(
                                selectedSinglePlaceholderItem.height *
                                  VIDEO_CONTROL_STRIP_HEIGHT_RATIO
                              )
                            )
                          )
                        }
                      : undefined
                  }
                  onPreviewChange={handlePlaceholderRectOverlayPreviewChange}
                  onSelect={(additiveSelection) => {
                    selectItem(selectedSinglePlaceholderItem.id, false, Boolean(additiveSelection))
                  }}
                  onDragEnd={handlePlaceholderRectOverlayDragEnd}
                  onTransformEnd={handlePlaceholderRectOverlayTransformEnd}
                  onDoubleClick={
                    selectedSinglePlaceholderItem.type === 'model3d'
                      ? () => handleOpenModel3DViewer(selectedSinglePlaceholderItem.id)
                      : undefined
                  }
                  onContextMenu={(event) =>
                    handleImageContextMenu(event, selectedSinglePlaceholderItem)
                  }
                />
              </Box>
            )}
            {selectedSingleFileItem && (
              <Box
                data-project-canvas-rect-interaction-layer="dom-file"
                sx={{
                  position: 'absolute',
                  inset: 0,
                  overflow: 'visible',
                  pointerEvents: 'none',
                  zIndex: interactionPaintRankById.get(selectedSingleFileItem.id)
                }}
              >
                <ProjectCanvasRectItemInteractionOverlay
                  canvasContainerRef={canvasContainerRef}
                  item={selectedSingleFileItem}
                  transformControlsPortal={transformControlsPortal}
                  isSelected
                  showTransformer={!selectedSingleFileItem.locked}
                  isDraggable={!selectedSingleFileItem.locked}
                  stagePos={stagePos}
                  stageScale={stageScale}
                  stagePosRef={stagePosRef}
                  stageScaleRef={stageScaleRef}
                  minWidth={220}
                  minHeight={140}
                  overlayRole="file-interaction"
                  allowPointerPassthrough={tool === 'hand'}
                  onPreviewChange={(itemId) => {
                    dispatchCanvasLiveVisualBoundsChange([itemId])
                  }}
                  onSelect={(additiveSelection) => {
                    selectItem(selectedSingleFileItem.id, false, Boolean(additiveSelection))
                  }}
                  onDragEnd={handleDragEnd}
                  onTransformEnd={(id, attrs) => {
                    handleTransformEnd(id, {
                      x: attrs.x,
                      y: attrs.y,
                      width: Math.max(220, selectedSingleFileItem.width * Math.abs(attrs.scaleX)),
                      height: Math.max(140, selectedSingleFileItem.height * Math.abs(attrs.scaleY)),
                      rotation: attrs.rotation
                    })
                  }}
                  onDoubleClick={() => handleOpenFileDialog(selectedSingleFileItem.id)}
                  onContextMenu={(event) => handleImageContextMenu(event, selectedSingleFileItem)}
                />
              </Box>
            )}
            {selectedSingleTextItem && (
              <Box
                data-project-canvas-rect-interaction-layer="dom-text"
                sx={{
                  position: 'absolute',
                  inset: 0,
                  overflow: 'visible',
                  pointerEvents: 'none',
                  zIndex: interactionPaintRankById.get(selectedSingleTextItem.id)
                }}
              >
                <ProjectCanvasRectItemInteractionOverlay
                  canvasContainerRef={canvasContainerRef}
                  item={selectedSingleTextItem}
                  transformControlsPortal={transformControlsPortal}
                  isSelected
                  showTransformer={!selectedSingleTextItem.locked}
                  isDraggable={!selectedSingleTextItem.locked}
                  stagePos={stagePos}
                  stageScale={stageScale}
                  stagePosRef={stagePosRef}
                  stageScaleRef={stageScaleRef}
                  minWidth={CANVAS_TEXT_TRANSFORM_MIN_WIDTH}
                  minHeight={CANVAS_TEXT_TRANSFORM_MIN_HEIGHT}
                  overlayRole="text-interaction"
                  allowPointerPassthrough={tool === 'hand'}
                  previewContent={
                    <CanvasTextOverlayFrame
                      item={selectedSingleTextItem}
                      shouldShowSelectionOutline={false}
                    >
                      <CanvasTextOverlayContent item={selectedSingleTextItem} />
                    </CanvasTextOverlayFrame>
                  }
                  onPreviewChange={(_itemId, preview, handle) => {
                    handleSelectedTextOverlayPreviewChange(selectedSingleTextItem, preview, handle)
                  }}
                  onSelect={(additiveSelection) => {
                    selectItem(selectedSingleTextItem.id, false, Boolean(additiveSelection))
                  }}
                  onDragEnd={handleSelectedTextOverlayDragEnd}
                  onTransformEnd={(id, attrs, handle) => {
                    handleTransformEnd(
                      id,
                      getCanvasTextTransformCommit(selectedSingleTextItem, attrs, handle)
                    )
                  }}
                  onDoubleClick={() => openCanvasTextInlineEditor(selectedSingleTextItem)}
                  onContextMenu={(event) => handleImageContextMenu(event, selectedSingleTextItem)}
                />
              </Box>
            )}
            {selectedSingleAnnotationItem && (
              <Box
                data-project-canvas-rect-interaction-layer="dom-annotation"
                sx={{
                  position: 'absolute',
                  inset: 0,
                  overflow: 'visible',
                  pointerEvents: 'none',
                  zIndex: interactionPaintRankById.get(selectedSingleAnnotationItem.id)
                }}
              >
                <ProjectCanvasRectItemInteractionOverlay
                  canvasContainerRef={canvasContainerRef}
                  item={selectedSingleAnnotationOverlayItem ?? selectedSingleAnnotationItem}
                  transformControlsPortal={transformControlsPortal}
                  isSelected
                  showTransformer={!selectedSingleAnnotationItem.locked}
                  isDraggable={!selectedSingleAnnotationItem.locked}
                  stagePos={stagePos}
                  stageScale={stageScale}
                  stagePosRef={stagePosRef}
                  stageScaleRef={stageScaleRef}
                  minWidth={CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE}
                  minHeight={CANVAS_ANNOTATION_TRANSFORM_MIN_SIZE}
                  overlayRole="annotation-interaction"
                  allowPointerPassthrough={tool === 'hand'}
                  onPreviewChange={(_itemId, preview, handle) => {
                    handleSelectedAnnotationOverlayPreviewChange(
                      selectedSingleAnnotationItem,
                      selectedSingleAnnotationOverlayItem,
                      preview,
                      handle
                    )
                  }}
                  onSelect={(additiveSelection) => {
                    selectItem(selectedSingleAnnotationItem.id, true, Boolean(additiveSelection))
                  }}
                  onDragEnd={handleAnnotationRectOverlayDragEnd}
                  onTransformEnd={(id, attrs, handle) => {
                    handleTransformEnd(
                      id,
                      getCanvasAnnotationTransformCommit(
                        selectedSingleAnnotationItem,
                        attrs,
                        handle
                      )
                    )
                  }}
                  onDoubleClick={() => {
                    setSelectedIds(new Set())
                    if (selectedSingleAnnotationItem.shape === 'text-anno') {
                      const absW = Math.max(
                        10,
                        (selectedSingleAnnotationItem.width || 150) *
                          Math.abs(selectedSingleAnnotationItem.scaleX)
                      )
                      const absH = Math.max(
                        10,
                        (selectedSingleAnnotationItem.height || 40) *
                          Math.abs(selectedSingleAnnotationItem.scaleY)
                      )
                      const sy = selectedSingleAnnotationItem.scaleY
                      setInlineTextEdit({
                        id: selectedSingleAnnotationItem.id,
                        x: selectedSingleAnnotationItem.x,
                        y: selectedSingleAnnotationItem.y,
                        w: absW,
                        h: absH,
                        text: selectedSingleAnnotationItem.text || '',
                        isNew: false,
                        fontSize: (selectedSingleAnnotationItem.fontSize || 36) * Math.abs(sy),
                        attachedToId: (selectedSingleAnnotationItem as AttachedCaptionAnnotation)
                          .attachedToId,
                        attachmentPlacement: (
                          selectedSingleAnnotationItem as AttachedCaptionAnnotation
                        ).attachmentPlacement
                      })
                    } else {
                      setLabelDialogItemId(selectedSingleAnnotationItem.id)
                      setLabelDialogText(selectedSingleAnnotationItem.label)
                      setLabelDialogOpen(true)
                    }
                  }}
                  onContextMenu={(event) =>
                    handleImageContextMenu(event, selectedSingleAnnotationItem)
                  }
                />
              </Box>
            )}
            <div
              ref={setTransformControlsPortal}
              data-project-canvas-transform-controls-layer="true"
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                overflow: 'visible',
                pointerEvents: 'none',
                zIndex: interactionPaintRankById.size + 1
              }}
            />
          </div>
          {tool === 'select' &&
            !suppressSelectionChromeAfterMarquee &&
            stableMultiSelectionTransformItems.length > 1 && (
              <ProjectCanvasMultiSelectionTransformOverlay
                canvasContainerRef={canvasContainerRef}
                items={stableMultiSelectionTransformItems}
                livePreviewSyncItemIds={multiSelectionLivePreviewSyncItemIds}
                onPreviewBoundsChange={
                  onLiveMultiSelectionBoundsChange
                    ? handleStableLiveMultiSelectionBoundsChange
                    : undefined
                }
                registerViewportCallback={registerViewportCallback}
                stagePos={stagePos}
                stagePosRef={proxyStagePosRef}
                stageScale={stageScale}
                stageScaleRef={proxyStageScaleRef}
                onTransformEnd={handleStableMultiSelectionTransformEnd}
              />
            )}
          <div
            data-project-canvas-scene-overlay-clip="true"
            style={PROJECT_CANVAS_SCENE_OVERLAY_CLIP_STYLE}
          >
            <div
              ref={sceneOverlayFollowerRef}
              data-project-canvas-scene-overlay-follower="true"
              style={PROJECT_CANVAS_SCENE_OVERLAY_FOLLOWER_STYLE}
            >
              <ProjectCanvasPageLiveSceneOverlay
                annotationColor={annotationColor}
                annotationFillOpacity={annotationFillOpacity}
                clipToBounds={false}
                drawingDraftStore={drawingDraftStore}
                drawingState={drawingState}
                exactSelectedGroup={exactSelectedGroup}
                isFillableShape={isFillableShape}
                onSelectionRectElementsChange={onSelectionRectElementsChange}
                selectionOverlayGroups={liveSelectionOverlayGroups}
                selectionRect={selectionRect}
                selectionRectRenderMode={selectionRectRenderMode}
                stagePos={stagePos}
                stageScale={stageScale}
                tool={tool}
              />
            </div>
          </div>
        </Box>
      </MaxSizeLayout>
    </Box>
  )
}
