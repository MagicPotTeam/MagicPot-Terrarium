import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction
} from 'react'
import i18next from 'i18next'
import type { Config } from '@shared/config/config'
import type { CanvasFigmaBinding } from '@shared/figma'
import { loadCanvasItems, saveCanvasItems } from './canvasStorage'
import {
  publishCanvasUnsavedState,
  registerCanvasSaveParticipant,
  rememberPendingCanvasSave,
  retryRetainedCanvasSaveBeforeReopen,
  waitForPendingCanvasSave
} from './canvasPendingSaves'
import {
  areCanvasPersistenceSignaturesEqual,
  buildCanvasPersistenceSignature,
  type CanvasPersistenceSignature
} from './canvasItemSerialization'
import { getCanvasImageSourceRevisionKey } from './canvasImageResourceLifecycle'
import { getExactSelectedGroupBounds, resolveCanvasFitBounds } from './canvasFitBoundsUtils'
import type { CanvasExportBounds } from './groupPlaybackUtils'
import type { CanvasGroup, CanvasGroupBranch, CanvasImageItem, CanvasItem } from './types'

type StagePosition = {
  x: number
  y: number
}

type StageSize = {
  width: number
  height: number
}

type CanvasBounds = {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

type SetItemsWithHistoryFn = (
  updater: CanvasItem[] | ((prev: CanvasItem[]) => CanvasItem[])
) => void

type HydrateCanvasImageItemFn = (item: CanvasImageItem) => Promise<CanvasImageItem | null>

type UseCanvasViewportPersistenceOptions = {
  config: Config
  canvasId: string
  documentTitle?: string
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  selectedIds: Set<string>
  figmaBinding: CanvasFigmaBinding | null
  stagePos: StagePosition
  stageScale: number
  stageSize: StageSize
  maxFitStageScale: number
  clampStageScale: (value: number, max?: number) => number
  getCanvasItemsVisualBounds: (targetItems: CanvasItem[]) => CanvasExportBounds | null
  hydrateCanvasImageItemForCanvas: HydrateCanvasImageItemFn
  nextZIndexRef: MutableRefObject<number>
  setItems: Dispatch<SetStateAction<CanvasItem[]>>
  /**
   * Applies the restored board and starts its undo history there ('Opened').
   * Without it the board is applied with setItems and the history is kept.
   */
  loadItems?: Dispatch<SetStateAction<CanvasItem[]>>
  setItemsWithHistory: SetItemsWithHistoryFn
  setGroups: Dispatch<SetStateAction<CanvasGroup[]>>
  setGroupBranches: Dispatch<SetStateAction<CanvasGroupBranch[]>>
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>
  setStagePos: Dispatch<SetStateAction<StagePosition>>
  setStageScale: Dispatch<SetStateAction<number>>
  setFigmaBinding: Dispatch<SetStateAction<CanvasFigmaBinding | null>>
  handleImportFiles: (files: File[]) => Promise<unknown>
  addModel3DToCanvas: (file: File) => Promise<unknown> | unknown
  addVideoToCanvas: (file: File) => Promise<unknown> | unknown
  suspendAutoSave?: boolean
  restoreGenerationRef?: MutableRefObject<number>
  isCanvasSceneImporting?: () => boolean
  /** Read-only: the item lists of the undo history and the redo stack. */
  getUndoRedoItemLists?: () => Iterable<readonly CanvasItem[]>
  /** Called once per board open, after the items are loaded and hydrated. */
  onCanvasItemsLoaded?: (event: CanvasItemsLoadedEvent) => void
}

/** A board's items are on the canvas: the items as stored, before hydration. */
export type CanvasItemsLoadedEvent = {
  canvasId: string
  storedItems: readonly CanvasItem[]
}

type CanvasPersistenceSnapshot = {
  canvasId: string
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  figmaBinding: CanvasFigmaBinding | null
}

const CANVAS_AUTOSAVE_DELAY_MS = import.meta.env.MODE === 'test' ? 250 : 1500
// While a pointer is down or the viewport is moving the autosave waits; it is
// re-checked at this interval and never held back longer than the maximum.
const CANVAS_AUTOSAVE_GESTURE_RECHECK_MS = 250
const CANVAS_AUTOSAVE_GESTURE_MAX_POSTPONE_MS = 10_000
const CANVAS_VIEWPORT_INTERACTION_QUIET_MS = 250

type CanvasSaveMode = 'full' | 'metadata-only' | 'metadata-first'

const CANVAS_SAVE_MODE_STRENGTH: Record<CanvasSaveMode, number> = {
  'metadata-only': 0,
  'metadata-first': 1,
  full: 2
}

function strongerCanvasSaveMode(
  left: CanvasSaveMode | null,
  right: CanvasSaveMode
): CanvasSaveMode {
  return left !== null && CANVAS_SAVE_MODE_STRENGTH[left] >= CANVAS_SAVE_MODE_STRENGTH[right]
    ? left
    : right
}

function areArrayItemsSame<T>(left: readonly T[], right: readonly T[]): boolean {
  return (
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  )
}

/**
 * The stored list with the entries added while it loaded (a paste, a drop, a
 * quick-app result) after it. Stored entries win for an id both have. Returns
 * the stored list itself when nothing was added, or the current list when it
 * already holds exactly the stored entries.
 */
function mergeEntriesAddedWhileLoading<T extends { id: string }>(
  current: T[],
  stored: T[],
  lift: (added: T[]) => T[] = (added) => added
): T[] {
  const storedIds = new Set(stored.map((entry) => entry.id))
  const added = current.filter((entry) => !storedIds.has(entry.id))
  if (added.length === 0) return areArrayItemsSame(current, stored) ? current : stored
  return [...stored, ...lift(added)]
}

function getFiniteZIndex(item: CanvasItem): number {
  return Number.isFinite(item.zIndex) ? item.zIndex : 0
}

/** Moves items added while the board loaded above the stored ones, keeping their order. */
function liftAboveStoredItems(added: CanvasItem[], storedMaxZIndex: number): CanvasItem[] {
  const lowest = Math.min(...added.map(getFiniteZIndex))
  if (lowest > storedMaxZIndex) return added
  const offset = storedMaxZIndex + 1 - lowest
  return added.map((item) => ({ ...item, zIndex: getFiniteZIndex(item) + offset }))
}

/**
 * Hydration of a stored image, applied to the item as it is now. It applies
 * only while the item still shows the stored source and has no picture yet,
 * and then copies only the picture and the facts about that source: never the
 * geometry, the crop or any other edit made while the board was hydrating.
 * Returns the item itself when nothing applies.
 */
function applyStoredImageHydration(
  item: CanvasItem,
  storedSourceKey: string,
  hydrated: CanvasImageItem
): CanvasItem {
  if (
    item.type !== 'image' ||
    item.image ||
    getCanvasImageSourceRevisionKey(item) !== storedSourceKey
  ) {
    return item
  }
  const current: CanvasImageItem = item
  const patch: Partial<CanvasImageItem> = {}
  const copy = <K extends keyof CanvasImageItem>(key: K) => {
    const value = hydrated[key]
    if (value !== undefined && !Object.is(value, current[key])) patch[key] = value
  }
  copy('image')
  copy('thumbnailSet')
  copy('src')
  copy('sizeBytes')
  copy('hasAlpha')
  copy('sourceWidth')
  copy('sourceHeight')
  return Object.keys(patch).length === 0 ? current : { ...current, ...patch }
}

export function useCanvasViewportPersistence({
  config,
  canvasId,
  documentTitle,
  items,
  groups,
  groupBranches,
  selectedIds,
  figmaBinding,
  stagePos,
  stageScale,
  stageSize,
  maxFitStageScale,
  clampStageScale,
  getCanvasItemsVisualBounds,
  hydrateCanvasImageItemForCanvas,
  nextZIndexRef,
  setItems,
  loadItems,
  setItemsWithHistory,
  setGroups,
  setGroupBranches,
  setSelectedIds,
  setStagePos,
  setStageScale,
  setFigmaBinding,
  handleImportFiles,
  addModel3DToCanvas,
  addVideoToCanvas,
  suspendAutoSave = false,
  restoreGenerationRef: sharedRestoreGenerationRef,
  isCanvasSceneImporting,
  getUndoRedoItemLists,
  onCanvasItemsLoaded
}: UseCanvasViewportPersistenceOptions) {
  const latestPersistedCanvasStateRef = useRef<CanvasPersistenceSnapshot>({
    canvasId,
    items: [],
    groups: [],
    groupBranches: [],
    figmaBinding: null
  })
  const pendingCanvasSaveTimerRef = useRef<number | null>(null)
  const hasPendingCanvasChangesRef = useRef(false)
  const canvasSaveInFlightRef = useRef<{ canvasId: string; promise: Promise<void> } | null>(null)
  const saveAgainAfterInFlightRef = useRef(false)
  // The strongest mode asked for by callers that joined the save in flight.
  const joinedCanvasSaveModeRef = useRef<CanvasSaveMode | null>(null)
  const lastCanvasSaveErrorRef = useRef<unknown>(null)
  const lastPersistedCanvasSignatureRef = useRef<CanvasPersistenceSignature | null>(null)
  const isRestoringRef = useRef(true)
  // A Clear confirmed while the stored board was restoring: the restore it waits
  // for, and the items on the canvas when it was confirmed.
  const clearAfterRestoreRef = useRef<{ generation: number; itemIds: Set<string> } | null>(null)
  const activeCanvasIdRef = useRef(canvasId)
  const localRestoreGenerationRef = useRef(0)
  const restoreGenerationRef = sharedRestoreGenerationRef ?? localRestoreGenerationRef
  const shouldClearCanvasBeforeRestoreRef = useRef(false)
  const suspendAutoSaveRef = useRef(suspendAutoSave)
  const getUndoRedoItemListsRef = useRef(getUndoRedoItemLists)
  getUndoRedoItemListsRef.current = getUndoRedoItemLists
  const onCanvasItemsLoadedRef = useRef(onCanvasItemsLoaded)
  onCanvasItemsLoadedRef.current = onCanvasItemsLoaded
  const loadItemsRef = useRef(loadItems)
  loadItemsRef.current = loadItems
  const setItemsWithHistoryRef = useRef(setItemsWithHistory)
  setItemsWithHistoryRef.current = setItemsWithHistory
  const activePointerIdsRef = useRef(new Set<number>())
  const lastViewportInteractionAtRef = useRef(0)
  const latestHydrateCanvasImageItemForCanvasRef = useRef(hydrateCanvasImageItemForCanvas)
  const latestNextZIndexRefRef = useRef(nextZIndexRef)
  const documentTitleRef = useRef(documentTitle)
  documentTitleRef.current = documentTitle
  const [fitTrigger, setFitTrigger] = useState(0)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  // Counts restores that settled: the dirty check and the autosave timer run
  // again in the commit after, when edits made while the board loaded are in.
  const [restoreSettledCount, setRestoreSettledCount] = useState(0)
  // Save requests that wait for the restore to settle before they save.
  const restoreWaitersRef = useRef<Array<() => void>>([])
  const releaseRestoreWaiters = useCallback(() => {
    for (const resolve of restoreWaitersRef.current.splice(0)) resolve()
  }, [])

  if (activeCanvasIdRef.current !== canvasId) {
    activeCanvasIdRef.current = canvasId
    restoreGenerationRef.current += 1
    isRestoringRef.current = true
    clearAfterRestoreRef.current = null
    shouldClearCanvasBeforeRestoreRef.current = true
    hasPendingCanvasChangesRef.current = false
    saveAgainAfterInFlightRef.current = false
    joinedCanvasSaveModeRef.current = null
    lastCanvasSaveErrorRef.current = null
    lastPersistedCanvasSignatureRef.current = null
  }

  useEffect(() => {
    suspendAutoSaveRef.current = suspendAutoSave
  }, [suspendAutoSave])

  useEffect(() => {
    latestHydrateCanvasImageItemForCanvasRef.current = hydrateCanvasImageItemForCanvas
    latestNextZIndexRefRef.current = nextZIndexRef
  }, [hydrateCanvasImageItemForCanvas, nextZIndexRef])

  const setStageScaleAroundViewportCenter = useCallback(
    (nextScale: number) => {
      if (
        !stageSize.width ||
        !stageSize.height ||
        !Number.isFinite(stageScale) ||
        stageScale === 0
      ) {
        setStageScale(nextScale)
        return
      }

      const centerCanvasX = (stageSize.width / 2 - stagePos.x) / stageScale
      const centerCanvasY = (stageSize.height / 2 - stagePos.y) / stageScale

      setStageScale(nextScale)
      setStagePos({
        x: stageSize.width / 2 - centerCanvasX * nextScale,
        y: stageSize.height / 2 - centerCanvasY * nextScale
      })
    },
    [
      setStagePos,
      setStageScale,
      stagePos.x,
      stagePos.y,
      stageScale,
      stageSize.height,
      stageSize.width
    ]
  )

  const focusCanvasBounds = useCallback(
    (bounds: CanvasBounds | null, padding: number = 60) => {
      if (!bounds || !stageSize.width || !stageSize.height) return

      const width = Math.max(bounds.maxX - bounds.minX, 1)
      const height = Math.max(bounds.maxY - bounds.minY, 1)
      const availableWidth = Math.max(stageSize.width - padding * 2, 1)
      const availableHeight = Math.max(stageSize.height - padding * 2, 1)
      const scale = clampStageScale(
        Math.min(availableWidth / width, availableHeight / height, maxFitStageScale),
        maxFitStageScale
      )
      const cx = (bounds.minX + bounds.maxX) / 2
      const cy = (bounds.minY + bounds.maxY) / 2

      setStageScale(scale)
      setStagePos({
        x: stageSize.width / 2 - cx * scale,
        y: stageSize.height / 2 - cy * scale
      })
    },
    [
      clampStageScale,
      maxFitStageScale,
      setStagePos,
      setStageScale,
      stageSize.height,
      stageSize.width
    ]
  )

  const handleFitAll = useCallback(() => {
    if (items.length === 0) {
      setStagePos({ x: 0, y: 0 })
      setStageScale(1)
      return
    }

    focusCanvasBounds(
      resolveCanvasFitBounds({
        items,
        selectedIds,
        exactSelectedGroupBounds: getExactSelectedGroupBounds({
          groups,
          items,
          selectedIds,
          getCanvasItemsVisualBounds
        }),
        getCanvasItemsVisualBounds
      })
    )
  }, [
    focusCanvasBounds,
    getCanvasItemsVisualBounds,
    groups,
    items,
    selectedIds,
    setStagePos,
    setStageScale
  ])

  const openClearConfirmDialog = useCallback(() => {
    if (isCanvasSceneImporting?.()) return
    setClearConfirmOpen(true)
  }, [isCanvasSceneImporting])

  const closeClearConfirmDialog = useCallback(() => {
    setClearConfirmOpen(false)
  }, [])

  useEffect(() => {
    latestPersistedCanvasStateRef.current = {
      canvasId,
      items,
      groups,
      groupBranches,
      figmaBinding
    }

    if (!isRestoringRef.current) {
      const currentSignature = buildCanvasPersistenceSignature(
        items,
        groups,
        groupBranches,
        figmaBinding
      )
      hasPendingCanvasChangesRef.current = !areCanvasPersistenceSignaturesEqual(
        currentSignature,
        lastPersistedCanvasSignatureRef.current
      )
      if (hasPendingCanvasChangesRef.current) lastCanvasSaveErrorRef.current = null
      publishCanvasUnsavedState()
    }
  }, [canvasId, figmaBinding, groupBranches, groups, items, restoreSettledCount])

  useEffect(() => {
    // After the dirty check above: a save request that waited for the restore saves now.
    if (restoreSettledCount > 0 && !isRestoringRef.current) releaseRestoreWaiters()
  }, [releaseRestoreWaiters, restoreSettledCount])

  const clearPendingCanvasSave = useCallback(() => {
    if (pendingCanvasSaveTimerRef.current !== null) {
      window.clearTimeout(pendingCanvasSaveTimerRef.current)
      pendingCanvasSaveTimerRef.current = null
    }
  }, [])

  /**
   * Clear is an ordinary edit: Undo and the History panel bring the items back.
   * Nothing is deleted from storage and no URL is revoked; the autosave writes
   * the empty board and keeps the assets the history still references
   * (getProtectedItems). Groups and branches stay: a group without live members
   * is not shown, and Undo brings its members back.
   *
   * While the stored board is still restoring, the Clear waits for it: cleared
   * before the items are applied, the stored board would never be in the undo
   * history and the autosave would write the empty board over it; cleared while
   * its images are still loading, Undo would bring the items back without them.
   * Once the restore has settled, the Clear is applied as the same ordinary edit.
   */
  const handleClear = useCallback(() => {
    if (isCanvasSceneImporting?.()) return
    setClearConfirmOpen(false)
    if (isRestoringRef.current) {
      const generation = restoreGenerationRef.current
      const pending = clearAfterRestoreRef.current
      const itemIds = pending?.generation === generation ? pending.itemIds : new Set<string>()
      for (const item of latestPersistedCanvasStateRef.current.items) itemIds.add(item.id)
      clearAfterRestoreRef.current = { generation, itemIds }
      return
    }
    // A scene import still running belongs to the board before the Clear: the new
    // generation discards its result.
    restoreGenerationRef.current += 1
    setItemsWithHistory((currentItems) => (currentItems.length === 0 ? currentItems : []))
    setSelectedIds(new Set())
    setFigmaBinding(null)
  }, [
    isCanvasSceneImporting,
    restoreGenerationRef,
    setFigmaBinding,
    setItemsWithHistory,
    setSelectedIds
  ])

  const handleConfirmClearDialog = useCallback(() => {
    handleClear()
  }, [handleClear])

  const isCanvasGestureActive = useCallback(
    () =>
      activePointerIdsRef.current.size > 0 ||
      Date.now() - lastViewportInteractionAtRef.current < CANVAS_VIEWPORT_INTERACTION_QUIET_MS,
    []
  )

  const armCanvasSaveTimerRef = useRef<() => void>(() => {})

  /**
   * 'full' saves whatever it takes. 'metadata-only' saves only when no asset
   * byte has to move and otherwise leaves the board to the autosave timer.
   * 'metadata-first' tries the same and falls back to a full save at once.
   */
  const persistLatestCanvasState = useCallback(
    (mode: CanvasSaveMode = 'full') => {
      if (isRestoringRef.current) return Promise.resolve()

      // A metadata-only flush keeps the timer: it is the fallback when bytes are needed.
      if (mode !== 'metadata-only') clearPendingCanvasSave()

      const saveInFlight = canvasSaveInFlightRef.current
      if (saveInFlight?.canvasId === canvasId) {
        if (hasPendingCanvasChangesRef.current) saveAgainAfterInFlightRef.current = true
        // The run in flight may be a metadata-only flush. A caller that needs the
        // board saved (close, page hide, unmount) makes it fall back to a full save.
        if (mode !== 'metadata-only') {
          joinedCanvasSaveModeRef.current = strongerCanvasSaveMode(
            joinedCanvasSaveModeRef.current,
            mode
          )
        }
        return saveInFlight.promise
      }

      if (!hasPendingCanvasChangesRef.current && lastCanvasSaveErrorRef.current === null) {
        return Promise.resolve()
      }

      const saveCanvasId = canvasId
      let savePromise: Promise<void> | null = null
      let runMode = mode
      let metadataOnly = mode !== 'full'
      let needsTimer = false
      joinedCanvasSaveModeRef.current = null
      const absorbJoinedSaveMode = () => {
        const joinedMode = joinedCanvasSaveModeRef.current
        joinedCanvasSaveModeRef.current = null
        if (joinedMode === null) return
        runMode = strongerCanvasSaveMode(runMode, joinedMode)
        if (runMode === 'full') metadataOnly = false
      }
      const drainCanvasSaves = async () => {
        try {
          do {
            absorbJoinedSaveMode()
            saveAgainAfterInFlightRef.current = false
            hasPendingCanvasChangesRef.current = false
            const snapshot = latestPersistedCanvasStateRef.current
            if (snapshot.canvasId !== saveCanvasId) {
              break
            }
            const outcome = await saveCanvasItems(
              snapshot.items,
              saveCanvasId,
              snapshot.groups,
              snapshot.groupBranches,
              snapshot.figmaBinding,
              {
                // Assets that the live items (they may be newer than this
                // snapshot), an undo or a redo can still bring back are kept.
                getProtectedItems: () => {
                  const latest = latestPersistedCanvasStateRef.current
                  return [
                    ...(latest.canvasId === saveCanvasId ? [latest.items] : []),
                    ...(getUndoRedoItemListsRef.current?.() ?? [])
                  ]
                },
                ...(metadataOnly ? { metadataOnly: true } : {})
              }
            )
            if (outcome === 'needs-bytes') {
              // Nothing was written. The board stays dirty for a save that may move bytes.
              hasPendingCanvasChangesRef.current = true
              absorbJoinedSaveMode()
              if (runMode !== 'metadata-only') {
                metadataOnly = false
                continue
              }
              needsTimer = true
              break
            }
            lastPersistedCanvasSignatureRef.current = buildCanvasPersistenceSignature(
              snapshot.items,
              snapshot.groups,
              snapshot.groupBranches,
              snapshot.figmaBinding
            )
            lastCanvasSaveErrorRef.current = null
          } while (saveAgainAfterInFlightRef.current || hasPendingCanvasChangesRef.current)
        } catch (error) {
          hasPendingCanvasChangesRef.current = true
          lastCanvasSaveErrorRef.current = error
          throw error
        } finally {
          if (savePromise && canvasSaveInFlightRef.current?.promise === savePromise) {
            canvasSaveInFlightRef.current = null
          }
          if (needsTimer && pendingCanvasSaveTimerRef.current === null) {
            armCanvasSaveTimerRef.current()
          }
          publishCanvasUnsavedState()
        }
      }

      savePromise = drainCanvasSaves()
      canvasSaveInFlightRef.current = { canvasId: saveCanvasId, promise: savePromise }
      rememberPendingCanvasSave(saveCanvasId, savePromise)
      return savePromise
    },
    [canvasId, clearPendingCanvasSave]
  )
  const persistLatestCanvasStateRef = useRef(persistLatestCanvasState)
  persistLatestCanvasStateRef.current = persistLatestCanvasState

  useEffect(() => {
    // The save coordinator (canvasPendingSaves) publishes the unsaved state of
    // every board and answers the save request before the window closes. A
    // board that leaves the page unsaved stays there, with this save function
    // (these refs hold its last snapshot), until a save of it succeeds.
    const save = () => persistLatestCanvasStateRef.current('full')
    return registerCanvasSaveParticipant({
      canvasId,
      getTitle: () =>
        documentTitleRef.current?.trim() ||
        i18next.t('canvas.untitled', { defaultValue: 'Untitled canvas' }) ||
        'Untitled canvas',
      isDirty: () =>
        hasPendingCanvasChangesRef.current ||
        canvasSaveInFlightRef.current !== null ||
        lastCanvasSaveErrorRef.current !== null,
      canRetain: () => !isRestoringRef.current,
      // While the board loads, edits made meanwhile are not known yet: wait for
      // the restore to settle and for the dirty check after it.
      save: () =>
        isRestoringRef.current
          ? new Promise<void>((resolve) => restoreWaitersRef.current.push(resolve)).then(save)
          : save()
    })
  }, [canvasId])

  useEffect(() => {
    let cancelled = false
    const restoreGeneration = restoreGenerationRef.current

    const restore = async () => {
      isRestoringRef.current = true
      let loadedItems: readonly CanvasItem[] | null = null
      let storedItemIds: ReadonlySet<string> = new Set()
      try {
        clearPendingCanvasSave()
        hasPendingCanvasChangesRef.current = false
        saveAgainAfterInFlightRef.current = false
        joinedCanvasSaveModeRef.current = null
        lastPersistedCanvasSignatureRef.current = null
        if (shouldClearCanvasBeforeRestoreRef.current) {
          shouldClearCanvasBeforeRestoreRef.current = false
          setItems((currentItems) => (currentItems.length === 0 ? currentItems : []))
          setGroups((currentGroups) => (currentGroups.length === 0 ? currentGroups : []))
          setGroupBranches((currentBranches) =>
            currentBranches.length === 0 ? currentBranches : []
          )
          setSelectedIds((currentSelectedIds) =>
            currentSelectedIds.size === 0 ? currentSelectedIds : new Set()
          )
          setFigmaBinding((currentBinding) => (currentBinding === null ? currentBinding : null))
          latestNextZIndexRefRef.current.current = 1
        }

        // A board that left the page with a failed save is saved again first,
        // so the wait below covers it and the restore reads what it wrote.
        retryRetainedCanvasSaveBeforeReopen(canvasId)
        await waitForPendingCanvasSave(canvasId)
        if (cancelled || restoreGenerationRef.current !== restoreGeneration) {
          return
        }

        const saved = await loadCanvasItems(canvasId)
        if (cancelled || restoreGenerationRef.current !== restoreGeneration) {
          return
        }

        const restored: CanvasItem[] = []
        let maxZ = 0
        for (const item of saved.items) {
          maxZ = Math.max(maxZ, item.zIndex)
          restored.push(item)
        }
        const savedGroups = saved.groups
        const savedBranches = saved.groupBranches || []

        // Items, groups and branches added while the board loaded (a paste, a
        // drop, a quick-app result) are kept after the stored ones; the dirty
        // check once the restore settles has them saved.
        const zIndexRef = latestNextZIndexRefRef.current
        zIndexRef.current = maxZ + 1
        storedItemIds = new Set(restored.map((item) => item.id))
        const applyStoredItems = loadItemsRef.current ?? setItems
        applyStoredItems((currentItems) => {
          const merged = mergeEntriesAddedWhileLoading(currentItems, restored, (added) =>
            liftAboveStoredItems(added, maxZ)
          )
          if (merged.length > restored.length) {
            const highest = Math.max(...merged.map(getFiniteZIndex))
            zIndexRef.current = Math.max(zIndexRef.current, highest + 1)
          }
          return merged
        })
        setGroups((currentGroups) => mergeEntriesAddedWhileLoading(currentGroups, savedGroups))
        setGroupBranches((currentBranches) =>
          mergeEntriesAddedWhileLoading(currentBranches, savedBranches)
        )
        setFigmaBinding((currentBinding) =>
          Object.is(currentBinding, saved.figmaBinding) ? currentBinding : saved.figmaBinding
        )
        lastPersistedCanvasSignatureRef.current = buildCanvasPersistenceSignature(
          restored,
          savedGroups,
          savedBranches,
          saved.figmaBinding
        )
        if (restored.length > 0) {
          window.setTimeout(() => {
            if (!cancelled) {
              setFitTrigger(Date.now())
            }
          }, 300)
        }

        if (restored.length === 0) {
          return
        }

        const imageHydrationEntries = await Promise.all(
          saved.items.map(async (item) => {
            if (item.type !== 'image' || !item.src) {
              return null
            }

            const hydratedItem = await latestHydrateCanvasImageItemForCanvasRef.current(item)
            if (!hydratedItem) {
              console.warn('[Canvas] Skipped restoring an image item because hydration failed.')
              return null
            }

            const sourceKey = getCanvasImageSourceRevisionKey(item)
            return [item.id, { sourceKey, hydratedItem }] as const
          })
        )

        if (!cancelled && restoreGenerationRef.current === restoreGeneration) {
          const hydratedImageItems = new Map(
            imageHydrationEntries.filter((entry) => entry !== null)
          )

          if (hydratedImageItems.size > 0) {
            // Applied to each item as it is now: a move, crop or replacement
            // made while the images hydrated stays.
            setItems((currentItems) => {
              let changed = false
              const nextItems = currentItems.map((item) => {
                const hydration = hydratedImageItems.get(item.id)
                if (!hydration) return item
                const next = applyStoredImageHydration(
                  item,
                  hydration.sourceKey,
                  hydration.hydratedItem
                )
                if (next !== item) changed = true
                return next
              })
              return changed ? nextItems : currentItems
            })
          }
          loadedItems = saved.items
        }
      } catch (error) {
        console.error('[Canvas] Failed to restore canvas state.', error)
      } finally {
        if (restoreGenerationRef.current === restoreGeneration) {
          isRestoringRef.current = false
          const pendingClear = clearAfterRestoreRef.current
          if (pendingClear?.generation === restoreGeneration) {
            clearAfterRestoreRef.current = null
            // The Clear confirmed while the board loaded, as an edit after the
            // restored board: Undo brings that board back. It clears the stored
            // items and those on the canvas when it was confirmed; items added
            // after that stay.
            const clearedIds = new Set([...storedItemIds, ...pendingClear.itemIds])
            setItemsWithHistoryRef.current((currentItems) => {
              const kept = currentItems.filter((item) => !clearedIds.has(item.id))
              return kept.length === currentItems.length ? currentItems : kept
            })
            setSelectedIds(new Set())
            setFigmaBinding(null)
          }
          if (lastPersistedCanvasSignatureRef.current !== null) {
            // The dirty check and the autosave timer run again once this is
            // committed, so edits made while the board loaded are saved too.
            setRestoreSettledCount((count) => count + 1)
          } else {
            // Nothing was restored (the load failed): never save over the
            // stored board on that account.
            releaseRestoreWaiters()
          }
        }
      }
      if (loadedItems && !cancelled && restoreGenerationRef.current === restoreGeneration) {
        onCanvasItemsLoadedRef.current?.({ canvasId, storedItems: loadedItems })
      }
    }

    void restore()

    return () => {
      cancelled = true
      restoreGenerationRef.current += 1
      releaseRestoreWaiters()
    }
  }, [
    canvasId,
    restoreGenerationRef,
    clearPendingCanvasSave,
    releaseRestoreWaiters,
    setFigmaBinding,
    setGroupBranches,
    setGroups,
    setItems,
    setSelectedIds
  ])

  const armCanvasSaveTimer = useCallback(() => {
    const schedule = (delayMs: number, postponedSince: number | null) => {
      pendingCanvasSaveTimerRef.current = window.setTimeout(() => {
        pendingCanvasSaveTimerRef.current = null
        if (suspendAutoSaveRef.current) return
        const now = Date.now()
        if (
          isCanvasGestureActive() &&
          (postponedSince === null ||
            now - postponedSince < CANVAS_AUTOSAVE_GESTURE_MAX_POSTPONE_MS)
        ) {
          // Not in the middle of a drag, a pan or a zoom; look again shortly.
          schedule(CANVAS_AUTOSAVE_GESTURE_RECHECK_MS, postponedSince ?? now)
          return
        }
        void persistLatestCanvasState().catch(() => {
          // The dirty/error refs keep unload protection active until a later save succeeds.
        })
      }, delayMs)
    }
    clearPendingCanvasSave()
    schedule(CANVAS_AUTOSAVE_DELAY_MS, null)
  }, [clearPendingCanvasSave, isCanvasGestureActive, persistLatestCanvasState])
  armCanvasSaveTimerRef.current = armCanvasSaveTimer

  useEffect(() => {
    const activePointerIds = activePointerIdsRef.current
    const handlePointerDown = (event: PointerEvent) => {
      activePointerIds.add(event.pointerId)
    }
    const handlePointerEnd = (event: PointerEvent) => {
      activePointerIds.delete(event.pointerId)
    }
    const handleReset = () => {
      activePointerIds.clear()
    }
    const handleWheel = () => {
      lastViewportInteractionAtRef.current = Date.now()
    }
    const options = { capture: true, passive: true } as const
    window.addEventListener('pointerdown', handlePointerDown, options)
    window.addEventListener('pointerup', handlePointerEnd, options)
    window.addEventListener('pointercancel', handlePointerEnd, options)
    window.addEventListener('blur', handleReset)
    window.addEventListener('wheel', handleWheel, options)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, options)
      window.removeEventListener('pointerup', handlePointerEnd, options)
      window.removeEventListener('pointercancel', handlePointerEnd, options)
      window.removeEventListener('blur', handleReset)
      window.removeEventListener('wheel', handleWheel, options)
      activePointerIds.clear()
    }
  }, [])

  useEffect(() => {
    // The committed viewport moved: a pan or a zoom is in progress or has just ended.
    lastViewportInteractionAtRef.current = Date.now()
  }, [stagePos, stageScale])

  useEffect(() => {
    if (!hasPendingCanvasChangesRef.current) return

    clearPendingCanvasSave()
    if (suspendAutoSave) {
      return clearPendingCanvasSave
    }

    armCanvasSaveTimerRef.current()

    return clearPendingCanvasSave
  }, [
    clearPendingCanvasSave,
    figmaBinding,
    groupBranches,
    groups,
    items,
    restoreSettledCount,
    suspendAutoSave
  ])

  useEffect(() => {
    // Losing focus or visibility never starts moving asset bytes: the board is
    // flushed when its record alone is enough, and left to the autosave timer
    // otherwise. A page that is going away gets the full save as a fallback.
    const flushPendingCanvasSave = (force = false) => {
      // A save in flight may be a metadata-only flush that still needs bytes moved.
      if (!hasPendingCanvasChangesRef.current && canvasSaveInFlightRef.current === null) return
      if (!force && suspendAutoSaveRef.current) return
      void persistLatestCanvasState(force ? 'metadata-first' : 'metadata-only').catch(() => {
        // The native close flow reports the error and keeps the window open.
      })
    }

    const handleVisibilityChange = () => {
      if (document.hidden) flushPendingCanvasSave()
    }
    const handleWindowBlur = () => flushPendingCanvasSave()
    const handlePageHide = () => flushPendingCanvasSave(true)

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('blur', handleWindowBlur)
    window.addEventListener('pagehide', handlePageHide)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('blur', handleWindowBlur)
      window.removeEventListener('pagehide', handlePageHide)
    }
  }, [persistLatestCanvasState])

  useEffect(() => {
    // The close prompt names the board by its current title.
    publishCanvasUnsavedState()
  }, [documentTitle])

  useEffect(
    () => () => {
      if (isRestoringRef.current) return

      if (hasPendingCanvasChangesRef.current) {
        void persistLatestCanvasState().catch(() => {
          // The dirty/error refs keep unload protection active until a later save succeeds.
        })
        return
      }

      clearPendingCanvasSave()
      void persistLatestCanvasState().catch(() => {
        // The dirty/error refs keep unload protection active until a later save succeeds.
      })
    },
    [canvasId, clearPendingCanvasSave, persistLatestCanvasState]
  )

  useEffect(() => {
    if (fitTrigger > 0 && items.length > 0) {
      handleFitAll()
      setFitTrigger(0)
    }
  }, [fitTrigger, handleFitAll, items.length])

  const handleFileSelect = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget
      const files = input.files
      if (!files) return
      const selectedFiles = Array.from(files)
      // Clear the hidden input before the async import pipeline starts. Large Electron/Playwright
      // selections keep the FileList alive until the value is reset, which can retain thousands of
      // file payloads throughout cold thumbnail generation.
      input.value = ''
      try {
        await handleImportFiles(selectedFiles)
      } finally {
        selectedFiles.length = 0
        input.value = ''
      }
    },
    [handleImportFiles]
  )

  const handleModelSelect = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget
      const files = input.files
      if (!files) return
      const selectedFiles = Array.from(files)
      input.value = ''

      try {
        for (let index = 0; index < selectedFiles.length; index += 1) {
          const file = selectedFiles[index]
          selectedFiles[index] = undefined as unknown as File
          await addModel3DToCanvas(file)
        }
      } finally {
        selectedFiles.length = 0
        input.value = ''
      }
    },
    [addModel3DToCanvas]
  )

  const handleVideoSelect = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget
      const files = input.files
      if (!files) return
      const selectedFiles = Array.from(files)
      input.value = ''

      try {
        for (let index = 0; index < selectedFiles.length; index += 1) {
          const file = selectedFiles[index]
          selectedFiles[index] = undefined as unknown as File
          await addVideoToCanvas(file)
        }
      } finally {
        selectedFiles.length = 0
        input.value = ''
      }
    },
    [addVideoToCanvas]
  )

  return {
    clearConfirmOpen,
    closeClearConfirmDialog,
    focusCanvasBounds,
    handleConfirmClearDialog,
    handleFileSelect,
    handleFitAll,
    handleModelSelect,
    handleVideoSelect,
    openClearConfirmDialog,
    setStageScaleAroundViewportCenter
  }
}
