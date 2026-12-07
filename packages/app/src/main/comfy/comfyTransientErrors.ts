import { isComfyPostError } from './error'

/**
 * A non-OK ComfyUI HTTP response. The message is exactly the historic
 * `HTTP error! status: N` text (callers and regexes rely on it) and the name
 * stays `Error`; only the typed `status` is new.
 */
export class ComfyHttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP error! status: ${status}`)
  }
}

const COMFY_HTTP_STATUS_MESSAGE_PATTERN = /http error!? status:\s*(\d{3})/iu
const COMFY_ENDPOINT_FAILURE_PATTERN =
  /(?:fetch failed|network|econn|etimedout|socket|timed? ?out|http(?: error)?!?(?: status)?\s*[:=]?\s*(?:404|408|425|429|5\d\d))/iu
const COMFY_NETWORK_FAILURE_PATTERN =
  /(?:fetch failed|network|econn|etimedout|socket|timed? ?out)/iu
const TRANSIENT_POLL_STATUSES = new Set([408, 429, 502, 503, 504])

/**
 * Whether an endpoint failure may be worth trying on another ComfyUI instance
 * (before a prompt is admitted) or may hide an admitted /prompt POST.
 * Shared by the task queue and the renderer-facing ComfyUI service.
 */
export const isRetryableComfyEndpointError = (error: unknown): boolean => {
  if (isComfyPostError(error)) {
    return (
      error.status === 404 ||
      error.status === 408 ||
      error.status === 425 ||
      error.status === 429 ||
      error.status >= 500
    )
  }
  if (error instanceof TypeError) return true
  if (!(error instanceof Error)) return false
  return COMFY_ENDPOINT_FAILURE_PATTERN.test(error.message)
}

const readComfyHttpStatus = (error: unknown): number | null => {
  if (error instanceof ComfyHttpStatusError) return error.status
  if (isComfyPostError(error)) return error.status
  if (!(error instanceof Error)) return null
  const match = COMFY_HTTP_STATUS_MESSAGE_PATTERN.exec(error.message)
  return match ? Number(match[1]) : null
}

/**
 * Whether one failed history/queue poll is worth retrying while a prompt runs:
 * network failures, request timeouts and gateway/overload statuses. A user
 * cancel (AbortError), a 404 and other 4xx/5xx answers fail fast.
 */
export const isTransientComfyPollError = (error: unknown): boolean => {
  const name =
    typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined
  if (name === 'AbortError') return false
  if (name === 'TimeoutError') return true
  const status = readComfyHttpStatus(error)
  if (status !== null) return TRANSIENT_POLL_STATUSES.has(status)
  if (error instanceof TypeError) return true
  if (!(error instanceof Error)) return false
  return COMFY_NETWORK_FAILURE_PATTERN.test(error.message)
}
