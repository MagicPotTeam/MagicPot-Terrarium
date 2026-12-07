import { loadImageFromSrc, type LoadedCanvasImage } from './canvasAssetIntakeHelpers'
import {
  runLocalExtractPipeline,
  type LocalExtractPipelineResult
} from './localImageExtractPipeline'
import {
  LOCAL_IMAGE_EXTRACT_WORKER_MIN_PIXELS,
  runLocalExtractPipelineInWorker,
  type CreateLocalImageExtractWorker
} from './localImageExtractWorkerClient'
import type { CanvasImageItem } from './types'

export {
  filterToPrimaryForegroundComponents,
  type PrimaryForegroundSelectionResult
} from './localImageExtractPipeline'

type ImageExtractRegion = {
  x: number
  y: number
  width: number
  height: number
}

type ExtractImageLocallyOptions = {
  item: CanvasImageItem
  region: ImageExtractRegion
  loadImage?: (src: string) => Promise<LoadedCanvasImage>
  loadedImage?: LoadedCanvasImage
  /** Test seam; defaults to a module worker, and to the main thread where none can start. */
  createWorker?: CreateLocalImageExtractWorker
}

export type LocalExtractedRegion = {
  blob: Blob
  sizeBytes: number
  sourceWidth: number
  sourceHeight: number
  backgroundRemoved: boolean
  confidence: number
}

const MIN_REGION_SIZE = 4

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function clampRegion(region: ImageExtractRegion, sourceWidth: number, sourceHeight: number) {
  const width = clamp(region.width, MIN_REGION_SIZE, sourceWidth)
  const height = clamp(region.height, MIN_REGION_SIZE, sourceHeight)
  const x = clamp(region.x, 0, Math.max(sourceWidth - width, 0))
  const y = clamp(region.y, 0, Math.max(sourceHeight - height, 0))

  return {
    x,
    y,
    width: clamp(width, MIN_REGION_SIZE, sourceWidth - x),
    height: clamp(height, MIN_REGION_SIZE, sourceHeight - y)
  }
}

function createCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  return canvas
}

function canvasToBlob(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Failed to serialize extracted image.'))
        return
      }
      resolve(blob)
    }, 'image/png')
  })
}

async function runLocalExtractPipelineOffMainThread(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  createWorker?: CreateLocalImageExtractWorker
): Promise<LocalExtractPipelineResult> {
  if (width * height < LOCAL_IMAGE_EXTRACT_WORKER_MIN_PIXELS) {
    return runLocalExtractPipeline(data, width, height)
  }

  // A worker failure or timeout rejects to the caller (its catch reports the failure). Large
  // regions are not retried here: a worker that ran out of memory could take the renderer down.
  const workerResult = await runLocalExtractPipelineInWorker(data, width, height, createWorker)
  // null: no worker could be created (no Worker support); the pixels were not transferred.
  return workerResult ?? runLocalExtractPipeline(data, width, height)
}

export async function extractImageRegionLocally({
  item,
  region,
  loadImage = loadImageFromSrc,
  loadedImage,
  createWorker
}: ExtractImageLocallyOptions): Promise<LocalExtractedRegion | null> {
  if (!item.src) {
    return null
  }

  const sourceImage = loadedImage ?? (await loadImage(item.src))
  const safeRegion = clampRegion(region, sourceImage.width, sourceImage.height)
  const workCanvas = createCanvas(safeRegion.width, safeRegion.height)
  const workContext = workCanvas.getContext('2d', { willReadFrequently: true })
  if (!workContext) {
    throw new Error('Failed to create extraction work context.')
  }

  workContext.drawImage(
    sourceImage.img,
    safeRegion.x,
    safeRegion.y,
    safeRegion.width,
    safeRegion.height,
    0,
    0,
    workCanvas.width,
    workCanvas.height
  )

  const workWidth = workCanvas.width
  const workHeight = workCanvas.height
  const pipelineResult = await runLocalExtractPipelineOffMainThread(
    workContext.getImageData(0, 0, workWidth, workHeight).data,
    workWidth,
    workHeight,
    createWorker
  )
  const { trimmed, trimmedWidth, trimmedHeight, backgroundRemoved, confidence } = pipelineResult
  if (!trimmed) {
    return null
  }

  const outputCanvas = createCanvas(trimmedWidth, trimmedHeight)
  const outputContext = outputCanvas.getContext('2d')
  if (!outputContext) {
    throw new Error('Failed to create extraction canvas context.')
  }

  const outputImageData = outputContext.createImageData(trimmedWidth, trimmedHeight)
  outputImageData.data.set(trimmed)
  outputContext.putImageData(outputImageData, 0, 0)

  const blob = await canvasToBlob(outputCanvas)

  return {
    blob,
    sizeBytes: blob.size,
    sourceWidth: outputCanvas.width,
    sourceHeight: outputCanvas.height,
    backgroundRemoved,
    confidence
  }
}
