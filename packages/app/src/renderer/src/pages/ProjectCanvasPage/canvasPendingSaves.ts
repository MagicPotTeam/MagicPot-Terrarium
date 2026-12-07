// packages/app/src/renderer/src/pages/ProjectCanvasPage/canvasPendingSaves.ts
// The canvas page's save run per canvas (a run can make several saves: a
// metadata-only attempt, then a full save, then a save of what changed
// meanwhile). Anything that loads a board in order to write it back waits for
// that run first, so it never writes a snapshot older than the run's result.
//
// This module is also the window's one canvas save coordinator: the only place
// that tells the main process whether there are unsaved canvas changes, and the
// only one that answers its save request before the window closes. The window
// is dirty while any of these holds:
// - a board on the page (a mounted participant) has unsaved changes, a save in
//   flight or a failed save;
// - a save run is in flight (pendingCanvasSaveById), also the final save of a
//   board that has left the page;
// - a board that left the page still has changes no save has written (a
//   retained participant).
// A board that leaves the page with unsaved changes is retained here, with the
// save function of its hook (the hook's refs hold its last snapshot), until a
// save of it succeeds. A save request retries it together with the boards on
// the page, and names it in a failure only if that retry fails too.
//
// When the same board opens again, its retained save is retried before the
// stored board is read (the restore waits for pending saves, so it shows what
// the retry wrote), and the entry is released after that one attempt: from
// then on the reopened board owns its storage. If the attempt fails, the error
// is logged and the stored board is shown.
//
// The save request listener is added with the first participant, save run or
// retained board, and then stays for the lifetime of the window (only a live
// reload or a test reset removes it). The main process reads the dirty state
// once, before its close prompt, and asks for the save after the user answers:
// a save that finished while the prompt was open has published dirty: false,
// and the request that follows is answered at once with success.

import i18next from 'i18next'
import type { UnsavedDocumentState, UnsavedSaveResult, WinBridge } from '@shared/utils/utilWindow'

/** A board on the page, as the coordinator sees it. Its functions read the hook's refs. */
export type CanvasSaveParticipant = {
  readonly canvasId: string
  /** The board's name in the close prompt and in a failure message. */
  getTitle: () => string
  /** Changes not saved yet, a save in flight or a failed save. */
  isDirty: () => boolean
  /** False while the board is loading: what it shows is not its state yet. */
  canRetain: () => boolean
  /** Saves the board in full now; settles when that save run has settled. */
  save: () => Promise<void>
}

const pendingCanvasSaveById = new Map<string, Promise<void>>()
const mountedParticipants = new Set<CanvasSaveParticipant>()
const retainedParticipants = new Set<CanvasSaveParticipant>()
// Callbacks of an earlier coordinator state (before a test reset) change nothing.
let coordinatorEpoch = 0
let saveRequestsInProgress = 0
let saveRequestListener: { remove: () => void } | null = null
let lastPublishedTitle = ''

function getWinBridge(): WinBridge | undefined {
  return typeof window === 'undefined' ? undefined : (window.win as WinBridge | undefined)
}

function hasCanvasSaveParticipants(): boolean {
  return (
    mountedParticipants.size > 0 ||
    retainedParticipants.size > 0 ||
    pendingCanvasSaveById.size > 0 ||
    saveRequestsInProgress > 0
  )
}

function removeSaveRequestListener(): void {
  const listener = saveRequestListener
  saveRequestListener = null
  listener?.remove()
}

function ensureSaveRequestListener(): void {
  if (saveRequestListener) return
  const bridge = getWinBridge()
  if (!bridge?.onRequestUnsavedSave || !bridge.reportUnsavedSaveResult) return
  const remove = bridge.onRequestUnsavedSave((requestId) => {
    void answerSaveRequest(bridge, requestId)
  })
  saveRequestListener = { remove }
}

function sendUnsavedState(state: UnsavedDocumentState): void {
  const sent = getWinBridge()?.setUnsavedDocumentState?.(state)
  void Promise.resolve(sent).catch(() => undefined)
}

function firstOf<T>(values: Iterable<T>): T | undefined {
  for (const value of values) return value
  return undefined
}

/**
 * Publishes whether the window holds unsaved canvas changes. The title is the
 * first dirty board on the page, otherwise the first board that left the page
 * unsaved. Releases retained boards whose save has succeeded meanwhile. While
 * a save request is answered, the state is published after its result.
 */
export function publishCanvasUnsavedState(): void {
  for (const participant of retainedParticipants) {
    if (!participant.isDirty()) retainedParticipants.delete(participant)
  }
  if (saveRequestsInProgress > 0) return

  if (!hasCanvasSaveParticipants()) {
    // The listener stays: a request that comes now has nothing to wait for.
    sendUnsavedState({ dirty: false, title: lastPublishedTitle })
    return
  }

  ensureSaveRequestListener()
  const dirtyMounted = [...mountedParticipants].find((participant) => participant.isDirty())
  const dirty =
    dirtyMounted !== undefined || retainedParticipants.size > 0 || pendingCanvasSaveById.size > 0
  const named = dirtyMounted ?? firstOf(retainedParticipants) ?? firstOf(mountedParticipants)
  if (named) lastPublishedTitle = named.getTitle()
  sendUnsavedState({ dirty, title: lastPublishedTitle })
}

/**
 * Adds a board on the page. The returned function removes it; a board that
 * leaves with unsaved changes (and is not still loading) stays retained until
 * a save of it succeeds.
 */
export function registerCanvasSaveParticipant(participant: CanvasSaveParticipant): () => void {
  const registrationEpoch = coordinatorEpoch
  mountedParticipants.add(participant)
  publishCanvasUnsavedState()
  return () => {
    if (registrationEpoch !== coordinatorEpoch || !mountedParticipants.delete(participant)) return
    if (participant.canRetain() && participant.isDirty()) retainedParticipants.add(participant)
    publishCanvasUnsavedState()
  }
}

export function rememberPendingCanvasSave(canvasId: string, promise: Promise<void>): void {
  const rememberEpoch = coordinatorEpoch
  pendingCanvasSaveById.set(canvasId, promise)
  publishCanvasUnsavedState()
  void promise
    .finally(() => {
      if (rememberEpoch !== coordinatorEpoch) return
      if (pendingCanvasSaveById.get(canvasId) === promise) {
        pendingCanvasSaveById.delete(canvasId)
      }
      publishCanvasUnsavedState()
    })
    .catch(() => {
      // waitForPendingCanvasSave handles the original promise; this only consumes finally().
    })
}

/** Resolves once the save run of this canvas in flight (if any) has finished, successful or not. */
export async function waitForPendingCanvasSave(canvasId: string): Promise<void> {
  // A run can be replaced by the next one while it is awaited: wait for that one too.
  for (;;) {
    const pendingSave = pendingCanvasSaveById.get(canvasId)
    if (!pendingSave) return
    try {
      await pendingSave
    } catch {
      // saveCanvasItems normalizes failures internally; keep restore best-effort if that changes.
    }
    if (pendingCanvasSaveById.get(canvasId) === pendingSave) return
  }
}

/**
 * The board opens again: a retained save of it is retried now, so the restore
 * (which waits for pending saves) reads what the retry wrote. The entry is
 * released whatever the outcome; a failure is logged.
 */
export function retryRetainedCanvasSaveBeforeReopen(canvasId: string): void {
  const retained = [...retainedParticipants].filter((p) => p.canvasId === canvasId)
  if (retained.length === 0) return
  const retryEpoch = coordinatorEpoch
  for (const participant of retained) {
    retainedParticipants.delete(participant)
    let failure: unknown = null
    void participant
      .save()
      .catch((error: unknown) => {
        failure = error
      })
      .then(() => {
        if (retryEpoch !== coordinatorEpoch || !participant.isDirty()) return
        console.error(
          '[Canvas] Unsaved changes of a board that left the page could not be saved before it ' +
            'opened again; the stored board is shown.',
          failure
        )
      })
  }
  publishCanvasUnsavedState()
}

function describeSaveError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function changedWhileSavingText(): string {
  const fallback = 'The canvas changed while it was being saved. Try again.'
  return i18next.t('canvas.save_changed_retry', { defaultValue: fallback }) || fallback
}

function boardSaveFailedText(title: string, failure: unknown): string {
  const message =
    i18next.t('canvas.save_failed_board', {
      title,
      defaultValue: 'Could not save the canvas "{{title}}".'
    }) || `Could not save the canvas "${title}".`
  return failure === null ? message : `${message}\n${describeSaveError(failure)}`
}

/** Saves every board on the page and retries every retained one; returns the failures. */
async function saveEveryCanvas(): Promise<string[]> {
  const mounted = [...mountedParticipants]
  const retained = [...retainedParticipants]
  const outcomes = await Promise.all([
    ...mounted.map(async (participant): Promise<string | null> => {
      try {
        await participant.save()
      } catch (error) {
        return describeSaveError(error)
      }
      return participant.isDirty() ? changedWhileSavingText() : null
    }),
    ...retained.map(async (participant): Promise<string | null> => {
      let failure: unknown = null
      try {
        await participant.save()
      } catch (error) {
        failure = error
      }
      return participant.isDirty() ? boardSaveFailedText(participant.getTitle(), failure) : null
    })
  ])
  // A save run that belongs to no participant is waited for as well.
  await Promise.all([...pendingCanvasSaveById.keys()].map((id) => waitForPendingCanvasSave(id)))
  return outcomes.filter((outcome): outcome is string => outcome !== null)
}

async function answerSaveRequest(bridge: WinBridge, requestId: string): Promise<void> {
  const requestEpoch = coordinatorEpoch
  saveRequestsInProgress += 1
  try {
    let result: UnsavedSaveResult
    try {
      const failures = await saveEveryCanvas()
      result =
        failures.length === 0
          ? { requestId, success: true }
          : { requestId, success: false, error: failures.join('\n') }
    } catch (error) {
      result = { requestId, success: false, error: describeSaveError(error) }
    }
    await bridge.reportUnsavedSaveResult(result)
  } catch {
    // The main process gives up on its own after its timeout.
  } finally {
    if (requestEpoch === coordinatorEpoch) {
      saveRequestsInProgress -= 1
      publishCanvasUnsavedState()
    }
  }
}

/** Tests only: forgets the boards, save runs and listener of earlier tests. */
export function resetCanvasSaveCoordinatorForTests(): void {
  coordinatorEpoch += 1
  removeSaveRequestListener()
  mountedParticipants.clear()
  retainedParticipants.clear()
  pendingCanvasSaveById.clear()
  saveRequestsInProgress = 0
  lastPublishedTitle = ''
}

// A live reload replaces this module: its listener must not stay behind and answer twice.
import.meta.hot?.dispose(() => {
  removeSaveRequestListener()
})
