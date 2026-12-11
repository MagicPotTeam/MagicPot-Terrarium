import { afterEach, expect, it, vi } from 'vitest'
import { decodeCanvasNativeRegion } from './canvasNativeRegion'

const h = vi.hoisted(() => ({
  metadata: vi.fn(),
  extract: vi.fn(),
  resize: vi.fn(),
  png: vi.fn(),
  toBuffer: vi.fn()
}))
vi.mock('sharp', () => ({ default: vi.fn(() => h) }))
afterEach(() => vi.resetAllMocks())
const region = {
  x: 2,
  y: 3,
  width: 20,
  height: 10,
  outputWidth: 10,
  outputHeight: 5,
  maxOutputBytes: 1024
}

it('awaits decode/crop/resize and returns PNG with original source dimensions', async () => {
  h.metadata.mockResolvedValue({ width: 8000, height: 8000 })
  h.extract.mockReturnValue(h)
  h.resize.mockReturnValue(h)
  h.png.mockReturnValue(h)
  h.toBuffer.mockResolvedValue(Buffer.from([137, 80, 78, 71]))
  const result = await decodeCanvasNativeRegion('large.png', 'large.png', region)
  expect(h.extract).toHaveBeenCalledWith({ left: 2, top: 3, width: 20, height: 10 })
  expect(h.resize).toHaveBeenCalledWith(10, 5, { fit: 'fill' })
  expect(result.sourceWidth).toBe(8000)
  expect(result.sourceHeight).toBe(8000)
  expect(result.data).toEqual(new Uint8Array([137, 80, 78, 71]))
})

it('preserves decode and bounds errors before output allocation', async () => {
  h.metadata.mockRejectedValueOnce(new Error('bad image'))
  await expect(decodeCanvasNativeRegion('bad.png', 'requested.png', region)).rejects.toThrow(
    'Failed to decode native region source: requested.png'
  )
  h.metadata.mockResolvedValue({ width: 5, height: 5 })
  await expect(decodeCanvasNativeRegion('small.png', 'small.png', region)).rejects.toThrow(
    'Native region is outside source bounds.'
  )
  expect(h.extract).not.toHaveBeenCalled()
})
