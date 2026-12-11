import React, { StrictMode } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import StartupServices from './StartupServices'

const f = vi.hoisted(() => {
  const stop = vi.fn()
  return {
    stop,
    start: vi.fn(() => stop),
    fallback: vi.fn().mockResolvedValue(undefined)
  }
})
vi.mock('../i18n', () => ({ loadFallbackLanguage: f.fallback }))
vi.mock('../services/managedMediaReferenceBootstrap', () => ({
  startManagedMediaReferenceScanner: f.start
}))

it('ignores a scanner import after unmount, then starts exactly once on StrictMode remount', async () => {
  const first = render(
    <StrictMode>
      <StartupServices />
    </StrictMode>
  )
  expect(f.fallback).toHaveBeenCalled()
  first.unmount()
  await act(async () => {
    await vi.dynamicImportSettled()
  })
  expect(f.start).not.toHaveBeenCalled()

  const second = render(
    <StrictMode>
      <StartupServices />
    </StrictMode>
  )
  await act(async () => {
    await vi.dynamicImportSettled()
  })
  await waitFor(() => {
    expect(f.fallback).toHaveBeenCalledTimes(4)
    expect(f.start).toHaveBeenCalledTimes(1)
  })
  second.unmount()
  expect(f.stop).toHaveBeenCalledTimes(1)
})
