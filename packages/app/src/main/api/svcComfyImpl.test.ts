import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Workflow } from '@shared/comfy/types'
import { COMFY_EVENT_CLIENT_ID_ALL } from '@shared/api/svcComfy'
import type { ComfyHttpCli } from '../comfy/http'
import type { Task, TaskQueueState } from '../queue/taskQueue'
import { ComfySvcImpl } from './svcComfyImpl'
import { getConfig } from '../config/config'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'

const {
  addTaskMock,
  cancelTaskMock,
  cancelTaskByPromptIdMock,
  getQueueMock,
  getTaskMock,
  getTaskByPromptIdMock,
  listenComfyEventMock,
  importManagedMediaStreamMock,
  poolGetObjectInfoMock,
  poolOrderedInstancesMock,
  emitComfyEvent,
  resetComfyTestState,
  setTaskPromptOwner
} = vi.hoisted(() => {
  let activeListener: {
    onEvent: (event: unknown) => void
    onEnd: () => void
  } | null = null

  const taskPromptOwners = new Map<string, { id: string; client_id: string }>()

  return {
    addTaskMock: vi.fn(() => 'task-queued'),
    cancelTaskMock: vi.fn(async () => true),
    cancelTaskByPromptIdMock: vi.fn(async () => true),
    getQueueMock: vi.fn((): TaskQueueState => ({
      running: [],
      pending: [],
      completed: [],
      cancelled: [],
      error: []
    })),
    getTaskMock: vi.fn(() => [null, null] as const),
    getTaskByPromptIdMock: vi.fn((promptId: string) => {
      const task = taskPromptOwners.get(promptId)
      return task ? (['running', task] as const) : ([null, null] as const)
    }),
    listenComfyEventMock: vi.fn(
      (listener: { onEvent: (event: unknown) => void; onEnd: () => void }) => {
        activeListener = listener
      }
    ),
    importManagedMediaStreamMock: vi.fn(),
    poolGetObjectInfoMock: vi.fn(async () => ({ KSampler: {} })),
    poolOrderedInstancesMock: vi.fn(async () => []),
    emitComfyEvent: (event: unknown) => {
      activeListener?.onEvent(event)
    },
    resetComfyTestState: () => {
      activeListener = null
      taskPromptOwners.clear()
    },
    setTaskPromptOwner: (promptId: string, task: { id: string; client_id: string }) => {
      taskPromptOwners.set(promptId, task)
    }
  }
})

vi.mock('../config/config', () => ({
  getConfig: vi.fn(() => ({
    client_id: 'default-client'
  }))
}))

vi.mock('../config/buildEnv', () => ({
  getBuildEnv: vi.fn(() => ({
    env: {
      build: 'development',
      platform: 'windows',
      buildMode: 'embedded',
      packageVersion: 'test'
    },
    pathMap: {
      resources: 'C:/MagicPot/resources',
      file: 'C:/MagicPot',
      data: 'C:/MagicPot/data'
    },
    embeddedDefaults: {
      pythonCmd: '',
      comfyuiDir: '',
      comfyuiArgs: []
    }
  }))
}))

vi.mock('../comfy/loraBypass', () => ({
  processWorkflowLoras: vi.fn((workflow: Workflow) => ({
    workflow
  }))
}))

vi.mock('../queue/taskQueue', () => ({
  addTask: addTaskMock,
  cancelTask: cancelTaskMock,
  cancelTaskByPromptId: cancelTaskByPromptIdMock,
  getQueue: getQueueMock,
  getTask: getTaskMock,
  getTaskByPromptId: getTaskByPromptIdMock
}))

vi.mock('../comfy/state', () => ({
  listenComfyEvent: listenComfyEventMock
}))

vi.mock('../comfy/comfyInstancePool', () => ({
  getComfyInstancePool: () => ({
    getObjectInfo: poolGetObjectInfoMock,
    orderedAvailableInstances: poolOrderedInstancesMock
  })
}))

vi.mock('../llmProxy/chatMediaDir', () => ({
  getChatMediaDir: vi.fn(() => 'C:/media'),
  sanitizeChatMediaScope: (value?: string | null) =>
    String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '') || undefined
}))

vi.mock('../llmProxy/managedMediaStore', () => ({
  DEFAULT_MANAGED_MEDIA_MAX_BYTES: 1024,
  importManagedMediaStream: importManagedMediaStreamMock,
  ManagedMediaImportError: class ManagedMediaImportError extends Error {
    name = 'ManagedMediaImportError'
    constructor(
      public readonly code: string,
      message: string
    ) {
      super(message)
    }
  }
}))

type TestComfyCli = Partial<Pick<ComfyHttpCli, 'objectInfo' | 'viewResponse'>>

const setComfyCli = (svc: ComfySvcImpl, cli: TestComfyCli): void => {
  ;(svc as unknown as { cli: () => TestComfyCli }).cli = () => cli
}

const setObjectInfoMock = (svc: ComfySvcImpl): void =>
  setComfyCli(svc, { objectInfo: vi.fn().mockResolvedValue({}) })

describe('ComfySvcImpl', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetComfyTestState()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('importOutputImage', () => {
    it('validates the descriptor and imports the Comfy response stream', async () => {
      const svc = new ComfySvcImpl()
      const viewResponse = vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'content-type': 'image/png; charset=binary' }
        })
      )
      setComfyCli(svc, { viewResponse })
      const reference = {
        version: 1,
        kind: 'managed',
        relativePath: 'ab/hash.png',
        sha256: 'a'.repeat(64),
        sizeBytes: 3,
        mimeType: 'image/png',
        originalFileName: 'result 1.png'
      }
      importManagedMediaStreamMock.mockResolvedValue({
        reference,
        localMediaUrl: 'local-media:/managed',
        absolutePath: 'hidden',
        metadataPath: 'hidden'
      })

      await expect(
        svc.importOutputImage({
          filename: 'result 1.png',
          subfolder: 'batch 1/nested',
          type: 'output'
        })
      ).resolves.toEqual({
        reference,
        localMediaUrl: 'local-media:/managed',
        mimeType: 'image/png',
        sizeBytes: 3,
        fileName: 'result 1.png'
      })
      expect(viewResponse).toHaveBeenCalledWith(
        { filename: 'result 1.png', subfolder: 'batch 1/nested', type: 'output' },
        expect.any(AbortSignal)
      )
      expect(importManagedMediaStreamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          chatMediaRoot: expect.stringMatching(/comfy-outputs[\\/]global$/),
          mimeType: 'image/png',
          originalFileName: 'result 1.png',
          provenance: {
            source: 'comfy-output',
            filename: 'result 1.png',
            subfolder: 'batch 1/nested',
            type: 'output'
          }
        }),
        { authorizedRoot: 'C:/media' }
      )
    })

    it('stores task-scoped output under an isolated physical directory', async () => {
      const svc = new ComfySvcImpl()
      const viewResponse = vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'content-type': 'image/png' }
        })
      )
      setComfyCli(svc, { viewResponse })
      const reference = {
        version: 1,
        kind: 'managed',
        relativePath: 'originals/ab/' + 'a'.repeat(64) + '.png',
        sha256: 'a'.repeat(64),
        sizeBytes: 3,
        mimeType: 'image/png',
        originalFileName: 'result.png'
      }
      importManagedMediaStreamMock.mockResolvedValue({
        reference,
        localMediaUrl: 'local-media:/managed',
        absolutePath: 'hidden',
        metadataPath: 'hidden'
      })

      const result = await svc.importOutputImage({
        filename: 'result.png',
        type: 'output',
        taskId: 'Prompt 123'
      })

      expect(result.reference.relativePath).toBe(
        'comfy-outputs/tasks/prompt-123/originals/ab/' + 'a'.repeat(64) + '.png'
      )
      expect(importManagedMediaStreamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          chatMediaRoot: expect.stringMatching(/comfy-outputs[\\/]tasks[\\/]prompt-123$/)
        }),
        { authorizedRoot: 'C:/media' }
      )
    })

    it.each([
      '../x.png',
      'x/y.png',
      'x%20y.png',
      '%2e%2e%2fx.png',
      '%252e%252e%255cx.png',
      'C:%5cx.png',
      'x.png?raw',
      'x.png#fragment'
    ])('rejects unsafe filename %s before fetching', async (filename) => {
      const svc = new ComfySvcImpl()
      const viewResponse = vi.fn()
      setComfyCli(svc, { viewResponse })
      await expect(svc.importOutputImage({ filename, type: 'output' })).rejects.toThrow(
        'Invalid ComfyUI output filename'
      )
      expect(viewResponse).not.toHaveBeenCalled()
    })

    it.each(['a//b', 'a/./b', 'a/../b', '/absolute', 'C:/drive', '\\\\unc', 'a%2fb'])(
      'rejects unsafe subfolder %s before fetching',
      async (subfolder) => {
        const svc = new ComfySvcImpl()
        const viewResponse = vi.fn()
        setComfyCli(svc, { viewResponse })
        await expect(
          svc.importOutputImage({ filename: 'x.png', subfolder, type: 'output' })
        ).rejects.toThrow('Invalid ComfyUI output subfolder')
        expect(viewResponse).not.toHaveBeenCalled()
      }
    )

    it('rejects redirects without importing their body', async () => {
      const svc = new ComfySvcImpl()
      const viewResponse = vi
        .fn()
        .mockResolvedValue(
          new Response(null, { status: 302, headers: { location: 'https://other.test/x.png' } })
        )
      setComfyCli(svc, { viewResponse })

      await expect(svc.importOutputImage({ filename: 'x.png', type: 'output' })).rejects.toThrow(
        'redirect rejected'
      )
      expect(importManagedMediaStreamMock).not.toHaveBeenCalled()
    })

    it('rejects non-output descriptors and failed or unsupported responses', async () => {
      const svc = new ComfySvcImpl()
      await expect(
        svc.importOutputImage({ filename: 'x.png', type: 'input' } as never)
      ).rejects.toThrow('must be output')
      const viewResponse = vi
        .fn()
        .mockResolvedValueOnce(new Response('no', { status: 502 }))
        .mockResolvedValueOnce(new Response('html', { headers: { 'content-type': 'text/html' } }))
      setComfyCli(svc, { viewResponse })
      await expect(svc.importOutputImage({ filename: 'x.png', type: 'output' })).rejects.toThrow(
        'HTTP 502'
      )
      await expect(svc.importOutputImage({ filename: 'x.png', type: 'output' })).rejects.toThrow(
        'unsupported image type'
      )
    })

    it('rejects declared oversize responses before importing', async () => {
      const svc = new ComfySvcImpl()
      const viewResponse = vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1]), {
          headers: { 'content-type': 'image/png', 'content-length': '1025' }
        })
      )
      setComfyCli(svc, { viewResponse })
      await expect(svc.importOutputImage({ filename: 'x.png', type: 'output' })).rejects.toThrow(
        'byte limit'
      )
      expect(importManagedMediaStreamMock).not.toHaveBeenCalled()
    })
    it('rejects chunked oversize responses and aborts stalled bodies', async () => {
      const svc = new ComfySvcImpl()
      const oversizedBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1025))
          controller.close()
        }
      })
      const stalledBody = new ReadableStream<Uint8Array>({
        start() {
          // Intentionally never resolves; the service timeout must abort this body.
        }
      })
      const viewResponse = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(oversizedBody, { headers: { 'content-type': 'image/png' } })
        )
        .mockResolvedValueOnce(
          new Response(stalledBody, { headers: { 'content-type': 'image/png' } })
        )
      setComfyCli(svc, { viewResponse })
      importManagedMediaStreamMock
        .mockRejectedValueOnce(
          Object.assign(new Error('Managed media exceeds byte limit'), {
            name: 'ManagedMediaImportError',
            code: 'MANAGED_MEDIA_TOO_LARGE'
          })
        )
        .mockImplementationOnce(async ({ signal }: { signal?: AbortSignal }) => {
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () =>
                reject(
                  Object.assign(new Error('aborted'), {
                    name: 'ManagedMediaImportError',
                    code: 'MANAGED_MEDIA_ABORTED'
                  })
                ),
              { once: true }
            )
          })
          throw new Error('unreachable')
        })

      await expect(
        svc.importOutputImage({ filename: 'x.png', type: 'output' })
      ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_TOO_LARGE' })

      vi.useFakeTimers()
      const stalled = svc.importOutputImage({ filename: 'x.png', type: 'output' })
      const stalledExpectation = expect(stalled).rejects.toMatchObject({
        code: 'MANAGED_MEDIA_ABORTED'
      })
      await vi.advanceTimersByTimeAsync(30_001)
      await stalledExpectation
    })

    it('rejects malformed content length and missing imported metadata with typed errors', async () => {
      const svc = new ComfySvcImpl()
      const viewResponse = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1]), {
            headers: { 'content-type': 'image/png', 'content-length': '1x' }
          })
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
        )
      setComfyCli(svc, { viewResponse })
      importManagedMediaStreamMock.mockResolvedValueOnce({
        reference: { version: 1, kind: 'managed', relativePath: 'x', sha256: 'a'.repeat(64) },
        localMediaUrl: 'local-media:/managed'
      })

      const malformed = await svc
        .importOutputImage({ filename: 'x.png', type: 'output' })
        .catch((error) => error)
      expect(malformed).toMatchObject({
        name: 'ManagedMediaImportError',
        code: 'MANAGED_MEDIA_INVALID',
        message: 'ComfyUI view returned an invalid content length'
      })
      const invalidReference = await svc
        .importOutputImage({ filename: 'x.png', type: 'output' })
        .catch((error) => error)
      expect(invalidReference).toMatchObject({
        name: 'ManagedMediaImportError',
        code: 'MANAGED_MEDIA_INVALID',
        message: 'Imported ComfyUI output metadata is invalid'
      })
      expect(String(invalidReference)).not.toContain('relativePath')
    })
  })

  describe('getObjectInfo', () => {
    it('uses the shared ComfyUI instance pool', async () => {
      const svc = new ComfySvcImpl()
      poolGetObjectInfoMock.mockResolvedValueOnce({ CheckpointLoaderSimple: {} } as never)

      await expect(svc.getObjectInfo({})).resolves.toEqual({ CheckpointLoaderSimple: {} })
      expect(poolGetObjectInfoMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('what goes to the page of a task', () => {
    const key = 'sk-fake-comfy-0123456789'
    const graph = { '1': { class_type: 'LlmNode', inputs: { api_key: key } } }
    const task = (result: unknown) => ({
      id: 'task-1',
      client_id: 'c',
      prompt_id: 'p',
      payload: graph,
      result
    })

    it('is a history with no key in it', async () => {
      getTaskMock.mockReturnValueOnce([
        'completed',
        task({
          prompt: [0, 'p', structuredClone(graph), { client_id: 'c' }, []],
          outputs: {},
          status: { status_str: 'success', completed: true, messages: [] }
        })
      ] as never)

      const told = JSON.stringify(await new ComfySvcImpl().getHistory({ prompt_id: 'task-1' }))

      expect(told).toContain('LlmNode')
      expect(told).not.toContain(key)
    })

    it('has neither workflow nor words when a failed task left no result', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      getTaskMock.mockReturnValueOnce(['error', task(null)] as never)

      const told = JSON.stringify(await new ComfySvcImpl().getHistory({ prompt_id: 'task-1' }))

      expect(told).toContain('"status_str":"error"')
      expect(told).not.toContain(key)
      expect(JSON.stringify(logged.mock.calls)).not.toContain(key)
      logged.mockRestore()
    })

    it('is ComfyUI’s own queue without the keys in it', async () => {
      const svc = new ComfySvcImpl()
      const other = [0, 'other', graph, { client_id: 'x', api_key_comfy_org: key }, []]
      setComfyCli(svc, {
        getQueue: vi.fn().mockResolvedValue({ queue_running: [other], queue_pending: [other] })
      } as never)
      const seen: unknown[] = []

      await svc.watchQueue({}, {
        onData: (data: unknown) => seen.push(data),
        abortReceiver: { isAborted: () => seen.length > 0 }
      } as never)

      expect(JSON.stringify(seen)).toContain('other')
      expect(JSON.stringify(seen)).not.toContain(key)
    })
  })

  describe('getQueue', () => {
    it('includes recent internal task errors for the unified task center', async () => {
      getQueueMock.mockReturnValueOnce({
        running: [],
        pending: [],
        completed: [],
        cancelled: [],
        error: [
          {
            id: 'task-error',
            type: 'comfy_prompt',
            client_id: 'client-1',
            created_at: 1_735_000_000_000,
            prompt_id: 'prompt-error',
            payload: {},
            result: null
          }
        ]
      })

      const result = await new ComfySvcImpl().getQueue({})

      expect(result.queue_error).toHaveLength(1)
      expect(result.queue_error?.[0]?.[1]).toBe('task-error')
    })
  })

  describe('submitWorkflow', () => {
    it('submits workflows without LoRA nodes without waiting for object info', async () => {
      const svc = new ComfySvcImpl()
      const objectInfoMock = vi.fn().mockResolvedValue({})
      setComfyCli(svc, { objectInfo: objectInfoMock })

      const postPromptSpy = vi.spyOn(svc, 'postPrompt').mockResolvedValue({
        prompt_id: 'prompt-no-lora'
      })

      await svc.submitWorkflow({
        prompt: {
          '1': { class_type: 'KSampler', inputs: {} }
        },
        clientId: 'renderer-qapp'
      })

      expect(objectInfoMock).not.toHaveBeenCalled()
      expect(postPromptSpy).toHaveBeenCalledOnce()
    })

    it('takes leave about model keys from where a submission comes from, not from its words', async () => {
      const url = 'file:///app/index.html'
      registerMagicAgentTrustedRouteBinding(7, undefined, {
        trustedUrl: url,
        trustedWebContents: { id: 7, isDestroyed: () => false } as never
      })
      const svc = new ComfySvcImpl()
      const request = () => ({ prompt: {} as Workflow, qAppKey: 'app' })
      const queued = () => (addTaskMock.mock.calls.at(-1) as unknown as [Task])[0].keySend

      await svc.submitWorkflow(request(), {
        methodName: 'svcComfy.submitWorkflow',
        senderId: 7,
        senderUrl: url,
        frameUrl: url,
        isMainFrame: true
      })
      expect(queued()).toEqual({ qAppKey: 'app', standing: true })
      // Code of main with a workflow of its own.
      await svc.submitWorkflow(request())
      expect(queued()).toEqual({ qAppKey: 'app', standing: false })
      // What a caller writes into a request counts for nothing.
      await svc.postPrompt({
        prompt: {} as Workflow,
        client_id: 'c',
        keySend: { standing: true }
      } as never)
      expect(queued()).toBeUndefined()
      clearMagicAgentTrustedRouteBindingsForTest()
    })

    it('falls back to the shared session key when no explicit client id is provided', async () => {
      const svc = new ComfySvcImpl()
      setObjectInfoMock(svc)

      const postPromptSpy = vi.spyOn(svc, 'postPrompt').mockResolvedValue({
        prompt_id: 'prompt-1'
      })
      const workflow = {} as Workflow

      await svc.submitWorkflow({
        prompt: workflow,
        sessionKey: 'canvas:thread:canvas-1:thread:agent-2'
      })

      expect(postPromptSpy).toHaveBeenCalledWith({
        prompt: workflow,
        client_id: 'canvas:thread:canvas-1:thread:agent-2',
        extra_data: undefined
      })
    })

    it('prefers an explicit client id over the session key fallback', async () => {
      const svc = new ComfySvcImpl()
      setObjectInfoMock(svc)

      const postPromptSpy = vi.spyOn(svc, 'postPrompt').mockResolvedValue({
        prompt_id: 'prompt-2'
      })
      const workflow = {} as Workflow

      await svc.submitWorkflow({
        prompt: workflow,
        clientId: 'renderer-qapp',
        sessionKey: 'canvas:thread:canvas-1:thread:agent-2'
      })

      expect(postPromptSpy).toHaveBeenCalledWith({
        prompt: workflow,
        client_id: 'renderer-qapp',
        extra_data: undefined
      })
    })

    it('uses an anonymous workflow-scoped client id instead of config.client_id when identity is missing', async () => {
      const svc = new ComfySvcImpl()
      setObjectInfoMock(svc)

      const postPromptSpy = vi.spyOn(svc, 'postPrompt').mockResolvedValue({
        prompt_id: 'prompt-3'
      })
      const workflow = {} as Workflow
      const randomUuidSpy = vi
        .spyOn(crypto, 'randomUUID')
        .mockReturnValue('00000000-0000-4000-8000-000000000000')

      await svc.submitWorkflow({
        prompt: workflow
      })

      expect(postPromptSpy).toHaveBeenCalledWith({
        prompt: workflow,
        client_id: 'magicpot-workflow-00000000-0000-4000-8000-000000000000',
        extra_data: undefined
      })

      randomUuidSpy.mockRestore()
    })

    it('strips UI-only nodes before posting the prompt to ComfyUI', async () => {
      const svc = new ComfySvcImpl()
      setObjectInfoMock(svc)

      const postPromptSpy = vi.spyOn(svc, 'postPrompt').mockResolvedValue({
        prompt_id: 'prompt-4'
      })

      await svc.submitWorkflow({
        prompt: {
          '10': {
            class_type: 'SeedVR2VideoUpscaler',
            inputs: {
              image: ['31', 0]
            }
          },
          '18': {
            class_type: 'Note',
            inputs: {
              value: 'Enable to upscale alpha/mask channel along with RGB channel.'
            }
          },
          '31': {
            class_type: 'LoadImage',
            inputs: {
              image: 'input.png'
            }
          }
        },
        clientId: 'renderer-qapp'
      })

      expect(postPromptSpy).toHaveBeenCalledWith({
        prompt: {
          '10': {
            class_type: 'SeedVR2VideoUpscaler',
            inputs: {
              image: ['31', 0]
            }
          },
          '31': {
            class_type: 'LoadImage',
            inputs: {
              image: 'input.png'
            }
          }
        },
        client_id: 'renderer-qapp',
        extra_data: undefined
      })
    })
    it('requests ComfyUI memory cleanup when requested by the caller', async () => {
      const svc = new ComfySvcImpl()
      setObjectInfoMock(svc)

      const postPromptSpy = vi.spyOn(svc, 'postPrompt').mockResolvedValue({
        prompt_id: 'prompt-cleanup'
      })
      const workflow = {} as Workflow

      await svc.submitWorkflow({
        prompt: workflow,
        clientId: 'renderer-qapp',
        cleanupAfterRun: true
      })

      expect(postPromptSpy).toHaveBeenCalledWith({
        prompt: workflow,
        client_id: 'renderer-qapp',
        cleanupAfterRun: true,
        extra_data: undefined
      })
    })
  })

  describe('waitPromptId', () => {
    const makeTask = (overrides: Partial<Task> = {}): Task => ({
      id: 'task-1',
      type: 'comfy_prompt',
      client_id: 'qapp-client',
      created_at: 1_735_000_000_000,
      prompt_id: 'comfy-prompt-1',
      payload: {},
      result: null,
      ...overrides
    })

    const makeStream = () => {
      let aborted = false
      const onData = vi.fn()
      return {
        resp: { onData, abortReceiver: { isAborted: () => aborted } } as never,
        onData,
        abort: () => {
          aborted = true
        }
      }
    }

    const mockTaskLookup = (
      lookup: (id: string) => readonly [string, Task] | readonly [null, null]
    ) => getTaskMock.mockImplementation(lookup as never)

    afterEach(() => {
      getTaskMock.mockImplementation(() => [null, null] as const)
    })

    it.each(['task-1', 'legacy-prompt-id'])(
      'ends with an interrupted history when task %s was cancelled',
      async (promptId) => {
        mockTaskLookup(() => ['cancelled', makeTask({ id: promptId })])
        const { resp, onData } = makeStream()

        await new ComfySvcImpl().waitPromptId({ prompt_id: promptId }, resp)

        expect(onData).toHaveBeenCalledTimes(1)
        expect(onData).toHaveBeenCalledWith({
          [promptId]: {
            prompt: [0, promptId, {}, { client_id: 'qapp-client' }, []],
            outputs: {},
            status: {
              status_str: 'error',
              completed: false,
              messages: [
                [
                  'execution_interrupted',
                  {
                    prompt_id: promptId,
                    timestamp: expect.any(Number),
                    node_id: '',
                    node_type: '',
                    executed: []
                  }
                ]
              ]
            }
          }
        })
      }
    )

    it('ends with a TaskNotFound error history for an unknown internal task id', async () => {
      mockTaskLookup(() => [null, null])
      const { resp, onData } = makeStream()

      await new ComfySvcImpl().waitPromptId({ prompt_id: 'task-x' }, resp)

      expect(onData).toHaveBeenCalledWith({
        'task-x': expect.objectContaining({
          outputs: {},
          status: {
            status_str: 'error',
            completed: false,
            messages: [
              [
                'execution_error',
                expect.objectContaining({
                  prompt_id: 'task-x',
                  exception_type: 'TaskNotFound'
                })
              ]
            ]
          }
        })
      })
    })

    it('keeps polling an unknown id without the internal task prefix until the caller aborts', async () => {
      vi.useFakeTimers()
      mockTaskLookup(() => [null, null])
      const { resp, onData, abort } = makeStream()

      const waiting = new ComfySvcImpl().waitPromptId({ prompt_id: 'raw-comfy-prompt' }, resp).then(
        () => null,
        (error: unknown) => error
      )
      await vi.advanceTimersByTimeAsync(2_000)

      expect(getTaskMock.mock.calls.length).toBeGreaterThanOrEqual(3)
      expect(onData).not.toHaveBeenCalled()

      abort()
      await vi.advanceTimersByTimeAsync(500)
      await expect(waiting).resolves.toMatchObject({
        message: 'Task raw-comfy-prompt was cancelled'
      })
      expect(onData).not.toHaveBeenCalled()
    })

    it('keeps polling a pending task and then returns its completed history as before', async () => {
      vi.useFakeTimers()
      const completedResult = {
        prompt: [0, 'comfy-prompt-1', {}, { client_id: 'qapp-client' }, []],
        outputs: { '9': { images: [{ filename: 'out.png', type: 'output' }] } },
        status: { status_str: 'success', completed: true, messages: [] }
      } satisfies Task['result']
      let lookups = 0
      mockTaskLookup(() => {
        lookups += 1
        if (lookups <= 2) return ['pending', makeTask()]
        if (lookups <= 4) return ['running', makeTask()]
        return ['completed', makeTask({ result: completedResult })]
      })
      const { resp, onData } = makeStream()

      const waiting = new ComfySvcImpl().waitPromptId({ prompt_id: 'task-1' }, resp)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(onData).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(2_000)
      await waiting
      expect(onData).toHaveBeenCalledWith({ 'task-1': completedResult })
    })

    it('leaves getHistory returning {} for cancelled and unknown tasks', async () => {
      const svc = new ComfySvcImpl()
      mockTaskLookup(() => ['cancelled', makeTask()])
      await expect(svc.getHistory({ prompt_id: 'task-1' })).resolves.toEqual({})
      mockTaskLookup(() => [null, null])
      await expect(svc.getHistory({ prompt_id: 'task-x' })).resolves.toEqual({})
    })
  })

  describe('viewLoraMetadata', () => {
    it('reads LoRA metadata through the main ComfyUI client', async () => {
      const svc = new ComfySvcImpl()
      const viewLoraMetadata = vi.fn().mockResolvedValue({ trigger_words: 'style' })
      ;(svc as unknown as { cli: () => { viewLoraMetadata: typeof viewLoraMetadata } }).cli =
        () => ({ viewLoraMetadata })

      await expect(svc.viewLoraMetadata({ filename: 'anime/style.safetensors' })).resolves.toEqual({
        metadata: { trigger_words: 'style' }
      })
      expect(viewLoraMetadata).toHaveBeenCalledWith('anime/style.safetensors')
      await expect(svc.viewLoraMetadata({ filename: '' })).resolves.toEqual({ metadata: null })
      expect(viewLoraMetadata).toHaveBeenCalledTimes(1)
    })
  })

  describe('freeMemory', () => {
    it('proxies ComfyUI memory cleanup requests', async () => {
      const freeMemoryMock = vi.fn().mockResolvedValue(undefined)
      const svc = new ComfySvcImpl()
      ;(svc as unknown as { cli: () => { freeMemory: typeof freeMemoryMock } }).cli = () =>
        ({
          freeMemory: freeMemoryMock
        }) as never

      await expect(svc.freeMemory({ unload_models: true, free_memory: true })).resolves.toEqual({})
      expect(freeMemoryMock).toHaveBeenCalledWith({ unload_models: true, free_memory: true })
    })
  })

  describe('connectWs', () => {
    it('gives the page no key of a failed node, configured ones included', async () => {
      // Never a real key.
      const configured = 'sk-fake-configured-only-000'
      vi.mocked(getConfig).mockReturnValueOnce({
        llm_config: { api_profiles: [{ id: 'a', api_key: configured }] }
      } as never)
      const svc = new ComfySvcImpl()
      const onData = vi.fn()
      const connectPromise = svc.connectWs({ client_id: COMFY_EVENT_CLIENT_ID_ALL }, {
        onData
      } as never)

      emitComfyEvent({
        type: 'execution_error',
        data: {
          prompt_id: 'external-prompt',
          exception_message: `bad ${configured}`,
          current_inputs: { api_key: ['words that are no key'] }
        }
      })

      expect(onData.mock.calls[0]?.[0]).toEqual({
        type: 'execution_error',
        data: {
          prompt_id: 'external-prompt',
          exception_message: 'bad ',
          current_inputs: { api_key: [''] }
        }
      })
      listenComfyEventMock.mock.calls[0]?.[0]?.onEnd()
      await connectPromise
    })

    it('forwards all events for the shared wildcard stream', async () => {
      const svc = new ComfySvcImpl()
      const onData = vi.fn()

      const connectPromise = svc.connectWs({ client_id: COMFY_EVENT_CLIENT_ID_ALL }, {
        onData
      } as never)

      emitComfyEvent({
        type: 'progress',
        data: {
          prompt_id: 'external-prompt',
          value: 1,
          max: 4
        }
      })

      expect(onData).toHaveBeenCalledWith({
        type: 'progress',
        data: {
          prompt_id: 'external-prompt',
          value: 1,
          max: 4
        }
      })

      expect(listenComfyEventMock).toHaveBeenCalledTimes(1)
      listenComfyEventMock.mock.calls[0]?.[0]?.onEnd()
      await connectPromise
    })

    it('filters scoped streams down to the matching prompt owner and rewrites prompt ids', async () => {
      setTaskPromptOwner('prompt-1', {
        id: 'task-1',
        client_id: 'canvas:thread:canvas-1:thread:agent-2'
      })
      setTaskPromptOwner('prompt-2', {
        id: 'task-2',
        client_id: 'other-client'
      })

      const svc = new ComfySvcImpl()
      const onData = vi.fn()

      const connectPromise = svc.connectWs({ client_id: 'canvas:thread:canvas-1:thread:agent-2' }, {
        onData
      } as never)

      emitComfyEvent({
        type: 'progress',
        data: {
          prompt_id: 'prompt-1',
          value: 2,
          max: 5
        }
      })
      emitComfyEvent({
        type: 'progress',
        data: {
          prompt_id: 'prompt-2',
          value: 3,
          max: 5
        }
      })

      expect(onData).toHaveBeenCalledTimes(1)
      expect(onData).toHaveBeenCalledWith({
        type: 'progress',
        data: {
          prompt_id: 'task-1',
          value: 2,
          max: 5
        }
      })

      listenComfyEventMock.mock.calls[0]?.[0]?.onEnd()
      await connectPromise
    })
  })
})
