import React from 'react'

import type { CanvasDrawingDraftStore } from './canvasDrawingDraftStore'
import { ProjectCanvasPageSceneOverlay } from './ProjectCanvasPageSceneDecorations'

type SceneOverlayProps = React.ComponentProps<typeof ProjectCanvasPageSceneOverlay>

const subscribeToNoDraft = () => () => {}
const getNoDraft = () => null

/**
 * The scene overlay, with the drawing preview following the live draft. Only this re-renders on a
 * drawing pointer move. Without a live draft it shows the drawingState prop.
 */
export default function ProjectCanvasPageLiveSceneOverlay({
  drawingDraftStore,
  drawingState,
  ...overlayProps
}: SceneOverlayProps & { drawingDraftStore?: CanvasDrawingDraftStore | null }) {
  const liveDraft = React.useSyncExternalStore(
    drawingDraftStore?.subscribe ?? subscribeToNoDraft,
    drawingDraftStore?.get ?? getNoDraft
  )

  return (
    <ProjectCanvasPageSceneOverlay {...overlayProps} drawingState={liveDraft ?? drawingState} />
  )
}
