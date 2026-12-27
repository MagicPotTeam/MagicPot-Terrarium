// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { getStatus, notifyError } = vi.hoisted(() => ({
  getStatus: vi.fn(),
  notifyError: vi.fn()
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcPhotoshop: { getRealtimeGenerationStatus: getStatus } })
}))
vi.mock('@renderer/hooks/useMessage', () => {
  const message = { notifyError, notifySuccess: vi.fn() }
  return { useMessage: () => message }
})
vi.mock('../components/QAppContext', () => {
  const context = { qAppCfg: null, workflow: null, setFormStateValue: vi.fn(), currentQAppKey: '' }
  return { useQAppContext: () => context }
})
vi.mock('@renderer/store/hooks/comfyStatus', () => {
  const actions = { appendResults: vi.fn() }
  return { useComfyStatusActions: () => actions }
})

import RealtimeGenerationSwitch from './RealtimeGenerationSwitch'

describe('RealtimeGenerationSwitch', () => {
  afterEach(cleanup)

  it('says why main did not send a pass', async () => {
    getStatus.mockResolvedValue({ isRunning: true })
    getStatus.mockResolvedValueOnce({
      isRunning: true,
      latestNotice: '没有提交：暂时连不上 ComfyUI，请稍后再试。'
    })

    render(<RealtimeGenerationSwitch isConnected isDesignMode={false} buildWorkflow={() => ({})} />)

    await waitFor(() =>
      expect(notifyError).toHaveBeenCalledExactlyOnceWith(
        '没有提交：暂时连不上 ComfyUI，请稍后再试。'
      )
    )
  })
})
