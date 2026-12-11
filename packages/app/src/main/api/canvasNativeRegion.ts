import type { CanvasThumbnailNativeRegionReq } from '@shared/api/svcCanvasThumbnail'

/** libvips queues metadata, decode, crop, resize and PNG encoding off the JS thread. */
export async function decodeCanvasNativeRegion(
  canonicalPath: string,
  requestedPath: string,
  region: Required<Omit<CanvasThumbnailNativeRegionReq, 'fullPath' | 'maxOutputPixels'>>
): Promise<{ data: Uint8Array; sourceWidth: number; sourceHeight: number }> {
  const { default: sharp } = await import('sharp')
  let image: ReturnType<typeof sharp>
  let sourceWidth: number
  let sourceHeight: number
  try {
    // The existing IPC limits bytes and output pixels, not source dimensions.
    // Preserve that contract; decoding and encoding are asynchronous native work.
    image = sharp(canonicalPath, { limitInputPixels: false, pages: 1 })
    const metadata = await image.metadata()
    sourceWidth = metadata.width
    sourceHeight = metadata.height
    if (!sourceWidth || !sourceHeight) throw new Error('empty image')
  } catch {
    throw new Error(`Failed to decode native region source: ${requestedPath}`)
  }
  const { x, y, width, height, outputWidth, outputHeight, maxOutputBytes } = region
  if (x + width > sourceWidth || y + height > sourceHeight)
    throw new Error('Native region is outside source bounds.')
  let data: Buffer
  try {
    image = image.extract({ left: x, top: y, width, height })
    if (outputWidth !== width || outputHeight !== height)
      image = image.resize(outputWidth, outputHeight, { fit: 'fill' })
    data = await image.png().toBuffer()
  } catch {
    throw new Error(`Failed to decode native region source: ${requestedPath}`)
  }
  if (data.byteLength > maxOutputBytes)
    throw new Error('Native region output exceeds the byte budget.')
  return { data: new Uint8Array(data), sourceWidth, sourceHeight }
}
