/**
 * Python 3.13 `asyncio.wait_for` semantics for MagicPot (B3h-3b). Mirrors the stdlib
 * implementation: timeout<=0 never starts a coroutine thunk (ensure_future + _cancel_and_wait);
 * timeout>0 uses timeouts.timeout (cancel inner, wait for it to end, then TimeoutError unless it
 * suppressed cancellation); caller cancellation cancels inner and waits before re-raising.
 * TimeoutError is the single HOLD Python TimeoutError class (asyncio.TimeoutError is builtin
 * TimeoutError since Python 3.11), recognized by pyIsInstance(e,'TimeoutError').
 */
import { TimeoutError as PyTimeoutError, pyIsInstance } from './agentThreadBrowserErrors'
import type { BatchRuntime, BatchWaitResult } from './agentThreadBrowserActions'
import type { Task } from './agentThreadBrowserTasks'

export class WaitCancelledError extends Error {
  constructor() {
    super('')
    this.name = 'CancelledError'
  }
}
const isCancelledLike = (error: unknown): boolean =>
  error instanceof WaitCancelledError ||
  (error instanceof Error && error.name === 'CancelledError') ||
  pyIsInstance(error, 'CancelledError')

export type PyWaitRuntime = Pick<BatchRuntime, 'waitFor'> & Partial<Pick<BatchRuntime, 'now'>>

export type PyWaitOptions = {
  runtime?: PyWaitRuntime
  signal?: AbortSignal
}

export type WaitFuture<T> = Task<T> | Promise<T>

const MAX_TIMER_MS = 2_147_483_647
const scheduleTimeout = (timeoutMs: number, onFire: () => void): (() => void) => {
  if (!Number.isFinite(timeoutMs)) return () => undefined
  let remaining = Math.max(0, timeoutMs)
  let handle: ReturnType<typeof setTimeout> | undefined
  let cancelled = false
  const arm = (): void => {
    if (cancelled) return
    const chunk = Math.min(remaining, MAX_TIMER_MS)
    handle = setTimeout(() => {
      remaining -= chunk
      if (remaining <= 0) onFire()
      else arm()
    }, chunk)
  }
  arm()
  return () => {
    cancelled = true
    if (handle !== undefined) clearTimeout(handle)
  }
}
const fallbackRuntime: PyWaitRuntime = {
  now: () => performance.now() / 1000,
  waitFor<T>(promise: Promise<T>, timeoutSeconds: number, signal?: AbortSignal) {
    return new Promise<BatchWaitResult<T>>((resolve) => {
      if (signal?.aborted) {
        void promise.catch(() => undefined)
        resolve({ status: 'aborted' })
        return
      }
      let settled = false
      let cancelTimer: () => void = () => undefined
      const finish = (result: BatchWaitResult<T>): void => {
        if (settled) return
        settled = true
        cancelTimer()
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = (): void => {
        void promise.catch(() => undefined)
        finish({ status: 'aborted' })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      cancelTimer = scheduleTimeout(timeoutSeconds * 1000, () => {
        void promise.catch(() => undefined)
        finish({ status: 'timeout' })
      })
      promise.then(
        (value) => finish({ status: 'value', value }),
        (error) => finish({ status: 'error', error })
      )
    })
  }
}

const NEVER: Promise<never> = new Promise<never>(() => undefined)
function armTimer(
  runtime: PyWaitRuntime,
  seconds: number,
  signal: AbortSignal
): Promise<BatchWaitResult<never>> {
  return runtime.waitFor(NEVER, seconds, signal)
}

/** Makes a method Promise observe an AbortSignal cancellation (simulates coroutine cancel). */
export function withAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(signal.reason ?? new WaitCancelledError())
  }
  return new Promise<T>((resolve, reject) => {
    let done = false
    const onAbort = (): void => {
      if (done) return
      done = true
      void promise.catch(() => undefined)
      reject(signal.reason ?? new WaitCancelledError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

type FutureAdapter<T> = {
  done: () => boolean
  completion: Promise<void>
  cancel: (reason: unknown) => void
  result: () => T
}

const isTaskLike = <T>(value: WaitFuture<T>): value is Task<T> => {
  const v = value as unknown as Record<string, unknown>
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof v.cancel === 'function' &&
    typeof v.completion === 'object' &&
    v.completion !== null &&
    typeof v.done === 'boolean'
  )
}
function adaptTask<T>(task: Task<T>): FutureAdapter<T> {
  return {
    done: () => task.done,
    completion: task.completion,
    cancel: (reason: unknown) => {
      if (task.done) return
      if (task.controller.signal.aborted) return
      const cancel = task.cancel()
      void cancel
      void reason
    },
    result: () => {
      if (task.error !== undefined) {
        if (task.controller.signal.aborted && task.error === task.controller.signal.reason)
          throw new WaitCancelledError()
        if (isCancelledLike(task.error)) throw new WaitCancelledError()
        throw task.error
      }
      return task.value as T
    }
  }
}
function adaptPromise<T>(promise: Promise<T>): FutureAdapter<T> {
  let state: 'pending' | 'fulfilled' | 'rejected' | 'cancelled' = 'pending'
  let value: T | undefined
  let error: unknown
  let resolveDone!: () => void
  const completion = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  Promise.resolve(promise).then(
    (v) => {
      if (state !== 'pending') return
      state = 'fulfilled'
      value = v
      resolveDone()
    },
    (e) => {
      if (state !== 'pending') return
      state = 'rejected'
      error = e
      resolveDone()
    }
  )
  return {
    done: () => state !== 'pending',
    completion,
    cancel: () => {
      if (state !== 'pending') return
      state = 'cancelled'
      error = new WaitCancelledError()
      resolveDone()
    },
    result: () => {
      if (state === 'cancelled') throw new WaitCancelledError()
      if (state === 'rejected') {
        if (isCancelledLike(error)) throw new WaitCancelledError()
        throw error
      }
      return value as T
    }
  }
}
const adaptFuture = <T>(future: WaitFuture<T>): FutureAdapter<T> =>
  isTaskLike(future) ? adaptTask(future) : adaptPromise(future)

async function waitWithRace<T>(
  completion: Promise<void>,
  result: () => T,
  cancelInner: (reason: unknown) => void,
  timeout: number | null,
  signal: AbortSignal | undefined,
  runtime: PyWaitRuntime
): Promise<T> {
  if (signal?.aborted) {
    const reason = signal.reason ?? new WaitCancelledError()
    cancelInner(reason)
    await completion
    try {
      return result()
    } catch (error) {
      if (isCancelledLike(error)) throw reason
      throw error
    }
  }
  let timerPromise: Promise<'timeout'> | null = null
  let cancelTimer: (() => void) | null = null
  if (timeout !== null) {
    const timerController = new AbortController()
    cancelTimer = () => {
      if (!timerController.signal.aborted) timerController.abort(new WaitCancelledError())
    }
    timerPromise = new Promise<'timeout'>((resolve) => {
      void armTimer(runtime, timeout, timerController.signal).then((outcome) => {
        if (outcome.status === 'timeout') resolve('timeout')
      })
    })
  }
  let abortPromise: Promise<'aborted'> | null = null
  let onAbort: (() => void) | null = null
  if (signal !== undefined) {
    abortPromise = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted')
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  const racers: Array<Promise<'inner' | 'timeout' | 'aborted'>> = [
    completion.then(() => 'inner' as const)
  ]
  if (timerPromise !== null) racers.push(timerPromise)
  if (abortPromise !== null) racers.push(abortPromise)
  let which: 'inner' | 'timeout' | 'aborted'
  try {
    which = await Promise.race(racers)
  } finally {
    cancelTimer?.()
    if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort)
  }
  if (which === 'inner') return result()
  if (which === 'timeout') {
    cancelInner(new WaitCancelledError())
    await completion
    try {
      return result()
    } catch (error) {
      if (isCancelledLike(error)) throw new PyTimeoutError('')
      throw error
    }
  }
  const reason = signal?.reason ?? new WaitCancelledError()
  cancelInner(reason)
  await completion
  try {
    return result()
  } catch (error) {
    if (isCancelledLike(error)) throw reason
    throw error
  }
}

/** (a) Coroutine form: timeout<=0 does not call `thunk`. */
export async function pyWaitForCoroutine<T>(
  thunk: (signal: AbortSignal) => Promise<T>,
  timeout: number | null | undefined,
  options: PyWaitOptions = {}
): Promise<T> {
  const limit = timeout === undefined ? null : timeout
  if (limit !== null && limit <= 0) throw new PyTimeoutError('')
  const runtime = options.runtime ?? fallbackRuntime
  const controller = new AbortController()
  let value: T | undefined
  let error: unknown
  let resolveDone!: () => void
  const completion = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const inner = Promise.resolve().then(() => thunk(controller.signal))
  inner.then(
    (v) => {
      value = v
      resolveDone()
    },
    (e) => {
      error = e
      resolveDone()
    }
  )
  const result = (): T => {
    if (error !== undefined) throw error
    return value as T
  }
  return await waitWithRace(
    completion,
    result,
    (reason) => {
      if (!controller.signal.aborted) controller.abort(reason)
    },
    limit,
    options.signal,
    runtime
  )
}

/** (b) Existing Task/Promise form (ensure_future + _cancel_and_wait when timeout<=0). */
export async function pyWaitForFuture<T>(
  future: WaitFuture<T>,
  timeout: number | null | undefined,
  options: PyWaitOptions = {}
): Promise<T> {
  const limit = timeout === undefined ? null : timeout
  const runtime = options.runtime ?? fallbackRuntime
  const view = adaptFuture(future)
  if (limit !== null && limit <= 0) {
    await Promise.resolve()
    if (view.done()) return view.result()
    view.cancel(new WaitCancelledError())
    await view.completion
    try {
      return view.result()
    } catch (error) {
      if (isCancelledLike(error)) throw new PyTimeoutError('')
      throw error
    }
  }
  return await waitWithRace(
    view.completion,
    () => view.result(),
    (reason) => view.cancel(reason),
    limit,
    options.signal,
    runtime
  )
}

export const pyWaitFor = pyWaitForCoroutine
