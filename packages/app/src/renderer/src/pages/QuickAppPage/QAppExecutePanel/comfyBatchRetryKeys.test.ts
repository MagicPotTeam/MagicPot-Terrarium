import { beforeEach, describe, expect, it, vi } from 'vitest'

const { confirm, retryFailed } = vi.hoisted(() => ({
  confirm: vi.fn(),
  retryFailed: vi.fn()
}))
vi.mock('@renderer/components/modelKeyConfirm', () => ({ confirmBatchRetryKeys: confirm }))
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfyBatch: { retryFailed, listJobs: async () => ({ jobs: [] }) },
    svcComfy: {
      getQueue: async () => ({ queue_running: [], queue_pending: [], queue_error: [] })
    }
  })
}))

import { retryComfyBatchJob } from './comfyBatchJobState'

beforeEach(() => {
  vi.clearAllMocks()
  retryFailed.mockResolvedValue({ status: { jobId: 'two', state: 'queued', failedFiles: [] } })
})

describe('retrying a batch', () => {
  it('asks about model keys first, and sends nothing on a no', async () => {
    confirm.mockResolvedValue({ proceed: false })
    await retryComfyBatchJob('one')
    expect(confirm).toHaveBeenCalledExactlyOnceWith('one')
    expect(retryFailed).not.toHaveBeenCalled()
  })

  it.each([
    [
      { proceed: true, keyConsentId: 'c1' },
      { jobId: 'one', keyConsentId: 'c1' }
    ],
    [{ proceed: true }, { jobId: 'one' }]
  ])('goes on with %j', async (keys, sent) => {
    confirm.mockResolvedValue(keys)
    await retryComfyBatchJob('one')
    expect(retryFailed).toHaveBeenCalledExactlyOnceWith(sent)
  })
})
