/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_tasks.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
import { describe, expect, it } from 'vitest'
import { RuntimeError } from './agentThreadBrowserErrors'
import {
  TaskCancelledError,
  createTask,
  discard,
  outlast,
  outlasting
} from './agentThreadBrowserTasks'
import type { BatchRuntime, BatchWaitResult } from './agentThreadBrowserActions'

const deferred = <T>() => {
  let resolve!: (v: T | PromiseLike<T>) => void
  let reject!: (e?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const flush = async (turns = 12): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

class ManualRuntime implements BatchRuntime {
  time = 0
  timers: Array<{ at: number; fire: () => void }> = []
  now = () => this.time
  advance(delta: number): void {
    this.time += delta
    const due = this.timers.filter((t) => t.at <= this.time)
    this.timers = this.timers.filter((t) => t.at > this.time)
    for (const t of due) t.fire()
  }
  waitFor<T>(
    promise: Promise<T>,
    seconds: number,
    signal?: AbortSignal
  ): Promise<BatchWaitResult<T>> {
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
}

describe('tasks', () => {
  it('test_discard_cancels_and_retrieves_a_late_failure', async () => {
    const seen: unknown[] = []
    const started = deferred<void>()
    const task = createTask(
      async (signal) => {
        started.resolve()
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
        throw new RuntimeError('cleanup failed')
      },
      (error) => seen.push(error)
    )
    await started.promise
    discard(task)
    await task.completion
    await flush()
    expect(task.done).toBe(true)
    expect(task.cancelled).toBe(false)
    expect(task.error).toBeInstanceOf(RuntimeError)
    expect(seen).toEqual([])
  })

  it('test_discard_of_a_plain_cancel', async () => {
    const task = createTask<void>(async (signal) => {
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    })
    discard(task)
    await task.completion
    expect(task.cancelled).toBe(true)
  })

  it('test_outlast_returns_once_an_uncancelled_operation_ends', async () => {
    const done: boolean[] = []
    const runtime = new ManualRuntime()
    const op = deferred<void>()
    const running = outlast(
      async () => {
        await op.promise
        done.push(true)
      },
      5.0,
      { runtime }
    )
    await flush()
    op.resolve()
    await running
    expect(done).toEqual([true])
  })

  it('test_outlast_finishes_the_operation_then_raises_a_cancel', async () => {
    for (const cancels of [1, 2]) {
      const done: boolean[] = []
      const runtime = new ManualRuntime()
      const op = deferred<void>()
      const controller = new AbortController()
      const running = outlast(
        async () => {
          await op.promise
          done.push(true)
        },
        5.0,
        { runtime, signal: controller.signal }
      )
      await flush()
      for (let i = 0; i < cancels; i += 1) controller.abort()
      await flush()
      let settled = false
      void running.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      await flush()
      expect(settled).toBe(false)
      op.resolve()
      await expect(running).rejects.toBeInstanceOf(TaskCancelledError)
      expect(done).toEqual([true])
    }
  })

  it('test_outlast_returns_at_its_bound_and_keeps_the_operation_running', async () => {
    const runtime = new ManualRuntime()
    const done: boolean[] = []
    const op = deferred<void>()
    const running = outlast(
      async () => {
        await op.promise
        done.push(true)
      },
      0.1,
      { runtime }
    )
    await flush()
    runtime.advance(0.1)
    await running
    expect(done).toEqual([])
    expect(outlasting.size).toBe(1)
    op.resolve()
    await Promise.all([...outlasting])
    await flush()
    expect(done).toEqual([true])
    expect(outlasting.size).toBe(0)
  })

  it('test_outlast_leaves_the_operation_s_exception_on_it_and_returns', async () => {
    const error = new RuntimeError('cleanup failed')
    const operation = Promise.reject(error)
    const seen = operation.then(
      () => null,
      (e) => e
    )
    await expect(outlast(operation, 5.0, { runtime: new ManualRuntime() })).resolves.toBeUndefined()
    expect(await seen).toBe(error)
  })
})
