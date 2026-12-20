/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/tasks.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Small helpers for background futures. Python asyncio Tasks are cancellable and report late
 * exceptions through the loop handler; JS Promises are not. `Task` wraps an operation with an
 * AbortController (cancel = abort + mark), remembers its failure/value for retrieval, and
 * `outlast` uses the injected BatchRuntime (B3d) clock/wait race so tests never wait on real time.
 */

import { defaultBatchRuntime, type BatchRuntime } from './agentThreadBrowserActions'

/** Local analogue of `asyncio.CancelledError` (a BaseException, not KTError). */
export class TaskCancelledError extends Error {
  constructor() {
    super('cancelled')
    this.name = 'CancelledError'
  }
}

export class Task<T = unknown> {
  readonly controller: AbortController
  readonly promise: Promise<T>
  readonly completion: Promise<void>
  done = false
  cancelled = false
  error: unknown = undefined
  value: T | undefined = undefined
  private retrieved = false
  private resolveCompletion!: () => void

  constructor(
    operation: (signal: AbortSignal) => Promise<T>,
    private readonly onUnhandled?: (error: unknown) => void
  ) {
    this.controller = new AbortController()
    this.completion = new Promise<void>((resolve) => {
      this.resolveCompletion = resolve
    })
    this.promise = Promise.resolve().then(() => {
      if (this.controller.signal.aborted) throw this.controller.signal.reason
      return operation(this.controller.signal)
    })
    this.promise.then(
      (value) => {
        this.done = true
        this.value = value
        this.resolveCompletion()
      },
      (error: unknown) => {
        this.done = true
        this.error = error
        if (this.controller.signal.aborted && error === this.controller.signal.reason) {
          this.cancelled = true
        } else {
          this.cancelled = false
          if (!this.retrieved && this.onUnhandled) this.onUnhandled(error)
        }
        this.resolveCompletion()
      }
    )
  }

  cancel(): boolean {
    if (this.done) return false
    this.cancelled = true
    this.controller.abort(new TaskCancelledError())
    return true
  }

  retrieve(): void {
    this.retrieved = true
  }
}

export function createTask<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  onUnhandled?: (error: unknown) => void
): Task<T> {
  return new Task(operation, onUnhandled)
}

/** Cancel `task` and mark whatever it ends with as retrieved. */
export function discard(task: Task<unknown>): void {
  task.retrieve()
  if (!task.done) task.cancel()
}

/** Completion promises of operations still running past an `outlast` bound. */
export const outlasting = new Set<Promise<void>>()

export type OutlastOptions = {
  runtime?: BatchRuntime
  clock?: () => number
  signal?: AbortSignal
}

/**
 * Run `operation` to its end, up to `bound` s, whatever aborts the caller. An abort that arrives
 * meanwhile is raised as `TaskCancelledError` once `operation` ended or the bound passed; past the
 * bound `operation` runs on, unwaited (tracked in `outlasting`).
 */
export async function outlast(
  operation: Promise<unknown> | (() => Promise<unknown>),
  bound: number,
  options: OutlastOptions = {}
): Promise<void> {
  const runtime = options.runtime ?? defaultBatchRuntime
  const clock = options.clock ?? (() => runtime.now())
  const deadline = clock() + bound
  let done = false
  let resolveCompletion!: () => void
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
  let resolveSource!: () => void
  const source = typeof operation === 'function' ? Promise.resolve().then(operation) : operation
  source.then(
    () => {
      done = true
      outlasting.delete(completion)
      resolveCompletion()
    },
    () => {
      done = true
      outlasting.delete(completion)
      resolveCompletion()
    }
  )
  void resolveSource
  outlasting.add(completion)
  let cancelled = false
  while (!done && clock() < deadline) {
    const remaining = deadline - clock()
    if (remaining <= 0) break
    if (!cancelled && options.signal?.aborted) {
      cancelled = true
      continue
    }
    const result = cancelled
      ? await runtime.waitFor(completion, remaining)
      : await runtime.waitFor(completion, remaining, options.signal)
    if (result.status === 'aborted') {
      cancelled = true
      continue
    }
    if (result.status === 'timeout') break
    break
  }
  if (cancelled) throw new TaskCancelledError()
}
