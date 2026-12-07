const counts = new Map<string, number>()

export const CANVAS_SELECTION_SUMMARY_EVENT = 'canvas:selection-summary'
export const CANVAS_SEND_SELECTION_EVENT = 'canvas:request-send-selection-to-agent'

export interface CanvasSelectionSummary {
  canvasId: string
  count: number
}

export interface CanvasSendSelectionRequest {
  canvasId: string
  targetScope: string
}

export function readCanvasSelectionCount(canvasId: string): number {
  return counts.get(canvasId) ?? 0
}

export function publishCanvasSelectionCount(canvasId: string, count: number): void {
  const nextCount = Math.max(0, count)
  if (readCanvasSelectionCount(canvasId) === nextCount) return

  if (nextCount > 0) counts.set(canvasId, nextCount)
  else counts.delete(canvasId)
  window.dispatchEvent(
    new CustomEvent<CanvasSelectionSummary>(CANVAS_SELECTION_SUMMARY_EVENT, {
      detail: { canvasId, count: nextCount }
    })
  )
}

export function requestSendCanvasSelectionToAgent(canvasId: string, targetScope: string): void {
  window.dispatchEvent(
    new CustomEvent<CanvasSendSelectionRequest>(CANVAS_SEND_SELECTION_EVENT, {
      detail: { canvasId, targetScope }
    })
  )
}
