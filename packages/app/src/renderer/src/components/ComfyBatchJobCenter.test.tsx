import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ThemeProvider } from '@mui/material'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComfyBatchStatus } from '@shared/api/svcComfyBatch'
import type { GetQueueResp } from '@shared/api/svcComfy'
import type { DropResult } from '@hello-pangea/dnd'
import type { ReactNode } from 'react'
import { theme } from '@renderer/theme'
import ComfyBatchJobCenter from './ComfyBatchJobCenter'

const { dndState } = vi.hoisted(() => ({
  dndState: {
    onDragEnd: undefined as ((result: DropResult) => void) | undefined
  }
}))

vi.mock('@hello-pangea/dnd', () => ({
  DragDropContext: ({
    children,
    onDragEnd
  }: {
    children: ReactNode
    onDragEnd: (result: DropResult) => void
  }) => {
    dndState.onDragEnd = onDragEnd
    return children as React.JSX.Element
  },
  Droppable: ({ children }: { children: (provided: never) => ReactNode }) =>
    children({ innerRef: vi.fn(), droppableProps: {} } as never) as React.JSX.Element,
  Draggable: ({ children }: { children: (provided: never, snapshot: never) => ReactNode }) =>
    children(
      { innerRef: vi.fn(), draggableProps: {}, dragHandleProps: {} } as never,
      { isDragging: false } as never
    ) as React.JSX.Element
}))

const { cancelMock, removeMock, retryMock, reorderMock, progressMock, clearProgressMock } =
  vi.hoisted(() => ({
    cancelMock: vi.fn(),
    removeMock: vi.fn(),
    retryMock: vi.fn(),
    reorderMock: vi.fn(),
    progressMock: vi.fn(),
    clearProgressMock: vi.fn()
  }))
let comfyEventCallback: ((event: { type: string; data: Record<string, unknown> }) => void) | null =
  null
const state = {
  jobs: [] as ComfyBatchStatus[],
  queue: {
    queue_running: [],
    queue_pending: [],
    queue_error: []
  } as GetQueueResp,
  progressByPromptId: {} as Record<string, { value?: number; max?: number }>,
  selectedJobId: undefined as string | undefined,
  centerOpen: true,
  detailOpen: false,
  loading: false,
  error: undefined as string | undefined
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: vi.fn(), notifyInfo: vi.fn() })
}))

vi.mock('@renderer/hooks/useComfyEvent', () => ({
  useComfyEventCallback: (
    callback: (event: { type: string; data: Record<string, unknown> }) => void
  ) => {
    comfyEventCallback = callback
  }
}))

vi.mock('../pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState', () => ({
  cancelComfyBatchJob: cancelMock,
  cancelComfyQueueTask: cancelMock,
  closeComfyBatchCenter: vi.fn(),
  closeComfyBatchJobDetails: vi.fn(),
  removeComfyBatchJob: removeMock,
  openComfyBatchJob: vi.fn(),
  refreshComfyBatchJobs: vi.fn(),
  retryComfyBatchJob: retryMock,
  reorderComfyBatchJob: reorderMock,
  updateComfyTaskProgress: progressMock,
  clearComfyTaskProgress: clearProgressMock,
  useComfyBatchJobs: () => state
}))

const renderCenter = (): void => {
  render(
    <ThemeProvider theme={theme}>
      <ComfyBatchJobCenter />
    </ThemeProvider>
  )
}

describe('ComfyBatchJobCenter', () => {
  beforeEach(() => {
    cancelMock.mockReset()
    cancelMock.mockResolvedValue({})
    removeMock.mockReset()
    removeMock.mockResolvedValue({})
    retryMock.mockReset()
    retryMock.mockResolvedValue({})
    reorderMock.mockReset()
    reorderMock.mockResolvedValue({})
    progressMock.mockReset()
    clearProgressMock.mockReset()
    comfyEventCallback = null
    dndState.onDragEnd = undefined
    state.selectedJobId = undefined
    state.centerOpen = true
    state.detailOpen = false
    state.error = undefined
    state.jobs = [
      {
        jobId: 'job-1',
        state: 'completed',
        sourceDir: 'source',
        total: 1,
        success: 1,
        failed: 0,
        skipped: 0,
        running: 0,
        pending: 0,
        failedFiles: []
      }
    ]
    state.queue = { queue_running: [], queue_pending: [], queue_error: [] }
    state.progressByPromptId = {}
  })

  it('cancels and removes a row without opening the job details', async () => {
    renderCenter()

    const removeButton = screen.getByRole('button', { name: 'qapp.batch.cancel_and_remove' })
    fireEvent.click(removeButton)

    expect(cancelMock).toHaveBeenCalledWith('job-1')
    await vi.waitFor(() => expect(removeMock).toHaveBeenCalledWith('job-1'))
    expect(screen.queryByText('qapp.batch.detail_title')).not.toBeInTheDocument()
  })

  it.each(['running', 'queued'] as const)(
    'asks before stopping and removing a %s batch',
    async (jobState) => {
      state.jobs = [{ ...state.jobs[0], state: jobState, success: 0, pending: 1 }]
      renderCenter()

      fireEvent.click(screen.getByRole('button', { name: 'qapp.batch.cancel_and_remove' }))

      const confirm = await screen.findByRole('alertdialog', {
        name: 'qapp.batch.cancel_and_remove_confirm'
      })
      expect(cancelMock).not.toHaveBeenCalled()
      expect(removeMock).not.toHaveBeenCalled()

      fireEvent.click(within(confirm).getByRole('button', { name: 'qapp.batch.stop_and_remove' }))

      expect(cancelMock).toHaveBeenCalledWith('job-1')
      await vi.waitFor(() => expect(removeMock).toHaveBeenCalledWith('job-1'))
      expect(screen.queryByText('qapp.batch.detail_title')).not.toBeInTheDocument()
    }
  )

  it('keeps a running batch when its stop confirmation is dismissed', async () => {
    state.jobs = [{ ...state.jobs[0], state: 'running', success: 0, pending: 1 }]
    renderCenter()

    fireEvent.click(screen.getByRole('button', { name: 'qapp.batch.cancel_and_remove' }))
    const confirm = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'qapp.batch.keep_running' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(cancelMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
  })

  it('allows retrying failed items while the batch is running', async () => {
    state.jobs = [
      {
        ...state.jobs[0],
        state: 'running',
        total: 3,
        failed: 1,
        running: 1,
        pending: 1,
        failedFiles: ['first.jpg']
      }
    ]
    state.selectedJobId = 'job-1'
    state.detailOpen = true
    renderCenter()

    fireEvent.click(screen.getByRole('button', { name: 'qapp.batch.retry' }))

    await vi.waitFor(() => expect(retryMock).toHaveBeenCalledWith('job-1'))
  })

  it('does not offer retry for a running batch with no failed items', () => {
    state.jobs = [
      {
        ...state.jobs[0],
        state: 'running',
        failed: 0,
        running: 1,
        pending: 1,
        failedFiles: []
      }
    ]
    state.selectedJobId = 'job-1'
    state.detailOpen = true
    renderCenter()

    expect(screen.queryByRole('button', { name: 'qapp.batch.retry' })).not.toBeInTheDocument()
  })

  it('renders running and queued batches in one draggable list and sends absolute positions', async () => {
    state.jobs = [
      {
        ...state.jobs[0],
        jobId: 'running-job',
        state: 'running',
        sourceDir: 'running-source',
        total: 2,
        running: 1,
        pending: 1,
        success: 0,
        queuePosition: 2
      },
      {
        ...state.jobs[0],
        jobId: 'queued-job',
        state: 'queued',
        sourceDir: 'queued-source',
        total: 1,
        running: 0,
        pending: 1,
        success: 0,
        queuePosition: 1
      },
      {
        ...state.jobs[0],
        jobId: 'terminal-job',
        state: 'completed',
        sourceDir: 'terminal-source'
      }
    ]
    renderCenter()

    expect(screen.getAllByTitle('qapp.batch.drag_to_reorder')).toHaveLength(2)
    expect(screen.getByText('running-source')).toBeInTheDocument()
    expect(screen.getByText('queued-source')).toBeInTheDocument()
    expect(screen.getByText('terminal-source')).toBeInTheDocument()

    dndState.onDragEnd?.({
      draggableId: 'queued-job',
      source: { droppableId: 'comfy-batch-active-jobs', index: 1 },
      destination: { droppableId: 'comfy-batch-active-jobs', index: 0 }
    } as DropResult)

    await vi.waitFor(() => expect(reorderMock).toHaveBeenCalledWith('queued-job', 1))
  })

  it('forwards ComfyUI progress events to the unified task store', () => {
    renderCenter()

    comfyEventCallback?.({
      type: 'progress',
      data: { prompt_id: 'task-single', value: 2, max: 5 }
    })

    expect(progressMock).toHaveBeenCalledWith('task-single', 2, 5)
  })

  it('shows and cancels an ordinary ComfyUI task in the center', async () => {
    state.jobs = []
    state.queue = {
      queue_running: [[1, 'task-single', {}, { client_id: 'client', created_at: 1 }, []]],
      queue_pending: [],
      queue_error: []
    }
    state.progressByPromptId = { 'task-single': { value: 2, max: 5 } }
    renderCenter()

    expect(
      screen.getByRole('progressbar', { name: 'qapp.batch.single_task_progress' })
    ).toHaveAttribute('aria-valuenow', '40')
    const cancelButton = screen.getByRole('button', { name: 'qapp.batch.cancel_single_task' })
    fireEvent.click(cancelButton)

    await vi.waitFor(() => expect(cancelMock).toHaveBeenCalledWith('task-single'))
  })
})
