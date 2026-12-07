import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { extractImageRegionLocally } from './localImageExtract'
import { handleLocalImageExtractWorkerRequest } from './localImageExtract.worker'
import { runLocalExtractPipeline } from './localImageExtractPipeline'
import {
  createDefaultLocalImageExtractWorker,
  LOCAL_IMAGE_EXTRACT_WORKER_MIN_PIXELS,
  resolveLocalImageExtractWorkerTimeoutMs,
  runLocalExtractPipelineInWorker
} from './localImageExtractWorkerClient'
import type { LocalImageExtractWorkerRequest } from './localImageExtractWorkerProtocol'
import type { CanvasImageItem } from './types'

type SyntheticImage = { name: string; width: number; height: number; data: Uint8ClampedArray }

function createRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function fill(
  image: SyntheticImage,
  rect: { x: number; y: number; w: number; h: number },
  color: [number, number, number, number],
  random: () => number,
  noise = 0
) {
  for (let y = Math.max(0, rect.y); y < Math.min(image.height, rect.y + rect.h); y += 1) {
    for (let x = Math.max(0, rect.x); x < Math.min(image.width, rect.x + rect.w); x += 1) {
      const offset = (y * image.width + x) * 4
      for (let channel = 0; channel < 3; channel += 1) {
        image.data[offset + channel] = color[channel] + Math.round((random() - 0.5) * noise)
      }
      image.data[offset + 3] = color[3]
    }
  }
}

function fillEllipse(
  image: SyntheticImage,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: [number, number, number, number],
  random: () => number,
  noise = 0
) {
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const dx = (x - cx) / rx
      const dy = (y - cy) / ry
      if (dx * dx + dy * dy > 1) continue
      const offset = (y * image.width + x) * 4
      for (let channel = 0; channel < 3; channel += 1) {
        image.data[offset + channel] = color[channel] + Math.round((random() - 0.5) * noise)
      }
      image.data[offset + 3] = color[3]
    }
  }
}

function createImage(name: string, width: number, height: number): SyntheticImage {
  return { name, width, height, data: new Uint8ClampedArray(width * height * 4) }
}

function createSyntheticExtractImages(): SyntheticImage[] {
  const images: SyntheticImage[] = []

  for (const seed of [1, 2]) {
    const random = createRandom(seed)
    const subject = createImage(`subject-on-plain-${seed}`, 160, 120)
    fill(subject, { x: 0, y: 0, w: 160, h: 120 }, [236, 238, 241, 255], random, 10)
    fillEllipse(subject, 80, 62, 38, 30, [180, 60, 40, 255], random, 30)
    fill(subject, { x: 66, y: 20, w: 28, h: 18 }, [40, 90, 200, 255], random, 20)
    fill(subject, { x: 4, y: 100, w: 5, h: 5 }, [20, 20, 20, 255], random)
    fill(subject, { x: 140, y: 8, w: 9, h: 7 }, [30, 160, 60, 255], random, 8)
    images.push(subject)

    const transparent = createImage(`transparent-border-${seed}`, 97, 61)
    fillEllipse(transparent, 48, 30, 22, 18, [250, 200, 20, 255], random, 16)
    fill(transparent, { x: 70, y: 40, w: 10, h: 10 }, [10, 10, 200, 128], random, 4)
    images.push(transparent)

    const gradient = createImage(`gradient-no-background-${seed}`, 64, 48)
    for (let y = 0; y < gradient.height; y += 1) {
      for (let x = 0; x < gradient.width; x += 1) {
        const offset = (y * gradient.width + x) * 4
        gradient.data[offset] = (x * 4 + Math.round(random() * 40)) & 255
        gradient.data[offset + 1] = (y * 5 + Math.round(random() * 40)) & 255
        gradient.data[offset + 2] = ((x + y) * 3) & 255
        gradient.data[offset + 3] = 255
      }
    }
    images.push(gradient)

    const blobs = createImage(`many-blobs-${seed}`, 131, 77)
    fill(blobs, { x: 0, y: 0, w: 131, h: 77 }, [12, 14, 18, 255], random, 6)
    for (let index = 0; index < 9; index += 1) {
      fillEllipse(
        blobs,
        8 + random() * 115,
        8 + random() * 61,
        2 + random() * 16,
        2 + random() * 12,
        [Math.round(random() * 255), Math.round(random() * 255), 200, 255],
        random,
        24
      )
    }
    images.push(blobs)
  }

  const tiny = createImage('tiny-4x4', 4, 4)
  fill(tiny, { x: 1, y: 1, w: 2, h: 2 }, [255, 0, 0, 255], createRandom(9))
  images.push(tiny)

  const empty = createImage('fully-transparent', 23, 19)
  images.push(empty)

  return images
}

function hashBytes(bytes: Uint8ClampedArray): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= bytes[index]
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

// Recorded from the pre-refactor localImageExtract.ts (array-returning neighbours, main thread only).
const GOLDEN: Record<
  string,
  { width: number; height: number; hash: string; backgroundRemoved: boolean; confidence: number }
> = {
  'subject-on-plain-1': {
    width: 115,
    height: 93,
    hash: '5b120b8d',
    backgroundRemoved: true,
    confidence: 0.6838763258592911
  },
  'transparent-border-1': {
    width: 62,
    height: 46,
    hash: '0b744674',
    backgroundRemoved: false,
    confidence: 0
  },
  'gradient-no-background-1': {
    width: 64,
    height: 48,
    hash: '0ef3c6ac',
    backgroundRemoved: true,
    confidence: 0.5748752702437107
  },
  'many-blobs-1': {
    width: 127,
    height: 70,
    hash: '6c7b7b54',
    backgroundRemoved: true,
    confidence: 0.7094563850060034
  },
  'subject-on-plain-2': {
    width: 115,
    height: 93,
    hash: '2ac30a35',
    backgroundRemoved: true,
    confidence: 0.6968731035177229
  },
  'transparent-border-2': {
    width: 62,
    height: 46,
    hash: '5cd282f6',
    backgroundRemoved: false,
    confidence: 0
  },
  'gradient-no-background-2': {
    width: 64,
    height: 48,
    hash: '54e9ee11',
    backgroundRemoved: true,
    confidence: 0.587774162244497
  },
  'many-blobs-2': {
    width: 118,
    height: 77,
    hash: 'a4c9d0ed',
    backgroundRemoved: true,
    confidence: 0.7160517002081888
  },
  'tiny-4x4': { width: 4, height: 4, hash: '79e700fd', backgroundRemoved: false, confidence: 0 },
  'fully-transparent': {
    width: 23,
    height: 19,
    hash: '68573355',
    backgroundRemoved: false,
    confidence: 0
  }
}

let sourcePixels: Uint8ClampedArray | null = null
let putPixels: Uint8ClampedArray | null = null
let getImageDataCalls = 0

beforeEach(() => {
  getImageDataCalls = 0
  putPixels = null
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    return {
      drawImage: () => {},
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        getImageDataCalls += 1
        expect(sourcePixels?.length).toBe(width * height * 4)
        return { data: new Uint8ClampedArray(sourcePixels!), width, height }
      },
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
        width,
        height
      }),
      putImageData: (imageData: ImageData) => {
        putPixels = new Uint8ClampedArray(imageData.data)
      }
    } as unknown as CanvasRenderingContext2D
  } as unknown as typeof HTMLCanvasElement.prototype.getContext)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
    callback: BlobCallback
  ) {
    callback(new Blob(['png']))
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  sourcePixels = null
})

async function extract(
  image: SyntheticImage,
  createWorker?: Parameters<typeof extractImageRegionLocally>[0]['createWorker']
) {
  sourcePixels = image.data
  const result = await extractImageRegionLocally({
    item: { id: 'image', type: 'image', src: 'image.png' } as CanvasImageItem,
    region: { x: 0, y: 0, width: image.width, height: image.height },
    loadedImage: {
      img: {} as HTMLImageElement,
      width: image.width,
      height: image.height
    } as Parameters<typeof extractImageRegionLocally>[0]['loadedImage'],
    createWorker
  })
  expect(result).not.toBeNull()
  return {
    width: result!.sourceWidth,
    height: result!.sourceHeight,
    hash: hashBytes(putPixels!),
    backgroundRemoved: result!.backgroundRemoved,
    confidence: result!.confidence
  }
}

type FakeWorkerBehaviour = 'run' | 'error-message' | 'error-event' | 'throw-on-post' | 'stall'

function createFakeWorker(behaviour: FakeWorkerBehaviour) {
  const listeners = new Map<string, (event: unknown) => void>()
  const worker = {
    posted: 0,
    terminated: 0,
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
    terminate: () => {
      worker.terminated += 1
    },
    postMessage: (message: LocalImageExtractWorkerRequest, transfer: Transferable[]) => {
      if (behaviour === 'throw-on-post') throw new Error('post failed')
      worker.posted += 1
      // Like a real worker: the pixels move to the worker and the sender's array is detached.
      const request = structuredClone(message, { transfer })
      // A worker killed without an error event (e.g. out of memory) never answers.
      if (behaviour === 'stall') return
      setTimeout(() => {
        if (behaviour === 'error-event') {
          listeners.get('error')?.(new Event('error'))
          return
        }
        if (behaviour === 'error-message') {
          listeners.get('message')?.({ data: { type: 'error', message: 'boom' } })
          return
        }
        const { response, transfer: replyTransfer } = handleLocalImageExtractWorkerRequest(request)
        listeners.get('message')?.({ data: structuredClone(response, { transfer: replyTransfer }) })
      }, 0)
    }
  }
  return worker
}

function createLargeImage(): SyntheticImage {
  const width = 520
  const height = 512
  const image = { name: 'large', width, height, data: new Uint8ClampedArray(width * height * 4) }
  for (let index = 0; index < width * height; index += 1) {
    const x = index % width
    const y = Math.floor(index / width)
    const inside = (x - 260) ** 2 / 150 ** 2 + (y - 250) ** 2 / 110 ** 2 <= 1
    image.data.set(inside ? [200, (x * 7) & 255, 40, 255] : [240, 241, 243, 255], index * 4)
  }
  return image
}

describe('local image extraction pipeline', () => {
  it('extracts byte-identical pixels to the pre-refactor implementation', async () => {
    const images = createSyntheticExtractImages()
    expect(images.map((image) => image.name)).toEqual(Object.keys(GOLDEN))
    for (const image of images) {
      expect({ name: image.name, ...(await extract(image)) }).toEqual({
        name: image.name,
        ...GOLDEN[image.name]
      })
    }
  })

  it('never writes to the region pixels it is given', () => {
    for (const image of createSyntheticExtractImages()) {
      const before = new Uint8ClampedArray(image.data)
      runLocalExtractPipeline(image.data, image.width, image.height)
      expect(image.data).toEqual(before)
    }
  })

  it('returns the same result from the worker message handler as on the main thread', () => {
    for (const image of createSyntheticExtractImages()) {
      const expected = runLocalExtractPipeline(image.data, image.width, image.height)
      const { response, transfer } = handleLocalImageExtractWorkerRequest({
        type: 'run-local-extract',
        width: image.width,
        height: image.height,
        buffer: image.data.slice().buffer
      })
      expect(response.type).toBe('result')
      if (response.type !== 'result') continue
      expect(transfer).toEqual(response.result.trimmed ? [response.result.trimmed] : [])
      expect({
        ...response.result,
        trimmed: response.result.trimmed ? new Uint8ClampedArray(response.result.trimmed) : null
      }).toEqual(expected)
    }
  })

  it('runs large regions in a worker with output identical to the main thread', async () => {
    const image = createLargeImage()
    expect(image.width * image.height).toBeGreaterThanOrEqual(LOCAL_IMAGE_EXTRACT_WORKER_MIN_PIXELS)
    const mainThread = await extract(image, () => null)
    const worker = createFakeWorker('run')
    const viaWorker = await extract(image, () => worker as unknown as Worker)

    expect(worker.posted).toBe(1)
    expect(worker.terminated).toBe(1)
    expect(viaWorker).toEqual(mainThread)
    expect(getImageDataCalls).toBe(2)
  })

  it('keeps small regions on the main thread', async () => {
    const createWorker = vi.fn(() => createFakeWorker('run') as unknown as Worker)
    const image = createSyntheticExtractImages()[0]
    expect(await extract(image, createWorker)).toEqual(GOLDEN[image.name])
    expect(createWorker).not.toHaveBeenCalled()
  })

  it.each(['error-message', 'error-event', 'throw-on-post'] as const)(
    'rejects without retrying a large region on the main thread when the worker fails (%s)',
    async (behaviour) => {
      const image = createLargeImage()
      const worker = createFakeWorker(behaviour)

      await expect(extract(image, () => worker as unknown as Worker)).rejects.toThrow()
      expect(worker.terminated).toBe(1)
      expect(getImageDataCalls).toBe(1)
      expect(putPixels).toBeNull()
    }
  )

  it('rejects and terminates a worker that never answers', async () => {
    vi.useFakeTimers()
    const image = createLargeImage()
    const worker = createFakeWorker('stall')
    const timeoutMs = resolveLocalImageExtractWorkerTimeoutMs(image.width, image.height)
    expect(timeoutMs).toBe(35_000)

    const pending = extract(image, () => worker as unknown as Worker)
    const outcome = pending.then(
      () => 'resolved',
      (error: Error) => error.message
    )
    await vi.advanceTimersByTimeAsync(timeoutMs - 1)
    expect(worker.terminated).toBe(0)
    await vi.advanceTimersByTimeAsync(1)

    expect(await outcome).toBe('Local image extraction worker timed out.')
    expect(worker.terminated).toBe(1)
  })

  it('stays on the main thread when the Worker constructor throws', async () => {
    vi.stubGlobal(
      'Worker',
      vi.fn(function () {
        throw new Error('blocked')
      })
    )
    expect(createDefaultLocalImageExtractWorker()).toBeNull()

    const image = createLargeImage()
    const mainThread = await extract(image, () => null)
    expect(await extract(image)).toEqual(mainThread)
  })

  it('reports worker failures and a missing worker to the caller', async () => {
    const data = new Uint8ClampedArray(16)
    await expect(runLocalExtractPipelineInWorker(data, 2, 2, () => null)).resolves.toBeNull()
    expect(data.byteLength).toBe(16)
    await expect(
      runLocalExtractPipelineInWorker(
        data.slice(),
        2,
        2,
        () => createFakeWorker('error-message') as unknown as Worker
      )
    ).rejects.toThrow('boom')
    await expect(
      runLocalExtractPipelineInWorker(
        data.slice(),
        2,
        2,
        () => createFakeWorker('error-event') as unknown as Worker
      )
    ).rejects.toThrow()
  })
})
