import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  canvasToScreenPoint,
  createProjectCanvasRuntime,
  getProjectCanvasRuntimeExportBounds,
  screenToCanvasPoint,
  type CanvasPoint,
  type CanvasViewport,
  type ProjectCanvasRuntimePreviewUpdate
} from './projectCanvasRuntime'
import {
  resetCanvasSpatialIndexAcceleratorForTest,
  setCanvasSpatialIndexAcceleratorFactoryForTest
} from './canvasSpatialIndexAccelerator'
import type { CanvasItem } from './types'

function createCanvasItem(overrides: Partial<CanvasItem> & { id: string }): CanvasItem {
  return {
    type: 'image',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 0,
    locked: false,
    src: 'data:image/png;base64,test',
    ...overrides
  } as CanvasItem
}

describe('projectCanvasRuntime', () => {
  afterEach(() => {
    resetCanvasSpatialIndexAcceleratorForTest()
  })

  it('hit-tests the top zIndex item first', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setItems([
      createCanvasItem({ id: 'bottom', zIndex: 1 }),
      createCanvasItem({ id: 'top', zIndex: 4 })
    ])

    expect(runtime.hitTest({ x: 20, y: 20 })?.id).toBe('top')
  })

  it('keeps locked items hittable and skips hidden items by default', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setItems([
      createCanvasItem({ id: 'locked', locked: true, zIndex: 1 }),
      createCanvasItem({ id: 'hidden-top', zIndex: 5, hidden: true } as Partial<CanvasItem> & {
        id: string
      })
    ])

    expect(runtime.hitTest({ x: 10, y: 10 })?.id).toBe('locked')
    expect(runtime.hitTest({ x: 10, y: 10 }, { includeHidden: true })?.id).toBe('hidden-top')
  })

  it('converts between screen and canvas coordinates through the viewport', () => {
    const viewport: CanvasViewport = { x: 100, y: 40, scale: 2 }
    const canvasPoint: CanvasPoint = { x: 25, y: 30 }
    const screenPoint = canvasToScreenPoint(canvasPoint, viewport)

    expect(screenPoint).toEqual({ x: 150, y: 100 })
    expect(screenToCanvasPoint(screenPoint, viewport)).toEqual(canvasPoint)

    const runtime = createProjectCanvasRuntime()
    runtime.setViewport(viewport)
    runtime.setItems([createCanvasItem({ id: 'target', x: 20, y: 20, width: 40, height: 40 })])

    expect(runtime.hitTest({ x: 150, y: 100 }, { coordinateSpace: 'screen' })?.id).toBe('target')
  })

  it('uses screen hit radius through the current viewport scale', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setViewport({ x: 0, y: 0, scale: 0.5 })
    runtime.setItems([createCanvasItem({ id: 'tiny', x: 20, y: 20, width: 2, height: 2 })])

    expect(runtime.hitTest({ x: 15, y: 20 }, { screenRadiusPx: 2 })).toBeNull()
    expect(runtime.hitTest({ x: 15, y: 20 }, { screenRadiusPx: 3 })?.id).toBe('tiny')
  })

  it('can use caller-provided item bounds', () => {
    const runtime = createProjectCanvasRuntime({
      getItemBounds: (item) => ({
        minX: item.x - 20,
        minY: item.y - 20,
        maxX: item.x,
        maxY: item.y
      })
    })
    runtime.setItems([createCanvasItem({ id: 'custom-bounds', x: 100, y: 100 })])

    expect(runtime.hitTest({ x: 90, y: 90 })?.id).toBe('custom-bounds')
    expect(runtime.getSelectionBounds(['custom-bounds'])).toEqual({
      minX: 80,
      minY: 80,
      maxX: 100,
      maxY: 100
    })
  })

  it('returns bounds that cover multiple selected items', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setItems([
      createCanvasItem({ id: 'left', x: -20, y: 10, width: 40, height: 30 }),
      createCanvasItem({ id: 'right', x: 80, y: -10, width: 50, height: 70 }),
      createCanvasItem({ id: 'ignored', x: 500, y: 500, width: 20, height: 20 })
    ])

    expect(runtime.getSelectionBounds(['left', 'right'])).toEqual({
      minX: -20,
      minY: -10,
      maxX: 130,
      maxY: 60
    })
  })

  it('marquee-selects intersecting items in top-first order', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setItems([
      createCanvasItem({ id: 'one', x: 0, y: 0, width: 40, height: 40, zIndex: 1 }),
      createCanvasItem({ id: 'two', x: 20, y: 20, width: 40, height: 40, zIndex: 3 }),
      createCanvasItem({ id: 'far', x: 200, y: 200, width: 40, height: 40, zIndex: 9 })
    ])

    expect(runtime.marqueeSelect({ minX: 10, minY: 10, maxX: 50, maxY: 50 })).toEqual([
      'two',
      'one'
    ])
  })

  it('updates preview items without mutating original items', () => {
    const runtime = createProjectCanvasRuntime()
    const original = createCanvasItem({ id: 'item', x: 10, y: 20 })
    const update: ProjectCanvasRuntimePreviewUpdate = {
      id: 'item',
      changes: { x: 60, y: 80 }
    }

    runtime.setItems([original])
    runtime.beginPreview([update])

    expect(original.x).toBe(10)
    expect(original.y).toBe(20)
    expect(runtime.getItems()[0]).toBe(original)
    expect(runtime.getPreviewItems()[0]).toMatchObject({ id: 'item', x: 60, y: 80 })
    expect(runtime.hitTest({ x: 65, y: 85 })?.id).toBe('item')
    expect(runtime.hitTest({ x: 15, y: 25 })).toBeNull()

    runtime.endPreview()

    expect(runtime.hitTest({ x: 15, y: 25 })?.id).toBe('item')
  })

  it('reports metrics with item and preview counts', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setItems([
      createCanvasItem({ id: 'a' }),
      createCanvasItem({ id: 'b', hidden: true } as Partial<CanvasItem> & { id: string })
    ])
    runtime.beginPreview([{ id: 'a', changes: { x: 100 } }])

    expect(runtime.getMetrics()).toMatchObject({
      itemCount: 2,
      visibleItemCount: 1,
      previewItemCount: 1,
      indexedItemCount: 2
    })
  })

  it('returns visible items from the viewport without React or DOM state', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setViewport({ x: 0, y: 0, scale: 1 })
    runtime.setItems([
      createCanvasItem({ id: 'visible', x: 20, y: 20, width: 20, height: 20 }),
      createCanvasItem({ id: 'overscan', x: 120, y: 20, width: 20, height: 20 }),
      createCanvasItem({ id: 'far', x: 300, y: 20, width: 20, height: 20 })
    ])

    expect(
      runtime.getVisibleItems({ stageSize: { width: 100, height: 100 } }).map((item) => item.id)
    ).toEqual(['visible'])
    expect(
      runtime
        .getVisibleItems({ stageSize: { width: 100, height: 100 }, overscanPx: 40 })
        .map((item) => item.id)
    ).toEqual(['overscan', 'visible'])
  })

  it('can return visibility-only viewport matches without top-first sorting', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setViewport({ x: 0, y: 0, scale: 1 })
    runtime.setItems([
      createCanvasItem({ id: 'bottom', x: 20, y: 20, width: 20, height: 20, zIndex: 1 }),
      createCanvasItem({ id: 'top', x: 22, y: 22, width: 20, height: 20, zIndex: 9 })
    ])

    expect(
      runtime
        .getVisibleItems({ stageSize: { width: 100, height: 100 }, preserveOrder: false })
        .map((item) => item.id)
    ).toEqual(['bottom', 'top'])
    expect(
      runtime.getVisibleItems({ stageSize: { width: 100, height: 100 } }).map((item) => item.id)
    ).toEqual(['top', 'bottom'])
  })

  it('keeps 3000-item boards spatially indexed while viewport queries stay local', () => {
    const runtime = createProjectCanvasRuntime()
    const items = Array.from({ length: 3000 }, (_, index) => {
      const col = index % 60
      const row = Math.floor(index / 60)
      return createCanvasItem({
        id: `item-${index}`,
        x: col * 256,
        y: row * 256,
        width: 64,
        height: 64
      })
    })

    runtime.setViewport({ x: 0, y: 0, scale: 1 })
    runtime.setItems(items)

    const visibleIds = runtime
      .getVisibleItems({ stageSize: { width: 512, height: 512 } })
      .map((item) => item.id)

    expect(runtime.getMetrics()).toMatchObject({
      itemCount: 3000,
      visibleItemCount: 3000,
      indexedItemCount: 3000
    })
    expect(visibleIds).toHaveLength(4)
    expect(new Set(visibleIds)).toEqual(new Set(['item-0', 'item-1', 'item-60', 'item-61']))
  })

  it('disposes replaced and final spatial accelerators when rebuilding large runtime indexes', () => {
    const disposers: ReturnType<typeof vi.fn>[] = []
    setCanvasSpatialIndexAcceleratorFactoryForTest(() => {
      const dispose = vi.fn()
      disposers.push(dispose)
      return {
        source: 'test',
        dispose,
        queryIndexes: () => null
      }
    })
    const runtime = createProjectCanvasRuntime()
    const createLargeItems = (prefix: string) =>
      Array.from({ length: 1024 }, (_, index) =>
        createCanvasItem({
          id: `${prefix}-${index}`,
          x: (index % 64) * 128,
          y: Math.floor(index / 64) * 128,
          width: 64,
          height: 64
        })
      )

    runtime.setItems(createLargeItems('first'))
    // The index is rebuilt lazily on the first query after a change.
    expect(disposers).toHaveLength(0)
    expect(runtime.hitTest({ x: 10, y: 10 })?.id).toBe('first-0')
    expect(disposers).toHaveLength(1)
    expect(disposers[0]).not.toHaveBeenCalled()

    runtime.setItems(createLargeItems('second'))
    // The stale index and its accelerator are released as soon as items change.
    expect(disposers).toHaveLength(1)
    expect(disposers[0]).toHaveBeenCalledTimes(1)
    expect(runtime.hitTest({ x: 10, y: 10 })?.id).toBe('second-0')
    expect(disposers).toHaveLength(2)
    expect(disposers[1]).not.toHaveBeenCalled()

    runtime.dispose()
    expect(disposers[1]).toHaveBeenCalledTimes(1)
    expect(runtime.getMetrics()).toMatchObject({
      itemCount: 0,
      visibleItemCount: 0,
      previewItemCount: 0,
      indexedItemCount: 0
    })
  })

  it('creates a snapshot with viewport visibility and export bounds', () => {
    const runtime = createProjectCanvasRuntime()
    runtime.setItems([
      createCanvasItem({ id: 'a', x: 10, y: 20, width: 30, height: 40 }),
      createCanvasItem({ id: 'b', x: 80, y: 120, width: 50, height: 60 }),
      createCanvasItem({ id: 'far', x: 500, y: 500, width: 20, height: 20 })
    ])
    runtime.setViewport({ x: 0, y: 0, scale: 1 })

    const snapshot = runtime.createSnapshot({
      selectedIds: ['b'],
      stageSize: { width: 160, height: 180 }
    })

    expect(snapshot.items.find((entry) => entry.id === 'b')).toMatchObject({
      selected: true,
      visibleInViewport: true
    })
    expect(snapshot.items.find((entry) => entry.id === 'far')).toMatchObject({
      visibleInViewport: false
    })
    expect(
      getProjectCanvasRuntimeExportBounds(snapshot, { itemIds: ['a', 'b'], padding: 5 })
    ).toEqual({
      x: 5,
      y: 15,
      width: 130,
      height: 170
    })
  })

  it('rebuilds the spatial index once for a burst of item changes', () => {
    let acceleratorCount = 0
    setCanvasSpatialIndexAcceleratorFactoryForTest(() => {
      acceleratorCount += 1
      return { source: 'test', dispose: vi.fn(), queryIndexes: () => null }
    })
    const runtime = createProjectCanvasRuntime()
    const createLargeItems = (offset: number) =>
      Array.from({ length: 1100 }, (_, index) =>
        createCanvasItem({
          id: `item-${index}`,
          x: (index % 50) * 128 + offset,
          y: Math.floor(index / 50) * 128,
          width: 64,
          height: 64
        })
      )

    runtime.setItems(createLargeItems(0))
    runtime.setItems(createLargeItems(1))
    runtime.beginPreview([{ id: 'item-0', changes: { x: 5 } }])
    runtime.updatePreview([{ id: 'item-0', changes: { x: 6 } }])
    runtime.endPreview()
    runtime.setItems(createLargeItems(2))
    expect(acceleratorCount).toBe(0)

    expect(runtime.marqueeSelect({ minX: 0, minY: 0, maxX: 70, maxY: 70 })).toEqual(['item-0'])
    expect(runtime.hitTest({ x: 1, y: 1 })).toBeNull()
    expect(runtime.hitTest({ x: 3, y: 3 })?.id).toBe('item-0')
    expect(runtime.getMetrics().indexedItemCount).toBe(1100)
    expect(acceleratorCount).toBe(1)
  })

  it('answers every query exactly like a runtime that rebuilds on each write', () => {
    let seed = 20260101
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
    const createRandomItem = (id: string) =>
      createCanvasItem({
        id,
        x: Math.round(random() * 1200 - 200),
        y: Math.round(random() * 900 - 200),
        width: Math.round(random() * 300 + 1),
        height: Math.round(random() * 300 + 1),
        rotation: random() < 0.25 ? Math.round(random() * 180) : 0,
        zIndex: Math.floor(random() * 6),
        ...(random() < 0.15 ? { hidden: true } : {})
      } as Partial<CanvasItem> & { id: string })
    const createRandomItems = () =>
      Array.from({ length: Math.floor(random() * 120) }, (_, index) =>
        createRandomItem(`item-${index}`)
      )
    const randomBounds = () => {
      const x = random() * 1200 - 300
      const y = random() * 900 - 300
      return { minX: x, minY: y, maxX: x + random() * 500, maxY: y + random() * 500 }
    }
    const randomUpdates = (items: CanvasItem[]): ProjectCanvasRuntimePreviewUpdate[] =>
      items.length === 0
        ? []
        : Array.from({ length: Math.floor(random() * 4) + 1 }, () => ({
            id: pick(items).id,
            changes: { x: Math.round(random() * 1000 - 200), y: Math.round(random() * 800 - 200) }
          }))

    const lazy = createProjectCanvasRuntime()
    const eager = createProjectCanvasRuntime()
    // Querying right after every write forces the rebuild at write time, like the eager runtime.
    const forceRebuild = () => eager.getMetrics()
    let currentItems: CanvasItem[] = []
    let comparisons = 0

    for (let step = 0; step < 600; step += 1) {
      const operation = Math.floor(random() * 11)
      if (operation === 0) {
        currentItems = createRandomItems()
        lazy.setItems(currentItems)
        eager.setItems(currentItems)
        forceRebuild()
      } else if (operation === 1) {
        const updates = randomUpdates(currentItems)
        lazy.beginPreview(updates)
        eager.beginPreview(updates)
        forceRebuild()
      } else if (operation === 2) {
        const updates = randomUpdates(currentItems)
        lazy.updatePreview(updates)
        eager.updatePreview(updates)
        forceRebuild()
      } else if (operation === 3) {
        lazy.endPreview()
        eager.endPreview()
        forceRebuild()
      } else if (operation === 4) {
        const viewport = { x: random() * 400 - 200, y: random() * 400 - 200, scale: random() * 3 }
        lazy.setViewport(viewport)
        eager.setViewport(viewport)
      } else if (operation === 5 && random() < 0.1) {
        currentItems = []
        lazy.dispose()
        eager.dispose()
      } else {
        const includeHidden = random() < 0.3
        const coordinateSpace = random() < 0.5 ? 'canvas' : 'screen'
        const point = { x: random() * 1200 - 300, y: random() * 900 - 300 }
        const bounds = randomBounds()
        const stageSize = { width: random() * 800, height: random() * 600 }
        const query = Math.floor(random() * 6)
        const preserveOrder = random() < 0.5
        const run = (runtime: ReturnType<typeof createProjectCanvasRuntime>) =>
          query === 0
            ? runtime.hitTest(point, { includeHidden, coordinateSpace, screenRadiusPx: 4 })
            : query === 1
              ? runtime.marqueeSelect(bounds, { includeHidden, coordinateSpace })
              : query === 2
                ? runtime.queryItems(bounds, { includeHidden, coordinateSpace })
                : query === 3
                  ? runtime.getVisibleItems({
                      stageSize,
                      overscanPx: 32,
                      includeHidden,
                      preserveOrder
                    })
                  : query === 4
                    ? runtime.getMetrics()
                    : runtime.createSnapshot({ selectedIds: ['item-1'], stageSize })
        expect(run(lazy)).toEqual(run(eager))
        comparisons += 1
      }
    }

    expect(comparisons).toBeGreaterThan(200)
  })
})
