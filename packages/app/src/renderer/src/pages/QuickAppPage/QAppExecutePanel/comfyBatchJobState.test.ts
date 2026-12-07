import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComfyBatchStatus } from '@shared/api/svcComfyBatch'
import { filterDismissedComfyBatchJobs } from './comfyBatchJobState'

const { listJobsMock, getQueueMock } = vi.hoisted(() => ({
  listJobsMock: vi.fn(),
  getQueueMock: vi.fn()
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfyBatch: { listJobs: listJobsMock },
    svcComfy: { getQueue: getQueueMock }
  })
}))

const status = (jobId: string): ComfyBatchStatus => ({
  jobId,
  state: 'error',
  total: 1,
  success: 0,
  failed: 1,
  skipped: 0,
  running: 0,
  pending: 0,
  failedFiles: []
})

describe('Comfy batch job visibility', () => {
  it('refreshes the normal Comfy queue alongside persisted batch jobs', async () => {
    const { refreshComfyBatchJobs, getComfyBatchJobSnapshot } = await import('./comfyBatchJobState')
    const queue = {
      queue_running: [],
      queue_pending: [
        [0, 'task-single', {}, { client_id: 'magicpot-main', created_at: 1_735_000_000_000 }, []]
      ],
      queue_error: []
    }
    listJobsMock.mockResolvedValueOnce({ jobs: [] })
    getQueueMock.mockResolvedValueOnce(queue)

    await refreshComfyBatchJobs()

    expect(getComfyBatchJobSnapshot().queue).toEqual(queue)
  })

  it('filters a dismissed row without changing the source job list', () => {
    const jobs = [status('keep'), status('dismiss')]
    const visible = filterDismissedComfyBatchJobs(jobs, new Set(['dismiss']))

    expect(visible.map((job) => job.jobId)).toEqual(['keep'])
    expect(jobs.map((job) => job.jobId)).toEqual(['keep', 'dismiss'])
  })
})

describe('Comfy batch job store notifications', () => {
  type StoreModule = typeof import('./comfyBatchJobState')
  const emptyQueue = () => ({ queue_running: [], queue_pending: [], queue_error: [] })
  const finished = () => ({ ...status('done'), state: 'completed' as const, success: 1, failed: 0 })
  let store: StoreModule
  let unsubscribe: (() => void) | undefined

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    listJobsMock.mockReset()
    getQueueMock.mockReset()
    store = await import('./comfyBatchJobState')
  })

  afterEach(() => {
    unsubscribe?.()
    unsubscribe = undefined
    vi.useRealTimers()
  })

  const subscribeAndLoad = async (listener: () => void) => {
    unsubscribe = store.subscribeComfyBatchJobs(listener)
    await vi.advanceTimersByTimeAsync(0)
  }

  it.each([
    ['no jobs', () => []],
    ['a finished job', () => [finished()]]
  ])('does not notify on unchanged background polls (%s)', async (_name, jobs) => {
    listJobsMock.mockImplementation(async () => ({ jobs: jobs() }))
    getQueueMock.mockImplementation(async () => emptyQueue())
    const loadingStates: boolean[] = []
    const listener = vi.fn(() => loadingStates.push(store.getComfyBatchJobSnapshot().loading))
    await subscribeAndLoad(listener)
    const afterFirstLoad = listener.mock.calls.length
    const snapshotAfterFirstLoad = store.getComfyBatchJobSnapshot()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(listJobsMock.mock.calls.length).toBeGreaterThanOrEqual(30)
    expect(listener).toHaveBeenCalledTimes(afterFirstLoad)
    expect(store.getComfyBatchJobSnapshot()).toBe(snapshotAfterFirstLoad)
    expect(store.getComfyBatchJobSnapshot().loading).toBe(false)
    // The first load still shows the loading state.
    expect(loadingStates[0]).toBe(true)
    expect(loadingStates.at(-1)).toBe(false)
  })

  it('notifies once when a job changes and keeps the active count in step', async () => {
    listJobsMock.mockImplementation(async () => ({ jobs: [finished()] }))
    getQueueMock.mockImplementation(async () => emptyQueue())
    const listener = vi.fn()
    await subscribeAndLoad(listener)
    const before = listener.mock.calls.length

    listJobsMock.mockImplementation(async () => ({
      jobs: [finished(), { ...status('run'), state: 'running' as const, failed: 0, running: 1 }]
    }))
    await vi.advanceTimersByTimeAsync(2_000)

    expect(listener).toHaveBeenCalledTimes(before + 1)
    expect(store.getComfyBatchJobSnapshot().jobs.map((job) => job.jobId)).toEqual(['run', 'done'])
  })

  it('still shows loading for an explicit refresh and notifies progress updates', async () => {
    listJobsMock.mockImplementation(async () => ({ jobs: [] }))
    getQueueMock.mockImplementation(async () => emptyQueue())
    const listener = vi.fn()
    await subscribeAndLoad(listener)
    const before = listener.mock.calls.length

    const refresh = store.refreshComfyBatchJobs()
    expect(store.getComfyBatchJobSnapshot().loading).toBe(true)
    await refresh
    expect(store.getComfyBatchJobSnapshot().loading).toBe(false)
    expect(listener).toHaveBeenCalledTimes(before + 2)

    store.updateComfyTaskProgress('prompt-1', 3, 10)
    expect(listener).toHaveBeenCalledTimes(before + 3)
    expect(store.getComfyBatchJobSnapshot().progressByPromptId['prompt-1']).toEqual({
      value: 3,
      max: 10
    })
  })

  it('keeps polling after a patch that changes nothing', async () => {
    listJobsMock.mockImplementation(async () => ({ jobs: [] }))
    getQueueMock.mockImplementation(async () => emptyQueue())
    await subscribeAndLoad(vi.fn())
    store.closeComfyBatchCenter()
    const calls = listJobsMock.mock.calls.length

    await vi.advanceTimersByTimeAsync(2_000)

    expect(listJobsMock.mock.calls.length).toBe(calls + 1)
  })
})
