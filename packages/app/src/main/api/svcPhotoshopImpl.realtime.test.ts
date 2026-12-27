import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { ComfyHistory, ComfyHistoryResp, ComfyQueueResp, QueueItem } from '@shared/comfy/types'

// A realtime pass with the real waitPromptId (comfy/logic.ts) and a fake ComfyUI client.
const comfy = vi.hoisted(() => ({
  uploadImage: vi.fn(async (_fileItem: unknown, _image: Uint8Array) => ({
    filename: 'ps-input.png',
    type: 'input'
  })),
  prompt: vi.fn(async (_req: unknown) => ({ prompt_id: 'ps-prompt-1' })),
  history: vi.fn<(promptId: string, signal?: AbortSignal) => Promise<ComfyHistoryResp>>(),
  getQueue: vi.fn<(signal?: AbortSignal) => Promise<ComfyQueueResp>>(),
  view: vi.fn(async () => new Uint8Array())
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn((name: string) => `/magicpot-test/electron-${name}`) },
  clipboard: {},
  nativeImage: {},
  shell: { openPath: vi.fn(async () => '') }
}))
vi.mock('../queue/taskQueue', () => ({
  getQueue: vi.fn(() => ({ running: [], pending: [], completed: [], cancelled: [], error: [] }))
}))
vi.mock('../comfy/http', () => ({
  ComfyHttpCli: class MockComfyHttpCli {
    uploadImage = comfy.uploadImage
    prompt = comfy.prompt
    history = comfy.history
    getQueue = comfy.getQueue
    view = comfy.view
  }
}))

import { PhotoshopSvcImpl } from './svcPhotoshopImpl'

const PROMPT_ID = 'ps-prompt-1'

/** A PNG signature and one IHDR chunk holding `seed`: the pass hashes IHDR/IDAT chunks only. */
const photoshopImage = (seed: number): Uint8Array =>
  new Uint8Array([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...[0, 0, 0, 1],
    ...Buffer.from('IHDR', 'ascii'),
    seed,
    ...[0, 0, 0, 0]
  ])

const finishedEntry: ComfyHistory = {
  prompt: [0, PROMPT_ID, {}, { client_id: '' }, []],
  outputs: { '9': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
  status: { status_str: 'success', completed: true, messages: [] }
}

const queueWith = (...promptIds: string[]): ComfyQueueResp => ({
  queue_running: [],
  queue_pending: promptIds.map((id): QueueItem => [0, id, {}, { client_id: '' }, []])
})

const historyDown = (): Promise<ComfyHistoryResp> => Promise.reject(new TypeError('fetch failed'))

let service: PhotoshopSvcImpl
let consoleError: MockInstance<typeof console.error>

/** Runs one realtime pass; `state.settled` turns true when the pass ends, however it ends. */
const startPass = () => {
  const state = { settled: false }
  const pass = (service as unknown as { executeRealtimeGeneration: () => Promise<void> })
    .executeRealtimeGeneration()
    .finally(() => {
      state.settled = true
    })
  return { pass, state }
}

/** The error a pass logged when it failed (the pass itself swallows it). */
const passFailure = (): unknown =>
  consoleError.mock.calls.find(
    ([label]) => label === '[Realtime Generation] Execution failed:'
  )?.[1]

beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  comfy.history.mockReset()
  comfy.getQueue.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  service = new PhotoshopSvcImpl()
  service.loadImageFromPhotoshop = vi.fn(async () => ({
    image: photoshopImage(1),
    fileName: 'ps.png'
  }))
  const started = await service.startRealtimeGeneration({
    workflowTemplate: JSON.stringify({ '1': { class_type: 'LoadImage', inputs: { image: '' } } }),
    imageInputSlot: '$.1.inputs.image',
    outputNodeIds: ['9'],
    // The loop never ticks during a test: each test runs its passes itself.
    pollInterval: 24 * 60 * 60 * 1000
  })
  expect(started.success).toBe(true)
})

afterEach(async () => {
  await service.stopRealtimeGeneration({})
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Photoshop realtime generation wait', () => {
  it('retries a failed history poll and keeps the result', async () => {
    comfy.history
      .mockImplementationOnce(historyDown)
      .mockResolvedValue({ [PROMPT_ID]: finishedEntry })
    comfy.getQueue.mockResolvedValue(queueWith(PROMPT_ID))

    const { pass, state } = startPass()
    await vi.advanceTimersByTimeAsync(5_000)
    await pass

    expect(state.settled).toBe(true)
    expect(passFailure()).toBeUndefined()
    expect(comfy.history).toHaveBeenCalledTimes(2)
    const status = await service.getRealtimeGenerationStatus({})
    expect(status.latestGeneratedResult).toEqual({
      promptId: PROMPT_ID,
      history: finishedEntry,
      outputNodeIds: ['9']
    })
  })

  it('keeps waiting after an outage while ComfyUI still queues the prompt', async () => {
    comfy.history
      .mockImplementationOnce(historyDown)
      .mockResolvedValueOnce({})
      .mockResolvedValue({ [PROMPT_ID]: finishedEntry })
    comfy.getQueue.mockResolvedValue(queueWith(PROMPT_ID))

    const { pass } = startPass()
    await vi.advanceTimersByTimeAsync(5_000)
    await pass

    expect(passFailure()).toBeUndefined()
    expect(comfy.getQueue).toHaveBeenCalled()
    const status = await service.getRealtimeGenerationStatus({})
    expect(status.latestGeneratedResult?.promptId).toBe(PROMPT_ID)
  })

  it('gives the page the finished entry with no key in its workflow', async () => {
    const key = 'sk-fake-realtime-result-01234'
    comfy.history.mockResolvedValue({
      [PROMPT_ID]: {
        ...finishedEntry,
        prompt: [0, PROMPT_ID, { '1': { class_type: 'LlmNode', inputs: { api_key: key } } }, {}, []]
      }
    } as unknown as ComfyHistoryResp)
    comfy.getQueue.mockResolvedValue(queueWith(PROMPT_ID))

    const done = startPass()
    await vi.advanceTimersByTimeAsync(5_000)
    await done.pass
    const status = await service.getRealtimeGenerationStatus({})

    expect(JSON.stringify(status.latestGeneratedResult)).toContain('LlmNode')
    expect(JSON.stringify(status)).not.toContain(key)
  })

  it('logs which node failed and none of what ComfyUI says of it', async () => {
    const key = 'sk-fake-realtime-0123456789'
    const told = {
      prompt_id: PROMPT_ID,
      node_id: '3',
      node_type: 'LlmNode',
      exception_type: 'ValueError',
      exception_message: `401 for ${key}`,
      current_inputs: { api_key: [key] }
    }
    comfy.history.mockResolvedValue({
      [PROMPT_ID]: {
        ...finishedEntry,
        status: { status_str: 'error', completed: false, messages: [['execution_error', told]] }
      }
    } as unknown as ComfyHistoryResp)
    comfy.getQueue.mockResolvedValue(queueWith(PROMPT_ID))

    const failed = startPass()
    await vi.advanceTimersByTimeAsync(5_000)
    await failed.pass
    // And the other way a pass fails: ComfyUI refuses it.
    comfy.prompt.mockRejectedValueOnce({
      name: 'ComfyPostError',
      status: 400,
      payload: { error: { message: key }, node_errors: {} }
    })
    service.loadImageFromPhotoshop = vi.fn(async () => ({
      image: photoshopImage(2),
      fileName: 'ps.png'
    }))
    const refused = startPass()
    await vi.advanceTimersByTimeAsync(5_000)
    await refused.pass

    const logged = JSON.stringify(consoleError.mock.calls)
    expect(logged).toContain('LlmNode')
    expect(logged).toContain('ComfyPostError')
    expect(logged).not.toContain(key)
  })

  it('ends the pass when a restarted ComfyUI no longer has the prompt', async () => {
    // Down for a moment, then back without the prompt: history {} and a queue without it.
    comfy.history.mockImplementationOnce(historyDown).mockResolvedValue({})
    comfy.getQueue.mockResolvedValue(queueWith('another-prompt'))

    const { pass, state } = startPass()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(state.settled).toBe(true)
    await pass
    expect(passFailure()).toMatchObject({
      errorType: 'ComfyPromptVanishedError',
      promptId: PROMPT_ID
    })
    const status = await service.getRealtimeGenerationStatus({})
    expect(status.latestGeneratedResult).toBeUndefined()

    // The in-flight guard was cleared: the next pass (a changed image) runs.
    comfy.history.mockResolvedValue({ [PROMPT_ID]: finishedEntry })
    comfy.prompt.mockClear()
    service.loadImageFromPhotoshop = vi.fn(async () => ({
      image: photoshopImage(2),
      fileName: 'ps.png'
    }))
    const next = startPass()
    await vi.advanceTimersByTimeAsync(1_000)
    await next.pass
    expect(comfy.prompt).toHaveBeenCalledTimes(1)
    expect((await service.getRealtimeGenerationStatus({})).latestGeneratedResult?.promptId).toBe(
      PROMPT_ID
    )
  })
})
