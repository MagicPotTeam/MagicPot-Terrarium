import React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({
  ready: Promise.resolve() as Promise<void>,
  rootRender: vi.fn(),
  events: [] as string[],
  startScanner: vi.fn(),
  stopScanner: vi.fn(),
  loadFallback: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
}))
const Wrapper = ({ children }: { children: React.ReactNode }) => <>{children}</>
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: f.rootRender }) }))
vi.mock('./i18n', () => ({
  loadFallbackLanguage: f.loadFallback,
  get i18nReady() {
    return f.ready
  }
}))
vi.mock('./App', () => ({
  default: () => {
    f.events.push('app-render')
    return <div>Translated app shell</div>
  }
}))
vi.mock('@emotion/react', () => ({ CacheProvider: Wrapper }))
vi.mock('@emotion/cache', () => ({ default: () => ({}) }))
vi.mock('@mui/material', () => ({ ThemeProvider: Wrapper, CssBaseline: () => null }))
vi.mock('react-redux', () => ({ Provider: Wrapper }))
vi.mock('./theme', () => ({ theme: {} }))
vi.mock('./hooks/useConfig', () => ({ ConfigProvider: Wrapper }))
vi.mock('./hooks/useMessage', () => ({ MessageProvider: Wrapper }))
vi.mock('./hooks/useComfyEvent', () => ({ ComfyEventProvider: Wrapper }))
vi.mock('./utils/loggingOverride', () => ({}))
vi.mock('./utils/performanceMeasureGuard', () => ({ installPerformanceMeasureGuard: vi.fn() }))
vi.mock('./utils/agentManagementRouting', () => ({ shouldForceStartupHomeRoute: () => false }))
vi.mock('./utils/devReload', () => ({ scheduleDevReload: vi.fn() }))
vi.mock('./store', () => ({
  default: { getState: () => ({ layout: {} }) },
  teardownStore: vi.fn()
}))
vi.mock('./RootErrorFallback', () => ({
  RootErrorFallback: () => <div>Startup failed safely</div>
}))
vi.mock('./services/managedMediaReferenceBootstrap', () => ({
  startManagedMediaReferenceScanner: f.startScanner
}))

beforeEach(() => {
  vi.resetModules()
  f.rootRender.mockReset()
  f.events.length = 0
  f.startScanner.mockReset().mockImplementation(() => {
    f.events.push('scanner-start')
    return f.stopScanner
  })
  f.stopScanner.mockReset()
  f.loadFallback.mockClear()
})
afterEach(cleanup)

it('does not render before locale readiness; starts the scanner only after the shell commits', async () => {
  let resolve!: () => void
  f.ready = new Promise<void>((done) => {
    resolve = done
  })
  await import('./main')
  expect(f.rootRender).not.toHaveBeenCalled()
  expect(f.startScanner).not.toHaveBeenCalled()
  expect(f.loadFallback).not.toHaveBeenCalled()
  await act(async () => {
    resolve()
    await f.ready
  })
  expect(f.rootRender).toHaveBeenCalledTimes(1)
  expect(f.startScanner).not.toHaveBeenCalled()
  const mounted = render(f.rootRender.mock.calls[0][0])
  expect(screen.getByText('Translated app shell')).toBeVisible()
  expect(f.loadFallback).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(f.startScanner).toHaveBeenCalledTimes(1))
  expect(f.events).toEqual(['app-render', 'scanner-start'])
  mounted.unmount()
  expect(f.stopScanner).toHaveBeenCalledTimes(1)
})

it('shows the existing error fallback instead of rendering untranslated app content on load failure', async () => {
  let reject!: (error: Error) => void
  f.ready = new Promise<void>((_resolve, fail) => {
    reject = fail
  })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await import('./main')
  await act(async () => {
    reject(new Error('locale chunk missing'))
    await Promise.resolve()
  })
  expect(f.rootRender).toHaveBeenCalledTimes(1)
  render(f.rootRender.mock.calls[0][0])
  expect(screen.getByText('Startup failed safely')).toBeVisible()
  expect(f.events).toEqual([])
  log.mockRestore()
})
