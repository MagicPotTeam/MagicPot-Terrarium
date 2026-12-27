/** The page goes on working when what the main process hands it has had its keys taken out. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import type { ComfyHistory, QueueItem, Workflow } from '@shared/comfy/types'

const svcComfy = vi.hoisted(() => ({
  getHistory: vi.fn(),
  getQueue: vi.fn(),
  getObjectInfos: vi.fn()
}))
const svcComfyBatch = vi.hoisted(() => ({ listJobs: vi.fn() }))
const svcQApp = vi.hoisted(() => ({
  clearQAppKeys: async (req: { cfg: unknown; workflow: unknown }) => ({
    cfg: req.cfg,
    workflow: req.workflow,
    removed: 0,
    needsKey: false
  })
}))
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcComfy, svcComfyBatch, svcQApp })
}))

/** Loaded by a path made at run time: the page's typecheck does not take in main's files. */
const MASK = '../../../main/comfy/recordKeyMask'
type Mask = <T>(record: T) => { value: T } | null
const mask = async <T>(record: T): Promise<T> => {
  const { maskRecordKeys } = (await import(/* @vite-ignore */ MASK)) as { maskRecordKeys: Mask }
  return maskRecordKeys(record)!.value
}

const KEY = 'sk-fake-0123456789abcdef'
const workflow = {
  '3': {
    class_type: 'LlmNode',
    _meta: { title: 'Ask the model' },
    inputs: {
      api_key: KEY,
      base_url: 'https://api.example.com/v1',
      model: 'deepseek-chat',
      seed: 12345678,
      prompt: 'a cat'
    }
  }
} as unknown as Workflow

const history = (): ComfyHistory => ({
  prompt: [0, 'p-1', workflow, { client_id: 'c', created_at: 5 }, ['3']],
  outputs: { '3': { text: ['a tabby', `refused ${KEY}`] } },
  status: { status_str: 'success', completed: true, messages: [] }
})
const queueItem = (id: string): QueueItem => [
  1,
  id,
  workflow,
  { client_id: 'c', created_at: 5 },
  ['3']
]

const inputsOf = (one: unknown): Record<string, unknown> =>
  (one as Record<string, { inputs: Record<string, unknown> }>)['3']!.inputs

beforeEach(() => {
  vi.clearAllMocks()
  svcComfy.getObjectInfos.mockRejectedValue(new Error('no ComfyUI'))
})

describe('with the keys taken out', () => {
  it('a result shows the same items, under the same node titles', async () => {
    const { transformResults } =
      await import('@renderer/pages/QuickAppPage/ResultList/resultTransformers')
    const shown = async (record: ComfyHistory) =>
      (await transformResults('p-1', record)).map((item) => ({ ...item, id: '' }))

    const after = await shown(await mask(history()))
    const before = await shown(history())

    expect(before).toHaveLength(2)
    expect(after).toEqual([before[0], { ...before[1], text: `refused ${MASKED_KEY}` }])
    expect(after[0]).toMatchObject({ nodeTitle: 'Ask the model', nodeClassType: 'LlmNode' })
  })

  // That the form leaves a masked value alone is a change to the page, not yet made.
  it('the workflow to fill a form from is the same but for the key', async () => {
    svcComfy.getHistory.mockResolvedValue({ 'p-1': await mask(history()) })
    const { extractWorkflowFromImage } = await import('@renderer/utils/fileUtils')

    const loaded = await extractWorkflowFromImage('app://result.png', 'p-1')

    expect(loaded?.source).toBe('history')
    expect(inputsOf(loaded?.workflow)).toEqual({ ...inputsOf(workflow), api_key: MASKED_KEY })
  })

  it('the queue shows the same labels, order and progress', async () => {
    const { getQueueItemDisplayLabel } = await import('@renderer/components/sidePanelQueueUtils')
    const { getComfySingleTaskEntries } =
      await import('@renderer/pages/QuickAppPage/QAppExecutePanel/comfyTaskQueueUtils')
    const queue = {
      queue_running: [queueItem('p-1')],
      queue_pending: [queueItem('p-2')],
      queue_error: [queueItem('p-3')]
    }
    const seen = (one: typeof queue) =>
      getComfySingleTaskEntries(one, { 'p-1': { value: 1, max: 4 } }).map(({ item, ...entry }) => ({
        ...entry,
        label: getQueueItemDisplayLabel(item)
      }))

    expect(seen(queue)).toHaveLength(3)
    expect(seen(await mask(queue))).toEqual(seen(queue))
  })

  it('a batch job keeps its state and the sense of its error', async () => {
    const { refreshComfyBatchJobs, getComfyBatchJobSnapshot } =
      await import('@renderer/pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState')
    const job = { jobId: 'b-1', state: 'error', error: `401 Unauthorized for ${KEY}` }
    const { workflow: _, ...maskedJob } = await mask({ ...job, workflow })
    svcComfyBatch.listJobs.mockResolvedValue({ jobs: [maskedJob] })
    svcComfy.getQueue.mockResolvedValue(
      await mask({ queue_running: [queueItem('p-1')], queue_pending: [], queue_error: [] })
    )

    await refreshComfyBatchJobs()

    const { jobs, queue } = getComfyBatchJobSnapshot()
    expect(jobs).toEqual([{ ...job, error: `401 Unauthorized for ${MASKED_KEY}` }])
    expect(queue.queue_running.map((item) => item[1])).toEqual(['p-1'])
  })

  it('live progress still reaches the running task', async () => {
    const { updateComfyTaskProgress, getComfyBatchJobSnapshot } =
      await import('@renderer/pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState')
    const { getQueueItemProgress } = await import('@renderer/components/sidePanelQueueUtils')
    const event = { type: 'progress', data: { prompt_id: 'p-9', node: '3', value: 3, max: 4 } }

    const { data } = await mask(event)
    updateComfyTaskProgress(data.prompt_id, data.value, data.max)

    expect(data).toEqual(event.data)
    expect(getQueueItemProgress(getComfyBatchJobSnapshot().progressByPromptId, 'p-9')).toBe(0.75)
  })

  it('a new quick app made from a result has the same form', async () => {
    const { buildQAppQuickCreateDraft } =
      await import('@renderer/pages/QuickAppPage/components/qAppQuickCreate')
    const labels = new Proxy({}, { get: (_, name) => String(name) }) as Parameters<
      typeof buildQAppQuickCreateDraft
    >[1]['labels']
    const draft = async (one: Workflow) =>
      buildQAppQuickCreateDraft(new File([JSON.stringify(one)], 'from-result.json'), {
        labels,
        fallbackCategory: 'image'
      })

    const before = await draft(workflow)
    const after = await draft(await mask(workflow))

    expect(after.category).toBe(before.category)
    expect(JSON.stringify(after.cfg)).toBe(JSON.stringify(before.cfg).split(KEY).join(MASKED_KEY))
    expect(inputsOf(after.workflow)).toEqual({ ...inputsOf(before.workflow), api_key: MASKED_KEY })
  })
})
