import React from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_CONFIG } from '@shared/config/config'
import type {
  CanvasFileItem,
  CanvasGroup,
  CanvasGroupBranch,
  CanvasImageItem,
  CanvasItem,
  CanvasTextItem
} from './types'
import type { CanvasFigmaBinding } from '@shared/figma'
import { resetCanvasSaveCoordinatorForTests } from './canvasPendingSaves'
import {
  createCanvasImageObjectUrlHandle,
  getCanvasImageObjectUrlRegistryMetrics
} from './canvasImageObjectUrlRegistry'
import { PROJECT_CANVAS_MAX_STAGE_SCALE } from './projectCanvasViewportScale'
import { useCanvasViewportPersistence } from './useCanvasViewportPersistence'
import { useProjectCanvasPageRuntimeState } from './useProjectCanvasPageRuntimeState'

const mockClearCanvasItems = vi.fn()
const mockLoadCanvasItems = vi.fn()
const mockSaveCanvasItems = vi.fn()
const mockSetUnsavedDocumentState = vi.fn()
const mockReportUnsavedSaveResult = vi.fn()
let requestUnsavedSave: ((requestId: string) => void) | null = null
let removeUnsavedSaveListener: ReturnType<typeof vi.fn<() => void>>

vi.mock('./canvasStorage', () => ({
  clearCanvasItems: (...args: unknown[]) => mockClearCanvasItems(...args),
  loadCanvasItems: (...args: unknown[]) => mockLoadCanvasItems(...args),
  saveCanvasItems: (...args: unknown[]) => mockSaveCanvasItems(...args)
}))

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve
    reject = innerReject
  })

  return { promise, resolve, reject }
}

function createImageItem(overrides: Partial<CanvasImageItem> = {}): CanvasImageItem {
  return {
    id: 'img-1',
    type: 'image',
    src: 'https://example.com/canvas.png',
    x: 120,
    y: 80,
    width: 320,
    height: 180,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 4,
    locked: false,
    ...overrides
  }
}

function renderPersistenceForExitTest(canvasId: string) {
  return renderHook(() => {
    const [items, setItems] = React.useState<CanvasItem[]>([])
    const [groups, setGroups] = React.useState<CanvasGroup[]>([])
    const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
    const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
    const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
    const [stageScale, setStageScale] = React.useState(1)
    const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

    useCanvasViewportPersistence({
      config: DEFAULT_CONFIG,
      canvasId,
      items,
      groups,
      groupBranches,
      selectedIds,
      figmaBinding,
      stagePos,
      stageScale,
      stageSize: { width: 1280, height: 720 },
      maxFitStageScale: 2,
      clampStageScale: (value: number) => value,
      getCanvasItemsVisualBounds: () => null,
      hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
      nextZIndexRef: React.useRef(1),
      setItems,
      setItemsWithHistory: setItems,
      setGroups,
      setGroupBranches,
      setSelectedIds,
      setStagePos,
      setStageScale,
      setFigmaBinding,
      handleImportFiles: vi.fn(),
      addModel3DToCanvas: vi.fn(),
      addVideoToCanvas: vi.fn()
    })

    return { setItems }
  })
}

type StoredBoard = {
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  figmaBinding: CanvasFigmaBinding | null
}

function storedBoard(items: CanvasItem[], groups: CanvasGroup[] = []): StoredBoard {
  return { items, groups, groupBranches: [], figmaBinding: null }
}

function createTextItem(overrides: Partial<CanvasTextItem> = {}): CanvasTextItem {
  return {
    id: 'text-1',
    type: 'text',
    text: 'note',
    fontSize: 16,
    fontFamily: 'sans-serif',
    fill: '#fff',
    x: 0,
    y: 0,
    width: 100,
    height: 32,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false,
    ...overrides
  }
}

function createGroup(id: string, itemIds: string[]): CanvasGroup {
  return { id, name: id, itemIds, createdAt: '2026-01-01T00:00:00.000Z' }
}

type BoardHarnessOptions = {
  canvasId: string
  documentTitle?: string
  hydrate?: (item: CanvasImageItem) => Promise<CanvasImageItem | null>
  nextZIndexRef?: { current: number }
}

// A board with plain state: setItemsWithHistory is setItems, as in the tests above.
function renderBoard({ canvasId, documentTitle, hydrate, nextZIndexRef }: BoardHarnessOptions) {
  const hydrateItem = hydrate ?? (async (item: CanvasImageItem) => item)
  const zIndexRef = nextZIndexRef ?? { current: 1 }
  return renderHook(() => {
    const [items, setItems] = React.useState<CanvasItem[]>([])
    const [groups, setGroups] = React.useState<CanvasGroup[]>([])
    const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
    const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
    const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
    const [stageScale, setStageScale] = React.useState(1)
    const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

    useCanvasViewportPersistence({
      config: DEFAULT_CONFIG,
      canvasId,
      documentTitle,
      items,
      groups,
      groupBranches,
      selectedIds,
      figmaBinding,
      stagePos,
      stageScale,
      stageSize: { width: 1280, height: 720 },
      maxFitStageScale: 2,
      clampStageScale: (value: number) => value,
      getCanvasItemsVisualBounds: () => null,
      hydrateCanvasImageItemForCanvas: hydrateItem,
      nextZIndexRef: zIndexRef,
      setItems,
      setItemsWithHistory: setItems,
      setGroups,
      setGroupBranches,
      setSelectedIds,
      setStagePos,
      setStageScale,
      setFigmaBinding,
      handleImportFiles: vi.fn(),
      addModel3DToCanvas: vi.fn(),
      addVideoToCanvas: vi.fn()
    })

    return { items, groups, setItems, setItemsWithHistory: setItems, setGroups }
  })
}

// The page's runtime state: real undo history, loadItems and the undo/redo item lists.
function renderRuntimeBoard(
  canvasId: string,
  hydrate: (item: CanvasImageItem) => Promise<CanvasImageItem | null> = async (item) => item
) {
  return renderHook(() => {
    const runtime = useProjectCanvasPageRuntimeState()
    const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)
    const persistence = useCanvasViewportPersistence({
      config: DEFAULT_CONFIG,
      canvasId,
      items: runtime.items,
      groups: runtime.groups,
      groupBranches: runtime.groupBranches,
      selectedIds: runtime.selectedIds,
      figmaBinding,
      stagePos: runtime.stagePos,
      stageScale: runtime.stageScale,
      stageSize: runtime.stageSize,
      maxFitStageScale: 2,
      clampStageScale: (value: number) => value,
      getCanvasItemsVisualBounds: () => null,
      hydrateCanvasImageItemForCanvas: hydrate,
      nextZIndexRef: React.useRef(1),
      setItems: runtime.setItems,
      loadItems: runtime.loadItems,
      setItemsWithHistory: runtime.setItemsWithHistory,
      setGroups: runtime.setGroups,
      setGroupBranches: runtime.setGroupBranches,
      setSelectedIds: runtime.setSelectedIds,
      setStagePos: runtime.setStagePos,
      setStageScale: runtime.setStageScale,
      setFigmaBinding,
      handleImportFiles: vi.fn(),
      addModel3DToCanvas: vi.fn(),
      addVideoToCanvas: vi.fn(),
      getUndoRedoItemLists: runtime.getUndoRedoItemLists
    })
    return { runtime, persistence }
  })
}

const unsavedDirtyValues = () =>
  mockSetUnsavedDocumentState.mock.calls.map(([state]) => (state as { dirty: boolean }).dirty)

describe('useCanvasViewportPersistence', () => {
  beforeEach(() => {
    resetCanvasSaveCoordinatorForTests()
    mockClearCanvasItems.mockReset()
    mockLoadCanvasItems.mockReset()
    mockSaveCanvasItems.mockReset()
    mockSaveCanvasItems.mockResolvedValue(undefined)
    mockSetUnsavedDocumentState.mockReset().mockResolvedValue(undefined)
    mockReportUnsavedSaveResult.mockReset().mockResolvedValue(undefined)
    requestUnsavedSave = null
    removeUnsavedSaveListener = vi.fn()
    window.win = {
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      isMaximized: vi.fn(async () => false),
      close: vi.fn(),
      setUnsavedDocumentState: mockSetUnsavedDocumentState,
      reportUnsavedSaveResult: mockReportUnsavedSaveResult,
      onRequestUnsavedSave: vi.fn((callback: (requestId: string) => void) => {
        requestUnsavedSave = callback
        // Like the preload bridge: a removed listener receives no request any more.
        return () => {
          removeUnsavedSaveListener()
          if (requestUnsavedSave === callback) requestUnsavedSave = null
        }
      }),
      onMaximizeChanged: vi.fn(() => vi.fn())
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('allows fit view to zoom small selected images beyond 200 percent', () => {
    mockLoadCanvasItems.mockReturnValue(new Promise(() => {}))

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([
        createImageItem({
          id: 'small-wide-image',
          x: 40,
          y: 60,
          width: 144,
          height: 38
        })
      ])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(
        new Set(['small-wide-image'])
      )
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

      const viewportPersistence = useCanvasViewportPersistence({
        config: DEFAULT_CONFIG,
        canvasId: 'canvas-fit-small-image-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: PROJECT_CANVAS_MAX_STAGE_SCALE,
        clampStageScale: (value: number, max = PROJECT_CANVAS_MAX_STAGE_SCALE) =>
          Math.min(max, value),
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
        nextZIndexRef: { current: 1 },
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn()
      })

      return { ...viewportPersistence, stageScale, stagePos }
    })

    act(() => {
      result.current.handleFitAll()
    })

    expect(result.current.stageScale).toBeGreaterThan(2)
    expect(result.current.stageScale).toBeCloseTo((1280 - 120) / 144)
    expect(result.current.stagePos.x).toBeCloseTo(
      1280 / 2 - (40 + 144 / 2) * result.current.stageScale
    )
  })

  it('restores the persisted scene before image hydration finishes', async () => {
    const restoredItem = createImageItem()
    const hydratedImage = document.createElement('img')
    const hydration = createDeferred<CanvasImageItem | null>()
    const hydrateCanvasImageItemForCanvas = vi.fn(() => hydration.promise)

    mockLoadCanvasItems.mockResolvedValue({
      items: [restoredItem],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })

    const nextZIndexRef = { current: 1 }

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

      useCanvasViewportPersistence({
        config: DEFAULT_CONFIG,
        canvasId: 'canvas-restore-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: 2,
        clampStageScale: (value: number) => value,
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas,
        nextZIndexRef,
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn()
      })

      return { items }
    })

    await waitFor(() => {
      expect(result.current.items).toHaveLength(1)
    })

    expect(result.current.items[0]).toMatchObject(restoredItem)
    expect(result.current.items[0]).not.toHaveProperty('image')
    expect(hydrateCanvasImageItemForCanvas).toHaveBeenCalledWith(restoredItem)

    await act(async () => {
      hydration.resolve({
        ...restoredItem,
        image: hydratedImage
      })
      await hydration.promise
    })

    await waitFor(() => {
      expect((result.current.items[0] as CanvasImageItem).image).toBe(hydratedImage)
    })
  })

  it('does not save an empty canvas when unmounted during restore and restores again after remount', async () => {
    const pendingRestore = createDeferred<{
      items: CanvasItem[]
      groups: CanvasGroup[]
      groupBranches: CanvasGroupBranch[]
      figmaBinding: CanvasFigmaBinding | null
    }>()
    const restoredItem = createImageItem({ id: 'route-return-image' })

    mockLoadCanvasItems.mockReturnValueOnce(pendingRestore.promise).mockResolvedValueOnce({
      items: [restoredItem],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })
    const hydrateCanvasImageItemForCanvas = vi.fn(async (item: CanvasImageItem) => item)
    const handleImportFiles = vi.fn()
    const addModel3DToCanvas = vi.fn()
    const addVideoToCanvas = vi.fn()

    const renderPersistenceHook = () =>
      renderHook(() => {
        const [items, setItems] = React.useState<CanvasItem[]>([])
        const [groups, setGroups] = React.useState<CanvasGroup[]>([])
        const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
        const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
        const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
        const [stageScale, setStageScale] = React.useState(1)
        const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

        useCanvasViewportPersistence({
          config: DEFAULT_CONFIG,
          canvasId: 'canvas-route-return-test',
          items,
          groups,
          groupBranches,
          selectedIds,
          figmaBinding,
          stagePos,
          stageScale,
          stageSize: { width: 1280, height: 720 },
          maxFitStageScale: 2,
          clampStageScale: (value: number) => value,
          getCanvasItemsVisualBounds: () => null,
          hydrateCanvasImageItemForCanvas,
          nextZIndexRef: React.useRef(1),
          setItems,
          setItemsWithHistory: setItems,
          setGroups,
          setGroupBranches,
          setSelectedIds,
          setStagePos,
          setStageScale,
          setFigmaBinding,
          handleImportFiles,
          addModel3DToCanvas,
          addVideoToCanvas
        })

        return { items }
      })

    const firstMount = renderPersistenceHook()

    await waitFor(() => {
      expect(mockLoadCanvasItems).toHaveBeenCalledWith('canvas-route-return-test')
    })

    firstMount.unmount()

    await act(async () => {
      pendingRestore.resolve({
        items: [createImageItem({ id: 'abandoned-route-image' })],
        groups: [],
        groupBranches: [],
        figmaBinding: null
      })
      await pendingRestore.promise
      await Promise.resolve()
    })

    expect(mockSaveCanvasItems).not.toHaveBeenCalledWith(
      [],
      'canvas-route-return-test',
      [],
      [],
      null,
      expect.anything()
    )

    const secondMount = renderPersistenceHook()

    await waitFor(() => {
      expect(secondMount.result.current.items).toHaveLength(1)
    })

    expect(secondMount.result.current.items[0]).toMatchObject(restoredItem)
    expect(mockLoadCanvasItems).toHaveBeenCalledTimes(2)
    expect(mockLoadCanvasItems).toHaveBeenLastCalledWith('canvas-route-return-test')
  })

  it('persists locally without attempting automatic remote canvas sync, even in remote mode', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

      useCanvasViewportPersistence({
        config: {
          ...DEFAULT_CONFIG,
          use_remote_llm: true,
          remote_llm_server_config: {
            ...DEFAULT_CONFIG.remote_llm_server_config,
            server_origin: 'http://example.com:3721',
            access_token: 'proxy-secret'
          }
        },
        canvasId: 'canvas-sync-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: 2,
        clampStageScale: (value: number) => value,
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
        nextZIndexRef: { current: 1 },
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn()
      })

      return { items, setItems }
    })

    await act(async () => {
      await Promise.resolve()
    })
    expect(mockLoadCanvasItems).toHaveBeenCalledWith('canvas-sync-test')
    mockSaveCanvasItems.mockClear()

    act(() => {
      result.current.setItems([createImageItem({ id: 'sync-image-1' })])
    })

    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200)
      await Promise.resolve()
    })

    await vi.waitFor(() => {
      expect(
        mockSaveCanvasItems.mock.calls.some(
          ([savedItems, savedCanvasId]) =>
            savedCanvasId === 'canvas-sync-test' &&
            Array.isArray(savedItems) &&
            savedItems.some(
              (item) =>
                typeof item === 'object' &&
                item !== null &&
                'id' in item &&
                item.id === 'sync-image-1'
            )
        )
      ).toBe(true)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  describe('Clear canvas (an ordinary undoable edit)', () => {
    it('clears through the history without deleting the stored board, and saves the items again after Undo', async () => {
      vi.useFakeTimers()
      const createObjectUrl = vi
        .spyOn(URL, 'createObjectURL')
        .mockReturnValue('blob:clear-undo-file')
      const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const fileHandle = createCanvasImageObjectUrlHandle('clear-undo-file', new Blob(['note']))
      createObjectUrl.mockRestore()
      expect(fileHandle?.url).toBe('blob:clear-undo-file')
      const revokedBefore = getCanvasImageObjectUrlRegistryMetrics().revokedCount
      const image = createImageItem({ id: 'clear-undo-image', zIndex: 1 })
      // Dropped this session without a local path: its src is a registry blob: URL.
      const file: CanvasFileItem = {
        id: 'clear-undo-file',
        type: 'file',
        src: 'blob:clear-undo-file',
        fileName: 'notes.txt',
        mimeType: 'text/plain',
        fileKind: 'text',
        x: 400,
        y: 0,
        width: 200,
        height: 120,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        zIndex: 2,
        locked: false
      }
      const group = createGroup('clear-undo-group', [image.id, file.id])
      mockLoadCanvasItems.mockResolvedValue(storedBoard([image, file], [group]))

      const { result } = renderRuntimeBoard('canvas-clear-undo-test')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      })
      expect(result.current.runtime.items.map((item) => item.id)).toEqual([image.id, file.id])
      mockSaveCanvasItems.mockClear()

      act(() => result.current.persistence.openClearConfirmDialog())
      expect(result.current.persistence.clearConfirmOpen).toBe(true)
      act(() => result.current.persistence.handleConfirmClearDialog())

      expect(result.current.persistence.clearConfirmOpen).toBe(false)
      expect(result.current.runtime.items).toEqual([])
      expect(result.current.runtime.historySteps.map((step) => step.kind)).toEqual([
        'open',
        'clear'
      ])
      // Groups stay: without live members they are not shown, and Undo brings the members back.
      expect(result.current.runtime.groups).toEqual([group])

      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      })
      expect(mockClearCanvasItems).not.toHaveBeenCalled()
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
      const [clearedItems, clearedCanvasId, , , , options] = mockSaveCanvasItems.mock.calls[0] as [
        CanvasItem[],
        string,
        unknown,
        unknown,
        unknown,
        { getProtectedItems: () => Iterable<readonly CanvasItem[]> }
      ]
      expect(clearedItems).toEqual([])
      expect(clearedCanvasId).toBe('canvas-clear-undo-test')
      const protectedIds = [...options.getProtectedItems()].flatMap((list) =>
        list.map((item) => item.id)
      )
      expect(protectedIds).toEqual(expect.arrayContaining([image.id, file.id]))
      // Nothing is revoked: the file stays readable for the save after an undo.
      expect(revokeObjectUrl).not.toHaveBeenCalled()
      expect(getCanvasImageObjectUrlRegistryMetrics().revokedCount).toBe(revokedBefore)

      act(() => result.current.runtime.handleUndo())
      expect(result.current.runtime.items.map((item) => item.id)).toEqual([image.id, file.id])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
      expect(mockSaveCanvasItems.mock.calls[1][0]).toEqual([
        expect.objectContaining({ id: image.id }),
        expect.objectContaining({ id: file.id, src: 'blob:clear-undo-file' })
      ])
      expect(mockSaveCanvasItems.mock.calls[1][2]).toEqual([group])
      expect(unsavedDirtyValues().at(-1)).toBe(false)
      expect(mockClearCanvasItems).not.toHaveBeenCalled()
      fileHandle?.revoke()
    })

    it('applies a Clear confirmed while the board loads once the stored board is in, so Undo brings it back', async () => {
      const pendingLoad = createDeferred<StoredBoard>()
      mockLoadCanvasItems.mockReturnValue(pendingLoad.promise)
      const { result } = renderRuntimeBoard('canvas-clear-while-loading')
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalled())

      act(() => result.current.persistence.openClearConfirmDialog())
      act(() => result.current.persistence.handleConfirmClearDialog())
      expect(result.current.persistence.clearConfirmOpen).toBe(false)
      // Longer than the autosave delay: nothing is written while the stored board loads.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400))
      })
      expect(mockSaveCanvasItems).not.toHaveBeenCalled()

      await act(async () => {
        pendingLoad.resolve(storedBoard([createImageItem({ id: 'late-restore' })]))
        await pendingLoad.promise
      })
      await waitFor(() =>
        expect(result.current.runtime.historySteps.map((step) => step.kind)).toEqual([
          'open',
          'clear'
        ])
      )
      expect(result.current.runtime.items).toEqual([])
      // The Clear is saved as an ordinary edit once the restore settled.
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [],
          'canvas-clear-while-loading',
          [],
          [],
          null,
          expect.anything()
        )
      )

      act(() => result.current.runtime.handleUndo())
      expect(result.current.runtime.items.map((item) => item.id)).toEqual(['late-restore'])
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenLastCalledWith(
          [expect.objectContaining({ id: 'late-restore' })],
          'canvas-clear-while-loading',
          [],
          [],
          null,
          expect.anything()
        )
      )
      expect(mockClearCanvasItems).not.toHaveBeenCalled()
    })

    it('waits for the images of a restored board before a Clear, so Undo brings back what they loaded', async () => {
      const hydration = createDeferred<CanvasImageItem | null>()
      mockLoadCanvasItems.mockResolvedValue(storedBoard([createImageItem({ id: 'loading-image' })]))
      const { result } = renderRuntimeBoard('canvas-clear-while-hydrating', () => hydration.promise)
      await waitFor(() =>
        expect(result.current.runtime.items.map((item) => item.id)).toEqual(['loading-image'])
      )

      act(() => result.current.persistence.openClearConfirmDialog())
      act(() => result.current.persistence.handleConfirmClearDialog())
      // The stored items are on the canvas, but their images are still loading.
      expect(result.current.runtime.items.map((item) => item.id)).toEqual(['loading-image'])

      await act(async () => {
        hydration.resolve({
          ...createImageItem({ id: 'loading-image' }),
          image: document.createElement('img'),
          sizeBytes: 4321,
          sourceWidth: 640,
          sourceHeight: 480
        })
        await hydration.promise
      })
      await waitFor(() => expect(result.current.runtime.items).toEqual([]))

      act(() => result.current.runtime.handleUndo())
      expect(result.current.runtime.items.map((item) => item.id)).toEqual(['loading-image'])
      // History keeps no image element (the canvas reloads it from src), but it keeps what
      // loading the image found out.
      expect(result.current.runtime.items[0]).toMatchObject({
        sizeBytes: 4321,
        sourceWidth: 640,
        sourceHeight: 480
      })
    })

    it('keeps an item added after a Clear confirmed while the board loads, and clears the ones before it', async () => {
      const pendingLoad = createDeferred<StoredBoard>()
      mockLoadCanvasItems.mockReturnValue(pendingLoad.promise)
      const { result } = renderRuntimeBoard('canvas-clear-while-loading-edits')
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalled())

      act(() =>
        result.current.runtime.setItemsWithHistory([
          createTextItem({ id: 'before-clear', zIndex: 1 })
        ])
      )
      act(() => result.current.persistence.handleConfirmClearDialog())
      // Not cleared yet: the Clear waits for the stored board.
      expect(result.current.runtime.items.map((item) => item.id)).toEqual(['before-clear'])
      act(() =>
        result.current.runtime.setItemsWithHistory((current) => [
          ...current,
          createTextItem({ id: 'after-clear', zIndex: 2 })
        ])
      )

      await act(async () => {
        pendingLoad.resolve(storedBoard([createImageItem({ id: 'stored', zIndex: 1 })]))
        await pendingLoad.promise
      })
      await waitFor(() =>
        expect(result.current.runtime.items.map((item) => item.id)).toEqual(['after-clear'])
      )
      act(() => result.current.runtime.handleUndo())
      expect(result.current.runtime.items.map((item) => item.id)).toEqual([
        'stored',
        'before-clear',
        'after-clear'
      ])
    })
  })

  it('serializes autosaves so an older slow save cannot overwrite newer canvas state', async () => {
    vi.useFakeTimers()
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })
    const firstSave = createDeferred<void>()
    mockSaveCanvasItems.mockReturnValueOnce(firstSave.promise).mockResolvedValue(undefined)

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

      useCanvasViewportPersistence({
        config: DEFAULT_CONFIG,
        canvasId: 'canvas-serialized-save-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: 2,
        clampStageScale: (value: number) => value,
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
        nextZIndexRef: { current: 1 },
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn()
      })

      return { setItems }
    })

    await act(async () => {
      await Promise.resolve()
    })
    mockSaveCanvasItems.mockClear()

    act(() => {
      result.current.setItems([createImageItem({ id: 'slow-save-image' })])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
      await Promise.resolve()
    })

    expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
    expect(mockSaveCanvasItems).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'slow-save-image' })],
      'canvas-serialized-save-test',
      [],
      [],
      null,
      expect.anything()
    )

    act(() => {
      result.current.setItems([createImageItem({ id: 'newer-save-image' })])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
      await Promise.resolve()
    })

    expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstSave.resolve()
      await firstSave.promise
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
    expect(mockSaveCanvasItems).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'newer-save-image' })],
      'canvas-serialized-save-test',
      [],
      [],
      null,
      expect.anything()
    )
  })

  it('waits for a pending save before restoring the same canvas after remount', async () => {
    const canvasId = 'canvas-remount-pending-save-test'
    const pendingSave = createDeferred<void>()
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })

    const hydrateCanvasImageItemForCanvas = vi.fn(async (item: CanvasImageItem) => item)
    const clampStageScale = (value: number) => value
    const getCanvasItemsVisualBounds = () => null
    const handleImportFiles = vi.fn()
    const addModel3DToCanvas = vi.fn()
    const addVideoToCanvas = vi.fn()

    const renderPersistenceHook = () =>
      renderHook(() => {
        const [items, setItems] = React.useState<CanvasItem[]>([])
        const [groups, setGroups] = React.useState<CanvasGroup[]>([])
        const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
        const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
        const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
        const [stageScale, setStageScale] = React.useState(1)
        const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)
        const nextZIndexRef = React.useRef(1)

        useCanvasViewportPersistence({
          config: DEFAULT_CONFIG,
          canvasId,
          items,
          groups,
          groupBranches,
          selectedIds,
          figmaBinding,
          stagePos,
          stageScale,
          stageSize: { width: 1280, height: 720 },
          maxFitStageScale: 2,
          clampStageScale,
          getCanvasItemsVisualBounds,
          hydrateCanvasImageItemForCanvas,
          nextZIndexRef,
          setItems,
          setItemsWithHistory: setItems,
          setGroups,
          setGroupBranches,
          setSelectedIds,
          setStagePos,
          setStageScale,
          setFigmaBinding,
          handleImportFiles,
          addModel3DToCanvas,
          addVideoToCanvas
        })

        return { setItems }
      })

    const firstMount = renderPersistenceHook()

    await waitFor(() => {
      expect(mockLoadCanvasItems).toHaveBeenCalledWith(canvasId)
    })
    mockLoadCanvasItems.mockClear()
    mockSaveCanvasItems.mockClear()
    mockSaveCanvasItems.mockReturnValueOnce(pendingSave.promise).mockResolvedValue(undefined)

    act(() => {
      firstMount.result.current.setItems([createImageItem({ id: 'pending-save-image' })])
    })

    await waitFor(() => {
      expect(mockSaveCanvasItems).toHaveBeenCalledWith(
        [expect.objectContaining({ id: 'pending-save-image' })],
        canvasId,
        [],
        [],
        null,
        expect.anything()
      )
    })

    firstMount.unmount()
    const secondMount = renderPersistenceHook()

    expect(mockLoadCanvasItems).not.toHaveBeenCalled()

    pendingSave.resolve()
    await pendingSave.promise

    await waitFor(() => {
      expect(mockLoadCanvasItems).toHaveBeenCalledWith(canvasId)
    })

    secondMount.unmount()
  })

  it('reports dirty state and immediately saves the latest canvas on a native save request', async () => {
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })
    const { result, unmount } = renderPersistenceForExitTest('canvas-native-save-test')

    await waitFor(() => {
      expect(mockLoadCanvasItems).toHaveBeenCalledWith('canvas-native-save-test')
      expect(requestUnsavedSave).not.toBeNull()
    })
    mockSaveCanvasItems.mockClear()
    mockSetUnsavedDocumentState.mockClear()

    act(() => {
      result.current.setItems([createImageItem({ id: 'native-save-image' })])
    })

    await waitFor(() => {
      expect(mockSetUnsavedDocumentState).toHaveBeenCalledWith({
        dirty: true,
        title: 'Untitled canvas'
      })
    })

    await act(async () => {
      requestUnsavedSave?.('save-request-1')
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(mockSaveCanvasItems).toHaveBeenCalledWith(
        [expect.objectContaining({ id: 'native-save-image' })],
        'canvas-native-save-test',
        [],
        [],
        null,
        expect.anything()
      )
      expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
        requestId: 'save-request-1',
        success: true
      })
      expect(mockSetUnsavedDocumentState).toHaveBeenCalledWith({
        dirty: false,
        title: 'Untitled canvas'
      })
    })

    unmount()
    // The listener stays: a request after the board left is answered, not left to time out.
    expect(removeUnsavedSaveListener).not.toHaveBeenCalled()
  })

  it('reports native save failures and remains dirty', async () => {
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })
    mockSaveCanvasItems.mockRejectedValueOnce(new Error('disk full'))
    const { result } = renderPersistenceForExitTest('canvas-native-save-failure-test')

    await waitFor(() => expect(requestUnsavedSave).not.toBeNull())
    mockSaveCanvasItems.mockClear()
    act(() => {
      result.current.setItems([createImageItem({ id: 'failed-native-save-image' })])
    })

    await act(async () => {
      requestUnsavedSave?.('save-request-failure')
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
        requestId: 'save-request-failure',
        success: false,
        error: 'disk full'
      })
      expect(mockSetUnsavedDocumentState).toHaveBeenCalledWith({
        dirty: true,
        title: 'Untitled canvas'
      })
    })
  })

  it('defers automatic canvas saves while large image import is active', async () => {
    vi.useFakeTimers()
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)
      const [suspendAutoSave, setSuspendAutoSave] = React.useState(false)

      useCanvasViewportPersistence({
        config: DEFAULT_CONFIG,
        canvasId: 'canvas-import-save-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: 2,
        clampStageScale: (value: number) => value,
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
        nextZIndexRef: { current: 1 },
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn(),
        suspendAutoSave
      })

      return { setItems, setSuspendAutoSave }
    })

    await act(async () => {
      await Promise.resolve()
    })
    mockSaveCanvasItems.mockClear()

    act(() => {
      result.current.setSuspendAutoSave(true)
      result.current.setItems([createImageItem({ id: 'import-image-1' })])
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200)
      await Promise.resolve()
    })

    expect(mockSaveCanvasItems).not.toHaveBeenCalled()

    act(() => {
      result.current.setSuspendAutoSave(false)
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
      await Promise.resolve()
    })

    expect(mockSaveCanvasItems).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'import-image-1' })],
      'canvas-import-save-test',
      [],
      [],
      null,
      expect.anything()
    )
  })

  it('protects the assets of the live items, the undo history and the redo stack from pruning', async () => {
    vi.useFakeTimers()
    mockLoadCanvasItems.mockResolvedValue({
      items: [],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })
    const undoSnapshot = [createImageItem({ id: 'deleted-but-undoable' })]
    const redoSnapshot = [createImageItem({ id: 'undone-but-redoable' })]

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

      useCanvasViewportPersistence({
        config: DEFAULT_CONFIG,
        canvasId: 'canvas-protected-assets-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: 2,
        clampStageScale: (value: number) => value,
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
        nextZIndexRef: { current: 1 },
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn(),
        getUndoRedoItemLists: () => [undoSnapshot, redoSnapshot]
      })

      return { setItems }
    })

    await act(async () => {
      await Promise.resolve()
    })
    mockSaveCanvasItems.mockClear()
    const pendingSave = createDeferred<void>()
    mockSaveCanvasItems.mockReturnValueOnce(pendingSave.promise).mockResolvedValue(undefined)

    act(() => {
      result.current.setItems([createImageItem({ id: 'saved-image' })])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
      await Promise.resolve()
    })
    expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)

    // The board changes while that save is still running.
    act(() => {
      result.current.setItems([createImageItem({ id: 'newer-live-image' })])
    })

    const options = mockSaveCanvasItems.mock.calls[0][5] as {
      getProtectedItems: () => Iterable<readonly CanvasItem[]>
    }
    const protectedIds = [...options.getProtectedItems()].map((list) => list.map((item) => item.id))
    expect(protectedIds).toEqual([
      ['newer-live-image'],
      ['deleted-but-undoable'],
      ['undone-but-redoable']
    ])

    await act(async () => {
      pendingSave.resolve()
      await vi.advanceTimersByTimeAsync(300)
      await Promise.resolve()
    })
  })

  it('does not mark the board dirty for a change that is not persisted', async () => {
    vi.useFakeTimers()
    const restoredItem = createImageItem({ id: 'clean-image' })
    mockLoadCanvasItems.mockResolvedValue({
      items: [restoredItem],
      groups: [],
      groupBranches: [],
      figmaBinding: null
    })

    const { result } = renderHook(() => {
      const [items, setItems] = React.useState<CanvasItem[]>([])
      const [groups, setGroups] = React.useState<CanvasGroup[]>([])
      const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
      const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
      const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
      const [stageScale, setStageScale] = React.useState(1)
      const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

      useCanvasViewportPersistence({
        config: DEFAULT_CONFIG,
        canvasId: 'canvas-clean-signature-test',
        items,
        groups,
        groupBranches,
        selectedIds,
        figmaBinding,
        stagePos,
        stageScale,
        stageSize: { width: 1280, height: 720 },
        maxFitStageScale: 2,
        clampStageScale: (value: number) => value,
        getCanvasItemsVisualBounds: () => null,
        hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
        nextZIndexRef: { current: 1 },
        setItems,
        setItemsWithHistory: setItems,
        setGroups,
        setGroupBranches,
        setSelectedIds,
        setStagePos,
        setStageScale,
        setFigmaBinding,
        handleImportFiles: vi.fn(),
        addModel3DToCanvas: vi.fn(),
        addVideoToCanvas: vi.fn()
      })

      return { items, setItems }
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400)
      await Promise.resolve()
    })
    expect(result.current.items).toHaveLength(1)
    mockSaveCanvasItems.mockClear()

    // A thumbnail manifest, a decoded image and a session-only identity arrive after the restore.
    act(() => {
      result.current.setItems((current) =>
        current.map(
          (item) =>
            ({
              ...item,
              thumbnailSet: { levels: [{ size: 256, url: 'blob:thumb' }] },
              image: { width: 100, height: 100 },
              sourceIdentity: { kind: 'session', id: 'session-1' }
            }) as unknown as CanvasItem
        )
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
      await Promise.resolve()
    })
    window.dispatchEvent(new Event('blur'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockSaveCanvasItems).not.toHaveBeenCalled()

    // A persisted change still does.
    act(() => {
      result.current.setItems((current) => current.map((item) => ({ ...item, x: item.x + 10 })))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400)
      await Promise.resolve()
    })
    expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
  })

  describe('when a save may run', () => {
    function renderDirtyBoard(canvasId: string) {
      return renderHook(() => {
        const [items, setItems] = React.useState<CanvasItem[]>([])
        const [groups, setGroups] = React.useState<CanvasGroup[]>([])
        const [groupBranches, setGroupBranches] = React.useState<CanvasGroupBranch[]>([])
        const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set())
        const [stagePos, setStagePos] = React.useState({ x: 0, y: 0 })
        const [stageScale, setStageScale] = React.useState(1)
        const [figmaBinding, setFigmaBinding] = React.useState<CanvasFigmaBinding | null>(null)

        useCanvasViewportPersistence({
          config: DEFAULT_CONFIG,
          canvasId,
          items,
          groups,
          groupBranches,
          selectedIds,
          figmaBinding,
          stagePos,
          stageScale,
          stageSize: { width: 1280, height: 720 },
          maxFitStageScale: 2,
          clampStageScale: (value: number) => value,
          getCanvasItemsVisualBounds: () => null,
          hydrateCanvasImageItemForCanvas: vi.fn(async (item) => item),
          nextZIndexRef: { current: 1 },
          setItems,
          setItemsWithHistory: setItems,
          setGroups,
          setGroupBranches,
          setSelectedIds,
          setStagePos,
          setStageScale,
          setFigmaBinding,
          handleImportFiles: vi.fn(),
          addModel3DToCanvas: vi.fn(),
          addVideoToCanvas: vi.fn()
        })

        return { setItems, setStagePos }
      })
    }

    async function mountDirtyBoard(canvasId: string) {
      vi.useFakeTimers()
      mockLoadCanvasItems.mockResolvedValue({
        items: [],
        groups: [],
        groupBranches: [],
        figmaBinding: null
      })
      const rendered = renderDirtyBoard(canvasId)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400)
        await Promise.resolve()
      })
      mockSaveCanvasItems.mockClear()
      act(() => {
        rendered.result.current.setItems([createImageItem({ id: `${canvasId}-image` })])
      })
      return rendered
    }

    const saveOptionsOfCall = (index: number) =>
      mockSaveCanvasItems.mock.calls[index][5] as { metadataOnly?: boolean }
    const pointerEvent = (type: string, pointerId: number) =>
      Object.assign(new Event(type), { pointerId })

    it.each(['blur', 'visibilitychange'] as const)(
      'flushes on %s with a metadata-only save and leaves moving bytes to the timer',
      async (trigger) => {
        await mountDirtyBoard(`canvas-flush-${trigger}`)
        mockSaveCanvasItems.mockResolvedValueOnce('needs-bytes').mockResolvedValue(undefined)
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)

        await act(async () => {
          if (trigger === 'blur') window.dispatchEvent(new Event('blur'))
          else document.dispatchEvent(new Event('visibilitychange'))
          await Promise.resolve()
          await Promise.resolve()
        })
        hidden.mockRestore()

        // Asked for the record alone; the storage layer said bytes are needed and wrote nothing.
        expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
        expect(saveOptionsOfCall(0).metadataOnly).toBe(true)

        // No second save is started by the event itself...
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100)
        })
        expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)

        // ...the pending autosave timer does the full save.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(400)
          await Promise.resolve()
        })
        expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
        expect(saveOptionsOfCall(1).metadataOnly).toBeUndefined()
      }
    )

    it('does not save again after a metadata-only flush succeeded', async () => {
      await mountDirtyBoard('canvas-flush-clean')
      await act(async () => {
        window.dispatchEvent(new Event('blur'))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
      expect(saveOptionsOfCall(0).metadataOnly).toBe(true)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
    })

    it('falls back to a full save at once when the page is going away', async () => {
      await mountDirtyBoard('canvas-flush-pagehide')
      mockSaveCanvasItems.mockResolvedValueOnce('needs-bytes').mockResolvedValue(undefined)

      await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
      expect(saveOptionsOfCall(0).metadataOnly).toBe(true)
      expect(saveOptionsOfCall(1).metadataOnly).toBeUndefined()
    })

    async function startHeldBlurFlush(canvasId: string) {
      const rendered = await mountDirtyBoard(canvasId)
      const heldFlush = createDeferred<unknown>()
      mockSaveCanvasItems
        .mockImplementationOnce(() => heldFlush.promise)
        .mockResolvedValue(undefined)
      await act(async () => {
        window.dispatchEvent(new Event('blur'))
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
      expect(saveOptionsOfCall(0).metadataOnly).toBe(true)
      return { rendered, heldFlush }
    }

    it('still saves fully for a native save request that arrives during a metadata-only flush', async () => {
      const { heldFlush } = await startHeldBlurFlush('canvas-flush-close')

      await act(async () => {
        requestUnsavedSave?.('close-during-flush')
        await Promise.resolve()
      })
      await act(async () => {
        heldFlush.resolve('needs-bytes')
        await vi.advanceTimersByTimeAsync(10)
      })

      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
      expect(saveOptionsOfCall(1).metadataOnly).toBeUndefined()
      expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
        requestId: 'close-during-flush',
        success: true
      })
    })

    it('still falls back to a full save when the page goes away during a metadata-only flush', async () => {
      const { heldFlush } = await startHeldBlurFlush('canvas-flush-blur-pagehide')

      await act(async () => {
        window.dispatchEvent(new Event('pagehide'))
        await Promise.resolve()
      })
      await act(async () => {
        heldFlush.resolve('needs-bytes')
        await vi.advanceTimersByTimeAsync(10)
      })

      // At once, not left to the autosave timer.
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
      expect(saveOptionsOfCall(1).metadataOnly).toBeUndefined()
    })

    it('still saves fully when the board unmounts during a metadata-only flush', async () => {
      const { rendered, heldFlush } = await startHeldBlurFlush('canvas-flush-unmount')

      rendered.unmount()
      await act(async () => {
        heldFlush.resolve('needs-bytes')
        await vi.advanceTimersByTimeAsync(10)
      })

      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
      expect(saveOptionsOfCall(1).metadataOnly).toBeUndefined()
      expect(mockSaveCanvasItems.mock.calls[1][1]).toBe('canvas-flush-unmount')
    })

    it('leaves moving bytes to the timer when only another flush joins a metadata-only flush', async () => {
      const { heldFlush } = await startHeldBlurFlush('canvas-flush-double-blur')

      await act(async () => {
        window.dispatchEvent(new Event('blur'))
        await Promise.resolve()
      })
      await act(async () => {
        heldFlush.resolve('needs-bytes')
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(2)
      expect(saveOptionsOfCall(1).metadataOnly).toBeUndefined()
    })

    it('postpones the autosave while a pointer is down and saves once it is released', async () => {
      await mountDirtyBoard('canvas-gesture-pointer')
      act(() => {
        window.dispatchEvent(pointerEvent('pointerdown', 7))
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).not.toHaveBeenCalled()

      act(() => {
        window.dispatchEvent(pointerEvent('pointerup', 7))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
      expect(saveOptionsOfCall(0).metadataOnly).toBeUndefined()
    })

    it('postpones the autosave while the viewport is moving', async () => {
      const { result } = await mountDirtyBoard('canvas-gesture-viewport')
      for (let step = 1; step <= 8; step += 1) {
        act(() => {
          if (step % 2 === 0) window.dispatchEvent(new Event('wheel'))
          else result.current.setStagePos({ x: step, y: step })
        })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200)
          await Promise.resolve()
        })
      }
      expect(mockSaveCanvasItems).not.toHaveBeenCalled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
    })

    it('never holds a save back longer than ten seconds', async () => {
      await mountDirtyBoard('canvas-gesture-cap')
      act(() => {
        window.dispatchEvent(pointerEvent('pointerdown', 3))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000)
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).not.toHaveBeenCalled()

      // The pointer is still down (a lost pointerup must not block saving forever).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
        await Promise.resolve()
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(1)
    })
  })

  describe('edits made while the board loads', () => {
    it('keeps an image moved before its hydration resolves where the user put it, and saves it', async () => {
      const canvasId = 'canvas-move-during-hydration'
      const restoredItem = createImageItem({ id: 'moved-while-hydrating' })
      const hydratedImage = document.createElement('img')
      const hydration = createDeferred<CanvasImageItem | null>()
      mockLoadCanvasItems.mockResolvedValue(storedBoard([restoredItem]))
      const { result } = renderBoard({ canvasId, hydrate: () => hydration.promise })
      await waitFor(() => expect(result.current.items).toHaveLength(1))
      mockSaveCanvasItems.mockClear()

      act(() => {
        result.current.setItemsWithHistory((prev) =>
          prev.map((item) => ({ ...item, x: 500, y: 600 }))
        )
      })
      await act(async () => {
        hydration.resolve({ ...restoredItem, image: hydratedImage })
        await hydration.promise
      })

      await waitFor(() =>
        expect((result.current.items[0] as CanvasImageItem).image).toBe(hydratedImage)
      )
      expect(result.current.items[0]).toMatchObject({ x: 500, y: 600 })
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [expect.objectContaining({ id: restoredItem.id, x: 500, y: 600 })],
          canvasId,
          [],
          [],
          null,
          expect.anything()
        )
      )
    })

    it('keeps an item and a group added while the stored board loads, above the stored items, and saves them', async () => {
      const canvasId = 'canvas-add-during-load'
      const pendingLoad = createDeferred<StoredBoard>()
      mockLoadCanvasItems.mockReturnValue(pendingLoad.promise)
      const nextZIndexRef = { current: 1 }
      const { result } = renderBoard({ canvasId, nextZIndexRef })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledWith(canvasId))

      // A paste while the board loads takes the next z-index, which still starts at 1.
      const pasted = createTextItem({ id: 'pasted-while-loading', zIndex: nextZIndexRef.current++ })
      const pastedGroup = createGroup('group-while-loading', [pasted.id])
      act(() => {
        result.current.setItemsWithHistory((prev) => [...prev, pasted])
        result.current.setGroups((prev) => [...prev, pastedGroup])
      })

      const storedA = createImageItem({ id: 'stored-a', zIndex: 4 })
      const storedB = createImageItem({ id: 'stored-b', zIndex: 7 })
      const storedGroup = createGroup('stored-group', [storedA.id, storedB.id])
      await act(async () => {
        pendingLoad.resolve(storedBoard([storedA, storedB], [storedGroup]))
        await pendingLoad.promise
      })

      await waitFor(() =>
        expect(result.current.items.map((item) => item.id)).toEqual([
          storedA.id,
          storedB.id,
          pasted.id
        ])
      )
      expect(result.current.items[2]).toEqual({ ...pasted, zIndex: 8 })
      expect(nextZIndexRef.current).toBe(9)
      expect(result.current.groups).toEqual([storedGroup, pastedGroup])
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [
            expect.objectContaining({ id: storedA.id }),
            expect.objectContaining({ id: storedB.id }),
            expect.objectContaining({ id: pasted.id, zIndex: 8 })
          ],
          canvasId,
          [storedGroup, pastedGroup],
          [],
          null,
          expect.anything()
        )
      )
    })

    it('marks an edit made while a board without images loads as unsaved and saves it', async () => {
      const canvasId = 'canvas-edit-during-text-load'
      const pendingLoad = createDeferred<StoredBoard>()
      mockLoadCanvasItems.mockReturnValue(pendingLoad.promise)
      const { result } = renderBoard({ canvasId, documentTitle: 'Text board' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledWith(canvasId))
      act(() => {
        result.current.setItemsWithHistory((prev) => [
          ...prev,
          createTextItem({ id: 'typed-while-loading', zIndex: 5 })
        ])
      })
      mockSetUnsavedDocumentState.mockClear()

      await act(async () => {
        pendingLoad.resolve(storedBoard([createTextItem({ id: 'stored-note', zIndex: 3 })]))
        await pendingLoad.promise
      })

      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenCalledWith({
          dirty: true,
          title: 'Text board'
        })
      )
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [
            expect.objectContaining({ id: 'stored-note' }),
            expect.objectContaining({ id: 'typed-while-loading' })
          ],
          canvasId,
          [],
          [],
          null,
          expect.anything()
        )
      )
    })

    it('marks an edit made while the images hydrate as unsaved when hydration changes nothing', async () => {
      const canvasId = 'canvas-edit-during-failed-hydration'
      const restoredItem = createImageItem({ id: 'unhydrated-image' })
      const hydration = createDeferred<CanvasImageItem | null>()
      mockLoadCanvasItems.mockResolvedValue(storedBoard([restoredItem]))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { result } = renderBoard({
        canvasId,
        documentTitle: 'Image board',
        hydrate: () => hydration.promise
      })
      await waitFor(() => expect(result.current.items).toHaveLength(1))
      act(() => {
        result.current.setItemsWithHistory((prev) => prev.map((item) => ({ ...item, x: 42 })))
      })
      mockSetUnsavedDocumentState.mockClear()

      await act(async () => {
        hydration.resolve(null)
        await hydration.promise
      })

      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenCalledWith({
          dirty: true,
          title: 'Image board'
        })
      )
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [expect.objectContaining({ id: restoredItem.id, x: 42 })],
          canvasId,
          [],
          [],
          null,
          expect.anything()
        )
      )
    })

    it('keeps a crop and a replaced picture made while the images hydrate', async () => {
      const cropped = createImageItem({ id: 'cropped-while-hydrating', src: 'blob:stored-a' })
      const replaced = createImageItem({ id: 'replaced-while-hydrating', src: 'blob:stored-b' })
      const hydrations = new Map([
        [cropped.id, createDeferred<CanvasImageItem | null>()],
        [replaced.id, createDeferred<CanvasImageItem | null>()]
      ])
      const storedPicture = document.createElement('img')
      const newPicture = document.createElement('img')
      mockLoadCanvasItems.mockResolvedValue(storedBoard([cropped, replaced]))
      const { result } = renderBoard({
        canvasId: 'canvas-crop-during-hydration',
        hydrate: (item) => hydrations.get(item.id)!.promise
      })
      await waitFor(() => expect(result.current.items).toHaveLength(2))

      const crop = { x: 10, y: 10, width: 100, height: 50 }
      act(() => {
        result.current.setItemsWithHistory((prev) =>
          prev.map((item) => {
            if (item.id === cropped.id) return { ...item, crop }
            if (item.id !== replaced.id) return item
            return {
              ...item,
              src: 'blob:edited-b',
              image: newPicture,
              sourceWidth: 64,
              sourceHeight: 64
            } as CanvasItem
          })
        )
      })
      await act(async () => {
        for (const item of [cropped, replaced]) {
          hydrations.get(item.id)!.resolve({
            ...item,
            image: storedPicture,
            sourceWidth: 320,
            sourceHeight: 180
          })
        }
        await Promise.resolve()
      })

      await waitFor(() =>
        expect((result.current.items[0] as CanvasImageItem).image).toBe(storedPicture)
      )
      // Same source and no picture yet: the picture arrives, the crop stays.
      expect(result.current.items[0]).toMatchObject({
        src: 'blob:stored-a',
        crop,
        sourceWidth: 320,
        sourceHeight: 180
      })
      // Another source: the hydration of the stored one is not applied.
      expect(result.current.items[1]).toMatchObject({
        src: 'blob:edited-b',
        sourceWidth: 64,
        sourceHeight: 64
      })
      expect((result.current.items[1] as CanvasImageItem).image).toBe(newPicture)
    })

    it('saves an edit made while the images hydrate before it answers a save request', async () => {
      const canvasId = 'canvas-save-request-during-hydration'
      const restoredItem = createImageItem({ id: 'requested-while-hydrating' })
      const hydration = createDeferred<CanvasImageItem | null>()
      mockLoadCanvasItems.mockResolvedValue(storedBoard([restoredItem]))
      const { result } = renderBoard({ canvasId, hydrate: () => hydration.promise })
      await waitFor(() => expect(result.current.items).toHaveLength(1))
      mockSaveCanvasItems.mockClear()
      act(() => {
        result.current.setItemsWithHistory((prev) => prev.map((item) => ({ ...item, y: 321 })))
      })

      await act(async () => {
        requestUnsavedSave?.('save-during-hydration')
        await Promise.resolve()
      })
      // Not answered while the board still loads: the edit is not saved yet.
      expect(mockReportUnsavedSaveResult).not.toHaveBeenCalled()
      expect(mockSaveCanvasItems).not.toHaveBeenCalled()

      await act(async () => {
        hydration.resolve({ ...restoredItem, image: document.createElement('img') })
        await hydration.promise
      })
      await waitFor(() =>
        expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
          requestId: 'save-during-hydration',
          success: true
        })
      )
      expect(mockSaveCanvasItems).toHaveBeenCalledWith(
        [expect.objectContaining({ id: restoredItem.id, y: 321 })],
        canvasId,
        [],
        [],
        null,
        expect.anything()
      )
      expect(mockSaveCanvasItems.mock.invocationCallOrder[0]).toBeLessThan(
        mockReportUnsavedSaveResult.mock.invocationCallOrder[0]
      )
    })
  })

  describe('the save coordinator when a board leaves the page', () => {
    async function editBoard(
      rendered: ReturnType<typeof renderBoard>,
      itemId: string,
      title: string
    ) {
      act(() => rendered.result.current.setItems([createImageItem({ id: itemId })]))
      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({ dirty: true, title })
      )
    }

    // Leaves the page with an edit whose saves fail (an autosave before the
    // unmount, if any, fails as well), and waits until that failure is in.
    async function leaveWithFailedSave(canvasId: string, title: string) {
      mockSaveCanvasItems.mockRejectedValue(new Error('disk full'))
      const rendered = renderBoard({ canvasId, documentTitle: title })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledWith(canvasId))
      await editBoard(rendered, `${canvasId}-image`, title)
      rendered.unmount()
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [expect.objectContaining({ id: `${canvasId}-image` })],
          canvasId,
          [],
          [],
          null,
          expect.anything()
        )
      )
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({ dirty: true, title })
      expect(removeUnsavedSaveListener).not.toHaveBeenCalled()
    }

    it('keeps the window dirty until the final save of a board that left the page has finished', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      const finalSave = createDeferred<void>()
      mockSaveCanvasItems.mockReturnValue(finalSave.promise)
      const rendered = renderBoard({ canvasId: 'canvas-leave-pending', documentTitle: 'Board A' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalled())
      await editBoard(rendered, 'leave-pending-image', 'Board A')
      mockSetUnsavedDocumentState.mockClear()

      rendered.unmount()
      await waitFor(() =>
        expect(mockSaveCanvasItems).toHaveBeenCalledWith(
          [expect.objectContaining({ id: 'leave-pending-image' })],
          'canvas-leave-pending',
          [],
          [],
          null,
          expect.anything()
        )
      )
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      expect(unsavedDirtyValues()).not.toContain(false)
      expect(removeUnsavedSaveListener).not.toHaveBeenCalled()

      await act(async () => {
        finalSave.resolve()
        await finalSave.promise
      })
      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
          dirty: false,
          title: 'Board A'
        })
      )
      // false only once, at the end.
      expect(unsavedDirtyValues().indexOf(false)).toBe(unsavedDirtyValues().length - 1)
      expect(removeUnsavedSaveListener).not.toHaveBeenCalled()
    })

    it('answers at once a save request that comes after the final save finished, with no board on the page', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      const finalSave = createDeferred<void>()
      mockSaveCanvasItems.mockReturnValue(finalSave.promise)
      const rendered = renderBoard({ canvasId: 'canvas-leave-prompt', documentTitle: 'Board A' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalled())
      await editBoard(rendered, 'leave-prompt-image', 'Board A')

      // The board leaves with its final save in flight: the close prompt reads dirty: true.
      rendered.unmount()
      await waitFor(() => expect(mockSaveCanvasItems).toHaveBeenCalled())
      expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
        dirty: true,
        title: 'Board A'
      })

      // The save finishes while the prompt is open.
      await act(async () => {
        finalSave.resolve()
        await finalSave.promise
      })
      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
          dirty: false,
          title: 'Board A'
        })
      )
      const savesBefore = mockSaveCanvasItems.mock.calls.length

      // The user answers the prompt: the request is answered at once, nothing is saved again.
      expect(requestUnsavedSave).not.toBeNull()
      await act(async () => {
        requestUnsavedSave?.('save-after-final-save')
        for (let index = 0; index < 10; index += 1) await Promise.resolve()
      })
      expect(mockReportUnsavedSaveResult).toHaveBeenCalledExactlyOnceWith({
        requestId: 'save-after-final-save',
        success: true
      })
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(savesBefore)
    })

    it('retries a failed final save on a save request and reports success when the retry works', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      await leaveWithFailedSave('canvas-leave-retry', 'Board A')
      const savesBefore = mockSaveCanvasItems.mock.calls.length
      mockSaveCanvasItems.mockResolvedValue(undefined)
      mockSetUnsavedDocumentState.mockClear()

      await act(async () => {
        requestUnsavedSave?.('save-after-leave')
      })
      await waitFor(() =>
        expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
          requestId: 'save-after-leave',
          success: true
        })
      )
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(savesBefore + 1)
      expect(mockSaveCanvasItems.mock.calls[savesBefore][0]).toEqual([
        expect.objectContaining({ id: 'canvas-leave-retry-image' })
      ])
      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
          dirty: false,
          title: 'Board A'
        })
      )
      const cleanAt =
        mockSetUnsavedDocumentState.mock.invocationCallOrder[unsavedDirtyValues().indexOf(false)]
      expect(mockReportUnsavedSaveResult.mock.invocationCallOrder[0]).toBeLessThan(cleanAt)
      expect(removeUnsavedSaveListener).not.toHaveBeenCalled()
    })

    it('reports at once a failure naming the board when the retry fails too', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      await leaveWithFailedSave('canvas-leave-fails', 'Board A')
      const savesBefore = mockSaveCanvasItems.mock.calls.length

      await act(async () => {
        requestUnsavedSave?.('save-after-failed-leave')
      })
      await waitFor(() => expect(mockReportUnsavedSaveResult).toHaveBeenCalledTimes(1))
      const [report] = mockReportUnsavedSaveResult.mock.calls[0] as [
        { requestId: string; success: boolean; error?: string }
      ]
      expect(report).toMatchObject({ requestId: 'save-after-failed-leave', success: false })
      expect(report.error).toContain('Board A')
      expect(report.error).toContain('disk full')
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(savesBefore + 1)
      expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
        dirty: true,
        title: 'Board A'
      })
    })

    it('names the board that left with a failed save while another board is on the page', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      const boardB = renderBoard({ canvasId: 'canvas-stays-b', documentTitle: 'Board B' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledWith('canvas-stays-b'))
      await leaveWithFailedSave('canvas-leaves-a', 'Board A')

      await act(async () => {
        requestUnsavedSave?.('save-with-b-mounted')
      })
      await waitFor(() => expect(mockReportUnsavedSaveResult).toHaveBeenCalledTimes(1))
      const [report] = mockReportUnsavedSaveResult.mock.calls[0] as [
        { requestId: string; success: boolean; error?: string }
      ]
      expect(report).toMatchObject({ requestId: 'save-with-b-mounted', success: false })
      expect(report.error).toContain('Board A')
      expect(report.error).not.toContain('Board B')
      // One listener answers for every board.
      expect(window.win.onRequestUnsavedSave).toHaveBeenCalledTimes(1)
      boardB.unmount()
    })

    it('retries the save of a board that left unsaved before it opens again, then restores', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      await leaveWithFailedSave('canvas-reopen', 'Board A')
      mockSaveCanvasItems.mockResolvedValue(undefined)
      const savesBefore = mockSaveCanvasItems.mock.calls.length
      const loadsBefore = mockLoadCanvasItems.mock.calls.length

      const reopened = renderBoard({ canvasId: 'canvas-reopen', documentTitle: 'Board A' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledTimes(loadsBefore + 1))
      expect(mockSaveCanvasItems).toHaveBeenCalledTimes(savesBefore + 1)
      expect(mockSaveCanvasItems.mock.invocationCallOrder[savesBefore]).toBeLessThan(
        mockLoadCanvasItems.mock.invocationCallOrder[loadsBefore]
      )
      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
          dirty: false,
          title: 'Board A'
        })
      )
      reopened.unmount()
    })

    it('does not leave the window dirty when a board that left unsaved opens again with no edits', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      await leaveWithFailedSave('canvas-reopen-fails', 'Board A')
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const loadsBefore = mockLoadCanvasItems.mock.calls.length

      const reopened = renderBoard({ canvasId: 'canvas-reopen-fails', documentTitle: 'Board A' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledTimes(loadsBefore + 1))
      await waitFor(() =>
        expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
          dirty: false,
          title: 'Board A'
        })
      )
      // The retry before the restore failed: logged, and the entry is released.
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('could not be saved before it opened again'),
        expect.any(Error)
      )
      await act(async () => {
        requestUnsavedSave?.('save-after-reopen')
      })
      await waitFor(() =>
        expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
          requestId: 'save-after-reopen',
          success: true
        })
      )
      reopened.unmount()
    })

    it('publishes dirty: false and keeps answering when the last board leaves with nothing pending', async () => {
      mockLoadCanvasItems.mockResolvedValue(storedBoard([]))
      const { unmount } = renderBoard({ canvasId: 'canvas-leave-clean', documentTitle: 'Board E' })
      await waitFor(() => expect(mockLoadCanvasItems).toHaveBeenCalledWith('canvas-leave-clean'))
      await waitFor(() => expect(requestUnsavedSave).not.toBeNull())
      mockSetUnsavedDocumentState.mockClear()

      unmount()

      expect(mockSetUnsavedDocumentState).toHaveBeenLastCalledWith({
        dirty: false,
        title: 'Board E'
      })
      expect(removeUnsavedSaveListener).not.toHaveBeenCalled()
      await act(async () => {
        requestUnsavedSave?.('save-after-clean-leave')
      })
      await waitFor(() =>
        expect(mockReportUnsavedSaveResult).toHaveBeenCalledWith({
          requestId: 'save-after-clean-leave',
          success: true
        })
      )
      expect(mockSaveCanvasItems).not.toHaveBeenCalled()
    })
  })
})
