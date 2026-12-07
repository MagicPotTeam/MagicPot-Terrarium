import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { useCanvasVisualMetrics } from './useCanvasVisualMetrics'
import { createCanvasOverlayMeasurePass } from './canvasLiveOverlayBounds'
import type { CanvasExportBounds } from './groupPlaybackUtils'
import type { CanvasItem } from './types'

type Rect = { left: number; top: number; width: number; height: number }

function setElementRect(element: Element, rect: Rect) {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      ({
        x: rect.left,
        y: rect.top,
        left: rect.left,
        top: rect.top,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        width: rect.width,
        height: rect.height,
        toJSON: () => null
      }) as DOMRect
  })
}

function createRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

const ITEM_TYPES = ['image', 'video', 'model3d', 'html', 'text'] as const
const OVERLAY_KINDS = [
  'image-interaction',
  'rect-interaction',
  'video',
  'model3d',
  'html',
  'text',
  'annotation'
]

function createItem(id: string, type: (typeof ITEM_TYPES)[number], random: () => number) {
  return {
    id,
    type,
    x: Math.round(random() * 400 - 200),
    y: Math.round(random() * 400 - 200),
    width: Math.round(random() * 120),
    height: Math.round(random() * 120),
    rotation: random() < 0.3 ? Math.round(random() * 90) : 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false,
    src: `https://example.com/${id}`
  } as unknown as CanvasItem
}

function buildRandomBoard(seed: number) {
  const random = createRandom(seed)
  const container = document.createElement('div')
  document.body.appendChild(container)
  setElementRect(container, { left: 13, top: 7, width: 800, height: 600 })

  const ids = Array.from({ length: 30 }, (_, index) => `item-${index}`)
  for (let index = 0; index < 60; index += 1) {
    const element = document.createElement('div')
    if (random() < 0.8) {
      element.setAttribute('data-canvas-item-id', ids[Math.floor(random() * ids.length)])
    }
    if (random() < 0.85) {
      element.setAttribute(
        'data-canvas-overlay',
        OVERLAY_KINDS[Math.floor(random() * OVERLAY_KINDS.length)]
      )
    }
    setElementRect(element, {
      left: Math.round(random() * 700),
      top: Math.round(random() * 500),
      width: random() < 0.15 ? 0 : Math.round(random() * 200),
      height: random() < 0.15 ? 0 : Math.round(random() * 200)
    })
    const parent =
      container.children.length > 0 && random() < 0.3
        ? container.children[Math.floor(random() * container.children.length)]
        : container
    parent.appendChild(element)
  }

  const items = ids.map((id) =>
    createItem(id, ITEM_TYPES[Math.floor(random() * ITEM_TYPES.length)], random)
  )
  return { container, items }
}

function unionUncached(
  items: CanvasItem[],
  getBounds: (item: CanvasItem) => CanvasExportBounds | null
): CanvasExportBounds | null {
  if (items.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const item of items) {
    const bounds = getBounds(item)
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) continue
    minX = Math.min(minX, bounds.x)
    minY = Math.min(minY, bounds.y)
    maxX = Math.max(maxX, bounds.x + bounds.width)
    maxY = Math.max(maxY, bounds.y + bounds.height)
  }
  if (![minX, minY, maxX, maxY].every(Number.isFinite)) return null
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

function renderMetrics(container: HTMLDivElement) {
  return renderHook(() =>
    useCanvasVisualMetrics({
      canvasContainerRef: { current: container },
      stagePos: { x: 31, y: -17 },
      stageRef: { current: { getStage: () => ({ findOne: () => null }) } },
      stageScale: 1.75
    })
  ).result
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('useCanvasVisualMetrics measure pass', () => {
  it('returns the same bounds with and without a shared measure pass on random boards', () => {
    for (let seed = 1; seed <= 10; seed += 1) {
      const { container, items } = buildRandomBoard(seed)
      const result = renderMetrics(container as HTMLDivElement)
      const metrics = result.current
      const pass = createCanvasOverlayMeasurePass()

      for (const item of items) {
        expect(metrics.getOverlayStageRect(item, pass)).toEqual(metrics.getOverlayStageRect(item))
        expect(metrics.getCanvasItemVisualBounds(item, pass)).toEqual(
          metrics.getCanvasItemVisualBounds(item)
        )
      }

      for (let size = 0; size <= items.length; size += 7) {
        const subset = items.slice(0, size)
        expect(metrics.getCanvasItemsVisualBounds(subset)).toEqual(
          unionUncached(subset, (item) => metrics.getCanvasItemVisualBounds(item))
        )
      }

      cleanup()
      document.body.innerHTML = ''
    }
  })

  it('keeps the first element in document order when an item id is duplicated', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    setElementRect(container, { left: 0, top: 0, width: 800, height: 600 })
    for (const left of [100, 300]) {
      const element = document.createElement('div')
      element.setAttribute('data-canvas-item-id', 'dup')
      element.setAttribute('data-canvas-overlay', 'video')
      setElementRect(element, { left, top: 50, width: 40, height: 30 })
      container.appendChild(element)
    }
    const item = createItem('dup', 'video', createRandom(3))
    const metrics = renderMetrics(container).current

    const uncached = metrics.getOverlayStageRect(item)
    expect(uncached).toEqual({ x: 100, y: 50, width: 40, height: 30 })
    expect(metrics.getOverlayStageRect(item, createCanvasOverlayMeasurePass())).toEqual(uncached)
    expect(metrics.getCanvasItemsVisualBounds([item, item])).toEqual(
      unionUncached([item, item], (target) => metrics.getCanvasItemVisualBounds(target))
    )
  })

  it('queries the DOM once per selector per pass instead of once per item', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    setElementRect(container, { left: 0, top: 0, width: 800, height: 600 })
    const containerRectSpy = vi.spyOn(container, 'getBoundingClientRect')
    const querySpy = vi.spyOn(container, 'querySelectorAll')
    const items = Array.from({ length: 50 }, (_, index) =>
      createItem(`image-${index}`, 'image', createRandom(index + 1))
    )
    const metrics = renderMetrics(container).current

    for (const item of items) metrics.getCanvasItemVisualBounds(item)
    expect(querySpy).toHaveBeenCalledTimes(items.length * 2)

    querySpy.mockClear()
    metrics.getCanvasItemsVisualBounds(items)
    // One image-interaction selector scan plus one [data-canvas-item-id] fallback scan.
    expect(querySpy).toHaveBeenCalledTimes(2)
    expect(containerRectSpy).not.toHaveBeenCalled()
  })

  it('ignores a non-pass second argument such as an Array#map index', () => {
    const { container, items } = buildRandomBoard(99)
    const metrics = renderMetrics(container as HTMLDivElement).current
    const mapped = items.map(
      metrics.getCanvasItemVisualBounds as unknown as (item: CanvasItem, index: number) => unknown
    )
    expect(mapped).toEqual(items.map((item) => metrics.getCanvasItemVisualBounds(item)))
  })
})
