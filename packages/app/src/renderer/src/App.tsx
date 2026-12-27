// packages/app/src/renderer/src/App.tsx
import React, { Suspense, useEffect, useState } from 'react'
import { HashRouter } from 'react-router-dom'
import Layout from './components/Layout'
import CanvasProjectDropBridge from './components/CanvasProjectDropBridge'
import CustomSkillFolderSyncBridge from './components/CustomSkillFolderSyncBridge'
import { useConfig } from './hooks/useConfig'
import { useComfyProcessActions, useComfyProcessSelector } from './store/hooks/comfyProcess'
import { api } from './utils/windowUtils'
import { isServerStreamingError } from '@shared/api/apiUtils/streaming'
import { DndProvider } from 'react-dnd'
import { getAppDndManager } from './utils/dndManager'
import ComfyLogBridge from './components/ComfyLogBridge'
import ManagedComfyProcessBridge from './components/ManagedComfyProcessBridge'
import { detectManagedComfyProcess } from './components/managedComfyDetectionCoordinator'
import MagicAgentApprovalCenter from './components/MagicAgentApprovalCenter'
import RendererRecoveryNotice from './components/RendererRecoveryNotice'
import ConfigRecoveryNotice from './components/ConfigRecoveryNotice'
import ModelKeyDialog from './components/ModelKeyDialog'
import { ensureComfyBatchJobStore } from './pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState'
import { useComfyEventCallback } from './hooks/useComfyEvent'
import { handleComfyExecutionActivityEvent } from './utils/comfyExecutionActivity'
import { lazyWithRetry } from './utils/lazyWithRetry'

// Keep @hello-pangea/dnd off the shell chunk. Mount immediately: even with its dialog closed,
// the center listens to Comfy progress events.
const ComfyBatchJobCenter = lazyWithRetry(() => import('./components/ComfyBatchJobCenter'))

class ComfyBatchJobCenterBoundary extends React.Component<
  React.PropsWithChildren,
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[ComfyBatchJobCenter] Failed to load or render:', error, info)
  }

  render(): React.ReactNode {
    return this.state.failed ? null : this.props.children
  }
}
let hasHandledInitialComfyAutoStart = false
let hasStartedInitialComfyAutoStart = false
const appDndManager = getAppDndManager()

type IdleDeadline = {
  didTimeout: boolean
  timeRemaining: () => number
}

type RequestIdleCallbackHandle = number

type WindowWithIdleCallbacks = typeof window & {
  requestIdleCallback?: RequestIdleCallback
  cancelIdleCallback?: (handle: RequestIdleCallbackHandle) => void
}
type RequestIdleCallback = (
  callback: (deadline: IdleDeadline) => void,
  options?: { timeout?: number }
) => RequestIdleCallbackHandle

const POST_SHELL_IDLE_TIMEOUT_MS = 1500

function requestPostShellIdleCallback(callback: () => void): () => void {
  if (typeof window === 'undefined') {
    let isPending = true
    const timeoutId = setTimeout(() => {
      if (!isPending) {
        return
      }

      isPending = false
      callback()
    }, 0)
    return () => {
      if (!isPending) {
        return
      }

      isPending = false
      clearTimeout(timeoutId)
    }
  }

  const { requestIdleCallback, cancelIdleCallback } = window as WindowWithIdleCallbacks

  if (requestIdleCallback) {
    let isPending = true
    let timeoutId: number | null = null
    const idleHandle = requestIdleCallback(
      () => {
        if (!isPending) {
          return
        }

        isPending = false
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId)
        }
        callback()
      },
      { timeout: POST_SHELL_IDLE_TIMEOUT_MS }
    )
    timeoutId = window.setTimeout(() => {
      if (!isPending) {
        return
      }

      isPending = false
      cancelIdleCallback?.(idleHandle)
      callback()
    }, POST_SHELL_IDLE_TIMEOUT_MS)
    return () => {
      if (!isPending) {
        return
      }

      isPending = false
      cancelIdleCallback?.(idleHandle)
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId)
      }
    }
  }

  let isPending = true
  const timeoutId = window.setTimeout(() => {
    if (!isPending) {
      return
    }

    isPending = false
    callback()
  }, 0)
  return () => {
    if (!isPending) {
      return
    }

    isPending = false
    window.clearTimeout(timeoutId)
  }
}

function DeferredComfyStartupBridges(): React.JSX.Element | null {
  const [shouldMountComfyStartupBridges, setShouldMountComfyStartupBridges] = useState(false)

  useEffect(() => {
    if (shouldMountComfyStartupBridges) {
      return
    }

    return requestPostShellIdleCallback(() => {
      setShouldMountComfyStartupBridges(true)
    })
  }, [shouldMountComfyStartupBridges])

  if (!shouldMountComfyStartupBridges) {
    return null
  }

  return (
    <>
      <ComfyExecutionActivityBridge />
      <ComfyLogBridge />
      <ManagedComfyProcessBridge />
      <AutoStartLocalComfyUI />
    </>
  )
}

function shouldAutoStartLocalComfyUIInThisRuntime(): boolean {
  const configuredValue = import.meta.env.VITE_MAGICPOT_AUTO_START_COMFYUI
  if (configuredValue === 'true') return true
  if (configuredValue === 'false') return false
  return !import.meta.env.DEV
}

function AutoStartLocalComfyUI(): null {
  const { isReady, configUtils } = useConfig()
  // Only the flag the guard reads: a log line replaces the slice's `output` and must not re-render
  // this always-mounted component.
  const isRunning = useComfyProcessSelector((s) => s.isRunning)
  const { setPid, setIsRunning, setIsManaged, addOutput } = useComfyProcessActions()
  const comfyCommandAvailable = configUtils.isManagedComfyUICommandAvailable()

  useEffect(() => {
    if (!isReady || hasHandledInitialComfyAutoStart) {
      return
    }

    if (!comfyCommandAvailable || isRunning || !shouldAutoStartLocalComfyUIInThisRuntime()) {
      hasHandledInitialComfyAutoStart = true
      return
    }

    if (hasStartedInitialComfyAutoStart) {
      return
    }

    hasHandledInitialComfyAutoStart = true
    hasStartedInitialComfyAutoStart = true

    // The start runs once per app launch and reports to the global store, so it is not tied to
    // this effect's lifetime. setIsRunning(true) re-runs the effect; a cleanup that cancelled the
    // run then skipped setIsRunning(false) when the start failed, leaving ComfyUI "starting" forever.
    const startLocalComfyUI = async () => {
      let startedProcessStream = false
      try {
        const { pid } = await detectManagedComfyProcess(() => api().svcHyper.comfyPortDetect({}))
        if (pid !== 0) {
          setPid(pid)
          setIsManaged(false)
          setIsRunning(true)
          window.dispatchEvent(new CustomEvent('comfyui:ready'))
          return
        }

        startedProcessStream = true
        setIsManaged(true)
        setIsRunning(true)
        addOutput('应用启动，自动启动 ComfyUI...')

        await api().svcHyper.startComfyUI(
          {},
          {
            onData: (data) => {
              if (data.pid !== 0) {
                setPid(data.pid)
              }

              // ComfyUI 启动完成后通知其他组件刷新
              if (data.logLine?.includes('To see the GUI go to')) {
                window.dispatchEvent(new CustomEvent('comfyui:ready'))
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
    }

    void startLocalComfyUI()
  }, [isReady, comfyCommandAvailable, isRunning, setPid, setIsRunning, setIsManaged, addOutput])

  return null
}

function ComfyExecutionActivityBridge(): null {
  useComfyEventCallback(handleComfyExecutionActivityEvent, [])
  return null
}

function ComfyBatchJobStoreBridge(): null {
  useEffect(() => {
    ensureComfyBatchJobStore()
  }, [])
  return null
}

function App(): React.JSX.Element {
  return (
    <DndProvider manager={appDndManager}>
      <HashRouter>
        <DeferredComfyStartupBridges />
        <CanvasProjectDropBridge />
        <ComfyBatchJobStoreBridge />
        <CustomSkillFolderSyncBridge />
        <MagicAgentApprovalCenter />
        <ComfyBatchJobCenterBoundary>
          <Suspense fallback={null}>
            <ComfyBatchJobCenter />
          </Suspense>
        </ComfyBatchJobCenterBoundary>
        <RendererRecoveryNotice />
        <ConfigRecoveryNotice />
        <ModelKeyDialog />
        <Layout />
      </HashRouter>
    </DndProvider>
  )
}

export default App
