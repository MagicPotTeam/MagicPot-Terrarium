import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The live generation sends to ComfyUI itself, past the task queue.
const { prompt, waitPromptId } = vi.hoisted(() => ({
  prompt: vi.fn(async (_req: unknown) => ({ prompt_id: 'ps-1' })),
  waitPromptId: vi.fn()
}))

// What this computer has set as its proxy is no part of the test.
vi.mock('../comfy/systemProxy', () => ({ readSystemHttpProxy: async () => undefined }))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => 'unused') },
  clipboard: {},
  nativeImage: {},
  shell: {}
}))
vi.mock('../queue/taskQueue', () => ({ getQueue: () => ({ running: [], pending: [] }) }))
vi.mock('../comfy/http', () => ({
  ComfyHttpCli: class {
    uploadImage = async () => ({ filename: 'in.png', type: 'input' })
    prompt = prompt
  }
}))
vi.mock('../comfy/logic', () => ({ waitPromptId }))

import {
  ModelKeyComfyUnreachableError,
  ModelKeyNotProtectedError,
  modelKeyGuard
} from '../comfy/llmKeyGuard'
import { PhotoshopSvcImpl } from './svcPhotoshopImpl'

describe('the Photoshop live generation takes back the passphrases for model keys', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('keeps what the user allowed as it was switched on, for every pass until it stops', async () => {
    waitPromptId.mockImplementation(answered('success'))
    const service = new PhotoshopSvcImpl()
    let shade = 0
    vi.spyOn(service, 'loadImageFromPhotoshop').mockImplementation(async () => {
      const chunk = [0, 0, 0, 1, ...Buffer.from('IDAT'), ++shade, 0, 0, 0, 0]
      const image = new Uint8Array([...new Array<number>(8).fill(0), ...chunk])
      return { fileName: 'ps.png', image } as never
    })
    await service.startRealtimeGeneration({
      workflowTemplate: '{"1":{"class_type":"LoadImage","inputs":{"image":""}}}',
      imageInputSlot: '1.inputs.image',
      outputNodeIds: ['1'],
      pollInterval: 100,
      qAppKey: 'app'
    })
    try {
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(100)
      // Code of main started it: no standing leave.
      expect(
        prompt.mock.calls.slice(-2).map(([sent]) => (sent as { keySend: unknown }).keySend)
      ).toEqual([
        { qAppKey: 'app', standing: false },
        { qAppKey: 'app', standing: false }
      ])
    } finally {
      await service.stopRealtimeGeneration({})
    }
  })

  it('tells the page why nothing was sent: once per reason, again after one went out', async () => {
    prompt.mockClear()
    const unreachable = new ModelKeyComfyUnreachableError('Not sent: not now.')
    const unrelayable = new ModelKeyNotProtectedError('Not sent: the address.')
    waitPromptId.mockImplementation(answered('success'))
    prompt
      .mockRejectedValueOnce(unreachable)
      .mockRejectedValueOnce(unreachable)
      .mockRejectedValueOnce(unrelayable)
      .mockRejectedValueOnce(new Error('something else'))
      .mockResolvedValueOnce({ prompt_id: 'ps-1' })
      .mockRejectedValueOnce(unrelayable)
    const service = new PhotoshopSvcImpl()
    // A pass is only sent for a picture that has changed, judged by the pixel chunks of a PNG.
    let shade = 0
    vi.spyOn(service, 'loadImageFromPhotoshop').mockImplementation(async () => {
      const chunk = [0, 0, 0, 1, ...Buffer.from('IDAT'), ++shade, 0, 0, 0, 0]
      const image = new Uint8Array([...new Array<number>(8).fill(0), ...chunk])
      return { fileName: 'ps.png', image } as never
    })
    const start = () =>
      service.startRealtimeGeneration({
        workflowTemplate: '{"1":{"class_type":"LoadImage","inputs":{"image":""}}}',
        imageInputSlot: '1.inputs.image',
        outputNodeIds: ['1'],
        pollInterval: 100
      })
    const pass = async (): Promise<string | undefined> => {
      await vi.advanceTimersByTimeAsync(100)
      return (await service.getRealtimeGenerationStatus({})).latestNotice
    }
    await start()
    try {
      const told: Array<string | undefined> = []
      for (let at = 0; at < 6; at += 1) told.push(await pass())
      expect(prompt).toHaveBeenCalledTimes(6)
      expect(told).toEqual([
        'Not sent: ComfyUI cannot be reached at the moment. It is tried again when the picture changes.',
        undefined,
        'Not sent: the address.',
        undefined,
        undefined,
        'Not sent: the address.'
      ])
      // Started anew, it is news again.
      await service.stopRealtimeGeneration({})
      prompt.mockRejectedValueOnce(unrelayable)
      await start()
      expect(await pass()).toBe('Not sent: the address.')
    } finally {
      await service.stopRealtimeGeneration({})
    }
  })

  const answered = (status_str: string) => async () => ({
    status: { status_str },
    outputs: {}
  })
  const failing = (name: string) => async () => {
    throw Object.assign(new Error(name), { name })
  }

  it.each([
    ['succeeded', answered('success'), true],
    ['ComfyUI reports as failed', answered('error'), true],
    ['ComfyUI no longer has', failing('ComfyPromptVanishedError'), true],
    ['contact was lost with', failing('ComfyLostContactError'), false]
  ])('of a pass that %s', async (_name, history, over) => {
    waitPromptId.mockImplementation(history)
    const end = vi.spyOn(modelKeyGuard, 'end')
    const service = new PhotoshopSvcImpl()
    vi.spyOn(service, 'loadImageFromPhotoshop').mockResolvedValue({
      fileName: 'ps.png',
      image: new Uint8Array([1, 2, 3])
    } as never)
    await service.startRealtimeGeneration({
      workflowTemplate: '{"1":{"class_type":"LoadImage","inputs":{"image":""}}}',
      imageInputSlot: '1.inputs.image',
      outputNodeIds: ['1'],
      pollInterval: 100
    })
    try {
      await vi.advanceTimersByTimeAsync(150)
      expect(end.mock.calls).toEqual([['ps-1', over]])
    } finally {
      await service.stopRealtimeGeneration({})
    }
  })
})
