import i18n from '@renderer/i18n'
import type { TFunction } from 'i18next'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { AbortReceiver } from '@shared/api/apiUtils/abortHandler'
import type { ComfyHistory } from '@shared/comfy/types'
import type { ResultItem } from '@shared/qApp/resultTypes'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readPendingQAppRun, writePendingQAppRun } from '../utils/qAppPendingRun'
import { formatQAppErrorMessage, useQAppRunner } from './useQAppRunner'
import { QAPP_COMFY_LOGIN_REQUIRED_MESSAGE } from '../utils/qAppErrorMessage'

const mocks = vi.hoisted(() => ({
  context: {
    validate: undefined as unknown,
    buildWorkflow: undefined as unknown,
    buildSubmitExtraData: undefined as unknown,
    workflow: null as unknown,
    qAppCfg: undefined as unknown,
    currentQAppKey: 'qapp-1' as string | undefined,
    formState: {},
    submitClientId: 'client-1',
    submitSessionKey: undefined as string | undefined
  },
  comfyState: { isConnected: true, isRunning: false, objectInfos: {} },
  setIsConnected: vi.fn(),
  setIsRunning: vi.fn(),
  setObjectInfos: vi.fn(),
  appendResults: vi.fn(),
  setErrorPromptStatus: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  notifyInfo: vi.fn(),
  notifyWarning: vi.fn(),
  closeMessage: vi.fn(),
  transformResults: vi.fn(),
  dispatchQAppResultsToCanvas: vi.fn(),
  svcComfy: {
    getObjectInfo: vi.fn(),
    getHistory: vi.fn(),
    submitWorkflow: vi.fn(),
    waitPromptId: vi.fn()
  }
}))

vi.mock('../components/QAppContext', () => ({
  useQAppContext: () => mocks.context
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({ config: {}, configUtils: {} })
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: mocks.notifySuccess,
    notifyError: mocks.notifyError,
    notifyInfo: mocks.notifyInfo,
    notifyWarning: mocks.notifyWarning,
    closeMessage: mocks.closeMessage
  })
}))

vi.mock('@renderer/store/hooks/comfyStatus', () => ({
  useComfyStatus: () => ({
    state: mocks.comfyState,
    setIsConnected: mocks.setIsConnected,
    setIsRunning: mocks.setIsRunning,
    setObjectInfos: mocks.setObjectInfos,
    appendResults: mocks.appendResults,
    setErrorPromptStatus: mocks.setErrorPromptStatus
  }),
  useComfyStatusActions: () => ({
    setIsConnected: mocks.setIsConnected,
    setIsRunning: mocks.setIsRunning,
    setObjectInfos: mocks.setObjectInfos,
    appendResults: mocks.appendResults,
    setErrorPromptStatus: mocks.setErrorPromptStatus
  }),
  useComfyStatusSelector: <T>(selector: (state: typeof mocks.comfyState) => T): T =>
    selector(mocks.comfyState)
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcComfy: mocks.svcComfy })
}))

vi.mock('../ResultList/resultTransformers', () => ({
  transformResults: mocks.transformResults
}))

vi.mock('../utils/qAppCanvasDispatch', () => ({
  dispatchQAppResultsToCanvas: mocks.dispatchQAppResultsToCanvas
}))

vi.mock('../utils/qAppDependencyCheck', () => ({
  checkQAppDependencies: vi.fn(async () => ({ missingModels: [], missingNodeClasses: [] })),
  hasBlockingQAppDependencyIssues: () => false
}))

const keyT = ((key: string) => key) as unknown as TFunction

describe('formatQAppErrorMessage', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('normalizes nested ComfyUI login failures from serialized IPC errors', () => {
    const error = {
      payload: {
        error: {
          message: 'Unauthorized: Please login first to use this node.'
        }
      }
    }

    expect(formatQAppErrorMessage(error, keyT)).toBe(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE)
    expect(formatQAppErrorMessage(error)).toBe(i18n.t('qapp.run.comfy_login_required'))
  })

  it('maps numeric auth status codes to the QuickApp API guidance when no message is available', () => {
    expect(formatQAppErrorMessage({ status: 401 }, keyT)).toBe(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE)
    expect(formatQAppErrorMessage({ status: 403 }, keyT)).toBe(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE)
  })
})

// Deferred waits: each waitPromptId call stays open until the test settles it or, as with the IPC
// client, its abort receiver is aborted. An aborted wait can still be settled, like a result main
// sent before it saw the abort.
const openWaits = new Map<string, (history: ComfyHistory) => void>()
const waitAbortReceivers = new Map<string, AbortReceiver | undefined>()

const settleWait = async (promptId: string, history: ComfyHistory) => {
  const settle = openWaits.get(promptId)
  if (!settle) throw new Error(`no open wait for ${promptId}`)
  openWaits.delete(promptId)
  await act(async () => {
    settle(history)
  })
}

const history = (
  promptId: string,
  status: Omit<Partial<ComfyHistory['status']>, 'messages'> & { messages?: unknown[] } = {}
): ComfyHistory =>
  ({
    prompt: [0, promptId, {}, {}, []],
    outputs: { '9': { images: [{ filename: 'out.png' }] } },
    status: { status_str: 'success', completed: true, messages: [], ...status }
  }) as unknown as ComfyHistory

const interruptedHistory = (promptId: string) =>
  history(promptId, {
    status_str: 'error',
    completed: false,
    messages: [
      [
        'execution_interrupted',
        { prompt_id: promptId, timestamp: 1, node_id: '', node_type: '', executed: [] }
      ]
    ]
  })

const taskNotFoundHistory = (promptId: string) =>
  history(promptId, {
    status_str: 'error',
    completed: false,
    messages: [
      [
        'execution_error',
        {
          prompt_id: promptId,
          timestamp: 1,
          node_id: '',
          node_type: '',
          executed: [],
          exception_message: `Task ${promptId} is no longer known`,
          exception_type: 'TaskNotFound',
          traceback: [],
          current_inputs: {},
          current_outputs: []
        }
      ]
    ]
  })

const imageItem = (id: string): ResultItem =>
  ({
    id,
    promptId: 'p',
    type: 'image',
    objectUrl: `blob:${id}`,
    fileItem: { filename: `${id}.png` }
  }) as ResultItem

let promptCounter = 0
const nextPromptId = () => {
  promptCounter += 1
  return `task-runner-${promptCounter}`
}

const lastIsRunningValue = () => mocks.setIsRunning.mock.calls.at(-1)?.[0]

describe('useQAppRunner', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    openWaits.clear()
    waitAbortReceivers.clear()
    mocks.comfyState.isConnected = true
    mocks.context.currentQAppKey = 'qapp-1'
    mocks.context.qAppCfg = { outputNodeIds: ['9'] }
    mocks.context.validate = vi.fn(async () => true)
    mocks.context.buildWorkflow = vi.fn(async () => ({}))
    mocks.svcComfy.getObjectInfo.mockResolvedValue({})
    mocks.svcComfy.getHistory.mockResolvedValue({})
    mocks.svcComfy.waitPromptId.mockImplementation(
      (
        req: { prompt_id: string },
        resp: {
          onData: (data: Record<string, ComfyHistory>) => void
          abortReceiver?: AbortReceiver
        }
      ) =>
        new Promise<void>((resolve) => {
          waitAbortReceivers.set(req.prompt_id, resp.abortReceiver)
          resp.abortReceiver?.onAbort(resolve)
          openWaits.set(req.prompt_id, (result) => {
            resp.onData({ [req.prompt_id]: result })
            resolve()
          })
        })
    )
    mocks.transformResults.mockResolvedValue([imageItem('a'), imageItem('b')])
    mocks.dispatchQAppResultsToCanvas.mockReturnValue({ totalCount: 2 })
  })

  afterEach(async () => {
    if (i18n.language !== 'zh-CN') await i18n.changeLanguage('zh-CN')
  })

  const startRun = (promptId: string) => {
    mocks.svcComfy.submitWorkflow.mockResolvedValueOnce({ prompt_id: promptId })
    const view = renderHook(() => useQAppRunner('canvas-1'))
    let runPromise: Promise<void> = Promise.resolve()
    act(() => {
      runPromise = view.result.current.run()
    })
    return { view, finish: () => act(async () => runPromise) }
  }

  describe('run feedback in en-US', () => {
    beforeEach(async () => {
      await i18n.changeLanguage('en-US')
    })

    it('reports a disconnected ComfyUI in English', async () => {
      mocks.comfyState.isConnected = false
      const { result } = renderHook(() => useQAppRunner('canvas-1'))

      await act(async () => {
        await result.current.run()
      })

      expect(mocks.notifyError).toHaveBeenCalledExactlyOnceWith('ComfyUI is not connected')
      expect(mocks.svcComfy.submitWorkflow).not.toHaveBeenCalled()
    })

    it('marks ComfyUI disconnected and stops the run when the preflight cannot reach it', async () => {
      mocks.svcComfy.getObjectInfo.mockRejectedValue(
        new Error('No compatible ComfyUI instance is available')
      )
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { result } = renderHook(() => useQAppRunner('canvas-1'))

      await act(async () => {
        await result.current.run()
      })
      warn.mockRestore()

      expect(mocks.setIsConnected).toHaveBeenCalledExactlyOnceWith(false)
      expect(mocks.notifyError).toHaveBeenCalledExactlyOnceWith('ComfyUI is not connected')
      expect(mocks.context.validate).not.toHaveBeenCalled()
      expect(mocks.svcComfy.submitWorkflow).not.toHaveBeenCalled()
      expect(mocks.setIsRunning).not.toHaveBeenCalledWith(true)
    })

    it('reports a quick app that has not loaded in English', async () => {
      mocks.context.validate = undefined
      const { result } = renderHook(() => useQAppRunner('canvas-1'))

      await act(async () => {
        await result.current.run()
      })

      expect(mocks.notifyError).toHaveBeenCalledExactlyOnceWith(
        'The quick app has not finished loading'
      )
    })

    it('summarizes a successful run in English', async () => {
      const promptId = nextPromptId()
      const { finish } = startRun(promptId)
      await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
      // A run() waits as before, without an abort receiver.
      expect(waitAbortReceivers.has(promptId)).toBe(true)
      expect(waitAbortReceivers.get(promptId)).toBeUndefined()

      await settleWait(promptId, history(promptId))
      await finish()

      expect(mocks.appendResults).toHaveBeenCalledOnce()
      expect(mocks.notifySuccess).toHaveBeenCalledExactlyOnceWith(
        'Done! Added 2 image(s) to the reference area.'
      )
      expect(mocks.notifyError).not.toHaveBeenCalled()
      expect(lastIsRunningValue()).toBe(false)
      expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    })

    it('reports a run without output in English', async () => {
      mocks.transformResults.mockResolvedValue([])
      const promptId = nextPromptId()
      const { finish } = startRun(promptId)
      await waitFor(() => expect(openWaits.has(promptId)).toBe(true))

      await settleWait(promptId, history(promptId))
      await finish()

      expect(mocks.notifyError).toHaveBeenCalledExactlyOnceWith(
        'The workflow finished but produced no output. Check that the workflow is configured correctly.'
      )
      expect(mocks.appendResults).not.toHaveBeenCalled()
      expect(lastIsRunningValue()).toBe(false)
    })
  })

  it('keeps the Chinese success summary in zh-CN', async () => {
    const promptId = nextPromptId()
    const { finish } = startRun(promptId)
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))

    await settleWait(promptId, history(promptId))
    await finish()

    expect(mocks.notifySuccess).toHaveBeenCalledExactlyOnceWith(
      '\u8dd1\u5b8c\u55bd\uff0c\u5df2\u5c06 2 \u5f20\u56fe\u7247 \u653e\u8fdb\u53c2\u8003\u533a\u3002'
    )
  })

  it('ends a run cancelled from the queue with a neutral notice', async () => {
    const promptId = nextPromptId()
    const { finish } = startRun(promptId)
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
    expect(readPendingQAppRun('qapp-1', 'canvas-1')?.promptId).toBe(promptId)

    await settleWait(promptId, interruptedHistory(promptId))
    await finish()

    expect(mocks.notifyInfo).toHaveBeenCalledExactlyOnceWith('\u5df2\u53d6\u6d88\u8fd0\u884c')
    expect(mocks.notifyError).not.toHaveBeenCalled()
    expect(mocks.setErrorPromptStatus).not.toHaveBeenCalled()
    expect(mocks.transformResults).not.toHaveBeenCalled()
    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    expect(lastIsRunningValue()).toBe(false)
  })

  it('drops a stale pending run quietly once main no longer knows its task', async () => {
    const promptId = nextPromptId()
    writePendingQAppRun({ promptId, qAppKey: 'qapp-1', projectId: 'canvas-1' })

    const view = renderHook(() => useQAppRunner('canvas-1'))
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
    expect(mocks.setIsRunning).toHaveBeenLastCalledWith(true)

    await settleWait(promptId, taskNotFoundHistory(promptId))

    await waitFor(() => expect(lastIsRunningValue()).toBe(false))
    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    expect(mocks.notifyError).not.toHaveBeenCalled()
    expect(mocks.setErrorPromptStatus).not.toHaveBeenCalled()
    view.unmount()
  })

  it('keeps waiting through a qAppCfg change and processes the recovered result once', async () => {
    const promptId = nextPromptId()
    writePendingQAppRun({ promptId, qAppKey: 'qapp-1', projectId: 'canvas-1' })

    const view = renderHook(() => useQAppRunner('canvas-1'))
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))

    mocks.context.qAppCfg = { outputNodeIds: ['9', '12'] }
    view.rerender()

    expect(mocks.svcComfy.waitPromptId).toHaveBeenCalledOnce()
    expect(mocks.setIsRunning).not.toHaveBeenCalledWith(false)

    await settleWait(promptId, history(promptId))

    await waitFor(() => expect(lastIsRunningValue()).toBe(false))
    const [, , outputNodeIds] = mocks.transformResults.mock.calls[0]
    expect(mocks.transformResults).toHaveBeenCalledOnce()
    expect(outputNodeIds).toEqual(['9', '12'])
    expect(mocks.appendResults).toHaveBeenCalledOnce()
    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    view.unmount()
  })

  it('resets isRunning when a recovery is superseded and no run() is active', async () => {
    const promptId = nextPromptId()
    writePendingQAppRun({ promptId, qAppKey: 'qapp-2', projectId: 'canvas-1' })
    mocks.context.currentQAppKey = 'qapp-2'

    const view = renderHook(() => useQAppRunner('canvas-1'))
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
    expect(mocks.setIsRunning).toHaveBeenLastCalledWith(true)

    mocks.context.currentQAppKey = 'qapp-1'
    view.rerender()

    expect(lastIsRunningValue()).toBe(false)
    // The pending run stays, so switching back recovers it again.
    expect(readPendingQAppRun('qapp-2', 'canvas-1')?.promptId).toBe(promptId)

    mocks.context.currentQAppKey = 'qapp-2'
    view.rerender()
    expect(lastIsRunningValue()).toBe(true)
    await waitFor(() => expect(mocks.svcComfy.waitPromptId).toHaveBeenCalledTimes(2))

    view.unmount()
    expect(lastIsRunningValue()).toBe(false)
  })

  it('aborts the wait of a superseded recovery and ignores a result that still arrives', async () => {
    const promptId = nextPromptId()
    writePendingQAppRun({ promptId, qAppKey: 'qapp-2', projectId: 'canvas-1' })
    mocks.context.currentQAppKey = 'qapp-2'

    const view = renderHook(() => useQAppRunner('canvas-1'))
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
    const receiver = waitAbortReceivers.get(promptId)
    expect(receiver?.isAborted()).toBe(false)

    mocks.context.currentQAppKey = 'qapp-1'
    view.rerender()

    // The abort reaches the waitPromptId call, which closes its stream and ends main's poll.
    expect(receiver?.isAborted()).toBe(true)
    expect(lastIsRunningValue()).toBe(false)

    await settleWait(promptId, history(promptId))
    await act(async () => {
      await Promise.resolve()
    })

    expect(mocks.transformResults).not.toHaveBeenCalled()
    expect(mocks.appendResults).not.toHaveBeenCalled()
    expect(mocks.notifySuccess).not.toHaveBeenCalled()
    expect(mocks.notifyError).not.toHaveBeenCalled()
    expect(readPendingQAppRun('qapp-2', 'canvas-1')?.promptId).toBe(promptId)
    view.unmount()
  })

  it('aborts the recovery wait when the runner unmounts', async () => {
    const promptId = nextPromptId()
    writePendingQAppRun({ promptId, qAppKey: 'qapp-1', projectId: 'canvas-1' })

    const view = renderHook(() => useQAppRunner('canvas-1'))
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
    const receiver = waitAbortReceivers.get(promptId)
    expect(receiver?.isAborted()).toBe(false)

    view.unmount()

    expect(receiver?.isAborted()).toBe(true)
    expect(lastIsRunningValue()).toBe(false)
  })

  it("leaves a single wait in main after StrictMode's double effect", async () => {
    const promptId = nextPromptId()
    writePendingQAppRun({ promptId, qAppKey: 'qapp-1', projectId: 'canvas-1' })

    const view = renderHook(() => useQAppRunner('canvas-1'), { reactStrictMode: true })
    await waitFor(() => expect(openWaits.has(promptId)).toBe(true))
    await act(async () => {
      await Promise.resolve()
    })

    // The first effect run was superseded before its history read ended, so it opened no wait.
    expect(mocks.svcComfy.waitPromptId).toHaveBeenCalledOnce()
    expect(waitAbortReceivers.get(promptId)?.isAborted()).toBe(false)

    await settleWait(promptId, history(promptId))
    await waitFor(() => expect(lastIsRunningValue()).toBe(false))
    expect(mocks.appendResults).toHaveBeenCalledOnce()
    view.unmount()
  })

  it('clears a pending run stored with a raw ComfyUI prompt id and does not recover it', async () => {
    writePendingQAppRun({ promptId: 'abc-123', qAppKey: 'qapp-1', projectId: 'canvas-1' })
    expect(localStorage.length).toBe(1)

    const view = renderHook(() => useQAppRunner('canvas-1'))
    await act(async () => {
      await Promise.resolve()
    })

    expect(localStorage.length).toBe(0)
    expect(mocks.svcComfy.getHistory).not.toHaveBeenCalled()
    expect(mocks.svcComfy.waitPromptId).not.toHaveBeenCalled()
    expect(mocks.setIsRunning).not.toHaveBeenCalled()
    view.unmount()
  })

  it('does not reset isRunning for a superseded recovery while a run() is active', async () => {
    const runPromptId = nextPromptId()
    const { view, finish } = startRun(runPromptId)
    await waitFor(() => expect(openWaits.has(runPromptId)).toBe(true))

    const stalePromptId = nextPromptId()
    writePendingQAppRun({ promptId: stalePromptId, qAppKey: 'qapp-2', projectId: 'canvas-1' })
    mocks.context.currentQAppKey = 'qapp-2'
    view.rerender()
    await waitFor(() => expect(openWaits.has(stalePromptId)).toBe(true))

    mocks.setIsRunning.mockClear()
    mocks.context.currentQAppKey = 'qapp-1'
    view.rerender()

    expect(mocks.setIsRunning).not.toHaveBeenCalledWith(false)

    await settleWait(runPromptId, history(runPromptId))
    await finish()

    expect(lastIsRunningValue()).toBe(false)
    expect(mocks.appendResults).toHaveBeenCalledOnce()
    view.unmount()
  })
})
