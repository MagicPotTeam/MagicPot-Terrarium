// The window's canvas save coordinator: unsaved state, the save request
// before the window closes, and boards that left the page unsaved.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UnsavedDocumentState, UnsavedSaveResult } from '@shared/utils/utilWindow'
import {
  publishCanvasUnsavedState,
  registerCanvasSaveParticipant,
  rememberPendingCanvasSave,
  resetCanvasSaveCoordinatorForTests,
  retryRetainedCanvasSaveBeforeReopen,
  waitForPendingCanvasSave,
  type CanvasSaveParticipant
} from './canvasPendingSaves'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve
    reject = innerReject
  })
  return { promise, resolve, reject }
}

const flush = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

type FakeBoard = CanvasSaveParticipant & {
  dirty: boolean
  loading: boolean
  saveError: Error | null
  /** The save resolves but the board changed meanwhile. */
  changesDuringSave: boolean
  saves: number
}

// Saves like the hook: a run is remembered as pending, success clears dirty.
function fakeBoard(canvasId: string, title: string, dirty = false): FakeBoard {
  const board: FakeBoard = {
    canvasId,
    dirty,
    loading: false,
    saveError: null,
    changesDuringSave: false,
    saves: 0,
    getTitle: () => title,
    isDirty: () => board.dirty,
    canRetain: () => !board.loading,
    save: () => {
      board.saves += 1
      if (!board.dirty) return Promise.resolve()
      const run = (async () => {
        await Promise.resolve()
        if (board.saveError) throw board.saveError
        board.dirty = board.changesDuringSave
      })()
      rememberPendingCanvasSave(canvasId, run)
      return run
    }
  }
  return board
}

let requestSave: ((requestId: string) => void) | null = null
const setUnsavedDocumentState = vi.fn<(state: UnsavedDocumentState) => Promise<void>>()
const reportUnsavedSaveResult = vi.fn<(result: UnsavedSaveResult) => Promise<void>>()
const removeListener = vi.fn()
// Like the preload bridge: a removed listener receives no request any more.
const onRequestUnsavedSave = vi.fn((callback: (requestId: string) => void) => {
  requestSave = callback
  return () => {
    removeListener()
    if (requestSave === callback) requestSave = null
  }
})

const lastState = () => setUnsavedDocumentState.mock.calls.at(-1)?.[0]

async function answer(requestId: string): Promise<UnsavedSaveResult> {
  expect(requestSave).not.toBeNull()
  requestSave?.(requestId)
  await vi.waitFor(() => expect(reportUnsavedSaveResult).toHaveBeenCalled())
  return reportUnsavedSaveResult.mock.calls.at(-1)![0]
}

describe('canvas save coordinator', () => {
  beforeEach(() => {
    resetCanvasSaveCoordinatorForTests()
    requestSave = null
    setUnsavedDocumentState.mockReset().mockResolvedValue(undefined)
    reportUnsavedSaveResult.mockReset().mockResolvedValue(undefined)
    removeListener.mockReset()
    onRequestUnsavedSave.mockClear()
    window.win = {
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      isMaximized: vi.fn(async () => false),
      close: vi.fn(),
      setUnsavedDocumentState,
      reportUnsavedSaveResult,
      onRequestUnsavedSave,
      onMaximizeChanged: vi.fn(() => vi.fn())
    }
  })

  afterEach(() => {
    resetCanvasSaveCoordinatorForTests()
    vi.restoreAllMocks()
  })

  it('adds the listener with the first board and keeps it, publishing dirty: false, when none is left', async () => {
    expect(onRequestUnsavedSave).not.toHaveBeenCalled()
    const unregisterA = registerCanvasSaveParticipant(fakeBoard('a', 'Board A'))
    const unregisterB = registerCanvasSaveParticipant(fakeBoard('b', 'Board B'))
    expect(onRequestUnsavedSave).toHaveBeenCalledTimes(1)
    expect(lastState()).toEqual({ dirty: false, title: 'Board A' })

    unregisterA()
    unregisterB()
    expect(lastState()).toEqual({ dirty: false, title: 'Board B' })

    // Unregistering twice changes nothing.
    unregisterB()
    expect(removeListener).not.toHaveBeenCalled()
    expect(await answer('close-empty')).toEqual({ requestId: 'close-empty', success: true })

    // A board that opens later uses the same listener.
    registerCanvasSaveParticipant(fakeBoard('c', 'Board C'))
    expect(onRequestUnsavedSave).toHaveBeenCalledTimes(1)
  })

  it('answers a request at once when the final save finished while the close prompt was open', async () => {
    const leaving = fakeBoard('a', 'Board A', true)
    const finalSave = deferred()
    leaving.save = () => {
      leaving.saves += 1
      const run = finalSave.promise.then(() => {
        leaving.dirty = false
      })
      rememberPendingCanvasSave('a', run)
      return run
    }
    const unregister = registerCanvasSaveParticipant(leaving)
    // The board leaves the page and its final save starts: the close prompt reads dirty: true.
    void leaving.save()
    unregister()
    expect(lastState()).toEqual({ dirty: true, title: 'Board A' })

    // The save finishes while the prompt is open; no board is on the page any more.
    finalSave.resolve()
    await flush()
    expect(lastState()).toEqual({ dirty: false, title: 'Board A' })

    // The user answers Yes: the request still reaches a listener and succeeds at once.
    expect(requestSave).not.toBeNull()
    requestSave?.('close-after-final-save')
    await flush()
    expect(reportUnsavedSaveResult).toHaveBeenCalledExactlyOnceWith({
      requestId: 'close-after-final-save',
      success: true
    })
    expect(leaving.saves).toBe(1)
    expect(removeListener).not.toHaveBeenCalled()
  })

  it('answers a request that comes while a save run is in flight only once that run has finished', async () => {
    const run = deferred()
    rememberPendingCanvasSave('a', run.promise)
    requestSave?.('close-during-run')
    await flush()
    expect(reportUnsavedSaveResult).not.toHaveBeenCalled()

    run.resolve()
    await vi.waitFor(() =>
      expect(reportUnsavedSaveResult).toHaveBeenCalledExactlyOnceWith({
        requestId: 'close-during-run',
        success: true
      })
    )
  })

  it('names the first dirty board on the page, otherwise the first board that left unsaved', () => {
    const boardA = fakeBoard('a', 'Board A')
    registerCanvasSaveParticipant(boardA)
    const unregisterC = registerCanvasSaveParticipant(fakeBoard('c', 'Board C', true))
    expect(lastState()).toEqual({ dirty: true, title: 'Board C' })

    unregisterC()
    expect(lastState()).toEqual({ dirty: true, title: 'Board C' })

    boardA.dirty = true
    publishCanvasUnsavedState()
    expect(lastState()).toEqual({ dirty: true, title: 'Board A' })
  })

  it('keeps the window dirty while a save run is in flight, and the listener after it', async () => {
    const run = deferred()
    rememberPendingCanvasSave('figma', run.promise)
    expect(onRequestUnsavedSave).toHaveBeenCalledTimes(1)
    expect(lastState()?.dirty).toBe(true)

    run.resolve()
    await flush()
    expect(lastState()?.dirty).toBe(false)
    expect(removeListener).not.toHaveBeenCalled()
  })

  it('retains a board that leaves unsaved until a save of it succeeds, but not one still loading', async () => {
    const leaving = fakeBoard('a', 'Board A', true)
    registerCanvasSaveParticipant(leaving)()
    expect(lastState()).toEqual({ dirty: true, title: 'Board A' })

    leaving.dirty = false
    publishCanvasUnsavedState()
    expect(lastState()).toEqual({ dirty: false, title: 'Board A' })

    const loading = fakeBoard('l', 'Loading board', true)
    loading.loading = true
    registerCanvasSaveParticipant(loading)()
    expect(lastState()).toEqual({ dirty: false, title: 'Loading board' })
    expect(removeListener).not.toHaveBeenCalled()
    // Neither is saved for a request any more.
    expect(await answer('close-released')).toEqual({ requestId: 'close-released', success: true })
    expect(leaving.saves).toBe(0)
    expect(loading.saves).toBe(0)
  })

  it('retries a retained board with the boards on the page and names it only if the retry fails', async () => {
    registerCanvasSaveParticipant(fakeBoard('b', 'Board B'))
    const left = fakeBoard('a', 'Board A', true)
    left.saveError = new Error('disk full')
    registerCanvasSaveParticipant(left)()

    const failed = await answer('close-1')
    expect(failed).toMatchObject({ requestId: 'close-1', success: false })
    expect(failed.error).toContain('Board A')
    expect(failed.error).toContain('disk full')
    expect(failed.error).not.toContain('Board B')
    expect(left.saves).toBe(1)
    await flush()
    expect(lastState()).toEqual({ dirty: true, title: 'Board A' })

    left.saveError = null
    reportUnsavedSaveResult.mockClear()
    setUnsavedDocumentState.mockClear()
    expect(await answer('close-2')).toEqual({ requestId: 'close-2', success: true })
    await flush()
    expect(left.saves).toBe(2)
    // The result first, then the clean state.
    expect(lastState()).toEqual({ dirty: false, title: 'Board B' })
    expect(reportUnsavedSaveResult.mock.invocationCallOrder[0]).toBeLessThan(
      setUnsavedDocumentState.mock.invocationCallOrder[0]
    )

    // Released: a later request saves nothing of it.
    reportUnsavedSaveResult.mockClear()
    expect(await answer('close-3')).toEqual({ requestId: 'close-3', success: true })
    expect(left.saves).toBe(2)
  })

  it('reports the error of a board on the page as is, and a board that changed during its save', async () => {
    const failing = fakeBoard('a', 'Board A', true)
    failing.saveError = new Error('disk full')
    const unregister = registerCanvasSaveParticipant(failing)
    expect(await answer('close-error')).toEqual({
      requestId: 'close-error',
      success: false,
      error: 'disk full'
    })
    unregister()

    const changing = fakeBoard('b', 'Board B', true)
    changing.changesDuringSave = true
    registerCanvasSaveParticipant(changing)
    reportUnsavedSaveResult.mockClear()
    const result = await answer('close-changed')
    expect(result).toMatchObject({ requestId: 'close-changed', success: false })
    expect(result.error).toEqual(expect.any(String))
    expect(result.error).not.toBe('')
  })

  it('retries a retained board before it opens again, then releases it', async () => {
    const left = fakeBoard('a', 'Board A', true)
    registerCanvasSaveParticipant(left)()
    const reopened = fakeBoard('a', 'Board A')
    reopened.loading = true
    registerCanvasSaveParticipant(reopened)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    retryRetainedCanvasSaveBeforeReopen('a')
    expect(left.saves).toBe(1)
    // The restore waits for this retry before it reads the stored board.
    await waitForPendingCanvasSave('a')
    expect(left.dirty).toBe(false)
    await flush()
    expect(consoleError).not.toHaveBeenCalled()
    expect(lastState()).toEqual({ dirty: false, title: 'Board A' })

    retryRetainedCanvasSaveBeforeReopen('a')
    expect(left.saves).toBe(1)
  })

  it('logs a retry before reopening that fails, and does not keep the window dirty for it', async () => {
    const left = fakeBoard('a', 'Board A', true)
    left.saveError = new Error('disk full')
    registerCanvasSaveParticipant(left)()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    registerCanvasSaveParticipant(fakeBoard('a', 'Board A'))

    retryRetainedCanvasSaveBeforeReopen('a')
    await waitForPendingCanvasSave('a')
    await flush()
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('could not be saved before it opened again'),
      left.saveError
    )
    expect(lastState()).toEqual({ dirty: false, title: 'Board A' })
    expect(await answer('close-after-reopen')).toEqual({
      requestId: 'close-after-reopen',
      success: true
    })
    expect(left.saves).toBe(1)
  })

  it('forgets earlier boards, runs and the listener on a test reset', async () => {
    registerCanvasSaveParticipant(fakeBoard('a', 'Board A', true))
    const run = deferred()
    rememberPendingCanvasSave('a', run.promise)
    resetCanvasSaveCoordinatorForTests()
    expect(removeListener).toHaveBeenCalledTimes(1)

    setUnsavedDocumentState.mockClear()
    run.resolve()
    await flush()
    // A run of the earlier state publishes nothing any more.
    expect(setUnsavedDocumentState).not.toHaveBeenCalled()
    await waitForPendingCanvasSave('a')
  })

  it('waits for a run that replaces the one awaited', async () => {
    const first = deferred()
    const second = deferred()
    rememberPendingCanvasSave('a', first.promise)
    let settled = false
    const waiting = waitForPendingCanvasSave('a').then(() => {
      settled = true
    })
    rememberPendingCanvasSave('a', second.promise)
    first.resolve()
    await flush()
    expect(settled).toBe(false)
    second.reject(new Error('failed run'))
    await waiting
    expect(settled).toBe(true)
  })
})
