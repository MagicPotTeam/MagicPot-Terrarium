// Closing the application must not load the process module when no process was ever started.
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ loaded: 0 }))

vi.mock('./hostProcess', () => {
  state.loaded += 1
  return {
    RustHostProcess: class {
      constructor() {
        throw new Error('A process must not be started by closing')
      }
    }
  }
})

import {
  closeRustHost,
  getRustHostClient,
  resetRustHostForTest,
  setRustHostOptionsForTest
} from './rustHost'

describe('closing without a process', () => {
  it('loads nothing and starts nothing', async () => {
    await expect(closeRustHost()).resolves.toBeUndefined()
    expect(state.loaded).toBe(0)
    await resetRustHostForTest()
    expect(state.loaded).toBe(0)
  })

  it('looks for nothing on a system that is not Windows', async () => {
    setRustHostOptionsForTest({ platform: 'linux' })
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject({
      reason: 'not-found'
    })
    expect(state.loaded).toBe(0)
  })
})
