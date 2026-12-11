import { useAppDispatch, useAppSelector } from '@renderer/store'
import {
  appendResults,
  setIsConnected,
  setObjectInfos,
  setIsRunning,
  setErrorPromptStatus,
  deleteResult,
  clearResults
} from '../slices/comfyStatus'
import { useCallback } from 'react'
import { ComfyHistory, ObjectInfoMap } from '@shared/comfy/types'
import { ResultItem } from '@shared/qApp/resultTypes'
import type { ComfyStatusState } from '../slices/comfyStatus'

/** The stable action callbacks of the comfyStatus slice, without any state subscription. */
export const useComfyStatusActions = () => {
  const dispatch = useAppDispatch()

  return {
    setIsConnected: useCallback(
      (isConnected: boolean) => dispatch(setIsConnected(isConnected)),
      [dispatch]
    ),
    setObjectInfos: useCallback(
      (objectInfos: ObjectInfoMap) => dispatch(setObjectInfos(objectInfos)),
      [dispatch]
    ),
    setIsRunning: useCallback(
      (isRunning: boolean) => dispatch(setIsRunning(isRunning)),
      [dispatch]
    ),
    appendResults: useCallback(
      (results: ResultItem[]) => dispatch(appendResults(results)),
      [dispatch]
    ),
    deleteResult: useCallback((id: string) => dispatch(deleteResult(id)), [dispatch]),
    clearResults: useCallback(() => dispatch(clearResults()), [dispatch]),
    setErrorPromptStatus: useCallback(
      (promptId: string, status: ComfyHistory['status']) =>
        dispatch(setErrorPromptStatus([promptId, status])),
      [dispatch]
    )
  }
}

/** Selects all of the comfyStatus slice. Progress events, result appends and object_info refreshes
 * re-render every consumer. Prefer `useComfyStatusSelector` or `useComfyStatusActions`. */
export const useComfyStatus = () => {
  const state = useAppSelector((state) => state.comfyStatus)
  const actions = useComfyStatusActions()

  return { state, ...actions }
}

/** Selects only the chosen fields of the comfyStatus slice, so unrelated slice updates do not
 * re-render the component. */
export const useComfyStatusSelector = <T>(selector: (state: ComfyStatusState) => T): T =>
  useAppSelector((state) => selector(state.comfyStatus))
