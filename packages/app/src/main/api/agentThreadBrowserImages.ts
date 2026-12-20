/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/images.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Pixel size, MIME type and downscaling of screenshots. PNG/JPEG header parsing follows KT's
 * struct logic byte-for-byte; WebP header parsing is a MagicPot pure-TS addition (KT images.py
 * has no WebP branch; PIL can decode WebP for scaling). `downscale` keeps KT's resize loop but
 * the actual pixel resize/JPEG encode is an injected `ImageResizeBackend` (B6b will implement it
 * with Electron nativeImage; tests use a fake). No PIL dependency.
 */

export const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
export const DOWNSCALE_MIN_SIDE = 200
export const DOWNSCALE_QUALITY = 50

const JPEG_FRAMES: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb
])

const view = (data: Uint8Array): DataView =>
  new DataView(data.buffer, data.byteOffset, data.byteLength)

const startsWithBytes = (data: Uint8Array, prefix: readonly number[]): boolean => {
  if (data.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index += 1)
    if (data[index] !== prefix[index]) return false
  return true
}

/** `image/png` or `image/jpeg`; `application/octet-stream` for anything else (KT exact). */
export function mimeType(data: Uint8Array): string {
  if (startsWithBytes(data, PNG_SIGNATURE)) return 'image/png'
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg'
  return 'application/octet-stream'
}

/** WebP RIFF/VP8/VP8L/VP8X header dimensions, or `null` (MagicPot extension). */
export function webpSize(data: Uint8Array): readonly [number, number] | null {
  if (data.length < 16) return null
  const tag = (offset: number): string =>
    String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return null
  const dv = view(data)
  let offset = 12
  while (offset + 8 <= data.length) {
    const id = tag(offset)
    const size = dv.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'VP8 ') {
      if (
        body + 10 <= data.length &&
        data[body + 3] === 0x9d &&
        data[body + 4] === 0x01 &&
        data[body + 5] === 0x2a
      ) {
        const width = dv.getUint16(body + 6, true) & 0x3fff
        const height = dv.getUint16(body + 8, true) & 0x3fff
        return [width, height]
      }
      return null
    }
    if (id === 'VP8L') {
      if (body + 5 <= data.length && data[body] === 0x2f) {
        const b0 = data[body + 1]
        const b1 = data[body + 2]
        const b2 = data[body + 3]
        const b3 = data[body + 4]
        const width = 1 + ((b0 | (b1 << 8)) & 0x3fff)
        const height = 1 + (((b1 >> 6) | (b2 << 2) | (b3 << 10)) & 0x3fff)
        return [width, height]
      }
      return null
    }
    if (id === 'VP8X') {
      if (body + 10 <= data.length) {
        const width = 1 + (data[body + 4] | (data[body + 5] << 8) | (data[body + 6] << 16))
        const height = 1 + (data[body + 7] | (data[body + 8] << 8) | (data[body + 9] << 16))
        return [width, height]
      }
      return null
    }
    offset = body + size + (size & 1)
  }
  return null
}

/** `(width, height)` from PNG/JPEG headers (KT exact) plus WebP (MagicPot extension), or `null`. */
export function imageSize(data: Uint8Array): readonly [number, number] | null {
  if (startsWithBytes(data, PNG_SIGNATURE) && data.length >= 24) {
    const dv = view(data)
    return [dv.getUint32(16, false), dv.getUint32(20, false)]
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    const dv = view(data)
    let index = 2
    while (index + 9 <= data.length) {
      if (data[index] !== 0xff) return null
      const marker = data[index + 1]
      if (marker === 0xff) {
        index += 1
        continue
      }
      const length = dv.getUint16(index + 2, false)
      if (JPEG_FRAMES.has(marker)) {
        const height = dv.getUint16(index + 5, false)
        const width = dv.getUint16(index + 7, false)
        return [width, height]
      }
      index += 2 + length
    }
    return null
  }
  return webpSize(data)
}

/** Decoded source dimensions + resize/encode hook (B6b nativeImage backend). */
export interface ImageResizeBackend {
  /** Decoded dimensions; null when unreadable. Optional; defaults to header `imageSize`. */
  size?(data: Uint8Array): readonly [number, number] | null
  /** Resize `data` to `width` x `height` and encode it as `imageType` (`"jpeg"`). */
  resize(
    data: Uint8Array,
    width: number,
    height: number,
    imageType: string,
    quality: number
  ): Uint8Array
}

export type DownscaleOptions = {
  minSide?: number
  backend: ImageResizeBackend
}

/** Python round(): nearest integer, ties to even. */
const pyRound = (value: number): number => {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff < 0.5) return floor
  if (diff > 0.5) return floor + 1
  return floor % 2 === 0 ? floor : floor + 1
}

/**
 * `data` shrunk into a JPEG of at most `maxBytes`, keeping its aspect ratio (KT loop; Python
 * round ties-to-even, sqrt scale clamp 0.5..0.9, min side floor). `null` when the source cannot
 * be read or would need a side shorter than `minSide`.
 */
export function downscale(
  data: Uint8Array,
  maxBytes: number,
  options: DownscaleOptions
): Uint8Array | null {
  const minSide = options.minSide ?? DOWNSCALE_MIN_SIDE
  const backend = options.backend
  let dimensions: readonly [number, number] | null
  try {
    dimensions = backend.size ? backend.size(data) : imageSize(data)
  } catch {
    return null
  }
  if (dimensions === null) return null
  const [width, height] = dimensions
  let scale = 1.0
  let size = data.byteLength
  for (;;) {
    scale *= Math.min(0.9, Math.max(0.5, Math.sqrt(maxBytes / size)))
    const shape: readonly [number, number] = [pyRound(width * scale), pyRound(height * scale)]
    if (Math.min(shape[0], shape[1]) < minSide) return null
    const out = backend.resize(data, shape[0], shape[1], 'jpeg', DOWNSCALE_QUALITY)
    size = out.byteLength
    if (size <= maxBytes) return out
  }
}
