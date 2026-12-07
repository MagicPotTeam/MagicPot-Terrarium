/** What the canvas page's work area shows: the free canvas itself or the ComfyUI web page. */
export type CanvasWorkspaceView = 'canvas' | 'comfyui'

export function normalizeCanvasWorkspaceView(value: unknown): CanvasWorkspaceView {
  return value === 'comfyui' ? 'comfyui' : 'canvas'
}

/** Sent by the canvas toolbar while the ComfyUI view is showing: reload the page. */
export const CANVAS_COMFYUI_RELOAD_EVENT = 'magicpot:canvas-comfyui-reload'
/** Sent by the canvas toolbar while the ComfyUI view is showing: open it in the browser. */
export const CANVAS_COMFYUI_OPEN_EXTERNAL_EVENT = 'magicpot:canvas-comfyui-open-external'

// The canvas keeps its window-level key and paste listeners while ComfyUI covers it, so they ask
// this before acting: a key pressed on the ComfyUI toolbar or placeholder never edits the canvas.
let comfyViewActive = false

export function setCanvasComfyViewActive(active: boolean) {
  comfyViewActive = active
}

export function isCanvasComfyViewActive() {
  return comfyViewActive
}
