import '@renderer/testUtils/globalLocale'
import i18next from 'i18next'
import type { TFunction } from 'i18next'
import type { ServerStreaming } from '@shared/api/apiUtils/streaming'
import type { GetHistoryResp, WaitPromptIdResp } from '@shared/api/svcComfy'
import type { ComfyHistory } from '@shared/comfy/types'
import type { ResultItem } from '@shared/qApp/resultTypes'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearPendingQAppRun, readPendingQAppRun, writePendingQAppRun } from './qAppPendingRun'
import {
  classifyQAppPromptError,
  handleQAppPromptErrorResult,
  summarizeQAppGeneratedResults,
  waitForQAppPromptResult
} from './qAppPromptResult'
import { normalizeQAppErrorMessage } from './qAppErrorMessage'

describe('waitForQAppPromptResult', () => {
  it('returns existing history without waiting again', async () => {
    const history = {
      'prompt-1': {
        outputs: {},
        prompt: [0, 'prompt-1', {}, { client_id: 'client-1' }, []],
        status: { status_str: 'success', completed: true, messages: [] }
      }
    }

    const getHistory = vi.fn().mockResolvedValue(history)
    const waitPromptId = vi.fn()

    await expect(waitForQAppPromptResult({ getHistory, waitPromptId }, 'prompt-1')).resolves.toBe(
      history['prompt-1']
    )
    expect(waitPromptId).not.toHaveBeenCalled()
  })

  it('falls back to waitPromptId when history is not ready yet', async () => {
    const result = {
      outputs: {},
      prompt: [0, 'prompt-1', {}, { client_id: 'client-1' }, []],
      status: { status_str: 'success', completed: true, messages: [] }
    }

    const getHistory = vi.fn().mockResolvedValue({})
    const waitPromptId = vi.fn().mockImplementation(async (_req, resp) => {
      resp.onData({ 'prompt-1': result })
    })

    await expect(waitForQAppPromptResult({ getHistory, waitPromptId }, 'prompt-1')).resolves.toBe(
      result
    )
    expect(waitPromptId).toHaveBeenCalledOnce()
    // Without a signal the stream is opened exactly as before: no abort receiver.
    const [req, resp] = waitPromptId.mock.calls[0]
    expect(req).toEqual({ prompt_id: 'prompt-1' })
    expect(Object.keys(resp)).toEqual(['onData'])
  })

  describe('with an abort signal', () => {
    const pendingResult = {
      outputs: {},
      prompt: [0, 'task-1', {}, { client_id: 'client-1' }, []],
      status: { status_str: 'success', completed: true, messages: [] }
    } as unknown as ComfyHistory

    type WaitResp = ServerStreaming<WaitPromptIdResp>

    // Like the IPC client: the call stays open until data arrives or its receiver is aborted.
    const createOpenWait = () => {
      const calls: WaitResp[] = []
      const waitPromptId = vi.fn(
        (_req: { prompt_id: string }, resp: WaitResp) =>
          new Promise<void>((resolve) => {
            calls.push(resp)
            resp.abortReceiver?.onAbort(resolve)
          })
      )
      return { calls, waitPromptId }
    }

    it('aborts the waitPromptId stream and rejects when the signal is aborted', async () => {
      const getHistory = vi.fn().mockResolvedValue({})
      const { calls, waitPromptId } = createOpenWait()
      const controller = new AbortController()

      const waiting = waitForQAppPromptResult(
        { getHistory, waitPromptId },
        'task-1',
        controller.signal
      )
      await vi.waitFor(() => expect(waitPromptId).toHaveBeenCalledOnce())
      const receiver = calls[0].abortReceiver
      expect(receiver?.isAborted()).toBe(false)

      controller.abort()

      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
      expect(receiver?.isAborted()).toBe(true)
      // Data that still arrives after the abort does not change the outcome.
      calls[0].onData({ 'task-1': pendingResult })
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('starts no wait when the signal is aborted while the history is read', async () => {
      let answerHistory: (history: GetHistoryResp) => void = () => undefined
      const getHistory = vi.fn(
        () =>
          new Promise<GetHistoryResp>((resolve) => {
            answerHistory = resolve
          })
      )
      const { waitPromptId } = createOpenWait()
      const controller = new AbortController()

      const waiting = waitForQAppPromptResult(
        { getHistory, waitPromptId },
        'task-1',
        controller.signal
      )
      controller.abort()
      answerHistory({})

      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
      expect(waitPromptId).not.toHaveBeenCalled()
    })

    it('resolves normally and stops listening to the signal once the result arrives', async () => {
      const getHistory = vi.fn().mockResolvedValue({})
      const { calls, waitPromptId } = createOpenWait()
      const controller = new AbortController()

      const waiting = waitForQAppPromptResult(
        { getHistory, waitPromptId },
        'task-1',
        controller.signal
      )
      await vi.waitFor(() => expect(waitPromptId).toHaveBeenCalledOnce())
      calls[0].onData({ 'task-1': pendingResult })

      await expect(waiting).resolves.toBe(pendingResult)
      controller.abort()
      expect(calls[0].abortReceiver?.isAborted()).toBe(false)
    })
  })
})

type HistoryStatus = ComfyHistory['status']

// The shapes main synthesizes when it ends the wait for a cancelled task or an unknown 'task-' id.
const interruptedStatus = (promptId: string): HistoryStatus =>
  ({
    status_str: 'error',
    completed: false,
    messages: [
      [
        'execution_interrupted',
        { prompt_id: promptId, timestamp: 1, node_id: '', node_type: '', executed: [] }
      ]
    ]
  }) as unknown as HistoryStatus

const executionErrorStatus = (
  promptId: string,
  exceptionType: string,
  exceptionMessage: string
): HistoryStatus => ({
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
        exception_message: exceptionMessage,
        exception_type: exceptionType,
        traceback: [],
        current_inputs: {},
        current_outputs: []
      }
    ]
  ]
})

const createHandlers = (qAppKey: string, projectId: string) => ({
  clearPendingRun: vi.fn(() => clearPendingQAppRun(qAppKey, projectId)),
  setErrorPromptStatus: vi.fn(),
  notifyError: vi.fn(),
  notifyInfo: vi.fn(),
  formatError: vi.fn((raw: unknown) => `formatted:${String(raw)}`),
  t: i18next.t.bind(i18next) as unknown as TFunction
})

describe('handleQAppPromptErrorResult', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('ends a cancelled run with a neutral notice and no error status', () => {
    writePendingQAppRun({ promptId: 'task-1', qAppKey: 'qapp-1', projectId: 'canvas-1' })
    const handlers = createHandlers('qapp-1', 'canvas-1')

    const kind = handleQAppPromptErrorResult('task-1', interruptedStatus('task-1'), handlers)

    expect(kind).toBe('cancelled')
    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    expect(handlers.notifyInfo).toHaveBeenCalledExactlyOnceWith('\u5df2\u53d6\u6d88\u8fd0\u884c')
    expect(handlers.notifyError).not.toHaveBeenCalled()
    expect(handlers.setErrorPromptStatus).not.toHaveBeenCalled()
  })

  it('drops a task main no longer knows without an error toast', () => {
    writePendingQAppRun({ promptId: 'task-2', qAppKey: 'qapp-1', projectId: 'canvas-1' })
    const handlers = createHandlers('qapp-1', 'canvas-1')

    const kind = handleQAppPromptErrorResult(
      'task-2',
      executionErrorStatus('task-2', 'TaskNotFound', 'Task task-2 no longer exists'),
      handlers
    )

    expect(kind).toBe('task_not_found')
    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    expect(handlers.notifyError).not.toHaveBeenCalled()
    expect(handlers.setErrorPromptStatus).not.toHaveBeenCalled()
  })

  it('records and reports a real execution error', () => {
    writePendingQAppRun({ promptId: 'task-3', qAppKey: 'qapp-1', projectId: 'canvas-1' })
    const handlers = createHandlers('qapp-1', 'canvas-1')
    const status = executionErrorStatus('task-3', 'RuntimeError', 'CUDA out of memory')

    const kind = handleQAppPromptErrorResult('task-3', status, handlers)

    expect(kind).toBe('failed')
    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    expect(handlers.setErrorPromptStatus).toHaveBeenCalledExactlyOnceWith('task-3', status)
    expect(handlers.notifyError).toHaveBeenCalledExactlyOnceWith(
      '\u751f\u6210\u5931\u8d25: formatted:CUDA out of memory'
    )
    expect(handlers.notifyInfo).not.toHaveBeenCalled()
  })

  // Main did not send the task: the page has to say why, in the words it was given.
  it.each([
    ['ModelKeyNotProtectedError', '没有提交：这个模型地址无法中转，模型密钥会被写进图片。'],
    ['ModelKeyComfyUnreachableError', '没有提交：暂时连不上 ComfyUI，请稍后再试。'],
    ['ModelKeyComfyUnreachableError', 'Not sent: ComfyUI cannot be reached at the moment.']
  ])('shows why nothing was sent (%s): %s', (type, reason) => {
    const handlers = createHandlers('qapp-1', 'canvas-1')
    handlers.formatError.mockImplementation((raw) => normalizeQAppErrorMessage(String(raw)))

    handleQAppPromptErrorResult('task-9', executionErrorStatus('task-9', type, reason), handlers)

    expect(handlers.notifyError).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`: ${reason}`)
    )
  })

  it('classifies a prompt error as a failure', () => {
    const status = {
      status_str: 'error',
      completed: false,
      messages: [['prompt_error', { prompt_id: 'p', timestamp: 1, error: { message: 'bad' } }]]
    } as unknown as HistoryStatus

    expect(classifyQAppPromptError(status)).toBe('failed')
  })
})

describe('summarizeQAppGeneratedResults', () => {
  const items = [
    { type: 'image' },
    { type: 'image' },
    { type: 'video' },
    { type: 'text' }
  ] as unknown as ResultItem[]
  const t = i18next.t.bind(i18next) as unknown as TFunction

  afterEach(async () => {
    await i18next.changeLanguage('zh-CN')
  })

  it('lists image and video counts in zh-CN', () => {
    expect(summarizeQAppGeneratedResults(items, t)).toBe(
      '2 \u5f20\u56fe\u7247\u30011 \u4e2a\u89c6\u9891'
    )
  })

  it('lists image and video counts in en-US', async () => {
    await i18next.changeLanguage('en-US')

    expect(summarizeQAppGeneratedResults(items, t)).toBe('2 image(s), 1 video(s)')
  })

  it('returns an empty summary for text-only results', () => {
    expect(summarizeQAppGeneratedResults([{ type: 'text' }] as unknown as ResultItem[], t)).toBe('')
  })
})
