import type { TFunction } from 'i18next'
import { newAbortHandler } from '@shared/api/apiUtils/abortHandler'
import type { ServerStreaming } from '@shared/api/apiUtils/streaming'
import type { GetHistoryResp, WaitPromptIdResp } from '@shared/api/svcComfy'
import type { ComfyHistory } from '@shared/comfy/types'
import type { ResultItem } from '@shared/qApp/resultTypes'

type QAppPromptResultClient = {
  getHistory: (req: { prompt_id: string }) => Promise<GetHistoryResp>
  waitPromptId: (
    req: { prompt_id: string },
    resp: ServerStreaming<WaitPromptIdResp>
  ) => Promise<void>
}

const readAbortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('The prompt result wait was aborted', 'AbortError')

/**
 * Resolves with the prompt's history: the stored one when the prompt already ended, otherwise the
 * one svcComfy.waitPromptId reports once it ends. Aborting `signal` rejects with the signal's
 * reason and aborts the waitPromptId stream, which ends main's poll for the prompt. Without a
 * signal the wait lasts until the prompt ends.
 */
export const waitForQAppPromptResult = async (
  client: QAppPromptResultClient,
  promptId: string,
  signal?: AbortSignal
): Promise<ComfyHistory> => {
  const existingHistory = await client.getHistory({ prompt_id: promptId })
  // Aborted while the history was read: no poll is started in main.
  if (signal?.aborted) throw readAbortReason(signal)
  if (existingHistory[promptId]) {
    return existingHistory[promptId]
  }

  return new Promise<ComfyHistory>((resolve, reject) => {
    let detachAbort = () => {}
    const settle = (finish: () => void) => {
      detachAbort()
      finish()
    }
    const resp: ServerStreaming<WaitPromptIdResp> = {
      onData: (data) => {
        if (data[promptId]) {
          settle(() => resolve(data[promptId]))
          return
        }

        settle(() => reject(new Error(`Missing prompt history for ${promptId}`)))
      }
    }

    if (signal) {
      const [abortSender, abortReceiver] = newAbortHandler()
      resp.abortReceiver = abortReceiver
      const onAbort = () => {
        reject(readAbortReason(signal))
        abortSender.abort()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      detachAbort = () => signal.removeEventListener('abort', onAbort)
    }

    client.waitPromptId({ prompt_id: promptId }, resp).catch((error: unknown) => {
      settle(() => reject(error))
    })
  })
}

// Main ends the wait for a task cancelled from the queue with this message (ComfyUI uses it for
// interrupts too), and for an internal 'task-' id it no longer knows (the app restarted while the
// task ran) with an 'execution_error' of this exception type.
const INTERRUPTED_MESSAGE_TYPE = 'execution_interrupted'
const TASK_NOT_FOUND_EXCEPTION_TYPE = 'TaskNotFound'

export type QAppPromptErrorKind = 'cancelled' | 'task_not_found' | 'failed'

export const classifyQAppPromptError = (status: ComfyHistory['status']): QAppPromptErrorKind => {
  // Compared through a string so this compiles whether or not the shared message union lists
  // 'execution_interrupted' yet.
  if (status.messages.some((message) => (message[0] as string) === INTERRUPTED_MESSAGE_TYPE)) {
    return 'cancelled'
  }

  const taskNotFound = status.messages.some(
    (message) =>
      message[0] === 'execution_error' &&
      message[1].exception_type === TASK_NOT_FOUND_EXCEPTION_TYPE
  )
  return taskNotFound ? 'task_not_found' : 'failed'
}

export type QAppPromptErrorHandlers = {
  clearPendingRun: () => void
  setErrorPromptStatus: (promptId: string, status: ComfyHistory['status']) => void
  notifyError: (message: string) => void
  notifyInfo: (message: string) => void
  formatError: (raw: unknown) => string
  t: TFunction
}

/**
 * Ends a run whose history has status 'error'. Every outcome clears the pending run. A cancel is
 * not a failure: it shows a neutral notice and is not recorded as an error result. A task main no
 * longer knows is dropped quietly, so a stale run does not raise an error toast at every launch.
 * Anything else is recorded and reported as an error. The caller resets isRunning.
 */
export const handleQAppPromptErrorResult = (
  promptId: string,
  status: ComfyHistory['status'],
  handlers: QAppPromptErrorHandlers
): QAppPromptErrorKind => {
  const kind = classifyQAppPromptError(status)
  handlers.clearPendingRun()

  if (kind === 'cancelled') {
    handlers.notifyInfo(handlers.t('quickapp.generate.cancelled'))
    return kind
  }

  if (kind === 'task_not_found') {
    return kind
  }

  handlers.setErrorPromptStatus(promptId, status)
  const prefix = handlers.t('quickapp.generate.error')
  for (const message of status.messages) {
    if (message[0] === 'prompt_error') {
      handlers.notifyError(`${prefix}: ${handlers.formatError(message[1].error.message)}`)
    }

    if (message[0] === 'execution_error') {
      handlers.notifyError(`${prefix}: ${handlers.formatError(message[1].exception_message)}`)
    }
  }
  return kind
}

/** Lists the generated images and videos, for example "2 image(s), 1 video(s)"; '' when none. */
export const summarizeQAppGeneratedResults = (resultItems: ResultItem[], t: TFunction): string => {
  let imageCount = 0
  let videoCount = 0

  for (const item of resultItems) {
    if (item.type === 'image') imageCount += 1
    if (item.type === 'video') videoCount += 1
  }

  const parts: string[] = []
  if (imageCount > 0) parts.push(t('qapp.run.result_images', { count: imageCount }))
  if (videoCount > 0) parts.push(t('qapp.run.result_videos', { count: videoCount }))
  return parts.join(t('qapp.run.result_separator'))
}
