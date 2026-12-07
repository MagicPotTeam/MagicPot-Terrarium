import type { AnnotationShape } from './types'

/** The annotation being drawn, as the pointer last moved it. */
export type CanvasDrawingDraft = {
  shape: AnnotationShape
  startX: number
  startY: number
  x: number
  y: number
  w: number
  h: number
  endX?: number
  endY?: number
  /** Freehand points, x and y interleaved. The store owns the array while the stroke lasts. */
  points?: number[]
}

/**
 * Holds the in-progress annotation outside React state. Pointer moves update it here and only the
 * drawing preview subscribes, so a stroke does not re-render the page, the shell and the stage on
 * every move. Page state still marks the start and the end of a drawing.
 */
export type CanvasDrawingDraftStore = {
  get: () => CanvasDrawingDraft | null
  set: (draft: CanvasDrawingDraft | null) => void
  subscribe: (listener: () => void) => () => void
}

export function createCanvasDrawingDraftStore(): CanvasDrawingDraftStore {
  let current: CanvasDrawingDraft | null = null
  const listeners = new Set<() => void>()

  return {
    get: () => current,
    set: (draft) => {
      if (draft === current) {
        return
      }
      current = draft
      for (const listener of [...listeners]) {
        listener()
      }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
