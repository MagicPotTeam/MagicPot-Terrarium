import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type SetStateAction
} from 'react'

import { CANVAS_OCR_HOVER_EVENT, type CanvasOcrHoverDetail } from './ocrCanvasUtils'
import {
  CANVAS_HISTORY_LIMIT,
  createCanvasHistorySnapshot,
  restoreCanvasHistorySnapshot
} from './canvasHistory'
import {
  buildCanvasHistorySteps,
  deriveCanvasHistoryEditKind,
  type CanvasHistoryStepInput,
  type CanvasHistoryStepMeta,
  type CanvasSetItemsWithHistory
} from './canvasHistorySteps'
import type { AnnotationShape, CanvasGroup, CanvasGroupBranch, CanvasItem } from './types'
import type { InlineTextEditState } from './ProjectCanvasPageInlineTextEditor'
import type { CanvasTool } from './projectCanvasPageShared'

type CanvasItemsUpdate = SetStateAction<CanvasItem[]>

/**
 * history holds the undo snapshots, oldest first; future holds the redo
 * snapshots, nearest first. historyMeta and futureMeta run parallel to them:
 * historyMeta[i] names the edit that led from history[i] to the next state,
 * futureMeta[j] the edit that leads to future[j]. They move with their
 * snapshots on undo, redo and jump.
 */
type RuntimeItemsState = {
  items: CanvasItem[]
  history: CanvasItem[][]
  historyMeta: CanvasHistoryStepMeta[]
  future: CanvasItem[][]
  futureMeta: CanvasHistoryStepMeta[]
  historyRevision: number
  /** The step limit has dropped the oldest state: history[0] is no longer the board as opened. */
  historyTruncated: boolean
}

/**
 * Maps one item to itself or to an attested copy. Used for facts about an
 * item's bytes (a crop source record, a legacy-crop marker): they are not
 * edits, so they apply to the present items and to every undo/redo snapshot
 * alike, and leave the history and its step names alone. The mapper must
 * return the same object for every item it does not change.
 */
export type CanvasItemAttestation = (item: CanvasItem) => CanvasItem

type RuntimeItemsAction =
  | { type: 'set'; updater: CanvasItemsUpdate }
  | { type: 'load'; updater: CanvasItemsUpdate }
  | { type: 'attest'; mapItem: CanvasItemAttestation }
  | { type: 'edit'; updater: CanvasItemsUpdate; meta?: CanvasHistoryStepInput; at: number }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'jump'; target: number }

function resolveCanvasItemsUpdate(
  updater: CanvasItemsUpdate,
  previous: CanvasItem[]
): CanvasItem[] {
  return typeof updater === 'function' ? updater(previous) : updater
}

/**
 * A crop source record is a fact about the bytes of one source. An edit or set
 * that gives an item another src while carrying its record over drops the
 * record (and with it the crop's registry identity): the new source is proven
 * again by a confirm, never by the old source's record. Returns next itself
 * when nothing changes. Cheap: unchanged items are skipped by identity.
 */
export function dropCarriedCropSources(previous: CanvasItem[], next: CanvasItem[]): CanvasItem[] {
  if (next === previous) return next
  let previousById: Map<string, CanvasItem> | null = null
  let result: CanvasItem[] | null = null
  for (let index = 0; index < next.length; index += 1) {
    const item = next[index]
    if (item === previous[index] || item.type !== 'image' || item.cropSource === undefined) continue
    let before: CanvasItem | undefined = previous[index]
    if (before?.id !== item.id) {
      previousById ??= new Map(previous.map((candidate) => [candidate.id, candidate]))
      before = previousById.get(item.id)
    }
    if (
      before?.type !== 'image' ||
      before.src === item.src ||
      before.cropSource !== item.cropSource
    ) {
      continue
    }
    const { cropSource: _carried, ...withoutRecord } = item
    result ??= next.slice()
    result[index] = withoutRecord
  }
  return result ?? next
}

function attestCanvasItemList(list: CanvasItem[], mapItem: CanvasItemAttestation): CanvasItem[] {
  let changed = false
  const next = list.map((item) => {
    const mapped = mapItem(item)
    if (mapped !== item) changed = true
    return mapped
  })
  return changed ? next : list
}

function attestCanvasItemLists(
  lists: CanvasItem[][],
  mapItem: CanvasItemAttestation
): CanvasItem[][] {
  let changed = false
  const next = lists.map((list) => {
    const mapped = attestCanvasItemList(list, mapItem)
    if (mapped !== list) changed = true
    return mapped
  })
  return changed ? next : lists
}

/**
 * Moves the canvas to the state of History panel row target: row 0 is
 * history[0], row history.length is the present, later rows are the redo
 * states. Same result as repeated undo or redo, in one step. An out-of-range
 * target, or the current row, leaves the state alone.
 */
function jumpRuntimeItemsState(state: RuntimeItemsState, target: number): RuntimeItemsState {
  const current = state.history.length
  if (
    !Number.isInteger(target) ||
    target < 0 ||
    target > current + state.future.length ||
    target === current
  ) {
    return state
  }

  if (target < current) {
    // The present and the undo states after target go to the front of the redo stack.
    const undone = [...state.history.slice(target + 1), createCanvasHistorySnapshot(state.items)]
    return {
      ...state,
      items: restoreCanvasHistorySnapshot(state.history[target], state.items),
      history: state.history.slice(0, target),
      historyMeta: state.historyMeta.slice(0, target),
      future: [...undone, ...state.future].slice(0, CANVAS_HISTORY_LIMIT),
      futureMeta: [...state.historyMeta.slice(target), ...state.futureMeta].slice(
        0,
        CANVAS_HISTORY_LIMIT
      ),
      historyRevision: state.historyRevision + 1
    }
  }

  // The present and the redo states before target go to the end of the undo stack.
  const steps = target - current
  const redone = [createCanvasHistorySnapshot(state.items), ...state.future.slice(0, steps - 1)]
  const history = [...state.history, ...redone]
  const overflow = Math.max(0, history.length - CANVAS_HISTORY_LIMIT)
  return {
    ...state,
    items: restoreCanvasHistorySnapshot(state.future[steps - 1], state.items),
    history: history.slice(overflow),
    historyMeta: [...state.historyMeta, ...state.futureMeta.slice(0, steps)].slice(overflow),
    future: state.future.slice(steps),
    futureMeta: state.futureMeta.slice(steps),
    historyRevision: state.historyRevision + 1,
    historyTruncated: state.historyTruncated || overflow > 0
  }
}

function reduceRuntimeItemsState(
  state: RuntimeItemsState,
  action: RuntimeItemsAction
): RuntimeItemsState {
  if (action.type === 'attest') {
    // Present, undo and redo alike: an undo never brings back a state that
    // lacks a fact already proven about the same bytes and crop.
    const items = attestCanvasItemList(state.items, action.mapItem)
    const history = attestCanvasItemLists(state.history, action.mapItem)
    const future = attestCanvasItemLists(state.future, action.mapItem)
    if (items === state.items && history === state.history && future === state.future) {
      return state
    }
    return { ...state, items, history, future }
  }

  if (action.type === 'set') {
    const items = dropCarriedCropSources(
      state.items,
      resolveCanvasItemsUpdate(action.updater, state.items)
    )
    return items === state.items ? state : { ...state, items }
  }

  if (action.type === 'load') {
    // The board as opened is the first History row ('Opened'): steps recorded
    // while it loaded (their snapshots lack the stored items) are dropped.
    const items = dropCarriedCropSources(
      state.items,
      resolveCanvasItemsUpdate(action.updater, state.items)
    )
    if (
      items === state.items &&
      state.history.length === 0 &&
      state.future.length === 0 &&
      !state.historyTruncated
    ) {
      return state
    }
    return {
      items,
      history: [],
      historyMeta: [],
      future: [],
      futureMeta: [],
      historyRevision: state.historyRevision + 1,
      historyTruncated: false
    }
  }

  if (action.type === 'edit') {
    const items = dropCarriedCropSources(
      state.items,
      resolveCanvasItemsUpdate(action.updater, state.items)
    )
    // Pure identity updaters reject the whole edit: no snapshot, no step and no redo loss.
    if (items === state.items) return state
    const meta: CanvasHistoryStepMeta = {
      kind: action.meta?.kind ?? deriveCanvasHistoryEditKind(state.items, items),
      ...(action.meta?.label ? { label: action.meta.label } : {}),
      at: action.at
    }
    // A new step drops the undone ones, as in any undo history.
    return {
      items,
      history: [
        ...state.history.slice(-CANVAS_HISTORY_LIMIT + 1),
        createCanvasHistorySnapshot(state.items)
      ],
      historyMeta: [...state.historyMeta.slice(-CANVAS_HISTORY_LIMIT + 1), meta],
      future: [],
      futureMeta: [],
      historyRevision: state.historyRevision + 1,
      historyTruncated: state.historyTruncated || state.history.length >= CANVAS_HISTORY_LIMIT
    }
  }

  if (action.type === 'undo') {
    return jumpRuntimeItemsState(state, state.history.length - 1)
  }

  if (action.type === 'redo') {
    return jumpRuntimeItemsState(state, state.history.length + 1)
  }

  return jumpRuntimeItemsState(state, action.target)
}

type CanvasDrawingState = {
  shape: AnnotationShape
  startX: number
  startY: number
  x: number
  y: number
  w: number
  h: number
  endX?: number
  endY?: number
  points?: number[]
} | null

function areSelectedIdsEqual(current: Set<string>, next: Set<string>) {
  if (current === next) return true
  if (current.size !== next.size) return false

  const currentIterator = current.values()
  const nextIterator = next.values()
  while (true) {
    const currentStep = currentIterator.next()
    const nextStep = nextIterator.next()
    if (currentStep.done || nextStep.done) {
      return currentStep.done === nextStep.done
    }
    if (currentStep.value !== nextStep.value) {
      return false
    }
  }
}

export function useProjectCanvasPageRuntimeState() {
  const [itemsState, dispatchItems] = useReducer(reduceRuntimeItemsState, {
    items: [],
    history: [],
    historyMeta: [],
    future: [],
    futureMeta: [],
    historyRevision: 0,
    historyTruncated: false
  })
  const { items, history, historyMeta, future, futureMeta, historyRevision, historyTruncated } =
    itemsState
  // One array per step change, not per render or attestation: the top toolbar is memoised on it.
  const historySteps = useMemo(
    () => buildCanvasHistorySteps(historyMeta, futureMeta, historyTruncated),
    [historyMeta, futureMeta, historyTruncated]
  )
  const historyCount = history.length
  const [groups, setGroups] = useState<CanvasGroup[]>([])
  const [groupBranches, setGroupBranches] = useState<CanvasGroupBranch[]>([])
  const [selectedIds, setSelectedIdsState] = useState<Set<string>>(new Set())
  const selectedIdsRef = useRef(selectedIds)
  const setSelectedIds = useCallback(
    (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
      const next =
        typeof updater === 'function'
          ? (updater as (prev: Set<string>) => Set<string>)(selectedIdsRef.current)
          : updater
      if (areSelectedIdsEqual(selectedIdsRef.current, next)) return

      selectedIdsRef.current = next
      setSelectedIdsState(next)
    },
    []
  )

  const lastClickedIdRef = useRef<string | null>(null)
  const [tool, setTool] = useState<CanvasTool>('select')

  const [stagePos, setStagePos] = useState({ x: 0, y: 0 })
  const [stageScale, setStageScale] = useState(1)
  const [stageSize, setStageSize] = useState({ width: 800, height: 600 })
  const stagePosRef = useRef(stagePos)
  const stageScaleRef = useRef(stageScale)

  const [isPanning, setIsPanning] = useState(false)
  const lastPanPosRef = useRef({ x: 0, y: 0 })

  const [annoTool, setAnnoTool] = useState<AnnotationShape>('rect')
  const [drawingState, setDrawingState] = useState<CanvasDrawingState>(null)
  const [inlineTextEdit, setInlineTextEdit] = useState<InlineTextEditState | null>(null)

  const [activeOcrHover, setActiveOcrHover] = useState<CanvasOcrHoverDetail | null>(null)

  selectedIdsRef.current = selectedIds

  useEffect(() => {
    const handleOcrHover = (event: Event) => {
      const detail = (event as CustomEvent<CanvasOcrHoverDetail>).detail
      if (!detail?.bundleId) {
        setActiveOcrHover(null)
        return
      }

      setActiveOcrHover({
        bundleId: detail.bundleId,
        bboxIds: detail.bboxIds || [],
        cellIds: detail.cellIds || []
      })
    }

    window.addEventListener(CANVAS_OCR_HOVER_EVENT, handleOcrHover)
    return () => {
      window.removeEventListener(CANVAS_OCR_HOVER_EVENT, handleOcrHover)
    }
  }, [])

  useEffect(() => {
    stagePosRef.current = stagePos
  }, [stagePos])

  useEffect(() => {
    stageScaleRef.current = stageScale
  }, [stageScale])

  const setItems = useCallback((updater: CanvasItemsUpdate) => {
    dispatchItems({ type: 'set', updater })
  }, [])

  // Sets the board as loaded and starts its undo history there, in one dispatch.
  const loadItems = useCallback((updater: CanvasItemsUpdate) => {
    dispatchItems({ type: 'load', updater })
  }, [])

  // meta names the step in the History panel; without it the step is named from the change.
  const setItemsWithHistory = useCallback<CanvasSetItemsWithHistory>((updater, meta) => {
    dispatchItems({ type: 'edit', updater, meta, at: Date.now() })
  }, [])

  const attestItems = useCallback((mapItem: CanvasItemAttestation) => {
    dispatchItems({ type: 'attest', mapItem })
  }, [])

  const handleUndo = useCallback(() => {
    dispatchItems({ type: 'undo' })
    setSelectedIds(new Set())
  }, [setSelectedIds])

  const handleRedo = useCallback(() => {
    dispatchItems({ type: 'redo' })
    setSelectedIds(new Set())
  }, [setSelectedIds])

  // Index is a row of historySteps. Like repeated undo or redo: a later edit drops the rows after it.
  const jumpToHistoryStep = useCallback(
    (index: number) => {
      dispatchItems({ type: 'jump', target: index })
      setSelectedIds(new Set())
    },
    [setSelectedIds]
  )

  // Read-only view of the undo history and the redo stack for the save path:
  // assets those snapshots can still bring back must not be pruned.
  const undoRedoItemListsRef = useRef({ history, future })
  undoRedoItemListsRef.current = { history, future }
  const getUndoRedoItemLists = useCallback(
    (): CanvasItem[][] => [
      ...undoRedoItemListsRef.current.history,
      ...undoRedoItemListsRef.current.future
    ],
    []
  )

  return useMemo(
    () => ({
      activeOcrHover,
      annoTool,
      attestItems,
      drawingState,
      getUndoRedoItemLists,
      groups,
      groupBranches,
      handleRedo,
      handleUndo,
      historyRevision,
      historySteps,
      historyCount,
      inlineTextEdit,
      isPanning,
      items,
      jumpToHistoryStep,
      lastClickedIdRef,
      lastPanPosRef,
      loadItems,
      selectedIds,
      selectedIdsRef,
      setActiveOcrHover,
      setAnnoTool,
      setDrawingState,
      setGroups,
      setGroupBranches,
      setInlineTextEdit,
      setIsPanning,
      setItems,
      setItemsWithHistory,
      setSelectedIds,
      setStagePos,
      setStageScale,
      setStageSize,
      setTool,
      stagePos,
      stagePosRef,
      stageScale,
      stageScaleRef,
      stageSize,
      tool
    }),
    [
      activeOcrHover,
      annoTool,
      attestItems,
      drawingState,
      getUndoRedoItemLists,
      groups,
      groupBranches,
      handleRedo,
      handleUndo,
      historyRevision,
      historySteps,
      historyCount,
      inlineTextEdit,
      isPanning,
      items,
      jumpToHistoryStep,
      loadItems,
      setItems,
      setSelectedIds,
      setItemsWithHistory,
      selectedIds,
      stagePos,
      stageScale,
      stageSize,
      tool
    ]
  )
}
