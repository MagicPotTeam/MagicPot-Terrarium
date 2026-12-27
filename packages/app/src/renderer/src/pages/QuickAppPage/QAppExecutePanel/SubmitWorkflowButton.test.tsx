import i18n from '@renderer/i18n'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ComfyHistory } from '@shared/comfy/types'
import type { ResultItem } from '@shared/qApp/resultTypes'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SubmitWorkflowButton from './SubmitWorkflowButton'

const mocks = vi.hoisted(() => ({
  notifyError: vi.fn(),
  setIsRunning: vi.fn(),
  appendResults: vi.fn(),
  setErrorPromptStatus: vi.fn(),
  transformResults: vi.fn(),
  emitTrace: vi.fn(),
  submitWorkflow: vi.fn(),
  confirmModelKeys: vi.fn(async () => ({ proceed: true }) as Record<string, unknown>),
  history: null as unknown
}))

vi.mock('@renderer/components/modelKeyConfirm', () => ({
  confirmModelKeys: mocks.confirmModelKeys
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: vi.fn(),
    notifyError: mocks.notifyError,
    notifyInfo: vi.fn(),
    notifyWarning: vi.fn(),
    closeMessage: vi.fn()
  })
}))

vi.mock('@renderer/store/hooks/comfyStatus', () => ({
  useComfyStatus: () => ({
    state: { isRunning: false },
    setIsRunning: mocks.setIsRunning,
    appendResults: mocks.appendResults,
    setErrorPromptStatus: mocks.setErrorPromptStatus
  }),
  useComfyStatusActions: () => ({
    setIsRunning: mocks.setIsRunning,
    appendResults: mocks.appendResults,
    setErrorPromptStatus: mocks.setErrorPromptStatus
  }),
  useComfyStatusSelector: <T,>(selector: (state: { isRunning: boolean }) => T): T =>
    selector({ isRunning: false })
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfy: {
      submitWorkflow: mocks.submitWorkflow,
      waitPromptId: async (
        req: { prompt_id: string },
        resp: { onData: (data: Record<string, unknown>) => void }
      ) => {
        resp.onData({ [req.prompt_id]: mocks.history })
      }
    }
  })
}))

vi.mock('../components/QAppContext', () => ({
  useQAppContext: () => ({
    currentQAppKey: 'qapp-1',
    buildSubmitExtraData: undefined,
    submitClientId: 'client-1',
    submitSessionKey: undefined
  })
}))

vi.mock('../ResultList/resultTransformers', () => ({
  transformResults: mocks.transformResults
}))

vi.mock('../utils/qAppCanvasDispatch', () => ({
  dispatchQAppResultsToCanvas: vi.fn(() => ({ totalCount: 0 }))
}))

vi.mock('@renderer/features/projectTrace/projectTraceRuntime', () => ({
  emitProjectTraceRuntimeEvent: mocks.emitTrace
}))

const PROMPT_ID = 'task-submit-1'

const errorHistory = (messages: unknown[]) =>
  ({
    prompt: [0, PROMPT_ID, {}, {}, []],
    outputs: {},
    status: { status_str: 'error', completed: false, messages }
  }) as unknown as ComfyHistory

const executionError = errorHistory([
  [
    'execution_error',
    {
      prompt_id: PROMPT_ID,
      timestamp: 1,
      node_id: '3',
      node_type: 'KSampler',
      executed: [],
      exception_message: 'CUDA out of memory',
      exception_type: 'RuntimeError',
      traceback: [],
      current_inputs: {},
      current_outputs: []
    }
  ]
])

const interrupted = errorHistory([
  [
    'execution_interrupted',
    { prompt_id: PROMPT_ID, timestamp: 1, node_id: '', node_type: '', executed: [] }
  ]
])

const success = {
  prompt: [0, PROMPT_ID, {}, {}, []],
  outputs: { '9': { images: [{ filename: 'out.png' }] } },
  status: { status_str: 'success', completed: true, messages: [] }
} as unknown as ComfyHistory

const imageItems = [
  { id: 'a', promptId: PROMPT_ID, type: 'image', objectUrl: 'blob:a', fileItem: {} },
  { id: 'b', promptId: PROMPT_ID, type: 'image', objectUrl: 'blob:b', fileItem: {} }
] as ResultItem[]

const TEXT = {
  'en-US': {
    failed: 'Generation failed: CUDA out of memory',
    inputImage: 'Generation failed: Load an image before generating',
    succeeded: 'Done: 2 image(s)',
    noOutput:
      '⚠️ The workflow finished but produced no output. Check that the workflow is configured correctly.',
    cancelled: 'Run cancelled'
  },
  'zh-CN': {
    failed: '失败: 生成失败: CUDA out of memory',
    inputImage: '失败: 生成失败: 请先加载图像后再生成',
    succeeded: '成功: 2 张图片',
    noOutput: '⚠️ 工作流执行完成，但没有生成任何输出。请检查工作流配置是否正确。',
    cancelled: '已取消运行'
  }
} as const

const renderButton = () =>
  render(
    <SubmitWorkflowButton
      isConnected
      isDesignMode={false}
      outputNodeIds={['9']}
      validate={() => true}
      buildWorkflow={() => ({})}
    />
  )

const clickGenerate = () => fireEvent.click(screen.getByRole('button'))

const findAlert = async (text: string) => {
  const message = await screen.findByText(text)
  const alert = message.closest('.MuiAlert-root')
  expect(alert).not.toBeNull()
  return alert as HTMLElement
}

describe('SubmitWorkflowButton and the leave about model keys', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.submitWorkflow.mockResolvedValue({ prompt_id: PROMPT_ID })
    mocks.transformResults.mockResolvedValue([])
    mocks.history = success
    await i18n.changeLanguage('en-US')
  })

  it('sends nothing when the user says no, and says so', async () => {
    mocks.confirmModelKeys.mockResolvedValueOnce({ proceed: false })
    renderButton()
    clickGenerate()
    await findAlert('Nothing was sent.')
    expect(mocks.submitWorkflow).not.toHaveBeenCalled()
    expect(mocks.setIsRunning).toHaveBeenLastCalledWith(false)
  })

  it('names the leave in the submission', async () => {
    mocks.confirmModelKeys.mockResolvedValueOnce({ proceed: true, keyConsentId: 'c1' })
    renderButton()
    clickGenerate()
    await vi.waitFor(() =>
      expect(mocks.submitWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({ keyConsentId: 'c1', qAppKey: 'qapp-1' })
      )
    )
    expect(mocks.confirmModelKeys).toHaveBeenCalledWith({
      kind: 'task',
      workflow: {},
      qAppKey: 'qapp-1'
    })
  })
})

describe.each(['en-US', 'zh-CN'] as const)('SubmitWorkflowButton status in %s', (language) => {
  const text = TEXT[language]

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.submitWorkflow.mockResolvedValue({ prompt_id: PROMPT_ID })
    mocks.transformResults.mockResolvedValue(imageItems)
    await i18n.changeLanguage(language)
  })

  afterEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('shows an execution error as an error alert', async () => {
    mocks.history = executionError
    renderButton()
    clickGenerate()

    const alert = await findAlert(text.failed)
    expect(alert).toHaveClass('MuiAlert-standardError')
    expect(mocks.setErrorPromptStatus).toHaveBeenCalledOnce()
  })

  it('shows a failure before completion as an error alert with the friendly message', async () => {
    mocks.submitWorkflow.mockRejectedValue(
      new Error("[Errno 2] No such file or directory: 'input/missing.png'")
    )
    renderButton()
    clickGenerate()

    const alert = await findAlert(text.inputImage)
    expect(alert).toHaveClass('MuiAlert-standardError')
  })

  it('shows a successful run as an info alert', async () => {
    mocks.history = success
    renderButton()
    clickGenerate()

    const alert = await findAlert(text.succeeded)
    expect(alert).toHaveClass('MuiAlert-standardInfo')
    expect(mocks.appendResults).toHaveBeenCalledOnce()
  })

  it('keeps a run without output as an info alert', async () => {
    mocks.history = success
    mocks.transformResults.mockResolvedValue([])
    renderButton()
    clickGenerate()

    const alert = await findAlert(text.noOutput)
    expect(alert).toHaveClass('MuiAlert-standardInfo')
  })

  it('shows a cancelled run as an info alert without recording an error', async () => {
    mocks.history = interrupted
    renderButton()
    clickGenerate()

    const alert = await findAlert(text.cancelled)
    expect(alert).toHaveClass('MuiAlert-standardInfo')
    expect(mocks.setErrorPromptStatus).not.toHaveBeenCalled()
    expect(mocks.notifyError).not.toHaveBeenCalled()
    expect(mocks.emitTrace).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
  })
})
