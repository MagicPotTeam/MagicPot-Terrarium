/**
 * B6b-2b-3 child host ports: capturePage, NativeImage codec/resize backend and closeTab.
 * Electron objects are accepted through narrow structural interfaces; type-level checks
 * ensure real Electron objects remain assignable.
 */
import type * as Electron from 'electron'
import { DriverError } from './agentThreadBrowserErrors'
import { imageSize, type ImageResizeBackend } from './agentThreadBrowserImages'
import type {
  ScreenshotCapturePort,
  ScreenshotCaptureResult,
  ScreenshotImageCodec
} from './agentThreadBrowserCdpPage'

export type HostImageSize = { width: number; height: number }

export type HostNativeImage = {
  isEmpty(): boolean
  getSize(): HostImageSize
  resize(options: { width: number; height: number; quality: 'best' }): HostNativeImage
  toPNG(): Uint8Array
  toJPEG(quality: number): Uint8Array
}

export type HostNativeImageFactory = {
  createFromBuffer(buffer: Buffer): HostNativeImage
}

export type HostCaptureWebContents = {
  capturePage(
    rect: { x: number; y: number; width: number; height: number },
    options: { stayHidden: true; stayAwake: true }
  ): Promise<HostNativeImage>
}

export type HostCloseWebContents = {
  isDestroyed(): boolean
  close(options: { waitForBeforeUnload: false }): void
  on(event: 'destroyed', listener: () => void): unknown
  removeListener(event: 'destroyed', listener: () => void): unknown
}

export type HostCloseWindow = {
  destroy(): void
}

export type HostCloseTabPort = () => Promise<void>

export type HostCloseTabOptions = {
  gracefulMs?: number
  forcedMs?: number
}

const callFailed = (detail: string): DriverError => new DriverError('the call failed', { detail })

export const MAX_NATIVE_IMAGE_PIXELS = 89_478_485

// Compile-time checks against Electron types (no runtime cost, no casts).
type ElectronNativeImageCompatible = Electron.NativeImage extends HostNativeImage ? true : never
type ElectronNativeImageFactoryCompatible =
  typeof Electron.nativeImage extends HostNativeImageFactory ? true : never
type ElectronCaptureWebContentsCompatible = Electron.WebContents extends HostCaptureWebContents
  ? true
  : never
type ElectronCloseWebContentsCompatible = Electron.WebContents extends HostCloseWebContents
  ? true
  : never
const nativeImageCompatible: ElectronNativeImageCompatible = true
const nativeImageFactoryCompatible: ElectronNativeImageFactoryCompatible = true
const captureWebContentsCompatible: ElectronCaptureWebContentsCompatible = true
const closeWebContentsCompatible: ElectronCloseWebContentsCompatible = true
void nativeImageCompatible
void nativeImageFactoryCompatible
void captureWebContentsCompatible
void closeWebContentsCompatible

export function createElectronCapturePort(wc: HostCaptureWebContents): ScreenshotCapturePort {
  return async (rect) => {
    const image = await wc.capturePage(rect, { stayHidden: true, stayAwake: true })
    if (image.isEmpty()) {
      throw callFailed('capture page returned an empty image')
    }
    const bytes = image.toPNG()
    const size = imageSize(bytes)
    if (size === null) throw callFailed('captured image has invalid PNG data')
    const result: ScreenshotCaptureResult = { bytes, width: size[0], height: size[1] }
    return result
  }
}

export function createNativeImageCodec(factory: HostNativeImageFactory): ScreenshotImageCodec {
  return {
    resize(image, width, height) {
      const decoded = factory.createFromBuffer(Buffer.from(image.bytes))
      if (decoded.isEmpty()) throw callFailed('image decode returned an empty image')
      const resized = decoded.resize({ width, height, quality: 'best' })
      const png = resized.toPNG()
      const size = imageSize(png)
      if (size === null || size[0] !== width || size[1] !== height) {
        throw callFailed('resized image dimensions do not match requested size')
      }
      return { bytes: png, width: size[0], height: size[1] }
    },
    encodePng(image) {
      return image.bytes
    },
    encodeJpeg(image, quality) {
      const decoded = factory.createFromBuffer(Buffer.from(image.bytes))
      if (decoded.isEmpty()) throw callFailed('image decode returned an empty image')
      return decoded.toJPEG(quality)
    }
  }
}

// Each resize request must create a fresh backend: it keeps the last decoded image cached,
// and a decoded large image can hold hundreds of MB until the backend is dropped.
export function createNativeImageResizeBackend(
  factory: HostNativeImageFactory
): ImageResizeBackend {
  let cachedData: Uint8Array | null = null
  let cachedImage: HostNativeImage | null = null
  const decode = (data: Uint8Array): HostNativeImage => {
    if (cachedData === data && cachedImage !== null) return cachedImage
    const decoded = factory.createFromBuffer(Buffer.from(data))
    cachedData = data
    cachedImage = decoded
    return decoded
  }
  return {
    size(data) {
      const headerSize = imageSize(data)
      if (headerSize === null) return null
      if (headerSize[0] * headerSize[1] > MAX_NATIVE_IMAGE_PIXELS) return null
      const image = decode(data)
      if (image.isEmpty()) return null
      const size = image.getSize()
      if (
        !Number.isSafeInteger(size.width) ||
        !Number.isSafeInteger(size.height) ||
        size.width <= 0 ||
        size.height <= 0
      ) {
        return null
      }
      return [size.width, size.height]
    },
    resize(data, width, height, _imageType, quality) {
      const image = decode(data)
      if (image.isEmpty()) throw callFailed('image decode returned an empty image')
      return image.resize({ width, height, quality: 'best' }).toJPEG(quality)
    }
  }
}

export function createCloseTabPort(
  deps: { webContents: HostCloseWebContents; window: HostCloseWindow },
  options: HostCloseTabOptions = {}
): HostCloseTabPort {
  const gracefulMs = options.gracefulMs ?? 5000
  const forcedMs = options.forcedMs ?? 1000
  return () =>
    new Promise<void>((resolve, reject) => {
      const wc = deps.webContents
      if (wc.isDestroyed()) {
        resolve()
        return
      }
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let unsubscribe: (() => void) | null = null
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (unsubscribe !== null) {
          try {
            unsubscribe()
          } catch {
            /* ignore */
          }
          unsubscribe = null
        }
      }
      const finishResolve = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const finishReject = (detail: string): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(callFailed(detail))
      }
      const forceDestroy = (detail: string): void => {
        if (settled) return
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        try {
          deps.window.destroy()
        } catch {
          /* ignore destroy error */
        }
        if (settled) return
        timer = setTimeout(() => finishReject(detail), forcedMs)
      }
      let forcible = false
      let forceDetail = 'close tab timed out'
      const onDestroyed = (): void => {
        if (settled) return
        if (forcible) finishReject(forceDetail)
        else finishResolve()
      }
      wc.on('destroyed', onDestroyed)
      unsubscribe = () => wc.removeListener('destroyed', onDestroyed)
      try {
        wc.close({ waitForBeforeUnload: false })
      } catch {
        forcible = true
        forceDetail = 'close tab failed'
        forceDestroy(forceDetail)
        return
      }
      timer = setTimeout(() => {
        forcible = true
        forceDetail = 'close tab timed out'
        forceDestroy(forceDetail)
      }, gracefulMs)
    })
}
