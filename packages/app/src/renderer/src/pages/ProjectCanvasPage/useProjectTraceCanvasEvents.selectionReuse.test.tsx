import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useProjectTraceCanvasEvents } from './useProjectTraceCanvasEvents'
import type { CanvasItem } from './types'

const metricsSpy = vi.hoisted(() => ({ buildCalls: 0 }))

vi.mock('./projectTraceCanvasMetrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./projectTraceCanvasMetrics')>()
  return {
    ...actual,
    buildProjectTraceCanvasItemMetrics: (
      ...args: Parameters<typeof actual.buildProjectTraceCanvasItemMetrics>
    ) => {
      metricsSpy.buildCalls += 1
      return actual.buildProjectTraceCanvasItemMetrics(...args)
    }
  }
})

type HookProps = Parameters<typeof useProjectTraceCanvasEvents>[0]

function createItem(id: string, overrides: Record<string, unknown> = {}): CanvasItem {
  return {
    id,
    type: 'text',
    x: 10,
    y: 20,
    width: 100,
    height: 40,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false,
    text: 'Label',
    fontSize: 16,
    fontFamily: 'system-ui',
    fill: '#fff',
    ...overrides
  } as CanvasItem
}

function renderTrace(props: Omit<HookProps, 'emitRuntimeEvent'>) {
  const emitRuntimeEvent = vi.fn()
  const view = renderHook((nextProps: HookProps) => useProjectTraceCanvasEvents(nextProps), {
    initialProps: { ...props, emitRuntimeEvent }
  })
  return {
    emitRuntimeEvent,
    update: (next: Omit<HookProps, 'emitRuntimeEvent'>) =>
      view.rerender({ ...next, emitRuntimeEvent })
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  metricsSpy.buildCalls = 0
})

describe('useProjectTraceCanvasEvents selection-only reuse', () => {
  it('does not rebuild item metrics when only the selection changes', () => {
    vi.useFakeTimers()
    const items = [createItem('a'), createItem('b', { x: 200 })]
    const base = {
      canvasId: 'canvas-1',
      projectName: 'Project',
      items,
      selectedIds: new Set<string>(),
      isChineseUi: false,
      debounceMs: 20
    }
    const { emitRuntimeEvent, update } = renderTrace(base)
    emitRuntimeEvent.mockClear()
    const buildsAfterMount = metricsSpy.buildCalls

    update({ ...base, selectedIds: new Set(['a']) })
    update({ ...base, selectedIds: new Set(['b']) })
    update({ ...base, selectedIds: new Set(['a', 'b']) })
    vi.advanceTimersByTime(20)

    expect(metricsSpy.buildCalls).toBe(buildsAfterMount)
    expect(emitRuntimeEvent).toHaveBeenCalledOnce()
    expect(emitRuntimeEvent).toHaveBeenCalledWith({
      projectId: 'canvas-1',
      projectName: 'Project',
      scope: 'canvas',
      action: 'canvas_selection_changed',
      status: 'success',
      safeSummary:
        'Selection changed to 2 item(s) Canvas has 2 item(s), 2 selected. Item types: text:2.',
      entityType: 'canvas_item',
      entityCount: 2,
      outputKinds: ['text'],
      affectedItemCount: 2,
      createdItemCount: 0,
      canvasMutation: false,
      riskSignals: []
    })
  })

  it('emits exactly what a fresh item array emits on random edit and selection sequences', () => {
    vi.useFakeTimers()
    let seed = 7
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const randomItem = (id: string) =>
      createItem(id, {
        type: random() < 0.3 ? 'image' : random() < 0.5 ? 'annotation' : 'text',
        x: random() < 0.05 ? Number.NaN : Math.round(random() * 400),
        y: Math.round(random() * 400),
        width: Math.round(random() * 200),
        rotation: random() < 0.2 ? 45 : 0,
        zIndex: Math.floor(random() * 4),
        text: random() < 0.5 ? 'one' : 'two'
      })
    // Copying every item forces the full comparison path on every render, as before the reuse.
    const copyItems = (items: CanvasItem[]) => items.map((item) => ({ ...item }))

    for (let run = 0; run < 12; run += 1) {
      let items = Array.from({ length: Math.floor(random() * 6) }, (_, index) =>
        randomItem(`item-${index}`)
      )
      let selectedIds = new Set<string>()
      const props = () => ({
        canvasId: `canvas-${run}`,
        projectName: 'Project',
        selectedIds,
        isChineseUi: false,
        debounceMs: 20
      })
      const reused = renderTrace({ ...props(), items })
      const fresh = renderTrace({ ...props(), items: copyItems(items) })

      for (let step = 0; step < 40; step += 1) {
        const operation = random()
        if (operation < 0.45) {
          selectedIds = new Set(items.filter(() => random() < 0.4).map((item) => item.id))
        } else if (operation < 0.6) {
          items = [...items, randomItem(`item-${items.length + step}`)]
        } else if (operation < 0.7 && items.length > 0) {
          items = items.slice(1)
        } else if (operation < 0.85 && items.length > 0) {
          const index = Math.floor(random() * items.length)
          items = items.map((item, itemIndex) =>
            itemIndex === index ? ({ ...item, x: Math.round(random() * 400) } as CanvasItem) : item
          )
        } else if (operation < 0.9) {
          // Same array, unchanged state: a plain rerender.
        } else {
          vi.advanceTimersByTime(25)
        }
        reused.update({ ...props(), items })
        fresh.update({ ...props(), items: copyItems(items) })
        if (random() < 0.3) vi.advanceTimersByTime(random() < 0.5 ? 5 : 25)
      }
      vi.advanceTimersByTime(100)

      expect(reused.emitRuntimeEvent.mock.calls).toEqual(fresh.emitRuntimeEvent.mock.calls)
      expect(reused.emitRuntimeEvent.mock.calls.length).toBeGreaterThan(1)
      cleanup()
    }
  })
})
