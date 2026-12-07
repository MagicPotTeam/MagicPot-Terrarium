import { sleep } from '@shared/utils/utilFuncs'
import { ComfyHistory, ComfyHistoryResp, ComfyQueueResp, FileItem } from '@shared/comfy/types'
import { isTransientComfyPollError } from './comfyTransientErrors'

/**
 * 这里包含一些 ComfyUI 相关的逻辑封装
 * 可以依赖到 ComfyUI API ，但不直接发起请求，而是通过 ComfyHttpCli 封装
 */

const HISTORY_POLL_MS = 500 // 500ms
const HISTORY_TIMEOUT: number | null = null // 默认不超时，直到 ComfyUI 返回结果或任务被取消
/** First retry delay after a transient history poll failure; doubles up to the max. */
export const HISTORY_RETRY_INITIAL_DELAY_MS = 500
export const HISTORY_RETRY_MAX_DELAY_MS = 8_000
/** Give up after this long without one successful poll. Reset by any successful poll. */
export const HISTORY_FAILURE_BUDGET_MS = 90_000
/**
 * Polls on which the restart guard may retry a failed /queue lookup after an outage while
 * /history answers. After that the wait keeps polling history without the guard.
 */
export const RESTART_CHECK_MAX_ATTEMPTS = 5
/**
 * Longest a backoff sleep runs before shouldCancel is checked again. Equal to the poll
 * interval, so a normal poll costs no extra shouldCancel calls (it may look a task up).
 */
const CANCEL_CHECK_INTERVAL_MS = HISTORY_POLL_MS

// Wrapper for ComfyHttpCli
// 定义这个类型的目的是用我们内部的 Queue 逻辑接管 ComfyHttpCli 的请求
export type ComfyCliWrapper = {
  history: (promptId: string, signal?: AbortSignal) => Promise<ComfyHistoryResp>
  view: (meta: FileItem) => Promise<Uint8Array>
  /**
   * Optional ComfyUI /queue lookup. When present, waitPromptId retries transient poll
   * failures and uses it after a recovered outage to confirm that ComfyUI still knows the
   * prompt (it may have restarted). Without it the first failed poll rejects, as before:
   * a restarted ComfyUI answers {} for the prompt forever, so a retry could never end.
   */
  getQueue?: (signal?: AbortSignal) => Promise<ComfyQueueResp>
}

/** No successful history poll within HISTORY_FAILURE_BUDGET_MS. Never reads as a cancellation. */
export class ComfyLostContactError extends Error {
  constructor(
    readonly promptId: string,
    readonly failingForMs: number,
    readonly cause: unknown
  ) {
    super(
      `Lost contact with ComfyUI while waiting for prompt ${promptId}: ` +
        `no successful history poll for ${Math.round(failingForMs / 1000)} s.`
    )
    this.name = 'ComfyLostContactError'
  }
}

/** ComfyUI answers again but has neither queued nor finished the prompt. */
export class ComfyPromptVanishedError extends Error {
  constructor(readonly promptId: string) {
    super(`ComfyUI no longer has this task (it may have restarted). Prompt: ${promptId}`)
    this.name = 'ComfyPromptVanishedError'
  }
}

const readFinishedHistory = (
  history: ComfyHistoryResp | null | undefined,
  promptId: string
): ComfyHistory | null => {
  const entry = history?.[promptId]
  return entry && entry.outputs ? entry : null
}

const isPromptQueued = (queue: ComfyQueueResp | null | undefined, promptId: string): boolean =>
  [...(queue?.queue_running ?? []), ...(queue?.queue_pending ?? [])].some(
    (item) => Array.isArray(item) && item[1] === promptId
  )

const throwIfCancelled = (
  promptId: string,
  shouldCancel: (() => boolean) | undefined,
  signal: AbortSignal | undefined
): void => {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException(`Task ${promptId} was cancelled`, 'AbortError')
  }
  // 检查是否应该取消
  if (shouldCancel && shouldCancel()) {
    throw new Error(`Task ${promptId} was cancelled`)
  }
}

const sleepUnlessAborted = (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  if (!signal) return sleep(ms)
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve()
    signal.addEventListener('abort', onAbort, { once: true })
    void sleep(ms).then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

/**
 * Sleep that wakes at once when the signal aborts and checks shouldCancel between slices.
 * The caller checks shouldCancel again before its next poll.
 */
const pauseUnlessCancelled = async (
  ms: number,
  promptId: string,
  shouldCancel: (() => boolean) | undefined,
  signal: AbortSignal | undefined
): Promise<void> => {
  let remaining = ms
  while (remaining > 0) {
    const slice = Math.min(remaining, CANCEL_CHECK_INTERVAL_MS)
    await sleepUnlessAborted(slice, signal)
    remaining -= slice
    throwIfCancelled(promptId, remaining > 0 ? shouldCancel : undefined, signal)
  }
}

// 等待 ComfyUI 生成 prompt_id 的执行
// 长执行，注意阻塞
// When the wrapper has getQueue, transient poll failures (network errors, request timeouts,
// 502/503/504, 408/429) are retried with exponential backoff; the wait fails only after
// HISTORY_FAILURE_BUDGET_MS without a successful poll. Without getQueue the first failed
// poll rejects. There is still no overall deadline unless `timeout` is given.
export async function waitPromptId(
  httpCli: ComfyCliWrapper,
  promptId: string,
  timeout: number | null = HISTORY_TIMEOUT,
  poll: number = HISTORY_POLL_MS,
  shouldCancel?: () => boolean,
  signal?: AbortSignal
): Promise<ComfyHistory> {
  const startTime = Date.now()
  const hasTimeout = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
  let failingSince: number | null = null
  let retryDelay = HISTORY_RETRY_INITIAL_DELAY_MS
  let restartCheckPending = false
  let restartCheckFailures = 0

  // One poll: the history read and, after a recovered outage, the restart guard.
  const pollOnce = async (): Promise<ComfyHistory | null> => {
    const finished = readFinishedHistory(await httpCli.history(promptId, signal), promptId)
    if (finished) return finished
    if (restartCheckPending && httpCli.getQueue) {
      let queue: ComfyQueueResp
      try {
        queue = await httpCli.getQueue(signal)
      } catch (error) {
        if (signal?.aborted) throw error
        // History answered, so this poll still counts as contact with ComfyUI. Retry the
        // guard on the next few polls; a server that does not list its queue, or whose
        // /queue keeps failing, is polled through history without the guard.
        restartCheckFailures += 1
        if (
          !isTransientComfyPollError(error) ||
          restartCheckFailures >= RESTART_CHECK_MAX_ATTEMPTS
        ) {
          restartCheckPending = false
        }
        return null
      }
      if (!isPromptQueued(queue, promptId)) {
        // The prompt may have finished between the two reads.
        const confirmed = readFinishedHistory(await httpCli.history(promptId, signal), promptId)
        if (confirmed) return confirmed
        throw new ComfyPromptVanishedError(promptId)
      }
    }
    restartCheckPending = false
    return null
  }

  while (!hasTimeout || Date.now() - startTime < timeout) {
    throwIfCancelled(promptId, shouldCancel, signal)

    const attemptStartedAt = Date.now()
    let finished: ComfyHistory | null
    try {
      finished = await pollOnce()
    } catch (error) {
      throwIfCancelled(promptId, shouldCancel, signal)
      // A retry needs the restart guard (see ComfyCliWrapper.getQueue).
      if (!httpCli.getQueue || !isTransientComfyPollError(error)) {
        throw error
      }
      failingSince ??= attemptStartedAt
      restartCheckPending = true
      restartCheckFailures = 0
      const failingForMs = Date.now() - failingSince
      if (failingForMs >= HISTORY_FAILURE_BUDGET_MS) {
        throw new ComfyLostContactError(promptId, failingForMs, error)
      }
      await pauseUnlessCancelled(retryDelay, promptId, shouldCancel, signal)
      retryDelay = Math.min(retryDelay * 2, HISTORY_RETRY_MAX_DELAY_MS)
      continue
    }

    if (finished) {
      return finished
    }
    failingSince = null
    retryDelay = HISTORY_RETRY_INITIAL_DELAY_MS
    await pauseUnlessCancelled(poll, promptId, shouldCancel, signal)
  }
  // 超时不是 ComfyUI 内置，这里伪造一个
  return {
    prompt: [0, promptId, {}, { client_id: '' }, []],
    outputs: {},
    status: {
      status_str: 'error',
      completed: false,
      messages: [
        [
          'execution_error',
          {
            prompt_id: promptId,
            timestamp: Date.now(),
            node_id: '',
            node_type: '',
            executed: [],
            exception_message: `waitPromptId timeout after ${timeout}ms`,
            exception_type: 'TimeoutError',
            traceback: [],
            current_inputs: {},
            current_outputs: []
          }
        ]
      ]
    }
  }
}
