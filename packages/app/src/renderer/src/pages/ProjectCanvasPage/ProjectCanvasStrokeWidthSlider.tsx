import React from 'react'
import Slider from '@mui/material/Slider'
import type { SxProps, Theme } from '@mui/material/styles'
import type { CanvasItem } from './types'

type CanvasItemsUpdate = (updater: (prev: CanvasItem[]) => CanvasItem[]) => void

type ProjectCanvasStrokeWidthSliderProps = {
  value: number
  min: number
  max: number
  items: CanvasItem[]
  selectedIds: ReadonlySet<string>
  setAnnotationStrokeWidth: (value: number) => void
  /** Changes the items without a history step: the live preview of a drag. */
  setItems: CanvasItemsUpdate
  /** Changes the items as one history step. */
  setItemsWithHistory: CanvasItemsUpdate
  sx?: SxProps<Theme>
}

type StrokeWidthDrag = {
  /** The width of each annotation the drag changes, as it was before the drag. */
  origin: Map<string, number>
  /** The last width the drag previewed: what it records. */
  value: number
}

/** Same list when no width changes, so an unchanged width adds no step. */
const setStrokeWidths = (
  list: CanvasItem[],
  ids: ReadonlyMap<string, number>,
  widthOf: (id: string, current: number) => number
): CanvasItem[] => {
  let changed = false
  const next = list.map((item) => {
    if (item.type !== 'annotation' || !ids.has(item.id)) return item
    const strokeWidth = widthOf(item.id, item.strokeWidth)
    if (item.strokeWidth === strokeWidth) return item
    changed = true
    return { ...item, strokeWidth }
  })
  return changed ? next : list
}

/**
 * The toolbar's stroke width slider. A drag previews its width on the annotations selected when
 * it started, without a history step, and records the change as one step when it ends. A drag cut
 * short because the slider went away (the selection changed, the slider turned into the bold
 * button, or the view switched to ComfyUI) is recorded as well, so what it previewed can be undone.
 */
export default function ProjectCanvasStrokeWidthSlider({
  value,
  min,
  max,
  items,
  selectedIds,
  setAnnotationStrokeWidth,
  setItems,
  setItemsWithHistory,
  sx
}: ProjectCanvasStrokeWidthSliderProps) {
  const dragRef = React.useRef<StrokeWidthDrag | null>(null)
  const settersRef = React.useRef({ setItems, setItemsWithHistory })
  React.useLayoutEffect(() => {
    settersRef.current = { setItems, setItemsWithHistory }
  }, [setItems, setItemsWithHistory])

  const commitDrag = React.useCallback(() => {
    const drag = dragRef.current
    dragRef.current = null
    // A press that changed no width previewed nothing, so it records nothing.
    if (!drag) return
    const { origin, value: width } = drag
    const setters = settersRef.current
    // Back to the widths before the drag, so the step undoes to them.
    setters.setItems((prev) =>
      setStrokeWidths(prev, origin, (id, current) => origin.get(id) ?? current)
    )
    setters.setItemsWithHistory((prev) => setStrokeWidths(prev, origin, () => width))
  }, [])

  React.useEffect(() => commitDrag, [commitDrag])

  return (
    <Slider
      value={value}
      onChange={(_, next) => {
        const width = next as number
        setAnnotationStrokeWidth(width)
        if (!dragRef.current) {
          const origin = new Map(
            items.flatMap((item) =>
              selectedIds.has(item.id) && item.type === 'annotation'
                ? [[item.id, item.strokeWidth] as const]
                : []
            )
          )
          if (origin.size === 0) return
          dragRef.current = { origin, value: width }
        }
        const drag = dragRef.current
        drag.value = width
        setItems((prev) => setStrokeWidths(prev, drag.origin, () => width))
      }}
      onChangeCommitted={commitDrag}
      min={min}
      max={max}
      step={1}
      size="small"
      sx={sx}
    />
  )
}
