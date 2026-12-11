import i18n from '@renderer/i18n'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ComfyHistory } from '@shared/comfy/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ErrorModalInfo from './ErrorModalInfo'

type PromptStatus = ComfyHistory['status']

const comfyState = vi.hoisted(() => ({
  errorPromptStatus: {} as Record<string, PromptStatus>
}))

vi.mock('@renderer/store/hooks/comfyStatus', () => ({
  useComfyStatus: () => ({ state: comfyState }),
  useComfyStatusActions: () => ({}),
  useComfyStatusSelector: <T,>(selector: (state: typeof comfyState) => T): T => selector(comfyState)
}))

const executionErrorStatus = (promptId: string, exceptionMessage: string): PromptStatus => ({
  status_str: 'error',
  completed: false,
  messages: [
    [
      'execution_error',
      {
        prompt_id: promptId,
        timestamp: 1,
        node_id: '9',
        node_type: 'SaveImage',
        executed: [],
        exception_message: exceptionMessage,
        exception_type: 'RuntimeError',
        traceback: [],
        current_inputs: {},
        current_outputs: []
      }
    ]
  ]
})

describe('ErrorModalInfo', () => {
  beforeEach(() => {
    comfyState.errorPromptStatus = {}
  })

  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('shows the translated failure, its normalized reason and closes in en-US', async () => {
    await i18n.changeLanguage('en-US')
    comfyState.errorPromptStatus = { 'task-1': executionErrorStatus('task-1', 'HTTP 401') }
    const setPromptId = vi.fn()
    render(<ErrorModalInfo promptId="task-1" setPromptId={setPromptId} />)

    expect(screen.getByRole('heading', { name: 'Run failed' })).toBeInTheDocument()
    expect(screen.getByText('Task ID:')).toBeInTheDocument()
    expect(screen.getByText('task-1')).toBeInTheDocument()
    expect(screen.getByText('Reason:')).toBeInTheDocument()
    expect(screen.getByText(i18n.t('qapp.run.comfy_login_required'))).toBeInTheDocument()
    expect(screen.queryByText('HTTP 401')).toBeNull()

    // The raw status is collapsed until the user asks for it, and is read-only.
    expect(screen.queryByRole('textbox')).toBeNull()
    const detailsButton = screen.getByRole('button', { name: 'Technical details' })
    expect(detailsButton).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(detailsButton)
    expect(detailsButton).toHaveAttribute('aria-expanded', 'true')
    const details = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(details.readOnly).toBe(true)
    expect(details.value).toContain('"status_str": "error"')

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(setPromptId).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('shows the translated failure and reason and closes in zh-CN', async () => {
    await i18n.changeLanguage('zh-CN')
    comfyState.errorPromptStatus = {
      'task-2': executionErrorStatus('task-2', 'CUDA out of memory')
    }
    const setPromptId = vi.fn()
    render(<ErrorModalInfo promptId="task-2" setPromptId={setPromptId} />)

    expect(screen.getByRole('heading', { name: '运行失败' })).toBeInTheDocument()
    expect(screen.getByText('任务 ID：')).toBeInTheDocument()
    expect(screen.getByText('原因：')).toBeInTheDocument()
    expect(screen.getByText('CUDA out of memory')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '技术详情' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(setPromptId).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('falls back to the no-details text when the status lists no error', async () => {
    await i18n.changeLanguage('zh-CN')
    comfyState.errorPromptStatus = {
      'task-3': { status_str: 'error', completed: false, messages: [] }
    }
    render(<ErrorModalInfo promptId="task-3" setPromptId={vi.fn()} />)

    expect(screen.getByRole('heading', { name: '运行失败' })).toBeInTheDocument()
    expect(screen.getByText('没有错误信息')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('shows only the no-details text and Close when no status was recorded', async () => {
    await i18n.changeLanguage('en-US')
    const setPromptId = vi.fn()
    render(<ErrorModalInfo promptId="task-4" setPromptId={setPromptId} />)

    expect(screen.queryByRole('heading', { name: 'Run failed' })).toBeNull()
    expect(screen.getByText('No error details')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(setPromptId).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('renders nothing while no prompt is selected', () => {
    render(<ErrorModalInfo promptId={null} setPromptId={vi.fn()} />)

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('heading')).toBeNull()
  })
})
