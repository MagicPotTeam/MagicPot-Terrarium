export const CANVAS_DUPLICATE_CHECK_FOCUS_EVENT = 'canvas:duplicate-check-focus-items'

export type CanvasDuplicateCheckRuntimeSnapshot = {
  canvasId: string
  projectName: string
  imageItemIds: string[]
  selectedItemIds: string[]
  selectedImageItemIds: string[]
  updatedAt: string
}

export type CanvasDuplicateCheckFocusDetail = {
  canvasId: string
  itemIds: string[]
}

export const publishCanvasDuplicateCheckRuntimeSnapshot = (
  snapshot: CanvasDuplicateCheckRuntimeSnapshot
): void => {
  window.dispatchEvent(
    new CustomEvent<CanvasDuplicateCheckRuntimeSnapshot>('canvas:duplicate-check-runtime', {
      detail: snapshot
    })
  )
}
