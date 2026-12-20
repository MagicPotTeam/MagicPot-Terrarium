import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CpuOffloadError, type CpuOffload, type CpuTask } from './agentThreadBrowserCpuOffload'
import { DriverDisconnectedError } from './agentThreadBrowserErrors'
import type { DownscaleDelegate } from './agentThreadBrowserNodeCpuOffload'
import {
  createSessionCpuOffload,
  createSharedCpuPool,
  createSharedCpuPoolHolder,
  rejectingDownscale,
  resolveCpuWorkerScript,
  type SharedCpuPool
} from './agentThreadBrowserSessionCpuOffload'

class FakeSharedPool implements SharedCpuPool {
  runCalls: { task: CpuTask; options: unknown }[] = []
  downscaleCalls = 0
  terminateCalls = 0
  async run<T>(
    task: CpuTask,
    options?: { signal?: AbortSignal; schedule?: (fn: () => void) => void }
  ): Promise<T> {
    this.runCalls.push({ task, options })
    return Promise.reject(new Error('fake shared pool run'))
  }
  async downscale(): Promise<Uint8Array | null> {
    this.downscaleCalls += 1
    throw new Error('shared downscale must not be called')
  }
  async terminate(): Promise<void> {
    this.terminateCalls += 1
  }
}

describe('CPU worker location', () => {
  it('resolves the development and packaged paths with path.join', () => {
    expect(
      resolveCpuWorkerScript({
        isPackaged: false,
        appPath: path.join('C:', 'work', 'app'),
        resourcesPath: path.join('C:', 'work', 'resources')
      })
    ).toBe(path.join('C:', 'work', 'app', 'out', 'cpu-worker', 'cpuWorker.js'))
    expect(
      resolveCpuWorkerScript({
        isPackaged: true,
        appPath: path.join('/opt', 'app', 'resources', 'app.asar'),
        resourcesPath: path.join('/opt', 'app', 'resources')
      })
    ).toBe(
      path.join(
        '/opt',
        'app',
        'resources',
        'app.asar.unpacked',
        'out',
        'cpu-worker',
        'cpuWorker.js'
      )
    )
  })
})

describe('shared CPU pool', () => {
  it('rejects downscale with a CpuOffloadError and does not spawn workers eagerly', async () => {
    const pool = createSharedCpuPool(path.join('unused', 'cpuWorker.js'))
    try {
      expect(pool.workerCount).toBe(0)
      await expect(pool.downscale(new Uint8Array(2), 1)).rejects.toBeInstanceOf(CpuOffloadError)
      await expect(pool.downscale(new Uint8Array(2), 1)).rejects.toThrow(
        'downscale is not available on the shared CPU pool'
      )
      expect(pool.workerCount).toBe(0)
    } finally {
      await pool.terminate()
    }
    await expect(rejectingDownscale(new Uint8Array(1), 1)).rejects.toThrow(
      'downscale is not available on the shared CPU pool'
    )
  })

  it('creates lazily, shares one instance, and is idempotent on terminate', async () => {
    const pool = new FakeSharedPool()
    const create = vi.fn((): SharedCpuPool => pool)
    const holder = createSharedCpuPoolHolder(create)
    expect(create).not.toHaveBeenCalled()
    const first = holder.get()
    const second = holder.get()
    expect(first).toBe(pool)
    expect(second).toBe(pool)
    expect(create).toHaveBeenCalledTimes(1)
    const terminateA = holder.terminate()
    const terminateB = holder.terminate()
    expect(terminateA).toBe(terminateB)
    await Promise.all([terminateA, terminateB])
    expect(pool.terminateCalls).toBe(1)
    expect(() => holder.get()).toThrow('the shared CPU pool is closed')
  })

  it('does not create the pool when terminated before first use', async () => {
    const pool = new FakeSharedPool()
    const create = vi.fn((): SharedCpuPool => pool)
    const holder = createSharedCpuPoolHolder(create)
    await holder.terminate()
    await holder.terminate()
    expect(create).not.toHaveBeenCalled()
    expect(() => holder.get()).toThrow('the shared CPU pool is closed')
  })
})

describe('session CPU offload wrapper', () => {
  it('forwards run lazily and passes task and options unchanged', async () => {
    const pool = new FakeSharedPool()
    const get = vi.fn((): CpuOffload => pool)
    const holder = {
      get,
      terminate: async (): Promise<void> => undefined
    }
    const offload = createSessionCpuOffload({
      shared: holder,
      currentDownscaler: () => null
    })
    expect(get).not.toHaveBeenCalled()
    const task: CpuTask = { kind: 'render', payload: { x: 1 } }
    const options = { signal: new AbortController().signal }
    await expect(offload.run<number>(task, options)).rejects.toThrow('fake shared pool run')
    expect(get).toHaveBeenCalledTimes(1)
    expect(pool.runCalls[0]?.task).toBe(task)
    expect(pool.runCalls[0]?.options).toBe(options)
    await expect(offload.run({ kind: 'diffSnapshots', payload: null })).rejects.toThrow(
      'fake shared pool run'
    )
    expect(get).toHaveBeenCalledTimes(2)
    expect(pool.downscaleCalls).toBe(0)
  })

  it('throws DriverDisconnectedError when no live downscaler exists', async () => {
    const pool = new FakeSharedPool()
    const offload = createSessionCpuOffload({
      shared: { get: () => pool, terminate: async () => undefined },
      currentDownscaler: () => null
    })
    const error = await offload.downscale(new Uint8Array(4), 2).catch((e) => e)
    expect(error).toBeInstanceOf(DriverDisconnectedError)
    expect(String(error.message)).toBe('the browser closed unexpectedly')
    expect(pool.downscaleCalls).toBe(0)
  })

  it('returns null or a valid Uint8Array and never calls the shared downscale', async () => {
    const pool = new FakeSharedPool()
    const calls: { data: Uint8Array; maxBytes: number; signal?: AbortSignal }[] = []
    const signal = new AbortController().signal
    const delegate: DownscaleDelegate = async (data, maxBytes, options) => {
      calls.push({ data, maxBytes, signal: options?.signal })
      if (maxBytes === 1) return null
      return new Uint8Array([1, 2])
    }
    let lookups = 0
    const offload = createSessionCpuOffload({
      shared: { get: () => pool, terminate: async () => undefined },
      currentDownscaler: () => {
        lookups += 1
        return delegate
      }
    })
    const data = new Uint8Array([9, 9, 9])
    expect(await offload.downscale(data, 1, { signal })).toBeNull()
    const result = await offload.downscale(data, 2)
    expect(result).toEqual(new Uint8Array([1, 2]))
    expect(lookups).toBe(2)
    expect(calls.length).toBe(2)
    expect(calls[0]?.data).toBe(data)
    expect(calls[0]?.maxBytes).toBe(1)
    expect(calls[0]?.signal).toBe(signal)
    expect(pool.downscaleCalls).toBe(0)
  })

  it('rejects an oversized or wrongly typed downscale result with the NodeCpuOffload error', async () => {
    const pool = new FakeSharedPool()
    const oversized = async (): Promise<Uint8Array> => new Uint8Array([1, 2, 3])
    const offload = createSessionCpuOffload({
      shared: { get: () => pool, terminate: async () => undefined },
      currentDownscaler: () => oversized
    })
    const error = await offload.downscale(new Uint8Array(2), 2).catch((e) => e)
    expect(error).toBeInstanceOf(CpuOffloadError)
    expect(String(error.message)).toBe(
      'downscale delegate must return null or a Uint8Array within maxBytes'
    )
    expect(pool.downscaleCalls).toBe(0)
  })
})
