import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from './App'

// A tiny external store stands in for the Redux comfyProcess slice, so setIsRunning re-renders
// the auto-start component the way the real store does.
const comfy = vi.hoisted(() => {
  type ComfyState = { pid: number; isRunning: boolean; isManaged: boolean }
  let state: ComfyState = { pid: 0, isRunning: false, isManaged: false }
  const listeners = new Set<() => void>()
  return {
    runningHistory: [] as boolean[],
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (patch: Partial<ComfyState>) => {
      state = { ...state, ...patch }
      listeners.forEach((listener) => listener())
    },
    portDetect: vi.fn(),
    startComfyUI: vi.fn()
  }
})

vi.mock('./store/hooks/comfyProcess', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useComfyProcess: () => ({
      state: useSyncExternalStore(comfy.subscribe, comfy.get),
      setPid: (pid: number) => comfy.set({ pid }),
      setIsRunning: (isRunning: boolean) => {
        comfy.runningHistory.push(isRunning)
        comfy.set({ isRunning })
      },
      setIsManaged: (isManaged: boolean) => comfy.set({ isManaged }),
      addOutput: vi.fn()
    }),
    useComfyProcessActions: () => ({
      setPid: (pid: number) => comfy.set({ pid }),
      setIsRunning: (isRunning: boolean) => {
        comfy.runningHistory.push(isRunning)
        comfy.set({ isRunning })
      },
      setIsManaged: (isManaged: boolean) => comfy.set({ isManaged }),
      addOutput: vi.fn()
    }),
    useComfyProcessSelector: <T,>(
      selector: (state: { pid: number; isRunning: boolean; isManaged: boolean }) => T
    ): T => selector(useSyncExternalStore(comfy.subscribe, comfy.get))
  }
})

vi.mock('./utils/windowUtils', () => ({
  api: () => ({
    svcHyper: { comfyPortDetect: comfy.portDetect, startComfyUI: comfy.startComfyUI }
  })
}))

vi.mock('./hooks/useConfig', () => ({
  useConfig: () => ({
    isReady: true,
    config: { use_remote_comfyui: false },
    configUtils: { isManagedComfyUICommandAvailable: () => true }
  })
}))

vi.mock('./components/Layout', () => ({ default: () => null }))
vi.mock('./components/CanvasProjectDropBridge', () => ({ default: () => null }))
vi.mock('./components/ComfyBatchJobCenter', () => ({ default: () => null }))
vi.mock('./components/RendererRecoveryNotice', () => ({ default: () => null }))
vi.mock('./components/ComfyLogBridge', () => ({ default: () => null }))
vi.mock('./components/ManagedComfyProcessBridge', () => ({ default: () => null }))
vi.mock('./hooks/useComfyEvent', () => ({ useComfyEventCallback: () => undefined }))
vi.mock('./utils/dndManager', () => ({ getAppDndManager: () => ({}) }))
vi.mock('react-dnd', () => ({
  DndProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))
vi.mock('react-router-dom', () => ({
  HashRouter: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

describe('ComfyUI auto-start at app launch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubEnv('VITE_MAGICPOT_AUTO_START_COMFYUI', 'true')
    comfy.set({ pid: 0, isRunning: false, isManaged: false })
    comfy.runningHistory.length = 0
    comfy.portDetect.mockResolvedValue({ pid: 0 })
    Reflect.deleteProperty(window, 'requestIdleCallback')
    Reflect.deleteProperty(window, 'cancelIdleCallback')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it('clears the running flag when the managed ComfyUI fails to start', async () => {
    // The spawn fails (for example the embedded Python is missing).
    comfy.startComfyUI.mockRejectedValue(new Error('spawn python.exe ENOENT'))

    render(<App />)
    await act(async () => {
      vi.runOnlyPendingTimers()
    })
    // Let detection, the failed start and the effect re-runs settle.
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })
    }

    expect(comfy.startComfyUI).toHaveBeenCalledTimes(1)
    expect(comfy.runningHistory).toEqual([true, false])
    // Otherwise the canvas ComfyUI view says "starting" forever and its Start button stays disabled.
    expect(comfy.get().isRunning).toBe(false)
  })
})
