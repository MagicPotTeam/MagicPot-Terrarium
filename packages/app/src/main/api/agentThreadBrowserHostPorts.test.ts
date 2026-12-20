import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriverError } from './agentThreadBrowserErrors'
import {
  createCloseTabPort,
  createElectronCapturePort,
  createNativeImageCodec,
  createNativeImageResizeBackend,
  MAX_NATIVE_IMAGE_PIXELS,
  type HostCloseWebContents,
  type HostNativeImage,
  type HostNativeImageFactory
} from './agentThreadBrowserHostPorts'
import { downscale, imageSize } from './agentThreadBrowserImages'

const png = (width: number, height: number, extraBytes = 0): Uint8Array => {
  const bytes = Buffer.alloc(24 + extraBytes)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return new Uint8Array(bytes)
}

class FakeImage implements HostNativeImage {
  empty: boolean
  size: { width: number; height: number }
  pngBytes: Uint8Array
  jpegBytes: Uint8Array
  resizeResult?: HostNativeImage
  resizeCalls: Array<{ width: number; height: number; quality: 'best' }> = []
  jpegQualities: number[] = []
  constructor(options: {
    empty?: boolean
    width: number
    height: number
    pngBytes?: Uint8Array
    jpegBytes?: Uint8Array
    resizeResult?: HostNativeImage
  }) {
    this.empty = options.empty ?? false
    this.size = { width: options.width, height: options.height }
    this.pngBytes = options.pngBytes ?? png(options.width, options.height)
    this.jpegBytes = options.jpegBytes ?? new Uint8Array([9, 9])
    this.resizeResult = options.resizeResult
  }
  isEmpty(): boolean {
    return this.empty
  }
  getSize(): { width: number; height: number } {
    return this.size
  }
  resize(options: { width: number; height: number; quality: 'best' }): HostNativeImage {
    this.resizeCalls.push(options)
    if (this.resizeResult !== undefined) return this.resizeResult
    return new FakeImage({ width: options.width, height: options.height })
  }
  toPNG(): Uint8Array {
    return this.pngBytes
  }
  toJPEG(quality: number): Uint8Array {
    this.jpegQualities.push(quality)
    return this.jpegBytes
  }
}

const makeFactory = (images: FakeImage[]) => {
  const calls: Buffer[] = []
  const factory: HostNativeImageFactory = {
    createFromBuffer(buffer: Buffer): HostNativeImage {
      calls.push(buffer)
      const next = images.shift()
      if (next === undefined) throw new Error('unexpected decode')
      return next
    }
  }
  return { factory, calls }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('B6b-2b-3 HostPorts', () => {
  it('capture: passes rect/options through and reads size from PNG header', async () => {
    const calls: Array<{ rect: unknown; options: unknown }> = []
    const wc = {
      capturePage: async (
        rect: { x: number; y: number; width: number; height: number },
        options: { stayHidden: true; stayAwake: true }
      ) => {
        calls.push({ rect, options })
        return new FakeImage({ width: 12, height: 34, pngBytes: png(56, 78) })
      }
    }
    const port = createElectronCapturePort(wc)
    const out = await port({ x: 1, y: 2, width: 3, height: 4 })
    expect(calls).toEqual([
      { rect: { x: 1, y: 2, width: 3, height: 4 }, options: { stayHidden: true, stayAwake: true } }
    ])
    expect(out.width).toBe(56)
    expect(out.height).toBe(78)
    expect(Array.from(out.bytes)).toEqual(Array.from(png(56, 78)))
  })

  it.each([
    ['empty image', new FakeImage({ empty: true, width: 1, height: 1 }), 'the call failed'],
    [
      'invalid PNG header',
      new FakeImage({ width: 1, height: 1, pngBytes: new Uint8Array([1, 2, 3]) }),
      'the call failed'
    ]
  ] as const)('capture rejects %s', async (_name, image, message) => {
    const port = createElectronCapturePort({ capturePage: async () => image })
    await expect(port({ x: 0, y: 0, width: 1, height: 1 })).rejects.toMatchObject({ message })
  })

  it('codec: resize uses best quality and validates PNG dimensions; encodePng/encodeJpeg', async () => {
    const source = new FakeImage({ width: 2, height: 2, pngBytes: png(2, 2) })
    const resized = new FakeImage({ width: 10, height: 20, pngBytes: png(10, 20) })
    source.resizeResult = resized
    const { factory, calls } = makeFactory([source, source])
    const codec = createNativeImageCodec(factory)
    const out = codec.resize({ bytes: png(2, 2), width: 2, height: 2 }, 10, 20)
    expect(source.resizeCalls).toEqual([{ width: 10, height: 20, quality: 'best' }])
    if (out instanceof Promise) throw new Error('unexpected async')
    expect(out.width).toBe(10)
    expect(out.height).toBe(20)
    expect(Array.from(out.bytes)).toEqual(Array.from(png(10, 20)))
    const pngBytes = png(5, 5)
    expect(codec.encodePng({ bytes: pngBytes, width: 5, height: 5 })).toBe(pngBytes)
    const jpeg = codec.encodeJpeg({ bytes: png(2, 2), width: 2, height: 2 }, 77)
    if (jpeg instanceof Promise) throw new Error('unexpected async')
    expect(Array.from(jpeg)).toEqual([9, 9])
    expect(source.jpegQualities).toEqual([77])
    expect(calls).toHaveLength(2)
  })

  it.each([
    [
      'resize empty decode',
      (image: FakeImage, factory: HostNativeImageFactory) =>
        createNativeImageCodec(factory).resize({ bytes: png(1, 1), width: 1, height: 1 }, 2, 2)
    ],
    [
      'resize dimension mismatch',
      (_image: FakeImage, factory: HostNativeImageFactory) =>
        createNativeImageCodec(factory).resize({ bytes: png(1, 1), width: 1, height: 1 }, 2, 2)
    ],
    [
      'jpeg empty decode',
      (_image: FakeImage, factory: HostNativeImageFactory) =>
        createNativeImageCodec(factory).encodeJpeg({ bytes: png(1, 1), width: 1, height: 1 }, 50)
    ]
  ] as const)('codec rejects %s', async (name, run) => {
    const image =
      name === 'resize dimension mismatch'
        ? new FakeImage({
            width: 1,
            height: 1,
            resizeResult: new FakeImage({ width: 3, height: 2, pngBytes: png(3, 2) })
          })
        : new FakeImage({ empty: true, width: 1, height: 1 })
    const { factory } = makeFactory([image])
    let result: unknown
    let thrown: unknown
    try {
      result = run(image, factory)
    } catch (error) {
      thrown = error
    }
    if (result instanceof Promise) {
      await expect(result).rejects.toMatchObject({ message: 'the call failed' })
    } else {
      expect(thrown).toBeInstanceOf(DriverError)
    }
  })

  it('backend size uses header before decode: bad header/oversized header return null without decoding', () => {
    const { factory, calls } = makeFactory([])
    const backend = createNativeImageResizeBackend(factory)
    expect(backend.size?.(new Uint8Array([1, 2]))).toBeNull()
    const tooBig = png(10000, 9000)
    expect(10000 * 9000).toBeGreaterThan(MAX_NATIVE_IMAGE_PIXELS)
    expect(imageSize(tooBig)).toEqual([10000, 9000])
    expect(backend.size?.(tooBig)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('backend rejects empty decode/invalid decoded size; decodes same data once', () => {
    const { factory, calls } = makeFactory([new FakeImage({ empty: true, width: 2, height: 2 })])
    const backend = createNativeImageResizeBackend(factory)
    expect(backend.size?.(png(2, 2))).toBeNull()
    expect(calls).toHaveLength(1)
    const bad = makeFactory([new FakeImage({ width: 0, height: 5 })])
    expect(createNativeImageResizeBackend(bad.factory).size?.(png(2, 2))).toBeNull()
    const once = makeFactory([new FakeImage({ width: 10, height: 10 })])
    const b2 = createNativeImageResizeBackend(once.factory)
    const data = png(10, 10)
    expect(b2.size?.(data)).toEqual([10, 10])
    const resized = b2.resize(data, 5, 5, 'jpeg', 50)
    expect(once.calls).toHaveLength(1)
    expect(Array.from(resized)).toEqual([9, 9])
  })

  it('downscale loop uses backend dimensions and JPEG quality 50', () => {
    const target = new FakeImage({ width: 3, height: 3, jpegBytes: new Uint8Array(400) })
    const decoded = new FakeImage({ width: 400, height: 300, resizeResult: target })
    const { factory } = makeFactory([decoded])
    const backend = createNativeImageResizeBackend(factory)
    const data = png(400, 300, 1000)
    const out = downscale(data, 500, { backend })
    expect(out).not.toBeNull()
    expect(decoded.resizeCalls).toHaveLength(1)
    const resizeCall = decoded.resizeCalls[0]
    expect(resizeCall?.quality).toBe('best')
    expect(resizeCall?.width).toBe(280)
    expect(resizeCall?.height).toBe(210)
    expect(target.jpegQualities).toEqual([50])
  })

  it.each([
    'normal',
    'alreadyDestroyed',
    'forceDestroySuccess',
    'forceDestroyFails',
    'closeThrows'
  ] as const)('closeTab %s', async (kind) => {
    vi.useFakeTimers()
    let destroyed = kind === 'alreadyDestroyed'
    let destroyedListeners: Array<() => void> = []
    const closeCalls: unknown[] = []
    const destroyCalls: number[] = []
    const wc: HostCloseWebContents = {
      isDestroyed: () => destroyed,
      close: (options) => {
        closeCalls.push(options)
        if (kind === 'closeThrows') throw new Error('close failed')
      },
      on: (_event, listener) => {
        destroyedListeners.push(listener)
      },
      removeListener: (_event, listener) => {
        destroyedListeners = destroyedListeners.filter((x) => x !== listener)
      }
    }
    const destroyFires = kind !== 'forceDestroyFails'
    const win = {
      destroy: () => {
        destroyCalls.push(1)
        if (destroyFires) {
          destroyed = true
          for (const listener of [...destroyedListeners]) listener()
        }
      }
    }
    const port = createCloseTabPort({ webContents: wc, window: win })
    const p = port()
    if (kind === 'alreadyDestroyed') {
      await expect(p).resolves.toBeUndefined()
      expect(closeCalls).toEqual([])
    } else if (kind === 'normal') {
      expect(closeCalls).toEqual([{ waitForBeforeUnload: false }])
      destroyed = true
      for (const listener of [...destroyedListeners]) listener()
      await expect(p).resolves.toBeUndefined()
    } else if (kind === 'forceDestroySuccess') {
      expect(closeCalls).toEqual([{ waitForBeforeUnload: false }])
      vi.advanceTimersByTime(5000)
      expect(destroyCalls).toHaveLength(1)
      await expect(p).rejects.toMatchObject({
        message: 'the call failed',
        detail: 'close tab timed out'
      })
    } else if (kind === 'forceDestroyFails') {
      let settled = false
      const observed = p.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      vi.advanceTimersByTime(5000)
      expect(destroyCalls).toHaveLength(1)
      await Promise.resolve()
      expect(settled).toBe(false)
      vi.advanceTimersByTime(999)
      await Promise.resolve()
      expect(settled).toBe(false)
      vi.advanceTimersByTime(1)
      await expect(p).rejects.toMatchObject({
        message: 'the call failed',
        detail: 'close tab timed out'
      })
      await observed
      expect(settled).toBe(true)
    } else {
      expect(closeCalls).toEqual([{ waitForBeforeUnload: false }])
      expect(destroyCalls).toHaveLength(1)
      await expect(p).rejects.toMatchObject({
        message: 'the call failed',
        detail: 'close tab failed'
      })
    }
    expect(destroyedListeners).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
