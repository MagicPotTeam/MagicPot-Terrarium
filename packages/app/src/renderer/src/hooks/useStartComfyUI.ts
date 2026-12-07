import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { detectManagedComfyProcess } from '@renderer/components/managedComfyDetectionCoordinator'
import { useComfyProcess } from '@renderer/store/hooks/comfyProcess'
import { api } from '@renderer/utils/windowUtils'
import { isServerStreamingError } from '@shared/api/apiUtils/streaming'

export const COMFYUI_READY_EVENT = 'comfyui:ready'

/**
 * Starts the managed local ComfyUI, or adopts one that is already listening on its port. Output
 * goes to the ComfyUI console in the bottom panel, and `comfyui:ready` fires once the server says
 * its web page is up, so anything waiting on ComfyUI can reload.
 */
export function useStartComfyUI() {
  const { t } = useTranslation()
  const { state, setPid, setIsRunning, setIsManaged, addOutput } = useComfyProcess()

  const startComfyUI = useCallback(async () => {
    if (state.isRunning) {
      return
    }

    let startedProcessStream = false
    try {
      const { pid } = await detectManagedComfyProcess(() => api().svcHyper.comfyPortDetect({}))
      if (pid !== 0) {
        if (pid !== state.pid) {
          setPid(pid)
        }
        setIsManaged(false)
        setIsRunning(true)
        window.dispatchEvent(new CustomEvent(COMFYUI_READY_EVENT))
        return
      }

      startedProcessStream = true
      setIsManaged(true)
      setIsRunning(true)
      addOutput(t('terminal.starting_server'))
      await api().svcHyper.startComfyUI(
        {},
        {
          onData: (data) => {
            if (data.pid !== 0 && data.pid !== state.pid) {
              setPid(data.pid)
            }
            if (data.logLine?.includes('To see the GUI go to')) {
              window.dispatchEvent(new CustomEvent(COMFYUI_READY_EVENT))
            }
          }
        }
      )
    } catch (error: unknown) {
      if (isServerStreamingError(error)) {
        addOutput('ERROR> ' + (error as Error).message)
      } else {
        addOutput('ERROR> ' + String(error))
      }
    } finally {
      if (startedProcessStream) {
        setIsRunning(false)
      }
    }
  }, [setIsRunning, setIsManaged, addOutput, setPid, state.isRunning, state.pid, t])

  return { startComfyUI, isRunning: state.isRunning }
}
