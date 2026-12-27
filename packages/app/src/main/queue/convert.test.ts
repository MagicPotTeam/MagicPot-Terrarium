import { describe, expect, it, vi } from 'vitest'
import type { Workflow } from '@shared/comfy/types'
import { taskToComfyQueueItem } from './convert'
import type { Task } from './taskQueue'

vi.mock('./taskQueue', () => ({ getTaskByPromptId: vi.fn() }))

describe('a task as an item of the queue', () => {
  it('carries its workflow without the key, and the task keeps it', () => {
    const key = 'sk-fake-0123456789abcdef'
    const payload = {
      '1': { class_type: 'LlmNode', inputs: { api_key: key, model: 'deepseek-chat' } }
    } as unknown as Workflow
    const task = { id: 't-1', payload, client_id: 'c', created_at: 5 } as Task

    const [index, id, workflow, extra] = taskToComfyQueueItem(task, 3)

    expect([index, id, extra]).toEqual([3, 't-1', { client_id: 'c', created_at: 5 }])
    expect(JSON.stringify(workflow)).not.toContain(key)
    expect(JSON.stringify(workflow)).toContain('deepseek-chat')
    expect(task.payload).toBe(payload)
    expect(JSON.stringify(payload)).toContain(key)
  })
})
