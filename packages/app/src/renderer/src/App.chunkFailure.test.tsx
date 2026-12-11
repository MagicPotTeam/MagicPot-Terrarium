import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import App from './App'

const failedChunk = vi.hoisted(() => ({ attempts: vi.fn() }))
vi.mock('./components/ComfyBatchJobCenter', () => {
  failedChunk.attempts()
  throw new Error('Failed to fetch dynamically imported module')
})
vi.mock('./components/Layout', () => ({ default: () => <div>App shell survives</div> }))
vi.mock('./components/RendererRecoveryNotice', () => ({
  default: () => <div>Recovery notice</div>
}))
vi.mock('./components/ConfigRecoveryNotice', () => ({ default: () => null }))
vi.mock('./components/CanvasProjectDropBridge', () => ({ default: () => null }))
vi.mock('./components/CustomSkillFolderSyncBridge', () => ({ default: () => null }))
vi.mock('./components/MagicAgentApprovalCenter', () => ({ default: () => null }))
vi.mock('./components/ComfyLogBridge', () => ({ default: () => null }))
vi.mock('./components/ManagedComfyProcessBridge', () => ({ default: () => null }))
vi.mock('./utils/dndManager', () => ({ getAppDndManager: () => ({}) }))
vi.mock('react-dnd', () => ({ DndProvider: ({ children }: React.PropsWithChildren) => children }))
vi.mock('react-router-dom', () => ({
  HashRouter: ({ children }: React.PropsWithChildren) => children
}))
vi.mock('./hooks/useComfyEvent', () => ({ useComfyEventCallback: () => undefined }))
vi.mock('./hooks/useConfig', () => ({
  useConfig: () => ({
    isReady: false,
    configUtils: { isManagedComfyUICommandAvailable: () => false }
  })
}))
vi.mock('./store/hooks/comfyProcess', () => ({
  useComfyProcessSelector: () => false,
  useComfyProcessActions: () => ({})
}))
vi.mock('./pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState', () => ({
  ensureComfyBatchJobStore: () => undefined
}))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('contains a rejected lazy chunk without replacing the app shell', async () => {
  vi.useFakeTimers()
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  let escaped = false
  class OuterBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
    state = { failed: false }
    static getDerivedStateFromError() {
      escaped = true
      return { failed: true }
    }
    render() {
      return this.state.failed ? <div>Root crashed</div> : this.props.children
    }
  }
  render(
    <OuterBoundary>
      <App />
    </OuterBoundary>
  )
  expect(screen.getByText('App shell survives')).toBeVisible()
  await act(async () => {
    await vi.runAllTimersAsync()
  })
  // Vitest wraps a failed module factory in its own non-retryable import error.
  expect(failedChunk.attempts).toHaveBeenCalledTimes(1)
  expect(error).toHaveBeenCalledWith(
    '[ComfyBatchJobCenter] Failed to load or render:',
    expect.any(Error),
    expect.any(Object)
  )
  expect(escaped).toBe(false)
  expect(screen.queryByText('Root crashed')).toBeNull()
  expect(screen.getByText('App shell survives')).toBeVisible()
  expect(screen.getByText('Recovery notice')).toBeVisible()
})
