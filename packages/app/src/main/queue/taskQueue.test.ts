import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskResultError } from './taskError'
import type { ComfyHistory, Workflow } from '@shared/comfy/types'
import { encodeDeferredComfyImageInputValue } from '@shared/comfy/deferredImages'

const {
  promptMock,
  uploadImageMock,
  freeMemoryMock,
  isRemoteComfyUIMock,
  objectInfoMock,
  orderedInstancesMock,
  invalidatePoolMock,
  waitPromptIdMock
} = vi.hoisted(() => ({
  promptMock: vi.fn(async (_req: unknown) => ({ prompt_id: 'comfy-prompt-1' })),
  uploadImageMock: vi.fn(async (_fileItem: unknown, _image: unknown) => ({
    filename: 'uploaded-input.png',
    type: 'input'
  })),
  freeMemoryMock: vi.fn(async (_req?: unknown) => undefined),
  isRemoteComfyUIMock: vi.fn(() => false),
  objectInfoMock: vi.fn(async () => ({ KSampler: {} })),
  orderedInstancesMock: vi.fn(),
  invalidatePoolMock: vi.fn(),
  waitPromptIdMock: vi.fn(
    async (
      _cli: unknown,
      promptId: string,
      _timeout?: number,
      _poll?: number,
      _shouldCancel?: () => boolean,
      _signal?: AbortSignal
    ) => {
      return {
        prompt: [0, promptId, {} as Workflow, { client_id: 'transport-client' }, []],
        outputs: {},
        status: {
          status_str: 'success',
          completed: true,
          messages: []
        }
      } as ComfyHistory
    }
  )
}))

const defaultPoolClient = {
  prompt: (req: unknown) => promptMock(req),
  uploadImage: (fileItem: unknown, image: unknown) => uploadImageMock(fileItem, image),
  objectInfo: () => objectInfoMock(),
  freeMemory: (req?: unknown) => freeMemoryMock(req)
}

vi.mock('../comfy/http', () => ({
  COMFY_PROCESS_TRANSPORT_CLIENT_ID: 'magicpot-main-test',
  ComfyHttpCli: class MockComfyHttpCli {
    async prompt(req: unknown) {
      return promptMock(req)
    }

    async uploadImage(fileItem: unknown, image: unknown) {
      return uploadImageMock(fileItem, image)
    }

    async interrupt() {
      return undefined
    }

    async cancel() {
      return undefined
    }

    async freeMemory(req?: unknown) {
      return freeMemoryMock(req)
    }

    isRemoteComfyUI() {
      return isRemoteComfyUIMock()
    }
  }
}))

vi.mock('../comfy/logic', () => ({
  waitPromptId: waitPromptIdMock
}))

vi.mock('../comfy/comfyInstancePool', () => ({
  getComfyInstancePool: () => ({
    orderedAvailableInstances: orderedInstancesMock,
    invalidate: invalidatePoolMock
  })
}))

/** What the user reads for a prompt that ComfyUI lost (main-process dictionary, mainText.ts). */
const LOST_PROMPT_TEXT = {
  ComfyLostContactError: {
    'en-US': 'Lost contact with ComfyUI. Check that it is still running, then run the task again.',
    'zh-CN': '与 ComfyUI 失去连接。请确认 ComfyUI 仍在运行，然后重新运行任务。'
  },
  ComfyPromptVanishedError: {
    'en-US': 'ComfyUI no longer has this task (it may have restarted). Run it again.',
    'zh-CN': 'ComfyUI 中已没有这个任务（它可能已重启）。请重新运行。'
  }
} as const

const queuedTask = (cleanupAfterRun = false) => ({
  id: '',
  type: 'comfy_prompt' as const,
  client_id: 'logical-client',
  created_at: Date.now(),
  prompt_id: null,
  payload: {} as Workflow,
  cleanupAfterRun,
  result: null
})

describe('taskQueue transport client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isRemoteComfyUIMock.mockReturnValue(false)
    orderedInstancesMock.mockResolvedValue([
      {
        profile: {
          id: 'default',
          baseUrl: 'http://127.0.0.1:8188/',
          enabled: true,
          maxConcurrency: 1
        },
        client: defaultPoolClient,
        objectInfo: { KSampler: {} }
      }
    ])
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('submits internal tasks through the shared transport client and keeps logical client metadata', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const logicalClientId = 'canvas:thread:canvas-1:thread:agent-2'
    const createdAt = 1710000000000
    const workflow = {} as Workflow

    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: logicalClientId,
      created_at: createdAt,
      prompt_id: null,
      payload: workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(promptMock).toHaveBeenCalledWith({
        prompt: workflow,
        client_id: 'magicpot-main-test',
        extra_data: undefined,
        prompt_id: expect.any(String)
      })

      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('completed')
      expect(task?.result?.prompt[3]).toEqual(
        expect.objectContaining({
          client_id: logicalClientId,
          created_at: createdAt
        })
      )
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('uploads deferred Comfy image inputs before submitting the prompt', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const deferredImageValue = encodeDeferredComfyImageInputValue({
      fileName: 'folder-photo.png',
      mimeType: 'image/png',
      sizeBytes: 2,
      dataUrl: 'data:image/png;base64,SGk='
    })
    const workflow: Workflow = {
      '1': {
        class_type: 'LoadImage',
        inputs: {
          image: deferredImageValue,
          mask: deferredImageValue
        }
      }
    }

    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: 1710000000000,
      prompt_id: null,
      payload: workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(uploadImageMock).toHaveBeenCalledTimes(1)
      expect(uploadImageMock.mock.calls[0][0]).toEqual({
        filename: 'folder-photo.png',
        type: 'input'
      })
      expect(Array.from(uploadImageMock.mock.calls[0][1] as Uint8Array)).toEqual([72, 105])
      expect(promptMock).toHaveBeenCalledWith({
        prompt: {
          '1': {
            class_type: 'LoadImage',
            inputs: {
              image: 'uploaded-input.png',
              mask: 'uploaded-input.png'
            }
          }
        },
        client_id: 'magicpot-main-test',
        extra_data: undefined,
        prompt_id: expect.any(String)
      })

      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('completed')
      expect(task?.payload['1'].inputs.image).toBe('uploaded-input.png')
      expect(task?.result?.prompt[2]['1'].inputs.image).toBe(deferredImageValue)
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('does not resubmit after ambiguous admission and retains the original prompt identity', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const firstClient = {
      prompt: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      waitForPromptAdmission: vi.fn().mockResolvedValue({
        admitted: false,
        promptId: 'requested-prompt'
      }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    const secondClient = {
      prompt: vi.fn().mockResolvedValue({ prompt_id: 'second-prompt' }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        client: firstClient,
        objectInfo: { KSampler: {} }
      },
      {
        profile: {
          id: 'second',
          baseUrl: 'http://second.test/',
          enabled: true,
          maxConcurrency: 1
        },
        client: secondClient,
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      cleanupAfterRun: true,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(firstClient.prompt).toHaveBeenCalledTimes(1)
      expect(firstClient.waitForPromptAdmission).toHaveBeenCalledTimes(1)
      expect(secondClient.prompt).not.toHaveBeenCalled()
      expect(firstClient.freeMemory).not.toHaveBeenCalled()
      expect(taskQueue.getTask(taskId)[0]).toBe('error')
      expect(taskQueue.getTask(taskId)[1]).toMatchObject({
        submissionOutcome: 'unknown',
        prompt_id: firstClient.prompt.mock.calls[0][0].prompt_id,
        comfyInstanceBaseUrl: 'http://first.test/'
      })
      expect(firstClient.waitForPromptAdmission.mock.calls[0]).toHaveLength(3)
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('switches immediately for a definitively refused ComfyUI connection', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const refused = new TypeError('fetch failed')
    Object.defineProperty(refused, 'cause', { value: { code: 'ECONNREFUSED' } })
    const firstClient = {
      prompt: vi.fn().mockRejectedValue(refused),
      waitForPromptAdmission: vi.fn().mockResolvedValue({
        admitted: false,
        promptId: 'requested-prompt'
      }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    const secondClient = {
      prompt: vi.fn().mockResolvedValue({ prompt_id: 'second-prompt' }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        client: firstClient,
        objectInfo: { KSampler: {} }
      },
      {
        profile: { id: 'second', baseUrl: 'http://second.test/', enabled: true, maxConcurrency: 1 },
        client: secondClient,
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(firstClient.prompt).toHaveBeenCalledTimes(1)
      expect(firstClient.waitForPromptAdmission).not.toHaveBeenCalled()
      expect(secondClient.prompt).toHaveBeenCalledTimes(1)
      expect(taskQueue.getTask(taskId)[0]).toBe('completed')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('does not resubmit on an ambiguous ComfyUI server error', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const firstClient = {
      prompt: vi.fn().mockRejectedValue({
        name: 'ComfyPostError',
        status: 503,
        payload: { error: { type: 'server_overloaded' } }
      }),
      waitForPromptAdmission: vi.fn().mockResolvedValue({
        admitted: false,
        promptId: 'requested-prompt'
      }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    const secondClient = {
      prompt: vi.fn().mockResolvedValue({ prompt_id: 'second-prompt' }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        client: firstClient,
        objectInfo: { KSampler: {} }
      },
      {
        profile: { id: 'second', baseUrl: 'http://second.test/', enabled: true, maxConcurrency: 1 },
        client: secondClient,
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(firstClient.prompt).toHaveBeenCalledTimes(1)
      expect(secondClient.prompt).not.toHaveBeenCalled()
      expect(taskQueue.getTask(taskId)[0]).toBe('error')
      expect(taskQueue.getTask(taskId)[1]?.submissionOutcome).toBe('unknown')
      expect(taskQueue.getTask(taskId)[1]?.result?.status.messages).toMatchObject([
        ['execution_error', { exception_message: expect.stringContaining('did not confirm') }]
      ])
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('does not fail over on a client-side prompt validation error', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const firstClient = {
      prompt: vi.fn().mockRejectedValue({
        name: 'ComfyPostError',
        status: 400,
        payload: { error: { type: 'invalid_prompt' } }
      }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    const secondClient = {
      prompt: vi.fn().mockResolvedValue({ prompt_id: 'second-prompt' }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        client: firstClient,
        objectInfo: { KSampler: {} }
      },
      {
        profile: { id: 'second', baseUrl: 'http://second.test/', enabled: true, maxConcurrency: 1 },
        client: secondClient,
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(firstClient.prompt).toHaveBeenCalledTimes(1)
      expect(secondClient.prompt).not.toHaveBeenCalled()
      expect(taskQueue.getTask(taskId)[0]).toBe('error')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('keeps the admitted task on the same instance after an ambiguous submit', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const firstClient = {
      prompt: vi.fn().mockRejectedValue(new TypeError('unknown submit result')),
      waitForPromptAdmission: vi
        .fn()
        .mockImplementation(async (promptId: string) => ({ admitted: true, promptId })),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    const secondClient = {
      prompt: vi.fn(),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        client: firstClient,
        objectInfo: { KSampler: {} }
      },
      {
        profile: {
          id: 'second',
          baseUrl: 'http://second.test/',
          enabled: true,
          maxConcurrency: 1
        },
        client: secondClient,
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(firstClient.prompt).toHaveBeenCalledTimes(1)
      expect(firstClient.waitForPromptAdmission).toHaveBeenCalledTimes(1)
      expect(secondClient.prompt).not.toHaveBeenCalled()
      expect(taskQueue.getTask(taskId)[0]).toBe('completed')
      expect(taskQueue.getTask(taskId)[1]?.prompt_id).toBe(
        firstClient.prompt.mock.calls[0][0].prompt_id
      )
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it.each(['lookup-error', 'foreign-prompt', 'missing-lookup', 'server-message'] as const)(
    'never treats %s as permission to submit on another instance',
    async (mode) => {
      vi.resetModules()
      const taskQueue = await import('./taskQueue')
      const firstClient = {
        prompt: vi.fn().mockRejectedValue(
          mode === 'server-message'
            ? Object.assign(new Error('ECONNREFUSED in upstream processing'), {
                name: 'ComfyPostError',
                status: 503,
                payload: {}
              })
            : new TypeError('fetch failed')
        ),
        waitForPromptAdmission:
          mode === 'missing-lookup'
            ? undefined
            : vi.fn().mockImplementation(async () => {
                if (mode === 'lookup-error') throw new Error('status request failed')
                return { admitted: true, promptId: 'foreign-prompt' }
              }),
        uploadImage: vi.fn(),
        freeMemory: vi.fn()
      }
      const secondClient = { prompt: vi.fn(), uploadImage: vi.fn(), freeMemory: vi.fn() }
      orderedInstancesMock.mockResolvedValueOnce([
        {
          profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
          client: firstClient,
          objectInfo: { KSampler: {} }
        },
        {
          profile: {
            id: 'second',
            baseUrl: 'http://second.test/',
            enabled: true,
            maxConcurrency: 1
          },
          client: secondClient,
          objectInfo: { KSampler: {} }
        }
      ])
      const taskId = taskQueue.addTask({
        id: '',
        type: 'comfy_prompt',
        client_id: 'logical-client',
        created_at: Date.now(),
        prompt_id: null,
        payload: {} as Workflow,
        result: null,
        cleanupAfterRun: true
      })
      try {
        await taskQueue.initTaskQueue()
        await vi.advanceTimersByTimeAsync(1000)
        expect(firstClient.prompt).toHaveBeenCalledOnce()
        expect(secondClient.prompt).not.toHaveBeenCalled()
        expect(waitPromptIdMock).not.toHaveBeenCalled()
        expect(firstClient.freeMemory).not.toHaveBeenCalled()
        const [status, task] = taskQueue.getTask(taskId)
        expect(status).toBe('error')
        expect(task).toMatchObject({
          submissionOutcome: 'unknown',
          comfyInstanceBaseUrl: 'http://first.test/',
          prompt_id: firstClient.prompt.mock.calls[0][0].prompt_id
        })
        if (firstClient.waitForPromptAdmission)
          expect(firstClient.waitForPromptAdmission.mock.calls[0]).toHaveLength(3)
      } finally {
        await taskQueue.stopTaskQueue()
      }
    }
  )

  it('requests ComfyUI memory cleanup after tasks that opt in', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const workflow = {} as Workflow

    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: 1710000000000,
      prompt_id: null,
      payload: workflow,
      cleanupAfterRun: true,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(freeMemoryMock).toHaveBeenCalledTimes(1)
      const [status] = taskQueue.getTask(taskId)
      expect(status).toBe('completed')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('requests ComfyUI memory cleanup for any configured endpoint', async () => {
    vi.resetModules()
    isRemoteComfyUIMock.mockReturnValue(true)
    const taskQueue = await import('./taskQueue')
    const workflow = {} as Workflow

    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: 1710000000000,
      prompt_id: null,
      payload: workflow,
      cleanupAfterRun: true,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(freeMemoryMock).toHaveBeenCalled()
      const [status] = taskQueue.getTask(taskId)
      expect(status).toBe('completed')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('marks tasks as cancelled when they are removed before execution completes', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const logicalClientId = 'canvas:thread:canvas-1:thread:agent-2'
    const workflow = {} as Workflow

    waitPromptIdMock.mockImplementationOnce(
      async (
        _cli: unknown,
        _promptId: string,
        _a: unknown,
        _b: unknown,
        shouldCancel?: () => boolean
      ) =>
        await new Promise((resolve) => {
          const check = () => {
            if (shouldCancel?.()) {
              resolve({
                prompt: [
                  0,
                  'comfy-prompt-1',
                  {} as Workflow,
                  { client_id: 'transport-client' },
                  []
                ],
                outputs: {},
                status: {
                  status_str: 'success',
                  completed: true,
                  messages: []
                }
              } as ComfyHistory)
              return
            }
            setTimeout(check, 0)
          }
          check()
        })
    )

    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: logicalClientId,
      created_at: Date.now(),
      prompt_id: null,
      payload: workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      const cancelled = await taskQueue.cancelTask(taskId)
      expect(cancelled).toBe(true)

      await vi.advanceTimersByTimeAsync(10)

      const [status] = taskQueue.getTask(taskId)
      expect(status).toBe('cancelled')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it.each(['cancelTask', 'cancelTaskByPromptId'] as const)(
    '%s aborts the in-flight history poll and the next queued task starts',
    async (cancelMode) => {
      vi.resetModules()
      const taskQueue = await import('./taskQueue')
      // This poll ignores shouldCancel on purpose: only the task's abort signal can end it.
      waitPromptIdMock.mockImplementationOnce(
        (_cli, _promptId, _timeout, _poll, _shouldCancel, signal) =>
          new Promise<ComfyHistory>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
      )
      const newTask = () => ({
        id: '',
        type: 'comfy_prompt' as const,
        client_id: 'logical-client',
        created_at: Date.now(),
        prompt_id: null,
        payload: {} as Workflow,
        result: null
      })
      const firstTaskId = taskQueue.addTask(newTask())
      const secondTaskId = taskQueue.addTask(newTask())

      try {
        await taskQueue.initTaskQueue()
        await vi.advanceTimersByTimeAsync(1000)
        expect(taskQueue.getTask(firstTaskId)[0]).toBe('running')
        expect(taskQueue.getTask(secondTaskId)[0]).toBe('pending')
        const pollSignal = waitPromptIdMock.mock.calls[0]?.[5]
        expect(pollSignal).toBeInstanceOf(AbortSignal)

        const cancelled =
          cancelMode === 'cancelTask'
            ? await taskQueue.cancelTask(firstTaskId)
            : await taskQueue.cancelTaskByPromptId(
                taskQueue.getTask(firstTaskId)[1]?.prompt_id ?? ''
              )
        expect(cancelled).toBe(true)
        expect(pollSignal?.aborted).toBe(true)
        expect(pollSignal?.reason).toMatchObject({ name: 'AbortError' })

        await vi.advanceTimersByTimeAsync(1000)

        expect(taskQueue.getTask(firstTaskId)[0]).toBe('cancelled')
        expect(taskQueue.getTask(secondTaskId)[0]).toBe('completed')
        expect(promptMock).toHaveBeenCalledTimes(2)
        expect(
          taskQueue.getQueue().cancelled.filter((task) => task.id === firstTaskId)
        ).toHaveLength(1)
      } finally {
        await taskQueue.stopTaskQueue()
      }
    }
  )

  it('files a history poll that keeps timing out as an error, not a cancellation', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const uiText = await import('../i18n/mainText')
    uiText.setUiLanguage('en-US')
    const actualLogic = await vi.importActual<typeof import('../comfy/logic')>('../comfy/logic')
    waitPromptIdMock.mockImplementationOnce((cli, promptId, timeout, poll, shouldCancel, signal) =>
      actualLogic.waitPromptId(
        cli as Parameters<typeof actualLogic.waitPromptId>[0],
        promptId,
        timeout,
        poll,
        shouldCancel,
        signal
      )
    )
    const history = vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        // Like ComfyHttpCli: the /queue lookup lets waitPromptId retry failed polls.
        client: { ...defaultPoolClient, history, view: vi.fn(), getQueue: vi.fn() },
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(taskQueue.getTask(taskId)[0]).toBe('running')

      await vi.advanceTimersByTimeAsync(actualLogic.HISTORY_FAILURE_BUDGET_MS)

      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(task?.result?.status.status_str).toBe('error')
      // The reason reaches the task result, not only the console.
      expect(task?.result?.status.messages).toEqual([
        [
          'execution_error',
          expect.objectContaining({
            prompt_id: task?.prompt_id,
            exception_type: 'ComfyLostContactError',
            exception_message: LOST_PROMPT_TEXT.ComfyLostContactError['en-US']
          })
        ]
      ])
      expect(history.mock.calls.length).toBeGreaterThan(5)
      expect(taskQueue.getQueue().cancelled).toHaveLength(0)
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it.each([
    ['ComfyLostContactError', 'en-US'],
    ['ComfyLostContactError', 'zh-CN'],
    ['ComfyPromptVanishedError', 'en-US'],
    ['ComfyPromptVanishedError', 'zh-CN']
  ] as const)('stores the reason for %s in the %s UI language', async (errorName, language) => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const uiText = await import('../i18n/mainText')
    const logic = await vi.importActual<typeof import('../comfy/logic')>('../comfy/logic')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let thrown: Error | null = null
    waitPromptIdMock.mockImplementationOnce(async (_cli, promptId) => {
      thrown =
        errorName === 'ComfyLostContactError'
          ? new logic.ComfyLostContactError(promptId, 90_000, new TypeError('fetch failed'))
          : new logic.ComfyPromptVanishedError(promptId)
      throw thrown
    })
    uiText.setUiLanguage(language)
    const taskId = taskQueue.addTask(queuedTask())

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(task?.result).toMatchObject({
        prompt: [0, task?.prompt_id, {}, { client_id: 'logical-client' }, []],
        outputs: {},
        status: { status_str: 'error', completed: false }
      })
      expect(task?.result?.status.messages).toEqual([
        [
          'execution_error',
          expect.objectContaining({
            prompt_id: task?.prompt_id,
            node_id: '',
            exception_type: errorName,
            exception_message: LOST_PROMPT_TEXT[errorName][language]
          })
        ]
      ])
      // The console keeps the original, untranslated message with the prompt id.
      expect(thrown).not.toBeNull()
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining((thrown as Error | null)?.message ?? '<no error thrown>')
      )
      expect(taskQueue.getQueue().cancelled).toHaveLength(0)
    } finally {
      await taskQueue.stopTaskQueue()
      uiText.resetUiLanguageForTests()
      consoleError.mockRestore()
    }
  })

  it('reads the UI language when the failure is recorded, not when the task starts', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const uiText = await import('../i18n/mainText')
    const logic = await vi.importActual<typeof import('../comfy/logic')>('../comfy/logic')
    let failPoll: (error: Error) => void = () => undefined
    waitPromptIdMock.mockImplementationOnce(
      () =>
        new Promise<ComfyHistory>((_resolve, reject) => {
          failPoll = reject
        })
    )
    uiText.setUiLanguage('en-US')
    const taskId = taskQueue.addTask(queuedTask())

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)
      expect(taskQueue.getTask(taskId)[0]).toBe('running')

      uiText.setUiLanguage('zh-CN')
      failPoll(new logic.ComfyPromptVanishedError(taskQueue.getTask(taskId)[1]?.prompt_id ?? ''))
      await vi.advanceTimersByTimeAsync(1000)

      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(task?.result?.status.messages[0]?.[1]).toMatchObject({
        exception_message: LOST_PROMPT_TEXT.ComfyPromptVanishedError['zh-CN']
      })
    } finally {
      await taskQueue.stopTaskQueue()
      uiText.resetUiLanguageForTests()
    }
  })

  it('writes a failure archive with no key in it', async () => {
    vi.resetModules()
    const fs = await import('node:fs/promises')
    const writeFile = vi.spyOn(fs.default, 'writeFile').mockResolvedValue(undefined)
    const mkdir = vi.spyOn(fs.default, 'mkdir').mockResolvedValue(undefined)
    const taskQueue = await import('./taskQueue')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const key = 'sk-fake-archived-0123456789'
    waitPromptIdMock.mockImplementationOnce(async () => {
      throw new Error(`401 for ${key}`)
    })
    const taskId = taskQueue.addTask({
      ...queuedTask(),
      payload: {
        '1': { class_type: 'LlmNode', inputs: { api_key: key } }
      } as unknown as Workflow,
      extra_data: { api_key_comfy_org: 'comfy-fake-secret' }
    } as never)

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)
      await vi.waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2))

      const written = writeFile.mock.calls.map((call) => String(call[1])).join('\n')
      expect(written).toContain('LlmNode')
      expect(written).not.toContain(key)
      expect(written).not.toContain('comfy-fake-secret')
      // As the console would print it: an Error turns into {} when serialised.
      const logged = inspect(consoleError.mock.calls, { depth: 9 })
      expect(logged).toContain('[QueueManager] loop: error:')
      expect(logged).not.toContain(key)
      // The task itself keeps what it was given: history takes the keys out when it is read.
      expect(JSON.stringify(taskQueue.getTask(taskId)[1]?.payload)).toContain(key)
    } finally {
      await taskQueue.stopTaskQueue()
      writeFile.mockRestore()
      mkdir.mockRestore()
      consoleError.mockRestore()
    }
  })

  it.each([
    ['a plain Error', () => new Error('Unexpected history payload'), 'Unexpected history payload'],
    [
      'an Error with another name',
      () => Object.assign(new Error('ComfyUI said no'), { name: 'ComfyOtherError' }),
      'ComfyUI said no'
    ],
    ['a thrown string', () => 'not an Error', '任务失败。']
  ])('says what happened in the error result for %s', async (_label, makeError, message) => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const uiText = await import('../i18n/mainText')
    uiText.setUiLanguage('zh-CN')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    waitPromptIdMock.mockImplementationOnce(async () => {
      throw makeError()
    })
    const taskId = taskQueue.addTask(queuedTask())

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(task?.result?.status).toMatchObject({
        status_str: 'error',
        completed: false,
        messages: [['execution_error', { exception_message: message }]]
      })
    } finally {
      await taskQueue.stopTaskQueue()
      uiText.resetUiLanguageForTests()
      consoleError.mockRestore()
    }
  })

  it('does not hold the queue for the memory clean-up of a cancelled task', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    waitPromptIdMock.mockImplementationOnce(
      (_cli, _promptId, _timeout, _poll, _shouldCancel, signal) =>
        new Promise<ComfyHistory>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    // The server stopped answering: the clean-up request never settles.
    freeMemoryMock.mockImplementationOnce(() => new Promise<undefined>(() => undefined))
    const newTask = (cleanupAfterRun: boolean) => ({
      id: '',
      type: 'comfy_prompt' as const,
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      cleanupAfterRun,
      result: null
    })
    const firstTaskId = taskQueue.addTask(newTask(true))
    const secondTaskId = taskQueue.addTask(newTask(false))

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)
      expect(taskQueue.getTask(firstTaskId)[0]).toBe('running')

      await expect(taskQueue.cancelTask(firstTaskId)).resolves.toBe(true)
      await vi.advanceTimersByTimeAsync(1000)

      // The clean-up was still requested, but the next task did not wait for it.
      expect(freeMemoryMock).toHaveBeenCalledTimes(1)
      expect(taskQueue.getTask(firstTaskId)[0]).toBe('cancelled')
      expect(taskQueue.getTask(secondTaskId)[0]).toBe('completed')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('waits for the memory clean-up of a run that was not cancelled', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    let finishCleanup: () => void = () => undefined
    freeMemoryMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishCleanup = () => resolve(undefined)
        })
    )
    const firstTaskId = taskQueue.addTask(queuedTask(true))
    const secondTaskId = taskQueue.addTask(queuedTask(false))

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)
      expect(freeMemoryMock).toHaveBeenCalledTimes(1)

      // The next task starts on freed memory: it waits as long as the clean-up runs.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(taskQueue.getTask(firstTaskId)[0]).toBe('running')
      expect(taskQueue.getTask(secondTaskId)[0]).toBe('pending')
      expect(promptMock).toHaveBeenCalledTimes(1)

      finishCleanup()
      await vi.advanceTimersByTimeAsync(1000)
      expect(taskQueue.getTask(firstTaskId)[0]).toBe('completed')
      expect(taskQueue.getTask(secondTaskId)[0]).toBe('completed')
      expect(promptMock).toHaveBeenCalledTimes(2)
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('stops waiting for the memory clean-up once the task is cancelled during it', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    // The server stopped answering: the clean-up request never settles.
    freeMemoryMock.mockImplementationOnce(() => new Promise<undefined>(() => undefined))
    const firstTaskId = taskQueue.addTask(queuedTask(true))
    const secondTaskId = taskQueue.addTask(queuedTask(false))

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)
      expect(freeMemoryMock).toHaveBeenCalledTimes(1)
      expect(taskQueue.getTask(firstTaskId)[0]).toBe('running')
      expect(taskQueue.getTask(secondTaskId)[0]).toBe('pending')

      await expect(taskQueue.cancelTask(firstTaskId)).resolves.toBe(true)
      await vi.advanceTimersByTimeAsync(1000)

      expect(taskQueue.getTask(firstTaskId)[0]).not.toBe('running')
      expect(taskQueue.getTask(secondTaskId)[0]).toBe('completed')
      expect(promptMock).toHaveBeenCalledTimes(2)
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('does not submit a second time after a /prompt request timeout', async () => {
    vi.resetModules()
    const taskQueue = await import('./taskQueue')
    const firstClient = {
      prompt: vi
        .fn()
        .mockRejectedValue(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        ),
      waitForPromptAdmission: vi.fn().mockResolvedValue({
        admitted: false,
        promptId: 'requested-prompt'
      }),
      uploadImage: vi.fn(),
      freeMemory: vi.fn()
    }
    const secondClient = { prompt: vi.fn(), uploadImage: vi.fn(), freeMemory: vi.fn() }
    orderedInstancesMock.mockResolvedValueOnce([
      {
        profile: { id: 'first', baseUrl: 'http://first.test/', enabled: true, maxConcurrency: 1 },
        client: firstClient,
        objectInfo: { KSampler: {} }
      },
      {
        profile: { id: 'second', baseUrl: 'http://second.test/', enabled: true, maxConcurrency: 1 },
        client: secondClient,
        objectInfo: { KSampler: {} }
      }
    ])
    const taskId = taskQueue.addTask({
      id: '',
      type: 'comfy_prompt',
      client_id: 'logical-client',
      created_at: Date.now(),
      prompt_id: null,
      payload: {} as Workflow,
      result: null
    })

    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)

      expect(firstClient.prompt).toHaveBeenCalledOnce()
      expect(firstClient.waitForPromptAdmission).toHaveBeenCalledOnce()
      expect(secondClient.prompt).not.toHaveBeenCalled()
      expect(invalidatePoolMock).not.toHaveBeenCalled()
      expect(waitPromptIdMock).not.toHaveBeenCalled()
      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(task).toMatchObject({
        submissionOutcome: 'unknown',
        comfyInstanceBaseUrl: 'http://first.test/'
      })
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })
})

describe('taskQueue takes back the passphrases for model keys', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isRemoteComfyUIMock.mockReturnValue(false)
    orderedInstancesMock.mockResolvedValue([
      {
        profile: {
          id: 'default',
          baseUrl: 'http://127.0.0.1:8188/',
          enabled: true,
          maxConcurrency: 1
        },
        client: defaultPoolClient,
        objectInfo: { KSampler: {} }
      }
    ])
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const finished = (status_str: 'success' | 'error') => async (_cli: unknown, promptId: string) =>
    ({
      prompt: [0, promptId, {} as Workflow, { client_id: 'transport-client' }, []],
      outputs: {},
      status: { status_str, completed: true, messages: [] }
    }) as ComfyHistory

  const failing = (name: string) => async (): Promise<ComfyHistory> => {
    throw Object.assign(new Error(name), { name })
  }

  const load = async () => {
    vi.resetModules()
    const guard = await import('../comfy/llmKeyGuard')
    const end = vi.spyOn(guard.modelKeyGuard, 'end')
    const taskQueue = await import('./taskQueue')
    return { ...guard, end, taskQueue }
  }

  const twoInstances = () =>
    [0, 1].map((at) => ({
      profile: {
        id: `p${at}`,
        baseUrl: `http://127.0.0.1:818${at}/`,
        enabled: true,
        maxConcurrency: 1
      },
      client: { ...defaultPoolClient },
      objectInfo: { KSampler: {} }
    }))

  // The fields that the page reads to say what went wrong.
  const shown = (result: unknown) =>
    (result as TaskResultError).status.messages.map((message) => [
      message[0],
      message[0] === 'execution_error' ? message[1].exception_message : undefined
    ])

  const run = async (clientId: string): Promise<unknown[][]> => {
    const { end, taskQueue } = await load()
    taskQueue.addTask({ ...queuedTask(), client_id: clientId })
    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(30_000)
      return end.mock.calls
    } finally {
      await taskQueue.stopTaskQueue()
    }
  }

  const sentId = (): string => (promptMock.mock.calls[0]![0] as { prompt_id: string }).prompt_id

  it.each([
    ['a quick app task that succeeded', 'qapp', finished('success'), true],
    ['a canvas task that succeeded', 'canvas:thread:c1:thread:a', finished('success'), true],
    ['a task that ComfyUI reports as failed', 'qapp', finished('error'), true],
    ['a task ComfyUI no longer has', 'qapp', failing('ComfyPromptVanishedError'), true],
    ['a task with which contact was lost', 'qapp', failing('ComfyLostContactError'), false]
  ])('of %s', async (_name, clientId, history, over) => {
    waitPromptIdMock.mockImplementationOnce(history as never)
    const calls = await run(clientId)
    expect(promptMock).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([[sentId(), over]])
  })

  it('of a task of which it is not known whether ComfyUI took it: kept', async () => {
    promptMock.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
    const calls = await run('qapp')
    expect(calls.map((call) => call[1])).toEqual([false])
  })

  it('of a task cancelled while it runs', async () => {
    const { end, taskQueue } = await load()
    waitPromptIdMock.mockImplementationOnce(async (_cli, _id, _timeout, _poll, _cancel, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()))
      throw new Error('cancelled')
    })
    const taskId = taskQueue.addTask(queuedTask())
    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(1000)
      expect(end).not.toHaveBeenCalled()
      await taskQueue.cancelTask(taskId)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(end.mock.calls).toEqual([[sentId(), true]])
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  describe('with the leave about model keys', () => {
    // Never a real key.
    const key = 'sk-fake-0123456789abcdef'
    const comfy = 'http://comfy.example.test:8188'
    const llm = {
      '1': {
        class_type: 'LLM_api_loader',
        inputs: { base_url: 'https://api.example.test/v1', api_key: key }
      }
    }

    /** A task whose sending goes through the guard, as that of the real client does. */
    const runGuarded = async (keySend?: {
      standing: boolean
      once?: Array<{
        comfyBaseUrl: string
        reasons: ['remote']
        modelConfigIds: string[]
        destinations: string[]
      }>
    }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { taskQueue } = await load()
      const { createModelKeyGuard } = await import('../comfy/llmKeyGuard')
      const guard = createModelKeyGuard({
        fetch: async () => globalThis.fetch,
        config: async () =>
          ({
            llm_config: {
              api_profiles: [{ id: 'small', api_key: key, base_url: 'https://api.example.test/v1' }]
            }
          }) as never,
        sameMachine: { check: async () => 'elsewhere', forget: () => undefined }
      })
      const given: unknown[] = []
      promptMock.mockImplementationOnce((async (req: { keySend?: never; prompt_id: string }) =>
        guard.submit({
          workflow: llm as never,
          comfyBaseUrl: comfy,
          keySend: req.keySend,
          promptId: req.prompt_id,
          idOf: () => req.prompt_id,
          send: async (sent) => {
            given.push(sent)
            return { prompt_id: req.prompt_id }
          }
        })) as never)
      const taskId = taskQueue.addTask({ ...queuedTask(), ...(keySend ? { keySend } : {}) })
      try {
        await taskQueue.initTaskQueue()
        await vi.advanceTimersByTimeAsync(30_000)
        const [status, task] = taskQueue.getTask(taskId)
        return { status, task, given }
      } finally {
        await taskQueue.stopTaskQueue()
        await guard.close()
      }
    }

    it('sends with the leave for this run', async () => {
      const { given } = await runGuarded({
        standing: false,
        once: [
          {
            comfyBaseUrl: comfy,
            reasons: ['remote'],
            modelConfigIds: ['small'],
            destinations: ['https://api.example.test:443']
          }
        ]
      })
      expect(promptMock).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(given)).toContain(key)
    })

    it('never sends the key without leave, and says why', async () => {
      const { given, task } = await runGuarded()
      expect(given).toEqual([])
      const result = JSON.stringify(task?.result)
      expect(result).toContain('This ComfyUI runs on another computer.')
      expect(result).not.toContain(key)
    })
  })

  it('does not try another instance for a key that could not be kept', async () => {
    const { taskQueue, ModelKeyNotProtectedError } = await load()
    orderedInstancesMock.mockResolvedValue(twoInstances())
    // Words that would otherwise count as a failed connection, and send it on to the next one.
    promptMock.mockRejectedValueOnce(
      new ModelKeyNotProtectedError('Not sent: the reason. (fetch failed)')
    )
    const taskId = taskQueue.addTask(queuedTask())
    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(promptMock).toHaveBeenCalledTimes(1)
      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(shown(task?.result)).toEqual([
        ['execution_error', 'Not sent: the reason. (fetch failed)']
      ])
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('gives the task to the next instance when one cannot be asked where it runs', async () => {
    const { taskQueue, ModelKeyComfyUnreachableError } = await load()
    orderedInstancesMock.mockResolvedValue(twoInstances())
    promptMock.mockRejectedValueOnce(new ModelKeyComfyUnreachableError('Not sent: not now.'))
    const taskId = taskQueue.addTask(queuedTask())
    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(promptMock).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(taskQueue.getTask(taskId)[1]?.result)).not.toContain('not now')
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('gives the task once to each instance that has no leave for the key', async () => {
    const { taskQueue, ModelKeyConsentError } = await load()
    orderedInstancesMock.mockResolvedValue(twoInstances())
    const refuse = new ModelKeyConsentError('Not sent: no leave.')
    promptMock.mockRejectedValueOnce(refuse).mockRejectedValueOnce(refuse)
    const taskId = taskQueue.addTask(queuedTask())
    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(promptMock).toHaveBeenCalledTimes(2)
      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(shown(task?.result)).toEqual([['execution_error', 'Not sent: no leave.']])
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })

  it('says that ComfyUI cannot be reached when no instance can be asked', async () => {
    const { taskQueue, ModelKeyComfyUnreachableError } = await load()
    orderedInstancesMock.mockResolvedValue(twoInstances())
    const refuse = new ModelKeyComfyUnreachableError('Not sent: not now.')
    promptMock.mockRejectedValueOnce(refuse).mockRejectedValueOnce(refuse)
    const taskId = taskQueue.addTask(queuedTask())
    try {
      await taskQueue.initTaskQueue()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(promptMock).toHaveBeenCalledTimes(2)
      const [status, task] = taskQueue.getTask(taskId)
      expect(status).toBe('error')
      expect(shown(task?.result)).toEqual([['execution_error', 'Not sent: not now.']])
    } finally {
      await taskQueue.stopTaskQueue()
    }
  })
})
