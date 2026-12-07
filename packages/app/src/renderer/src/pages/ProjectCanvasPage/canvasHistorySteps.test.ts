import { describe, expect, it } from 'vitest'

import { buildCanvasHistorySteps, deriveCanvasHistoryEditKind } from './canvasHistorySteps'
import type {
  AnnotationShape,
  CanvasAnnotationItem,
  CanvasImageItem,
  CanvasItem,
  CanvasTextItem
} from './types'

const base = {
  x: 0,
  y: 0,
  width: 100,
  height: 80,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  zIndex: 0,
  locked: false
}
const image = (id: string, overrides: Partial<CanvasImageItem> = {}): CanvasImageItem => ({
  ...base,
  id,
  type: 'image',
  src: `local-media:///C:/${id}.png`,
  ...overrides
})
const text = (id: string, overrides: Partial<CanvasTextItem> = {}): CanvasTextItem => ({
  ...base,
  id,
  type: 'text',
  text: id,
  fontSize: 16,
  fontFamily: 'sans-serif',
  fill: '#fff',
  ...overrides
})
const shape = (
  id: string,
  kind: AnnotationShape,
  overrides: Partial<CanvasAnnotationItem> = {}
): CanvasAnnotationItem => ({
  ...base,
  id,
  type: 'annotation',
  shape: kind,
  stroke: '#f00',
  fillOpacity: 0,
  strokeWidth: 2,
  label: '',
  ...overrides
})
const derive = (before: CanvasItem[], after: CanvasItem[]) =>
  deriveCanvasHistoryEditKind(before, after)

describe('deriveCanvasHistoryEditKind', () => {
  it('names an add by the type of the added items', () => {
    const existing = image('existing')
    expect(derive([existing], [existing, image('new')])).toBe('add-image')
    expect(derive([], [text('t')])).toBe('add-text')
    expect(derive([], [shape('n', 'text-anno')])).toBe('add-text')
    expect(derive([], [shape('b', 'freedraw', { points: [0, 0, 4, 4] })])).toBe('add-brush')
    expect(derive([], [shape('r', 'rect')])).toBe('add-shape')
    expect(derive([], [shape('e', 'ellipse'), shape('d', 'rhombus')])).toBe('add-shape')
    expect(derive([], [shape('a', 'arrow', { endX: 50, endY: 0 })])).toBe('add-arrow')
    expect(derive([], [shape('l', 'line', { endX: 50, endY: 0 })])).toBe('add-line')
    // Different kinds in one step: a generic add.
    expect(derive([], [image('i'), text('t')])).toBe('add')
  })

  it('names a removal as a delete, or a clear when nothing is left', () => {
    const items = [image('a'), image('b')]
    expect(derive(items, [items[0]])).toBe('delete')
    expect(derive(items, [])).toBe('clear')
    // Adding and removing in one step is an edit.
    expect(derive(items, [items[0], image('c')])).toBe('edit')
  })

  it('tells a move from a free transform', () => {
    const item = image('a')
    expect(derive([item], [{ ...item, x: 10, y: 5 }])).toBe('move')
    expect(derive([item], [{ ...item, width: 200, height: 160 }])).toBe('transform')
    expect(derive([item], [{ ...item, rotation: 45 }])).toBe('transform')
    expect(derive([item], [{ ...item, x: 10, scaleX: -1 }])).toBe('transform')
    // Several items moved together are still a move.
    const other = text('b')
    expect(
      derive(
        [item, other],
        [
          { ...item, x: 3 },
          { ...other, y: 3 }
        ]
      )
    ).toBe('move')
  })

  it('treats an arrow end point or brush points shifted with the item as part of a move', () => {
    const arrow = shape('a', 'arrow', { endX: 50, endY: 10 })
    const brush = shape('b', 'freedraw', { points: [0, 0, 10, 20] })
    expect(
      derive(
        [arrow, brush],
        [
          { ...arrow, x: 5, y: 6, endX: 55, endY: 16 },
          { ...brush, x: 5, y: 6, points: [5, 6, 15, 26] }
        ]
      )
    ).toBe('move')
    expect(derive([arrow], [{ ...arrow, endX: 80 }])).toBe('transform')
  })

  it('names crop, stacking order and style changes', () => {
    const item = image('a')
    expect(derive([item], [{ ...item, crop: { x: 1, y: 2, width: 50, height: 40 } }])).toBe('crop')
    // A crop that also resizes the item is still a crop.
    expect(
      derive([item], [{ ...item, width: 50, crop: { x: 1, y: 2, width: 50, height: 40 } }])
    ).toBe('crop')
    expect(derive([item], [{ ...item, zIndex: 9 }])).toBe('order')
    const second = image('b')
    expect(derive([item, second], [second, item])).toBe('order')
    const rect = shape('r', 'rect')
    expect(derive([rect], [{ ...rect, stroke: '#0f0' }])).toBe('style')
    expect(derive([rect], [{ ...rect, strokeWidth: 8 }])).toBe('style')
    const label = text('t')
    expect(derive([label], [{ ...label, fontWeight: 'bold' }])).toBe('style')
    expect(derive([label], [{ ...label, fontSize: 24 }])).toBe('style')
    // A text resize rescales the font with the box: a free transform.
    expect(derive([label], [{ ...label, width: 200, fontSize: 32 }])).toBe('transform')
  })

  it('falls back to a generic edit', () => {
    const label = text('t')
    expect(derive([label], [{ ...label, text: 'changed' }])).toBe('edit')
    expect(derive([label], [{ ...label, x: 4, text: 'changed' }])).toBe('edit')
    expect(derive([label], [{ ...label, x: 4, fill: '#000' }])).toBe('edit')
    // A fresh copy with the same values changed nothing nameable.
    expect(derive([label], [{ ...label }])).toBe('edit')
  })

  it('ignores runtime refs and attested facts, and compares crop rectangles by value', () => {
    const item = image('a')
    const decoded = document.createElement('img')
    expect(derive([item], [{ ...item, x: 9, image: decoded }])).toBe('move')
    const record = {
      version: 1 as const,
      origin: 'confirm' as const,
      width: 400,
      height: 300,
      sizeBytes: 5000,
      sha256: 'cd'.repeat(32)
    }
    expect(derive([item], [{ ...item, x: 9, cropSource: record }])).toBe('move')
    const crop = { x: 0, y: 0, width: 10, height: 10 }
    expect(derive([{ ...item, crop }], [{ ...item, x: 9, crop: { ...crop } }])).toBe('move')
  })
})

describe('buildCanvasHistorySteps', () => {
  const meta = (kind: 'move' | 'crop' | 'ai', at: number, label?: string) => ({
    kind,
    at,
    ...(label ? { label } : {})
  })

  it('lists the opened board, the done steps and the undone steps in order', () => {
    const steps = buildCanvasHistorySteps(
      [meta('move', 1), meta('ai', 2, 'Upscale')],
      [meta('crop', 3)],
      false
    )
    expect(steps).toEqual([
      { index: 0, kind: 'open', state: 'past' },
      { index: 1, kind: 'move', at: 1, state: 'past' },
      { index: 2, kind: 'ai', label: 'Upscale', at: 2, state: 'current' },
      { index: 3, kind: 'crop', at: 3, state: 'future' }
    ])
  })

  it('marks row 0 current when every step is undone, and as earlier steps once dropped', () => {
    expect(buildCanvasHistorySteps([], [meta('move', 1)], false).map((step) => step.state)).toEqual(
      ['current', 'future']
    )
    expect(buildCanvasHistorySteps([meta('move', 1)], [], true)[0]).toEqual({
      index: 0,
      kind: 'earlier',
      state: 'past'
    })
  })
})
