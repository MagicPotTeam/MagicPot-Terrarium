import type { LocalExtractPipelineResult } from './localImageExtractPipeline'
import type {
  LocalImageExtractWorkerRequest,
  LocalImageExtractWorkerResponse
} from './localImageExtractWorkerProtocol'

/**
 * Below this many pixels the main-thread pipeline takes about 60 ms or less, so a worker's
 * start-up would cost more than it saves.
 */
export const LOCAL_IMAGE_EXTRACT_WORKER_MIN_PIXELS = 512 * 512

export type CreateLocalImageExtractWorker = () => Worker | null

/**
 * A worker killed without an error event (e.g. out of memory) would otherwise leave the
 * extraction pending forever. Generous: the pipeline takes about 0.2-0.5 s per megapixel.
 */
export function resolveLocalImageExtractWorkerTimeoutMs(width: number, height: number): number {
  return 30_000 + Math.ceil((width * height) / 1_000_000) * 5_000
}

export function createDefaultLocalImageExtractWorker(): Worker | null {
  if (typeof Worker !== 'function') return null
  try {
    return new Worker(new URL('./localImageExtract.worker.ts', import.meta.url), {
      type: 'module'
    })
  } catch {
    return null
  }
}

/**
 * Runs the extraction pixel pipeline in a short-lived worker (extraction is a rare, explicit
 * action, so nothing stays resident). The pixels' buffer is transferred, so the caller's array
 * is detached afterwards. Resolves null without touching the pixels when no worker can be
 * created; rejects when the worker fails, or does not answer within timeoutMs, after it was
 * handed the pixels.
 */
export function runLocalExtractPipelineInWorker(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  createWorker: CreateLocalImageExtractWorker = createDefaultLocalImageExtractWorker,
  timeoutMs = resolveLocalImageExtractWorkerTimeoutMs(width, height)
): Promise<LocalExtractPipelineResult | null> {
  const worker = createWorker()
  if (!worker) {
    return Promise.resolve(null)
  }

  // Only a buffer that holds exactly these pixels may be transferred.
  const pixels =
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice()
  const buffer = pixels.buffer as ArrayBuffer

  return new Promise<LocalExtractPipelineResult | null>((resolve, reject) => {
    let settled = false
    let watchdog: ReturnType<typeof setTimeout> | null = null
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      if (watchdog !== null) clearTimeout(watchdog)
      worker.removeEventListener('message', handleMessage)
      worker.removeEventListener('error', handleError)
      worker.removeEventListener('messageerror', handleError)
      worker.terminate()
      settle()
    }
    const handleMessage = (event: MessageEvent<LocalImageExtractWorkerResponse>) => {
      const response = event.data
      if (response?.type === 'result') {
        const { trimmed, ...rest } = response.result
        finish(() => resolve({ ...rest, trimmed: trimmed ? new Uint8ClampedArray(trimmed) : null }))
        return
      }
      finish(() =>
        reject(
          new Error(
            response?.type === 'error' ? response.message : 'Local image extraction worker failed.'
          )
        )
      )
    }
    const handleError = (event: Event) => {
      event.preventDefault?.()
      finish(() => reject(new Error('Local image extraction worker failed.')))
    }

    worker.addEventListener('message', handleMessage)
    worker.addEventListener('error', handleError)
    worker.addEventListener('messageerror', handleError)

    const request: LocalImageExtractWorkerRequest = {
      type: 'run-local-extract',
      width,
      height,
      buffer
    }
    try {
      worker.postMessage(request, [buffer])
    } catch (error) {
      finish(() => reject(error))
      return
    }
    watchdog = setTimeout(
      () => finish(() => reject(new Error('Local image extraction worker timed out.'))),
      timeoutMs
    )
  })
}
