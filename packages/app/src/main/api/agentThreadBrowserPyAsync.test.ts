import { describe, expect, it } from 'vitest'
import { TimeoutError } from './agentThreadBrowserErrors'
import { pyIsInstance } from './agentThreadBrowserErrors'
import { defaultBatchRuntime } from './agentThreadBrowserActions'
import { createTask, TaskCancelledError } from './agentThreadBrowserTasks'
import {
  WaitCancelledError,
  pyWaitForCoroutine,
  pyWaitForFuture,
  type PyWaitRuntime
} from './agentThreadBrowserPyAsync'
import type { BatchWaitResult } from './agentThreadBrowserActions'

class RT implements PyWaitRuntime {
  time = 0
  timers: Array<{ at: number; fire: () => void }> = []
  calls = 0
  now = (): number => this.time
  waitFor<T>(
    promise: Promise<T>,
    seconds: number,
    signal?: AbortSignal
  ): Promise<BatchWaitResult<T>> {
    this.calls += 1
    return new Promise((resolve) => {
      let settled = false
      // eslint-disable-next-line prefer-const
      let timer: { at: number; fire: () => void } | undefined
      const finish = (r: BatchWaitResult<T>): void => {
        if (settled) return
        settled = true
        if (timer) this.timers = this.timers.filter((x) => x !== timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(r)
      }
      const onAbort = (): void => {
        void promise.catch(() => undefined)
        finish({ status: 'aborted' })
      }
      if (signal?.aborted) {
        finish({ status: 'aborted' })
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => finish({ status: 'value', value }),
        (error) => finish({ status: 'error', error })
      )
      timer = { at: this.time + seconds, fire: () => finish({ status: 'timeout' }) }
      this.timers.push(timer)
    })
  }
  advance(delta: number): void {
    this.time += delta
    const due = this.timers.filter((t) => t.at <= this.time)
    this.timers = this.timers.filter((t) => t.at > this.time)
    for (const t of due) t.fire()
  }
}
const flush = async (turns = 20): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}
const deferred = <T>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('pyWaitFor (Python 3.13 semantics)', () => {
  it('coroutine timeout=0 never calls thunk and raises TimeoutError', async () => {
    const rt = new RT()
    let called = 0
    const e = await pyWaitForCoroutine(
      async () => {
        called += 1
        return 1
      },
      0,
      { runtime: rt }
    ).catch((x) => x)
    expect(e).toBeInstanceOf(TimeoutError)
    expect(pyIsInstance(e, 'TimeoutError')).toBe(true)
    expect((e as Error).message).toBe('')
    expect(called).toBe(0)
    expect(rt.calls).toBe(0)
    expect(rt.timers).toEqual([])
  })
  it('coroutine negative timeout never calls thunk', async () => {
    const rt = new RT()
    let called = 0
    await expect(
      pyWaitForCoroutine(
        async () => {
          called += 1
        },
        -1,
        { runtime: rt }
      )
    ).rejects.toBeInstanceOf(TimeoutError)
    expect(called).toBe(0)
  })
  it('coroutine timeout None completes normally', async () => {
    const rt = new RT()
    const order: string[] = []
    const gate = deferred<string>()
    const p = pyWaitForCoroutine(
      async () => {
        order.push('started')
        const v = await gate.promise
        order.push('done')
        return v
      },
      null,
      { runtime: rt }
    )
    await flush()
    gate.resolve('value')
    expect(await p).toBe('value')
    expect(order).toEqual(['started', 'done'])
    expect(rt.calls).toBe(0)
  })
  it('coroutine positive timeout completes normally before timer', async () => {
    const rt = new RT()
    const gate = deferred<string>()
    const p = pyWaitForCoroutine(() => gate.promise, 1, { runtime: rt })
    await flush()
    gate.resolve('ok')
    expect(await p).toBe('ok')
    expect(rt.timers).toEqual([])
  })
  it('coroutine timeout cancels inner and waits before raising TimeoutError', async () => {
    const rt = new RT()
    const order: string[] = []
    const p = pyWaitForCoroutine(
      (sig) =>
        new Promise((_res, rej) => {
          order.push('started')
          sig.addEventListener(
            'abort',
            () => {
              order.push('cancelled')
              rej(sig.reason)
            },
            { once: true }
          )
        }),
      0.1,
      { runtime: rt }
    )
    await flush()
    expect(order).toEqual(['started'])
    let settled = false
    void p.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    rt.advance(0.1)
    await flush()
    await expect(p).rejects.toBeInstanceOf(TimeoutError)
    expect(order).toEqual(['started', 'cancelled'])
  })
  it('coroutine that swallows cancellation and returns a value returns value', async () => {
    const rt = new RT()
    const order: string[] = []
    const p = pyWaitForCoroutine(
      (sig) =>
        new Promise<string>((resolve) => {
          order.push('started')
          sig.addEventListener(
            'abort',
            () => {
              order.push('caught-cancel')
              resolve('saved')
            },
            { once: true }
          )
        }),
      0.1,
      { runtime: rt }
    )
    await flush()
    rt.advance(0.1)
    expect(await p).toBe('saved')
    expect(order).toEqual(['started', 'caught-cancel'])
  })
  it('coroutine that throws another exception on cancel propagates it', async () => {
    const rt = new RT()
    const p = pyWaitForCoroutine(
      (sig) =>
        new Promise<never>((_res, rej) => {
          sig.addEventListener('abort', () => rej(new Error('other')), { once: true })
        }),
      0.1,
      { runtime: rt }
    )
    await flush()
    rt.advance(0.1)
    await expect(p).rejects.toThrow('other')
  })
  it('coroutine TimeoutError before the timer propagates its own message', async () => {
    const rt = new RT()
    await expect(
      pyWaitForCoroutine(
        async () => {
          throw new TimeoutError('inner timeout')
        },
        1,
        { runtime: rt }
      )
    ).rejects.toThrow('inner timeout')
  })
  it('caller cancel cancels inner and waits before rethrowing cancellation', async () => {
    const rt = new RT()
    const order: string[] = []
    const controller = new AbortController()
    const p = pyWaitForCoroutine(
      (sig) =>
        new Promise((_res, rej) => {
          order.push('started')
          sig.addEventListener(
            'abort',
            () => {
              order.push('cancelled')
              rej(sig.reason)
            },
            { once: true }
          )
        }),
      1,
      { runtime: rt, signal: controller.signal }
    )
    await flush()
    controller.abort(new TaskCancelledError())
    await expect(p).rejects.toBeInstanceOf(TaskCancelledError)
    expect(order).toEqual(['started', 'cancelled'])
  })
  it('caller cancel with inner swallowing returns value', async () => {
    const rt = new RT()
    const order: string[] = []
    const controller = new AbortController()
    const p = pyWaitForCoroutine(
      (sig) =>
        new Promise<string>((resolve) => {
          order.push('started')
          sig.addEventListener(
            'abort',
            () => {
              order.push('caught')
              resolve('saved')
            },
            { once: true }
          )
        }),
      1,
      { runtime: rt, signal: controller.signal }
    )
    await flush()
    controller.abort(new TaskCancelledError())
    expect(await p).toBe('saved')
    expect(order).toEqual(['started', 'caught'])
  })
  it('future timeout=0 with already done Task/Future returns result', async () => {
    const rt = new RT()
    const task = createTask(async () => 'ok')
    await task.completion
    expect(await pyWaitForFuture(task, 0, { runtime: rt })).toBe('ok')
    expect(await pyWaitForFuture(Promise.resolve('promise-ok'), 0, { runtime: rt })).toBe(
      'promise-ok'
    )
    expect(rt.calls).toBe(0)
  })
  it('future timeout=0 with already done error throws that error', async () => {
    const rt = new RT()
    const err = new RangeError('bad')
    const e = await pyWaitForFuture(Promise.reject(err), 0, { runtime: rt }).catch((x) => x)
    expect(e).toBe(err)
  })
  it('future timeout=0 with already cancelled Task throws CancelledError (not TimeoutError)', async () => {
    const rt = new RT()
    const task = createTask<void>(() => new Promise(() => undefined))
    task.cancel()
    await task.completion
    const e = await pyWaitForFuture(task, 0, { runtime: rt }).catch((x) => x)
    expect((e as Error).name).toBe('CancelledError')
    expect(pyIsInstance(e, 'TimeoutError')).toBe(false)
  })
  it('future timeout=0 pending Task is cancelled, awaited, then raises TimeoutError', async () => {
    const rt = new RT()
    let started = 0
    let cancelled = 0
    const task = createTask(async (sig) => {
      started += 1
      await new Promise<void>((_res, rej) =>
        sig.addEventListener(
          'abort',
          () => {
            cancelled += 1
            rej(sig.reason)
          },
          { once: true }
        )
      )
    })
    await flush()
    expect(started).toBe(1)
    await expect(pyWaitForFuture(task, 0, { runtime: rt })).rejects.toBeInstanceOf(TimeoutError)
    expect(cancelled).toBe(1)
    expect(task.done).toBe(true)
    expect(rt.calls).toBe(0)
  })
  it('future timeout=0 pending Task that suppresses cancellation returns value', async () => {
    const rt = new RT()
    const task = createTask(async (sig) => {
      await new Promise<void>((resolve) =>
        sig.addEventListener('abort', () => resolve(), { once: true })
      )
      return 'saved'
    })
    await flush()
    expect(await pyWaitForFuture(task, 0, { runtime: rt })).toBe('saved')
  })
  it('future timeout=0 pending Task that raises other error propagates it', async () => {
    const rt = new RT()
    const task = createTask(async (sig) => {
      await new Promise<void>((_res, rej) =>
        sig.addEventListener('abort', () => rej(new Error('other')), { once: true })
      )
    })
    await flush()
    await expect(pyWaitForFuture(task, 0, { runtime: rt })).rejects.toThrow('other')
  })
  it('future timeout=0 pending Promise raises TimeoutError without hanging', async () => {
    const rt = new RT()
    await expect(
      pyWaitForFuture(new Promise(() => undefined), 0, { runtime: rt })
    ).rejects.toBeInstanceOf(TimeoutError)
  })
  it('future positive timeout cancels Task and waits before TimeoutError', async () => {
    const rt = new RT()
    const order: string[] = []
    const task = createTask(async (sig) => {
      order.push('started')
      await new Promise<void>((_res, rej) =>
        sig.addEventListener(
          'abort',
          () => {
            order.push('cancelled')
            rej(sig.reason)
          },
          { once: true }
        )
      )
    })
    const p = pyWaitForFuture(task, 0.1, { runtime: rt })
    await flush()
    rt.advance(0.1)
    await expect(p).rejects.toBeInstanceOf(TimeoutError)
    expect(order).toEqual(['started', 'cancelled'])
  })
  it('future positive timeout with Task suppressing cancellation returns value', async () => {
    const rt = new RT()
    const task = createTask(async (sig) => {
      await new Promise<void>((resolve) =>
        sig.addEventListener('abort', () => resolve(), { once: true })
      )
      return 'saved'
    })
    const p = pyWaitForFuture(task, 0.1, { runtime: rt })
    await flush()
    rt.advance(0.1)
    expect(await p).toBe('saved')
  })
  it('future done result/error with positive timeout returns before timer', async () => {
    const rt = new RT()
    const task = createTask(async () => 'ok')
    await task.completion
    expect(await pyWaitForFuture(task, 1, { runtime: rt })).toBe('ok')
    const errTask = createTask(async () => {
      throw new Error('bad')
    })
    await errTask.completion
    await expect(pyWaitForFuture(errTask, 1, { runtime: rt })).rejects.toThrow('bad')
    expect(rt.timers).toEqual([])
  })
  it('future caller cancel cancels Task and rethrows caller reason', async () => {
    const rt = new RT()
    const controller = new AbortController()
    const order: string[] = []
    const task = createTask(async (sig) => {
      order.push('started')
      await new Promise<void>((_res, rej) =>
        sig.addEventListener(
          'abort',
          () => {
            order.push('cancelled')
            rej(sig.reason)
          },
          { once: true }
        )
      )
    })
    const p = pyWaitForFuture(task, 1, { runtime: rt, signal: controller.signal })
    await flush()
    controller.abort(new TaskCancelledError())
    await expect(p).rejects.toBeInstanceOf(TaskCancelledError)
    expect(order).toEqual(['started', 'cancelled'])
  })
  it('future caller cancel with Task swallowing returns value', async () => {
    const rt = new RT()
    const controller = new AbortController()
    const task = createTask(async (sig) => {
      await new Promise<void>((resolve) =>
        sig.addEventListener('abort', () => resolve(), { once: true })
      )
      return 'saved'
    })
    const p = pyWaitForFuture(task, 1, { runtime: rt, signal: controller.signal })
    await flush()
    controller.abort(new TaskCancelledError())
    expect(await p).toBe('saved')
  })
  it('future timeout None resolves when Task completes', async () => {
    const rt = new RT()
    const gate = deferred<string>()
    const task = createTask(async () => await gate.promise)
    const p = pyWaitForFuture(task, null, { runtime: rt })
    await flush()
    gate.resolve('later')
    expect(await p).toBe('later')
    expect(rt.calls).toBe(0)
  })
  it('WaitCancelledError name and TimeoutError identity', () => {
    const c = new WaitCancelledError()
    expect(c.name).toBe('CancelledError')
    expect(new TimeoutError('') instanceof TimeoutError).toBe(true)
    expect(pyIsInstance(new TimeoutError(''), 'TimeoutError')).toBe(true)
  })
  it('defaultBatchRuntime.waitFor delegates pyWaitFor (timeout 0 done/pending/error/abort)', async () => {
    expect(await defaultBatchRuntime.waitFor(Promise.resolve('x'), 0)).toEqual({
      status: 'value',
      value: 'x'
    })
    expect(await defaultBatchRuntime.waitFor(new Promise(() => undefined), 0)).toEqual({
      status: 'timeout'
    })
    const err = new RangeError('bad')
    const e = await defaultBatchRuntime.waitFor(Promise.reject(err), 0)
    expect(e).toEqual({ status: 'error', error: err })
    const controller = new AbortController()
    controller.abort(new TaskCancelledError())
    expect(
      await defaultBatchRuntime.waitFor(new Promise(() => undefined), 5, controller.signal)
    ).toEqual({ status: 'aborted' })
  })
})
