import { beforeEach, describe, expect, it } from 'vitest'
import { clearPendingQAppRun, readPendingQAppRun, writePendingQAppRun } from './qAppPendingRun'

describe('qAppPendingRun', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('writes and reads a pending run scoped by project and quick app', () => {
    writePendingQAppRun({
      promptId: 'task-1',
      qAppKey: 'qapp-1',
      projectId: 'canvas-1'
    })

    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toMatchObject({
      promptId: 'task-1',
      qAppKey: 'qapp-1',
      projectId: 'canvas-1'
    })
  })

  it('keeps different project scopes isolated', () => {
    writePendingQAppRun({
      promptId: 'task-1',
      qAppKey: 'qapp-1',
      projectId: 'canvas-1'
    })

    expect(readPendingQAppRun('qapp-1', 'canvas-2')).toBeNull()
  })

  it('clears a persisted pending run', () => {
    writePendingQAppRun({
      promptId: 'task-1',
      qAppKey: 'qapp-1',
      projectId: 'canvas-1'
    })

    clearPendingQAppRun('qapp-1', 'canvas-1')

    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
  })

  it('drops and clears a run an older build stored with a raw ComfyUI prompt id', () => {
    writePendingQAppRun({
      promptId: 'abc-123',
      qAppKey: 'qapp-1',
      projectId: 'canvas-1'
    })
    expect(localStorage.length).toBe(1)

    expect(readPendingQAppRun('qapp-1', 'canvas-1')).toBeNull()
    expect(localStorage.length).toBe(0)
  })
})
