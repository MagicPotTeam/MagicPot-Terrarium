import { Box } from '@mui/material'
import {
  Application,
  Container,
  GlProgram,
  Mesh,
  MeshGeometry,
  Rectangle,
  Shader,
  Sprite,
  Texture
} from 'pixi.js'
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import type { CanvasImageAsset, CanvasImageItem } from '../types'
import { buildCanvasSpatialIndex, queryCanvasSpatialIndex } from '../canvasSpatialIndex'
import { getCanvasViewportBounds } from '../canvasViewportPlacementUtils'
import {
  CANVAS_LAYOUT_RESIZE_INTERACTION_EVENT,
  getCanvasLayoutResizeInteractionState,
  type CanvasLayoutResizeInteractionDetail
} from '../canvasLayoutResizeInteraction'
import { getCanvasItemBounds } from '../projectCanvasPageShared'
import {
  buildProjectCanvasRenderableImage,
  getProjectCanvasRenderTextureKey,
  getProjectCanvasRenderTransformKey,
  type ProjectCanvasImagePreview,
  type ProjectCanvasRenderableImage
} from '../projectCanvasRenderBoundary'
import { getCanvasImageAssetSize } from '../canvasImageAssetUtils'
import {
  CanvasImageReleaseManager,
  type CanvasImageBitmapLike,
  type CanvasImageReleaseHandle,
  type CanvasImageReleaseReason
} from '../canvasImageReleaseManager'
import {
  CanvasImageResourceBudgetTracker,
  estimateCanvasImageTextureBytes
} from '../canvasImageResourceBudget'
import {
  PROJECT_CANVAS_IMAGE_LOD_OVERVIEW_SOURCE_SUPPRESSION_MAX_SCALE,
  resolveCanvasImageLodDecision,
  isCanvasImageSelectedSourceUpgradeEligible
} from '../canvasImageLodPolicy'
import { isCanvasThumbnailSetFresh, pickBestCanvasThumbnailLevel } from '../canvasThumbnailCache'
import type { CanvasImageThumbnailLevel, CanvasImageThumbnailSet } from '../canvasThumbnailTypes'
import { PROJECT_CANVAS_MIN_STAGE_SCALE } from '../projectCanvasViewportScale'
import {
  PROJECT_CANVAS_ADAPTIVE_QUALITY_RESTORE_DEBOUNCE_MS,
  PROJECT_CANVAS_DISPLAY_INTERVAL_PROBE_FRAMES,
  createProjectCanvasRenderQualityGovernor,
  estimateProjectCanvasDisplayIntervalMs,
  isProjectCanvasAdaptiveQualityEnabled,
  resolveProjectCanvasRenderDpr,
  shouldUseProjectCanvasWorldRenderGroup,
  type ProjectCanvasRenderQuality
} from '../canvasRenderQuality'
import { useCanvasSpatialIndexLifecycle } from '../useCanvasSpatialIndexLifecycle'
import {
  areProjectCanvasWebGLRuntimeMetricsEqual,
  createProjectCanvasWebGLRuntimeMetrics,
  type ProjectCanvasWebGLRuntimeMetrics
} from '../projectCanvasWebGLRuntimeState'
import {
  insertProjectCanvasWebGLPriorityQueueEntry,
  refreshProjectCanvasWebGLPriorityQueuePriorities,
  reprioritizeProjectCanvasWebGLPriorityQueueEntry,
  createProjectCanvasWebGLReconcileSnapshotBuilder,
  areProjectCanvasWebGLItemReconcileSnapshotsEqual,
  createProjectCanvasWebGLItemIndexesCache,
  createProjectCanvasWebGLSpatialTileStateMachine,
  type ProjectCanvasWebGLItemReconcileSnapshot,
  type ProjectCanvasWebGLPriorityQueueEntry,
  type ProjectCanvasWebGLSpatialTileStateMachine
} from './projectCanvasWebGLImageLayerRuntime'
import {
  canReadCanvasLocalImageSource,
  readCanvasLocalImageBlobFromSource
} from '../canvasLocalImageSource'
import { resolveAuthorizedCanvasLocalMediaSourceUrl } from '../canvasLocalFileSource'
import { CanvasSpatialTileResourceManager } from '../canvasSpatialTileResourceManager'
import {
  CanvasImageAsyncSharedResourcePool,
  CanvasImageRequestTokenTracker,
  CanvasImageSharedResourceByteTracker,
  CanvasImageSharedReservationTracker,
  CanvasImageSharedResourcePool,
  type CanvasImageSharedResourceLease,
  getCanvasImageSharedDecodedAssetKey,
  getCanvasImageSourceRevisionKey,
  getCanvasImageStableSourceKey,
  hasCanvasImageStrongSourceIdentity,
  type CanvasImageRequestToken
} from '../canvasImageResourceLifecycle'
import { CanvasSpatialTileScheduler } from '../canvasSpatialTileScheduler'
import { createCanvasSpatialTileWorkerClient } from '../canvasSpatialTileWorkerClient'
import { createCanvasSpatialTileNativeRegionBackendFromThumbnailBridge } from '../canvasSpatialTileWorkerProtocol'
import { buildCanvasSpatialTilePolicy } from '../canvasSpatialTilePolicy'
import { buildCanvasSpatialTileRenderModel } from '../canvasSpatialTileRenderModel'
import { reconcileCanvasSpatialTiles } from '../canvasSpatialTileReconcile'
import {
  configureCanvasImageObjectUrlRegistry,
  getCanvasImageObjectUrlRegistryMetrics
} from '../canvasImageObjectUrlRegistry'
import { withProjectCanvasWebGLTimeout } from './projectCanvasWebGLTimeout'
import { CanvasImageLoadRetries } from '../canvasImageLoadRetry'
import {
  PROJECT_CANVAS_WEBGL_STRIP_UPLOAD_METHOD_ID,
  PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_STRIP_BYTES,
  getRegisteredProjectCanvasStripTextureUploader,
  registerProjectCanvasStripTextureUploader
} from './projectCanvasWebGLStripUpload'
import { PROJECT_CANVAS_WEBGL_SPATIAL_TILE_ENABLED } from '@shared/config/viteEnv'

export { PROJECT_CANVAS_WEBGL_SPATIAL_TILE_ENABLED } from '@shared/config/viteEnv'

import {
  type CanvasSpatialTileGeometry,
  type CanvasSpatialVisibleTile
} from '../canvasSpatialTileTypes'
type ProjectCanvasWebGLImageLayerProps = {
  items: CanvasImageItem[]
  selectedIds?: ReadonlySet<string>
  stagePos: { x: number; y: number }
  stageScale: number
  stageSize?: { width: number; height: number }
  isViewportInteracting?: boolean
  isPerformanceThrottled?: boolean
  onReadyChange?: (ready: boolean) => void
  onResidentIdsChange?: (residentIds: Set<string>) => void
  onResolvedIdsChange?: (resolvedIds: Set<string>) => void
  onFailedIdsChange?: (failedIds: Set<string>) => void
  onMetricsChange?: (metrics: ProjectCanvasWebGLImageLayerMetrics) => void
}

type CachedImageRecord = {
  image: CanvasImageAsset
  src: string
  sourceRevisionKey: string
  providedImageIdentityKey: number | string
  imageBitmapOwnership: 'owned' | 'borrowed'
  cacheKind: 'source' | 'thumbnail'
  itemId: string
  decodedAssetReleaseId?: string
  decodedAssetRefCount: number
  // Raised when the same level is decoded again to replace a texture that cannot be
  // refreshed in place; it gives the replacement its own shared texture.
  textureGeneration: number
  // Bookkeeping for the cache of decodes that are not on the GPU (yet): the reconcile pass
  // that was running or last started when the record was created, the last pass that wanted
  // to draw it, and a recency counter.
  createdGeneration: number
  wantedGeneration: number
  lastTouchedAt: number
  // When the record was first found to hold pixels that no reconcile pass wants.
  unusedSinceMs: number | null
}

function getProjectCanvasDecodedVariantKey(record: CachedImageRecord): string {
  const baseKey = record.cacheKind === 'source' ? 'source' : `thumbnail:${record.src}`
  return record.textureGeneration > 0
    ? `${baseKey}#reacquired:${record.textureGeneration}`
    : baseKey
}

function isCachedImageRecordCurrent(
  record: CachedImageRecord | null | undefined,
  source: CanvasImageItem,
  providedImageIdentityKey: number | string
): record is CachedImageRecord {
  return Boolean(
    record &&
    record.sourceRevisionKey === getCanvasImageSourceRevisionKey(source) &&
    (hasCanvasImageStrongSourceIdentity(source) ||
      record.providedImageIdentityKey === providedImageIdentityKey)
  )
}

function getCanvasImageSharedTextureKey(
  item: CanvasImageItem,
  image: CanvasImageAsset,
  decodedVariantKey: string,
  decodedIdentityKey: number | string
): string {
  const { width, height } = getCanvasImageAssetSize(image)
  const stableSourceKey = getCanvasImageStableSourceKey(item)
  const sourceKey = stableSourceKey ?? `unstable:${getCanvasImageSourceRevisionKey(item)}`
  const decodedIdentitySuffix = hasCanvasImageStrongSourceIdentity(item)
    ? ''
    : `|decoded:${decodedIdentityKey}`
  return `${sourceKey}|decoded-variant:${decodedVariantKey}${decodedIdentitySuffix}|texture:${width}x${height}`
}

type SpatialTilePresentationAsset = {
  container: Container
  tileKeys: string[]
  textures: Texture[]
  textureBytes: number
}

type SpatialTileTextureAsset = {
  texture: Texture
  width: number
  height: number
  geometry: CanvasSpatialTileGeometry
}

type SpatialTileItemRuntime = {
  stateMachine: ProjectCanvasWebGLSpatialTileStateMachine<SpatialTilePresentationAsset>
  sourceKey: string
  level: number
  presentationKey: string
  activeTileKeys: Set<string>
}

type SpriteRecord = {
  // A Sprite, or the edge-antialiased mesh while the image is rotated.
  sprite: Sprite | Mesh<MeshGeometry, Shader>
  edgeAntialiasShader?: Shader
  texture: Texture
  sourceTexture?: Texture
  textureKey: string
  transformKey: string
  textureWidth: number
  textureHeight: number
  textureByteSize: number
  lastUsedAt: number
  sawTinyPreview: boolean
  sharedTextureKey: string
  reconcileGeneration: number
  reconcileBaseline: boolean
}

type SpriteReconcileMutationStats = {
  generation: number
  removedBaselineCount: number
}

type SourceUpgradeQueueEntry = ProjectCanvasWebGLPriorityQueueEntry

type ThumbnailLoadQueueEntry = SourceUpgradeQueueEntry & {
  sourceRevisionKey: string
}

type ImageLoadQueueEntry = SourceUpgradeQueueEntry & {
  sourceRevisionKey: string
  requestToken: CanvasImageRequestToken
}

type ResizablePixiApplication = Application & {
  renderer?: {
    resize?: (width: number, height: number) => void
    resolution?: number
  }
}

type ProjectCanvasWebGLRenderingContext = Pick<
  WebGLRenderingContext,
  | 'getError'
  | 'NO_ERROR'
  | 'INVALID_ENUM'
  | 'INVALID_VALUE'
  | 'INVALID_OPERATION'
  | 'INVALID_FRAMEBUFFER_OPERATION'
  | 'OUT_OF_MEMORY'
  | 'CONTEXT_LOST_WEBGL'
>

type PixiRendererWithWebGLContext = {
  gl?: ProjectCanvasWebGLRenderingContext
  context?: {
    gl?: ProjectCanvasWebGLRenderingContext
    webGLVersion?: number
  }
}

export const PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT = 512
export const PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES = 768 * 1024 * 1024
export const PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES = 128 * 1024 * 1024
export const PROJECT_CANVAS_WEBGL_OBJECT_URL_BUDGET = 128
// Chromium stages an upload in the context's transfer buffer (16 MiB at most). An upload that
// does not fit there gets a shared-memory chunk of its own size, and the context keeps every
// chunk it ever needed at once for its whole life. Eager uploads of several large textures in
// one task (5 x 48 MiB for 4096 x 3072) therefore stay as staging memory. All eager uploads of
// one display frame together stay within this many bytes (no more than the transfer buffer),
// and the first one of a frame starts only when the previous frame's uploads have finished on
// the GPU. A single texture above the budget gets a frame of its own. The rest waits for the
// next frame, with what is on screen kept meanwhile.
// Measured on a fitted 100 x 2048 px board: the fit burst of 512 px previews (1 MiB each,
// uploaded by Pixi on their first draw, one sprite batch per frame) stays in the transfer
// buffer and adds no chunk; the layer's context holds 0 bytes of chunks after it. The ~104 MB
// once seen right after an import belonged to the thumbnail workers' accelerated canvases,
// not to this layer; the workers now draw on CPU canvases and no longer hold it.
// The item's own preview image (the page's 512 px bitmap of an import) goes through the same
// budget: it is uploaded here, eagerly, and never by Pixi on its first draw.
export const PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_FRAME_BYTES = 16 * 1024 * 1024
// The eager uploads of one display frame also stay within this much main-thread time. The
// time of the next upload is estimated from the measured time per byte of the earlier ones;
// the first upload of a frame always goes, so every texture gets its turn.
export const PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_FRAME_MS = 4
// If the GPU never reports the previous frame's uploads as finished (no fence support, a lost
// fence), the next frame's uploads wait at most this long.
export const PROJECT_CANVAS_WEBGL_LARGE_TEXTURE_UPLOAD_MAX_WAIT_MS = 1000
// The display interval is measured once, this long after the layer started (when the first
// images are on screen and the page is calmer), again after a monitor change, and after a
// gesture when a probe was interrupted or found no refresh rate.
export const PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_PROBE_DELAY_MS = 5000
export const PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_RETRY_DELAY_MS = 1000
// A probe during which the layer drew or reconciled measured the page's pace, not the
// display's: it is thrown away and tried again this many times, a probe delay apart.
export const PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_BUSY_RETRY_LIMIT = 12
// A panel drag whose end event got lost stops deferring renderer resizes after this long
// without a resize.
export const PROJECT_CANVAS_WEBGL_LAYOUT_RESIZE_DEFERRAL_MAX_IDLE_MS = 3000
export const PROJECT_CANVAS_WEBGL_SELECTED_RESIDENT_LIMIT = 64
export const PROJECT_CANVAS_WEBGL_SELECTED_PROTECTED_LIMIT = 32
// Decoded images that no texture needs right now (a decode that finished after the zoom or
// the selection moved on) are kept for a quick return, but only a few and only so many bytes.
export const PROJECT_CANVAS_WEBGL_UNUSED_DECODE_LRU_MAX_ENTRIES = 4
export const PROJECT_CANVAS_WEBGL_UNUSED_DECODE_LRU_MAX_BYTES = 128 * 1024 * 1024
// ...and only for this long. The quick return matters right after the zoom or the selection
// changed; later the pixels (16 MiB per 2048 px image) are worth more than the saved decode.
export const PROJECT_CANVAS_WEBGL_UNUSED_DECODE_MAX_AGE_MS = 15_000
// Hard limit for every decoded image the layer holds, including the ones waiting for their
// first upload.
export const PROJECT_CANVAS_WEBGL_DECODED_RESIDENT_BUDGET_BYTES = 256 * 1024 * 1024
const PROJECT_CANVAS_WEBGL_IMAGE_VISIBLE_OVERSCAN_PX = 320
const VIEWPORT_RECONCILE_DEBOUNCE_MS = 48
const PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_RENDER_INTERVAL_MS = 180
// While the view is being panned or zoomed, the frame is drawn inside the viewport sync call
// (the stage's requestAnimationFrame callback), in the same frame as the DOM layers. Renders
// requested by background work wait this long for that draw, which includes them, before
// they ask for a frame of their own (two frames at 60 Hz).
const PROJECT_CANVAS_WEBGL_GESTURE_BACKGROUND_RENDER_YIELD_MS = 34
const PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_VIEWPORT_RECONCILE_MS = 240
const PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_IMAGE_VERSION_MAX_DEFER_MS = 750
const PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_INITIAL_IMAGE_LOAD_CONCURRENCY = 2
const PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_SPRITE_RECONCILE_BATCH_SIZE = 4
const PROJECT_CANVAS_WEBGL_METRICS_THROTTLE_MS = 250
const PROJECT_CANVAS_WEBGL_ERROR_SAMPLE_RENDER_INTERVAL = 60
const PROJECT_CANVAS_WEBGL_ERROR_SAMPLE_INTERVAL_MS = 1000
export const PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE = 4096
const PROJECT_CANVAS_WEBGL_SOURCE_UPGRADE_CONCURRENCY = 2
const PROJECT_CANVAS_WEBGL_SOURCE_UPGRADE_VIEWPORT_IDLE_DELAY_MS = 80
const PROJECT_CANVAS_WEBGL_IMAGE_VERSION_INTERACTION_MAX_DEFER_MS = 180
const PROJECT_CANVAS_WEBGL_THUMBNAIL_UPGRADE_CONCURRENCY = 6
const PROJECT_CANVAS_WEBGL_THUMBNAIL_LOD_SCREEN_GAIN = 1.5
const PROJECT_CANVAS_WEBGL_THUMBNAIL_LOD_TEXTURE_BUDGET_RATIO = 0.75
const PROJECT_CANVAS_WEBGL_DENSE_SOURCE_UPGRADE_CANDIDATE_LIMIT = 96
const PROJECT_CANVAS_WEBGL_DENSE_SOURCE_UPGRADE_MAX_SCALE = 0.5
const PROJECT_CANVAS_WEBGL_IMAGE_ELEMENT_SOURCE_DECODE_MAX_BYTES = 256 * 1024 * 1024
const PROJECT_CANVAS_WEBGL_IMAGE_ELEMENT_LOAD_TIMEOUT_MS = 15_000
const PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_LOAD_TIMEOUT_MS = 12_000
const PROJECT_CANVAS_WEBGL_TINY_PREVIEW_SCREEN_EDGE_PX = 24
const PROJECT_CANVAS_WEBGL_TINY_PREVIEW_RECOVERY_SCREEN_EDGE_PX = 48
export const PROJECT_CANVAS_WEBGL_INITIAL_IMAGE_LOAD_CONCURRENCY = 8
export const PROJECT_CANVAS_WEBGL_SPRITE_RECONCILE_BATCH_SIZE = 16
export const PROJECT_CANVAS_WEBGL_OVERVIEW_SPRITE_RECONCILE_BATCH_SIZE = 128
const PROJECT_CANVAS_WEBGL_SOURCE_OVERVIEW_MAX_SCALE =
  PROJECT_CANVAS_IMAGE_LOD_OVERVIEW_SOURCE_SUPPRESSION_MAX_SCALE
const PROJECT_CANVAS_WEBGL_OVERVIEW_BATCH_MAX_SCALE = 0.25
const PROJECT_CANVAS_WEBGL_TEXTURE_ALPHA_MODE = 'no-premultiply-alpha' as const
const PROJECT_CANVAS_IMAGE_BITMAP_PREMULTIPLY_ALPHA = 'none' as const

export type ProjectCanvasWebGLImageLayerMetrics = ProjectCanvasWebGLRuntimeMetrics

type ProjectCanvasImageHealthMetrics = Pick<
  ProjectCanvasWebGLImageLayerMetrics,
  | 'usingPreviewImageCount'
  | 'usingSourceImageCount'
  | 'thumbnailPreviewImageCount'
  | 'placeholderImageCount'
  | 'sourceUpgradeSuppressedImageCount'
  | 'sourceUpgradeablePreviewImageCount'
  | 'sourceUpgradePendingImageCount'
  | 'sourceUpgradeFailedImageCount'
  | 'missingImageCount'
>

const PROJECT_CANVAS_IMAGE_HEALTH_METRIC_KEYS: readonly (keyof ProjectCanvasImageHealthMetrics)[] =
  [
    'usingPreviewImageCount',
    'usingSourceImageCount',
    'thumbnailPreviewImageCount',
    'placeholderImageCount',
    'sourceUpgradeSuppressedImageCount',
    'sourceUpgradeablePreviewImageCount',
    'sourceUpgradePendingImageCount',
    'sourceUpgradeFailedImageCount',
    'missingImageCount'
  ]

function hasCompleteProjectCanvasImageHealthMetrics(
  patch: Partial<ProjectCanvasWebGLImageLayerMetrics>
): patch is Partial<ProjectCanvasWebGLImageLayerMetrics> & ProjectCanvasImageHealthMetrics {
  return PROJECT_CANVAS_IMAGE_HEALTH_METRIC_KEYS.every((key) => typeof patch[key] === 'number')
}

export type ProjectCanvasWebGLImageLayerHandle = {
  syncItemPreview: (itemId: string, preview: ProjectCanvasImagePreview | null) => void
  syncViewport: (pos: { x: number; y: number }, scale: number) => void
  setViewportInteracting: (active: boolean) => void
}

function applySpriteTransform(
  sprite: SpriteRecord['sprite'],
  metrics: { textureWidth: number; textureHeight: number },
  item: ProjectCanvasImagePreview
) {
  sprite.position.set(item.x, item.y)
  sprite.scale.set(
    (item.width / metrics.textureWidth) * item.scaleX,
    (item.height / metrics.textureHeight) * item.scaleY
  )
  sprite.rotation = (item.rotation * Math.PI) / 180
}

function syncProjectCanvasWorldRenderGroup(
  world: Container,
  pos: { x: number; y: number },
  stageSize: { width: number; height: number } | null | undefined
) {
  const enabled = world.isRenderGroup === true
  const nextEnabled = shouldUseProjectCanvasWorldRenderGroup(pos, stageSize, enabled)
  if (nextEnabled !== enabled) {
    world.isRenderGroup = nextEnabled
  }
}

function getProjectCanvasTextureByteSize(
  renderItem: Pick<ProjectCanvasRenderableImage, 'sourceWidth' | 'sourceHeight'>
) {
  const width = Math.max(1, Math.round(renderItem.sourceWidth))
  const height = Math.max(1, Math.round(renderItem.sourceHeight))
  return estimateCanvasImageTextureBytes(width, height)
}

function canUploadProjectCanvasTexture(textureByteSize: number) {
  return (
    Number.isFinite(textureByteSize) &&
    textureByteSize > 0 &&
    textureByteSize <= PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES
  )
}

function getProjectCanvasSpriteReconcileBatchSize(
  stageScale: number,
  isPerformanceThrottled = false
) {
  if (isPerformanceThrottled) {
    return PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_SPRITE_RECONCILE_BATCH_SIZE
  }

  const safeScale = Math.max(Math.abs(stageScale), PROJECT_CANVAS_MIN_STAGE_SCALE)
  return safeScale <= PROJECT_CANVAS_WEBGL_OVERVIEW_BATCH_MAX_SCALE
    ? PROJECT_CANVAS_WEBGL_OVERVIEW_SPRITE_RECONCILE_BATCH_SIZE
    : PROJECT_CANVAS_WEBGL_SPRITE_RECONCILE_BATCH_SIZE
}

function shouldSuppressIntermediateOverviewRender(
  stageScale: number,
  isPerformanceThrottled = false
) {
  if (isPerformanceThrottled) {
    return true
  }

  const safeScale = Math.max(Math.abs(stageScale), PROJECT_CANVAS_MIN_STAGE_SCALE)
  return safeScale <= PROJECT_CANVAS_WEBGL_OVERVIEW_BATCH_MAX_SCALE
}

function isCanvasImageBitmapLike(value: unknown): value is CanvasImageBitmapLike {
  return typeof (value as { close?: unknown } | null | undefined)?.close === 'function'
}

function closeCanvasImageAssetIfPossible(value: unknown) {
  if (isCanvasImageBitmapLike(value)) {
    value.close()
  }
}

// Decoded images whose pixels already live in a GPU texture and were released on the CPU
// side. They stay in the decoded caches only as size and identity handles for that texture:
// nothing may upload or draw them again.
const releasedProjectCanvasDecodedImages = new WeakSet<object>()

function isProjectCanvasDecodedImageReleased(image: unknown): boolean {
  return (
    typeof image === 'object' && image !== null && releasedProjectCanvasDecodedImages.has(image)
  )
}

/**
 * A closed ImageBitmap reports 0 x 0. The level-of-detail and texture-key code keeps reading
 * the size of a decoded image after its pixels were uploaded, so pin the size on the object
 * before it is closed. Returns false when the size cannot be pinned; the caller then keeps
 * the pixels.
 */
function pinProjectCanvasDecodedImageSize(image: CanvasImageAsset): boolean {
  if (!isCanvasImageBitmapLike(image)) {
    return true
  }

  const { width, height } = getCanvasImageAssetSize(image)
  if (!(width > 0) || !(height > 0)) {
    return false
  }

  try {
    Object.defineProperty(image, 'width', { configurable: true, enumerable: true, value: width })
    Object.defineProperty(image, 'height', {
      configurable: true,
      enumerable: true,
      value: height
    })
  } catch {
    return false
  }

  const pinned = getCanvasImageAssetSize(image)
  return pinned.width === width && pinned.height === height
}

type ProjectCanvasWebGLFenceContext = {
  fenceSync?: (condition: number, flags: number) => unknown
  getSyncParameter?: (sync: unknown, pname: number) => unknown
  deleteSync?: (sync: unknown) => void
  flush?: () => void
}

// WebGL 2 constants (also on WebGL2RenderingContext; spelled out for contexts that lack them).
const PROJECT_CANVAS_WEBGL_SYNC_GPU_COMMANDS_COMPLETE = 0x9117
const PROJECT_CANVAS_WEBGL_SYNC_STATUS = 0x9114
const PROJECT_CANVAS_WEBGL_SIGNALED = 0x9119

type ProjectCanvasLargeTextureUploadPacer = {
  // Fence after the last frame's uploads; null when they finished or no fence could be made.
  sync: unknown
  startedAt: number
  // Bytes of eager uploads since the last display frame.
  bytesThisFrame: number
  // Main-thread milliseconds of those uploads.
  uploadMsThisFrame: number
  // Measured upload time per byte (moving average); 0 until the first upload.
  uploadMsPerByte: number
  // Uploads ran since the fence was made; the next fence is made at the end of the pass.
  fencePending: boolean
  // An upload was held back and waits for the next reconcile pass.
  waiting: boolean
}

function getProjectCanvasWebGLFenceContext(app: Application | null) {
  const renderer = app?.renderer as PixiRendererWithWebGLContext | null | undefined
  return (renderer?.gl ?? renderer?.context?.gl ?? null) as ProjectCanvasWebGLFenceContext | null
}

function releaseProjectCanvasLargeUploadFence(
  gl: ProjectCanvasWebGLFenceContext | null,
  pacer: ProjectCanvasLargeTextureUploadPacer
) {
  if (pacer.sync !== null) {
    try {
      gl?.deleteSync?.(pacer.sync)
    } catch {
      // The context is gone; so is the fence.
    }
  }
  pacer.sync = null
}

/**
 * True when a texture of this size may be uploaded now: it fits the rest of this display
 * frame's upload budget, or it is the first upload of the frame and the previous frame's
 * uploads finished on the GPU (or waited long enough).
 */
function isProjectCanvasLargeTextureUploadReady(
  gl: ProjectCanvasWebGLFenceContext | null,
  pacer: ProjectCanvasLargeTextureUploadPacer,
  now: number,
  textureByteSize = 0
) {
  if (pacer.bytesThisFrame > 0) {
    return (
      pacer.bytesThisFrame + textureByteSize <= PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_FRAME_BYTES &&
      pacer.uploadMsThisFrame + pacer.uploadMsPerByte * Math.max(1, textureByteSize) <=
        PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_FRAME_MS
    )
  }
  if (pacer.sync === null) {
    return true
  }
  let finished = false
  try {
    finished =
      typeof gl?.getSyncParameter !== 'function' ||
      gl.getSyncParameter(pacer.sync, PROJECT_CANVAS_WEBGL_SYNC_STATUS) ===
        PROJECT_CANVAS_WEBGL_SIGNALED
  } catch {
    finished = true
  }
  if (!finished && now - pacer.startedAt < PROJECT_CANVAS_WEBGL_LARGE_TEXTURE_UPLOAD_MAX_WAIT_MS) {
    return false
  }
  releaseProjectCanvasLargeUploadFence(gl, pacer)
  return true
}

function noteProjectCanvasLargeTextureUpload(
  pacer: ProjectCanvasLargeTextureUploadPacer,
  textureByteSize: number,
  elapsedMs: number
) {
  const bytes = Math.max(1, textureByteSize)
  const safeElapsedMs = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  pacer.bytesThisFrame += bytes
  pacer.uploadMsThisFrame += safeElapsedMs
  const msPerByte = safeElapsedMs / bytes
  pacer.uploadMsPerByte =
    pacer.uploadMsPerByte > 0 ? pacer.uploadMsPerByte * 0.75 + msPerByte * 0.25 : msPerByte
  pacer.fencePending = true
}

function resetProjectCanvasTextureUploadFrame(pacer: ProjectCanvasLargeTextureUploadPacer) {
  pacer.bytesThisFrame = 0
  pacer.uploadMsThisFrame = 0
}

// One fence after the last upload of a pass covers all of them (fences pass in order).
function fenceProjectCanvasTextureUploads(
  gl: ProjectCanvasWebGLFenceContext | null,
  pacer: ProjectCanvasLargeTextureUploadPacer,
  now: number
) {
  if (!pacer.fencePending) {
    return
  }
  pacer.fencePending = false
  releaseProjectCanvasLargeUploadFence(gl, pacer)
  pacer.startedAt = now
  try {
    pacer.sync =
      typeof gl?.fenceSync === 'function'
        ? (gl.fenceSync(PROJECT_CANVAS_WEBGL_SYNC_GPU_COMMANDS_COMPLETE, 0) ?? null)
        : null
    // Send the upload now, so that the fence can pass before the next frame.
    gl?.flush?.()
  } catch {
    pacer.sync = null
  }
}

type PixiRendererWithEagerTextureUpload = {
  texture?: {
    initSource?: (source: unknown) => void
  }
}

/**
 * Uploads a texture now instead of on its first draw, so that the decoded pixels can be
 * released in the same step. Returns false when the renderer offers no eager upload.
 */
function uploadProjectCanvasTextureNow(app: Application | null, texture: Texture): boolean {
  const textureSystem = (app?.renderer as PixiRendererWithEagerTextureUpload | undefined)?.texture
  if (!textureSystem || typeof textureSystem.initSource !== 'function') {
    return false
  }

  textureSystem.initSource(texture.source)
  return true
}

function getProjectCanvasWebGLResourceBudgetLimits(limitDecodedResidentBytes: boolean) {
  return {
    sourceTextureBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
    thumbnailTextureBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
    gpuTextureBytesTotal: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
    // Without an eager upload a texture keeps its decoded input for its whole life; those
    // bytes then follow the texture budget and must not block new work here.
    ...(limitDecodedResidentBytes
      ? { decodedResidentBytes: PROJECT_CANVAS_WEBGL_DECODED_RESIDENT_BUDGET_BYTES }
      : {}),
    decodedInFlightBytes: PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES,
    gpuUploadBytesInFlight: PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES,
    objectUrlCount: PROJECT_CANVAS_WEBGL_OBJECT_URL_BUDGET,
    activeSourceUpgrades: PROJECT_CANVAS_WEBGL_SOURCE_UPGRADE_CONCURRENCY
  }
}

function getProjectCanvasCachedImageReleaseId(
  cacheKind: 'source' | 'thumbnail' | 'transient',
  resourceKind: 'imageBitmap' | 'objectUrl',
  itemId: string,
  src?: string
) {
  return `project-canvas-webgl:${cacheKind}:${resourceKind}:${itemId}:${src ?? ''}`
}

function isProjectCanvasCachedSourceImage(
  image: CanvasImageAsset,
  cached: CachedImageRecord | undefined
) {
  return Boolean(cached && cached.image === image)
}

function getPreviewVisibilityBounds(preview: ProjectCanvasImagePreview) {
  const width = Math.abs(preview.width * preview.scaleX)
  const height = Math.abs(preview.height * preview.scaleY)
  return {
    minX: preview.x,
    minY: preview.y,
    maxX: preview.x + width,
    maxY: preview.y + height
  }
}

function doCanvasBoundsIntersect(
  left: { minX: number; minY: number; maxX: number; maxY: number },
  right: { minX: number; minY: number; maxX: number; maxY: number }
) {
  return (
    left.maxX >= right.minX &&
    left.minX <= right.maxX &&
    left.maxY >= right.minY &&
    left.minY <= right.maxY
  )
}

function destroyProjectCanvasTexture(texture: Texture | null | undefined, destroySource: boolean) {
  if (!texture) {
    return
  }

  texture.destroy(destroySource)
}

// The layer's drawing buffer has no multisampling (it cost four times the colour buffer plus a
// multisampled depth and stencil buffer, for a scene of flat textured quads). Edges of
// axis-aligned images do not need it. A rotated image does: it is drawn by this program, which
// fades the alpha over the last screen pixel towards each edge of the quad, so its edges stay
// smooth at any zoom. It needs screen-space derivatives, which are core in GLSL ES 3.00.
const PROJECT_CANVAS_WEBGL_EDGE_ANTIALIAS_VERTEX = `#version 300 es
in vec2 aPosition;
in vec2 aUV;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform vec4 uWorldColorAlpha;
uniform mat3 uTransformMatrix;
uniform vec4 uColor;
uniform mat3 uTextureMatrix;
out vec4 vColor;
out vec2 vUV;
out vec2 vEdge;
void main(void) {
  vEdge = aUV;
  vUV = (uTextureMatrix * vec3(aUV, 1.0)).xy;
  mat3 modelViewProjectionMatrix = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((modelViewProjectionMatrix * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
  vColor = uColor * uWorldColorAlpha;
}
`
const PROJECT_CANVAS_WEBGL_EDGE_ANTIALIAS_FRAGMENT = `#version 300 es
in vec4 vColor;
in vec2 vUV;
in vec2 vEdge;
uniform sampler2D uTexture;
out vec4 finalColor;
void main(void) {
  vec4 color = texture(uTexture, vUV) * vColor;
  vec2 pixel = max(fwidth(vEdge), vec2(0.000001));
  vec2 coverage = clamp(min(vEdge, 1.0 - vEdge) / pixel, 0.0, 1.0);
  color.a *= coverage.x * coverage.y;
  finalColor = color;
}
`

/** Rotated by something other than a multiple of 90 degrees: the edges are diagonal on screen. */
function needsProjectCanvasEdgeAntialias(rotationDegrees: number) {
  if (!Number.isFinite(rotationDegrees)) {
    return false
  }

  const quarterTurns = rotationDegrees / 90
  return Math.abs(quarterTurns - Math.round(quarterTurns)) > 0.0001
}

function createProjectCanvasEdgeAntialiasGeometry() {
  // A unit quad shared by every rotated image; the display object's scale gives it its size.
  return new MeshGeometry({
    positions: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3])
  })
}

function createProjectCanvasEdgeAntialiasShader(texture: Texture) {
  return new Shader({
    glProgram: GlProgram.from({
      name: 'project-canvas-edge-antialias',
      vertex: PROJECT_CANVAS_WEBGL_EDGE_ANTIALIAS_VERTEX,
      fragment: PROJECT_CANVAS_WEBGL_EDGE_ANTIALIAS_FRAGMENT
    }),
    resources: {
      uTexture: texture.source,
      textureUniforms: {
        // Maps the quad's 0..1 coordinates into the texture frame (the crop).
        uTextureMatrix: { type: 'mat3x3<f32>', value: texture.textureMatrix.mapCoord }
      }
    }
  })
}

/**
 * The display object of one image and the size of its local quad: a Sprite (texture pixels),
 * or the edge-antialiased mesh (unit quad) when `edgeAntialiasGeometry` is given.
 */
function createProjectCanvasImageDisplayObject(
  texture: Texture,
  edgeAntialiasGeometry: MeshGeometry | null
): Pick<SpriteRecord, 'sprite' | 'edgeAntialiasShader' | 'textureWidth' | 'textureHeight'> {
  if (!edgeAntialiasGeometry) {
    return {
      sprite: new Sprite(texture),
      edgeAntialiasShader: undefined,
      textureWidth: Math.max(1, texture.width),
      textureHeight: Math.max(1, texture.height)
    }
  }

  const shader = createProjectCanvasEdgeAntialiasShader(texture)
  return {
    sprite: new Mesh<MeshGeometry, Shader>({ geometry: edgeAntialiasGeometry, shader, texture }),
    edgeAntialiasShader: shader,
    textureWidth: 1,
    textureHeight: 1
  }
}

function destroyProjectCanvasSpriteRecord(record: SpriteRecord, releaseSourceTexture: () => void) {
  record.sprite.removeFromParent()
  record.sprite.destroy()
  record.edgeAntialiasShader?.destroy()
  record.edgeAntialiasShader = undefined

  if (record.texture !== record.sourceTexture) {
    destroyProjectCanvasTexture(record.texture, false)
  }
  releaseSourceTexture()
}

function getProjectCanvasTextureScaleMode(): 'linear' {
  return 'linear'
}

/** True when this renderer can upload large sources in strips (WebGL 2, method registered). */
function canProjectCanvasRendererUploadInStrips(app: Application | null) {
  const renderer = app?.renderer as
    | (PixiRendererWithWebGLContext & {
        texture?: { _uploads?: Record<string, unknown> }
      })
    | null
    | undefined
  const uploader = getRegisteredProjectCanvasStripTextureUploader()
  return Boolean(
    uploader &&
    renderer?.context?.webGLVersion === 2 &&
    renderer.texture?._uploads?.[PROJECT_CANVAS_WEBGL_STRIP_UPLOAD_METHOD_ID] === uploader
  )
}

function createProjectCanvasTexture(image: CanvasImageAsset, uploadInStrips = false): Texture {
  const texture = Texture.from(
    {
      resource: image,
      alphaMode: PROJECT_CANVAS_WEBGL_TEXTURE_ALPHA_MODE
    },
    true
  )
  if (uploadInStrips && isCanvasImageBitmapLike(image)) {
    // A decoded bitmap above the strip size goes up in strips (see the upload method). Image
    // elements keep Pixi's single upload: a row range of an element may decode it again.
    const { width, height } = getCanvasImageAssetSize(image)
    const stripSource = texture.source as { uploadMethodId?: string } | null | undefined
    if (stripSource && width * height * 4 > PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_STRIP_BYTES) {
      stripSource.uploadMethodId = PROJECT_CANVAS_WEBGL_STRIP_UPLOAD_METHOD_ID
    }
  }
  // The layer's own residency code (sprite destroy, texture budget) decides what stays on
  // the GPU. Pixi's collector must never unload one of these textures on its own schedule:
  // the decoded input of an uploaded texture is released, so it could not be uploaded again.
  const textureSource = texture.source as { autoGarbageCollect?: boolean } | null | undefined
  if (textureSource) {
    textureSource.autoGarbageCollect = false
  }
  return texture
}

function applyProjectCanvasTextureScaleMode(record: SpriteRecord) {
  const textureSource = (record.sourceTexture ?? record.texture).source as
    { scaleMode?: 'nearest' | 'linear' } | undefined
  if (!textureSource) {
    return
  }

  const nextScaleMode = getProjectCanvasTextureScaleMode()
  if (textureSource.scaleMode !== nextScaleMode) {
    textureSource.scaleMode = nextScaleMode
  }
}

function getProjectCanvasPreviewScreenMaxEdge(
  preview: ProjectCanvasImagePreview,
  stageScale: number
) {
  const safeScale = Math.max(Math.abs(stageScale), PROJECT_CANVAS_MIN_STAGE_SCALE)
  return (
    Math.max(Math.abs(preview.width * preview.scaleX), Math.abs(preview.height * preview.scaleY)) *
    safeScale
  )
}

function isProjectCanvasTinyPreview(preview: ProjectCanvasImagePreview, stageScale: number) {
  return (
    getProjectCanvasPreviewScreenMaxEdge(preview, stageScale) <=
    PROJECT_CANVAS_WEBGL_TINY_PREVIEW_SCREEN_EDGE_PX
  )
}

/**
 * False only when the GPU copy of a texture is known to be gone: Pixi keeps one entry per
 * renderer in `_gpuData` from the upload until an unload. Without that field (another Pixi
 * build, a test double) nothing is known, and the copy counts as intact.
 */
function hasProjectCanvasTextureGpuCopy(textureSource: object): boolean {
  const gpuData = (textureSource as { _gpuData?: unknown })._gpuData
  if (!gpuData || typeof gpuData !== 'object') {
    return true
  }
  for (const key in gpuData) {
    if ((gpuData as Record<string, unknown>)[key]) {
      return true
    }
  }
  return false
}

/**
 * Tracks an image drawn tiny (24 px or less on screen) that grows back (48 px or more).
 *
 * A texture whose decoded pixels were released after the upload lives only on the GPU, and
 * nothing unloads it there (Pixi's collector is off): it is kept. Only when its GPU copy is
 * really gone does the function return true; the caller then has the level decoded again and
 * swaps the texture when the new one is ready. A zoom cycle therefore reads no file.
 *
 * A texture whose input is still alive (a provided image, an image element) is unloaded and
 * uploaded again from that input on the next draw, but only on the preview path: that is the
 * fix for textures that turned black after a rapid resize (a resize preview). A zoom through
 * the stage scale leaves it alone.
 */
function refreshProjectCanvasTextureAfterTinyPreview(
  record: SpriteRecord,
  preview: ProjectCanvasImagePreview,
  stageScale: number,
  path: 'preview' | 'reconcile'
): boolean {
  const screenMaxEdge = getProjectCanvasPreviewScreenMaxEdge(preview, stageScale)
  if (screenMaxEdge <= PROJECT_CANVAS_WEBGL_TINY_PREVIEW_SCREEN_EDGE_PX) {
    record.sawTinyPreview = true
    return false
  }

  if (
    !record.sawTinyPreview ||
    screenMaxEdge < PROJECT_CANVAS_WEBGL_TINY_PREVIEW_RECOVERY_SCREEN_EDGE_PX
  ) {
    return false
  }

  record.sawTinyPreview = false
  const textureSource = (record.sourceTexture ?? record.texture).source as
    { destroyed?: boolean; resource?: unknown; unload?: () => void } | undefined
  if (!textureSource || textureSource.destroyed) {
    return false
  }
  if (isProjectCanvasDecodedImageReleased(textureSource.resource)) {
    return !hasProjectCanvasTextureGpuCopy(textureSource)
  }
  if (path === 'preview' && typeof textureSource.unload === 'function') {
    textureSource.unload()
  }
  return false
}

function getProjectCanvasRenderDeviceScale(quality: ProjectCanvasRenderQuality = 'full') {
  const baseDpr =
    typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
      ? Math.min(2, Math.max(1, window.devicePixelRatio || 1))
      : 1
  return resolveProjectCanvasRenderDpr(baseDpr, quality)
}

/** False on a screen whose full resolution is already the lowered one: nothing to decide. */
function canProjectCanvasLowerRenderResolution() {
  return (
    getProjectCanvasRenderDeviceScale('interactive') < getProjectCanvasRenderDeviceScale('full')
  )
}

const areProjectCanvasWebGLMetricsEqual = areProjectCanvasWebGLRuntimeMetricsEqual

function getProjectCanvasWebGLErrorName(
  gl: ProjectCanvasWebGLRenderingContext,
  errorCode: number
): string {
  switch (errorCode) {
    case gl.INVALID_ENUM:
      return 'INVALID_ENUM'
    case gl.INVALID_VALUE:
      return 'INVALID_VALUE'
    case gl.INVALID_OPERATION:
      return 'INVALID_OPERATION'
    case gl.INVALID_FRAMEBUFFER_OPERATION:
      return 'INVALID_FRAMEBUFFER_OPERATION'
    case gl.OUT_OF_MEMORY:
      return 'OUT_OF_MEMORY'
    case gl.CONTEXT_LOST_WEBGL:
      return 'CONTEXT_LOST_WEBGL'
    default:
      return `UNKNOWN_${errorCode}`
  }
}

function getProjectCanvasWebGLRuntimeFailure(app: Application | null): Error | null {
  const renderer = app?.renderer as PixiRendererWithWebGLContext | undefined
  const gl = renderer?.gl ?? renderer?.context?.gl
  if (!gl || typeof gl.getError !== 'function') {
    return null
  }

  let errorCode: number = gl.NO_ERROR
  try {
    errorCode = gl.getError()
  } catch {
    return null
  }

  if (errorCode === gl.NO_ERROR) {
    return null
  }

  return new Error(
    `WebGL renderer reported ${getProjectCanvasWebGLErrorName(gl, errorCode)} (${errorCode}).`
  )
}

function shouldUseAnonymousCrossOrigin(src: string): boolean {
  return /^https?:\/\//i.test(src)
}

function shouldLoadSourceTexture(
  item: CanvasImageItem,
  image: CanvasImageAsset | null | undefined,
  stageScale: number,
  options: {
    force?: boolean
    isVisible?: boolean
    sourceTextureByteSize?: number
    residentTextureBytes?: number
    existingTextureBytes?: number
    residentTextureBudgetBytes?: number
  } = {}
) {
  return resolveCanvasImageLodDecision({
    item,
    image,
    stageScale,
    forceSource: options.force,
    isVisible: options.isVisible,
    sourceTextureByteSize: options.sourceTextureByteSize,
    residentTextureBytes: options.residentTextureBytes,
    existingTextureBytes: options.existingTextureBytes,
    residentTextureBudgetBytes: options.residentTextureBudgetBytes,
    deviceScale: getProjectCanvasRenderDeviceScale()
  }).shouldUseSourceTexture
}

function shouldForceSelectedSourceTextureUpgrade(
  itemId: string,
  selectedIds: ReadonlySet<string> | undefined,
  stageScale: number
) {
  const safeScale = Math.max(Math.abs(stageScale), PROJECT_CANVAS_MIN_STAGE_SCALE)
  if (safeScale <= PROJECT_CANVAS_WEBGL_SOURCE_OVERVIEW_MAX_SCALE) {
    return false
  }

  return isCanvasImageSelectedSourceUpgradeEligible(
    itemId,
    selectedIds,
    PROJECT_CANVAS_WEBGL_SELECTED_PROTECTED_LIMIT
  )
}

async function loadImageElementDirect(
  src: string,
  options: { crossOrigin?: 'anonymous' | null; signal?: AbortSignal } = {}
): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    let settled = false
    const stopBrowserLoad = () => {
      image.onload = null
      image.onerror = null
      if (image.src) image.src = ''
    }
    const timeoutId = window.setTimeout(() => {
      settle(() => {
        stopBrowserLoad()
        reject(new Error('Timed out loading image element.'))
      })
    }, PROJECT_CANVAS_WEBGL_IMAGE_ELEMENT_LOAD_TIMEOUT_MS)
    const settle = (callback: () => void) => {
      if (settled) {
        return
      }

      settled = true
      window.clearTimeout(timeoutId)
      image.onload = null
      image.onerror = null
      options.signal?.removeEventListener('abort', abort)
      callback()
    }
    const abort = () => {
      settle(() => {
        stopBrowserLoad()
        reject(new DOMException('Image load aborted.', 'AbortError'))
      })
    }
    if (options.signal?.aborted) {
      abort()
      return
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.crossOrigin) {
      image.crossOrigin = options.crossOrigin
    }
    image.onload = () => settle(() => resolve(image))
    image.onerror = () =>
      settle(() => reject(new Error('Failed to load downscaled source texture.')))
    image.src = src
  })
}

async function loadImageElement(
  src: string,
  options: {
    crossOrigin?: 'anonymous' | null
    isCurrent?: () => boolean
    signal?: AbortSignal
  } = {}
): Promise<CanvasImageAsset> {
  if (canReadCanvasLocalImageSource(src)) {
    let blob: Blob | null = null
    try {
      blob = await readCanvasLocalImageBlobFromSource(src, undefined, {
        signal: options.signal
      })
    } catch (error) {
      if (options.signal?.aborted || (error as { name?: string } | null)?.name === 'AbortError') {
        throw error
      }
    }
    if (options.signal?.aborted) {
      throw new DOMException('Image load aborted.', 'AbortError')
    }
    if (options.isCurrent?.() === false) {
      throw new Error('Image load request is stale.')
    }
    if (blob && typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob, {
          premultiplyAlpha: PROJECT_CANVAS_IMAGE_BITMAP_PREMULTIPLY_ALPHA
        })
        if (options.signal?.aborted || options.isCurrent?.() === false) {
          bitmap.close()
          throw new DOMException('Image load aborted.', 'AbortError')
        }
        return bitmap
      } catch (error) {
        if (options.signal?.aborted || (error as { name?: string } | null)?.name === 'AbortError') {
          throw error
        }
        // Fall through to the authorized image-element path for formats that the
        // browser can display but ImageBitmap cannot decode.
      }
    }
    const authorizedSource = await resolveAuthorizedCanvasLocalMediaSourceUrl(src)
    if (!authorizedSource) {
      throw new Error('Local image source is not authorized.')
    }
    if (options.isCurrent?.() === false) {
      throw new Error('Image load request is stale.')
    }
    return loadImageElementDirect(authorizedSource, options)
  }

  return loadImageElementDirect(src, options)
}

function resolveBoundedSourceTextureSize(width: number, height: number) {
  const safeWidth = Math.max(1, Math.round(width))
  const safeHeight = Math.max(1, Math.round(height))
  const maxSide = Math.max(safeWidth, safeHeight)
  const uploadMaxSide = Math.max(
    1,
    Math.floor(Math.sqrt(PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES / 4))
  )
  const targetMaxSide = Math.min(PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE, uploadMaxSide)
  const sideScale = maxSide > targetMaxSide ? targetMaxSide / maxSide : 1
  let targetWidth = Math.max(1, Math.round(safeWidth * sideScale))
  let targetHeight = Math.max(1, Math.round(safeHeight * sideScale))
  const byteSize = targetWidth * targetHeight * 4

  if (byteSize > PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES) {
    const byteScale = Math.sqrt(PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES / byteSize)
    targetWidth = Math.max(1, Math.floor(targetWidth * byteScale))
    targetHeight = Math.max(1, Math.floor(targetHeight * byteScale))
  }

  return {
    width: targetWidth,
    height: targetHeight
  }
}

function estimateSourceTextureByteSize(
  item: CanvasImageItem,
  image: CanvasImageAsset | null | undefined
) {
  const imageSize = getCanvasImageAssetSize(image)
  const sourceWidth = item.sourceWidth ?? imageSize.width ?? item.width
  const sourceHeight = item.sourceHeight ?? imageSize.height ?? item.height
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return undefined
  }

  const targetSize = resolveBoundedSourceTextureSize(sourceWidth, sourceHeight)
  return targetSize.width * targetSize.height * 4
}

function getCanvasThumbnailLevelTextureByteSize(level: CanvasImageThumbnailLevel): number {
  const width =
    Number.isFinite(level.width) && level.width > 0 ? Math.round(level.width) : level.maxSide
  const height =
    Number.isFinite(level.height) && level.height > 0 ? Math.round(level.height) : level.maxSide
  return Math.max(1, width) * Math.max(1, height) * 4
}

function getCanvasThumbnailLodTextureBudgetBytes(residentCandidateImageCount: number): number {
  const residentCount = Math.min(
    PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT,
    Math.max(1, Math.floor(residentCandidateImageCount || 1))
  )
  return (
    (PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES *
      PROJECT_CANVAS_WEBGL_THUMBNAIL_LOD_TEXTURE_BUDGET_RATIO) /
    residentCount
  )
}

function pickBudgetedCanvasThumbnailLevel(
  thumbnailSet: CanvasImageThumbnailSet,
  requestedMaxSide: number,
  residentCandidateImageCount: number
) {
  const targetLevel = pickBestCanvasThumbnailLevel(thumbnailSet, requestedMaxSide)
  if (!targetLevel) {
    return null
  }

  const maxTextureBytes = getCanvasThumbnailLodTextureBudgetBytes(residentCandidateImageCount)
  const sortedLevels = [...thumbnailSet.levels].sort((left, right) => left.maxSide - right.maxSide)
  const budgetedLevels = sortedLevels.filter((level) => {
    return (
      level.maxSide <= targetLevel.maxSide &&
      getCanvasThumbnailLevelTextureByteSize(level) <= maxTextureBytes
    )
  })

  return budgetedLevels[budgetedLevels.length - 1] ?? sortedLevels[0] ?? null
}

function resolveCanvasImageThumbnailLodLevel(
  item: CanvasImageItem,
  image: CanvasImageAsset | null | undefined,
  stageScale: number,
  options: {
    currentThumbnailSrc?: string | null
    residentCandidateImageCount?: number
  } = {}
) {
  if (!isCanvasThumbnailSetFresh(item.thumbnailSet, item.sourceIdentity)) {
    return null
  }

  const imageSize = getCanvasImageAssetSize(image)
  const previewMaxSide =
    Number.isFinite(imageSize.width) && Number.isFinite(imageSize.height)
      ? Math.max(imageSize.width, imageSize.height)
      : 0
  const safeScale = Math.max(Math.abs(stageScale), PROJECT_CANVAS_MIN_STAGE_SCALE)
  const projectedMaxSide =
    Math.max(Math.abs(item.width * item.scaleX), Math.abs(item.height * item.scaleY)) * safeScale
  const deviceScale = getProjectCanvasRenderDeviceScale()
  const requestedMaxSide = Math.ceil(
    Math.max(
      previewMaxSide,
      projectedMaxSide * deviceScale * PROJECT_CANVAS_WEBGL_THUMBNAIL_LOD_SCREEN_GAIN
    )
  )
  const level = pickBudgetedCanvasThumbnailLevel(
    item.thumbnailSet,
    requestedMaxSide,
    options.residentCandidateImageCount ?? 1
  )

  if (!level?.src || level.src === options.currentThumbnailSrc) {
    return null
  }

  if (!options.currentThumbnailSrc && level.maxSide <= previewMaxSide) {
    return null
  }

  return level
}

async function loadBoundedSourceTextureFromUrl({
  src,
  sourceWidth,
  sourceHeight,
  signal
}: {
  src: string
  sourceWidth: number
  sourceHeight: number
  signal?: AbortSignal
}): Promise<CanvasImageAsset | null> {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') {
    return null
  }

  const targetSize = resolveBoundedSourceTextureSize(sourceWidth, sourceHeight)
  if (!canUploadProjectCanvasTexture(targetSize.width * targetSize.height * 4)) {
    return null
  }

  if (signal?.aborted) throw new DOMException('Image decode aborted.', 'AbortError')
  const isLocalImageSource = /^(?:file:|local-media:)/i.test(src)
  const localBlob = isLocalImageSource
    ? await readCanvasLocalImageBlobFromSource(src, undefined, { signal })
    : null
  if (signal?.aborted) throw new DOMException('Image decode aborted.', 'AbortError')
  if (isLocalImageSource && !localBlob) {
    throw new Error('Local image source is not authorized or could not be read.')
  }
  let blob = localBlob
  if (!blob) {
    const response = await fetch(src, { signal })
    if (signal?.aborted) throw new DOMException('Image decode aborted.', 'AbortError')
    if (!response.ok && response.status !== 0) {
      throw new Error(`Failed to fetch bounded source texture: ${response.status}`)
    }

    blob = await response.blob()
    if (signal?.aborted) throw new DOMException('Image decode aborted.', 'AbortError')
  }

  if (signal?.aborted) throw new DOMException('Image decode aborted.', 'AbortError')
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: targetSize.width,
    resizeHeight: targetSize.height,
    resizeQuality: 'high',
    premultiplyAlpha: PROJECT_CANVAS_IMAGE_BITMAP_PREMULTIPLY_ALPHA
  })
  return downscaleSourceTextureForWebGL(bitmap, { imageBitmapOwnership: 'owned', signal })
}

async function downscaleSourceTextureForWebGL(
  image: CanvasImageAsset,
  {
    imageBitmapOwnership,
    signal
  }: { imageBitmapOwnership: 'owned' | 'borrowed'; signal?: AbortSignal }
): Promise<CanvasImageAsset> {
  let result = image
  let transferred = false
  const checkAborted = () => {
    if (signal?.aborted) throw new DOMException('Image resize aborted.', 'AbortError')
  }
  try {
    checkAborted()
    const { width, height } = getCanvasImageAssetSize(image)
    if (Math.max(width, height) > PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE) {
      const target = resolveBoundedSourceTextureSize(width, height)
      if (typeof createImageBitmap === 'function') {
        try {
          result = await createImageBitmap(image, {
            resizeWidth: target.width,
            resizeHeight: target.height,
            resizeQuality: 'high',
            premultiplyAlpha: PROJECT_CANVAS_IMAGE_BITMAP_PREMULTIPLY_ALPHA
          })
        } catch {
          // Fall through to canvas downscaling when ImageBitmap resize is unavailable.
        }
        checkAborted()
      }
      if (result === image) {
        const canvas = document.createElement('canvas')
        canvas.width = target.width
        canvas.height = target.height
        const context = canvas.getContext('2d')
        if (!context || typeof canvas.toBlob !== 'function') {
          throw new Error('Source texture downscaling is unavailable.')
        }
        context.imageSmoothingEnabled = true
        context.imageSmoothingQuality = 'high'
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        const blob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob(resolve, 'image/webp', 0.92)
        })
        checkAborted()
        if (!blob || typeof URL.createObjectURL !== 'function') {
          throw new Error('Failed to encode downscaled source texture.')
        }
        const objectUrl = URL.createObjectURL(blob)
        try {
          result = await loadImageElementDirect(objectUrl, { signal })
        } finally {
          URL.revokeObjectURL(objectUrl)
        }
      }
    }
    checkAborted()
    const resultSize = getCanvasImageAssetSize(result)
    if (
      resultSize.width <= 0 ||
      resultSize.height <= 0 ||
      Math.max(resultSize.width, resultSize.height) >
        PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE ||
      !canUploadProjectCanvasTexture(resultSize.width * resultSize.height * 4)
    ) {
      throw new Error('Decoded source texture exceeds WebGL bounds or has no pixels.')
    }
    transferred = true
    return result
  } finally {
    // A resize transfers only its output; cancellation also disposes late completions.
    if (imageBitmapOwnership === 'owned' && (!transferred || result !== image)) {
      closeCanvasImageAssetIfPossible(image)
    }
    if (!transferred && result !== image) {
      closeCanvasImageAssetIfPossible(result)
    }
  }
}

async function loadBoundedSourceTextureViaImageElement({
  src,
  useAnonymousCrossOrigin,
  signal
}: {
  src: string
  useAnonymousCrossOrigin: boolean
  signal?: AbortSignal
}): Promise<CanvasImageAsset> {
  const image = await loadImageElement(src, {
    crossOrigin: useAnonymousCrossOrigin ? 'anonymous' : null,
    signal
  })
  return downscaleSourceTextureForWebGL(image, { imageBitmapOwnership: 'owned', signal })
}

type SpatialTileReconcileInput = {
  item: CanvasImageItem
  renderItem: ProjectCanvasRenderableImage
  world: Container
  generation: number
}

const ProjectCanvasWebGLImageLayer = forwardRef<
  ProjectCanvasWebGLImageLayerHandle,
  ProjectCanvasWebGLImageLayerProps
>(function ProjectCanvasWebGLImageLayer(
  {
    items,
    selectedIds,
    stagePos,
    stageScale,
    stageSize,
    isViewportInteracting = false,
    isPerformanceThrottled = false,
    onReadyChange,
    onResidentIdsChange,
    onResolvedIdsChange,
    onFailedIdsChange,
    onMetricsChange
  }: ProjectCanvasWebGLImageLayerProps,
  ref
) {
  const stagePosX = stagePos.x
  const stagePosY = stagePos.y
  const hostRef = useRef<HTMLDivElement | null>(null)
  const appRef = useRef<Application | null>(null)
  const worldRef = useRef<Container | null>(null)
  const imageCacheRef = useRef(new Map<string, CachedImageRecord>())
  const thumbnailCacheRef = useRef(new Map<string, CachedImageRecord>())
  const failedLoadSrcByIdRef = useRef(new Map<string, string>())
  const failedSourceUpgradeSrcByIdRef = useRef(new Map<string, string>())
  const skippedSourceUpgradeSrcByIdRef = useRef(new Map<string, string>())
  const pendingLoadsRef = useRef(new Set<string>())
  const pendingLoadSrcByIdRef = useRef(new Map<string, string>())
  const pendingLoadRequestTokenByIdRef = useRef(new Map<string, CanvasImageRequestToken>())
  const pendingLoadCancelByTokenRef = useRef(new Map<number, () => void>())
  const pendingThumbnailLoadSrcByIdRef = useRef(new Map<string, string>())
  const thumbnailLoadRevisionByIdRef = useRef(new Map<string, string>())
  const thumbnailLoadGenerationByIdRef = useRef(new Map<string, number>())
  // Keep generations globally unique so removed item ids can be forgotten without
  // allowing a late callback to match a future item that reuses the same id.
  const nextThumbnailLoadGenerationRef = useRef(1)
  const thumbnailLoadAbortByIdRef = useRef(new Map<string, AbortController>())
  const failedThumbnailLoadSrcByIdRef = useRef(new Map<string, string>())
  const failedThumbnailLoadRevisionByIdRef = useRef(new Map<string, string>())
  const thumbnailLoadQueueRef = useRef<ThumbnailLoadQueueEntry[]>([])
  const activeThumbnailLoadCountRef = useRef(0)
  const initialLoadQueueRef = useRef<ImageLoadQueueEntry[]>([])
  const activeInitialLoadCountRef = useRef(0)
  const sourceUpgradeQueueRef = useRef<ImageLoadQueueEntry[]>([])
  const sourceUpgradeEligibleIdsRef = useRef(new Set<string>())
  const activeSourceUpgradeSrcByIdRef = useRef(new Map<string, string>())
  const activeSourceUpgradeRequestTokenByIdRef = useRef(new Map<string, CanvasImageRequestToken>())
  const activeSourceUpgradeCountRef = useRef(0)
  const spriteRecordsRef = useRef(new Map<string, SpriteRecord>())
  const spriteReconcileGenerationRef = useRef(0)
  const spriteReconcileMutationStatsRef = useRef<SpriteReconcileMutationStats>({
    generation: 0,
    removedBaselineCount: 0
  })
  const itemReconcileSnapshotByIdRef = useRef(
    new Map<string, ProjectCanvasWebGLItemReconcileSnapshot>()
  )
  const imageIdentityIdsRef = useRef(new WeakMap<object, number>())
  const nextImageIdentityIdRef = useRef(1)
  const sharedTexturePoolRef = useRef(new CanvasImageSharedResourcePool<Texture>())
  // Set when the renderer can run the edge-antialias program (WebGL 2). On a WebGL 1 context
  // it stays null: the drawing buffer has no multisampling, so rotated images keep hard edges.
  const edgeAntialiasGeometryRef = useRef<MeshGeometry | null>(null)
  // Only used when the renderer cannot upload eagerly: the texture then keeps its decoded
  // input alive, because Pixi uploads it on a later draw.
  const textureDecodedAssetRef = useRef(new WeakMap<Texture, CachedImageRecord>())
  const eagerlyUploadedTexturesRef = useRef(new WeakSet<Texture>())
  const largeTextureUploadPacerRef = useRef<ProjectCanvasLargeTextureUploadPacer>({
    sync: null,
    startedAt: 0,
    bytesThisFrame: 0,
    uploadMsThisFrame: 0,
    uploadMsPerByte: 0,
    fencePending: false,
    waiting: false
  })
  const largeTextureUploadFrameRef = useRef<number | null>(null)
  // Items whose texture has to be replaced by a fresh decode of the same level, and the
  // generation that the replacing cache record gets.
  const pendingTextureReacquireIdsRef = useRef(new Set<string>())
  const textureGenerationByIdRef = useRef(new Map<string, number>())
  const decodedRecordsByImageRef = useRef(new Map<object, Set<CachedImageRecord>>())
  const nextDecodedAssetReleaseIdRef = useRef(1)
  const sharedTextureByteTrackerRef = useRef(new CanvasImageSharedResourceByteTracker())
  const imageLoadRequestTokensRef = useRef(new CanvasImageRequestTokenTracker())
  const sharedDecodedImagePoolRef = useRef(
    new CanvasImageAsyncSharedResourcePool<CanvasImageAsset | null>()
  )
  const sharedDecodeBudgetReservationsRef = useRef(new CanvasImageSharedReservationTracker())
  // Lifetime counters for the metrics snapshot: textures re-acquired after a loss, and image
  // loads started (each one reads a file or URL and decodes it).
  const textureReacquireCountRef = useRef(0)
  const imageFileReadCountRef = useRef(0)
  const runtimeGenerationRef = useRef(0)
  const releaseManagerRef = useRef(new CanvasImageReleaseManager())
  const objectUrlReleaseHandlesRef = useRef(new Map<string, CanvasImageReleaseHandle>())
  const spatialTileNativeRegionBackendRef = useRef(
    createCanvasSpatialTileNativeRegionBackendFromThumbnailBridge(
      (typeof window !== 'undefined' ? window.api?.svcCanvasThumbnail : undefined) ?? {},
      { sourcePath: '', maxOutputPixels: 4 * 1024 * 1024, maxOutputBytes: 32 * 1024 * 1024 }
    )
  )
  const spatialTileWorkerClientRef = useRef(
    createCanvasSpatialTileWorkerClient({
      nativeRegionBackend: spatialTileNativeRegionBackendRef.current,
      nativeRegionEnabled: PROJECT_CANVAS_WEBGL_SPATIAL_TILE_ENABLED
    })
  )
  const spatialTileSchedulerRef = useRef(
    new CanvasSpatialTileScheduler(spatialTileWorkerClientRef.current)
  )
  const spatialTileResourceManagerRef = useRef(new CanvasSpatialTileResourceManager())
  const spatialTileRuntimeByIdRef = useRef(new Map<string, SpatialTileItemRuntime>())
  const spatialTileSourceBlobByKeyRef = useRef(new Map<string, Promise<Blob | null>>())
  const spatialTilePresentationAbortByIdRef = useRef(new Map<string, AbortController>())
  const spatialTilePresentationTaskByIdRef = useRef(new Map<string, Promise<void>>())
  const spatialTilePresentationSourceKeyByIdRef = useRef(new Map<string, string>())
  const spatialTilePresentationGenerationByIdRef = useRef(new Map<string, number>())
  const spatialTilePresentationVisibleTileCountRef = useRef(new Map<string, number>())
  const spatialTilePresentationPrefetchTileCountRef = useRef(new Map<string, number>())
  const spatialTilePresentationTextureBytesByIdRef = useRef(new Map<string, number>())
  const spatialTilePresentationBudgetReservationIdsRef = useRef(new Map<string, string>())
  const spatialTileUploadReservationIdsRef = useRef(new Map<string, Set<string>>())
  const objectUrlRegistryConfiguredRef = useRef(false)
  const resourceBudgetTrackerRef = useRef(
    new CanvasImageResourceBudgetTracker(getProjectCanvasWebGLResourceBudgetLimits(true))
  )
  const decodedRecordTouchCounterRef = useRef(0)
  const unusedDecodeExpiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const textureBudgetEvictionCountRef = useRef(0)
  const previewStateRef = useRef(new Map<string, ProjectCanvasImagePreview>())
  const renderItemsRef = useRef(new Map<string, ProjectCanvasRenderableImage>())
  const currentItemsRef = useRef(items)
  const currentItemIndexesRef = useRef(createProjectCanvasWebGLItemIndexesCache<CanvasImageItem>())
  const currentItemIndexes = currentItemIndexesRef.current(items)
  const currentItemByIdRef = useRef(currentItemIndexes.itemById)
  const currentItemIdsRef = useRef(currentItemIndexes.itemIds)
  const spriteUsageCounterRef = useRef(0)
  const rafRef = useRef<number | null>(null)
  const renderThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const qualityTransitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const renderQualityGovernorRef = useRef(createProjectCanvasRenderQualityGovernor())
  const renderQualityFrameSamplerRef = useRef<number | null>(null)
  const renderQualityRef = useRef<ProjectCanvasRenderQuality>('full')
  const lastRenderAtRef = useRef(0)
  const webglRenderCountRef = useRef(0)
  const webglErrorLastCheckedRenderRef = useRef(0)
  const webglErrorLastCheckedAtRef = useRef(Number.NEGATIVE_INFINITY)
  const webglErrorCheckRequestedRef = useRef(true)
  const webglErrorCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The timed check came due in the middle of a gesture; the first render after it checks.
  const webglErrorCheckAfterGestureRef = useRef(false)
  const displayIntervalProbeFrameRef = useRef<number | null>(null)
  const displayIntervalProbeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const displayIntervalProbeStateRef = useRef<'waiting' | 'running' | 'done' | 'failed'>('waiting')
  const displayIntervalProbeBusyRetryCountRef = useRef(0)
  const activeItemCountRef = useRef(0)
  const stagePosRef = useRef(stagePos)
  const stageScaleRef = useRef(stageScale)
  const stageSizeRef = useRef(stageSize)
  const selectedIdsRef = useRef(selectedIds)
  const residentCandidateIdsRef = useRef<ReadonlySet<string> | null>(null)
  const rendererSizeRef = useRef<{ width: number; height: number } | null>(null)
  const lastAppliedViewportRef = useRef<{ x: number; y: number; scale: number } | null>(null)
  const runtimeFailureHandlerRef = useRef<((error: unknown) => void) | null>(null)
  const viewportReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sourceUpgradeIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sourceUpgradeAllowedAtRef = useRef(0)
  const isViewportInteractingRef = useRef(isViewportInteracting)
  const isPerformanceThrottledRef = useRef(isPerformanceThrottled)
  const metricsReportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hasDeferredMetricsReportRef = useRef(false)
  const imageVersionDeferredTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hasDeferredImageVersionUpdateRef = useRef(false)
  const lastReportedMetricsRef = useRef<ProjectCanvasWebGLImageLayerMetrics | null>(null)
  const spriteReconcileFrameRef = useRef<number | null>(null)
  const imageVersionFrameRef = useRef<number | null>(null)
  const imageElementLoadTimeoutsRef = useRef<Set<number>>(new Set())

  const metricsRef = useRef<ProjectCanvasWebGLImageLayerMetrics>(
    createProjectCanvasWebGLRuntimeMetrics({
      residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
      lastUpdateReason: 'initialize'
    })
  )
  if (!objectUrlRegistryConfiguredRef.current) {
    configureCanvasImageObjectUrlRegistry(PROJECT_CANVAS_WEBGL_OBJECT_URL_BUDGET)
    objectUrlRegistryConfiguredRef.current = true
  }

  const [isInitialized, setIsInitialized] = useState(false)
  const [imageVersion, setImageVersion] = useState(0)
  const [viewportVersion, setViewportVersion] = useState(0)
  selectedIdsRef.current = selectedIds
  isPerformanceThrottledRef.current = isPerformanceThrottled
  const itemSpatialIndex = useMemo(
    () => buildCanvasSpatialIndex(items, getCanvasItemBounds),
    [items]
  )

  useCanvasSpatialIndexLifecycle(itemSpatialIndex, { warmup: true })

  const queueImageVersionFrame = useCallback(() => {
    if (imageVersionFrameRef.current !== null) {
      return
    }

    imageVersionFrameRef.current = window.requestAnimationFrame(() => {
      imageVersionFrameRef.current = null
      setImageVersion((version) => version + 1)
    })
  }, [])

  const scheduleImageVersionUpdate = useCallback(() => {
    const shouldDeferImageVersion =
      isViewportInteractingRef.current || isPerformanceThrottledRef.current
    if (shouldDeferImageVersion) {
      hasDeferredImageVersionUpdateRef.current = true
      if (imageVersionDeferredTimerRef.current === null) {
        const deferMs = isPerformanceThrottledRef.current
          ? PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_IMAGE_VERSION_MAX_DEFER_MS
          : PROJECT_CANVAS_WEBGL_IMAGE_VERSION_INTERACTION_MAX_DEFER_MS
        imageVersionDeferredTimerRef.current = setTimeout(() => {
          imageVersionDeferredTimerRef.current = null
          if (!hasDeferredImageVersionUpdateRef.current) {
            return
          }

          hasDeferredImageVersionUpdateRef.current = false
          queueImageVersionFrame()
        }, deferMs)
      }
      return
    }

    if (imageVersionDeferredTimerRef.current !== null) {
      clearTimeout(imageVersionDeferredTimerRef.current)
      imageVersionDeferredTimerRef.current = null
    }
    hasDeferredImageVersionUpdateRef.current = false
    queueImageVersionFrame()
  }, [queueImageVersionFrame])

  // A local image main could not answer for (503) loads again a few times, later each time: the
  // drive or its breaker may answer by then, and the image should not stay broken.
  const imageLoadRetriesRef = useRef<CanvasImageLoadRetries | null>(null)
  if (!imageLoadRetriesRef.current) {
    imageLoadRetriesRef.current = new CanvasImageLoadRetries((itemId, src) => {
      if (failedLoadSrcByIdRef.current.get(itemId) !== src) return
      failedLoadSrcByIdRef.current.delete(itemId)
      scheduleImageVersionUpdate()
    })
  }
  useEffect(() => () => imageLoadRetriesRef.current?.dispose(), [])

  // One display frame after a large upload: the next one may start (once the GPU finished the
  // previous one). A held-back upload asks for a reconcile pass then.
  const armLargeTextureUploadFrame = useCallback(() => {
    if (largeTextureUploadFrameRef.current !== null) {
      return
    }

    largeTextureUploadFrameRef.current = window.requestAnimationFrame(() => {
      largeTextureUploadFrameRef.current = null
      const pacer = largeTextureUploadPacerRef.current
      resetProjectCanvasTextureUploadFrame(pacer)
      // A gesture ends with a reconcile pass of its own, which retries the held-back upload.
      if (!pacer.waiting || isViewportInteractingRef.current) {
        return
      }
      if (
        !isProjectCanvasLargeTextureUploadReady(
          getProjectCanvasWebGLFenceContext(appRef.current),
          pacer,
          window.performance.now()
        )
      ) {
        armLargeTextureUploadFrame()
        return
      }
      pacer.waiting = false
      setViewportVersion((version) => version + 1)
    })
  }, [])

  // The texture of this item cannot be uploaded again (its decoded input was released).
  // Ask the next reconcile pass to decode the level again; the texture on screen stays
  // until the replacement is uploaded.
  const requestTextureReacquire = useCallback(
    (itemId: string) => {
      if (pendingTextureReacquireIdsRef.current.has(itemId)) {
        return
      }

      textureReacquireCountRef.current += 1
      pendingTextureReacquireIdsRef.current.add(itemId)
      textureGenerationByIdRef.current.set(
        itemId,
        (textureGenerationByIdRef.current.get(itemId) ?? 0) + 1
      )
      scheduleImageVersionUpdate()
    },
    [scheduleImageVersionUpdate]
  )

  const trackRuntimeObjectUrl = useCallback(
    (id: string, objectUrl: string): CanvasImageReleaseHandle => {
      objectUrlReleaseHandlesRef.current.get(id)?.release('replaced')
      const handle = releaseManagerRef.current.trackObjectUrl(id, objectUrl)
      objectUrlReleaseHandlesRef.current.set(id, handle)
      return handle
    },
    []
  )

  const collectResourceRuntimeMetrics = useCallback(() => {
    const releaseMetrics = releaseManagerRef.current.getMetricsSnapshot()
    const objectUrlRegistryMetrics = getCanvasImageObjectUrlRegistryMetrics()
    const budgetMetrics = resourceBudgetTrackerRef.current.getMetricsSnapshot()
    const objectUrlReservationId = 'project-canvas-webgl:object-url-runtime'
    const activeObjectUrlCount = objectUrlRegistryMetrics.activeCount
    if (activeObjectUrlCount > 0) {
      resourceBudgetTrackerRef.current.upsert({
        id: objectUrlReservationId,
        objectUrlCount: activeObjectUrlCount,
        evictable: true,
        visible: true,
        priority: 0,
        lastAccessedAt: window.performance.now()
      })
    } else {
      resourceBudgetTrackerRef.current.remove(objectUrlReservationId)
    }
    const textureBudgetPressureCount = [
      budgetMetrics.pressure.sourceTextureBytes,
      budgetMetrics.pressure.thumbnailTextureBytes,
      budgetMetrics.pressure.gpuTextureBytesTotal
    ].filter((pressure) => pressure === 'over-budget' || pressure === 'at-limit').length
    const tileSchedulerMetrics = spatialTileSchedulerRef.current.getMetrics()
    const tileResourceMetrics = spatialTileResourceManagerRef.current.getMetricsSnapshot()
    let tileEnabledItemCount = 0
    spatialTileRuntimeByIdRef.current.forEach((runtime) => {
      const state = runtime.stateMachine.getState()
      if (state.mode === 'tiled' || state.candidate?.mode === 'tiled') {
        tileEnabledItemCount += 1
      }
    })
    const budgetUsage = budgetMetrics.usage
    const tileVisibleJobs = Array.from(
      spatialTilePresentationVisibleTileCountRef.current.values()
    ).reduce((total, count) => total + count, 0)
    const tilePrefetchJobs = Array.from(
      spatialTilePresentationPrefetchTileCountRef.current.values()
    ).reduce((total, count) => total + count, 0)
    const tileResidentBytes = Array.from(
      spatialTilePresentationTextureBytesByIdRef.current.values()
    ).reduce((total, bytes) => total + bytes, 0)

    return {
      activeObjectUrlCount,
      revokedObjectUrlCount: releaseMetrics.revokedObjectUrlCount,
      activeImageBitmapCount: releaseMetrics.activeImageBitmapCount,
      closedImageBitmapCount: releaseMetrics.closedImageBitmapCount,
      releaseErrorCount: releaseMetrics.releaseErrors.length,
      gpuTextureBytesTotal: budgetUsage.gpuTextureBytesTotal,
      decodedResidentBytes: budgetUsage.decodedResidentBytes,
      decodedInFlightBytes: budgetUsage.decodedInFlightBytes,
      encodedBlobBytes: budgetUsage.encodedBlobBytes,
      gpuUploadBytesInFlight: budgetUsage.gpuUploadBytesInFlight,
      resourceBudgetReservationCount: budgetMetrics.reservationCount,
      resourceBudgetEvictableReservationCount: budgetMetrics.evictableReservationCount,
      activeSourceUpgradeCount: budgetUsage.activeSourceUpgrades,
      thumbnailJobs: activeThumbnailLoadCountRef.current,
      sourceJobs: activeInitialLoadCountRef.current + activeSourceUpgradeCountRef.current,
      residentTextureBudgetPressureCount: textureBudgetPressureCount,
      textureBudgetEvictionCount: textureBudgetEvictionCountRef.current,
      sourceImageCacheCount: imageCacheRef.current.size,
      thumbnailImageCacheCount: thumbnailCacheRef.current.size,
      sourceUpgradeQueueCount: sourceUpgradeQueueRef.current.length,
      thumbnailLoadQueueCount: thumbnailLoadQueueRef.current.length,
      initialLoadQueueCount: initialLoadQueueRef.current.length,
      tileEnabledItemCount,
      tileQueuedCount: tileSchedulerMetrics.queued,
      tileRunningCount: tileSchedulerMetrics.running,
      tileCompletedCount: tileSchedulerMetrics.completed,
      tileCancelledCount: tileSchedulerMetrics.cancelled,
      tileDedupedCount: tileSchedulerMetrics.deduped,
      tileFailedCount: tileSchedulerMetrics.failed,
      tileStaleDisposedCount: tileSchedulerMetrics.staleDisposed,
      tileActiveCount: tileResourceMetrics.activeTileCount,
      tileActiveAssetCount: tileResourceMetrics.activeAssetCount,
      tileDisposedAssetCount: tileResourceMetrics.disposedAssetCount,
      tileDisposeErrorCount: tileResourceMetrics.disposeErrorCount,
      tileVisibleJobs,
      tilePrefetchJobs,
      tileResidentBytes
    }
  }, [])

  const flushMetricsReport = useCallback(
    (options: { force?: boolean } = {}) => {
      if (metricsReportTimerRef.current !== null) {
        clearTimeout(metricsReportTimerRef.current)
        metricsReportTimerRef.current = null
      }

      if (
        (isViewportInteractingRef.current || isPerformanceThrottledRef.current) &&
        !options.force
      ) {
        hasDeferredMetricsReportRef.current = true
        return
      }

      hasDeferredMetricsReportRef.current = false
      const nextMetrics = { ...metricsRef.current, ...collectResourceRuntimeMetrics() }
      if (areProjectCanvasWebGLMetricsEqual(lastReportedMetricsRef.current, nextMetrics)) {
        return
      }
      lastReportedMetricsRef.current = nextMetrics
      onMetricsChange?.(nextMetrics)
    },
    [collectResourceRuntimeMetrics, onMetricsChange]
  )

  const reportMetrics = useCallback(
    (
      patch: Partial<ProjectCanvasWebGLImageLayerMetrics>,
      options: { immediate?: boolean } = {}
    ) => {
      metricsRef.current = { ...metricsRef.current, ...patch, ...collectResourceRuntimeMetrics() }
      if (options.immediate) {
        flushMetricsReport()
        return
      }

      if (metricsReportTimerRef.current !== null) {
        return
      }

      metricsReportTimerRef.current = setTimeout(() => {
        metricsReportTimerRef.current = null
        if (isViewportInteractingRef.current || isPerformanceThrottledRef.current) {
          hasDeferredMetricsReportRef.current = true
          return
        }
        const nextMetrics = { ...metricsRef.current, ...collectResourceRuntimeMetrics() }
        if (areProjectCanvasWebGLMetricsEqual(lastReportedMetricsRef.current, nextMetrics)) {
          return
        }
        lastReportedMetricsRef.current = nextMetrics
        onMetricsChange?.(nextMetrics)
      }, PROJECT_CANVAS_WEBGL_METRICS_THROTTLE_MS)
    },
    [collectResourceRuntimeMetrics, flushMetricsReport, onMetricsChange]
  )

  const getResidentTextureBytes = useCallback(
    () => sharedTextureByteTrackerRef.current.getTotal(),
    []
  )

  const getCanvasImageAssetIdentityKey = useCallback(
    (image: CanvasImageAsset | null | undefined) => {
      if (!image || typeof image !== 'object') {
        return ''
      }

      const existingIdentity = imageIdentityIdsRef.current.get(image)
      if (existingIdentity !== undefined) {
        return existingIdentity
      }

      const nextIdentity = nextImageIdentityIdRef.current
      nextImageIdentityIdRef.current += 1
      imageIdentityIdsRef.current.set(image, nextIdentity)
      return nextIdentity
    },
    []
  )

  const getCanvasImageLoadSource = useCallback(
    (item: CanvasImageItem) => ({
      ...item,
      weakRevisionKey: getCanvasImageAssetIdentityKey(item.image)
    }),
    [getCanvasImageAssetIdentityKey]
  )

  const beginImageLoadToken = useCallback(
    (item: CanvasImageItem) =>
      imageLoadRequestTokensRef.current.begin(item.id, getCanvasImageLoadSource(item)),
    [getCanvasImageLoadSource]
  )
  const isCurrentImageLoadToken = useCallback(
    (token: CanvasImageRequestToken, item: CanvasImageItem) =>
      imageLoadRequestTokensRef.current.isCurrent(token, getCanvasImageLoadSource(item)),
    [getCanvasImageLoadSource]
  )

  const getCanvasImageDecodedByteSize = useCallback(
    (image: CanvasImageAsset | null | undefined) => {
      const { width, height } = getCanvasImageAssetSize(image)
      return estimateCanvasImageTextureBytes(width, height)
    },
    []
  )

  const releaseCachedImageRecord = useCallback(
    (record: CachedImageRecord | undefined, reason: CanvasImageReleaseReason) => {
      if (!record) {
        return
      }

      if (record.decodedAssetReleaseId && record.decodedAssetRefCount > 0) {
        record.decodedAssetRefCount -= 1
        if (record.decodedAssetRefCount > 0) return
        releaseManagerRef.current.release(record.decodedAssetReleaseId, reason)
        resourceBudgetTrackerRef.current.remove(
          `project-canvas-webgl:decoded-resident:${record.decodedAssetReleaseId}`
        )
      }
    },
    []
  )

  const forgetCachedImageRecord = useCallback((record: CachedImageRecord) => {
    const records = decodedRecordsByImageRef.current.get(record.image)
    if (!records) {
      return
    }

    records.delete(record)
    if (records.size === 0) {
      decodedRecordsByImageRef.current.delete(record.image)
    }
  }, [])

  /**
   * The pixels of `image` are in a GPU texture now. Every cache record that holds this decoded
   * object gives up its share, so the bitmap is closed, and the records stay as handles.
   */
  const releaseDecodedImagePixelsAfterUpload = useCallback(
    (image: CanvasImageAsset) => {
      if (isProjectCanvasDecodedImageReleased(image)) {
        return
      }

      const records = decodedRecordsByImageRef.current.get(image)
      if (!records || records.size === 0) {
        // Not a decode this layer owns (for example the item's own preview image).
        return
      }
      if (!pinProjectCanvasDecodedImageSize(image)) {
        return
      }

      releasedProjectCanvasDecodedImages.add(image)
      records.forEach((record) => releaseCachedImageRecord(record, 'uploaded'))
    },
    [releaseCachedImageRecord]
  )

  const destroySharedTexture = useCallback(
    (texture: Texture) => {
      destroyProjectCanvasTexture(texture, true)
      const decodedAsset = textureDecodedAssetRef.current.get(texture)
      textureDecodedAssetRef.current.delete(texture)
      releaseCachedImageRecord(decodedAsset, 'manual')
    },
    [releaseCachedImageRecord]
  )

  const deleteCachedImageRecord = useCallback(
    (
      cache: Map<string, CachedImageRecord>,
      itemId: string,
      reason: CanvasImageReleaseReason = 'manual'
    ) => {
      const record = cache.get(itemId)
      if (!record) {
        return
      }

      releaseCachedImageRecord(record, reason)
      forgetCachedImageRecord(record)
      cache.delete(itemId)
    },
    [forgetCachedImageRecord, releaseCachedImageRecord]
  )

  const clearCachedImageRecords = useCallback(
    (cache: Map<string, CachedImageRecord>, reason: CanvasImageReleaseReason) => {
      cache.forEach((record) => {
        releaseCachedImageRecord(record, reason)
        forgetCachedImageRecord(record)
      })
      cache.clear()
    },
    [forgetCachedImageRecord, releaseCachedImageRecord]
  )

  const pruneDecodedPixelRecordsRef = useRef<() => void>(() => undefined)

  /**
   * Bounds the decoded images that are held on the CPU side. A decode that is on the GPU was
   * released at its upload and costs nothing here. What is left is (a) decodes waiting for
   * the next reconcile pass or for their turn in a batched sprite creation, which are kept,
   * and (b) decodes no pass wants any more, which are a small LRU that also expires (a timer
   * calls this function again when the oldest is due). Everything together stays
   * under the hard limit; the newest decode is never evicted, so a pass always has one to
   * upload and the queue cannot starve.
   */
  const pruneDecodedPixelRecords = useCallback(() => {
    const generation = spriteReconcileGenerationRef.current
    const holders: CachedImageRecord[] = []
    const collect = (record: CachedImageRecord) => {
      // refCount 0: released after upload. refCount > 1: kept alive by a texture.
      if (record.decodedAssetReleaseId && record.decodedAssetRefCount === 1) {
        holders.push(record)
      }
    }
    imageCacheRef.current.forEach(collect)
    thumbnailCacheRef.current.forEach(collect)
    if (holders.length === 0) {
      if (unusedDecodeExpiryTimerRef.current !== null) {
        clearTimeout(unusedDecodeExpiryTimerRef.current)
        unusedDecodeExpiryTimerRef.current = null
      }
      return
    }

    const evict = (record: CachedImageRecord) => {
      const cache =
        record.cacheKind === 'source' ? imageCacheRef.current : thumbnailCacheRef.current
      if (cache.get(record.itemId) === record) {
        deleteCachedImageRecord(cache, record.itemId, 'budget-pressure')
      }
    }
    const isUnused = (record: CachedImageRecord) =>
      record.createdGeneration < generation && record.wantedGeneration !== generation
    const byRecency = (left: CachedImageRecord, right: CachedImageRecord) =>
      right.lastTouchedAt - left.lastTouchedAt

    const now = window.performance.now()
    const kept: CachedImageRecord[] = []
    let unusedCount = 0
    let unusedBytes = 0
    let nextExpiryAt = Number.POSITIVE_INFINITY
    holders
      .filter((record) => {
        if (isUnused(record)) {
          return true
        }
        record.unusedSinceMs = null
        kept.push(record)
        return false
      })
      .sort(byRecency)
      .forEach((record) => {
        record.unusedSinceMs ??= now
        const expiresAt = record.unusedSinceMs + PROJECT_CANVAS_WEBGL_UNUSED_DECODE_MAX_AGE_MS
        const bytes = getCanvasImageDecodedByteSize(record.image)
        if (
          now < expiresAt &&
          unusedCount < PROJECT_CANVAS_WEBGL_UNUSED_DECODE_LRU_MAX_ENTRIES &&
          unusedBytes + bytes <= PROJECT_CANVAS_WEBGL_UNUSED_DECODE_LRU_MAX_BYTES
        ) {
          unusedCount += 1
          unusedBytes += bytes
          nextExpiryAt = Math.min(nextExpiryAt, expiresAt)
          kept.push(record)
          return
        }
        evict(record)
      })

    if (unusedDecodeExpiryTimerRef.current !== null) {
      clearTimeout(unusedDecodeExpiryTimerRef.current)
      unusedDecodeExpiryTimerRef.current = null
    }
    if (Number.isFinite(nextExpiryAt)) {
      unusedDecodeExpiryTimerRef.current = setTimeout(
        () => {
          unusedDecodeExpiryTimerRef.current = null
          pruneDecodedPixelRecordsRef.current()
          reportMetrics({})
        },
        Math.max(0, nextExpiryAt - now) + 1
      )
    }

    let totalBytes = kept.reduce(
      (total, record) => total + getCanvasImageDecodedByteSize(record.image),
      0
    )
    if (totalBytes <= PROJECT_CANVAS_WEBGL_DECODED_RESIDENT_BUDGET_BYTES) {
      return
    }
    // Over the hard limit: oldest first, unused before waiting ones, never the newest.
    const newest = kept.reduce((latest, record) =>
      record.lastTouchedAt > latest.lastTouchedAt ? record : latest
    )
    const evictionOrder = [
      ...kept.filter(isUnused).sort(byRecency).reverse(),
      ...kept
        .filter((record) => !isUnused(record))
        .sort(byRecency)
        .reverse()
    ]
    for (const record of evictionOrder) {
      if (totalBytes <= PROJECT_CANVAS_WEBGL_DECODED_RESIDENT_BUDGET_BYTES) {
        break
      }
      if (record === newest) {
        continue
      }
      totalBytes -= getCanvasImageDecodedByteSize(record.image)
      evict(record)
    }
  }, [deleteCachedImageRecord, getCanvasImageDecodedByteSize, reportMetrics])
  pruneDecodedPixelRecordsRef.current = pruneDecodedPixelRecords

  const pruneDecodedImageCacheForResidentTargets = useCallback(
    ({
      cache,
      liveIds,
      residentTargetIds,
      reason = 'budget-pressure'
    }: {
      cache: Map<string, CachedImageRecord>
      liveIds: ReadonlySet<string>
      residentTargetIds: ReadonlySet<string>
      reason?: CanvasImageReleaseReason
    }) => {
      for (const itemId of Array.from(cache.keys())) {
        if (!liveIds.has(itemId)) {
          deleteCachedImageRecord(cache, itemId, 'removed')
        }
      }

      if (cache.size <= PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT) {
        return
      }

      for (const itemId of Array.from(cache.keys())) {
        if (cache.size <= PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT) {
          return
        }
        if (!residentTargetIds.has(itemId)) {
          deleteCachedImageRecord(cache, itemId, reason)
        }
      }
    },
    [deleteCachedImageRecord]
  )

  const setCachedImageRecord = useCallback(
    ({
      cache,
      cacheKind,
      itemId,
      image,
      src,
      sourceRevisionKey,
      providedImageIdentityKey,
      imageBitmapOwnership = 'borrowed',
      decodedAssetRelease,
      reason = 'replaced'
    }: {
      cache: Map<string, CachedImageRecord>
      cacheKind: 'source' | 'thumbnail'
      itemId: string
      image: CanvasImageAsset
      src: string
      sourceRevisionKey: string
      providedImageIdentityKey: number | string
      imageBitmapOwnership?: 'owned' | 'borrowed'
      decodedAssetRelease?: () => void
      reason?: CanvasImageReleaseReason
    }) => {
      const existing = cache.get(itemId)
      if (
        existing?.image === image &&
        existing.src === src &&
        existing.sourceRevisionKey === sourceRevisionKey &&
        existing.providedImageIdentityKey === providedImageIdentityKey
      ) {
        decodedAssetRelease?.()
        return existing
      }

      releaseCachedImageRecord(existing, reason)
      if (existing) {
        forgetCachedImageRecord(existing)
      }
      let decodedAssetReleaseId: string | undefined
      if (
        decodedAssetRelease ||
        (imageBitmapOwnership === 'owned' && isCanvasImageBitmapLike(image))
      ) {
        decodedAssetReleaseId = `${getProjectCanvasCachedImageReleaseId(
          cacheKind,
          'imageBitmap',
          itemId,
          sourceRevisionKey
        )}:${nextDecodedAssetReleaseIdRef.current++}`
        if (decodedAssetRelease) {
          releaseManagerRef.current.trackLease(decodedAssetReleaseId, decodedAssetRelease)
        } else if (isCanvasImageBitmapLike(image)) {
          releaseManagerRef.current.trackImageBitmap(
            decodedAssetReleaseId,
            image,
            imageBitmapOwnership
          )
        }
      }

      const record: CachedImageRecord = {
        image,
        src,
        sourceRevisionKey,
        providedImageIdentityKey,
        imageBitmapOwnership,
        cacheKind,
        itemId,
        decodedAssetReleaseId,
        decodedAssetRefCount: 1,
        textureGeneration: textureGenerationByIdRef.current.get(itemId) ?? 0,
        createdGeneration: spriteReconcileGenerationRef.current,
        wantedGeneration: -1,
        lastTouchedAt: (decodedRecordTouchCounterRef.current += 1),
        unusedSinceMs: null
      }
      cache.set(itemId, record)
      if (decodedAssetReleaseId) {
        const recordsForImage = decodedRecordsByImageRef.current.get(image) ?? new Set()
        recordsForImage.add(record)
        decodedRecordsByImageRef.current.set(image, recordsForImage)
        resourceBudgetTrackerRef.current.upsert({
          id: `project-canvas-webgl:decoded-resident:${decodedAssetReleaseId}`,
          decodedResidentBytes: getCanvasImageDecodedByteSize(image),
          evictable: true,
          visible: true,
          lastAccessedAt: window.performance.now()
        })
        pruneDecodedPixelRecords()
      }
      return record
    },
    [
      forgetCachedImageRecord,
      getCanvasImageDecodedByteSize,
      pruneDecodedPixelRecords,
      releaseCachedImageRecord
    ]
  )

  const setTextureBudgetReservation = useCallback(
    ({
      itemId,
      image,
      textureByteSize,
      sharedTextureKey,
      selected,
      priority,
      lastAccessedAt
    }: {
      itemId: string
      image: CanvasImageAsset
      textureByteSize: number
      sharedTextureKey: string
      selected: boolean
      priority: number
      lastAccessedAt: number
    }) => {
      const cachedSource = imageCacheRef.current.get(itemId)
      const isSourceTexture = isProjectCanvasCachedSourceImage(image, cachedSource)
      resourceBudgetTrackerRef.current.upsert({
        id: `project-canvas-webgl:texture:${sharedTextureKey}`,
        sourceTextureBytes: isSourceTexture ? textureByteSize : 0,
        thumbnailTextureBytes: isSourceTexture ? 0 : textureByteSize,
        gpuTextureBytesTotal: textureByteSize,
        evictable: true,
        visible: true,
        selected,
        priority,
        lastAccessedAt
      })
    },
    []
  )

  const removeTextureBudgetReservation = useCallback((sharedTextureKey: string) => {
    resourceBudgetTrackerRef.current.remove(`project-canvas-webgl:texture:${sharedTextureKey}`)
  }, [])

  const beginDecodeBudgetReservation = useCallback(
    (sharedDecodedKey: string, mode: 'initial' | 'source-upgrade', decodeByteSize: number) => {
      const reservationId = `project-canvas-webgl:decode:${sharedDecodedKey}`
      return sharedDecodeBudgetReservationsRef.current.acquire(
        sharedDecodedKey,
        () =>
          resourceBudgetTrackerRef.current.admit({
            id: reservationId,
            decodedInFlightBytes: Math.min(
              Math.max(0, decodeByteSize),
              PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES
            ),
            gpuUploadBytesInFlight: Math.min(
              Math.max(0, decodeByteSize),
              PROJECT_CANVAS_WEBGL_TEXTURE_UPLOAD_MAX_BYTES
            ),
            sourceJobs: mode === 'source-upgrade' ? 1 : 0,
            activeSourceUpgrades: mode === 'source-upgrade' ? 1 : 0,
            evictable: false
          }).allowed,
        () => resourceBudgetTrackerRef.current.remove(reservationId)
      )
    },
    []
  )

  const collectImageHealthCounts = useCallback(
    (candidateIds?: ReadonlySet<string>) => {
      let usingPreviewImageCount = 0
      let usingSourceImageCount = 0
      let thumbnailPreviewImageCount = 0
      let placeholderImageCount = 0
      let sourceUpgradeSuppressedImageCount = 0
      let sourceUpgradeablePreviewImageCount = 0
      let sourceUpgradePendingImageCount = 0
      let sourceUpgradeFailedImageCount = 0
      let missingImageCount = 0

      const collectItem = (item: CanvasImageItem) => {
        const fallbackImage = item.image
        const cachedThumbnail = thumbnailCacheRef.current.get(item.id)
        const hasCurrentThumbnailCache =
          isCachedImageRecordCurrent(
            cachedThumbnail,
            item,
            getCanvasImageAssetIdentityKey(item.image)
          ) &&
          isCanvasThumbnailSetFresh(item.thumbnailSet, item.sourceIdentity) &&
          item.thumbnailSet.levels.some((level) => level.src === cachedThumbnail.src)
        const previewImage = hasCurrentThumbnailCache ? cachedThumbnail.image : fallbackImage
        const cached = imageCacheRef.current.get(item.id)
        const hasCachedSource = isCachedImageRecordCurrent(
          cached,
          item,
          getCanvasImageAssetIdentityKey(item.image)
        )
        const renderItem = renderItemsRef.current.get(item.id)
        const forceSelectedSourceTexture = shouldForceSelectedSourceTextureUpgrade(
          item.id,
          selectedIdsRef.current,
          stageScaleRef.current
        )
        const denseSourceUpgradeSuppressed = Boolean(
          candidateIds &&
          candidateIds.size > PROJECT_CANVAS_WEBGL_DENSE_SOURCE_UPGRADE_CANDIDATE_LIMIT &&
          Math.max(Math.abs(stageScaleRef.current), PROJECT_CANVAS_MIN_STAGE_SCALE) <
            PROJECT_CANVAS_WEBGL_DENSE_SOURCE_UPGRADE_MAX_SCALE &&
          !forceSelectedSourceTexture
        )
        const lodDecision = resolveCanvasImageLodDecision({
          item,
          image: previewImage ?? cached?.image ?? null,
          stageScale: stageScaleRef.current,
          forceSource: forceSelectedSourceTexture,
          isVisible: candidateIds ? candidateIds.has(item.id) : true,
          sourceTextureByteSize: estimateSourceTextureByteSize(item, previewImage ?? cached?.image),
          residentTextureBytes: getResidentTextureBytes(),
          existingTextureBytes: spriteRecordsRef.current.get(item.id)?.textureByteSize ?? 0,
          residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
          deviceScale: getProjectCanvasRenderDeviceScale()
        })
        const shouldUpgradeFallback = previewImage
          ? lodDecision.shouldUseSourceTexture && !denseSourceUpgradeSuppressed
          : false

        if (lodDecision.usesThumbnailPreview) {
          thumbnailPreviewImageCount += 1
        }
        if (lodDecision.usesPlaceholderPreview) {
          placeholderImageCount += 1
        }
        if (
          lodDecision.sourceTextureSuppressed ||
          (denseSourceUpgradeSuppressed && lodDecision.sourceTextureNeeded)
        ) {
          sourceUpgradeSuppressedImageCount += 1
        }

        if (renderItem) {
          if (previewImage && renderItem.image === previewImage) {
            usingPreviewImageCount += 1
            if (shouldUpgradeFallback) {
              sourceUpgradeablePreviewImageCount += 1
            }
          } else if (hasCachedSource && renderItem.image === cached.image) {
            usingSourceImageCount += 1
          } else if (!fallbackImage && hasCachedSource) {
            usingSourceImageCount += 1
          }
        }

        if (previewImage && shouldUpgradeFallback) {
          const sourceUpgradeFailed =
            failedSourceUpgradeSrcByIdRef.current.get(item.id) === item.src
          const sourceUpgradeSkipped =
            skippedSourceUpgradeSrcByIdRef.current.get(item.id) === item.src
          const stillRenderingPreview = Boolean(renderItem && renderItem.image === previewImage)
          if (
            !sourceUpgradeFailed &&
            !sourceUpgradeSkipped &&
            (!hasCachedSource || stillRenderingPreview)
          ) {
            sourceUpgradePendingImageCount += 1
          }
          if (sourceUpgradeFailed) {
            sourceUpgradeFailedImageCount += 1
          }
        }

        const pendingToken = pendingLoadRequestTokenByIdRef.current.get(item.id)
        const hasCurrentPendingLoad = Boolean(
          pendingToken && isCurrentImageLoadToken(pendingToken, item)
        )
        if (!renderItem && !previewImage && !hasCachedSource && !hasCurrentPendingLoad) {
          missingImageCount += 1
        }
      }

      if (candidateIds) {
        candidateIds.forEach((itemId) => {
          const item = currentItemByIdRef.current.get(itemId)
          if (item) {
            collectItem(item)
          }
        })
      } else {
        currentItemsRef.current.forEach(collectItem)
      }

      return {
        usingPreviewImageCount,
        usingSourceImageCount,
        thumbnailPreviewImageCount,
        placeholderImageCount,
        sourceUpgradeSuppressedImageCount,
        sourceUpgradeablePreviewImageCount,
        sourceUpgradePendingImageCount,
        sourceUpgradeFailedImageCount,
        missingImageCount
      }
    },
    [getCanvasImageAssetIdentityKey, getResidentTextureBytes, isCurrentImageLoadToken]
  )

  const collectResolvedImageIds = useCallback(() => {
    const resolvedIds = new Set<string>()
    currentItemsRef.current.forEach((item) => {
      if (item.image) {
        resolvedIds.add(item.id)
        return
      }

      const cached = imageCacheRef.current.get(item.id)
      if (isCachedImageRecordCurrent(cached, item, getCanvasImageAssetIdentityKey(item.image))) {
        resolvedIds.add(item.id)
      }
    })

    return resolvedIds
  }, [getCanvasImageAssetIdentityKey])

  const emitItemLoadMetricsSnapshot = useCallback(
    (
      patch: Partial<ProjectCanvasWebGLImageLayerMetrics> = {},
      lastUpdateReason: ProjectCanvasWebGLImageLayerMetrics['lastUpdateReason'] = 'items',
      options: { immediateMetrics?: boolean; emitIdSets?: boolean; emitMetrics?: boolean } = {}
    ) => {
      const residentIds = new Set(spriteRecordsRef.current.keys())
      const resolvedIds = collectResolvedImageIds()
      const failedIds = new Set(failedLoadSrcByIdRef.current.keys())
      const residentTextureBytes = getResidentTextureBytes()
      const imageHealthCounts = hasCompleteProjectCanvasImageHealthMetrics(patch)
        ? null
        : collectImageHealthCounts(residentCandidateIdsRef.current ?? undefined)
      if (options.emitIdSets !== false) {
        onResidentIdsChange?.(residentIds)
        onResolvedIdsChange?.(resolvedIds)
        onFailedIdsChange?.(failedIds)
      }
      const nextMetrics = {
        imageCount: activeItemCountRef.current,
        loadedImageCount: resolvedIds.size,
        failedImageCount: failedIds.size,
        residentImageCount: residentIds.size,
        residentTextureBytes,
        pendingImageCount:
          pendingLoadsRef.current.size + pendingThumbnailLoadSrcByIdRef.current.size,
        spriteCount: residentIds.size,
        residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
        ...(imageHealthCounts ?? {}),
        lastUpdateReason,
        ...patch
      }
      if (options.emitMetrics === false) {
        metricsRef.current = {
          ...metricsRef.current,
          ...nextMetrics,
          ...collectResourceRuntimeMetrics()
        }
        return
      }
      reportMetrics(nextMetrics, { immediate: options.immediateMetrics ?? true })
    },
    [
      collectResolvedImageIds,
      collectImageHealthCounts,
      collectResourceRuntimeMetrics,
      getResidentTextureBytes,
      onResidentIdsChange,
      onResolvedIdsChange,
      onFailedIdsChange,
      reportMetrics
    ]
  )

  useEffect(() => {
    currentItemsRef.current = items
    const indexes = currentItemIndexesRef.current(items)
    currentItemByIdRef.current = indexes.itemById
    currentItemIdsRef.current = indexes.itemIds
  }, [items])

  const renderApp = useCallback(() => {
    const app = appRef.current
    if (!app) {
      return
    }

    const renderCount = webglRenderCountRef.current + 1
    webglRenderCountRef.current = renderCount
    const startedAt = window.performance.now()
    try {
      app.render()
    } catch (error) {
      runtimeFailureHandlerRef.current?.(error)
      return
    }

    const finishedAt = window.performance.now()
    // gl.getError waits until the GPU process has finished everything queued so far. In the
    // middle of a pan or zoom that wait is a late frame (50 to 130 ms each on a software
    // renderer, once a second), and a gesture uploads nothing new that could fail: the
    // periodic sample waits for the first render after the gesture. A requested check and
    // the timed check after a new texture are not held back.
    const isPeriodicSampleDue =
      !isViewportInteractingRef.current &&
      (renderCount - webglErrorLastCheckedRenderRef.current >=
        PROJECT_CANVAS_WEBGL_ERROR_SAMPLE_RENDER_INTERVAL ||
        finishedAt - webglErrorLastCheckedAtRef.current >=
          PROJECT_CANVAS_WEBGL_ERROR_SAMPLE_INTERVAL_MS)
    const shouldCheckWebGLRuntimeError =
      webglErrorCheckRequestedRef.current || renderCount === 1 || isPeriodicSampleDue
    if (shouldCheckWebGLRuntimeError) {
      webglErrorCheckRequestedRef.current = false
      webglErrorCheckAfterGestureRef.current = false
      webglErrorLastCheckedRenderRef.current = renderCount
      webglErrorLastCheckedAtRef.current = finishedAt
      if (webglErrorCheckTimerRef.current !== null) {
        // This check sees every texture created so far (their uploads are done by now), so
        // the timed check that was waiting for them would only wait for the GPU a second
        // time. A texture created later asks for its own.
        clearTimeout(webglErrorCheckTimerRef.current)
        webglErrorCheckTimerRef.current = null
      }
      const webglRuntimeFailure = getProjectCanvasWebGLRuntimeFailure(app)
      if (webglRuntimeFailure) {
        runtimeFailureHandlerRef.current?.(webglRuntimeFailure)
        return
      }
    }

    lastRenderAtRef.current = finishedAt
    const lastRenderDurationMs = Math.max(0, lastRenderAtRef.current - startedAt)
    if (isViewportInteractingRef.current) {
      metricsRef.current.renderCount += 1
      metricsRef.current.lastRenderDurationMs = lastRenderDurationMs
      hasDeferredMetricsReportRef.current = true
      return
    }

    reportMetrics({
      renderCount: metricsRef.current.renderCount + 1,
      lastRenderDurationMs
    })
  }, [reportMetrics])

  const requestRenderFrame = useCallback(() => {
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      renderApp()
    })
  }, [renderApp])

  /**
   * Asks for a render in a coming animation frame. This is the path of background work (a
   * reconcile pass that added or replaced sprites, tiles, start-up), and the only render path
   * that a running ComfyUI job slows down. What the user moves is drawn by
   * renderImmediateOrSchedule instead.
   */
  const scheduleRender = useCallback(() => {
    if (!appRef.current || rafRef.current !== null || renderThrottleTimerRef.current !== null) {
      return
    }

    let delayMs = 0
    if (isPerformanceThrottledRef.current) {
      const elapsedMs = window.performance.now() - lastRenderAtRef.current
      delayMs = Math.max(
        0,
        PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_RENDER_INTERVAL_MS - elapsedMs
      )
    }
    if (isViewportInteractingRef.current) {
      // The gesture draws a frame every time the view moves, and that draw shows this change
      // too. A frame requested here would be a second render in a frame the gesture draws
      // anyway, so wait for the gesture and only draw alone when the pointer rests.
      delayMs = Math.max(delayMs, PROJECT_CANVAS_WEBGL_GESTURE_BACKGROUND_RENDER_YIELD_MS)
    }
    if (delayMs > 0) {
      renderThrottleTimerRef.current = setTimeout(() => {
        renderThrottleTimerRef.current = null
        if (!appRef.current || rafRef.current !== null) {
          return
        }
        requestRenderFrame()
      }, delayMs)
      return
    }

    requestRenderFrame()
  }, [requestRenderFrame])

  const cancelScheduledRender = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (renderThrottleTimerRef.current !== null) {
      clearTimeout(renderThrottleTimerRef.current)
      renderThrottleTimerRef.current = null
    }
  }, [])

  /**
   * Draws now, in the caller's frame. The viewport sync runs inside the stage's
   * requestAnimationFrame callback, after the DOM layers got their transform: rendering here
   * keeps the images in the same frame as everything else, instead of one frame behind in a
   * requestAnimationFrame of their own. A render that was already scheduled is cancelled,
   * because this one shows the same state: one render per frame.
   *
   * This is what the user sees move (the view, an image being dragged, a resize), so it is
   * never held back by the ComfyUI throttle: that would show the images at 5 frames per second
   * under DOM layers moving at full rate. The render itself is a fraction of a millisecond.
   */
  const renderImmediateOrSchedule = useCallback(() => {
    cancelScheduledRender()
    renderApp()
  }, [cancelScheduledRender, renderApp])

  const resizeRendererToStage = useCallback(
    (preferredSize?: { width: number; height: number }) => {
      const app = appRef.current
      const host = hostRef.current
      if (!app || !host) {
        return
      }

      const rect = preferredSize ? null : host.getBoundingClientRect()
      const rawWidth = preferredSize?.width ?? rect?.width ?? 0
      const rawHeight = preferredSize?.height ?? rect?.height ?? 0
      const width = Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth) : 1
      const height = Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : 1
      const renderer = (app as ResizablePixiApplication).renderer
      const nextResolution = getProjectCanvasRenderDeviceScale(renderQualityRef.current)
      const resolutionChanged = Boolean(renderer && renderer.resolution !== nextResolution)
      if (renderer && resolutionChanged) {
        renderer.resolution = nextResolution
      }
      const lastSize = rendererSizeRef.current
      if (lastSize?.width === width && lastSize.height === height && !resolutionChanged) {
        return
      }

      rendererSizeRef.current = { width, height }
      const canvas = app.canvas as HTMLCanvasElement
      canvas.style.position = 'absolute'
      canvas.style.inset = '0'
      canvas.style.display = 'block'
      canvas.style.width = '100%'
      canvas.style.height = '100%'
      renderer?.resize?.(width, height)
      renderImmediateOrSchedule()
    },
    [renderImmediateOrSchedule]
  )

  const applyRenderQuality = useCallback(
    (quality: ProjectCanvasRenderQuality) => {
      const nextQuality = isProjectCanvasAdaptiveQualityEnabled() ? quality : 'full'
      if (renderQualityRef.current === nextQuality) {
        return
      }
      renderQualityRef.current = nextQuality
      resizeRendererToStage(stageSizeRef.current)
    },
    [resizeRendererToStage]
  )

  /** Resizes the renderer when its resolution no longer matches the device pixel ratio. */
  const resyncRendererResolution = useCallback(() => {
    const renderer = (appRef.current as ResizablePixiApplication | null)?.renderer
    if (
      renderer &&
      renderer.resolution !== getProjectCanvasRenderDeviceScale(renderQualityRef.current)
    ) {
      resizeRendererToStage(stageSizeRef.current)
    }
  }, [resizeRendererToStage])

  const stopRenderQualityFrameSampler = useCallback(() => {
    if (renderQualityFrameSamplerRef.current !== null) {
      window.cancelAnimationFrame(renderQualityFrameSamplerRef.current)
      renderQualityFrameSamplerRef.current = null
    }
  }, [])

  /**
   * Times the display frames of the running gesture, one requestAnimationFrame callback per
   * frame, and lowers the resolution when enough of them in a row were slow. It runs only
   * while the governor asks for it (the draws of the gesture came late), so a gesture that
   * keeps up costs no callback here, and it stops by itself when the draws are on time again,
   * the pointer rests, the resolution was lowered or the gesture ended.
   */
  const startRenderQualityFrameSampler = useCallback(() => {
    if (renderQualityFrameSamplerRef.current !== null) {
      return
    }

    const sampleFrame = (frameTime: number) => {
      renderQualityFrameSamplerRef.current = null
      const governor = renderQualityGovernorRef.current
      if (
        !appRef.current ||
        !isViewportInteractingRef.current ||
        !isProjectCanvasAdaptiveQualityEnabled()
      ) {
        return
      }

      applyRenderQuality(governor.recordFrame({ now: frameTime }))
      if (governor.shouldMeasureFrames(window.performance.now())) {
        renderQualityFrameSamplerRef.current = window.requestAnimationFrame(sampleFrame)
      }
    }
    renderQualityFrameSamplerRef.current = window.requestAnimationFrame(sampleFrame)
  }, [applyRenderQuality])

  /**
   * Brings the render quality in line with the gesture state. Starting or continuing a
   * gesture never lowers the resolution; only measured slow display frames do (see the
   * viewport transform). After a gesture that was lowered, the full resolution returns once
   * the view has been still for the restore delay.
   */
  const syncRenderQualityToInteraction = useCallback(() => {
    if (qualityTransitionTimerRef.current !== null) {
      clearTimeout(qualityTransitionTimerRef.current)
      qualityTransitionTimerRef.current = null
    }
    if (!isViewportInteractingRef.current) {
      stopRenderQualityFrameSampler()
      // The device pixel ratio may have changed while nothing was resized (the window moved
      // to another monitor); a no-op when it did not.
      resyncRendererResolution()
    }

    const governor = renderQualityGovernorRef.current
    if (!isProjectCanvasAdaptiveQualityEnabled()) {
      stopRenderQualityFrameSampler()
      governor.reset()
      applyRenderQuality('full')
      return
    }

    // Only a gesture counts. A running ComfyUI job is not one: it must neither lower the
    // resolution nor keep a lowered one for as long as the job runs.
    const quality = governor.update({
      now: window.performance.now(),
      interactionActive: isViewportInteractingRef.current
    })
    applyRenderQuality(quality)
    if (quality === 'interactive' && !isViewportInteractingRef.current) {
      qualityTransitionTimerRef.current = setTimeout(() => {
        qualityTransitionTimerRef.current = null
        applyRenderQuality(
          governor.update({
            now: window.performance.now(),
            interactionActive: isViewportInteractingRef.current
          })
        )
      }, PROJECT_CANVAS_ADAPTIVE_QUALITY_RESTORE_DEBOUNCE_MS)
    }
  }, [applyRenderQuality, resyncRendererResolution, stopRenderQualityFrameSampler])

  /**
   * A texture was created. Its upload may fail (out of memory), which only gl.getError
   * reports, and that call waits for the GPU process to finish everything queued so far.
   * Asking for it on the next render after every new texture made an import of 100 images
   * spend seconds in that wait. So the check is sampled: one check, one interval after the
   * first texture of a burst, which also covers a canvas that does not render again.
   */
  const requestSampledWebGLErrorCheck = useCallback(() => {
    if (webglErrorCheckTimerRef.current !== null) {
      return
    }

    webglErrorCheckTimerRef.current = setTimeout(() => {
      webglErrorCheckTimerRef.current = null
      const app = appRef.current
      if (!app) {
        return
      }
      if (isViewportInteractingRef.current) {
        // gl.getError waits for the GPU process: in a pan or zoom that is a late frame. The
        // first render after the gesture checks instead.
        webglErrorCheckAfterGestureRef.current = true
        return
      }

      webglErrorLastCheckedRenderRef.current = webglRenderCountRef.current
      webglErrorLastCheckedAtRef.current = window.performance.now()
      const webglRuntimeFailure = getProjectCanvasWebGLRuntimeFailure(app)
      if (webglRuntimeFailure) {
        runtimeFailureHandlerRef.current?.(webglRuntimeFailure)
      }
    }, PROJECT_CANVAS_WEBGL_ERROR_SAMPLE_INTERVAL_MS)
  }, [])

  const scheduleViewportReconcile = useCallback(
    (options: { allowDuringInteraction?: boolean } = {}) => {
      const allowDuringInteraction = options.allowDuringInteraction === true
      if (
        (isViewportInteractingRef.current && !allowDuringInteraction) ||
        viewportReconcileTimerRef.current !== null
      ) {
        return
      }

      const reconcileDelayMs = isPerformanceThrottledRef.current
        ? PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_VIEWPORT_RECONCILE_MS
        : VIEWPORT_RECONCILE_DEBOUNCE_MS
      viewportReconcileTimerRef.current = setTimeout(() => {
        viewportReconcileTimerRef.current = null
        if (isViewportInteractingRef.current && !allowDuringInteraction) {
          return
        }
        setViewportVersion((version) => version + 1)
      }, reconcileDelayMs)
    },
    []
  )

  const forceViewportReconcile = useCallback(() => {
    if (viewportReconcileTimerRef.current !== null) {
      clearTimeout(viewportReconcileTimerRef.current)
      viewportReconcileTimerRef.current = null
    }
    setViewportVersion((version) => version + 1)
  }, [])

  const clearSourceUpgradeQueue = useCallback(() => {
    sourceUpgradeQueueRef.current.forEach((entry) => {
      if (pendingLoadSrcByIdRef.current.get(entry.itemId) === entry.src) {
        pendingLoadsRef.current.delete(entry.itemId)
        pendingLoadSrcByIdRef.current.delete(entry.itemId)
      }
    })
    sourceUpgradeQueueRef.current = []
    activeSourceUpgradeSrcByIdRef.current.clear()
    sourceUpgradeEligibleIdsRef.current.clear()
  }, [])

  const scheduleSourceUpgradeIdleReconcile = useCallback(() => {
    if (sourceUpgradeIdleTimerRef.current !== null) {
      clearTimeout(sourceUpgradeIdleTimerRef.current)
      sourceUpgradeIdleTimerRef.current = null
    }

    if (isPerformanceThrottledRef.current) {
      sourceUpgradeAllowedAtRef.current = 0
      return
    }

    sourceUpgradeAllowedAtRef.current =
      window.performance.now() + PROJECT_CANVAS_WEBGL_SOURCE_UPGRADE_VIEWPORT_IDLE_DELAY_MS
    sourceUpgradeIdleTimerRef.current = setTimeout(() => {
      sourceUpgradeIdleTimerRef.current = null
      if (isViewportInteractingRef.current) {
        return
      }
      sourceUpgradeAllowedAtRef.current = 0
      setViewportVersion((version) => version + 1)
    }, PROJECT_CANVAS_WEBGL_SOURCE_UPGRADE_VIEWPORT_IDLE_DELAY_MS)
  }, [])

  const cancelDisplayIntervalProbe = useCallback(() => {
    if (displayIntervalProbeTimerRef.current !== null) {
      clearTimeout(displayIntervalProbeTimerRef.current)
      displayIntervalProbeTimerRef.current = null
    }
    if (displayIntervalProbeFrameRef.current !== null) {
      window.cancelAnimationFrame(displayIntervalProbeFrameRef.current)
      displayIntervalProbeFrameRef.current = null
    }
  }, [])

  /**
   * Measures the display's frame interval on a few display frames outside any gesture, for
   * the quality governor's frame budget. A gesture interrupts it; the end of the next gesture
   * then schedules another one. The frames must be idle ones: when the layer drew, reconciled
   * or waited to upload during the probe, its frames came at the page's pace (a board still
   * filling), and the probe is repeated later. A probe never raises an interval measured
   * before on the same monitor (a monitor change forgets it first).
   */
  const scheduleDisplayIntervalProbe = useCallback(
    (delayMs: number) => {
      displayIntervalProbeBusyRetryCountRef.current = 0
      const schedule = (probeDelayMs: number) => {
        cancelDisplayIntervalProbe()
        displayIntervalProbeStateRef.current = 'waiting'
        displayIntervalProbeTimerRef.current = setTimeout(() => {
          displayIntervalProbeTimerRef.current = null
          let lastFrameAt: number | null = null
          const deltas: number[] = []
          const getLayerWorkStamp = () =>
            `${webglRenderCountRef.current}:${spriteReconcileGenerationRef.current}`
          let layerWorkStamp = ''
          const probeFrame = (frameTime: number) => {
            displayIntervalProbeFrameRef.current = null
            if (!appRef.current || isViewportInteractingRef.current) {
              displayIntervalProbeStateRef.current = 'failed'
              return
            }
            if (lastFrameAt !== null) {
              deltas.push(frameTime - lastFrameAt)
            } else {
              layerWorkStamp = getLayerWorkStamp()
            }
            lastFrameAt = frameTime
            if (deltas.length < PROJECT_CANVAS_DISPLAY_INTERVAL_PROBE_FRAMES) {
              displayIntervalProbeFrameRef.current = window.requestAnimationFrame(probeFrame)
              return
            }
            if (
              getLayerWorkStamp() !== layerWorkStamp ||
              largeTextureUploadPacerRef.current.waiting
            ) {
              if (
                displayIntervalProbeBusyRetryCountRef.current <
                PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_BUSY_RETRY_LIMIT
              ) {
                displayIntervalProbeBusyRetryCountRef.current += 1
                schedule(PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_PROBE_DELAY_MS)
              } else {
                displayIntervalProbeStateRef.current = 'failed'
              }
              return
            }
            const intervalMs = estimateProjectCanvasDisplayIntervalMs(deltas)
            if (intervalMs === null) {
              displayIntervalProbeStateRef.current = 'failed'
              return
            }
            const governor = renderQualityGovernorRef.current
            const previousIntervalMs = governor.getDisplayIntervalMs()
            if (previousIntervalMs === null || intervalMs < previousIntervalMs) {
              governor.setDisplayIntervalMs(intervalMs)
            }
            displayIntervalProbeStateRef.current = 'done'
          }
          displayIntervalProbeStateRef.current = 'running'
          displayIntervalProbeFrameRef.current = window.requestAnimationFrame(probeFrame)
        }, probeDelayMs)
      }
      schedule(delayMs)
    },
    [cancelDisplayIntervalProbe]
  )

  const setViewportInteractingState = useCallback(
    (active: boolean) => {
      if (isViewportInteractingRef.current === active) {
        return
      }

      isViewportInteractingRef.current = active
      syncRenderQualityToInteraction()
      if (active) {
        if (viewportReconcileTimerRef.current != null) {
          clearTimeout(viewportReconcileTimerRef.current)
          viewportReconcileTimerRef.current = null
        }
        if (sourceUpgradeIdleTimerRef.current != null) {
          clearTimeout(sourceUpgradeIdleTimerRef.current)
          sourceUpgradeIdleTimerRef.current = null
        }
        sourceUpgradeAllowedAtRef.current = Number.POSITIVE_INFINITY
        thumbnailLoadQueueRef.current = []
        pendingThumbnailLoadSrcByIdRef.current.forEach((_src, itemId) => {
          if (thumbnailLoadAbortByIdRef.current.has(itemId)) return
          pendingThumbnailLoadSrcByIdRef.current.delete(itemId)
          thumbnailLoadRevisionByIdRef.current.delete(itemId)
        })
        clearSourceUpgradeQueue()
        return
      }

      if (webglErrorCheckAfterGestureRef.current) {
        webglErrorCheckAfterGestureRef.current = false
        webglErrorCheckRequestedRef.current = true
        scheduleRender()
      }
      if (displayIntervalProbeStateRef.current === 'failed') {
        scheduleDisplayIntervalProbe(PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_RETRY_DELAY_MS)
      }

      if (renderThrottleTimerRef.current !== null) {
        // A background render was waiting for the next gesture frame. The gesture is over:
        // ask again, now without that wait.
        cancelScheduledRender()
        scheduleRender()
      }

      if (isPerformanceThrottledRef.current) {
        sourceUpgradeAllowedAtRef.current = 0
        forceViewportReconcile()
        return
      }

      if (hasDeferredMetricsReportRef.current) {
        flushMetricsReport({ force: true })
      }
      if (hasDeferredImageVersionUpdateRef.current) {
        scheduleImageVersionUpdate()
      }
      scheduleSourceUpgradeIdleReconcile()
      forceViewportReconcile()
    },
    [
      cancelScheduledRender,
      flushMetricsReport,
      forceViewportReconcile,
      scheduleImageVersionUpdate,
      scheduleRender,
      clearSourceUpgradeQueue,
      scheduleSourceUpgradeIdleReconcile,
      scheduleDisplayIntervalProbe,
      syncRenderQualityToInteraction
    ]
  )

  useLayoutEffect(() => {
    setViewportInteractingState(isViewportInteracting)
  }, [isViewportInteracting, setViewportInteractingState])

  useLayoutEffect(() => {
    isPerformanceThrottledRef.current = isPerformanceThrottled
    if (isPerformanceThrottled) {
      if (sourceUpgradeIdleTimerRef.current != null) {
        clearTimeout(sourceUpgradeIdleTimerRef.current)
        sourceUpgradeIdleTimerRef.current = null
      }
      sourceUpgradeAllowedAtRef.current = 0
      thumbnailLoadQueueRef.current = []
      pendingThumbnailLoadSrcByIdRef.current.forEach((_src, itemId) => {
        if (thumbnailLoadAbortByIdRef.current.has(itemId)) return
        pendingThumbnailLoadSrcByIdRef.current.delete(itemId)
        thumbnailLoadRevisionByIdRef.current.delete(itemId)
      })
      hasDeferredMetricsReportRef.current = true
      forceViewportReconcile()
      return
    }

    sourceUpgradeAllowedAtRef.current = 0
    if (!isViewportInteractingRef.current) {
      if (hasDeferredMetricsReportRef.current) {
        flushMetricsReport({ force: true })
      }
      if (hasDeferredImageVersionUpdateRef.current) {
        scheduleImageVersionUpdate()
      }
      scheduleSourceUpgradeIdleReconcile()
      forceViewportReconcile()
    }
  }, [
    flushMetricsReport,
    forceViewportReconcile,
    clearSourceUpgradeQueue,
    isPerformanceThrottled,
    scheduleImageVersionUpdate,
    scheduleSourceUpgradeIdleReconcile
  ])

  useLayoutEffect(() => {
    const imageElementLoadTimeouts = imageElementLoadTimeoutsRef.current

    return () => {
      if (viewportReconcileTimerRef.current != null) {
        clearTimeout(viewportReconcileTimerRef.current)
        viewportReconcileTimerRef.current = null
      }
      if (renderThrottleTimerRef.current != null) {
        clearTimeout(renderThrottleTimerRef.current)
        renderThrottleTimerRef.current = null
      }
      if (webglErrorCheckTimerRef.current != null) {
        clearTimeout(webglErrorCheckTimerRef.current)
        webglErrorCheckTimerRef.current = null
      }
      if (unusedDecodeExpiryTimerRef.current != null) {
        clearTimeout(unusedDecodeExpiryTimerRef.current)
        unusedDecodeExpiryTimerRef.current = null
      }
      if (qualityTransitionTimerRef.current != null) {
        clearTimeout(qualityTransitionTimerRef.current)
        qualityTransitionTimerRef.current = null
      }
      if (renderQualityFrameSamplerRef.current != null) {
        window.cancelAnimationFrame(renderQualityFrameSamplerRef.current)
        renderQualityFrameSamplerRef.current = null
      }
      if (sourceUpgradeIdleTimerRef.current != null) {
        clearTimeout(sourceUpgradeIdleTimerRef.current)
        sourceUpgradeIdleTimerRef.current = null
      }
      if (imageVersionDeferredTimerRef.current != null) {
        clearTimeout(imageVersionDeferredTimerRef.current)
        imageVersionDeferredTimerRef.current = null
      }
      imageElementLoadTimeouts.forEach((timeoutId) => {
        window.clearTimeout(timeoutId)
      })
      imageElementLoadTimeouts.clear()
    }
  }, [])

  useEffect(() => {
    syncRenderQualityToInteraction()
  }, [isViewportInteracting, syncRenderQualityToInteraction])

  const applyViewportTransform = useCallback(
    (pos: { x: number; y: number }, scale: number) => {
      stagePosRef.current = pos
      stageScaleRef.current = scale

      const lastAppliedViewport = lastAppliedViewportRef.current
      if (
        lastAppliedViewport &&
        lastAppliedViewport.x === pos.x &&
        lastAppliedViewport.y === pos.y &&
        lastAppliedViewport.scale === scale
      ) {
        return false
      }

      const world = worldRef.current
      if (!world || !isInitialized) {
        return false
      }

      lastAppliedViewportRef.current = { x: pos.x, y: pos.y, scale }
      syncProjectCanvasWorldRenderGroup(world, pos, stageSizeRef.current)
      world.position.set(pos.x, pos.y)
      world.scale.set(scale)
      const frameStartedAt = window.performance.now()
      renderImmediateOrSchedule()
      if (
        isViewportInteractingRef.current &&
        isProjectCanvasAdaptiveQualityEnabled() &&
        canProjectCanvasLowerRenderResolution() &&
        // A gesture frame. When these come late, the display frames are timed: only slow
        // frames lower the resolution, not input that arrives slowly.
        renderQualityGovernorRef.current.recordGestureFrame({ now: frameStartedAt })
      ) {
        startRenderQualityFrameSampler()
      }
      return true
    },
    [isInitialized, renderImmediateOrSchedule, startRenderQualityFrameSampler]
  )

  const markSpriteRecordUsed = useCallback((record: SpriteRecord) => {
    spriteUsageCounterRef.current += 1
    record.lastUsedAt = spriteUsageCounterRef.current
  }, [])

  /**
   * Gives the image the display object its rotation needs: the edge-antialiased mesh while it
   * is rotated, a plain sprite otherwise. The texture stays; only the object that draws it is
   * replaced, at the same place in the world's child list. Returns true when it was replaced:
   * the caller then has to apply the transform again.
   */
  const syncSpriteRecordEdgeAntialias = useCallback(
    (record: SpriteRecord, rotationDegrees: number) => {
      const geometry = needsProjectCanvasEdgeAntialias(rotationDegrees)
        ? edgeAntialiasGeometryRef.current
        : null
      if (Boolean(geometry) === Boolean(record.edgeAntialiasShader)) {
        return false
      }

      const previous = record.sprite
      const previousShader = record.edgeAntialiasShader
      const next = createProjectCanvasImageDisplayObject(record.texture, geometry)
      next.sprite.label = previous.label
      next.sprite.zIndex = previous.zIndex
      const parent = previous.parent
      if (parent) {
        parent.addChildAt(next.sprite, parent.getChildIndex(previous))
      }
      previous.removeFromParent()
      previous.destroy()
      previousShader?.destroy()
      record.sprite = next.sprite
      record.edgeAntialiasShader = next.edgeAntialiasShader
      record.textureWidth = next.textureWidth
      record.textureHeight = next.textureHeight
      record.transformKey = ''
      return true
    },
    []
  )

  const destroySpriteRecord = useCallback(
    (itemId: string, options?: { retainPreview?: boolean; replaced?: boolean }) => {
      const record = spriteRecordsRef.current.get(itemId)
      if (!record) {
        return
      }

      const reconcileMutationStats = spriteReconcileMutationStatsRef.current
      if (
        record.reconcileGeneration === reconcileMutationStats.generation &&
        record.reconcileBaseline
      ) {
        reconcileMutationStats.removedBaselineCount += 1
      }

      destroyProjectCanvasSpriteRecord(record, () => {
        sharedTexturePoolRef.current.release(record.sharedTextureKey, destroySharedTexture)
        const releasedBytes = sharedTextureByteTrackerRef.current.release(record.sharedTextureKey)
        if (releasedBytes > 0) {
          removeTextureBudgetReservation(record.sharedTextureKey)
        }
      })
      spriteRecordsRef.current.delete(itemId)
      itemReconcileSnapshotByIdRef.current.delete(itemId)

      if (!options?.retainPreview) {
        previewStateRef.current.delete(itemId)
      }
      if (!options?.replaced) {
        // The item has no sprite any more. A decode that was released after its upload is
        // only a handle for a texture this item no longer shows; without the sprite it would
        // stay in the cache for nothing. (Decodes that still hold pixels are left to the LRU.)
        for (const cache of [imageCacheRef.current, thumbnailCacheRef.current]) {
          const cached = cache.get(itemId)
          if (cached && isProjectCanvasDecodedImageReleased(cached.image)) {
            deleteCachedImageRecord(cache, itemId, 'budget-pressure')
          }
        }
        pendingTextureReacquireIdsRef.current.delete(itemId)
      }
    },
    [deleteCachedImageRecord, destroySharedTexture, removeTextureBudgetReservation]
  )

  const evictOldestResidentSprite = useCallback(
    (protectedIds?: ReadonlySet<string>) => {
      let oldestItemId: string | null = null
      let oldestLastUsedAt = Infinity

      spriteRecordsRef.current.forEach((record, itemId) => {
        if (protectedIds?.has(itemId)) {
          return
        }

        if (record.lastUsedAt < oldestLastUsedAt) {
          oldestLastUsedAt = record.lastUsedAt
          oldestItemId = itemId
        }
      })

      if (!oldestItemId) {
        return null
      }

      destroySpriteRecord(oldestItemId, { retainPreview: true })
      textureBudgetEvictionCountRef.current += 1
      return oldestItemId
    },
    [destroySpriteRecord]
  )

  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }

    let disposed = false
    runtimeGenerationRef.current += 1
    const runtimeGeneration = runtimeGenerationRef.current
    const pendingLoads = pendingLoadsRef.current
    const failedLoadSrcById = failedLoadSrcByIdRef.current
    const failedSourceUpgradeSrcById = failedSourceUpgradeSrcByIdRef.current
    const spriteRecords = spriteRecordsRef.current
    const previewState = previewStateRef.current
    const renderItems = renderItemsRef.current
    let runtimeDisposed = false
    let contextLostCanvas: HTMLCanvasElement | null = null
    let contextLostHandler: ((event: Event) => void) | null = null

    const cleanupRuntime = (lastUpdateReason: 'cleanup' | 'initialize') => {
      if (runtimeDisposed) {
        return
      }

      runtimeDisposed = true
      runtimeFailureHandlerRef.current = null
      if (contextLostCanvas && contextLostHandler) {
        contextLostCanvas.removeEventListener('webglcontextlost', contextLostHandler)
      }
      contextLostCanvas = null
      contextLostHandler = null

      setIsInitialized(false)
      onReadyChange?.(false)
      onResidentIdsChange?.(new Set())
      onResolvedIdsChange?.(new Set())
      onFailedIdsChange?.(new Set())

      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (viewportReconcileTimerRef.current !== null) {
        clearTimeout(viewportReconcileTimerRef.current)
        viewportReconcileTimerRef.current = null
      }
      if (metricsReportTimerRef.current !== null) {
        clearTimeout(metricsReportTimerRef.current)
        metricsReportTimerRef.current = null
      }
      if (renderThrottleTimerRef.current !== null) {
        clearTimeout(renderThrottleTimerRef.current)
        renderThrottleTimerRef.current = null
      }
      if (webglErrorCheckTimerRef.current !== null) {
        clearTimeout(webglErrorCheckTimerRef.current)
        webglErrorCheckTimerRef.current = null
      }
      if (unusedDecodeExpiryTimerRef.current !== null) {
        clearTimeout(unusedDecodeExpiryTimerRef.current)
        unusedDecodeExpiryTimerRef.current = null
      }
      if (imageVersionDeferredTimerRef.current !== null) {
        clearTimeout(imageVersionDeferredTimerRef.current)
        imageVersionDeferredTimerRef.current = null
      }
      if (renderQualityFrameSamplerRef.current !== null) {
        window.cancelAnimationFrame(renderQualityFrameSamplerRef.current)
        renderQualityFrameSamplerRef.current = null
      }
      if (spriteReconcileFrameRef.current !== null) {
        window.cancelAnimationFrame(spriteReconcileFrameRef.current)
        spriteReconcileFrameRef.current = null
      }
      if (largeTextureUploadFrameRef.current !== null) {
        window.cancelAnimationFrame(largeTextureUploadFrameRef.current)
        largeTextureUploadFrameRef.current = null
      }
      releaseProjectCanvasLargeUploadFence(
        getProjectCanvasWebGLFenceContext(appRef.current),
        largeTextureUploadPacerRef.current
      )
      resetProjectCanvasTextureUploadFrame(largeTextureUploadPacerRef.current)
      largeTextureUploadPacerRef.current.fencePending = false
      largeTextureUploadPacerRef.current.waiting = false
      if (imageVersionFrameRef.current !== null) {
        window.cancelAnimationFrame(imageVersionFrameRef.current)
        imageVersionFrameRef.current = null
      }
      imageElementLoadTimeoutsRef.current.forEach((timeoutId) => {
        window.clearTimeout(timeoutId)
      })
      imageElementLoadTimeoutsRef.current.clear()

      hasDeferredImageVersionUpdateRef.current = false
      initialLoadQueueRef.current = []
      sourceUpgradeQueueRef.current = []
      pendingLoadCancelByTokenRef.current.forEach((cancel) => cancel())
      pendingLoadCancelByTokenRef.current.clear()
      pendingLoads.clear()
      pendingLoadSrcByIdRef.current.clear()
      pendingLoadRequestTokenByIdRef.current.clear()
      thumbnailLoadAbortByIdRef.current.forEach((controller) => controller.abort())
      thumbnailLoadAbortByIdRef.current.clear()
      pendingThumbnailLoadSrcByIdRef.current.clear()
      thumbnailLoadRevisionByIdRef.current.clear()
      thumbnailLoadGenerationByIdRef.current.clear()
      failedThumbnailLoadSrcByIdRef.current.clear()
      failedThumbnailLoadRevisionByIdRef.current.clear()
      thumbnailLoadQueueRef.current = []
      activeThumbnailLoadCountRef.current = 0
      initialLoadQueueRef.current = []
      activeInitialLoadCountRef.current = 0
      sourceUpgradeEligibleIdsRef.current.clear()
      activeSourceUpgradeSrcByIdRef.current.clear()
      activeSourceUpgradeRequestTokenByIdRef.current.clear()
      activeSourceUpgradeCountRef.current = 0
      imageLoadRequestTokensRef.current.clear()
      failedLoadSrcById.clear()
      failedSourceUpgradeSrcById.clear()
      skippedSourceUpgradeSrcByIdRef.current.clear()
      clearCachedImageRecords(imageCacheRef.current, 'component-unmount')
      clearCachedImageRecords(thumbnailCacheRef.current, 'component-unmount')
      decodedRecordsByImageRef.current.clear()
      pendingTextureReacquireIdsRef.current.clear()
      textureGenerationByIdRef.current.clear()
      objectUrlReleaseHandlesRef.current.forEach((handle) => handle.release('component-unmount'))
      objectUrlReleaseHandlesRef.current.clear()
      resourceBudgetTrackerRef.current.remove('project-canvas-webgl:object-url-runtime')
      getCanvasImageObjectUrlRegistryMetrics()

      spriteRecords.forEach((record) => {
        destroyProjectCanvasSpriteRecord(record, () => {
          sharedTexturePoolRef.current.release(record.sharedTextureKey, destroySharedTexture)
        })
      })
      spriteRecords.clear()
      sharedTexturePoolRef.current.clear(destroySharedTexture)
      releaseManagerRef.current.releaseAll('component-unmount')
      itemReconcileSnapshotByIdRef.current.clear()
      sharedTextureByteTrackerRef.current.clear()
      sharedDecodeBudgetReservationsRef.current.clear((sharedDecodedKey) => {
        resourceBudgetTrackerRef.current.remove(`project-canvas-webgl:decode:${sharedDecodedKey}`)
      })
      resourceBudgetTrackerRef.current.clear()
      spriteUsageCounterRef.current = 0
      activeItemCountRef.current = 0
      rendererSizeRef.current = null
      lastAppliedViewportRef.current = null
      previewState.clear()
      renderItems.clear()
      renderQualityGovernorRef.current.reset()
      renderQualityRef.current = 'full'
      spriteReconcileGenerationRef.current += 1
      spriteReconcileMutationStatsRef.current = {
        generation: spriteReconcileGenerationRef.current,
        removedBaselineCount: 0
      }
      const releaseMetrics = releaseManagerRef.current.getMetricsSnapshot()
      reportMetrics(
        createProjectCanvasWebGLRuntimeMetrics({
          residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
          revokedObjectUrlCount: releaseMetrics.revokedObjectUrlCount,
          closedImageBitmapCount: releaseMetrics.closedImageBitmapCount,
          releaseErrorCount: releaseMetrics.releaseErrors.length,
          textureBudgetEvictionCount: textureBudgetEvictionCountRef.current,
          lastUpdateReason
        }),
        { immediate: true }
      )

      spatialTilePresentationAbortByIdRef.current.forEach((controller) => controller.abort())
      spatialTilePresentationAbortByIdRef.current.clear()
      spatialTilePresentationTaskByIdRef.current.clear()
      spatialTilePresentationSourceKeyByIdRef.current.clear()
      spatialTilePresentationGenerationByIdRef.current.clear()
      spatialTilePresentationVisibleTileCountRef.current.clear()
      spatialTilePresentationPrefetchTileCountRef.current.clear()
      spatialTilePresentationTextureBytesByIdRef.current.clear()
      spatialTilePresentationBudgetReservationIdsRef.current.forEach((reservationId) => {
        resourceBudgetTrackerRef.current.remove(reservationId)
      })
      spatialTilePresentationBudgetReservationIdsRef.current.clear()
      spatialTileUploadReservationIdsRef.current.forEach((reservationIds) => {
        reservationIds.forEach((reservationId) =>
          resourceBudgetTrackerRef.current.remove(reservationId)
        )
      })
      spatialTileUploadReservationIdsRef.current.clear()
      spatialTileWorkerClientRef.current.dispose()
      spatialTileResourceManagerRef.current.clear()
      spatialTileRuntimeByIdRef.current.forEach((runtime) => runtime.stateMachine.leavePolicy())
      spatialTileRuntimeByIdRef.current.clear()
      spatialTileSourceBlobByKeyRef.current.clear()

      try {
        edgeAntialiasGeometryRef.current?.destroy(true)
      } catch (error) {
        console.warn('[Canvas WebGL] Failed to destroy the edge antialias geometry.', error)
      }
      edgeAntialiasGeometryRef.current = null
      try {
        appRef.current?.destroy(true, { children: true })
      } catch (error) {
        console.warn('[Canvas WebGL] Failed to destroy Pixi runtime after GPU failure.', error)
      }
      appRef.current = null
      worldRef.current = null
      host.replaceChildren()
    }

    runtimeFailureHandlerRef.current = (error: unknown) => {
      console.warn(
        '[Canvas WebGL] Pixi render failed; falling back to non-WebGL image rendering.',
        error
      )
      cleanupRuntime('cleanup')
    }

    const initialize = async () => {
      try {
        registerProjectCanvasStripTextureUploader()
        const app = new Application()
        await app.init({
          resizeTo: host,
          backgroundAlpha: 0,
          clearBeforeRender: true,
          // No multisampled drawing buffer; rotated images antialias their own edges.
          antialias: false,
          autoDensity: true,
          resolution: getProjectCanvasRenderDeviceScale(renderQualityRef.current),
          autoStart: false,
          sharedTicker: false,
          preference: 'webgl',
          powerPreference: 'high-performance',
          // No timed collection by Pixi (60 s unused, checked every 30 s): textures are
          // created and destroyed by this layer only. `textureGCActive` is a deprecated
          // alias of the same switch in Pixi 8.15+ and is not passed.
          gcActive: false
        })
        const pixiGarbageCollector = (
          app.renderer as { gc?: { enabled?: boolean } } | null | undefined
        )?.gc
        if (pixiGarbageCollector?.enabled) {
          pixiGarbageCollector.enabled = false
        }
        resourceBudgetTrackerRef.current.setLimits(
          getProjectCanvasWebGLResourceBudgetLimits(
            typeof (app.renderer as PixiRendererWithEagerTextureUpload | null | undefined)?.texture
              ?.initSource === 'function'
          )
        )

        if (disposed) {
          app.destroy(true, { children: true })
          return
        }

        edgeAntialiasGeometryRef.current =
          (app.renderer as PixiRendererWithWebGLContext).context?.webGLVersion === 2
            ? createProjectCanvasEdgeAntialiasGeometry()
            : null
        const world = new Container()
        world.sortableChildren = true
        syncProjectCanvasWorldRenderGroup(world, stagePosRef.current, stageSizeRef.current)
        const canvas = app.canvas as HTMLCanvasElement
        const handleContextLost = (event: Event) => {
          event.preventDefault()
          console.warn(
            '[Canvas WebGL] WebGL context lost; falling back to non-WebGL image rendering.'
          )
          cleanupRuntime('cleanup')
        }

        app.stage.addChild(world)
        appRef.current = app
        worldRef.current = world
        webglRenderCountRef.current = 0
        webglErrorLastCheckedRenderRef.current = 0
        webglErrorLastCheckedAtRef.current = Number.NEGATIVE_INFINITY
        webglErrorCheckRequestedRef.current = true
        contextLostCanvas = canvas
        contextLostHandler = handleContextLost
        canvas.addEventListener('webglcontextlost', handleContextLost)
        host.replaceChildren(canvas)
        resizeRendererToStage(stageSizeRef.current)
        if (disposed || runtimeDisposed) {
          return
        }
        const context =
          (app.renderer as PixiRendererWithWebGLContext).gl ??
          (app.renderer as PixiRendererWithWebGLContext).context?.gl
        if (
          !context ||
          typeof context.getError !== 'function' ||
          typeof context.NO_ERROR !== 'number'
        ) {
          console.warn('[Canvas WebGL] Pixi initialized without a usable WebGL context.')
          cleanupRuntime('cleanup')
          return
        }
        setIsInitialized(true)
        onReadyChange?.(true)
        reportMetrics(
          {
            isInitialized: true,
            lastUpdateReason: 'initialize'
          },
          { immediate: true }
        )
        scheduleRender()
      } catch (error) {
        console.warn('[Canvas WebGL] Failed to initialize Pixi WebGL runtime.', error)
        onReadyChange?.(false)
      }
    }

    void initialize()

    return () => {
      disposed = true
      if (runtimeGenerationRef.current === runtimeGeneration) {
        runtimeGenerationRef.current += 1
      }
      runtimeFailureHandlerRef.current = null
      cleanupRuntime('cleanup')
    }
  }, [
    clearCachedImageRecords,
    destroySharedTexture,
    onResidentIdsChange,
    onReadyChange,
    onResolvedIdsChange,
    onFailedIdsChange,
    reportMetrics,
    resizeRendererToStage,
    scheduleRender
  ])

  useImperativeHandle(
    ref,
    () => ({
      syncViewport(pos, scale) {
        if (applyViewportTransform(pos, scale)) {
          scheduleViewportReconcile()
        }
      },
      setViewportInteracting(active) {
        setViewportInteractingState(active)
      },
      syncItemPreview(itemId, preview) {
        const record = spriteRecordsRef.current.get(itemId)

        if (!record) {
          if (!preview) {
            previewStateRef.current.delete(itemId)
          } else {
            previewStateRef.current.set(itemId, preview)
          }
          return
        }

        // Moves the sprite to `transform`. False when nothing on screen changes: the hit
        // proxies of all visible images reset their preview when a gesture starts, and none
        // of those calls may cost a render.
        const applyPreviewTransform = (transform: ProjectCanvasImagePreview) => {
          const hadTinyPreview = record.sawTinyPreview
          if (
            refreshProjectCanvasTextureAfterTinyPreview(
              record,
              transform,
              stageScaleRef.current,
              'preview'
            )
          ) {
            requestTextureReacquire(itemId)
          }
          const textureRefreshed = hadTinyPreview && !record.sawTinyPreview
          const displayObjectReplaced = syncSpriteRecordEdgeAntialias(record, transform.rotation)
          const transformKey = getProjectCanvasRenderTransformKey(transform)
          const moved = record.transformKey !== transformKey
          if (moved) {
            applySpriteTransform(
              record.sprite,
              { textureWidth: record.textureWidth, textureHeight: record.textureHeight },
              transform
            )
            record.transformKey = transformKey
          }
          return moved || displayObjectReplaced || textureRefreshed
        }

        let changed = false
        if (!preview) {
          previewStateRef.current.delete(itemId)
          const renderItem = renderItemsRef.current.get(itemId)
          if (renderItem) {
            changed = applyPreviewTransform(renderItem)
          }
        } else {
          previewStateRef.current.set(itemId, preview)
          changed = applyPreviewTransform(preview)
        }
        markSpriteRecordUsed(record)
        if (!changed) {
          return
        }
        if (preview) {
          renderImmediateOrSchedule()
        } else {
          // A preview ends when the move it showed is committed. The committed item reaches
          // this layer in the reconcile pass that follows; until then the last reconciled
          // place is the old one. Drawing it now would show the image back where it was
          // (for a whole throttle interval while a ComfyUI job runs), so let the coming
          // frame draw whatever the reconcile pass left.
          scheduleRender()
        }
      }
    }),
    [
      applyViewportTransform,
      markSpriteRecordUsed,
      renderImmediateOrSchedule,
      requestTextureReacquire,
      scheduleRender,
      scheduleViewportReconcile,
      setViewportInteractingState,
      syncSpriteRecordEdgeAntialias
    ]
  )

  useLayoutEffect(() => {
    stageSizeRef.current = stageSize
    resizeRendererToStage(stageSize)
  }, [resizeRendererToStage, stageSize, stageSize?.width, stageSize?.height])

  useEffect(() => {
    if (!isInitialized || typeof ResizeObserver === 'undefined') {
      return
    }

    const host = hostRef.current
    if (!host) {
      return
    }

    // While a panel next to the canvas is being dragged, the host changes its size on every
    // mouse move. Resizing the renderer reallocates the drawing buffer and redraws; doing that
    // per move made the drag stutter. During the drag the canvas keeps its buffer and its
    // size on screen (the host clips it, or shows empty space where it grew), and the renderer
    // is resized once when the drag ends.
    let hasSkippedResize = false
    let pinnedCanvas: HTMLCanvasElement | null = null
    // The end event of a drag can get lost (the window lost focus before the mouse button
    // came up). Then the deferral ends by itself on the next pointer release or on window
    // blur, and resizes follow the host again until the next drag starts. After a while
    // without a resize the renderer catches up with the host as well; a drag that only
    // paused defers again at its next move.
    let ignoresLayoutResizeInteraction = false
    let deferralTimer: ReturnType<typeof setTimeout> | null = null
    let listensForDeferralEnd = false
    const pinCanvasSize = () => {
      const canvas = appRef.current?.canvas as HTMLCanvasElement | undefined
      const size = rendererSizeRef.current
      if (!canvas || !size || pinnedCanvas === canvas) {
        return
      }
      pinnedCanvas = canvas
      canvas.style.width = `${size.width}px`
      canvas.style.height = `${size.height}px`
    }
    const unpinCanvasSize = () => {
      if (!pinnedCanvas) {
        return
      }
      pinnedCanvas.style.width = '100%'
      pinnedCanvas.style.height = '100%'
      pinnedCanvas = null
    }
    const resizeToHost = () => {
      resizeRendererToStage()
      scheduleViewportReconcile()
    }
    const stopDeferralSafetyNet = () => {
      if (deferralTimer !== null) {
        clearTimeout(deferralTimer)
        deferralTimer = null
      }
      if (listensForDeferralEnd) {
        listensForDeferralEnd = false
        window.removeEventListener('pointerup', abandonDeferral, true)
        window.removeEventListener('blur', abandonDeferral)
      }
    }
    const endDeferral = () => {
      stopDeferralSafetyNet()
      unpinCanvasSize()
      if (hasSkippedResize) {
        hasSkippedResize = false
        resizeToHost()
      }
    }
    function abandonDeferral() {
      ignoresLayoutResizeInteraction = true
      endDeferral()
    }
    const armDeferralSafetyNet = () => {
      if (deferralTimer !== null) {
        clearTimeout(deferralTimer)
      }
      deferralTimer = setTimeout(
        endDeferral,
        PROJECT_CANVAS_WEBGL_LAYOUT_RESIZE_DEFERRAL_MAX_IDLE_MS
      )
      if (!listensForDeferralEnd) {
        listensForDeferralEnd = true
        window.addEventListener('pointerup', abandonDeferral, true)
        window.addEventListener('blur', abandonDeferral)
      }
    }
    const observer = new ResizeObserver(() => {
      if (getCanvasLayoutResizeInteractionState().active && !ignoresLayoutResizeInteraction) {
        hasSkippedResize = true
        pinCanvasSize()
        armDeferralSafetyNet()
        return
      }
      unpinCanvasSize()
      resizeToHost()
    })
    const handleLayoutResizeInteraction = (event: Event) => {
      const detail = (event as CustomEvent<CanvasLayoutResizeInteractionDetail>).detail
      // A new drag (or the end of one) brings the emitter's state back in charge.
      ignoresLayoutResizeInteraction = false
      if (detail?.active) {
        return
      }
      endDeferral()
    }
    observer.observe(host)
    window.addEventListener(CANVAS_LAYOUT_RESIZE_INTERACTION_EVENT, handleLayoutResizeInteraction)
    resizeRendererToStage(stageSizeRef.current)

    return () => {
      observer.disconnect()
      stopDeferralSafetyNet()
      window.removeEventListener(
        CANVAS_LAYOUT_RESIZE_INTERACTION_EVENT,
        handleLayoutResizeInteraction
      )
      unpinCanvasSize()
    }
  }, [isInitialized, resizeRendererToStage, scheduleViewportReconcile])

  // A change of the device pixel ratio (the window moved to a monitor with another scale)
  // resizes no element, so nothing else would re-read it: follow it here. The query matches
  // one ratio only, so it is made again for the new ratio after each change. The new monitor
  // may also have another refresh rate: measure the display interval again.
  useEffect(() => {
    if (!isInitialized) {
      return
    }

    scheduleDisplayIntervalProbe(PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_PROBE_DELAY_MS)
    if (typeof window.matchMedia !== 'function') {
      return cancelDisplayIntervalProbe
    }

    let query: MediaQueryList | null = null
    const handleResolutionChange = () => {
      watchResolution()
      resyncRendererResolution()
      renderQualityGovernorRef.current.setDisplayIntervalMs(null)
      scheduleDisplayIntervalProbe(PROJECT_CANVAS_WEBGL_DISPLAY_INTERVAL_RETRY_DELAY_MS)
    }
    function watchResolution() {
      query?.removeEventListener?.('change', handleResolutionChange)
      query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      query?.addEventListener?.('change', handleResolutionChange)
    }
    watchResolution()

    return () => {
      query?.removeEventListener?.('change', handleResolutionChange)
      query = null
      cancelDisplayIntervalProbe()
    }
  }, [
    cancelDisplayIntervalProbe,
    isInitialized,
    resyncRendererResolution,
    scheduleDisplayIntervalProbe
  ])

  useLayoutEffect(() => {
    applyViewportTransform({ x: stagePosX, y: stagePosY }, stageScale)
  }, [applyViewportTransform, stagePosX, stagePosY, stageScale])

  // Throttle viewport-only reconciliation so imperative pan/zoom can admit newly visible images
  // without forcing React work on every pointer/wheel frame.
  useEffect(() => {
    scheduleViewportReconcile()
  }, [
    scheduleViewportReconcile,
    stagePosX,
    stagePosY,
    stageScale,
    stageSize?.width,
    stageSize?.height
  ])

  useEffect(() => {
    const world = worldRef.current
    if (!world || !isInitialized) {
      return
    }

    const spriteReconcileStartedAt = window.performance.now()
    const spriteReconcileGeneration = spriteReconcileGenerationRef.current + 1
    spriteReconcileGenerationRef.current = spriteReconcileGeneration
    spriteReconcileMutationStatsRef.current = {
      generation: spriteReconcileGeneration,
      removedBaselineCount: 0
    }
    for (const record of spriteRecordsRef.current.values()) {
      record.reconcileGeneration = spriteReconcileGeneration
      record.reconcileBaseline = true
    }
    activeItemCountRef.current = items.length
    if (currentItemsRef.current !== items) {
      currentItemsRef.current = items
      const indexes = currentItemIndexesRef.current(items)
      currentItemByIdRef.current = indexes.itemById
      currentItemIdsRef.current = indexes.itemIds
    }
    const itemById = currentItemByIdRef.current
    const nextIds = currentItemIdsRef.current
    let suppressDenseSourceUpgrades = false
    let residentCandidateImageCountForThumbnailLod = 1

    const clearPendingLoad = (requestToken: CanvasImageRequestToken) => {
      pendingLoadCancelByTokenRef.current.delete(requestToken.sequence)
      if (pendingLoadRequestTokenByIdRef.current.get(requestToken.itemId) === requestToken) {
        pendingLoadsRef.current.delete(requestToken.itemId)
        pendingLoadSrcByIdRef.current.delete(requestToken.itemId)
        pendingLoadRequestTokenByIdRef.current.delete(requestToken.itemId)
      }
    }

    const cancelPendingLoad = (requestToken: CanvasImageRequestToken) => {
      pendingLoadCancelByTokenRef.current.get(requestToken.sequence)?.()
      clearPendingLoad(requestToken)
    }

    const isSourceUpgradeIdleBlocked = () =>
      window.performance.now() < sourceUpgradeAllowedAtRef.current

    const shouldSuppressSourceUpgradeForItem = (
      item: CanvasImageItem,
      forceSelectedSourceTexture: boolean
    ) =>
      isSourceUpgradeIdleBlocked() || (suppressDenseSourceUpgrades && !forceSelectedSourceTexture)

    const startImageLoad = (
      item: CanvasImageItem,
      mode: 'initial' | 'source-upgrade',
      priority = 0,
      requestToken?: CanvasImageRequestToken
    ) => {
      if (mode === 'initial') {
        queueInitialImageLoad(item, priority)
        return
      }

      const activeRequestToken = requestToken ?? beginImageLoadToken(item)
      if (!requestToken) {
        pendingLoadsRef.current.add(item.id)
        pendingLoadSrcByIdRef.current.set(item.id, item.src)
        pendingLoadRequestTokenByIdRef.current.set(item.id, activeRequestToken)
      }
      return startImageLoadNow(item, mode, activeRequestToken, priority)
    }

    function startImageLoadNow(
      item: CanvasImageItem,
      mode: 'initial' | 'source-upgrade',
      requestToken: CanvasImageRequestToken,
      priority: number
    ) {
      if (!item.src) {
        clearPendingLoad(requestToken)
        return
      }
      const requestRuntimeGeneration = runtimeGenerationRef.current
      const sourceRevisionKey = requestToken.sourceRevisionKey
      const isRequestCurrent = () => {
        if (runtimeGenerationRef.current !== requestRuntimeGeneration) return false
        const currentItem = currentItemByIdRef.current.get(item.id)
        return Boolean(currentItem && isCurrentImageLoadToken(requestToken, currentItem))
      }

      const finishInitialLoad = () => {
        if (mode !== 'initial') {
          return
        }

        activeInitialLoadCountRef.current = Math.max(0, activeInitialLoadCountRef.current - 1)
        pumpInitialImageLoadQueue()
        pumpSourceUpgradeQueue()
      }

      const finishSourceUpgrade = () => {
        if (mode !== 'source-upgrade') {
          return
        }

        activeSourceUpgradeCountRef.current = Math.max(0, activeSourceUpgradeCountRef.current - 1)
        if (activeSourceUpgradeRequestTokenByIdRef.current.get(item.id) === requestToken) {
          activeSourceUpgradeSrcByIdRef.current.delete(item.id)
          activeSourceUpgradeRequestTokenByIdRef.current.delete(item.id)
        }
        pumpInitialImageLoadQueue()
        pumpSourceUpgradeQueue()
      }

      const markUnavailableSource = (outcome: 'skipped' | 'failed', error?: unknown) => {
        const currentItem = currentItemByIdRef.current.get(item.id)
        if (currentItem && isRequestCurrent()) {
          pendingTextureReacquireIdsRef.current.delete(item.id)
          if (mode === 'source-upgrade' && outcome === 'skipped') {
            skippedSourceUpgradeSrcByIdRef.current.set(item.id, item.src)
          } else if (mode === 'source-upgrade') {
            failedSourceUpgradeSrcByIdRef.current.set(item.id, item.src)
            console.warn('[Canvas WebGL] Source texture decode failed:', item.id, item.src, error)
          } else {
            failedLoadSrcByIdRef.current.set(item.id, item.src)
            imageLoadRetriesRef.current?.noteFailure(item.id, item.src)
          }
          emitItemLoadMetricsSnapshot()
        } else if (currentItem) {
          scheduleImageVersionUpdate()
        }
      }

      const sourceDecodeByteSize = getProjectCanvasTextureByteSize({
        sourceWidth: item.sourceWidth ?? item.width,
        sourceHeight: item.sourceHeight ?? item.height
      })
      const requiresBoundedDecode =
        !canUploadProjectCanvasTexture(sourceDecodeByteSize) ||
        Math.max(item.sourceWidth ?? item.width, item.sourceHeight ?? item.height) >
          PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_MAX_SIDE
      if (mode === 'source-upgrade') {
        activeSourceUpgradeCountRef.current += 1
        activeSourceUpgradeSrcByIdRef.current.set(item.id, item.src)
        activeSourceUpgradeRequestTokenByIdRef.current.set(item.id, requestToken)
      } else {
        activeInitialLoadCountRef.current += 1
        pendingLoadsRef.current.add(item.id)
        pendingLoadSrcByIdRef.current.set(item.id, item.src)
        pendingLoadRequestTokenByIdRef.current.set(item.id, requestToken)
      }

      const decodedVariant = requiresBoundedDecode
        ? `bounded:${item.sourceWidth ?? item.width}x${item.sourceHeight ?? item.height}`
        : mode === 'source-upgrade'
          ? 'source-upgrade'
          : 'source'
      const sharedDecodedKey =
        getCanvasImageSharedDecodedAssetKey({
          source: getCanvasImageLoadSource(item),
          variant: decodedVariant
        }) ?? `request:${sourceRevisionKey}:${requestToken.sequence}:${decodedVariant}`
      const releaseDecodeBudgetReservation = beginDecodeBudgetReservation(
        sharedDecodedKey,
        mode,
        sourceDecodeByteSize
      )
      if (!releaseDecodeBudgetReservation) {
        if (mode === 'initial') {
          activeInitialLoadCountRef.current = Math.max(0, activeInitialLoadCountRef.current - 1)
          insertProjectCanvasWebGLPriorityQueueEntry(initialLoadQueueRef.current, {
            itemId: item.id,
            src: item.src,
            priority,
            sourceRevisionKey,
            requestToken
          })
        } else {
          activeSourceUpgradeCountRef.current = Math.max(0, activeSourceUpgradeCountRef.current - 1)
          activeSourceUpgradeSrcByIdRef.current.delete(item.id)
          activeSourceUpgradeRequestTokenByIdRef.current.delete(item.id)
          insertProjectCanvasWebGLPriorityQueueEntry(sourceUpgradeQueueRef.current, {
            itemId: item.id,
            src: item.src,
            priority,
            sourceRevisionKey,
            requestToken
          })
        }
        return false
      }
      const loadDecodedAsset = async (signal: AbortSignal): Promise<CanvasImageAsset | null> => {
        imageFileReadCountRef.current += 1
        const releaseProducerDecodeBudgetReservation = beginDecodeBudgetReservation(
          sharedDecodedKey,
          mode,
          sourceDecodeByteSize
        )
        if (!releaseProducerDecodeBudgetReservation) {
          throw new Error('Shared decode producer lost its budget reservation.')
        }
        const decodeController = new AbortController()
        const abortDecode = () => decodeController.abort()
        if (signal.aborted) abortDecode()
        signal.addEventListener('abort', abortDecode, { once: true })
        const decodeSignal = decodeController.signal
        try {
          if (requiresBoundedDecode) {
            let resolvedImage: CanvasImageAsset | null = null
            try {
              resolvedImage = await withProjectCanvasWebGLTimeout(
                loadBoundedSourceTextureFromUrl({
                  src: item.src,
                  sourceWidth: item.sourceWidth ?? item.width,
                  sourceHeight: item.sourceHeight ?? item.height,
                  signal: decodeSignal
                }),
                PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_LOAD_TIMEOUT_MS,
                'Timed out loading bounded source texture.',
                abortDecode
              )
            } catch (error) {
              if (decodeSignal.aborted) throw error
              resolvedImage = null
            }
            if (
              !resolvedImage &&
              sourceDecodeByteSize <= PROJECT_CANVAS_WEBGL_IMAGE_ELEMENT_SOURCE_DECODE_MAX_BYTES
            ) {
              resolvedImage = await withProjectCanvasWebGLTimeout(
                loadBoundedSourceTextureViaImageElement({
                  src: item.src,
                  useAnonymousCrossOrigin: shouldUseAnonymousCrossOrigin(item.src),
                  signal: decodeSignal
                }),
                PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_LOAD_TIMEOUT_MS,
                'Timed out loading bounded source texture through an image element.',
                abortDecode
              )
            }
            return resolvedImage
          }

          return await withProjectCanvasWebGLTimeout(
            loadBoundedSourceTextureViaImageElement({
              src: item.src,
              useAnonymousCrossOrigin: shouldUseAnonymousCrossOrigin(item.src),
              signal: decodeSignal
            }),
            PROJECT_CANVAS_WEBGL_SOURCE_TEXTURE_LOAD_TIMEOUT_MS,
            'Timed out loading source texture through an image element.',
            abortDecode
          )
        } finally {
          signal.removeEventListener('abort', abortDecode)
          releaseProducerDecodeBudgetReservation()
        }
      }

      let finalized = false
      const finalizeRequest = () => {
        if (finalized) return
        finalized = true
        pendingLoadCancelByTokenRef.current.delete(requestToken.sequence)
        clearPendingLoad(requestToken)
        releaseDecodeBudgetReservation()
        finishInitialLoad()
        finishSourceUpgrade()
      }

      const handleDecodedLease = ({
        resource: resolvedImage,
        release
      }: CanvasImageSharedResourceLease<CanvasImageAsset | null>) => {
        finalizeRequest()

        if (!resolvedImage) {
          release()
          markUnavailableSource('skipped')
          return
        }
        if (!isRequestCurrent()) {
          release()
          return
        }

        failedLoadSrcByIdRef.current.delete(item.id)
        imageLoadRetriesRef.current?.forget(item.id)
        failedSourceUpgradeSrcByIdRef.current.delete(item.id)
        skippedSourceUpgradeSrcByIdRef.current.delete(item.id)
        setCachedImageRecord({
          cache: imageCacheRef.current,
          cacheKind: 'source',
          itemId: item.id,
          image: resolvedImage,
          src: item.src,
          sourceRevisionKey: getCanvasImageSourceRevisionKey(item),
          providedImageIdentityKey: getCanvasImageAssetIdentityKey(item.image),
          imageBitmapOwnership: isCanvasImageBitmapLike(resolvedImage) ? 'owned' : 'borrowed',
          decodedAssetRelease: release
        })
        scheduleImageVersionUpdate()
      }
      const cancelSharedDecodeLease = sharedDecodedImagePoolRef.current.acquireWithCallback(
        sharedDecodedKey,
        loadDecodedAsset,
        closeCanvasImageAssetIfPossible,
        handleDecodedLease,
        (error) => {
          finalizeRequest()
          markUnavailableSource('failed', error)
        }
      )
      if (!finalized) {
        pendingLoadCancelByTokenRef.current.set(requestToken.sequence, () => {
          cancelSharedDecodeLease()
          finalizeRequest()
        })
      }
      return true
    }

    function pumpInitialImageLoadQueue() {
      const initialImageLoadConcurrency = isPerformanceThrottledRef.current
        ? PROJECT_CANVAS_WEBGL_PERFORMANCE_THROTTLE_INITIAL_IMAGE_LOAD_CONCURRENCY
        : PROJECT_CANVAS_WEBGL_INITIAL_IMAGE_LOAD_CONCURRENCY
      while (
        activeInitialLoadCountRef.current < initialImageLoadConcurrency &&
        initialLoadQueueRef.current.length > 0
      ) {
        const queued = initialLoadQueueRef.current.shift()
        if (!queued) {
          return
        }

        const currentItem = currentItemByIdRef.current.get(queued.itemId)
        if (
          !currentItem ||
          pendingLoadRequestTokenByIdRef.current.get(queued.itemId) !== queued.requestToken ||
          !isCurrentImageLoadToken(queued.requestToken, currentItem)
        ) {
          cancelPendingLoad(queued.requestToken)
          continue
        }

        if (!startImageLoadNow(currentItem, 'initial', queued.requestToken, queued.priority)) {
          return
        }
      }
    }

    function queueInitialImageLoad(item: CanvasImageItem, priority: number) {
      if (!item.src) {
        return
      }

      const pendingToken = pendingLoadRequestTokenByIdRef.current.get(item.id)
      if (pendingToken && isCurrentImageLoadToken(pendingToken, item)) {
        reprioritizeProjectCanvasWebGLPriorityQueueEntry(
          initialLoadQueueRef.current,
          item.id,
          item.src,
          priority
        )
        return
      }

      const requestToken = beginImageLoadToken(item)
      initialLoadQueueRef.current = initialLoadQueueRef.current.filter(
        (entry) => entry.itemId !== item.id
      )
      pendingLoadsRef.current.add(item.id)
      pendingLoadSrcByIdRef.current.set(item.id, item.src)
      pendingLoadRequestTokenByIdRef.current.set(item.id, requestToken)
      insertProjectCanvasWebGLPriorityQueueEntry(initialLoadQueueRef.current, {
        itemId: item.id,
        src: item.src,
        priority,
        sourceRevisionKey: requestToken.sourceRevisionKey,
        requestToken
      })
      pumpInitialImageLoadQueue()
    }

    function pumpSourceUpgradeQueue() {
      if (isSourceUpgradeIdleBlocked()) {
        return
      }

      while (
        activeSourceUpgradeCountRef.current < PROJECT_CANVAS_WEBGL_SOURCE_UPGRADE_CONCURRENCY &&
        sourceUpgradeQueueRef.current.length > 0
      ) {
        const queued = sourceUpgradeQueueRef.current.shift()
        if (!queued) {
          return
        }

        if (
          activeSourceUpgradeRequestTokenByIdRef.current.get(queued.itemId) === queued.requestToken
        ) {
          continue
        }

        const currentItem = currentItemByIdRef.current.get(queued.itemId)
        const forceSelectedSourceTexture = currentItem
          ? shouldForceSelectedSourceTextureUpgrade(
              currentItem.id,
              selectedIds,
              stageScaleRef.current
            )
          : false
        const currentThumbnail = currentItem
          ? thumbnailCacheRef.current.get(currentItem.id)
          : undefined
        const hasCurrentThumbnailCache = Boolean(
          currentItem &&
          currentThumbnail &&
          isCanvasThumbnailSetFresh(currentItem.thumbnailSet, currentItem.sourceIdentity) &&
          currentItem.thumbnailSet.levels.some((level) => level.src === currentThumbnail.src)
        )
        const upgradePreviewImage = hasCurrentThumbnailCache
          ? currentThumbnail?.image
          : currentItem?.image
        if (
          !currentItem ||
          pendingLoadRequestTokenByIdRef.current.get(queued.itemId) !== queued.requestToken ||
          !isCurrentImageLoadToken(queued.requestToken, currentItem) ||
          !sourceUpgradeEligibleIdsRef.current.has(queued.itemId) ||
          !upgradePreviewImage ||
          shouldSuppressSourceUpgradeForItem(currentItem, forceSelectedSourceTexture) ||
          !shouldLoadSourceTexture(currentItem, upgradePreviewImage, stageScaleRef.current, {
            force: forceSelectedSourceTexture,
            isVisible: sourceUpgradeEligibleIdsRef.current.has(currentItem.id),
            sourceTextureByteSize: estimateSourceTextureByteSize(currentItem, upgradePreviewImage),
            residentTextureBytes: getResidentTextureBytes(),
            existingTextureBytes:
              spriteRecordsRef.current.get(currentItem.id)?.textureByteSize ?? 0,
            residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES
          })
        ) {
          cancelPendingLoad(queued.requestToken)
          continue
        }

        if (!startImageLoad(currentItem, 'source-upgrade', queued.priority, queued.requestToken)) {
          return
        }
      }
    }

    const queueSourceUpgrade = (item: CanvasImageItem, priority: number) => {
      if (!item.src) {
        return
      }
      const pendingToken = pendingLoadRequestTokenByIdRef.current.get(item.id)
      if (pendingToken && isCurrentImageLoadToken(pendingToken, item)) {
        return
      }

      const requestToken = beginImageLoadToken(item)
      sourceUpgradeQueueRef.current = sourceUpgradeQueueRef.current.filter(
        (entry) => entry.itemId !== item.id
      )
      pendingLoadsRef.current.add(item.id)
      pendingLoadSrcByIdRef.current.set(item.id, item.src)
      pendingLoadRequestTokenByIdRef.current.set(item.id, requestToken)
      insertProjectCanvasWebGLPriorityQueueEntry(sourceUpgradeQueueRef.current, {
        itemId: item.id,
        src: item.src,
        priority,
        sourceRevisionKey: requestToken.sourceRevisionKey,
        requestToken
      })
      pumpSourceUpgradeQueue()
    }

    const clearPendingThumbnailLoad = (itemId: string, src: string, sourceRevisionKey?: string) => {
      if (
        pendingThumbnailLoadSrcByIdRef.current.get(itemId) === src &&
        (sourceRevisionKey === undefined ||
          thumbnailLoadRevisionByIdRef.current.get(itemId) === sourceRevisionKey)
      ) {
        pendingThumbnailLoadSrcByIdRef.current.delete(itemId)
        thumbnailLoadRevisionByIdRef.current.delete(itemId)
      }
    }

    function pumpThumbnailLoadQueue() {
      if (isViewportInteractingRef.current || isPerformanceThrottledRef.current) {
        return
      }

      while (
        activeThumbnailLoadCountRef.current < PROJECT_CANVAS_WEBGL_THUMBNAIL_UPGRADE_CONCURRENCY &&
        thumbnailLoadQueueRef.current.length > 0
      ) {
        const queued = thumbnailLoadQueueRef.current.shift()
        if (!queued) {
          return
        }

        const currentItem = currentItemByIdRef.current.get(queued.itemId)
        if (
          !currentItem ||
          getCanvasImageSourceRevisionKey(currentItem) !== queued.sourceRevisionKey ||
          pendingThumbnailLoadSrcByIdRef.current.get(queued.itemId) !== queued.src ||
          thumbnailLoadRevisionByIdRef.current.get(queued.itemId) !== queued.sourceRevisionKey
        ) {
          clearPendingThumbnailLoad(queued.itemId, queued.src, queued.sourceRevisionKey)
          continue
        }

        activeThumbnailLoadCountRef.current += 1
        const requestGeneration = thumbnailLoadGenerationByIdRef.current.get(queued.itemId) ?? 0
        const requestRevisionKey = queued.sourceRevisionKey
        const abortController = new AbortController()
        thumbnailLoadAbortByIdRef.current.get(queued.itemId)?.abort()
        thumbnailLoadAbortByIdRef.current.set(queued.itemId, abortController)
        imageFileReadCountRef.current += 1
        void loadImageElement(queued.src, {
          crossOrigin: shouldUseAnonymousCrossOrigin(queued.src) ? 'anonymous' : null,
          signal: abortController.signal
        })
          .then((image) => {
            if (thumbnailLoadGenerationByIdRef.current.get(queued.itemId) !== requestGeneration) {
              closeCanvasImageAssetIfPossible(image)
              return
            }
            clearPendingThumbnailLoad(queued.itemId, queued.src, requestRevisionKey)
            const nextItem = currentItemByIdRef.current.get(queued.itemId)
            if (
              !nextItem?.thumbnailSet?.levels.some((level) => level.src === queued.src) ||
              getCanvasImageSourceRevisionKey(nextItem) !== requestRevisionKey
            ) {
              closeCanvasImageAssetIfPossible(image)
              return
            }
            failedThumbnailLoadSrcByIdRef.current.delete(queued.itemId)
            failedThumbnailLoadRevisionByIdRef.current.delete(queued.itemId)
            setCachedImageRecord({
              cache: thumbnailCacheRef.current,
              cacheKind: 'thumbnail',
              itemId: queued.itemId,
              image,
              src: queued.src,
              sourceRevisionKey: requestRevisionKey,
              providedImageIdentityKey: getCanvasImageAssetIdentityKey(nextItem.image),
              imageBitmapOwnership: 'owned'
            })
            scheduleImageVersionUpdate()
          })
          .catch(() => {
            if (abortController.signal.aborted) return
            if (thumbnailLoadGenerationByIdRef.current.get(queued.itemId) !== requestGeneration) {
              return
            }
            clearPendingThumbnailLoad(queued.itemId, queued.src, requestRevisionKey)
            const nextItem = currentItemByIdRef.current.get(queued.itemId)
            if (
              nextItem?.thumbnailSet?.levels.some((level) => level.src === queued.src) &&
              getCanvasImageSourceRevisionKey(nextItem) === requestRevisionKey
            ) {
              pendingTextureReacquireIdsRef.current.delete(queued.itemId)
              failedThumbnailLoadSrcByIdRef.current.set(queued.itemId, queued.src)
              failedThumbnailLoadRevisionByIdRef.current.set(queued.itemId, requestRevisionKey)
              scheduleImageVersionUpdate()
            }
          })
          .finally(() => {
            if (thumbnailLoadAbortByIdRef.current.get(queued.itemId) === abortController) {
              thumbnailLoadAbortByIdRef.current.delete(queued.itemId)
            }
            activeThumbnailLoadCountRef.current = Math.max(
              0,
              activeThumbnailLoadCountRef.current - 1
            )
            pumpThumbnailLoadQueue()
          })
      }
    }

    const queueThumbnailLoad = (item: CanvasImageItem, src: string, priority: number) => {
      if (isViewportInteractingRef.current || isPerformanceThrottledRef.current) {
        return false
      }

      const sourceRevisionKey = getCanvasImageSourceRevisionKey(item)
      const failedSrc = failedThumbnailLoadSrcByIdRef.current.get(item.id)
      const failedRevisionKey = failedThumbnailLoadRevisionByIdRef.current.get(item.id)
      if (failedSrc === src && failedRevisionKey === sourceRevisionKey) {
        return false
      }
      if (failedSrc && (failedSrc !== src || failedRevisionKey !== sourceRevisionKey)) {
        failedThumbnailLoadSrcByIdRef.current.delete(item.id)
        failedThumbnailLoadRevisionByIdRef.current.delete(item.id)
      }

      const pendingSrc = pendingThumbnailLoadSrcByIdRef.current.get(item.id)
      const pendingRevisionKey = thumbnailLoadRevisionByIdRef.current.get(item.id)
      if (pendingSrc === src && pendingRevisionKey === sourceRevisionKey) {
        reprioritizeProjectCanvasWebGLPriorityQueueEntry(
          thumbnailLoadQueueRef.current,
          item.id,
          src,
          priority
        )
        pumpThumbnailLoadQueue()
        return true
      }

      if (pendingSrc || thumbnailLoadAbortByIdRef.current.has(item.id)) {
        thumbnailLoadAbortByIdRef.current.get(item.id)?.abort()
        thumbnailLoadAbortByIdRef.current.delete(item.id)
        thumbnailLoadQueueRef.current = thumbnailLoadQueueRef.current.filter(
          (entry) => entry.itemId !== item.id
        )
      }
      pendingThumbnailLoadSrcByIdRef.current.set(item.id, src)
      thumbnailLoadRevisionByIdRef.current.set(item.id, sourceRevisionKey)
      thumbnailLoadGenerationByIdRef.current.set(item.id, nextThumbnailLoadGenerationRef.current++)
      insertProjectCanvasWebGLPriorityQueueEntry(thumbnailLoadQueueRef.current, {
        itemId: item.id,
        src,
        priority,
        sourceRevisionKey
      })
      pumpThumbnailLoadQueue()
      return true
    }

    const dropDecodedRecordsForImage = (itemId: string, image: CanvasImageAsset) => {
      if (imageCacheRef.current.get(itemId)?.image === image) {
        deleteCachedImageRecord(imageCacheRef.current, itemId, 'manual')
      }
      if (thumbnailCacheRef.current.get(itemId)?.image === image) {
        deleteCachedImageRecord(thumbnailCacheRef.current, itemId, 'manual')
      }
    }

    // A decode whose pixels were released after their upload is only a handle for that
    // texture. Once the texture is gone the handle is stale and must not be drawn.
    const isStaleReleasedDecodedImage = (item: CanvasImageItem, image: CanvasImageAsset) => {
      if (!isProjectCanvasDecodedImageReleased(image)) {
        return false
      }

      const cachedSource = imageCacheRef.current.get(item.id)
      const cachedThumbnail = thumbnailCacheRef.current.get(item.id)
      const decodedVariantKey =
        cachedSource?.image === image
          ? getProjectCanvasDecodedVariantKey(cachedSource)
          : cachedThumbnail?.image === image
            ? getProjectCanvasDecodedVariantKey(cachedThumbnail)
            : null
      if (decodedVariantKey === null) {
        return true
      }

      return (
        sharedTexturePoolRef.current.getRefCount(
          getCanvasImageSharedTextureKey(
            item,
            image,
            decodedVariantKey,
            getCanvasImageAssetIdentityKey(image)
          )
        ) === 0
      )
    }

    const ensureImage = (item: CanvasImageItem, sourceUpgradePriority: number) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const image = resolveImageForItem(item, sourceUpgradePriority)
        if (!image || !isStaleReleasedDecodedImage(item, image)) {
          if (image) {
            const cachedSource = imageCacheRef.current.get(item.id)
            const cachedThumbnail = thumbnailCacheRef.current.get(item.id)
            const wantedRecord =
              cachedSource?.image === image
                ? cachedSource
                : cachedThumbnail?.image === image
                  ? cachedThumbnail
                  : undefined
            if (wantedRecord) {
              // This pass draws it (now, or in a later batch): not an unused decode.
              wantedRecord.wantedGeneration = spriteReconcileGeneration
              wantedRecord.lastTouchedAt = decodedRecordTouchCounterRef.current += 1
            }
          }
          return image
        }
        // Decode it again: the next attempt falls back to what is still drawable.
        dropDecodedRecordsForImage(item.id, image)
      }

      return item.image ?? null
    }

    const resolveImageForItem = (item: CanvasImageItem, sourceUpgradePriority: number) => {
      const failedSourceUpgradeSrc = failedSourceUpgradeSrcByIdRef.current.get(item.id)
      const skippedSourceUpgradeSrc = skippedSourceUpgradeSrcByIdRef.current.get(item.id)
      if (failedSourceUpgradeSrc && failedSourceUpgradeSrc !== item.src) {
        failedSourceUpgradeSrcByIdRef.current.delete(item.id)
      }
      if (skippedSourceUpgradeSrc && skippedSourceUpgradeSrc !== item.src) {
        skippedSourceUpgradeSrcByIdRef.current.delete(item.id)
      }
      if (
        item.image &&
        (failedSourceUpgradeSrc === item.src || skippedSourceUpgradeSrc === item.src)
      ) {
        deleteCachedImageRecord(imageCacheRef.current, item.id, 'budget-pressure')
        return item.image
      }

      let cached = imageCacheRef.current.get(item.id)
      if (
        cached &&
        !isCachedImageRecordCurrent(cached, item, getCanvasImageAssetIdentityKey(item.image))
      ) {
        deleteCachedImageRecord(imageCacheRef.current, item.id, 'replaced')
        cached = undefined
      }
      let fallbackImage = item.image
      const existingRecord = spriteRecordsRef.current.get(item.id)
      const forceSelectedSourceTexture = shouldForceSelectedSourceTextureUpgrade(
        item.id,
        selectedIds,
        stageScaleRef.current
      )
      const cachedThumbnail = thumbnailCacheRef.current.get(item.id)
      const hasCurrentThumbnailCache =
        cachedThumbnail &&
        isCachedImageRecordCurrent(
          cachedThumbnail,
          item,
          getCanvasImageAssetIdentityKey(item.image)
        ) &&
        isCanvasThumbnailSetFresh(item.thumbnailSet, item.sourceIdentity) &&
        item.thumbnailSet.levels.some((level) => level.src === cachedThumbnail.src)
      const currentThumbnail = hasCurrentThumbnailCache ? cachedThumbnail : null
      if (currentThumbnail) {
        fallbackImage = currentThumbnail.image
      } else if (cachedThumbnail) {
        deleteCachedImageRecord(thumbnailCacheRef.current, item.id, 'replaced')
      }
      // A texture that must be refreshed but cannot be uploaded again is replaced by a new
      // decode of the same level. Until that decode is uploaded the old texture stays.
      const reacquireGeneration = pendingTextureReacquireIdsRef.current.has(item.id)
        ? (textureGenerationByIdRef.current.get(item.id) ?? 0)
        : 0
      const shownImage =
        reacquireGeneration > 0 ? renderItemsRef.current.get(item.id)?.image : undefined
      if (
        currentThumbnail &&
        shownImage === currentThumbnail.image &&
        currentThumbnail.textureGeneration < reacquireGeneration &&
        isProjectCanvasDecodedImageReleased(currentThumbnail.image)
      ) {
        queueThumbnailLoad(item, currentThumbnail.src, sourceUpgradePriority)
      }
      const failedThumbnailSrc = failedThumbnailLoadSrcByIdRef.current.get(item.id)
      if (
        failedThumbnailSrc &&
        (failedThumbnailLoadRevisionByIdRef.current.get(item.id) !==
          getCanvasImageSourceRevisionKey(item) ||
          !item.thumbnailSet?.levels.some((level) => level.src === failedThumbnailSrc))
      ) {
        failedThumbnailLoadSrcByIdRef.current.delete(item.id)
        failedThumbnailLoadRevisionByIdRef.current.delete(item.id)
      }
      const thumbnailLevel = resolveCanvasImageThumbnailLodLevel(
        item,
        fallbackImage ?? null,
        stageScaleRef.current,
        {
          currentThumbnailSrc: currentThumbnail?.src ?? null,
          residentCandidateImageCount: residentCandidateImageCountForThumbnailLod
        }
      )
      let thumbnailUpgradeQueued = false
      if (thumbnailLevel?.src) {
        if (currentThumbnail?.src === thumbnailLevel.src) {
          fallbackImage = currentThumbnail.image
        } else if (fallbackImage) {
          thumbnailUpgradeQueued = queueThumbnailLoad(
            item,
            thumbnailLevel.src,
            sourceUpgradePriority
          )
        }
      }
      if (cached) {
        failedLoadSrcByIdRef.current.delete(item.id)
        if (
          shownImage === cached.image &&
          cached.textureGeneration < reacquireGeneration &&
          isProjectCanvasDecodedImageReleased(cached.image) &&
          !isViewportInteractingRef.current &&
          !isPerformanceThrottledRef.current
        ) {
          if (fallbackImage) {
            queueSourceUpgrade(item, sourceUpgradePriority)
          } else {
            startImageLoad(item, 'initial', sourceUpgradePriority)
          }
        }
        const cachedSourceDecision = resolveCanvasImageLodDecision({
          item,
          image: fallbackImage ?? null,
          stageScale: stageScaleRef.current,
          forceSource: forceSelectedSourceTexture,
          isVisible: true,
          sourceTextureByteSize: estimateSourceTextureByteSize(item, fallbackImage ?? cached.image),
          residentTextureBytes: getResidentTextureBytes(),
          existingTextureBytes: existingRecord?.textureByteSize ?? 0,
          residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
          deviceScale: getProjectCanvasRenderDeviceScale(),
          sourceTextureResident: true
        })
        if (fallbackImage && !cachedSourceDecision.shouldUseSourceTexture) {
          if (
            thumbnailLevel?.src &&
            currentThumbnail?.src !== thumbnailLevel.src &&
            failedThumbnailLoadSrcByIdRef.current.get(item.id) !== thumbnailLevel.src &&
            existingRecord &&
            renderItemsRef.current.get(item.id)?.image === cached.image
          ) {
            // The level that should replace the source texture is not decoded yet. Keep the
            // sharper texture on screen instead of dropping to the small preview in between.
            return cached.image
          }
          if (
            isProjectCanvasDecodedImageReleased(cached.image) &&
            // A stale fallback is dropped by the caller, which then asks again: the source
            // texture has to stay on screen until the fallback level is decoded.
            !isStaleReleasedDecodedImage(item, fallbackImage)
          ) {
            // The source is not wanted at this zoom or selection any more. Its pixels live
            // only in the texture, which goes away with the sprite: drop the handle now.
            // (A source decode that was never uploaded stays as an unused decode and is
            // bounded by the LRU.)
            deleteCachedImageRecord(imageCacheRef.current, item.id, 'budget-pressure')
          }
          return fallbackImage
        }
        if (!fallbackImage && !cachedSourceDecision.shouldUseSourceTexture) {
          return null
        }
        return cached.image
      }

      const shouldUpgradeToSource =
        fallbackImage &&
        shouldLoadSourceTexture(item, fallbackImage, stageScaleRef.current, {
          force: forceSelectedSourceTexture,
          isVisible: true,
          sourceTextureByteSize: estimateSourceTextureByteSize(item, fallbackImage),
          residentTextureBytes: getResidentTextureBytes(),
          existingTextureBytes: existingRecord?.textureByteSize ?? 0,
          residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES
        })
      if (
        shouldUpgradeToSource &&
        (failedSourceUpgradeSrc === item.src || skippedSourceUpgradeSrc === item.src)
      ) {
        return fallbackImage
      }
      if (fallbackImage && thumbnailUpgradeQueued && !forceSelectedSourceTexture) {
        failedLoadSrcByIdRef.current.delete(item.id)
        return fallbackImage
      }
      if (
        fallbackImage &&
        shouldUpgradeToSource &&
        shouldSuppressSourceUpgradeForItem(item, forceSelectedSourceTexture)
      ) {
        failedLoadSrcByIdRef.current.delete(item.id)
        return fallbackImage
      }
      if (fallbackImage && isViewportInteractingRef.current) {
        failedLoadSrcByIdRef.current.delete(item.id)
        return fallbackImage
      }
      if (fallbackImage && shouldUpgradeToSource) {
        failedLoadSrcByIdRef.current.delete(item.id)
        queueSourceUpgrade(item, sourceUpgradePriority)
        return fallbackImage
      }
      if (fallbackImage) {
        failedLoadSrcByIdRef.current.delete(item.id)
        return fallbackImage
      }

      const failedSrc = failedLoadSrcByIdRef.current.get(item.id)
      if (failedSrc === item.src) {
        return null
      }
      if (failedSrc) {
        failedLoadSrcByIdRef.current.delete(item.id)
      }
      if (isViewportInteractingRef.current || isPerformanceThrottledRef.current) {
        return null
      }

      const initialSourceDecision = resolveCanvasImageLodDecision({
        item,
        image: null,
        stageScale: stageScaleRef.current,
        isVisible: true,
        sourceTextureByteSize: estimateSourceTextureByteSize(item, null),
        residentTextureBytes: getResidentTextureBytes(),
        existingTextureBytes: existingRecord?.textureByteSize ?? 0,
        residentTextureBudgetBytes: PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES,
        deviceScale: getProjectCanvasRenderDeviceScale()
      })
      if (!initialSourceDecision.shouldUseSourceTexture) {
        return null
      }

      const pendingToken = pendingLoadRequestTokenByIdRef.current.get(item.id)
      if (!item.src || (pendingToken && isCurrentImageLoadToken(pendingToken, item))) {
        return null
      }

      startImageLoad(item, 'initial', sourceUpgradePriority)
      return null
    }

    failedLoadSrcByIdRef.current.forEach((_src, itemId) => {
      if (!nextIds.has(itemId)) {
        failedLoadSrcByIdRef.current.delete(itemId)
      }
    })
    imageLoadRetriesRef.current?.retain(nextIds)
    failedSourceUpgradeSrcByIdRef.current.forEach((_src, itemId) => {
      if (!nextIds.has(itemId)) {
        failedSourceUpgradeSrcByIdRef.current.delete(itemId)
      }
    })
    skippedSourceUpgradeSrcByIdRef.current.forEach((_src, itemId) => {
      if (!nextIds.has(itemId)) {
        skippedSourceUpgradeSrcByIdRef.current.delete(itemId)
      }
    })
    pendingLoadRequestTokenByIdRef.current.forEach((requestToken, itemId) => {
      const currentItem = itemById.get(itemId)
      if (!currentItem || !isCurrentImageLoadToken(requestToken, currentItem)) {
        cancelPendingLoad(requestToken)
        if (!currentItem) {
          imageLoadRequestTokensRef.current.invalidate(itemId)
        }
      }
    })
    pendingThumbnailLoadSrcByIdRef.current.forEach((pendingSrc, itemId) => {
      const currentItem = itemById.get(itemId)
      const pendingRevisionKey = thumbnailLoadRevisionByIdRef.current.get(itemId)
      const isCurrentThumbnailSource = Boolean(
        currentItem?.thumbnailSet &&
        pendingRevisionKey === getCanvasImageSourceRevisionKey(currentItem) &&
        isCanvasThumbnailSetFresh(currentItem.thumbnailSet, currentItem.sourceIdentity) &&
        currentItem.thumbnailSet.levels.some((level) => level.src === pendingSrc)
      )
      if (!nextIds.has(itemId) || !isCurrentThumbnailSource) {
        thumbnailLoadAbortByIdRef.current.get(itemId)?.abort()
        thumbnailLoadAbortByIdRef.current.delete(itemId)
        pendingThumbnailLoadSrcByIdRef.current.delete(itemId)
        thumbnailLoadRevisionByIdRef.current.delete(itemId)
        thumbnailLoadQueueRef.current = thumbnailLoadQueueRef.current.filter(
          (entry) => entry.itemId !== itemId
        )
        if (nextIds.has(itemId)) {
          thumbnailLoadGenerationByIdRef.current.set(
            itemId,
            nextThumbnailLoadGenerationRef.current++
          )
        } else {
          // Drop per-item state once the item is gone. A global generation keeps
          // a late callback from matching a future item that reuses this id.
          thumbnailLoadGenerationByIdRef.current.delete(itemId)
        }
      }
    })
    failedThumbnailLoadSrcByIdRef.current.forEach((failedSrc, itemId) => {
      const currentItem = itemById.get(itemId)
      if (
        !currentItem ||
        failedThumbnailLoadRevisionByIdRef.current.get(itemId) !==
          getCanvasImageSourceRevisionKey(currentItem) ||
        !currentItem.thumbnailSet?.levels.some((level) => level.src === failedSrc)
      ) {
        failedThumbnailLoadSrcByIdRef.current.delete(itemId)
        failedThumbnailLoadRevisionByIdRef.current.delete(itemId)
      }
    })
    previewStateRef.current.forEach((_preview, itemId) => {
      if (!nextIds.has(itemId)) {
        previewStateRef.current.delete(itemId)
      }
    })
    thumbnailLoadGenerationByIdRef.current.forEach((_generation, itemId) => {
      if (!nextIds.has(itemId)) {
        thumbnailLoadGenerationByIdRef.current.delete(itemId)
      }
    })
    textureGenerationByIdRef.current.forEach((_generation, itemId) => {
      if (!nextIds.has(itemId)) {
        textureGenerationByIdRef.current.delete(itemId)
        pendingTextureReacquireIdsRef.current.delete(itemId)
      }
    })
    initialLoadQueueRef.current = initialLoadQueueRef.current.filter((entry) => {
      const item = itemById.get(entry.itemId)
      const shouldKeep = Boolean(
        item &&
        pendingLoadRequestTokenByIdRef.current.get(entry.itemId) === entry.requestToken &&
        isCurrentImageLoadToken(entry.requestToken, item)
      )
      if (!shouldKeep) {
        cancelPendingLoad(entry.requestToken)
      }
      return shouldKeep
    })
    sourceUpgradeQueueRef.current = sourceUpgradeQueueRef.current.filter((entry) => {
      const item = itemById.get(entry.itemId)
      const shouldKeep = Boolean(
        item &&
        pendingLoadRequestTokenByIdRef.current.get(entry.itemId) === entry.requestToken &&
        isCurrentImageLoadToken(entry.requestToken, item)
      )
      if (!shouldKeep) {
        cancelPendingLoad(entry.requestToken)
      }
      return shouldKeep
    })
    thumbnailLoadQueueRef.current = thumbnailLoadQueueRef.current.filter((entry) => {
      const item = itemById.get(entry.itemId)
      return Boolean(
        item &&
        nextIds.has(entry.itemId) &&
        pendingThumbnailLoadSrcByIdRef.current.get(entry.itemId) === entry.src &&
        thumbnailLoadRevisionByIdRef.current.get(entry.itemId) === entry.sourceRevisionKey &&
        getCanvasImageSourceRevisionKey(item) === entry.sourceRevisionKey
      )
    })
    const currentStageScale = stageScaleRef.current
    const currentStagePos = stagePosRef.current
    const currentStageSize = stageSizeRef.current
    const safeScale = Math.max(Math.abs(currentStageScale), PROJECT_CANVAS_MIN_STAGE_SCALE)
    const residentCandidateIds = new Set<string>()
    const selectedCount = selectedIds?.size ?? 0
    const shouldPinSelectedItems =
      selectedCount > 0 && selectedCount <= PROJECT_CANVAS_WEBGL_SELECTED_RESIDENT_LIMIT
    const shouldProtectSelectedItems =
      selectedCount > 0 && selectedCount <= PROJECT_CANVAS_WEBGL_SELECTED_PROTECTED_LIMIT
    const viewportBounds = currentStageSize
      ? getCanvasViewportBounds(currentStagePos, currentStageSize, safeScale)
      : null
    const expandedViewportBounds = viewportBounds
      ? {
          minX: viewportBounds.x - PROJECT_CANVAS_WEBGL_IMAGE_VISIBLE_OVERSCAN_PX / safeScale,
          minY: viewportBounds.y - PROJECT_CANVAS_WEBGL_IMAGE_VISIBLE_OVERSCAN_PX / safeScale,
          maxX:
            viewportBounds.x +
            viewportBounds.width +
            PROJECT_CANVAS_WEBGL_IMAGE_VISIBLE_OVERSCAN_PX / safeScale,
          maxY:
            viewportBounds.y +
            viewportBounds.height +
            PROJECT_CANVAS_WEBGL_IMAGE_VISIBLE_OVERSCAN_PX / safeScale
        }
      : null

    previewStateRef.current.forEach((preview, itemId) => {
      if (
        nextIds.has(itemId) &&
        (!expandedViewportBounds ||
          doCanvasBoundsIntersect(getPreviewVisibilityBounds(preview), expandedViewportBounds))
      ) {
        residentCandidateIds.add(itemId)
      }
    })
    if (shouldPinSelectedItems) {
      selectedIds?.forEach((itemId) => {
        if (nextIds.has(itemId)) {
          residentCandidateIds.add(itemId)
        }
      })
    }
    if (currentStageSize) {
      queryCanvasSpatialIndex(itemSpatialIndex, expandedViewportBounds!).forEach((item) => {
        residentCandidateIds.add(item.id)
      })
    } else {
      items.forEach((item) => residentCandidateIds.add(item.id))
    }
    suppressDenseSourceUpgrades =
      residentCandidateIds.size > PROJECT_CANVAS_WEBGL_DENSE_SOURCE_UPGRADE_CANDIDATE_LIMIT &&
      safeScale < PROJECT_CANVAS_WEBGL_DENSE_SOURCE_UPGRADE_MAX_SCALE
    sourceUpgradeEligibleIdsRef.current = residentCandidateIds
    residentCandidateIdsRef.current = residentCandidateIds
    pendingThumbnailLoadSrcByIdRef.current.forEach((_pendingSrc, itemId) => {
      if (residentCandidateIds.has(itemId)) return
      thumbnailLoadAbortByIdRef.current.get(itemId)?.abort()
      thumbnailLoadAbortByIdRef.current.delete(itemId)
      pendingThumbnailLoadSrcByIdRef.current.delete(itemId)
      thumbnailLoadRevisionByIdRef.current.delete(itemId)
      thumbnailLoadQueueRef.current = thumbnailLoadQueueRef.current.filter(
        (entry) => entry.itemId !== itemId
      )
      thumbnailLoadGenerationByIdRef.current.set(itemId, nextThumbnailLoadGenerationRef.current++)
    })
    sourceUpgradeQueueRef.current = sourceUpgradeQueueRef.current.filter((entry) => {
      const item = itemById.get(entry.itemId)
      if (!item) {
        cancelPendingLoad(entry.requestToken)
        return false
      }
      const forceSelectedSourceTexture = shouldForceSelectedSourceTextureUpgrade(
        item.id,
        selectedIds,
        stageScaleRef.current
      )
      const shouldKeep =
        residentCandidateIds.has(entry.itemId) &&
        nextIds.has(entry.itemId) &&
        pendingLoadRequestTokenByIdRef.current.get(entry.itemId) === entry.requestToken &&
        isCurrentImageLoadToken(entry.requestToken, item) &&
        !shouldSuppressSourceUpgradeForItem(item, forceSelectedSourceTexture)
      if (!shouldKeep) {
        cancelPendingLoad(entry.requestToken)
      }
      return shouldKeep
    })

    const viewportCenter = viewportBounds
      ? {
          x: viewportBounds.x + viewportBounds.width / 2,
          y: viewportBounds.y + viewportBounds.height / 2
        }
      : null
    const getSourceUpgradePriority = (item: CanvasImageItem) => {
      const bounds = getCanvasItemBounds(item)
      const itemCenterX = bounds.minX + (bounds.maxX - bounds.minX) / 2
      const itemCenterY = bounds.minY + (bounds.maxY - bounds.minY) / 2
      const distanceFromCenter = viewportCenter
        ? Math.hypot(itemCenterX - viewportCenter.x, itemCenterY - viewportCenter.y)
        : 0
      return (
        (shouldPinSelectedItems && selectedIds?.has(item.id) ? 1_000_000 : 0) - distanceFromCenter
      )
    }
    const compareResidentCandidateItems = (left: CanvasImageItem, right: CanvasImageItem) => {
      const leftSelectedRank = shouldPinSelectedItems && selectedIds?.has(left.id) ? 1 : 0
      const rightSelectedRank = shouldPinSelectedItems && selectedIds?.has(right.id) ? 1 : 0
      if (leftSelectedRank !== rightSelectedRank) {
        return rightSelectedRank - leftSelectedRank
      }

      const leftPreviewRank = previewStateRef.current.has(left.id) ? 1 : 0
      const rightPreviewRank = previewStateRef.current.has(right.id) ? 1 : 0
      if (leftPreviewRank !== rightPreviewRank) {
        return rightPreviewRank - leftPreviewRank
      }

      const leftBounds = getCanvasItemBounds(left)
      const rightBounds = getCanvasItemBounds(right)
      if (leftBounds.minY !== rightBounds.minY) {
        return leftBounds.minY - rightBounds.minY
      }
      if (leftBounds.minX !== rightBounds.minX) {
        return leftBounds.minX - rightBounds.minX
      }

      return left.zIndex - right.zIndex
    }
    refreshProjectCanvasWebGLPriorityQueuePriorities(sourceUpgradeQueueRef.current, (entry) => {
      const item = itemById.get(entry.itemId)
      return item ? getSourceUpgradePriority(item) : undefined
    })
    const residentCandidateItems: CanvasImageItem[] = []
    residentCandidateIds.forEach((itemId) => {
      const item = itemById.get(itemId)
      if (item) {
        residentCandidateItems.push(item)
      }
    })
    const orderedItems = residentCandidateItems.sort(compareResidentCandidateItems)
    const residentTargetIds = new Set<string>()
    const addResidentTarget = (itemId: string) => {
      if (
        residentTargetIds.size < PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT &&
        residentCandidateIds.has(itemId) &&
        nextIds.has(itemId)
      ) {
        residentTargetIds.add(itemId)
      }
    }
    previewStateRef.current.forEach((_preview, itemId) => addResidentTarget(itemId))
    if (shouldPinSelectedItems) {
      selectedIds?.forEach((itemId) => addResidentTarget(itemId))
    }
    orderedItems.forEach((item) => addResidentTarget(item.id))
    thumbnailLoadQueueRef.current = thumbnailLoadQueueRef.current.filter((entry) => {
      const item = itemById.get(entry.itemId)
      const shouldKeep = Boolean(
        item &&
        item.thumbnailSet?.levels.some((level) => level.src === entry.src) &&
        getCanvasImageSourceRevisionKey(item) === entry.sourceRevisionKey &&
        residentCandidateIds.has(entry.itemId) &&
        residentTargetIds.has(entry.itemId) &&
        nextIds.has(entry.itemId) &&
        pendingThumbnailLoadSrcByIdRef.current.get(entry.itemId) === entry.src &&
        thumbnailLoadRevisionByIdRef.current.get(entry.itemId) === entry.sourceRevisionKey
      )
      if (!shouldKeep) {
        clearPendingThumbnailLoad(entry.itemId, entry.src, entry.sourceRevisionKey)
      }
      return shouldKeep
    })
    refreshProjectCanvasWebGLPriorityQueuePriorities(thumbnailLoadQueueRef.current, (entry) => {
      const item = itemById.get(entry.itemId)
      return item ? getSourceUpgradePriority(item) : undefined
    })
    pumpThumbnailLoadQueue()
    pruneDecodedImageCacheForResidentTargets({
      cache: imageCacheRef.current,
      liveIds: nextIds,
      residentTargetIds
    })
    pruneDecodedImageCacheForResidentTargets({
      cache: thumbnailCacheRef.current,
      liveIds: nextIds,
      residentTargetIds
    })
    const residentCandidateImageCount = residentCandidateIds.size
    residentCandidateImageCountForThumbnailLod = residentCandidateImageCount
    const viewportCulledImageCount = Math.max(0, items.length - residentCandidateImageCount)
    const spatialTilePresentationIds = new Set([
      ...spatialTilePresentationTaskByIdRef.current.keys(),
      ...spatialTilePresentationBudgetReservationIdsRef.current.keys()
    ])
    for (const itemId of spatialTilePresentationIds) {
      if (!nextIds.has(itemId) || !residentCandidateIds.has(itemId)) {
        spatialTilePresentationAbortByIdRef.current.get(itemId)?.abort()
        spatialTilePresentationAbortByIdRef.current.delete(itemId)
        spatialTilePresentationTaskByIdRef.current.delete(itemId)
        spatialTilePresentationSourceKeyByIdRef.current.delete(itemId)
        spatialTilePresentationGenerationByIdRef.current.delete(itemId)
        spatialTilePresentationVisibleTileCountRef.current.delete(itemId)
        spatialTilePresentationPrefetchTileCountRef.current.delete(itemId)
        spatialTilePresentationTextureBytesByIdRef.current.delete(itemId)
        const uploadReservationIds = spatialTileUploadReservationIdsRef.current.get(itemId)
        uploadReservationIds?.forEach((reservationId) =>
          resourceBudgetTrackerRef.current.remove(reservationId)
        )
        spatialTileUploadReservationIdsRef.current.delete(itemId)
        spatialTileResourceManagerRef.current.invalidateTile(itemId)
        const tileReservationId = spatialTilePresentationBudgetReservationIdsRef.current.get(itemId)
        if (tileReservationId) {
          resourceBudgetTrackerRef.current.remove(tileReservationId)
          spatialTilePresentationBudgetReservationIdsRef.current.delete(itemId)
        }
      }
    }
    const spriteReconcileBatchSize = getProjectCanvasSpriteReconcileBatchSize(
      safeScale,
      isPerformanceThrottledRef.current
    )
    const shouldBatchNewSpriteCreation = residentCandidateImageCount >= spriteReconcileBatchSize * 2
    let newSpriteCreationBudget = shouldBatchNewSpriteCreation
      ? spriteReconcileFrameRef.current === null
        ? spriteReconcileBatchSize
        : 0
      : Number.POSITIVE_INFINITY
    let deferredNewSpriteCount = 0
    const largeTextureUploadGl = getProjectCanvasWebGLFenceContext(appRef.current)
    const canUploadEagerly =
      typeof (appRef.current?.renderer as PixiRendererWithEagerTextureUpload | null | undefined)
        ?.texture?.initSource === 'function'
    const canUploadInStrips = canProjectCanvasRendererUploadInStrips(appRef.current)
    let residentCandidateTextureBytes = 0
    let worldOrderDirty = false
    const nextRenderItems = new Map<string, ProjectCanvasRenderableImage>()
    // Uploads a new texture now and counts its bytes and main-thread time against this
    // display frame's upload budget (checked before the texture was created).
    const uploadTextureNowWithinFrameBudget = (texture: Texture, textureByteSize: number) => {
      const uploadStartedAt = window.performance.now()
      if (!uploadProjectCanvasTextureNow(appRef.current, texture)) {
        return false
      }
      noteProjectCanvasLargeTextureUpload(
        largeTextureUploadPacerRef.current,
        textureByteSize,
        window.performance.now() - uploadStartedAt
      )
      armLargeTextureUploadFrame()
      return true
    }

    const reconcileSpatialTilePresentation = (input: SpatialTileReconcileInput) => {
      if (
        !PROJECT_CANVAS_WEBGL_SPATIAL_TILE_ENABLED ||
        !input.item.sourceFile ||
        !input.item.sourceIdentity
      ) {
        return
      }
      const sourceKey = input.item.sourceIdentity?.cacheKey ?? input.item.src
      const previousSourceKey = spatialTilePresentationSourceKeyByIdRef.current.get(input.item.id)
      const tileSourceKey = [
        sourceKey,
        input.renderItem.sourceWidth,
        input.renderItem.sourceHeight,
        input.renderItem.crop?.x ?? 0,
        input.renderItem.crop?.y ?? 0,
        input.renderItem.crop?.width ?? input.renderItem.sourceWidth,
        input.renderItem.crop?.height ?? input.renderItem.sourceHeight,
        safeScale,
        currentStagePos.x,
        currentStagePos.y,
        viewportBounds?.x ?? 0,
        viewportBounds?.y ?? 0,
        viewportBounds?.width ?? currentStageSize?.width ?? input.renderItem.width,
        viewportBounds?.height ?? currentStageSize?.height ?? input.renderItem.height,
        deviceScaleForReconcileSnapshot,
        input.renderItem.x,
        input.renderItem.y,
        input.renderItem.width,
        input.renderItem.height,
        input.renderItem.scaleX,
        input.renderItem.scaleY,
        input.renderItem.rotation
      ].join(':')
      const previousTask = spatialTilePresentationTaskByIdRef.current.get(input.item.id)
      if (previousTask && previousSourceKey === tileSourceKey) {
        previousTask.catch(() => undefined)
        return
      }
      if (previousTask) {
        previousTask.catch(() => undefined)
        spatialTilePresentationAbortByIdRef.current.get(input.item.id)?.abort()
      }
      const previousController = spatialTilePresentationAbortByIdRef.current.get(input.item.id)
      previousController?.abort()
      const controller = new AbortController()
      spatialTilePresentationAbortByIdRef.current.set(input.item.id, controller)
      spatialTilePresentationSourceKeyByIdRef.current.set(input.item.id, tileSourceKey)
      const presentationGeneration =
        (spatialTilePresentationGenerationByIdRef.current.get(input.item.id) ?? 0) + 1
      spatialTilePresentationGenerationByIdRef.current.set(input.item.id, presentationGeneration)
      const task = reconcileCanvasSpatialTiles(
        {
          itemId: input.item.id,
          zIndex: input.renderItem.zIndex,
          interactionProxy: input.renderItem.interactionProxy,
          transform: input.renderItem,
          sourceWidth: input.renderItem.sourceWidth,
          sourceHeight: input.renderItem.sourceHeight,
          crop: input.renderItem.crop,
          sourceIdentity: input.item.sourceIdentity,
          source: input.item.sourceFile,
          policyInput: {
            sourceWidth: input.renderItem.sourceWidth,
            sourceHeight: input.renderItem.sourceHeight,
            crop: input.renderItem.crop ?? {
              x: 0,
              y: 0,
              width: input.renderItem.sourceWidth,
              height: input.renderItem.sourceHeight
            },
            item: input.renderItem,
            stageScale: safeScale,
            stagePos: currentStagePos,
            deviceScale: deviceScaleForReconcileSnapshot,
            viewport: viewportBounds ?? {
              x: 0,
              y: 0,
              width: currentStageSize?.width ?? input.renderItem.width,
              height: currentStageSize?.height ?? input.renderItem.height
            },
            visible: residentCandidateIds.has(input.item.id),
            overscanTiles: 1
          }
        },
        {
          world: worldRef.current!,
          scheduler: spatialTileSchedulerRef.current,
          resourceManager: spatialTileResourceManagerRef.current,
          onTextureAllocationStart: (bytes, tileIndex) => {
            const reservationId = `project-canvas-webgl:tile-upload:${input.item.id}:${presentationGeneration}:${tileIndex}`
            const decision = resourceBudgetTrackerRef.current.admit({
              id: reservationId,
              gpuUploadBytesInFlight: bytes,
              evictable: false
            })
            if (decision.allowed) {
              const reservationIds =
                spatialTileUploadReservationIdsRef.current.get(input.item.id) ?? new Set<string>()
              reservationIds.add(reservationId)
              spatialTileUploadReservationIdsRef.current.set(input.item.id, reservationIds)
            }
            return decision.allowed
          },
          onTextureAllocationComplete: (_bytes, tileIndex) => {
            const reservationId = `project-canvas-webgl:tile-upload:${input.item.id}:${presentationGeneration}:${tileIndex}`
            resourceBudgetTrackerRef.current.remove(reservationId)
            const reservationIds = spatialTileUploadReservationIdsRef.current.get(input.item.id)
            reservationIds?.delete(reservationId)
            if (reservationIds?.size === 0) {
              spatialTileUploadReservationIdsRef.current.delete(input.item.id)
            }
          },
          createTexture: async (result) => {
            const image = await createImageBitmap(result.blob)
            const texture = createProjectCanvasTexture(image)
            return {
              texture,
              dispose: () => {
                texture.destroy(true)
                image.close()
              }
            }
          },
          itemRuntimeKey: input.item.id,
          generation: presentationGeneration,
          signal: controller.signal,
          onPresentationCommit: ({ tileCount, textureBytes }) => {
            const reservationId = `project-canvas-webgl:tile:${input.item.id}`
            const admission = resourceBudgetTrackerRef.current.admit({
              id: reservationId,
              gpuTextureBytesTotal: textureBytes,
              tileResidentBytes: textureBytes,
              tileVisibleJobs: tileCount,
              evictable: true,
              visible: true,
              selected: selectedIdsRef.current?.has(input.item.id) === true,
              priority: 1,
              lastAccessedAt: window.performance.now()
            })
            if (!admission.allowed) {
              spatialTileResourceManagerRef.current.invalidateTile(
                input.item.id,
                presentationGeneration
              )
              return false
            }
            const previousReservationId =
              spatialTilePresentationBudgetReservationIdsRef.current.get(input.item.id)
            if (previousReservationId && previousReservationId !== reservationId) {
              resourceBudgetTrackerRef.current.remove(previousReservationId)
            }
            spatialTilePresentationBudgetReservationIdsRef.current.set(input.item.id, reservationId)
            spatialTilePresentationVisibleTileCountRef.current.set(input.item.id, tileCount)
            spatialTilePresentationTextureBytesByIdRef.current.set(input.item.id, textureBytes)
            if (spriteRecordsRef.current.has(input.item.id)) {
              destroySpriteRecord(input.item.id, { retainPreview: true })
              renderItemsRef.current.delete(input.item.id)
            }
            queueImageVersionFrame()
            scheduleRender()
            return true
          },
          onPresentationDispose: () => {
            spatialTilePresentationVisibleTileCountRef.current.delete(input.item.id)
            spatialTilePresentationTextureBytesByIdRef.current.delete(input.item.id)
            const reservationId = spatialTilePresentationBudgetReservationIdsRef.current.get(
              input.item.id
            )
            if (reservationId) {
              resourceBudgetTrackerRef.current.remove(reservationId)
              spatialTilePresentationBudgetReservationIdsRef.current.delete(input.item.id)
            }
            queueImageVersionFrame()
          }
        }
      )
      const settledTask = task.then(
        () => undefined,
        () => undefined
      )
      spatialTilePresentationTaskByIdRef.current.set(input.item.id, settledTask)
      void settledTask.finally(() => {
        if (spatialTilePresentationAbortByIdRef.current.get(input.item.id) === controller) {
          spatialTilePresentationAbortByIdRef.current.delete(input.item.id)
        }
        if (spatialTilePresentationTaskByIdRef.current.get(input.item.id) === settledTask) {
          spatialTilePresentationTaskByIdRef.current.delete(input.item.id)
          spatialTilePresentationSourceKeyByIdRef.current.delete(input.item.id)
        }
      })
    }

    for (const [itemId, record] of spriteRecordsRef.current) {
      if (
        nextIds.has(itemId) &&
        residentCandidateIds.has(itemId) &&
        residentTargetIds.has(itemId) &&
        !spatialTilePresentationBudgetReservationIdsRef.current.has(itemId)
      ) {
        continue
      }

      destroySpriteRecord(itemId, { retainPreview: true })
      worldOrderDirty = true
      if (!nextIds.has(itemId)) {
        // A preview belongs to the item identity. Do not retain it after the
        // item is removed, otherwise repeated edits can grow this map forever.
        previewStateRef.current.delete(itemId)
        deleteCachedImageRecord(imageCacheRef.current, itemId, 'removed')
        deleteCachedImageRecord(thumbnailCacheRef.current, itemId, 'removed')
        renderItemsRef.current.delete(itemId)
      }
    }

    const sourceUpgradeBlockedForReconcileSnapshot = isSourceUpgradeIdleBlocked()
    const residentTextureBytesForReconcileSnapshot = getResidentTextureBytes()
    const deviceScaleForReconcileSnapshot = getProjectCanvasRenderDeviceScale()
    const reconciledSnapshotItems = new Map<string, CanvasImageItem>()
    const buildReconcileSnapshot = createProjectCanvasWebGLReconcileSnapshotBuilder()
    const buildItemReconcileSnapshot = (
      item: CanvasImageItem,
      residentTextureBytes: number = residentTextureBytesForReconcileSnapshot
    ) => {
      const cachedSource = imageCacheRef.current.get(item.id)
      const cachedThumbnail = thumbnailCacheRef.current.get(item.id)
      return buildReconcileSnapshot(
        {
          ...item,
          imageIdentityKey: getCanvasImageAssetIdentityKey(item.image),
          extraKeys: [
            residentCandidateImageCount,
            residentTextureBytes,
            suppressDenseSourceUpgrades,
            pendingLoadSrcByIdRef.current.get(item.id),
            pendingThumbnailLoadSrcByIdRef.current.get(item.id),
            thumbnailLoadRevisionByIdRef.current.get(item.id),
            failedLoadSrcByIdRef.current.get(item.id),
            failedSourceUpgradeSrcByIdRef.current.get(item.id),
            skippedSourceUpgradeSrcByIdRef.current.get(item.id),
            failedThumbnailLoadSrcByIdRef.current.get(item.id),
            failedThumbnailLoadRevisionByIdRef.current.get(item.id),
            cachedSource?.src,
            getCanvasImageAssetIdentityKey(cachedSource?.image),
            cachedThumbnail?.src,
            getCanvasImageAssetIdentityKey(cachedThumbnail?.image),
            activeSourceUpgradeSrcByIdRef.current.get(item.id),
            pendingTextureReacquireIdsRef.current.has(item.id)
          ]
        },
        {
          selected: selectedIds?.has(item.id) === true,
          stageScale: safeScale,
          deviceScale: deviceScaleForReconcileSnapshot,
          sourceUpgradeBlocked: sourceUpgradeBlockedForReconcileSnapshot,
          performanceThrottled: isPerformanceThrottledRef.current,
          viewportInteracting: isViewportInteractingRef.current
        }
      )
    }

    orderedItems.forEach((item) => {
      if (!residentCandidateIds.has(item.id) || !residentTargetIds.has(item.id)) {
        return
      }

      const preview = previewStateRef.current.get(item.id)
      if (
        preview &&
        item.x === preview.x &&
        item.y === preview.y &&
        item.width === preview.width &&
        item.height === preview.height &&
        item.scaleX === preview.scaleX &&
        item.scaleY === preview.scaleY &&
        item.rotation === preview.rotation
      ) {
        previewStateRef.current.delete(item.id)
      }

      const existingRecord = spriteRecordsRef.current.get(item.id)
      const previousRenderItem = renderItemsRef.current.get(item.id)
      const previousTileReservationId = spatialTilePresentationBudgetReservationIdsRef.current.get(
        item.id
      )
      if (PROJECT_CANVAS_WEBGL_SPATIAL_TILE_ENABLED && item.sourceFile && item.sourceIdentity) {
        const spatialRenderItem =
          previousRenderItem ?? buildProjectCanvasRenderableImage(item, item.image)
        if (spatialRenderItem) {
          reconcileSpatialTilePresentation({
            item,
            renderItem: spatialRenderItem,
            world,
            generation: spriteReconcileGeneration
          })
        }
      } else {
        spatialTilePresentationAbortByIdRef.current.get(item.id)?.abort()
        spatialTilePresentationAbortByIdRef.current.delete(item.id)
        spatialTilePresentationTaskByIdRef.current.delete(item.id)
        spatialTilePresentationSourceKeyByIdRef.current.delete(item.id)
        spatialTilePresentationGenerationByIdRef.current.delete(item.id)
        spatialTilePresentationVisibleTileCountRef.current.delete(item.id)
        spatialTilePresentationPrefetchTileCountRef.current.delete(item.id)
        spatialTilePresentationTextureBytesByIdRef.current.delete(item.id)
        const uploadReservationIds = spatialTileUploadReservationIdsRef.current.get(item.id)
        uploadReservationIds?.forEach((reservationId) =>
          resourceBudgetTrackerRef.current.remove(reservationId)
        )
        spatialTileUploadReservationIdsRef.current.delete(item.id)
        spatialTileResourceManagerRef.current.invalidateTile(item.id)
        const tileReservationId = spatialTilePresentationBudgetReservationIdsRef.current.get(
          item.id
        )
        if (tileReservationId) {
          resourceBudgetTrackerRef.current.remove(tileReservationId)
          spatialTilePresentationBudgetReservationIdsRef.current.delete(item.id)
        }
      }
      const hasActiveSpatialTilePresentation =
        Boolean(previousTileReservationId) ||
        Boolean(spatialTilePresentationTaskByIdRef.current.get(item.id))
      if (hasActiveSpatialTilePresentation) {
        if (existingRecord) {
          destroySpriteRecord(item.id, { retainPreview: true })
          worldOrderDirty = true
        }
        if (previousRenderItem) {
          nextRenderItems.set(item.id, previousRenderItem)
        }
        reconciledSnapshotItems.set(item.id, item)
        return
      }
      const currentReconcileSnapshot = buildItemReconcileSnapshot(item)
      if (
        existingRecord &&
        previousRenderItem &&
        !previewStateRef.current.has(item.id) &&
        areProjectCanvasWebGLItemReconcileSnapshotsEqual(
          itemReconcileSnapshotByIdRef.current.get(item.id),
          currentReconcileSnapshot
        )
      ) {
        nextRenderItems.set(item.id, previousRenderItem)
        residentCandidateTextureBytes += existingRecord.textureByteSize
        markSpriteRecordUsed(existingRecord)
        setTextureBudgetReservation({
          itemId: item.id,
          image: previousRenderItem.image,
          textureByteSize: existingRecord.textureByteSize,
          sharedTextureKey: existingRecord.sharedTextureKey,
          selected: selectedIds?.has(item.id) === true,
          priority: getSourceUpgradePriority(item),
          lastAccessedAt: existingRecord.lastUsedAt
        })
        reconciledSnapshotItems.set(item.id, item)
        return
      }

      let image = ensureImage(item, getSourceUpgradePriority(item))
      if (!image) {
        if (
          !item.image &&
          shouldSuppressIntermediateOverviewRender(safeScale, isPerformanceThrottledRef.current)
        ) {
          destroySpriteRecord(item.id, { retainPreview: false })
          worldOrderDirty = true
          renderItemsRef.current.delete(item.id)
        }
        return
      }

      let renderItem: ProjectCanvasRenderableImage | null = buildProjectCanvasRenderableImage(
        item,
        image
      )
      if (!renderItem) {
        return
      }
      let textureByteSize = getProjectCanvasTextureByteSize(renderItem)
      if (item.image && image !== item.image && !canUploadProjectCanvasTexture(textureByteSize)) {
        failedSourceUpgradeSrcByIdRef.current.set(item.id, item.src)
        deleteCachedImageRecord(imageCacheRef.current, item.id, 'budget-pressure')
        image = item.image
        renderItem = buildProjectCanvasRenderableImage(item, image)
        if (!renderItem) {
          return
        }
        textureByteSize = getProjectCanvasTextureByteSize(renderItem)
      }
      if (!canUploadProjectCanvasTexture(textureByteSize)) {
        if (!item.image) {
          failedLoadSrcByIdRef.current.set(item.id, item.src)
          deleteCachedImageRecord(imageCacheRef.current, item.id, 'budget-pressure')
        }
        if (existingRecord) {
          const previousRenderItem = renderItemsRef.current.get(item.id)
          if (previousRenderItem) {
            nextRenderItems.set(item.id, previousRenderItem)
          }
        }
        return
      }
      residentCandidateTextureBytes += textureByteSize

      const sourceRevisionKey = getCanvasImageSourceRevisionKey(item)
      const encodedBlobReservationId = `project-canvas-webgl:encoded-blob:${item.id}:${sourceRevisionKey}`
      const encodedBlobBytes = item.sourceFile?.size ?? 0
      resourceBudgetTrackerRef.current.remove(encodedBlobReservationId)
      if (encodedBlobBytes > 0) {
        resourceBudgetTrackerRef.current.upsert({
          id: encodedBlobReservationId,
          encodedBlobBytes,
          evictable: true,
          visible: true,
          lastAccessedAt: window.performance.now()
        })
      } else {
        resourceBudgetTrackerRef.current.remove(encodedBlobReservationId)
      }
      const cachedSourceForVariant = imageCacheRef.current.get(item.id)
      const cachedThumbnailForVariant = thumbnailCacheRef.current.get(item.id)
      const decodedVariantKey =
        cachedSourceForVariant &&
        isProjectCanvasCachedSourceImage(renderItem.image, cachedSourceForVariant)
          ? getProjectCanvasDecodedVariantKey(cachedSourceForVariant)
          : cachedThumbnailForVariant?.image === renderItem.image
            ? getProjectCanvasDecodedVariantKey(cachedThumbnailForVariant)
            : getCanvasImageStableSourceKey(item)
              ? 'provided-source'
              : `provided-object:${getCanvasImageAssetIdentityKey(renderItem.image)}`
      const sharedTextureKey = getCanvasImageSharedTextureKey(
        item,
        renderItem.image,
        decodedVariantKey,
        getCanvasImageAssetIdentityKey(renderItem.image)
      )
      const textureKey = `${getProjectCanvasRenderTextureKey(renderItem)}|${sourceRevisionKey}`
      const transformState = preview ?? renderItem
      const transformKey = getProjectCanvasRenderTransformKey(transformState)
      const targetRenderItem = renderItem
      /**
       * The item keeps the sprite it has while its new texture waits (a large upload in
       * flight, the creation batch of this pass, a decode again, the texture budget). The
       * sprite still has to follow a move, a layer change or a rotation of the item meanwhile;
       * only its texture stays the old one.
       */
      const preserveExistingRenderItem = () => {
        const previousRenderItem = renderItemsRef.current.get(item.id)
        if (!existingRecord || spriteRecordsRef.current.get(item.id) !== existingRecord) {
          if (previousRenderItem) {
            nextRenderItems.set(item.id, previousRenderItem)
          }
          return
        }
        if (syncSpriteRecordEdgeAntialias(existingRecord, transformState.rotation)) {
          worldOrderDirty = true
        }
        if (existingRecord.sprite.zIndex !== item.zIndex) {
          existingRecord.sprite.zIndex = item.zIndex
          worldOrderDirty = true
        }
        if (existingRecord.transformKey !== transformKey) {
          applySpriteTransform(
            existingRecord.sprite,
            {
              textureWidth: existingRecord.textureWidth,
              textureHeight: existingRecord.textureHeight
            },
            transformState
          )
          existingRecord.transformKey = transformKey
        }
        if (previousRenderItem) {
          // Old texture, new place: what clearing a preview later restores.
          nextRenderItems.set(item.id, {
            ...previousRenderItem,
            x: targetRenderItem.x,
            y: targetRenderItem.y,
            width: targetRenderItem.width,
            height: targetRenderItem.height,
            scaleX: targetRenderItem.scaleX,
            scaleY: targetRenderItem.scaleY,
            rotation: targetRenderItem.rotation,
            zIndex: targetRenderItem.zIndex
          })
        }
      }
      const needsNewSpriteRecord = !existingRecord || existingRecord.textureKey !== textureKey
      if (
        needsNewSpriteRecord &&
        isProjectCanvasDecodedImageReleased(renderItem.image) &&
        sharedTexturePoolRef.current.getRefCount(sharedTextureKey) === 0
      ) {
        // Last line of defence: the pixels of this decode were released after their upload
        // and that texture no longer exists. Never upload the closed bitmap; decode again.
        dropDecodedRecordsForImage(item.id, renderItem.image)
        scheduleImageVersionUpdate()
        if (existingRecord) {
          preserveExistingRenderItem()
        }
        return
      }
      if (needsNewSpriteRecord && newSpriteCreationBudget <= 0) {
        if (existingRecord) {
          preserveExistingRenderItem()
        }
        deferredNewSpriteCount += 1
        return
      }

      if (existingRecord && existingRecord.textureKey === textureKey) {
        nextRenderItems.set(item.id, renderItem)
        if (syncSpriteRecordEdgeAntialias(existingRecord, transformState.rotation)) {
          worldOrderDirty = true
        }
        if (existingRecord.sprite.zIndex !== item.zIndex) {
          existingRecord.sprite.zIndex = item.zIndex
          worldOrderDirty = true
        }
        if (existingRecord.transformKey !== transformKey) {
          applySpriteTransform(
            existingRecord.sprite,
            {
              textureWidth: existingRecord.textureWidth,
              textureHeight: existingRecord.textureHeight
            },
            transformState
          )
          existingRecord.transformKey = transformKey
        }
        if (
          refreshProjectCanvasTextureAfterTinyPreview(
            existingRecord,
            transformState,
            stageScaleRef.current,
            'reconcile'
          )
        ) {
          requestTextureReacquire(item.id)
        }
        markSpriteRecordUsed(existingRecord)
        reconciledSnapshotItems.set(item.id, item)
        return
      }

      if (
        canUploadEagerly &&
        sharedTexturePoolRef.current.getRefCount(sharedTextureKey) === 0 &&
        !isProjectCanvasDecodedImageReleased(image) &&
        !isProjectCanvasLargeTextureUploadReady(
          largeTextureUploadGl,
          largeTextureUploadPacerRef.current,
          window.performance.now(),
          textureByteSize
        )
      ) {
        // This frame's upload budget is spent, or the previous frame's uploads are still in
        // flight: keep the decode (it is wanted by this pass, so the decoded budget keeps it)
        // or the item's own preview, and what is on screen, and upload in a later frame.
        largeTextureUploadPacerRef.current.waiting = true
        armLargeTextureUploadFrame()
        if (existingRecord) {
          preserveExistingRenderItem()
        }
        return
      }

      const protectedResidentIds = new Set<string>()
      previewStateRef.current.forEach((_preview, previewItemId) => {
        if (residentCandidateIds.has(previewItemId)) {
          protectedResidentIds.add(previewItemId)
        }
      })
      if (shouldProtectSelectedItems) {
        selectedIds?.forEach((selectedId) => {
          if (residentCandidateIds.has(selectedId)) {
            protectedResidentIds.add(selectedId)
          }
        })
      }
      protectedResidentIds.add(item.id)

      const currentResidentTextureBytes = () =>
        Math.max(
          0,
          getResidentTextureBytes() -
            (existingRecord
              ? sharedTextureByteTrackerRef.current.getReleaseBytes(existingRecord.sharedTextureKey)
              : 0)
        )
      const additionalTextureBytes = sharedTextureByteTrackerRef.current.getAdditionalBytes(
        sharedTextureKey,
        textureByteSize
      )

      while (
        spriteRecordsRef.current.size - (existingRecord ? 1 : 0) >=
          PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT ||
        (spriteRecordsRef.current.size > 0 &&
          currentResidentTextureBytes() + additionalTextureBytes >
            PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES)
      ) {
        const evictedItemId = evictOldestResidentSprite(protectedResidentIds)
        if (!evictedItemId) {
          break
        }
        worldOrderDirty = true
      }

      const residentTextureBytes = currentResidentTextureBytes()
      const wouldExceedResidentLimit =
        spriteRecordsRef.current.size - (existingRecord ? 1 : 0) >=
        PROJECT_CANVAS_WEBGL_IMAGE_RESIDENT_LIMIT
      const wouldExceedTextureBudget =
        spriteRecordsRef.current.size - (existingRecord ? 1 : 0) > 0 &&
        residentTextureBytes + additionalTextureBytes > PROJECT_CANVAS_WEBGL_TEXTURE_BUDGET_BYTES

      if (wouldExceedResidentLimit || wouldExceedTextureBudget) {
        if (existingRecord) {
          preserveExistingRenderItem()
        }
        return
      }

      if (
        isProjectCanvasDecodedImageReleased(image) &&
        sharedTexturePoolRef.current.getRefCount(sharedTextureKey) === 0
      ) {
        // The same check as before the eviction loop, again: making room can destroy the
        // texture this released decode was a handle for (a duplicate's sprite holding it was
        // the oldest). A closed bitmap must never become a new texture; decode again.
        dropDecodedRecordsForImage(item.id, image)
        scheduleImageVersionUpdate()
        if (existingRecord) {
          preserveExistingRenderItem()
        }
        return
      }

      let baseTexture: Texture | null = null
      let texture: Texture | null = null
      let unregisteredDisplayObject: ReturnType<
        typeof createProjectCanvasImageDisplayObject
      > | null = null
      try {
        let createdSharedTexture = false
        baseTexture = sharedTexturePoolRef.current.acquire(sharedTextureKey, () => {
          createdSharedTexture = true
          return createProjectCanvasTexture(image, canUploadInStrips)
        })
        if (createdSharedTexture) {
          requestSampledWebGLErrorCheck()
        }
        sharedTextureByteTrackerRef.current.acquire(sharedTextureKey, textureByteSize)
        if (!baseTexture) {
          throw new Error('Pixi returned an empty texture.')
        }
        if (
          decodedRecordsByImageRef.current.has(image) &&
          !isProjectCanvasDecodedImageReleased(image)
        ) {
          // One copy per image: upload the decoded pixels now and close the bitmap, instead
          // of keeping a decoded twin next to the texture for as long as the texture lives.
          const alreadyUploaded = eagerlyUploadedTexturesRef.current.has(baseTexture)
          const holdDecodedAssetForTexture = () => {
            const cachedSource = imageCacheRef.current.get(item.id)
            const cachedThumbnail = thumbnailCacheRef.current.get(item.id)
            const decodedAsset = cachedSource?.image === image ? cachedSource : cachedThumbnail
            if (decodedAsset?.image === image && decodedAsset.decodedAssetReleaseId) {
              decodedAsset.decodedAssetRefCount += 1
              textureDecodedAssetRef.current.set(baseTexture!, decodedAsset)
            }
          }
          if (alreadyUploaded || uploadTextureNowWithinFrameBudget(baseTexture, textureByteSize)) {
            eagerlyUploadedTexturesRef.current.add(baseTexture)
            if (isCanvasImageBitmapLike(image)) {
              releaseDecodedImagePixelsAfterUpload(image)
            } else if (createdSharedTexture) {
              // An image element (a remote or blob: source, a format createImageBitmap
              // rejects) cannot be closed: its encoded and decoded data stay alive as the
              // texture's resource. Keep its record, so the decoded budget still counts it
              // and a refresh uploads the element again instead of fetching it again.
              holdDecodedAssetForTexture()
            }
          } else if (createdSharedTexture) {
            // No eager upload on this renderer: Pixi uploads on a later draw, so the
            // texture keeps its actual input alive until it is destroyed.
            holdDecodedAssetForTexture()
          }
        } else if (createdSharedTexture && canUploadEagerly) {
          // The item's own preview (the page's bitmap or element, not a decode of this
          // layer): upload it now, inside this frame's upload budget, instead of letting Pixi
          // upload it on its first draw outside every budget. The page owns the image and
          // keeps it; nothing is released here.
          if (uploadTextureNowWithinFrameBudget(baseTexture, textureByteSize)) {
            eagerlyUploadedTexturesRef.current.add(baseTexture)
          }
        }
        ;(baseTexture.source as { scaleMode?: 'nearest' | 'linear' }).scaleMode =
          getProjectCanvasTextureScaleMode()
        texture =
          renderItem.crop && renderItem.crop.width > 0 && renderItem.crop.height > 0
            ? new Texture({
                source: baseTexture.source,
                frame: new Rectangle(
                  renderItem.crop.x,
                  renderItem.crop.y,
                  renderItem.crop.width,
                  renderItem.crop.height
                )
              })
            : baseTexture

        const displayObject = createProjectCanvasImageDisplayObject(
          texture,
          needsProjectCanvasEdgeAntialias(transformState.rotation)
            ? edgeAntialiasGeometryRef.current
            : null
        )
        unregisteredDisplayObject = displayObject
        const { sprite, textureWidth, textureHeight } = displayObject
        sprite.label = item.id
        applySpriteTransform(sprite, { textureWidth, textureHeight }, transformState)
        sprite.zIndex = renderItem.zIndex
        if (existingRecord) {
          destroySpriteRecord(item.id, { retainPreview: true, replaced: true })
        }
        unregisteredDisplayObject = null
        spriteRecordsRef.current.set(item.id, {
          sprite,
          edgeAntialiasShader: displayObject.edgeAntialiasShader,
          texture,
          sourceTexture: baseTexture,
          textureKey,
          transformKey,
          textureWidth,
          textureHeight,
          textureByteSize,
          lastUsedAt: 0,
          sawTinyPreview: isProjectCanvasTinyPreview(transformState, stageScaleRef.current),
          sharedTextureKey,
          reconcileGeneration: spriteReconcileGeneration,
          reconcileBaseline: false
        })
        setTextureBudgetReservation({
          itemId: item.id,
          image,
          textureByteSize,
          sharedTextureKey,
          selected: selectedIds?.has(item.id) === true,
          priority: getSourceUpgradePriority(item),
          lastAccessedAt: spriteUsageCounterRef.current + 1
        })
        if (shouldBatchNewSpriteCreation) {
          newSpriteCreationBudget -= 1
        }
        markSpriteRecordUsed(spriteRecordsRef.current.get(item.id)!)
        // Whatever texture had to be replaced is gone with the previous sprite.
        pendingTextureReacquireIdsRef.current.delete(item.id)
        reconciledSnapshotItems.set(item.id, item)
        world.addChild(sprite)
        worldOrderDirty = true
        nextRenderItems.set(item.id, renderItem)
      } catch (error) {
        if (item.image && image !== item.image) {
          failedSourceUpgradeSrcByIdRef.current.set(item.id, item.src)
          console.warn('[Canvas WebGL] Source texture upload failed:', item.id, item.src, error)
          if (!existingRecord) {
            deferredNewSpriteCount += 1
          }
        } else if (!existingRecord) {
          failedLoadSrcByIdRef.current.set(item.id, item.src)
        }
        deleteCachedImageRecord(imageCacheRef.current, item.id, 'error-cleanup')
        if (existingRecord) {
          preserveExistingRenderItem()
        }
        if (unregisteredDisplayObject) {
          unregisteredDisplayObject.sprite.destroy()
          unregisteredDisplayObject.edgeAntialiasShader?.destroy()
        }
        if (texture && texture !== baseTexture) {
          texture.destroy(false)
        }
        if (baseTexture) {
          sharedTexturePoolRef.current.release(sharedTextureKey, destroySharedTexture)
          const releasedBytes = sharedTextureByteTrackerRef.current.release(sharedTextureKey)
          if (releasedBytes > 0) {
            removeTextureBudgetReservation(sharedTextureKey)
          }
        }
        console.warn(
          '[Canvas WebGL] Failed to create image texture, skipping item:',
          item.id,
          error
        )
      }
    })

    // Send this pass's uploads now behind one fence, so that it can pass before the next frame.
    fenceProjectCanvasTextureUploads(
      largeTextureUploadGl,
      largeTextureUploadPacerRef.current,
      window.performance.now()
    )
    // Uploads of this pass released their decodes; what no texture wanted is now bounded.
    pruneDecodedPixelRecords()
    pumpInitialImageLoadQueue()
    pumpSourceUpgradeQueue()
    let lastSpriteSortDurationMs: number | null = null
    let spriteSortCount = metricsRef.current.spriteSortCount ?? 0
    if (worldOrderDirty && world.children.length > 1) {
      const spriteSortStartedAt = window.performance.now()
      world.sortChildren()
      lastSpriteSortDurationMs = Math.max(0, window.performance.now() - spriteSortStartedAt)
      spriteSortCount += 1
    }
    renderItemsRef.current = nextRenderItems
    let createdSpriteCount = 0
    let reusedSpriteCount = 0
    for (const record of spriteRecordsRef.current.values()) {
      if (record.reconcileGeneration !== spriteReconcileGeneration) {
        continue
      }
      if (record.reconcileBaseline) {
        reusedSpriteCount += 1
      } else {
        createdSpriteCount += 1
      }
    }
    if (reconciledSnapshotItems.size > 0) {
      const finalResidentTextureBytesForReconcileSnapshot = getResidentTextureBytes()
      reconciledSnapshotItems.forEach((item, itemId) => {
        if (spriteRecordsRef.current.has(itemId) && nextRenderItems.has(itemId)) {
          itemReconcileSnapshotByIdRef.current.set(
            itemId,
            buildItemReconcileSnapshot(item, finalResidentTextureBytesForReconcileSnapshot)
          )
        }
      })
    }
    const removedSpriteCount = spriteReconcileMutationStatsRef.current.removedBaselineCount
    const spriteReconcileDurationMs = Math.max(
      0,
      window.performance.now() - spriteReconcileStartedAt
    )
    const imageHealthCounts = collectImageHealthCounts(residentCandidateIds)
    const isSpriteReconcileDeferred = deferredNewSpriteCount > 0
    const shouldHideIntermediateOverviewRender =
      isSpriteReconcileDeferred &&
      shouldSuppressIntermediateOverviewRender(safeScale, isPerformanceThrottledRef.current)
    emitItemLoadMetricsSnapshot(
      {
        imageCount: items.length,
        residentCandidateImageCount,
        residentCandidateTextureBytes,
        viewportCulledImageCount,
        spriteReconcilePassCount: (metricsRef.current.spriteReconcilePassCount ?? 0) + 1,
        lastSpriteReconcileDurationMs: spriteReconcileDurationMs,
        lastSpriteReconcileCandidateCount: residentCandidateImageCount,
        lastSpriteReconcileTargetCount: residentTargetIds.size,
        lastSpriteReconcileCreatedCount: createdSpriteCount,
        lastSpriteReconcileReusedCount: reusedSpriteCount,
        lastSpriteReconcileRemovedCount: removedSpriteCount,
        lastSpriteReconcileDeferredCount: deferredNewSpriteCount,
        spriteSortCount,
        textureReacquireCount: textureReacquireCountRef.current,
        imageFileReadCount: imageFileReadCountRef.current,
        ...(lastSpriteSortDurationMs === null ? {} : { lastSpriteSortDurationMs }),
        ...imageHealthCounts
      },
      'items',
      {
        emitIdSets: !isSpriteReconcileDeferred,
        emitMetrics: !isSpriteReconcileDeferred,
        immediateMetrics: !isSpriteReconcileDeferred
      }
    )
    if (shouldHideIntermediateOverviewRender) {
      cancelScheduledRender()
    } else {
      scheduleRender()
    }
    if (deferredNewSpriteCount > 0 && spriteReconcileFrameRef.current === null) {
      spriteReconcileFrameRef.current = window.requestAnimationFrame(() => {
        spriteReconcileFrameRef.current = null
        if (!isViewportInteractingRef.current) {
          setViewportVersion((version) => version + 1)
        }
      })
    }
  }, [
    beginDecodeBudgetReservation,
    beginImageLoadToken,
    destroySharedTexture,
    destroySpriteRecord,
    collectImageHealthCounts,
    deleteCachedImageRecord,
    emitItemLoadMetricsSnapshot,
    evictOldestResidentSprite,
    imageVersion,
    isCurrentImageLoadToken,
    isInitialized,
    itemSpatialIndex,
    items,
    markSpriteRecordUsed,
    pruneDecodedImageCacheForResidentTargets,
    pruneDecodedPixelRecords,
    releaseDecodedImagePixelsAfterUpload,
    armLargeTextureUploadFrame,
    requestTextureReacquire,
    removeTextureBudgetReservation,
    cancelScheduledRender,
    scheduleRender,
    scheduleImageVersionUpdate,
    getCanvasImageAssetIdentityKey,
    getCanvasImageLoadSource,
    getResidentTextureBytes,
    setCachedImageRecord,
    setTextureBudgetReservation,
    selectedIds,
    requestSampledWebGLErrorCheck,
    syncSpriteRecordEdgeAntialias,
    queueImageVersionFrame,
    viewportVersion
  ])

  return (
    <Box
      className="project-canvas-webgl-layer"
      ref={hostRef}
      data-canvas-render-surface="webgl-image"
      data-canvas-render-role="raster-image-layer"
      data-canvas-webgl-ready={String(isInitialized)}
      sx={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        pointerEvents: 'none'
      }}
    />
  )
})

function areProjectCanvasWebGLImageLayerPropsEqual(
  previousProps: Readonly<ProjectCanvasWebGLImageLayerProps>,
  nextProps: Readonly<ProjectCanvasWebGLImageLayerProps>
) {
  if (!areProjectCanvasSelectedIdSetsEqual(previousProps.selectedIds, nextProps.selectedIds)) {
    return false
  }

  if (previousProps.isViewportInteracting !== nextProps.isViewportInteracting) {
    return false
  }

  if (previousProps.isPerformanceThrottled !== nextProps.isPerformanceThrottled) {
    return false
  }

  if (previousProps.stageScale !== nextProps.stageScale) {
    return false
  }

  if (
    previousProps.stagePos.x !== nextProps.stagePos.x ||
    previousProps.stagePos.y !== nextProps.stagePos.y
  ) {
    return false
  }

  if (
    previousProps.stageSize?.width !== nextProps.stageSize?.width ||
    previousProps.stageSize?.height !== nextProps.stageSize?.height
  ) {
    return false
  }

  if (
    previousProps.onReadyChange !== nextProps.onReadyChange ||
    previousProps.onResidentIdsChange !== nextProps.onResidentIdsChange ||
    previousProps.onResolvedIdsChange !== nextProps.onResolvedIdsChange ||
    previousProps.onFailedIdsChange !== nextProps.onFailedIdsChange ||
    previousProps.onMetricsChange !== nextProps.onMetricsChange
  ) {
    return false
  }

  if (previousProps.items === nextProps.items) {
    return true
  }

  if (previousProps.items.length !== nextProps.items.length) {
    return false
  }

  for (let index = 0; index < previousProps.items.length; index += 1) {
    if (previousProps.items[index] !== nextProps.items[index]) {
      return false
    }
  }

  return true
}

function areProjectCanvasSelectedIdSetsEqual(
  previousIds: ReadonlySet<string> | undefined,
  nextIds: ReadonlySet<string> | undefined
) {
  if (previousIds === nextIds) {
    return true
  }

  const previousSize = previousIds?.size ?? 0
  const nextSize = nextIds?.size ?? 0
  if (previousSize !== nextSize) {
    return false
  }
  if (previousSize === 0) {
    return true
  }
  if (!previousIds || !nextIds) {
    return false
  }

  for (const id of previousIds) {
    if (!nextIds.has(id)) {
      return false
    }
  }

  return true
}

export default memo(ProjectCanvasWebGLImageLayer, areProjectCanvasWebGLImageLayerPropsEqual)
