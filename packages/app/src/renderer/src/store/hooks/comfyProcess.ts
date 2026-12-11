import { useAppDispatch, useAppSelector } from '@renderer/store'
import { useCallback } from 'react'
import type { ComfyProcessState } from '../slices/comfyProcess'
import { setPid, setIsRunning, setIsManaged, addOutput, clearOutput } from '../slices/comfyProcess'

/**
 * The stable action callbacks of the comfyProcess slice. Use this when a component only dispatches
 * and reads no state (or reads it inside callbacks via `store.getState()`), so it never re-renders
 * when the log `output` array is replaced on every ComfyUI log line.
 */
export const useComfyProcessActions = () => {
  const dispatch = useAppDispatch()

  return {
    setPid: useCallback((pid: number) => dispatch(setPid(pid)), [dispatch]),
    setIsRunning: useCallback(
      (isRunning: boolean) => dispatch(setIsRunning(isRunning)),
      [dispatch]
    ),
    setIsManaged: useCallback(
      (isManaged: boolean) => dispatch(setIsManaged(isManaged)),
      [dispatch]
    ),
    addOutput: useCallback((output: string) => dispatch(addOutput(output)), [dispatch]),
    clearOutput: useCallback(() => dispatch(clearOutput()), [dispatch])
  }
}

/** Selects the whole comfyProcess slice. Every log line replaces `output`, so every consumer of
 * this hook re-renders per log line. Prefer `useComfyProcessSelector` or `useComfyProcessActions`. */
export const useComfyProcess = () => {
  const state = useAppSelector((state) => state.comfyProcess)
  const actions = useComfyProcessActions()

  return { state, ...actions }
}

/** Selects only the chosen fields of the comfyProcess slice, so log lines do not re-render the
 * component unless one of the selected fields changes. */
export const useComfyProcessSelector = <T>(selector: (state: ComfyProcessState) => T): T =>
  useAppSelector((state) => selector(state.comfyProcess))
