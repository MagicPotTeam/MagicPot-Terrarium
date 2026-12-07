import { act, renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CANVAS_HISTORY_LIMIT } from './canvasHistory'
import { createCanvasProvenCropRegistry } from './canvasProvenCropRegistry'
import { useCanvasAssetIntake } from './useCanvasAssetIntake'
import { useCanvasLayerRuntime } from './useCanvasLayerRuntime'
import { useCanvasMediaRuntime } from './useCanvasMediaRuntime'
import { useProjectCanvasPageRuntimeState } from './useProjectCanvasPageRuntimeState'

import type { CanvasImageItem, CanvasItem, CanvasTextItem } from './types'

const makeText = (id: string, text: string): CanvasTextItem => ({
  id,
  type: 'text',
  text,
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
  zIndex: 0,
  locked: false
})

function buildElectronFile(name: string, type: string, fullPath: string): File {
  const file = new File(['payload'], name, { type }) as File & { path?: string }
  file.path = fullPath
  return file
}

describe('history state transitions', () => {
  it('records one snapshot per edit under StrictMode and preserves edit order', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState(), {
      wrapper: StrictMode
    })
    const first = makeText('text', 'first')
    const second = makeText('text', 'second')

    act(() => {
      result.current.setItemsWithHistory([first])
      result.current.setItemsWithHistory([second])
    })

    expect(result.current.items).toEqual([second])
    expect(result.current.historyCount).toBe(2)
    expect(result.current.getUndoRedoItemLists()).toEqual([[], [first]])
    expect(result.current.historySteps.map((step) => [step.kind, step.state])).toEqual([
      ['open', 'past'],
      ['add-text', 'past'],
      ['edit', 'current']
    ])
  })

  it('undoes and redoes without duplicate or lost states', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState(), {
      wrapper: StrictMode
    })
    const first = makeText('text', 'first')
    const second = makeText('text', 'second')
    act(() => result.current.setItemsWithHistory([first]))
    act(() => result.current.setItemsWithHistory([second]))

    act(() => result.current.handleUndo())
    expect(result.current.items).toEqual([first])
    expect(result.current.historyCount).toBe(1)
    act(() => result.current.handleRedo())
    expect(result.current.items).toEqual([second])
    expect(result.current.historyCount).toBe(2)
  })

  it('never attaches the other source pixels when undoing or redoing an image replacement', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState(), {
      wrapper: StrictMode
    })
    const redImage = Object.assign(document.createElement('img'), {
      src: 'blob:red',
      rgba: new Uint8ClampedArray([255, 0, 0, 255])
    })
    const blueImage = Object.assign(document.createElement('img'), {
      src: 'blob:blue',
      rgba: new Uint8ClampedArray([0, 0, 255, 255])
    })
    const red: CanvasImageItem = {
      id: 'replaced-image',
      type: 'image',
      src: redImage.src,
      image: redImage,
      x: 0,
      y: 0,
      width: 100,
      height: 80,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      zIndex: 0,
      locked: false
    }
    const blue: CanvasImageItem = { ...red, src: blueImage.src, image: blueImage }
    const blueCopy: CanvasImageItem = { ...blue, id: 'blue-copy' }
    act(() => result.current.setItems([red, blueCopy]))
    act(() => result.current.setItemsWithHistory([blue, blueCopy]))

    act(() => result.current.handleUndo())
    const restoredRed = result.current.items[0] as CanvasImageItem
    expect(restoredRed.src).toBe(redImage.src)
    expect(restoredRed.image).toBeUndefined()
    // The renderer may decode the restored source again, but must not display the blue asset.
    act(() => result.current.setItems([{ ...restoredRed, image: redImage }, blueCopy]))
    expect((result.current.items[0] as CanvasImageItem).image).toBe(redImage)

    act(() => result.current.handleRedo())
    const restoredBlue = result.current.items[0] as CanvasImageItem
    expect(restoredBlue.src).toBe(blueImage.src)
    expect(restoredBlue.image).toBe(blueImage)
    expect((restoredBlue.image as typeof blueImage).rgba).toEqual(
      new Uint8ClampedArray([0, 0, 255, 255])
    )

    act(() => result.current.jumpToHistoryStep(0))
    const historyRed = result.current.items[0] as CanvasImageItem
    expect(historyRed.src).toBe(redImage.src)
    expect(historyRed.image).toBeUndefined()
  })
})

describe('History panel steps (jump, step names)', () => {
  const versions = ['v1', 'v2', 'v3', 'v4'].map((text) => makeText('text', text))
  const states = (steps: readonly { state: string }[]) => steps.map((step) => step.state)

  function editFourTimes() {
    const hook = renderHook(() => useProjectCanvasPageRuntimeState(), { wrapper: StrictMode })
    for (const version of versions) {
      act(() => hook.result.current.setItemsWithHistory([version]))
    }
    return hook
  }

  it('jumps back and forward like repeated undo and redo, in one revision each', () => {
    const { result } = editFourTimes()
    expect(result.current.historySteps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4])
    expect(states(result.current.historySteps)).toEqual(['past', 'past', 'past', 'past', 'current'])
    const revision = result.current.historyRevision
    act(() => result.current.setSelectedIds(new Set(['text'])))

    act(() => result.current.jumpToHistoryStep(1))
    expect(result.current.items).toEqual([versions[0]])
    expect(result.current.historyCount).toBe(1)
    expect(result.current.historyRevision).toBe(revision + 1)
    expect(result.current.selectedIds.size).toBe(0)
    // Undone steps stay listed after the current one until a new edit drops them.
    expect(states(result.current.historySteps)).toEqual([
      'past',
      'current',
      'future',
      'future',
      'future'
    ])
    expect(result.current.getUndoRedoItemLists()).toEqual([
      [],
      [versions[1]],
      [versions[2]],
      [versions[3]]
    ])

    act(() => result.current.jumpToHistoryStep(3))
    expect(result.current.items).toEqual([versions[2]])
    expect(result.current.historyCount).toBe(3)
    expect(result.current.historyRevision).toBe(revision + 2)
    expect(states(result.current.historySteps)).toEqual([
      'past',
      'past',
      'past',
      'current',
      'future'
    ])

    act(() => result.current.jumpToHistoryStep(0))
    expect(result.current.items).toEqual([])
    act(() => result.current.handleRedo())
    expect(result.current.items).toEqual([versions[0]])
    act(() => result.current.jumpToHistoryStep(4))
    expect(result.current.items).toEqual([versions[3]])
    expect(result.current.historyCount).toBe(4)
    expect(states(result.current.historySteps)).toEqual(['past', 'past', 'past', 'past', 'current'])
  })

  it('ignores the current row and rows that do not exist', () => {
    const { result } = editFourTimes()
    act(() => result.current.jumpToHistoryStep(2))
    const before = result.current
    for (const target of [2, -1, 5, 1.5, Number.NaN]) {
      act(() => result.current.jumpToHistoryStep(target))
      expect(result.current.items).toBe(before.items)
      expect(result.current.historySteps).toBe(before.historySteps)
      expect(result.current.historyRevision).toBe(before.historyRevision)
    }
  })

  it('a new edit after going back drops the undone steps', () => {
    const { result } = editFourTimes()
    act(() => result.current.jumpToHistoryStep(2))
    act(() => result.current.setItemsWithHistory([makeText('text', 'branch')]))

    expect(result.current.items).toEqual([makeText('text', 'branch')])
    expect(result.current.historySteps).toHaveLength(4)
    expect(states(result.current.historySteps)).toEqual(['past', 'past', 'past', 'current'])
    expect(result.current.getUndoRedoItemLists()).toEqual([[], [versions[0]], [versions[1]]])
    act(() => result.current.handleRedo())
    expect(result.current.items).toEqual([makeText('text', 'branch')])
  })

  it('moves each step name and time with its snapshot on undo, redo and jump', () => {
    const now = vi.spyOn(Date, 'now')
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    now.mockReturnValue(1000)
    act(() => result.current.setItemsWithHistory([makeText('a', 'a')], { kind: 'ai' }))
    now.mockReturnValue(2000)
    act(() =>
      result.current.setItemsWithHistory((prev) => [...prev, makeText('b', 'b')], {
        kind: 'quick-app',
        label: 'Upscale'
      })
    )
    now.mockReturnValue(3000)
    act(() =>
      result.current.setItemsWithHistory((prev) => prev.map((item) => ({ ...item, x: 40 })))
    )
    now.mockRestore()
    const named = (steps: typeof result.current.historySteps) =>
      steps.map(({ index, kind, label, at }) => ({ index, kind, label, at }))
    const all = named(result.current.historySteps)
    expect(all).toEqual([
      { index: 0, kind: 'open', label: undefined, at: undefined },
      { index: 1, kind: 'ai', label: undefined, at: 1000 },
      { index: 2, kind: 'quick-app', label: 'Upscale', at: 2000 },
      { index: 3, kind: 'move', label: undefined, at: 3000 }
    ])

    act(() => result.current.handleUndo())
    expect(named(result.current.historySteps)).toEqual(all)
    expect(result.current.items.map((item) => item.x)).toEqual([0, 0])
    act(() => result.current.jumpToHistoryStep(0))
    expect(named(result.current.historySteps)).toEqual(all)
    expect(result.current.items).toEqual([])
    act(() => result.current.handleRedo())
    act(() => result.current.jumpToHistoryStep(3))
    expect(named(result.current.historySteps)).toEqual(all)
    expect(result.current.items.map((item) => item.x)).toEqual([40, 40])
  })

  it('names unnamed steps from the change: add, move, transform, delete, clear', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    const note = makeText('note', 'n')
    act(() => result.current.setItemsWithHistory([note]))
    act(() => result.current.setItemsWithHistory([{ ...note, x: 10, y: 20 }]))
    act(() => result.current.setItemsWithHistory([{ ...note, x: 10, y: 20, width: 300 }]))
    act(() => result.current.setItemsWithHistory((prev) => [...prev, makeText('other', 'o')]))
    act(() => result.current.setItemsWithHistory((prev) => prev.slice(1)))
    act(() => result.current.setItemsWithHistory([]))
    expect(result.current.historySteps.map((step) => step.kind)).toEqual([
      'open',
      'add-text',
      'move',
      'transform',
      'add-text',
      'delete',
      'clear'
    ])
  })

  it('shows earlier steps instead of the opened board once the step limit drops it', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => {
      for (let index = 0; index < CANVAS_HISTORY_LIMIT; index += 1) {
        result.current.setItemsWithHistory([makeText('text', `version-${index}`)])
      }
    })
    expect(result.current.historySteps[0].kind).toBe('open')
    expect(result.current.historySteps).toHaveLength(CANVAS_HISTORY_LIMIT + 1)

    act(() => result.current.setItemsWithHistory([makeText('text', 'one more')]))
    expect(result.current.historyCount).toBe(CANVAS_HISTORY_LIMIT)
    expect(result.current.historySteps).toHaveLength(CANVAS_HISTORY_LIMIT + 1)
    expect(result.current.historySteps[0]).toEqual({ index: 0, kind: 'earlier', state: 'past' })

    // Jumping to the oldest held state and back keeps every step that is still held.
    act(() => result.current.jumpToHistoryStep(0))
    expect(result.current.items).toEqual([makeText('text', 'version-0')])
    expect(result.current.historySteps[0].state).toBe('current')
    act(() => result.current.jumpToHistoryStep(CANVAS_HISTORY_LIMIT))
    expect(result.current.items).toEqual([makeText('text', 'one more')])
    expect(result.current.historySteps).toHaveLength(CANVAS_HISTORY_LIMIT + 1)
  })
})

describe('loading a board (the Opened row)', () => {
  const stored = [makeText('stored-a', 'a'), makeText('stored-b', 'b')]
  const pasted = makeText('pasted', 'pasted while loading')

  function pasteThenLoad() {
    const hook = renderHook(() => useProjectCanvasPageRuntimeState(), { wrapper: StrictMode })
    // A paste while the stored board loads is a step whose snapshot is the empty board.
    act(() => hook.result.current.setItemsWithHistory((prev) => [...prev, pasted]))
    expect(hook.result.current.historyCount).toBe(1)
    const revision = hook.result.current.historyRevision
    act(() => hook.result.current.loadItems((current) => [...stored, ...current]))
    return { ...hook, revision }
  }

  it('sets the loaded items and starts the history there in one step', () => {
    const { result, revision } = pasteThenLoad()
    expect(result.current.items).toEqual([...stored, pasted])
    expect(result.current.historyCount).toBe(0)
    expect(result.current.getUndoRedoItemLists()).toEqual([])
    expect(result.current.historyRevision).toBe(revision + 1)
    expect(result.current.historySteps).toEqual([{ index: 0, kind: 'open', state: 'current' }])
  })

  it('never undoes or jumps to an empty board after the load', () => {
    const { result } = pasteThenLoad()
    act(() => result.current.handleUndo())
    expect(result.current.items).toEqual([...stored, pasted])
    act(() => result.current.jumpToHistoryStep(0))
    expect(result.current.items).toEqual([...stored, pasted])

    act(() => result.current.setItemsWithHistory((prev) => prev.slice(1)))
    act(() => result.current.handleUndo())
    expect(result.current.items).toEqual([...stored, pasted])
    act(() => result.current.handleRedo())
    act(() => result.current.jumpToHistoryStep(0))
    expect(result.current.items).toEqual([...stored, pasted])
    expect(result.current.items).not.toEqual([])
  })

  it('drops the redo stack and a truncated history', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => {
      for (let index = 0; index <= CANVAS_HISTORY_LIMIT; index += 1) {
        result.current.setItemsWithHistory([makeText('text', `version-${index}`)])
      }
    })
    act(() => result.current.handleUndo())
    expect(result.current.historySteps[0].kind).toBe('earlier')
    act(() => result.current.loadItems(stored))
    expect(result.current.items).toEqual(stored)
    expect(result.current.historySteps).toEqual([{ index: 0, kind: 'open', state: 'current' }])
    act(() => result.current.handleRedo())
    expect(result.current.items).toEqual(stored)
  })

  it('changes nothing when the board is already loaded as given', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => result.current.loadItems(stored))
    const before = result.current
    act(() => result.current.loadItems((current) => current))
    expect(result.current.items).toBe(before.items)
    expect(result.current.historyRevision).toBe(before.historyRevision)
  })
})

describe('crop source records outside the undo history (F2 part 3)', () => {
  const RECORD = {
    version: 1 as const,
    origin: 'confirm' as const,
    width: 400,
    height: 300,
    sizeBytes: 5000,
    sha256: 'cd'.repeat(32)
  }
  const CROP_A = { x: 10, y: 20, width: 100, height: 80 }
  const image = (overrides: Partial<CanvasImageItem> = {}): CanvasImageItem => ({
    id: 'image',
    type: 'image',
    src: 'local-media:///C:/images/source.png',
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 0,
    locked: false,
    sourceWidth: 400,
    sourceHeight: 300,
    ...overrides
  })
  // What the confirm read attests: crop A on these bytes, nothing else.
  const attestCropA = (item: CanvasItem): CanvasItem =>
    item.type === 'image' &&
    item.src === 'local-media:///C:/images/source.png' &&
    item.cropSource === undefined &&
    item.crop?.x === CROP_A.x &&
    item.crop?.y === CROP_A.y &&
    item.crop?.width === CROP_A.width &&
    item.crop?.height === CROP_A.height
      ? { ...item, cropSource: RECORD }
      : item
  const recordOf = (items: unknown[]) => (items[0] as CanvasImageItem).cropSource

  it('keeps a record that landed after a move when the move is undone', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState(), {
      wrapper: StrictMode
    })
    act(() => result.current.setItemsWithHistory([image()]))
    act(() => result.current.setItemsWithHistory([image({ crop: CROP_A })]))
    // The read is still running; the user moves the item.
    act(() => result.current.setItemsWithHistory([image({ crop: CROP_A, x: 50 })]))
    act(() => result.current.attestItems(attestCropA))
    expect(recordOf(result.current.items)).toEqual(RECORD)

    act(() => result.current.handleUndo())
    expect((result.current.items[0] as CanvasImageItem).x).toBe(0)
    expect(recordOf(result.current.items)).toEqual(RECORD)
    act(() => result.current.handleUndo())
    expect((result.current.items[0] as CanvasImageItem).crop).toBeUndefined()
    expect(recordOf(result.current.items)).toBeUndefined()
    act(() => result.current.handleRedo())
    act(() => result.current.handleRedo())
    expect((result.current.items[0] as CanvasImageItem).x).toBe(50)
    expect(recordOf(result.current.items)).toEqual(RECORD)
  })

  it('keeps a record that lands while the crop is undone, for the redo', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => result.current.setItemsWithHistory([image()]))
    act(() => result.current.setItemsWithHistory([image({ crop: CROP_A })]))
    act(() => result.current.handleUndo())
    act(() => result.current.attestItems(attestCropA))
    expect(recordOf(result.current.items)).toBeUndefined()

    act(() => result.current.handleRedo())
    expect(recordOf(result.current.items)).toEqual(RECORD)
  })

  it('never attaches a record to a snapshot that shows another crop or source', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => result.current.setItemsWithHistory([image({ crop: { ...CROP_A, x: 11 } })]))
    act(() =>
      result.current.setItemsWithHistory([
        image({ crop: CROP_A, src: 'local-media:///C:/other.png' })
      ])
    )
    act(() => result.current.setItemsWithHistory([image({ crop: CROP_A })]))
    act(() => result.current.attestItems(attestCropA))
    act(() => result.current.handleUndo())
    expect(recordOf(result.current.items)).toBeUndefined()
    act(() => result.current.handleUndo())
    expect(recordOf(result.current.items)).toBeUndefined()
  })

  it('leaves the history, its step names and its revision alone', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => result.current.setItemsWithHistory([image()]))
    act(() => result.current.setItemsWithHistory([image({ crop: CROP_A })]))
    act(() => result.current.setItemsWithHistory([image({ crop: CROP_A, x: 50 })]))
    act(() => result.current.jumpToHistoryStep(2))
    const steps = result.current.historySteps
    expect(steps.map((step) => step.state)).toEqual(['past', 'past', 'current', 'future'])
    const revision = result.current.historyRevision
    const count = result.current.historyCount

    // A no-op attestation changes nothing at all.
    const before = result.current
    act(() => result.current.attestItems((item) => item))
    expect(result.current).toBe(before)

    act(() => result.current.attestItems(attestCropA))
    expect(result.current.historySteps).toBe(steps)
    expect(result.current.historyRevision).toBe(revision)
    expect(result.current.historyCount).toBe(count)
    expect(recordOf(result.current.items)).toEqual(RECORD)
  })
})

describe('crop source records follow the source (review of F2)', () => {
  const RECORD = {
    version: 1 as const,
    origin: 'confirm' as const,
    width: 400,
    height: 300,
    sizeBytes: 5000,
    sha256: 'cd'.repeat(32)
  }
  const crop = { x: 10, y: 20, width: 100, height: 80 }
  const image = (overrides: Partial<CanvasImageItem> = {}): CanvasImageItem => ({
    id: 'image',
    type: 'image',
    src: 'local-media:///C:/images/source.png',
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 0,
    locked: false,
    sourceWidth: 400,
    sourceHeight: 300,
    crop,
    cropSource: RECORD,
    ...overrides
  })
  const only = (items: CanvasItem[]) => items[0] as CanvasImageItem
  const withSrc = (src: string) => (prev: CanvasItem[]) =>
    prev.map((item) => (item.type === 'image' ? { ...item, src } : item))

  it('drops a record that an edit or a set carries to another source, and keeps it otherwise', () => {
    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => result.current.setItemsWithHistory([makeText('note', 'n'), image()]))
    act(() => result.current.setItemsWithHistory((prev) => [prev[1], prev[0]]))
    // A move keeps it.
    act(() => result.current.setItemsWithHistory((prev) => prev.map((item) => ({ ...item, x: 5 }))))
    expect(only(result.current.items).cropSource).toBe(RECORD)

    act(() => result.current.setItemsWithHistory(withSrc('local-media:///C:/images/other.png')))
    expect(only(result.current.items)).toEqual(
      expect.objectContaining({ src: 'local-media:///C:/images/other.png', crop })
    )
    expect(only(result.current.items)).not.toHaveProperty('cropSource')
    // Undo shows the proven source again, with its record; redo does not.
    act(() => result.current.handleUndo())
    expect(only(result.current.items).cropSource).toBe(RECORD)
    act(() => result.current.handleRedo())
    expect(only(result.current.items)).not.toHaveProperty('cropSource')

    act(() => result.current.setItems([image()]))
    act(() => result.current.setItems(withSrc('local-media:///C:/images/third.png')))
    expect(only(result.current.items)).not.toHaveProperty('cropSource')
    // Items that arrive with their own record (a board load) keep it.
    const loaded = image({ src: 'local-media:///C:/images/third.png', cropSource: { ...RECORD } })
    act(() => result.current.setItems([loaded]))
    expect(only(result.current.items)).toBe(loaded)
  })

  it('never lets an item take the PNG of another long source with the same sampled key', () => {
    // Two 4 MiB data: sources that differ only between the sampled windows.
    const first = `data:image/png;base64,${'A'.repeat(4 * 1024 * 1024)}`
    const second = `${first.slice(0, 8000)}B${first.slice(8001)}`
    const registry = createCanvasProvenCropRegistry(
      {},
      { create: () => 'blob:proven-first', revoke: vi.fn() }
    )
    const proven = image({ src: first })
    expect(
      registry.register(proven, new Blob(['first-crop'], { type: 'image/png' }), crop)
    ).not.toBeNull()
    // The sampled key alone does not tell the two sources apart.
    expect(registry.lookup({ ...proven, src: second })).not.toBeNull()

    const { result } = renderHook(() => useProjectCanvasPageRuntimeState())
    act(() => result.current.setItems([proven]))
    act(() => result.current.setItemsWithHistory(withSrc(second)))
    const shown = only(result.current.items)
    expect(shown.src).toBe(second)
    expect(registry.lookup(shown)).toBeNull()
    expect(registry.lookupPng(shown)).toBeNull()
  })
})

describe('useProjectCanvasPageRuntimeState model split undo flow', () => {
  const notifyError = vi.fn()
  const notifyWarning = vi.fn()
  const notifySuccess = vi.fn()

  beforeEach(() => {
    notifyError.mockReset()
    notifyWarning.mockReset()
    notifySuccess.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('skips selectedIds updates only when a new Set preserves identical members and order', () => {
    let renderCount = 0
    const { result } = renderHook(() => {
      renderCount += 1
      return useProjectCanvasPageRuntimeState()
    })

    expect(renderCount).toBe(1)

    act(() => {
      result.current.setSelectedIds(new Set(['image-a', 'image-b']))
    })

    expect(renderCount).toBe(2)
    const selectedIds = result.current.selectedIds
    const selectedIdsRefCurrent = result.current.selectedIdsRef.current

    act(() => {
      result.current.setSelectedIds(new Set(['image-a', 'image-b']))
    })

    expect(renderCount).toBe(2)
    expect(result.current.selectedIds).toBe(selectedIds)
    expect(result.current.selectedIdsRef.current).toBe(selectedIdsRefCurrent)

    act(() => {
      result.current.setSelectedIds(new Set(['image-b', 'image-a']))
    })

    expect(renderCount).toBe(3)
    expect(result.current.selectedIds).not.toBe(selectedIds)
    expect(result.current.selectedIdsRef.current).not.toBe(selectedIdsRefCurrent)
    expect([...result.current.selectedIds]).toEqual(['image-b', 'image-a'])
  })

  it('stores canonical local-media URLs for imported local files, videos, and models', async () => {
    const nextZIndexRef = { current: 1 }
    const setGroups = vi.fn()
    const setGroupBranches = vi.fn()
    const originalElectronFile = window.electronFile
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: {
        authorizeLocalMediaFile: vi.fn(
          async (file: File) => (file as File & { path?: string }).path ?? ''
        )
      }
    })
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectUrlMock = vi.fn((value: Blob | MediaSource) => {
      const fileName = value instanceof File ? value.name : 'asset'
      return `blob:mock-${fileName}`
    })
    const revokeObjectUrlMock = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlMock
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlMock
    })
    const originalCreateElement = document.createElement.bind(document)
    let metadataCallback: (() => void) | null = null
    const metadataVideo = {
      preload: '',
      get onloadedmetadata() {
        return metadataCallback
      },
      set onloadedmetadata(value: (() => void) | null) {
        metadataCallback = value
      },
      onerror: null as null | (() => void),
      videoWidth: 1280,
      videoHeight: 720,
      _src: '',
      set src(value: string) {
        this._src = value
      },
      get src() {
        return this._src
      }
    }
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions
    ) => {
      if (tagName === 'video') {
        return metadataVideo as unknown as HTMLVideoElement
      }
      return originalCreateElement(tagName, options)
    }) as typeof document.createElement)

    try {
      const { result } = renderHook(() => {
        const runtime = useProjectCanvasPageRuntimeState()
        const mediaRuntime = useCanvasMediaRuntime({
          canvasActiveRef: { current: true },
          items: runtime.items,
          lastClickedIdRef: runtime.lastClickedIdRef,
          setItems: runtime.setItems,
          setSelectedIds: runtime.setSelectedIds,
          setTool: runtime.setTool
        })
        const assetIntake = useCanvasAssetIntake({
          getCenterPosition: () => ({ x: 100, y: 120 }),
          getCanvasPointFromClient: () => null,
          nextZIndexRef,
          setItemsWithHistory: runtime.setItemsWithHistory,
          setGroups,
          setGroupBranches,
          setSelectedIds: runtime.setSelectedIds,
          setTool: runtime.setTool,
          notifyError,
          notifyWarning,
          notifySuccess,
          activateModel3DRender: mediaRuntime.activateModel3DRender
        })

        return {
          ...runtime,
          ...assetIntake
        }
      })

      await act(async () => {
        await result.current.addFileToCanvas(
          buildElectronFile('brief.md', 'text/markdown', 'C:/MagicPot/brief.md')
        )
        await result.current.addModel3DToCanvas(
          buildElectronFile('scene.glb', 'model/gltf-binary', 'C:/MagicPot/scene.glb')
        )
        result.current.addVideoToCanvas(
          buildElectronFile('clip.mp4', 'video/mp4', 'C:/MagicPot/clip.mp4')
        )
        await Promise.resolve()
      })
      await vi.waitFor(() => expect(metadataCallback).toBeTypeOf('function'))
      await act(async () => {
        metadataCallback?.()
      })
      await vi.waitFor(() =>
        expect(result.current.items.some((item) => item.type === 'video')).toBe(true)
      )

      expect(result.current.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'file',
            src: 'local-media:///C:/MagicPot/brief.md',
            fileName: 'brief.md'
          }),
          expect.objectContaining({
            type: 'model3d',
            src: 'local-media:///C:/MagicPot/scene.glb',
            fileName: 'scene.glb'
          }),
          expect.objectContaining({
            type: 'video',
            src: 'local-media:///C:/MagicPot/clip.mp4',
            fileName: 'clip.mp4'
          })
        ])
      )
      expect(createObjectUrlMock).toHaveBeenCalled()
      expect(revokeObjectUrlMock).toHaveBeenCalledWith('blob:mock-clip.mp4')
    } finally {
      Object.defineProperty(window, 'electronFile', {
        configurable: true,
        value: originalElectronFile
      })
      createElementSpy.mockRestore()
      if (originalCreateObjectURL) {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          writable: true,
          value: originalCreateObjectURL
        })
      } else {
        delete (URL as Partial<typeof URL>).createObjectURL
      }
      if (originalRevokeObjectURL) {
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          writable: true,
          value: originalRevokeObjectURL
        })
      } else {
        delete (URL as Partial<typeof URL>).revokeObjectURL
      }
    }
  })

  it('keeps blob URLs for imported files that do not expose an Electron path', async () => {
    const nextZIndexRef = { current: 1 }
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const createObjectUrlMock = vi.fn(() => 'blob:mock-transient-file')
    const revokeObjectUrlMock = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlMock
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlMock
    })

    try {
      const { result } = renderHook(() => {
        const runtime = useProjectCanvasPageRuntimeState()
        const assetIntake = useCanvasAssetIntake({
          getCenterPosition: () => ({ x: 100, y: 120 }),
          getCanvasPointFromClient: () => null,
          nextZIndexRef,
          setItemsWithHistory: runtime.setItemsWithHistory,
          setGroups: vi.fn(),
          setGroupBranches: vi.fn(),
          setSelectedIds: runtime.setSelectedIds,
          setTool: runtime.setTool,
          notifyError,
          notifyWarning,
          notifySuccess
        })

        return {
          ...runtime,
          ...assetIntake
        }
      })

      await act(async () => {
        await result.current.addFileToCanvas(
          new File(['# fallback'], 'fallback.md', {
            type: 'text/markdown'
          })
        )
      })

      expect(result.current.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'file',
            src: 'blob:mock-transient-file',
            fileName: 'fallback.md'
          })
        ])
      )
    } finally {
      if (originalCreateObjectURL) {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          writable: true,
          value: originalCreateObjectURL
        })
      } else {
        delete (URL as Partial<typeof URL>).createObjectURL
      }
      if (originalRevokeObjectURL) {
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          writable: true,
          value: originalRevokeObjectURL
        })
      } else {
        delete (URL as Partial<typeof URL>).revokeObjectURL
      }
    }
  })

  it('keeps split model items when undoing a drag commit before deferred activation settles', () => {
    vi.useFakeTimers()

    const canvasContainer = document.createElement('div')
    Object.defineProperty(canvasContainer, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 0,
        top: 0,
        right: 1200,
        bottom: 800,
        width: 1200,
        height: 800
      })
    })

    const canvasActiveRef = { current: true }
    const nextZIndexRef = { current: 1 }
    const lastViewportPointRef = { current: null as { x: number; y: number } | null }
    const tryHandleCanvasExternalDropRef = {
      current: vi.fn(() => false)
    }

    const { result } = renderHook(() => {
      const runtime = useProjectCanvasPageRuntimeState()
      const mediaRuntime = useCanvasMediaRuntime({
        canvasActiveRef,
        items: runtime.items,
        lastClickedIdRef: runtime.lastClickedIdRef,
        setItems: runtime.setItems,
        setSelectedIds: runtime.setSelectedIds,
        setTool: runtime.setTool
      })
      const assetIntake = useCanvasAssetIntake({
        getCenterPosition: () => ({ x: 100, y: 120 }),
        getCanvasPointFromClient: () => null,
        nextZIndexRef,
        setItemsWithHistory: runtime.setItemsWithHistory,
        setGroups: runtime.setGroups,
        setGroupBranches: runtime.setGroupBranches,
        setSelectedIds: runtime.setSelectedIds,
        setTool: runtime.setTool,
        notifyError,
        notifyWarning,
        notifySuccess,
        activateModel3DRender: mediaRuntime.activateModel3DRender
      })
      const layerRuntime = useCanvasLayerRuntime({
        canvasContainerRef: { current: canvasContainer },
        lastViewportPointRef,
        selectedIds: runtime.selectedIds,
        setItems: runtime.setItems,
        setItemsWithHistory: runtime.setItemsWithHistory,
        setSelectedIds: runtime.setSelectedIds,
        tryHandleCanvasExternalDropRef
      })

      return {
        ...runtime,
        ...assetIntake,
        ...layerRuntime
      }
    })

    act(() => {
      result.current.addModel3DUrlToCanvas('https://example.com/split-a.fbx', {
        fileName: 'split-a.fbx',
        offsetX: -80,
        select: false
      })
      result.current.addModel3DUrlToCanvas('https://example.com/split-b.fbx', {
        fileName: 'split-b.fbx',
        offsetX: 80,
        select: true
      })
    })

    expect(result.current.items.map((item) => item.id)).toHaveLength(2)
    expect(result.current.items.every((item) => item.type === 'model3d')).toBe(true)

    const draggedItem = result.current.items[0]

    act(() => {
      result.current.handleDragEnd(draggedItem.id, draggedItem.x + 48, draggedItem.y + 24)
    })

    expect(result.current.items.find((item) => item.id === draggedItem.id)).toMatchObject({
      x: draggedItem.x + 48,
      y: draggedItem.y + 24
    })

    act(() => {
      result.current.handleUndo()
    })

    expect(result.current.items.map((item) => item.id)).toEqual([
      draggedItem.id,
      result.current.items[1]?.id ?? ''
    ])
    expect(result.current.items.find((item) => item.id === draggedItem.id)).toMatchObject({
      x: draggedItem.x,
      y: draggedItem.y,
      type: 'model3d'
    })
    expect(result.current.items).toHaveLength(2)
  })
})
