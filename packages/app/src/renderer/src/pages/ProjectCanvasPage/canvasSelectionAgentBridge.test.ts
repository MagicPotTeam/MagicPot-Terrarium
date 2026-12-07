import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The bridge keeps module-level counts; every test gets a fresh module so nothing leaks between them.
type Bridge = typeof import('./canvasSelectionAgentBridge')
let bridge: Bridge

const SUMMARY_EVENT = 'canvas:selection-summary'
const SEND_EVENT = 'canvas:request-send-selection-to-agent'

const listen = (type: string) => {
  const details: unknown[] = []
  const listener = (event: Event) => details.push((event as CustomEvent).detail)
  window.addEventListener(type, listener)
  return { details, stop: () => window.removeEventListener(type, listener) }
}

describe('canvasSelectionAgentBridge', () => {
  let summary: ReturnType<typeof listen>
  let send: ReturnType<typeof listen>

  beforeEach(async () => {
    vi.resetModules()
    bridge = await import('./canvasSelectionAgentBridge')
    summary = listen(SUMMARY_EVENT)
    send = listen(SEND_EVENT)
  })

  afterEach(() => {
    summary.stop()
    send.stop()
  })

  it('reads 0 for a canvas that never published a selection', () => {
    expect(bridge.readCanvasSelectionCount('canvas-unknown')).toBe(0)
    expect(summary.details).toEqual([])
  })

  it('publishes a count, stores it per canvas and announces it once with a primitive detail', () => {
    bridge.publishCanvasSelectionCount('canvas-a', 3)

    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(3)
    expect(summary.details).toEqual([{ canvasId: 'canvas-a', count: 3 }])
    const detail = summary.details[0] as Record<string, unknown>
    expect(Object.keys(detail).sort()).toEqual(['canvasId', 'count'])
    expect(typeof detail.canvasId).toBe('string')
    expect(typeof detail.count).toBe('number')
  })

  it('does not dispatch again when the published count did not change', () => {
    bridge.publishCanvasSelectionCount('canvas-a', 3)
    bridge.publishCanvasSelectionCount('canvas-a', 3)
    bridge.publishCanvasSelectionCount('canvas-a', 3)
    expect(summary.details).toHaveLength(1)

    bridge.publishCanvasSelectionCount('canvas-a', 4)
    expect(summary.details).toEqual([
      { canvasId: 'canvas-a', count: 3 },
      { canvasId: 'canvas-a', count: 4 }
    ])
    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(4)
  })

  it('keeps canvases independent of one another', () => {
    bridge.publishCanvasSelectionCount('canvas-a', 2)
    bridge.publishCanvasSelectionCount('canvas-b', 5)

    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(2)
    expect(bridge.readCanvasSelectionCount('canvas-b')).toBe(5)
    // The same count on another canvas is a change for that canvas.
    bridge.publishCanvasSelectionCount('canvas-b', 2)
    expect(summary.details).toEqual([
      { canvasId: 'canvas-a', count: 2 },
      { canvasId: 'canvas-b', count: 5 },
      { canvasId: 'canvas-b', count: 2 }
    ])
  })

  it('clears a canvas on 0 and announces the clear exactly once', () => {
    bridge.publishCanvasSelectionCount('canvas-a', 3)
    bridge.publishCanvasSelectionCount('canvas-a', 0)

    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(0)
    expect(summary.details).toEqual([
      { canvasId: 'canvas-a', count: 3 },
      { canvasId: 'canvas-a', count: 0 }
    ])

    // Already cleared: 0 again (an unmount cleanup after a deselect) is not a change.
    bridge.publishCanvasSelectionCount('canvas-a', 0)
    expect(summary.details).toHaveLength(2)
  })

  it('treats a negative count as a clear and never announces a negative number', () => {
    bridge.publishCanvasSelectionCount('canvas-a', 2)
    bridge.publishCanvasSelectionCount('canvas-a', -4)

    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(0)
    expect(summary.details).toEqual([
      { canvasId: 'canvas-a', count: 2 },
      { canvasId: 'canvas-a', count: 0 }
    ])

    // A negative count for a canvas that has nothing stored is not a change either.
    bridge.publishCanvasSelectionCount('canvas-never', -1)
    bridge.publishCanvasSelectionCount('canvas-never', 0)
    expect(summary.details).toHaveLength(2)
    expect(bridge.readCanvasSelectionCount('canvas-never')).toBe(0)
  })

  it('republishes a count after a clear', () => {
    bridge.publishCanvasSelectionCount('canvas-a', 1)
    bridge.publishCanvasSelectionCount('canvas-a', 0)
    bridge.publishCanvasSelectionCount('canvas-a', 1)
    expect(summary.details).toEqual([
      { canvasId: 'canvas-a', count: 1 },
      { canvasId: 'canvas-a', count: 0 },
      { canvasId: 'canvas-a', count: 1 }
    ])
    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(1)
  })

  it('requests the canvas to send its selection with exactly { canvasId, targetScope }', () => {
    bridge.requestSendCanvasSelectionToAgent('canvas-a', 'canvas-a.pane')

    expect(send.details).toEqual([{ canvasId: 'canvas-a', targetScope: 'canvas-a.pane' }])
    expect(Object.keys(send.details[0] as object).sort()).toEqual(['canvasId', 'targetScope'])
    // A request is not a selection change.
    expect(summary.details).toEqual([])
    expect(bridge.readCanvasSelectionCount('canvas-a')).toBe(0)
  })

  it('dispatches every request, also the same one twice (each click is a new request)', () => {
    bridge.requestSendCanvasSelectionToAgent('canvas-a', 'scope-1')
    bridge.requestSendCanvasSelectionToAgent('canvas-a', 'scope-1')
    expect(send.details).toHaveLength(2)
  })

  it('dispatches CustomEvents on window', () => {
    const seen: Event[] = []
    const capture = (event: Event) => seen.push(event)
    window.addEventListener(SUMMARY_EVENT, capture)
    window.addEventListener(SEND_EVENT, capture)
    try {
      bridge.publishCanvasSelectionCount('canvas-a', 1)
      bridge.requestSendCanvasSelectionToAgent('canvas-a', 'scope')
    } finally {
      window.removeEventListener(SUMMARY_EVENT, capture)
      window.removeEventListener(SEND_EVENT, capture)
    }
    expect(seen.map((event) => event.type)).toEqual([SUMMARY_EVENT, SEND_EVENT])
    for (const event of seen) expect(event).toBeInstanceOf(CustomEvent)
  })

  it('exports the three bridge functions', () => {
    expect(typeof bridge.publishCanvasSelectionCount).toBe('function')
    expect(typeof bridge.readCanvasSelectionCount).toBe('function')
    expect(typeof bridge.requestSendCanvasSelectionToAgent).toBe('function')
  })

  it('stores only primitive counts: no canvas items, blobs or URLs are retained', () => {
    // Comments may explain the rule; only code is checked.
    const source = readFileSync(resolve(__dirname, 'canvasSelectionAgentBridge.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(source).toMatch(/new Map<string,\s*number>\(\)/)
    expect(source).not.toMatch(/\bCanvasItem\b/)
    expect(source).not.toMatch(/\bBlob\b/)
    expect(source).not.toMatch(/createObjectURL/)
    expect(source).not.toMatch(/HTMLImageElement|ImageBitmap/)
  })
})
