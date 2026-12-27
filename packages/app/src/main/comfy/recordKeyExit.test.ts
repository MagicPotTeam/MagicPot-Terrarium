import { beforeAll, describe, expect, it, vi } from 'vitest'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import type { ComfyHistory, QueueItem, Workflow } from '@shared/comfy/types'
import {
  configLoaded,
  describeFailure,
  foreignQueueItem,
  historyForPage,
  queueWorkflow
} from './recordKeyExit'

const config = vi.hoisted(() => ({ keys: [] as string[] }))
vi.mock('../config/config', () => ({
  getConfig: () => ({
    llm_config: { api_profiles: config.keys.map((api_key) => ({ api_key })) }
  })
}))

const KEY = 'sk-fake-0123456789abcdef'
const workflow = (inputs: Record<string, unknown>): Workflow =>
  ({ '3': { class_type: 'LlmNode', inputs } }) as unknown as Workflow

const history = (graph: Workflow, message: string): ComfyHistory => ({
  prompt: [0, 'p-1', graph, { client_id: 'c' }, []],
  outputs: {},
  status: {
    status_str: 'error',
    completed: false,
    messages: [
      [
        'execution_error',
        {
          prompt_id: 'p-1',
          timestamp: 1,
          node_id: '3',
          node_type: 'LlmNode',
          executed: [],
          exception_message: message,
          exception_type: 'ValueError',
          traceback: [message],
          current_inputs: { api_key: [KEY] },
          current_outputs: []
        }
      ]
    ]
  }
})

describe('the ways out for a record', () => {
  beforeAll(() => configLoaded)

  it('a history entry learns keys from the task, and is a copy', () => {
    const task = { api_key_comfy_org: 'comfy-secret-0123456789' }
    const entry = history(workflow({ api_key: KEY }), `no: comfy-secret-0123456789 ${KEY}`)

    const shown = historyForPage(entry, [task])

    expect(JSON.stringify(shown)).not.toContain(KEY)
    expect(JSON.stringify(shown)).not.toContain('comfy-secret-0123456789')
    expect(JSON.stringify(entry)).toContain(KEY)
  })

  it('a history entry that cannot be masked comes without its workflow or its words', () => {
    let deep: unknown = KEY
    for (let i = 0; i < 200; i++) deep = [deep]
    const entry = history(workflow({ api_key: KEY, deep }), `refused ${KEY}`)

    const shown = historyForPage(entry, [])

    expect(JSON.stringify(shown)).not.toContain(KEY)
    expect(shown.prompt[1]).toBe('p-1')
    expect(shown.status.status_str).toBe('error')
    expect(shown.status.messages[0]?.[0]).toBe('execution_error')
  })

  it('a queued workflow is masked once, and again when the configured keys change', () => {
    config.keys = []
    const graph = workflow({ api_key: KEY, note: 'configured-later-0123456789' })

    const first = queueWorkflow(graph)
    expect(queueWorkflow(graph)).toBe(first)
    expect(JSON.stringify(first)).not.toContain(KEY)

    config.keys = ['configured-later-0123456789']
    expect(JSON.stringify(queueWorkflow(graph))).not.toContain('configured-later-0123456789')
    config.keys = []
  })

  it('an item of ComfyUI’s own queue loses the secrets that come with it', () => {
    const item: QueueItem = [
      1,
      'p-2',
      workflow({ api_key: KEY }),
      { client_id: 'c', api_key_comfy_org: 'comfy-secret' } as QueueItem[3],
      ['3']
    ]
    const shown = foreignQueueItem(item)

    expect(shown[1]).toBe('p-2')
    expect(shown[3]).toEqual({ client_id: 'c', api_key_comfy_org: MASKED_KEY })
    expect(JSON.stringify(shown)).not.toContain(KEY)
  })

  it('a log line keeps the code of a failed connection, and none of the text around it', () => {
    const cause = Object.assign(new Error(`connect ${KEY}`), { code: 'ECONNREFUSED' })
    const failed = new TypeError(`fetch failed ${KEY}`, { cause })

    const said = describeFailure(failed)

    expect(said).toMatchObject({ errorType: 'TypeError', causeCode: 'ECONNREFUSED' })
    expect(JSON.stringify(said)).not.toContain(KEY)
    for (const code of [KEY, `E ${KEY}`, 'Refused', 'X'.repeat(41), 7])
      expect(describeFailure({ code, cause: { code } })).toMatchObject({
        code: undefined,
        causeCode: undefined
      })
  })

  it('a log line says kinds and node numbers and none of the words', () => {
    const entry = history(workflow({}), `refused ${KEY}`)
    expect(describeFailure(entry.status)).toMatchObject({
      messages: [
        { type: 'execution_error', nodeId: '3', nodeType: 'LlmNode', exceptionType: 'ValueError' }
      ]
    })
    const refused = {
      name: 'ComfyPostError',
      status: 400,
      payload: {
        error: { message: KEY },
        node_errors: {
          '3': {
            class_type: 'LlmNode',
            errors: [{ type: 'value_not_in_list', details: KEY }]
          }
        }
      }
    }
    expect(describeFailure(refused)).toMatchObject({
      errorType: 'ComfyPostError',
      httpStatus: 400,
      refusedNodes: [{ nodeId: '3', nodeType: 'LlmNode', errorTypes: ['value_not_in_list'] }]
    })
    for (const failure of [entry, entry.status, refused, new Error(KEY), KEY])
      expect(JSON.stringify(describeFailure(failure))).not.toContain(KEY)
  })
})
