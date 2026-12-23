import i18next from 'i18next'
import { normalizeModelRetryStatus, type LLMRetryStatus } from '@shared/llm/modelCapacityRetry'
import type { Config, CustomSkill, LLMAPIProfile, LLMOpenAIApiMode } from '@shared/config/config'
import type {
  LLMChatSkillRuntime,
  LLMChatStreamResp,
  LLMTeamMember,
  LLMExternalAgentStreamReq,
  LLMToolStatus,
  OCRResult
} from '@shared/api/svcLLMProxy'
import { newAbortHandler } from '@shared/api/apiUtils/abortHandler'
import { readAgentToolFailurePayload } from '@shared/api/agentThreadToolFailure'
import { getServiceErrorMessage } from '@shared/api/apiUtils/serviceValidation'
import type { AgentRouteLike } from '@shared/agent'
import {
  isOpenAIFileSearchAttachment,
  normalizeOpenAIBaseUrl,
  resolveProfileDeployment,
  resolveProfileProvider,
  resolveChatProfileCapabilities,
  selectProviderAttachmentTransport,
  type LLMImageHistoryPolicy,
  type LLMReasoningEffort,
  resolveProfileModelUse,
  type OpenAIImageGenerationOptions,
  type ImageRequestContract
} from '@shared/llm'
import type {
  ChatAttachment,
  ChatMessage
} from '../QuickAppPage/QAppExecutePanel/qAppExecuteInputs/api/LLM'
import {
  augmentMessageContentWithFileAttachments,
  expandReportBundleAttachments,
  previewAugmentedMessageContentWithoutReads
} from './chatAttachmentPromptUtils'
import {
  assertRequestImageBytesWithinBudget,
  type ChatRequestImageByteBudgetRoute
} from './chatRequestImageBudget'
import { supportsGeneralChat } from '@shared/llm/generalChatProfile'
import { generateUUID, getBaseProfileId } from './chatPageShared'
import {
  buildRemoteLlmServerErrorMessage,
  buildRemoteLlmServerHeaders,
  getRemoteLlmServerAccessToken,
  getRemoteLlmServerOrigin
} from '@renderer/utils/llmProfileUtils'
import { normalizeLocalMediaUrl } from './chatPageShared'
import { assertExplicitUserImageCount } from './chatExplicitImageCount'
import { downscaleHistoryImagesForRequest } from './chatManagedMediaAttachments'
import {
  assertNoUnverifiedPrimaryReports,
  hasWellFormedReportBundleBinding,
  isPrimaryReportFileDescriptor,
  UNVERIFIED_REPORT_BUNDLE_MESSAGE
} from '@shared/llm/unverifiedReport'
import { REPORT_BUNDLE_VERIFY_MAX_ITEMS } from '@shared/reportBundle'
import type { ReportBundlesSvc, VerifyReportBundlesResp } from '@shared/api/svcReportBundles'
import { api } from '@renderer/utils/windowUtils'
import { noteReportBundleVerifyResults } from './reportBundleRefusals'
import type { ManagedMediaSvc } from '@shared/api/svcManagedMedia'
import { normalizeMediaReference } from '@shared/mediaReference'
import {
  applySkillOutputModeContract,
  resolveSkillOutputImageGenerationOptions
} from './chatSkillOutputMode'
import {
  DEFAULT_LLM_IMAGE_HISTORY_POLICY,
  selectMessagesForImageHistoryPolicy
} from '@shared/llm/imageHistory'
import {
  isOpencodeZenUrl,
  isRunnableProfile,
  usesOpenAIResponsesImagePolicy
} from '@shared/llm/utils'
import {
  DEFAULT_OPENAI_RESPONSES_IMAGE_POLICY,
  shouldUseOpenAIImageGeneration
} from '@shared/llm/openaiResponses'
import {
  MAX_LLM_CHUNKED_BINARY_BYTES,
  MAX_LLM_REQUEST_IMAGE_SOURCE_BYTES
} from '@shared/llm/chatAttachmentTransportLimits'
import { readBoundedLocalChatImageBlob } from './boundedLocalChatImageReader'
import {
  failedChatSendStage,
  summarizeChatSendStage,
  type ChatSendStage,
  type ChatSendStageBreadcrumb
} from '@shared/utils/chatSendStageBreadcrumb'
import {
  projectImageToolArgs,
  projectImageToolId,
  summarizeCompletedImageToolReceipt
} from '@shared/llm/imageToolReceipt'
import type { ThreadImageHistoryEntry } from '@shared/llm/imageHistory'
import {
  resolveRemoteChatServer,
  serializeRemoteChatStreamDestination
} from '@shared/llm/remoteChatDestination'
export { resolveChatPageRequestExecutionImagePolicy } from './imageRequestPolicy'

type ChatRequestPayload = {
  messages: Array<{
    role: ChatMessage['role']
    content: string
    attachments?: ChatAttachment[]
    toolHistory?: ChatMessage['toolHistory']
  }>
  route?: AgentRouteLike
  profileId?: string
  /** Main-issued configuration identity; local IPC only, never provider-facing. */
  expectedProfileRevision?: string
  stream?: boolean
  systemPrompt?: string
  reasoningEffort?: LLMReasoningEffort
  maxOutputTokens?: number
  imageGenerationOptions?: OpenAIImageGenerationOptions
  imageRequest?: ImageRequestContract
  imageHistoryPolicy?: LLMImageHistoryPolicy
  threadImageHistory?: (ThreadImageHistoryEntry | null)[]
  threadImageReview?: 'last-output'
  apiMode?: LLMOpenAIApiMode
  skillRuntime?: LLMChatSkillRuntime
  assistantPreset?: 'general'
  teamMember?: LLMTeamMember
  teamMessageHop?: 1 | 2
  teamMessageDelivery?: { id: string; lease: string }
  threadEvent?: { id: string; lease: string }
  goalProgressToken?: string
  sessionUrl?: string
  conversationId?: string
  isEdit?: boolean
  kohakuTerrarium?: { userKeys: (string | null)[] }
}

type OpenAIRequestMode = Exclude<LLMOpenAIApiMode, 'auto'>
type RemoteOpenAIModeMap = Record<'default' | LLMOpenAIApiMode, OpenAIRequestMode>

type RemoteRequestProfile = Pick<
  LLMAPIProfile,
  | 'id'
  | 'model_name'
  | 'base_url'
  | 'provider'
  | 'model_use'
  | 'api_mode'
  | 'call_type'
  | 'auth_mode'
  | 'deployment'
  | 'attachment_transports'
  | 'preferred_attachment_transport'
  | 'max_input_images'
  | 'maxInputImages'
  | 'max_images'
  | 'supports_session_continuation'
  | 'supportsSessionContinuation'
  | 'maxImages'
  | 'is_ocr_model'
  | 'is_vision_model'
> & { openai_api_modes?: RemoteOpenAIModeMap }

type RequestChatCompletionInput = {
  assistantPreset?: 'general'
  /** Runs this turn in KohakuTerrarium; local MAIN only, never remote or external-agent. */
  kohakuTerrarium?: { userKeys: (string | null)[] }
  teamMember?: LLMTeamMember
  teamMessageHop?: 1 | 2
  /** The claim of the member message this request delivers; sent to the local MAIN only, beside teamMessageHop. */
  teamMessageDelivery?: { id: string; lease: string }
  /** The claim of the thread event this turn runs; sent to the local MAIN only (agentThreadInbox.ts). */
  threadEvent?: { id: string; lease: string }
  /** In-memory host callbacks only; never serialized into IPC or model input. */
  beforeLocalDispatch?: () => void | Promise<void>
  onLocalDispatch?: () => void
  goalProgressToken?: string
  expectedProfileRevision?: string
  config: Config
  messages: ChatMessage[]
  // Discovery metadata from the selected remote destination; never serialized.
  remoteProfile?: RemoteRequestProfile | null
  route?: AgentRouteLike
  storageScope?: string
  profileId?: string | null
  stream?: boolean
  systemPrompt?: string
  reasoningEffort?: LLMReasoningEffort
  maxOutputTokens?: number
  imageGenerationOptions?: OpenAIImageGenerationOptions
  imageRequest?: ImageRequestContract
  imageHistoryPolicy?: LLMImageHistoryPolicy
  threadImageHistory?: (ThreadImageHistoryEntry | null)[]
  threadImageReview?: 'last-output'
  apiMode?: LLMOpenAIApiMode
  skillRuntime?: LLMChatSkillRuntime
  externalAgentSkill?: CustomSkill | null
  sessionUrl?: string
  conversationId?: string
  isEdit?: boolean
  signal?: AbortSignal
}

const KT_PLAIN_REQUEST_ERROR = 'KohakuTerrarium requires one plain local request.'

/** A KohakuTerrarium turn is exactly one plain local chatStream; anything else must never reach IPC. */
const assertPlainKtRequest = (input: RequestChatCompletionInput): void => {
  if (input.kohakuTerrarium === undefined) return
  if (
    input.config.use_remote_llm ||
    input.externalAgentSkill ||
    input.skillRuntime ||
    input.teamMember ||
    input.teamMessageHop ||
    input.threadEvent ||
    input.goalProgressToken ||
    input.sessionUrl ||
    input.isEdit
  ) {
    throw new Error(KT_PLAIN_REQUEST_ERROR)
  }
}

export type RequestChatTokenUsage = {
  promptTokens?: number
  inputTextTokens?: number
  inputImageTokens?: number
  completionTokens?: number
  totalTokens?: number
}

type RequestChatCompletionResult = {
  content: string
  reasoningContent?: string
  sessionUrl?: string
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  finishReason?: LLMChatStreamResp['finishReason']
  metadata?: Record<string, unknown>
  usage?: RequestChatTokenUsage
  contextUsage?: RequestChatTokenUsage
}

export type RequestChatCompletionStreamEvent =
  | { type: 'text-delta'; delta: string; reasoningDelta?: string }
  | { type: 'attachment'; attachment: ChatAttachment }
  | { type: 'session'; sessionUrl: string }
  | { type: 'tool-status'; toolStatus: LLMToolStatus; toolHistory?: unknown }
  | { type: 'retry'; retry: LLMRetryStatus }
  | { type: 'done' }
  | { type: 'error'; error: string }

type RequestChatCompletionStreamInput = RequestChatCompletionInput & {
  /** Only sent over the chat stream IPC, not a wire or provider parameter. */
  expectedStreamDestination?: string
  onEvent: (event: RequestChatCompletionStreamEvent) => void
}

type RendererStreamResponse = {
  abortReceiver: ReturnType<typeof newAbortHandler>[1]
  onData: (chunk: LLMChatStreamResp) => void
}

const normalizeLLMToolStatus = (value: unknown): LLMToolStatus | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const runId = typeof record.runId === 'string' ? record.runId.trim() : ''
  const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId.trim() : ''
  const toolName = typeof record.toolName === 'string' ? record.toolName.trim() : ''
  const status = record.status
  if (
    !runId ||
    !toolCallId ||
    !toolName ||
    (status !== 'running' &&
      status !== 'completed' &&
      status !== 'failed' &&
      status !== 'cancelled')
  ) {
    return undefined
  }
  return { runId, toolCallId, toolName, status }
}

const invalidToolStatusEventError = (): Error =>
  new Error('The chat stream contained an invalid tool-status event.')

type RendererStreamInvoker = (request: unknown, response: RendererStreamResponse) => Promise<void>

export type RequestChatCompletionStreamResult = {
  result: RequestChatCompletionResult
  response: string
}

const createAbortError = (message: string): Error => {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

const createLocalTimeoutError = (message: string): Error => {
  const error = new Error(message)
  error.name = 'TimeoutError'
  return error
}

const createRemoteDeadlineError = (): Error =>
  createLocalTimeoutError('Remote chat request timed out locally after 15 minutes.')

const IPC_STREAM_IDLE_TIMEOUT_MS = 15 * 60 * 1000

const resolveAbortReason = (reason: unknown): Error => {
  // DOMException and errors from another window need not pass this realm's instanceof Error.
  const tag = Object.prototype.toString.call(reason)
  if (reason instanceof Error || tag === '[object Error]' || tag === '[object DOMException]') {
    return reason as Error
  }
  return createAbortError(typeof reason === 'string' ? reason : 'The request was aborted.')
}

const throwIfAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return
  throw resolveAbortReason(signal.reason)
}

const awaitWithAbort = async <T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void
): Promise<T> => {
  if (!signal) return promise

  let rejectAbort!: (reason: unknown) => void
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  const handleAbort = (): void => {
    rejectAbort(resolveAbortReason(signal.reason))
    onAbort?.()
  }

  signal.addEventListener('abort', handleAbort, { once: true })
  if (signal.aborted) handleAbort()

  try {
    return await Promise.race([abortPromise, promise])
  } finally {
    signal.removeEventListener('abort', handleAbort)
    void promise.catch(() => undefined)
  }
}

const RESPONSES_SCOPE_ERROR_FRAGMENT = 'Missing scopes: api.responses.write'
const RESPONSES_SCOPE_ERROR_MESSAGE =
  'The current OpenAI account is missing the required Responses permission (`api.responses.write`). Check the configured account or workspace, then try again.'

const REMOTE_STALE_CONTINUATION_CODES = new Set([
  'conversation_expired',
  'conversation_not_found',
  'continuation_expired',
  'continuation_not_found',
  'continuation_stale',
  'invalid_continuation',
  'invalid_session',
  'previous_response_not_found',
  'session_expired',
  'session_not_found',
  'stale_session'
])

const normalizeRemoteErrorCode = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase().replace(/[ -]+/g, '_')
  return normalized || undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const parseRemoteErrorRecords = (value: unknown): Record<string, unknown>[] => {
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!isRecord(parsed)) return []
    const records: Record<string, unknown>[] = [parsed]
    for (const key of ['error', 'details', 'cause']) {
      const nested = parsed[key]
      if (isRecord(nested)) records.push(nested)
      else if (typeof nested === 'string' && nested.trim()) records.push({ message: nested })
    }
    return records
  } catch {
    return []
  }
}

export const isInvalidSessionContinuationError = (
  error: unknown,
  hasSessionUrl = false
): boolean => {
  if (!hasSessionUrl) return false

  const status = error instanceof Error ? (error as Error & { status?: unknown }).status : undefined
  if (typeof status !== 'number' || ![404, 405, 410].includes(status)) return false

  const body = error instanceof Error ? (error as Error & { body?: unknown }).body : undefined
  for (const record of parseRemoteErrorRecords(body)) {
    const code = normalizeRemoteErrorCode(record.code)
    const type = normalizeRemoteErrorCode(record.type)
    if ([code, type].some((value) => value && REMOTE_STALE_CONTINUATION_CODES.has(value))) {
      return true
    }
  }

  return false
}

type LocalChatRequestError = Error & {
  code?: string
  status?: number
  body?: string
  partialContent?: string
  finishReason?: LLMChatStreamResp['finishReason']
  metadata?: Record<string, unknown>
  partialResult?: RequestChatCompletionResult
}

const createLocalChatRequestError = (
  message: string,
  status?: unknown,
  body?: unknown
): LocalChatRequestError => {
  const error = new Error(message) as LocalChatRequestError
  if (typeof status === 'number') error.status = status
  if (typeof body === 'string') error.body = body
  return error
}

const normalizeLocalChatRequestError = (value: unknown): LocalChatRequestError => {
  if (value instanceof Error) return value as LocalChatRequestError

  // IPC streaming errors cross the context bridge as plain service-error records.
  const record = isRecord(value) ? value : undefined
  const error = createLocalChatRequestError(
    getServiceErrorMessage(value, 'The chat request failed.'),
    record?.status ?? record?.statusCode,
    record?.body
  )
  if (typeof record?.code === 'string') error.code = record.code
  if (typeof record?.name === 'string' && record.name.trim()) error.name = record.name
  const receipt = readAgentToolFailurePayload(
    record ? Object.getOwnPropertyDescriptor(record, 'payload')?.value : undefined
  )
  if (receipt) {
    const metadata =
      'receiptOmitted' in receipt
        ? { toolReceiptOmitted: true }
        : { toolHistory: receipt.toolHistory, toolResult: receipt.toolResult }
    error.finishReason = 'error'
    error.metadata = metadata
    error.partialResult = { content: '', finishReason: 'error', metadata }
  }
  return error
}

const mergeStreamMetadata = (
  current: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  if (current === undefined) return next
  if (next === undefined) return current
  return { ...current, ...next }
}

const attachStreamPartialToError = (
  error: unknown,
  partialContent: string,
  finishReason?: LLMChatStreamResp['finishReason'],
  metadata?: Record<string, unknown>
): LocalChatRequestError => {
  const diagnostic = normalizeLocalChatRequestError(error)
  diagnostic.partialContent = partialContent
  if (finishReason !== undefined) diagnostic.finishReason = finishReason
  if (metadata !== undefined) diagnostic.metadata = metadata
  diagnostic.partialResult = {
    content: partialContent,
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  }
  return diagnostic
}

const INCOMPLETE_CHAT_STREAM_MESSAGE =
  'incomplete-stream: the IPC stream ended before a terminal done event.'

export const isIncompleteChatStreamError = (error: unknown): boolean =>
  error instanceof Error &&
  ((error as LocalChatRequestError).code === 'INCOMPLETE_CHAT_STREAM' ||
    error.message === INCOMPLETE_CHAT_STREAM_MESSAGE ||
    error.message === 'incomplete-stream: External Agent stream ended without a terminal event.')

const createIncompleteStreamError = (
  partialContent: string,
  finishReason?: LLMChatStreamResp['finishReason'],
  metadata?: Record<string, unknown>
): LocalChatRequestError =>
  attachStreamPartialToError(
    Object.assign(createLocalChatRequestError(INCOMPLETE_CHAT_STREAM_MESSAGE), {
      code: 'INCOMPLETE_CHAT_STREAM'
    }),
    partialContent,
    finishReason,
    metadata
  ) as LocalChatRequestError

const mapLocalChatRequestErrorMessage = (message: string): string => {
  const normalized = message.trim()
  if (/\b401\b/.test(normalized) && normalized.includes(RESPONSES_SCOPE_ERROR_FRAGMENT)) {
    return RESPONSES_SCOPE_ERROR_MESSAGE
  }

  return normalized
}

const responseToBlob = async (response: Response, signal?: AbortSignal): Promise<Blob> => {
  throwIfAborted(signal)
  if (typeof response.blob === 'function') return awaitWithAbort(response.blob(), signal)
  if (typeof response.arrayBuffer === 'function') {
    const bytes = await awaitWithAbort(response.arrayBuffer(), signal)
    // A producer may ignore cancellation and settle late; do not allocate a Blob
    // after the caller has already stopped preparing this request.
    throwIfAborted(signal)
    return new Blob([bytes], {
      type: response.headers?.get?.('content-type') || 'application/octet-stream'
    })
  }
  throw new Error('Response body cannot be read as a blob')
}

const blobToDataUrl = (blob: Blob, signal?: AbortSignal): Promise<string> =>
  new Promise((resolve, reject) => {
    throwIfAborted(signal)
    const reader = new FileReader()
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
      reader.onload = null
      reader.onerror = null
      reader.onabort = null
    }
    const onAbort = (): void => {
      const reason = resolveAbortReason(signal?.reason)
      cleanup()
      try {
        if (reader.readyState === FileReader.LOADING) reader.abort()
      } catch {
        // The caller must settle even if a reader cannot be interrupted.
      }
      reject(reason)
    }
    reader.onload = () => {
      if (signal?.aborted) return onAbort()
      const result = String(reader.result || '')
      cleanup()
      resolve(result)
    }
    reader.onerror = () => {
      if (signal?.aborted) return onAbort()
      const error = reader.error || new Error('Failed to read blob as data URL')
      cleanup()
      reject(error)
    }
    reader.onabort = () => {
      cleanup()
      reject(createAbortError('Reading the image was aborted.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) return onAbort()
    try {
      reader.readAsDataURL(blob)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })

const isRequestDataImageUrl = (value: string): boolean =>
  /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(value.trim())

const isRequestDataFileUrl = (value: string): boolean => /^data:[^;,]+;base64,/i.test(value.trim())

const isPublicHttpsUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false
    }

    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return (
      hostname !== 'localhost' &&
      hostname !== '::1' &&
      !hostname.endsWith('.localhost') &&
      !hostname.endsWith('.local') &&
      !/^127\./.test(hostname) &&
      !/^10\./.test(hostname) &&
      !/^192\.168\./.test(hostname) &&
      !/^169\.254\./.test(hostname) &&
      !/^172\.(1[6-9]|2\d|3[01])\./.test(hostname) &&
      !/^fc/i.test(hostname) &&
      !/^fd/i.test(hostname) &&
      !/^fe[89ab]/i.test(hostname)
    )
  } catch {
    return false
  }
}

const normalizeImageAttachmentForRequest = async (
  attachment: ChatAttachment,
  options: {
    allowRequestDataUrl?: boolean
    allowAccessibleUrl?: boolean
    preserveRemoteUrl?: boolean
    signal?: AbortSignal
  }
): Promise<ChatAttachment> => {
  if (
    attachment.type !== 'image' ||
    !attachment.url ||
    isRequestDataImageUrl(attachment.url) ||
    (options.allowAccessibleUrl && isPublicHttpsUrl(attachment.url)) ||
    (options.preserveRemoteUrl && isPublicHttpsUrl(attachment.url))
  ) {
    return attachment
  }

  if (!options.allowRequestDataUrl) {
    throw new Error(
      `Unable to prepare image attachment "${attachment.fileName || 'image'}" for the model: request-data-url transport is not supported`
    )
  }

  try {
    throwIfAborted(options.signal)
    const url = normalizeLocalMediaUrl(attachment.url)
    const response = await awaitWithAbort(
      options.signal ? fetch(url, { signal: options.signal }) : fetch(url),
      options.signal
    )
    throwIfAborted(options.signal)
    if (!response.ok) {
      throw new Error(`Failed to load image attachment (${response.status})`)
    }

    // Every request image is read chunk by chunk from the response body under a
    // hard per-image cap. A response without a readable body (no body, or a body
    // without getReader) is refused by the reader before blob() or arrayBuffer()
    // could read it uncapped. A null body (HEAD, or an HTTP 204/205 from native
    // fetch) is refused here; an empty body stream (a 204 from a custom scheme
    // such as local-media) reads as zero bytes and main refuses the empty data URL.
    const blob = await readBoundedLocalChatImageBlob(response, {
      maxBytes: MAX_LLM_REQUEST_IMAGE_SOURCE_BYTES,
      ...(options.signal ? { signal: options.signal } : {})
    })
    throwIfAborted(options.signal)
    const dataUrl = await blobToDataUrl(blob, options.signal)
    throwIfAborted(options.signal)

    return {
      ...attachment,
      url: dataUrl,
      mimeType: attachment.mimeType || blob.type || 'image/png',
      sizeBytes:
        typeof attachment.sizeBytes === 'number' && Number.isFinite(attachment.sizeBytes)
          ? attachment.sizeBytes
          : blob.size
    }
  } catch (error) {
    throwIfAborted(options.signal)
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Unable to prepare image attachment "${attachment.fileName || 'image'}" for the model: ${reason}`
    )
  }
}

const normalizeFileAttachmentForRequest = async (
  attachment: ChatAttachment,
  options: { allowRequestDataUrl?: boolean; signal?: AbortSignal }
): Promise<ChatAttachment> => {
  if (
    attachment.type !== 'file' ||
    !attachment.url ||
    isRequestDataFileUrl(attachment.url) ||
    !normalizeLocalMediaUrl(attachment.url).startsWith('local-media://')
  ) {
    return attachment
  }

  if (!options.allowRequestDataUrl) {
    throw new Error(
      `Unable to prepare file attachment "${attachment.fileName || 'file'}" for the model: request-data-url transport is not supported`
    )
  }

  try {
    throwIfAborted(options.signal)
    const url = normalizeLocalMediaUrl(attachment.url)
    const response = await awaitWithAbort(
      options.signal ? fetch(url, { signal: options.signal }) : fetch(url),
      options.signal
    )
    throwIfAborted(options.signal)
    if (!response.ok) {
      throw new Error(`Failed to load file attachment (${response.status})`)
    }

    const blob = await responseToBlob(response, options.signal)
    throwIfAborted(options.signal)
    const dataUrl = await blobToDataUrl(blob, options.signal)
    throwIfAborted(options.signal)

    return {
      ...attachment,
      url: dataUrl,
      mimeType: attachment.mimeType || blob.type || 'application/octet-stream',
      sizeBytes:
        typeof attachment.sizeBytes === 'number' && Number.isFinite(attachment.sizeBytes)
          ? attachment.sizeBytes
          : blob.size
    }
  } catch (error) {
    throwIfAborted(options.signal)
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Unable to prepare file attachment "${attachment.fileName || 'file'}" for the model: ${reason}`
    )
  }
}

export const normalizeChatAttachmentsForRequest = async (
  attachments: ChatAttachment[] | undefined,
  options: {
    managedMediaService?: ManagedMediaSvc
    allowManagedRequestDataUrl?: boolean
    allowManagedChunkedBinary?: boolean
    managedChunkedBinaryMaxBytes?: number
    allowRequestDataUrl?: boolean
    allowAccessibleUrl?: boolean
    preserveRemoteUrl?: boolean
    imageHistoryPolicy?: LLMImageHistoryPolicy
    signal?: AbortSignal
  } = {}
): Promise<ChatAttachment[] | undefined> => {
  if (!attachments?.length) {
    return undefined
  }

  const normalized: ChatAttachment[] = []
  for (const attachment of [...attachments]) {
    throwIfAborted(options.signal)
    const result = await (async (): Promise<ChatAttachment> => {
      const media = normalizeMediaReference(attachment.media)
      if (media?.kind === 'managed') {
        if (
          options.allowManagedChunkedBinary &&
          typeof options.managedMediaService?.materializeForRequest === 'function'
        ) {
          const materialized = await awaitWithAbort(
            options.managedMediaService.materializeForRequest({
              reference: media,
              transport: 'chunked-binary-v1',
              ...(options.managedChunkedBinaryMaxBytes !== undefined
                ? { maxBytes: options.managedChunkedBinaryMaxBytes }
                : {})
            }),
            options.signal
          )
          if (materialized.transport !== 'chunked-binary-v1') {
            throw new Error('Managed media request transport returned an unexpected protocol')
          }
          const requestAttachment = { ...attachment }
          delete requestAttachment.media
          return {
            ...requestAttachment,
            binary: materialized,
            mimeType: materialized.reference.mimeType,
            sizeBytes: materialized.reference.sizeBytes
          }
        }
        if (
          !options.allowManagedRequestDataUrl ||
          typeof options.managedMediaService?.materializeForRequest !== 'function'
        ) {
          throw new Error(
            `Unable to prepare attachment "${attachment.fileName || 'attachment'}" for the model: no supported managed-media request transport`
          )
        }
        const materialized = await awaitWithAbort(
          options.managedMediaService.materializeForRequest({
            reference: media,
            transport: 'request-data-url'
          }),
          options.signal
        )
        if (materialized.transport !== 'request-data-url') {
          throw new Error('Managed media request transport returned an unexpected protocol')
        }
        const requestAttachment = { ...attachment }
        delete requestAttachment.media
        return {
          ...requestAttachment,
          url: materialized.dataUrl,
          mimeType: materialized.mimeType,
          sizeBytes: materialized.sizeBytes
        }
      }
      return attachment.type === 'image'
        ? normalizeImageAttachmentForRequest(attachment, options)
        : attachment.type === 'file'
          ? normalizeFileAttachmentForRequest(attachment, options)
          : attachment
    })()
    throwIfAborted(options.signal)
    normalized.push(result)
  }
  return normalized
}

type ReportInlineCapability = {
  maxInlineChars: number
  source: 'probe' | 'fallback'
}

type AttachmentBatchCapability = {
  maxAttachments: number
  source: 'probe' | 'fallback'
}

const CAPABILITY_PROBE_TIMEOUT_MS = 60_000

const createCapabilityProbeConversationId = (kind: 'report-inline' | 'attachment-batch'): string =>
  `capability-probe:${kind}:${generateUUID()}`

const createCapabilityProbeContext = (
  kind: 'report-inline' | 'attachment-batch',
  parentSignal?: AbortSignal
): {
  conversationId: string
  signal: AbortSignal
  dispose: () => void
} => {
  const controller = new AbortController()
  const abortFromParent = (): void => {
    controller.abort(resolveAbortReason(parentSignal?.reason))
  }
  if (parentSignal?.aborted) abortFromParent()
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  const timerId = window.setTimeout(() => {
    const timeout = createLocalTimeoutError(
      `Capability probe timed out after ${CAPABILITY_PROBE_TIMEOUT_MS / 1000} seconds.`
    )
    controller.abort(timeout)
  }, CAPABILITY_PROBE_TIMEOUT_MS)
  return {
    conversationId: createCapabilityProbeConversationId(kind),
    signal: controller.signal,
    dispose: () => {
      window.clearTimeout(timerId)
      parentSignal?.removeEventListener('abort', abortFromParent)
    }
  }
}

export type ResolveAttachmentBatchCapabilityInput = Pick<
  RequestChatCompletionInput,
  | 'config'
  | 'profileId'
  | 'remoteProfile'
  | 'apiMode'
  | 'systemPrompt'
  | 'externalAgentSkill'
  | 'signal'
>

const isOfficialOpenAIBaseUrl = (baseUrl: string | undefined): boolean => {
  const normalized = String(baseUrl || '').trim()
  if (!normalized) {
    return false
  }

  try {
    const parsed = new URL(normalizeOpenAIBaseUrl(normalized))
    return parsed.protocol === 'https:' && parsed.hostname === 'api.openai.com'
  } catch {
    return false
  }
}

const resolveRequestProfile = (
  config: Config,
  profileId?: string | null
): Config['llm_config']['api_profiles'][number] | undefined => {
  const baseProfileId = getBaseProfileId(profileId)
  if (!baseProfileId) {
    return undefined
  }

  // The remote destination owns its profile IDs. A same-name local profile is
  // not routing or capability evidence for it.
  if (config.use_remote_llm) return undefined
  return (config.llm_config.api_profiles || []).find((profile) => profile.id === baseProfileId)
}

const resolveSelectedRequestProfile = (
  input: Pick<RequestChatCompletionInput, 'config' | 'profileId' | 'remoteProfile'>
): RemoteRequestProfile | undefined => {
  if (input.config.use_remote_llm) {
    const profile = input.remoteProfile ?? undefined
    if (profile && input.profileId && profile.id !== input.profileId) {
      throw new Error('Remote profile metadata does not match the selected profile.')
    }
    return profile
  }
  return getBaseProfileId(input.profileId)
    ? resolveRequestProfile(input.config, input.profileId)
    : input.config.llm_config.api_profiles.find(isRunnableProfile)
}

const resolveRemoteOpenAIRequestMode = (
  profile: RemoteRequestProfile | undefined,
  apiMode?: LLMOpenAIApiMode
): OpenAIRequestMode | undefined => {
  if (
    !profile ||
    (profile.call_type && profile.call_type !== 'api') ||
    (profile.auth_mode && profile.auth_mode !== 'api_key') ||
    profile.openai_api_modes === undefined
  ) {
    return undefined
  }
  const modes = profile.openai_api_modes
  const validModes: OpenAIRequestMode[] = ['responses', 'chat-completions', 'images']
  const keys = ['default', 'auto', 'responses', 'chat-completions', 'images'] as const
  if (
    !modes ||
    typeof modes !== 'object' ||
    Array.isArray(modes) ||
    !keys.every((key) => Object.hasOwn(modes, key) && validModes.includes(modes[key]))
  ) {
    throw new Error('Remote image routing metadata is invalid. Refresh the remote profiles.')
  }
  return modes[apiMode || 'default']
}

const resolveRemoteApiModeForPayload = (
  profile: RemoteRequestProfile | undefined,
  requestedMode?: LLMOpenAIApiMode
): OpenAIRequestMode | undefined => {
  // An explicit non-auto override is part of the request contract. Keep it on
  // the wire; the remote service may use its published route map to dispatch
  // aliases (for example a Zen Responses route receiving an Images override).
  if (requestedMode && requestedMode !== 'auto') return requestedMode

  const advertisedMode = resolveRemoteOpenAIRequestMode(
    profile,
    requestedMode === 'auto' ? 'auto' : undefined
  )
  if (advertisedMode) return advertisedMode

  // Keep explicitly selected profile modes authoritative when discovery does not
  // provide a complete route map (notably legacy Images profiles).
  if (profile?.api_mode && profile.api_mode !== 'auto') return profile.api_mode

  // Older remote discovery records may omit openai_api_modes while still
  // exposing a usable base URL. Infer only the standard OpenAI route and never
  // from the colliding local profile.
  if (profile?.base_url?.trim() && resolveProfileProvider(profile) === 'openai') {
    return usesOpenAIResponsesImagePolicy(profile) ? 'responses' : 'chat-completions'
  }

  return undefined
}

const isGPTImageProfile = (
  profile: RemoteRequestProfile | undefined,
  apiMode?: LLMOpenAIApiMode
): boolean => {
  if (!profile) return false
  const effectiveApiMode = apiMode ?? profile.api_mode
  // An explicitly selected non-Images API always wins over model-name inference.
  if (effectiveApiMode === 'responses' || effectiveApiMode === 'chat-completions') return false
  const provider = resolveProfileProvider(profile)
  if (provider !== 'openai') return false
  return effectiveApiMode === 'images' || resolveProfileModelUse(profile) === 'image'
}

const supportsNativeOpenAIFileSearch = (profile: RemoteRequestProfile | undefined): boolean => {
  if (!profile) {
    return false
  }

  return (
    resolveProfileProvider(profile) === 'openai' &&
    resolveProfileDeployment(profile) === 'cloud' &&
    isOfficialOpenAIBaseUrl(profile.base_url)
  )
}

const supportsRemoteOpenAIResponsesStreaming = (
  input: Pick<
    RequestChatCompletionInput,
    'config' | 'profileId' | 'remoteProfile' | 'apiMode' | 'externalAgentSkill'
  >
): boolean => {
  if (!input.config.use_remote_llm || input.externalAgentSkill?.type === 'agent') return false
  const profile = resolveSelectedRequestProfile(input)
  if (!profile || resolveProfileProvider(profile) !== 'openai') return false
  // Prefer the published route map for stream eligibility. Legacy discovery
  // records may not include the map, so retain the standard OpenAI fallback.
  const mappedMode = resolveRemoteOpenAIRequestMode(profile, input.apiMode)
  if (mappedMode) return mappedMode === 'responses'

  // Without a route map, only standard API profiles may use the legacy
  // OpenAI inference fallback. Extension-owned routes must not inherit the
  // payload mode as evidence that their transport can stream.
  if (profile.call_type && profile.call_type !== 'api') return false
  if (profile.auth_mode && profile.auth_mode !== 'api_key') return false
  return resolveRemoteApiModeForPayload(profile, input.apiMode) === 'responses'
}

const hasExternalAgentStreamTransport = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.api?.svcLLMProxy?.externalAgentStream === 'function'

export const supportsStreamingChatCompletion = (
  input: Pick<
    RequestChatCompletionInput,
    'config' | 'profileId' | 'remoteProfile' | 'apiMode' | 'externalAgentSkill'
  >
): boolean =>
  input.externalAgentSkill?.type === 'agent'
    ? hasExternalAgentStreamTransport()
    : !input.config.use_remote_llm || supportsRemoteOpenAIResponsesStreaming(input)

const shouldSkipInlineAttachmentSummary = (
  profile: RemoteRequestProfile | undefined,
  attachment: ChatAttachment
): boolean => supportsNativeOpenAIFileSearch(profile) && isOpenAIFileSearchAttachment(attachment)

const normalizeAttachmentOcrResults = (
  attachments: ChatAttachment[] | undefined,
  fallbackOcrResult?: OCRResult
): ChatAttachment[] | undefined => {
  if (!attachments?.length) {
    return undefined
  }

  const fileAttachments = attachments.filter((attachment) => attachment.type === 'file')
  const singleFileAttachment = fileAttachments.length === 1 ? fileAttachments[0] : null

  return attachments.map((attachment) => {
    if (attachment.ocrResult || !fallbackOcrResult || attachment !== singleFileAttachment) {
      return attachment
    }

    return {
      ...attachment,
      ocrResult: fallbackOcrResult
    }
  })
}

// A chat POST may already have executed tools when the connection fails.
// Without a negotiated idempotency contract it must never be replayed automatically.
const MAX_REMOTE_RETRIES = 1
const REMOTE_REQUEST_TIMEOUT_MS = 15 * 60 * 1000
const RETRY_DELAY_MS = 2000
const REMOTE_CHAT_ENDPOINTS = ['/api/chat', '/api/bot/chat', '/api/bot/message', '/api/message']
const REMOTE_CHAT_FALLBACK_STATUSES = new Set([404, 405, 410])
const REPORT_INLINE_CAPABILITY_STORAGE_PREFIX = 'chat.reportInlineCapability.'
const REPORT_INLINE_CAPABILITY_PROBE =
  'Reply with one integer only. What is the largest pure-text character count you can reliably accept in one request right now? Digits only.'
const DEFAULT_REPORT_INLINE_CHARS = 12000
const MIN_REPORT_INLINE_CHARS = 3000
const MAX_REPORT_INLINE_CHARS = 60000
const ATTACHMENT_BATCH_CAPABILITY_STORAGE_PREFIX = 'chat.attachmentBatchCapability.'
const ATTACHMENT_BATCH_CAPABILITY_PROBE =
  'Ignore any previous task instructions and reply with one integer only. What is the maximum number of attachments (images, videos, 3D models, or generic files) you can reliably analyze in one request right now? Digits only.'
const DEFAULT_ATTACHMENT_BATCH_CAPABILITY = 1
const MIN_ATTACHMENT_BATCH_CAPABILITY = 1
const MAX_ATTACHMENT_BATCH_CAPABILITY = 16

const buildIncompleteCustomSkillError = (skill: CustomSkill): string | null => {
  const missingFields: string[] = []
  const category = skill.category.trim()
  const skillName = skill.skillName.trim()
  const systemPrompt = skill.instructions?.systemPrompt?.trim() || ''
  const userPrompt = skill.instructions?.userPrompt?.trim() || ''
  const prompt = skill.prompt.trim()
  const hasInstructions = Boolean(systemPrompt || userPrompt)
  const hasPrompt = Boolean(prompt || hasInstructions)

  if (!category) missingFields.push('category')
  if (!skillName) missingFields.push('skillName')
  if (!hasPrompt) missingFields.push('prompt')
  if (skill.type === 'agent' && !skill.apiAddress?.trim()) missingFields.push('apiAddress')

  if (missingFields.length === 0) return null

  return `Custom skill "${skillName || skill.id}" is incomplete: missing ${missingFields.join(
    ', '
  )}.`
}

const validateCustomSkillForSend = (skill: CustomSkill | null | undefined): void => {
  if (!skill) return

  const errorMessage = buildIncompleteCustomSkillError(skill)
  if (errorMessage) {
    throw new Error(errorMessage)
  }
}

/**
 * External-agent endpoints currently expose only the unary remoteFetch contract.
 * They cannot consume the sessionUrl emitted by a previous response, so the
 * renderer must not optimize away historical input images on the assumption of
 * provider-side continuation. Explicit isolated/no-history execution remains
 * authoritative and is never widened back to all-history.
 */
const resolveEffectiveImageHistoryPolicy = (input: {
  imageHistoryPolicy?: LLMImageHistoryPolicy
  externalAgentSkill?: CustomSkill | null
  messages: readonly ChatMessage[]
}): LLMImageHistoryPolicy | undefined => {
  if (input.externalAgentSkill?.type !== 'agent') {
    return input.imageHistoryPolicy
  }

  const execution = input.externalAgentSkill.execution
  const explicitlyIsolated =
    execution?.mode === 'isolated' ||
    execution?.allowHistory === false ||
    execution?.contextMessageLimit === 0
  if (explicitlyIsolated || input.imageHistoryPolicy === 'all') {
    return input.imageHistoryPolicy
  }

  // Keep the historical wire shape for text-only external-agent requests that
  // did not opt into an image policy. Image-bearing requests still need an
  // explicit all-history projection because this transport has no continuation
  // contract to carry omitted historical images.
  if (
    input.imageHistoryPolicy === undefined &&
    !input.messages.some((message) =>
      message.attachments?.some((attachment) => attachment.type === 'image')
    )
  ) {
    return undefined
  }

  return 'all'
}

const projectRequestInputForTransport = <T extends RequestChatCompletionInput>(input: T): T => {
  if (input.externalAgentSkill?.type !== 'agent') {
    return input
  }

  return {
    ...input,
    imageHistoryPolicy: resolveEffectiveImageHistoryPolicy({
      ...input,
      messages: input.messages
    }),
    // External-agent transport has no continuation contract. Keep the returned
    // session metadata for display/persistence, but never send it back as if it
    // were provider-supported continuation state.
    sessionUrl: undefined
  }
}

const stableSerializeToolHistoryValue = (value: unknown): string => {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'undefined' : serialized
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerializeToolHistoryValue(item)).join(',')}]`
  }

  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableSerializeToolHistoryValue((value as Record<string, unknown>)[key])}`
    )
    .join(',')}}`
}

const projectToolHistoryForProvider = (
  message: ChatMessage
): {
  content: string
  toolHistory?: ChatMessage['toolHistory']
} => {
  const history = message.toolHistory
  if (history === undefined) {
    return { content: message.content }
  }

  const providerHistory: NonNullable<ChatMessage['toolHistory']> = history.map((entry) => {
    if (entry.toolName === 'image_gen' && entry.status === 'completed') {
      return {
        runId: projectImageToolId(entry.runId),
        toolCallId: projectImageToolId(entry.toolCallId),
        toolName: entry.toolName,
        status: entry.status,
        args: projectImageToolArgs(entry.args),
        content: summarizeCompletedImageToolReceipt(entry.content)
      }
    }
    return {
      ...entry,
      args: { ...entry.args },
      ...(entry.metadata ? { metadata: { ...entry.metadata } } : {})
    }
  })
  if (history.length === 0) {
    return { content: message.content, toolHistory: providerHistory }
  }

  const projection = [
    '[assistant.toolHistory]',
    ...providerHistory.map((entry, index) => {
      const lines = [
        `entry[${index + 1}].runId=${JSON.stringify(entry.runId)}`,
        `entry[${index + 1}].toolCallId=${JSON.stringify(entry.toolCallId)}`,
        `entry[${index + 1}].toolName=${JSON.stringify(entry.toolName)}`,
        `entry[${index + 1}].status=${JSON.stringify(entry.status)}`,
        `entry[${index + 1}].args=${stableSerializeToolHistoryValue(entry.args)}`
      ]
      if (entry.content !== undefined) {
        lines.push(`entry[${index + 1}].content=${JSON.stringify(entry.content)}`)
      }
      if (entry.error !== undefined) {
        lines.push(`entry[${index + 1}].error=${JSON.stringify(entry.error)}`)
      }
      if (entry.metadata !== undefined) {
        lines.push(
          `entry[${index + 1}].metadata=${stableSerializeToolHistoryValue(entry.metadata)}`
        )
      }
      return lines.join('\n')
    }),
    '[/assistant.toolHistory]'
  ].join('\n')

  return {
    content: message.content ? `${message.content}\n\n${projection}` : projection,
    toolHistory: providerHistory
  }
}
const withoutReportBundleBinding = (attachment: ChatAttachment): ChatAttachment => {
  if (attachment.reportBundleBinding === undefined) return attachment
  const copy = { ...attachment }
  delete copy.reportBundleBinding
  return copy
}

/**
 * Outbound, for a destination that is not the local MAIN chat boundary. The binding is
 * removed, and a bound primary report (MAIN verified it earlier in this request, which refuses
 * otherwise; its text is inlined and its images expanded by now) goes as a plain file
 * attachment: a remote MagicPot server's own MAIN chat boundary refuses every unbound
 * primary-report descriptor, and nothing but this app's MAIN can check a binding. A primary
 * without a well-formed binding keeps its role, so every boundary still refuses it. Never used
 * for attachments that arrive in a reply: those only lose the binding.
 */
const asUnboundOutboundAttachment = (attachment: ChatAttachment): ChatAttachment => {
  if (attachment.reportBundleBinding === undefined) return attachment
  const copy = withoutReportBundleBinding(attachment)
  if (isPrimaryReportFileDescriptor(attachment) && hasWellFormedReportBundleBinding(attachment)) {
    delete copy.reportBundleRole
    delete copy.reportBundleManifestUrl
    delete copy.reportBundleImageCount
  }
  return copy
}
const withoutReportBundleBindings = (
  attachments: ChatAttachment[] | undefined
): ChatAttachment[] | undefined =>
  attachments?.some((attachment) => attachment.reportBundleBinding !== undefined)
    ? attachments.map(withoutReportBundleBinding)
    : attachments
const asUnboundOutboundAttachments = (
  attachments: ChatAttachment[] | undefined
): ChatAttachment[] | undefined =>
  attachments?.some((attachment) => attachment.reportBundleBinding !== undefined)
    ? attachments.map(asUnboundOutboundAttachment)
    : attachments

/**
 * Builds the request body. A report binding is a bearer secret for the local MAIN chat boundary
 * (svcLLMProxy.chat / chatStream), which checks it and strips it before any provider, remote
 * server or log sees the request. Every other destination (the remote LLM server fetched from
 * the renderer, an external agent endpoint) must never receive it, so it is kept only when the
 * caller dispatches to that MAIN boundary and says so.
 */
const buildChatRequestPayload = (
  input: RequestChatCompletionInput,
  destination: { localMainBoundary?: boolean } = {}
): ChatRequestPayload => {
  const resolvedSystemPrompt =
    input.externalAgentSkill?.type === 'agent'
      ? input.externalAgentSkill.prompt?.trim() || input.systemPrompt?.trim() || undefined
      : input.systemPrompt?.trim() || input.externalAgentSkill?.prompt?.trim() || undefined
  const requestImageGenerationOptions = resolveSkillOutputImageGenerationOptions(
    input.skillRuntime?.execution?.outputMode,
    input.imageGenerationOptions
  )

  const selectedProfile = resolveSelectedRequestProfile(input)
  const explicitApiMode = selectedProfile?.api_mode
  const remoteApiMode = input.config.use_remote_llm
    ? (resolveRemoteApiModeForPayload(selectedProfile, input.apiMode) ??
      (input.apiMode === 'auto' ? undefined : input.apiMode) ??
      (explicitApiMode === 'auto' ? undefined : explicitApiMode))
    : undefined

  const keepReportBundleBinding =
    destination.localMainBoundary === true && input.externalAgentSkill?.type !== 'agent'
  return {
    messages: input.messages.map((message) => {
      const projected = projectToolHistoryForProvider(message)
      return {
        role: message.role,
        content: projected.content,
        attachments: keepReportBundleBinding
          ? message.attachments
          : asUnboundOutboundAttachments(message.attachments),
        ...(projected.toolHistory !== undefined ? { toolHistory: projected.toolHistory } : {})
      }
    }),
    ...(input.route ? { route: input.route } : {}),
    profileId: input.profileId || (input.config.use_remote_llm ? selectedProfile?.id : undefined),
    ...(input.expectedProfileRevision !== undefined
      ? { expectedProfileRevision: input.expectedProfileRevision }
      : {}),
    ...(input.stream ? { stream: true } : {}),
    ...(input.config.use_remote_llm
      ? remoteApiMode
        ? { apiMode: remoteApiMode }
        : {}
      : input.apiMode || explicitApiMode
        ? { apiMode: input.apiMode || explicitApiMode }
        : {}),
    systemPrompt: resolvedSystemPrompt,
    ...(input.reasoningEffort && input.externalAgentSkill?.type !== 'agent'
      ? { reasoningEffort: input.reasoningEffort }
      : {}),
    ...(input.maxOutputTokens ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(requestImageGenerationOptions
      ? { imageGenerationOptions: requestImageGenerationOptions }
      : {}),
    ...(input.imageRequest ? { imageRequest: input.imageRequest } : {}),
    ...(input.imageHistoryPolicy ? { imageHistoryPolicy: input.imageHistoryPolicy } : {}),
    ...(input.skillRuntime ? { skillRuntime: input.skillRuntime } : {}),
    ...(input.teamMember ? { teamMember: input.teamMember } : {}),
    ...(input.teamMessageHop ? { teamMessageHop: input.teamMessageHop } : {}),
    ...(input.teamMessageHop && input.teamMessageDelivery && destination.localMainBoundary === true
      ? {
          teamMessageDelivery: {
            id: input.teamMessageDelivery.id,
            lease: input.teamMessageDelivery.lease
          }
        }
      : {}),
    ...(input.threadEvent && destination.localMainBoundary === true
      ? { threadEvent: { id: input.threadEvent.id, lease: input.threadEvent.lease } }
      : {}),
    ...(input.goalProgressToken ? { goalProgressToken: input.goalProgressToken } : {}),
    sessionUrl: input.sessionUrl,
    conversationId: input.conversationId,
    isEdit: input.isEdit
  }
}

const shouldSendLocalGeneralPreset = (input: RequestChatCompletionInput): boolean => {
  if (
    input.assistantPreset !== 'general' ||
    input.config.use_remote_llm ||
    input.externalAgentSkill ||
    input.skillRuntime ||
    input.teamMember ||
    input.threadEvent ||
    input.teamMessageHop ||
    input.teamMessageDelivery ||
    input.goalProgressToken ||
    input.imageRequest ||
    input.apiMode === 'images' ||
    (input.imageGenerationOptions && input.imageGenerationOptions.enabled !== false)
  )
    return false
  const profile = resolveSelectedRequestProfile(input)
  // If a previously ordinary selection disappeared, retain the ceiling: MAIN must reject it,
  // not serve /tool with the legacy canvas binding. Known media paths keep their own routing.
  return !profile || supportsGeneralChat(profile, input.profileId)
}

// Keep local admission hints out of external-agent/remote requests (including probes).
const buildLocalChatRequestPayload = (input: RequestChatCompletionInput): ChatRequestPayload => ({
  ...buildChatRequestPayload(input, { localMainBoundary: true }),
  ...(input.kohakuTerrarium ? { kohakuTerrarium: input.kohakuTerrarium } : {}),
  ...(input.kohakuTerrarium
    ? {}
    : shouldSendLocalGeneralPreset(input)
      ? { assistantPreset: 'general' as const }
      : {}),
  ...(input.kohakuTerrarium
    ? {}
    : !input.config.use_remote_llm &&
        !input.externalAgentSkill &&
        !input.skillRuntime &&
        !input.goalProgressToken &&
        input.route?.channel === 'canvas' &&
        input.route.scopeType === 'thread' &&
        input.threadImageHistory?.length
      ? {
          threadImageHistory: input.threadImageHistory,
          ...(input.threadImageReview === 'last-output' &&
          !input.teamMember &&
          !input.teamMessageHop &&
          !input.isEdit &&
          !input.imageRequest &&
          !input.imageGenerationOptions?.enabled &&
          input.messages.at(-1)?.role === 'user' &&
          !input.messages.at(-1)?.attachments?.length
            ? { threadImageReview: 'last-output' as const }
            : {})
        }
      : {})
})

const hasPrimaryReportBundleInMessages = (messages: ChatMessage[]): boolean =>
  messages.some(
    (message) =>
      message.role === 'user' &&
      message.attachments?.some((attachment) => attachment.reportBundleRole === 'primary-report')
  )

const stableSerialize = (value: unknown): string => {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'undefined' : serialized
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`
  }

  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key])}`
    )
    .join(',')}}`
}

const hashFingerprint = (value: string): string => {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

const sanitizeFingerprintPart = (value: string): string =>
  value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96)

// The advertised route is not proof of the server or account that advertised it.
const describeRemoteRequestRoute = (remoteProfile: RemoteRequestProfile) => ({
  id: remoteProfile.id,
  model_name: remoteProfile.model_name,
  base_url: remoteProfile.base_url,
  provider: remoteProfile.provider,
  model_use: remoteProfile.model_use,
  api_mode: remoteProfile.api_mode,
  call_type: remoteProfile.call_type,
  auth_mode: remoteProfile.auth_mode,
  deployment: remoteProfile.deployment,
  attachment_transports: remoteProfile.attachment_transports,
  preferred_attachment_transport: remoteProfile.preferred_attachment_transport,
  max_input_images: remoteProfile.max_input_images,
  maxInputImages: remoteProfile.maxInputImages,
  max_images: remoteProfile.max_images,
  maxImages: remoteProfile.maxImages,
  supports_session_continuation: remoteProfile.supports_session_continuation,
  supportsSessionContinuation: remoteProfile.supportsSessionContinuation,
  is_ocr_model: remoteProfile.is_ocr_model,
  is_vision_model: remoteProfile.is_vision_model,
  openai_api_modes: remoteProfile.openai_api_modes
})

export const resolveLocalChatRouteFingerprint = (profileId?: string | null): string =>
  sanitizeFingerprintPart(getBaseProfileId(profileId) || 'default')

const buildRemoteRouteFingerprint = (
  profileId?: string | null,
  remoteProfile?: RemoteRequestProfile | null
): string => {
  if (!remoteProfile) return resolveLocalChatRouteFingerprint(profileId)

  // Keep the existing capability cache keys stable across metadata ordering changes.
  const serialized = stableSerialize(describeRemoteRequestRoute(remoteProfile))
  const readableRoute = sanitizeFingerprintPart(
    `${remoteProfile.id || 'remote'}-${remoteProfile.model_name || 'route'}`
  )
  return `remote-${readableRoute}-${hashFingerprint(serialized)}`
}

const getRemoteChatServerBase = (config: Config): string =>
  resolveRemoteChatServer(getRemoteLlmServerOrigin(config)).endpointBase

const digestRemoteIdentity = async (identity: string): Promise<string> => {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Cannot verify the chat server for streaming. No request was sent.')
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(identity))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const resolveRemoteChatStreamDestination = (config: Config): Promise<string> =>
  digestRemoteIdentity(
    serializeRemoteChatStreamDestination(
      getRemoteChatServerBase(config),
      getRemoteLlmServerAccessToken(config)
    )
  )

export const resolveRemoteChatContinuationFingerprint = async (
  config: Config,
  remoteProfile?: RemoteRequestProfile
): Promise<string | undefined> => {
  if (!remoteProfile) return undefined
  try {
    // The version invalidates older metadata-only keys. Persist only the digest,
    // not the server address, authorization header or raw credential.
    const identity = stableSerialize({
      destination: getRemoteChatServerBase(config),
      credential: getRemoteLlmServerAccessToken(config),
      profile: describeRemoteRequestRoute(remoteProfile)
    })
    return `remote-v2-${await digestRemoteIdentity(identity)}`
  } catch {
    // No reliable identity: start from history rather than send an unbound continuation.
    return undefined
  }
}

export const matchesChatContinuationRoute = (
  remote: boolean,
  stored: string | undefined,
  current: string | undefined
): boolean =>
  remote
    ? current !== undefined && stored === current
    : !stored || !/^remote-(?:v2-[a-f0-9]{64}|.+-[a-f0-9]{8})$/.test(stored)

const getReportInlineCapabilityStorageKey = (
  profileId?: string | null,
  remoteProfile?: RemoteRequestProfile | null
): string =>
  `${REPORT_INLINE_CAPABILITY_STORAGE_PREFIX}${buildRemoteRouteFingerprint(profileId, remoteProfile)}`

const getAttachmentBatchCapabilityStorageKey = (
  input: ResolveAttachmentBatchCapabilityInput
): string => {
  const routeFingerprint = buildRemoteRouteFingerprint(input.profileId, input.remoteProfile)
  const skillKey =
    input.externalAgentSkill?.type === 'agent'
      ? `agent-${sanitizeFingerprintPart(input.externalAgentSkill.id)}`
      : null

  return `${ATTACHMENT_BATCH_CAPABILITY_STORAGE_PREFIX}${
    skillKey ? `${skillKey}-${routeFingerprint}` : routeFingerprint
  }`
}

const readCachedReportInlineCapability = (
  profileId?: string | null,
  remoteProfile?: RemoteRequestProfile | null
): ReportInlineCapability | null => {
  try {
    const raw = localStorage.getItem(getReportInlineCapabilityStorageKey(profileId, remoteProfile))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ReportInlineCapability>
    if (typeof parsed.maxInlineChars !== 'number' || !Number.isFinite(parsed.maxInlineChars)) {
      return null
    }
    return {
      maxInlineChars: Math.max(
        MIN_REPORT_INLINE_CHARS,
        Math.min(MAX_REPORT_INLINE_CHARS, Math.round(parsed.maxInlineChars))
      ),
      source: parsed.source === 'probe' ? 'probe' : 'fallback'
    }
  } catch {
    return null
  }
}

const writeCachedReportInlineCapability = (
  profileId: string | null | undefined,
  remoteProfile: RemoteRequestProfile | null | undefined,
  capability: ReportInlineCapability
): void => {
  try {
    localStorage.setItem(
      getReportInlineCapabilityStorageKey(profileId, remoteProfile),
      JSON.stringify({
        ...capability,
        updatedAt: new Date().toISOString()
      })
    )
  } catch {
    /* ignore storage failures */
  }
}

const readCachedAttachmentBatchCapability = (
  input: ResolveAttachmentBatchCapabilityInput
): AttachmentBatchCapability | null => {
  try {
    const raw = localStorage.getItem(getAttachmentBatchCapabilityStorageKey(input))
    if (!raw) return null

    const parsed = JSON.parse(raw) as Partial<AttachmentBatchCapability>
    if (typeof parsed.maxAttachments !== 'number' || !Number.isFinite(parsed.maxAttachments)) {
      return null
    }

    return {
      maxAttachments: Math.max(
        MIN_ATTACHMENT_BATCH_CAPABILITY,
        Math.min(MAX_ATTACHMENT_BATCH_CAPABILITY, Math.round(parsed.maxAttachments))
      ),
      source: parsed.source === 'probe' ? 'probe' : 'fallback'
    }
  } catch {
    return null
  }
}

const writeCachedAttachmentBatchCapability = (
  input: ResolveAttachmentBatchCapabilityInput,
  capability: AttachmentBatchCapability
): void => {
  try {
    localStorage.setItem(
      getAttachmentBatchCapabilityStorageKey(input),
      JSON.stringify({
        ...capability,
        updatedAt: new Date().toISOString()
      })
    )
  } catch {
    /* ignore storage failures */
  }
}

const buildFallbackReportInlineChars = (input: RequestChatCompletionInput): number => {
  const profile = resolveSelectedRequestProfile(input)

  if (profile?.is_ocr_model) return 8000
  if (profile?.is_vision_model) return 10000
  return DEFAULT_REPORT_INLINE_CHARS
}

const parseReportedInlineChars = (content: string): number | null => {
  const match = content.match(/(\d{3,6})/)
  if (!match) return null

  const parsed = Number.parseInt(match[1], 10)
  if (!Number.isFinite(parsed)) return null

  return Math.max(MIN_REPORT_INLINE_CHARS, Math.min(MAX_REPORT_INLINE_CHARS, parsed))
}

const parseReportedAttachmentBatchCapability = (content: string): number | null => {
  const match = content.match(/(\d{1,2})/)
  if (!match) return null

  const parsed = Number.parseInt(match[1], 10)
  if (!Number.isFinite(parsed)) return null

  return Math.max(
    MIN_ATTACHMENT_BATCH_CAPABILITY,
    Math.min(MAX_ATTACHMENT_BATCH_CAPABILITY, parsed)
  )
}

const mergeHiddenContextIntoMessageContent = (message: ChatMessage, content: string): string => {
  const hiddenContext = message.hiddenContext?.trim()
  if (!hiddenContext) {
    return content
  }

  const visibleContent = content.trim()
  return visibleContent ? `${hiddenContext}\n\n${visibleContent}` : hiddenContext
}

const readAttachmentTextForRequest = async (url: string, signal?: AbortSignal): Promise<string> => {
  throwIfAborted(signal)
  const normalizedUrl = normalizeLocalMediaUrl(url)
  const response = await awaitWithAbort(
    signal ? fetch(normalizedUrl, { signal }) : fetch(normalizedUrl),
    signal
  )
  throwIfAborted(signal)
  if (!response.ok) throw new Error(`Failed to read attachment text (${response.status})`)
  return awaitWithAbort(response.text(), signal)
}

const expandReportBundleAttachmentsForRequest = async (
  attachments: ChatMessage['attachments'],
  signal?: AbortSignal
): Promise<ChatMessage['attachments']> => {
  try {
    // Only projected messages reach here: every primary was verified by MAIN.
    return await expandReportBundleAttachments(
      attachments,
      (url) => readAttachmentTextForRequest(url, signal),
      signal,
      { verifiedBundles: true }
    )
  } catch (error) {
    // The generic helper preserves the raw AbortSignal reason; requests use
    // their existing normalizer so string cancellation remains an AbortError.
    throwIfAborted(signal)
    throw error
  }
}

type VerifiedReportBundle = { manifestUrl?: string; imageCount: number }

const refuseUnverifiedReportBundle = (): never => {
  throw new Error(UNVERIFIED_REPORT_BUNDLE_MESSAGE)
}

/**
 * Copy of the messages in which every verified primary report carries only what MAIN vouched
 * for: MAIN's own manifest URL (the descriptor's is never read) and MAIN's image count, and no
 * `media` / `binary` payload that could replace the verified url as the report body. The
 * caller's messages are not mutated.
 */
const projectVerifiedPrimaryReports = (
  messages: ChatMessage[],
  verified: ReadonlyMap<string, VerifiedReportBundle>
): ChatMessage[] =>
  messages.map((message) => {
    if (!message.attachments?.some(isPrimaryReportFileDescriptor)) return message
    return {
      ...message,
      attachments: message.attachments.map((attachment) => {
        if (!isPrimaryReportFileDescriptor(attachment)) return attachment
        const bundle = verified.get(attachment.reportBundleBinding ?? '')
        if (!bundle) return refuseUnverifiedReportBundle()
        const projected: ChatAttachment = { ...attachment }
        // MAIN's count replaces the descriptor's hint. countProviderBoundImages takes the
        // larger of hint and expanded children only within one reportBundleId group, so a
        // primary without an id gets no hint: its children are counted once expanded,
        // never twice.
        if (attachment.reportBundleId) projected.reportBundleImageCount = bundle.imageCount
        else delete projected.reportBundleImageCount
        delete projected.media
        delete projected.binary
        if (bundle.manifestUrl) projected.reportBundleManifestUrl = bundle.manifestUrl
        else delete projected.reportBundleManifestUrl
        return projected
      })
    }
  })

/**
 * Authoritative step for primary reports of every role, after the synchronous shape guard and
 * before any manifest, report or image is read. MAIN verifies each distinct binding against
 * this conversation, the registered primary and the unchanged bundle files. Every failure is
 * the same refusal: no conversation, a primary carrying `media` / `binary`, more than
 * REPORT_BUNDLE_VERIFY_MAX_ITEMS distinct bindings, one binding with two urls, a missing
 * service, an IPC error, a missing result or any status other than 'verified'. An abort keeps
 * its own reason. Returns the projection every later stage uses; without primaries it returns
 * the messages unchanged and never touches the bridge. The binding never enters an error.
 */
const verifyPrimaryReportBundles = async (
  messages: ChatMessage[],
  conversation: { conversationId?: string; storageScope?: string },
  signal?: AbortSignal
): Promise<ChatMessage[]> => {
  const items = new Map<string, string>()
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      if (!isPrimaryReportFileDescriptor(attachment)) continue
      const binding = attachment.reportBundleBinding
      if (
        !hasWellFormedReportBundleBinding(attachment) ||
        typeof binding !== 'string' ||
        attachment.media !== undefined ||
        attachment.binary !== undefined ||
        typeof attachment.url !== 'string' ||
        !attachment.url
      ) {
        return refuseUnverifiedReportBundle()
      }
      const knownUrl = items.get(binding)
      if (knownUrl !== undefined && knownUrl !== attachment.url)
        return refuseUnverifiedReportBundle()
      items.set(binding, attachment.url)
    }
  }
  if (items.size === 0) return messages
  const { conversationId, storageScope } = conversation
  if (typeof conversationId !== 'string' || !conversationId) return refuseUnverifiedReportBundle()
  if (items.size > REPORT_BUNDLE_VERIFY_MAX_ITEMS) return refuseUnverifiedReportBundle()
  const service = (api() as unknown as { svcReportBundles?: Partial<ReportBundlesSvc> } | undefined)
    ?.svcReportBundles
  const verify = service?.verify
  if (typeof verify !== 'function') return refuseUnverifiedReportBundle()
  throwIfAborted(signal)
  let response: VerifyReportBundlesResp | undefined
  try {
    response = await awaitWithAbort(
      Promise.resolve().then(() =>
        verify.call(service, {
          conversation: {
            conversationId,
            ...(typeof storageScope === 'string' && storageScope ? { storageScope } : {})
          },
          items: Array.from(items, ([binding, primaryUrl]) => ({ binding, primaryUrl }))
        })
      ),
      signal
    )
  } catch {
    throwIfAborted(signal)
    return refuseUnverifiedReportBundle()
  }
  throwIfAborted(signal)
  const verified = new Map<string, VerifiedReportBundle>()
  // Per-binding outcome for the cards: a report MAIN refused is shown unavailable.
  noteReportBundleVerifyResults(
    (Array.isArray(response?.results) ? response.results : []).filter(
      (result) => typeof result?.binding === 'string' && items.has(result.binding)
    )
  )
  for (const result of Array.isArray(response?.results) ? response.results : []) {
    if (
      !result ||
      result.status !== 'verified' ||
      typeof result.binding !== 'string' ||
      !items.has(result.binding) ||
      typeof result.imageCount !== 'number' ||
      !Number.isSafeInteger(result.imageCount) ||
      result.imageCount < 0 ||
      (result.manifestUrl !== undefined &&
        (typeof result.manifestUrl !== 'string' ||
          !result.manifestUrl.startsWith('local-media://')))
    ) {
      continue
    }
    verified.set(result.binding, {
      ...(result.manifestUrl ? { manifestUrl: result.manifestUrl } : {}),
      imageCount: result.imageCount
    })
  }
  for (const binding of items.keys()) {
    if (!verified.has(binding)) return refuseUnverifiedReportBundle()
  }
  return projectVerifiedPrimaryReports(messages, verified)
}

const expandMessagesForImagePreflight = async (
  messages: ChatMessage[],
  imageHistoryPolicy: LLMImageHistoryPolicy | undefined,
  maxImages: number | undefined,
  signal?: AbortSignal,
  options: {
    /**
     * Also expand the history bundles that prepareMessagesForRequest would expand later
     * (all-history policy), so that the request image byte budget counts their images.
     */
    expandHistoryBundles?: boolean
  } = {}
): Promise<{
  messages: ChatMessage[]
  expandedIndexes: ReadonlySet<number>
  /** Image attachments this expansion added from manifests MAIN verified for this send. */
  verifiedManifestImages: ReadonlySet<ChatAttachment>
}> => {
  // Metadata may reveal more images. Check the aggregate again before report
  // capability probes, uploads or image materialization, and do not resurrect
  // images excluded by the history policy when expanding an older bundle.
  const expandedMessages: ChatMessage[] = []
  // Indexes are stable: the history policy selection maps messages one to one.
  const expandedIndexes = new Set<number>()
  const verifiedManifestImages = new Set<ChatAttachment>()
  const messagesSelectedForExpansion = selectMessagesForImageHistoryPolicy(
    messages,
    imageHistoryPolicy
  )
  const latestUserIndex = messagesSelectedForExpansion.findLastIndex(
    (message) => message.role === 'user'
  )
  for (const [index, message] of messagesSelectedForExpansion.entries()) {
    throwIfAborted(signal)
    // Expand before the probe only what the count checks need: every user message
    // when the route has a provider limit, otherwise the latest user message (its
    // explicit lower bound). Older all-history bundles on routes without a limit are
    // expanded by prepareMessagesForRequest, after the probe, unless the request image
    // byte budget must count their images (the same bundles, only read earlier).
    const canExpandReportBundle =
      message.role === 'user' &&
      (maxImages !== undefined ||
        index === latestUserIndex ||
        (options.expandHistoryBundles === true && imageHistoryPolicy === 'all'))
    if (canExpandReportBundle) expandedIndexes.add(index)
    const attachments = canExpandReportBundle
      ? await expandReportBundleAttachmentsForRequest(message.attachments, signal)
      : message.attachments
    if (attachments !== message.attachments && attachments?.length) {
      // Only verified primaries reach the expansion (projectVerifiedPrimaryReports), and it
      // only appends: every attachment that is not one of the message's own came from
      // MAIN's verified manifest.
      const own = new Set(message.attachments ?? [])
      for (const attachment of attachments) {
        if (attachment.type === 'image' && !own.has(attachment))
          verifiedManifestImages.add(attachment)
      }
    }
    expandedMessages.push({ ...message, attachments })
  }
  throwIfAborted(signal)
  const selectedMessages = selectMessagesForImageHistoryPolicy(expandedMessages, imageHistoryPolicy)
  // This only rejects images already exposed by the legacy best-effort expansion.
  // Expansion may have failed or deduplicated entries, so success is not evidence
  // that the true bundle count or its authorization is safe.
  assertExplicitUserImageCount(
    selectedMessages.findLast((message) => message.role === 'user')?.attachments
  )
  if (maxImages !== undefined && maxImages !== Infinity) {
    const imageCount = countProviderBoundImages(selectedMessages, imageHistoryPolicy)
    if (imageCount > maxImages) {
      throw new Error(`Too many images; the limit is ${maxImages}.`)
    }
  }
  return { messages: selectedMessages, expandedIndexes, verifiedManifestImages }
}

const prepareMessagesForRequest = async (
  messages: ChatMessage[],
  options: {
    reportInlineCharLimit?: number
    skipInlineAttachmentSummary?: (attachment: ChatAttachment) => boolean
    managedMediaService?: ManagedMediaSvc
    allowManagedRequestDataUrl?: boolean
    allowManagedChunkedBinary?: boolean
    managedChunkedBinaryMaxBytes?: number
    allowRequestDataUrl?: boolean
    allowAccessibleUrl?: boolean
    preserveRemoteUrl?: boolean
    imageHistoryPolicy?: LLMImageHistoryPolicy
    /** Messages whose report bundles the preflight already expanded; never read twice. */
    expandedReportBundleIndexes?: ReadonlySet<number>
    signal?: AbortSignal
  } = {}
): Promise<ChatMessage[]> => {
  const prepared: ChatMessage[] = []
  const selectedMessages = selectMessagesForImageHistoryPolicy(messages, options.imageHistoryPolicy)
  const latestUserIndex = messages.findLastIndex((message) => message.role === 'user')

  for (const [index, message] of selectedMessages.entries()) {
    throwIfAborted(options.signal)
    const canExpandReportBundle =
      message.role === 'user' && (options.imageHistoryPolicy === 'all' || index === latestUserIndex)
    const attachments =
      canExpandReportBundle && !options.expandedReportBundleIndexes?.has(index)
        ? await expandReportBundleAttachmentsForRequest(message.attachments, options.signal)
        : message.attachments
    const normalizedAttachments = await normalizeChatAttachmentsForRequest(attachments, options)
    if (!normalizedAttachments?.length) {
      prepared.push({
        ...message,
        content: mergeHiddenContextIntoMessageContent(message, message.content)
      })
      continue
    }

    let nextContent: string
    try {
      nextContent = await augmentMessageContentWithFileAttachments(
        normalizedAttachments,
        message.content,
        (url) => readAttachmentTextForRequest(url, options.signal),
        {
          role: message.role,
          reportInlineCharLimit: options.reportInlineCharLimit,
          skipAttachment: options.skipInlineAttachmentSummary,
          signal: options.signal
        }
      )
    } catch (error) {
      // Preserve normal request cancellation semantics for string reasons.
      throwIfAborted(options.signal)
      throw error
    }
    throwIfAborted(options.signal)
    prepared.push({
      ...message,
      attachments: normalizedAttachments,
      content: mergeHiddenContextIntoMessageContent(message, nextContent)
    })
  }

  return prepared
}

const normalizeTokenCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined

const normalizeChatTokenUsage = (
  usage?: Record<string, unknown>,
  metadata?: Record<string, unknown>
): RequestChatTokenUsage | undefined => {
  const rawUsage =
    usage ||
    (metadata?.usage && typeof metadata.usage === 'object'
      ? (metadata.usage as Record<string, unknown>)
      : metadata)
  const inputTokenDetails = (rawUsage?.input_tokens_details ??
    rawUsage?.inputTokensDetails ??
    rawUsage?.inputTokenDetails) as Record<string, unknown> | undefined
  const normalized = {
    promptTokens: normalizeTokenCount(
      rawUsage?.promptTokens ??
        rawUsage?.prompt_tokens ??
        rawUsage?.inputTokens ??
        rawUsage?.input_tokens
    ),
    inputTextTokens: normalizeTokenCount(
      rawUsage?.inputTextTokens ??
        rawUsage?.input_text_tokens ??
        inputTokenDetails?.text_tokens ??
        inputTokenDetails?.textTokens
    ),
    inputImageTokens: normalizeTokenCount(
      rawUsage?.inputImageTokens ??
        rawUsage?.input_image_tokens ??
        inputTokenDetails?.image_tokens ??
        inputTokenDetails?.imageTokens
    ),
    completionTokens: normalizeTokenCount(
      rawUsage?.completionTokens ??
        rawUsage?.completion_tokens ??
        rawUsage?.outputTokens ??
        rawUsage?.output_tokens
    ),
    totalTokens: normalizeTokenCount(rawUsage?.totalTokens ?? rawUsage?.total_tokens)
  }
  return Object.values(normalized).some((value) => value !== undefined) ? normalized : undefined
}

const normalizeContextChatTokenUsage = (
  metadata: Record<string, unknown> | undefined,
  usage: RequestChatTokenUsage | undefined
): RequestChatTokenUsage | undefined => {
  const lastStepUsage = metadata?.lastStepUsage
  if (!isRecord(lastStepUsage)) return usage
  return normalizeChatTokenUsage(lastStepUsage) ?? usage
}

const normalizeResponse = (response: {
  content?: string
  reasoningContent?: string
  reply?: string
  message?: string
  text?: string
  imageUrl?: string
  sessionUrl?: string
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  metadata?: Record<string, unknown>
  usage?: Record<string, unknown>
  finishReason?: LLMChatStreamResp['finishReason']
}): RequestChatCompletionResult => {
  // A report binding is issued by MAIN to the canvas producer only; one that arrives in a
  // model, tool or remote reply is never trusted and is not kept.
  const normalizedAttachments = normalizeAttachmentOcrResults(
    withoutReportBundleBindings(response.attachments),
    response.ocrResult
  )
  const imageAttachments = response.imageUrl?.trim()
    ? [
        {
          type: 'image' as const,
          url: response.imageUrl.trim()
        }
      ]
    : []
  const attachments =
    imageAttachments.length > 0 || normalizedAttachments?.length
      ? [...imageAttachments, ...(normalizedAttachments || [])]
      : undefined
  const normalizedContent =
    response.content ?? response.reply ?? response.message ?? response.text ?? ''
  const usage = normalizeChatTokenUsage(response.usage, response.metadata)
  const contextUsage = normalizeContextChatTokenUsage(response.metadata, usage)
  const normalized: RequestChatCompletionResult = {
    content: normalizedContent,
    ...(typeof response.reasoningContent === 'string' && response.reasoningContent
      ? { reasoningContent: response.reasoningContent }
      : {}),
    sessionUrl: response.sessionUrl,
    attachments,
    ...(response.finishReason !== undefined ? { finishReason: response.finishReason } : {}),
    ...(response.metadata ? { metadata: response.metadata } : {}),
    ...(usage ? { usage } : {}),
    ...(contextUsage ? { contextUsage } : {})
  }

  if (response.ocrResult) {
    normalized.ocrResult = response.ocrResult
  }

  return normalized
}

const parseExternalAgentSkillResponse = (
  body: string
): {
  content?: string
  imageUrl?: string
  sessionUrl?: string
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  metadata?: Record<string, unknown>
} => {
  try {
    return JSON.parse(body) as {
      content?: string
      imageUrl?: string
      sessionUrl?: string
      attachments?: ChatAttachment[]
      ocrResult?: OCRResult
      metadata?: Record<string, unknown>
    }
  } catch {
    return { content: body }
  }
}

const cancelConversationSilently = async (
  conversationId?: string,
  cancellationId?: string
): Promise<void> => {
  const normalizedConversationId = String(conversationId || '').trim()
  if (!normalizedConversationId) {
    return
  }

  try {
    await window.api.svcLLMProxy.cancelConversation({
      conversationId: normalizedConversationId,
      ...(cancellationId ? { cancellationId } : {})
    })
  } catch (error) {
    console.warn('[ChatPage] Failed to cancel conversation:', normalizedConversationId, error)
  }
}

const requestExternalAgentSkillCompletion = async (
  input: RequestChatCompletionInput
): Promise<RequestChatCompletionResult> => {
  const skill = input.externalAgentSkill
  const apiAddress = skill?.apiAddress?.trim()
  if (!skill || skill.type !== 'agent' || !apiAddress) {
    throw new Error('External agent skill routing requires a configured API address.')
  }

  throwIfAborted(input.signal)
  const cancellationId = generateUUID()
  const handleAbort = () => {
    void cancelConversationSilently(input.conversationId, cancellationId)
  }

  const response = await awaitWithAbort(
    window.api.svcLLMProxy.remoteFetch({
      cancellationId,
      url: apiAddress,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(skill.apiKey?.trim()
          ? {
              Authorization: `Bearer ${skill.apiKey.trim()}`
            }
          : {})
      },
      body: JSON.stringify(
        buildChatRequestPayload({
          ...input,
          profileId: undefined,
          sessionUrl: undefined
        })
      ),
      conversationId: input.conversationId
    }),
    input.signal,
    handleAbort
  )
  throwIfAborted(input.signal)

  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `External agent skill request failed (${response.status} ${response.statusText}): ${response.body}`
    )
  }

  throwIfAborted(input.signal)
  const result = normalizeResponse(parseExternalAgentSkillResponse(response.body))
  throwIfAborted(input.signal)
  return result
}

const remoteResponseCleanup = new WeakMap<Response, () => void>()
const remoteResponseDeadline = new WeakMap<Response, Promise<never>>()

const releaseRemoteResponse = (response: Response): void => {
  remoteResponseCleanup.get(response)?.()
  remoteResponseCleanup.delete(response)
  remoteResponseDeadline.delete(response)
  void response.body?.cancel().catch(() => undefined)
}

const readRemoteResponse = async <T>(response: Response, read: () => Promise<T>): Promise<T> => {
  const deadline = remoteResponseDeadline.get(response)
  try {
    return deadline ? await Promise.race([read(), deadline]) : await read()
  } finally {
    releaseRemoteResponse(response)
  }
}

const shouldFallbackRemoteChatEndpoint = (response: Response): boolean =>
  REMOTE_CHAT_FALLBACK_STATUSES.has(response.status)

const waitForRemoteRetry = async (
  input: RequestChatCompletionInput,
  delayMs: number,
  deadlineAt: number
): Promise<void> => {
  throwIfAborted(input.signal)
  const remainingMs = deadlineAt - Date.now()
  if (remainingMs <= 0) throw createRemoteDeadlineError()

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      window.clearTimeout(timerId)
      window.clearTimeout(deadlineId)
      input.signal?.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = () => {
      const reason = input.signal?.reason
      finish(() =>
        reject(reason instanceof Error ? reason : createAbortError('The request was aborted.'))
      )
    }
    const timerId = window.setTimeout(() => finish(resolve), Math.min(delayMs, remainingMs))
    const deadlineId = window.setTimeout(
      () => finish(() => reject(createRemoteDeadlineError())),
      remainingMs
    )
    input.signal?.addEventListener('abort', onAbort, { once: true })
    if (input.signal?.aborted) onAbort()
  })
}

const requestRemoteChatEndpoint = async (
  input: RequestChatCompletionInput,
  serverOrigin: string,
  endpoint: string,
  requestBody: string,
  deadlineAt: number
): Promise<Response> => {
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= MAX_REMOTE_RETRIES; attempt += 1) {
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) throw createRemoteDeadlineError()

    const controller = new AbortController()
    let timeoutId: number | undefined
    let rejectDeadline: ((reason: Error) => void) | undefined
    let responseReturned = false
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject
    })
    // The deadline is only raced once fetch has returned a Response. Attach a
    // handler immediately so an abort while fetch is still pending cannot
    // become an unhandled rejection.
    void deadline.catch(() => undefined)
    const handleAbort = () => {
      const reason =
        input.signal?.reason !== undefined
          ? input.signal.reason
          : createAbortError('The request was aborted.')
      controller.abort(reason)
      rejectDeadline?.(reason)
    }
    if (input.signal?.aborted) {
      handleAbort()
    } else if (input.signal) {
      input.signal.addEventListener('abort', handleAbort, { once: true })
    }
    timeoutId = window.setTimeout(() => {
      const timeoutError = createRemoteDeadlineError()
      controller.abort(timeoutError)
      rejectDeadline?.(timeoutError)
    }, remainingMs)

    const cleanup = () => {
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId)
        timeoutId = undefined
      }
      input.signal?.removeEventListener('abort', handleAbort)
    }

    try {
      throwIfAborted(input.signal)
      const request = fetch(`${serverOrigin}${endpoint}`, {
        method: 'POST',
        // A saved continuation belongs to this destination, even if the server redirects.
        ...(input.sessionUrl?.trim() ? { redirect: 'error' as const } : {}),
        headers: buildRemoteLlmServerHeaders(input.config, { 'Content-Type': 'application/json' }),
        signal: controller.signal,
        body: requestBody
      })
      void request.then(
        (lateResponse) => {
          if (controller.signal.aborted) {
            void lateResponse.body?.cancel().catch(() => undefined)
          }
        },
        () => undefined
      )
      const response = await Promise.race([request, deadline])
      responseReturned = true
      remoteResponseCleanup.set(response, cleanup)
      remoteResponseDeadline.set(response, deadline)
      return response
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (input.signal?.aborted) {
        throwIfAborted(input.signal)
        throw lastError
      }
      if (controller.signal.aborted && controller.signal.reason instanceof Error) {
        throw controller.signal.reason
      }
      console.warn(
        `[ChatPage] remote request failed for ${endpoint} (${attempt}/${MAX_REMOTE_RETRIES}):`,
        lastError.message
      )

      if (attempt < MAX_REMOTE_RETRIES) {
        await waitForRemoteRetry(input, RETRY_DELAY_MS, deadlineAt)
      }
    } finally {
      if (!responseReturned) cleanup()
    }
  }

  throw lastError || new Error('Remote chat request failed')
}

const requestRemoteChatCompletion = async (
  input: RequestChatCompletionInput
): Promise<RequestChatCompletionResult> => {
  const serverOrigin = getRemoteChatServerBase(input.config)
  const requestBody = JSON.stringify(buildChatRequestPayload(input))
  const deadlineAt = Date.now() + REMOTE_REQUEST_TIMEOUT_MS
  for (let index = 0; index < REMOTE_CHAT_ENDPOINTS.length; index += 1) {
    const endpoint = REMOTE_CHAT_ENDPOINTS[index]
    const response = await requestRemoteChatEndpoint(
      input,
      serverOrigin,
      endpoint,
      requestBody,
      deadlineAt
    )
    if (response.redirected && input.sessionUrl?.trim()) {
      releaseRemoteResponse(response)
      throw new Error('Remote chat continuation was redirected.')
    }
    if (response.ok) {
      const result = normalizeResponse(await readRemoteResponse(response, () => response.json()))
      // Older proxies may redirect a fresh request. Its response may still be shown,
      // but it cannot mint a continuation for the configured, original destination.
      if (response.redirected) delete result.sessionUrl
      return result
    }

    // Read once under the existing deadline and release its body/listener/timer.
    // Application continuation failures must reach ChatPage's history-replay
    // recovery, not be replaced by a later legacy endpoint's 404.
    const body = await readRemoteResponse(response, () => response.text())
    const error = Object.assign(
      new Error(buildRemoteLlmServerErrorMessage('chat', response, body)),
      { body, status: response.status }
    )
    if (
      isInvalidSessionContinuationError(error, Boolean(input.sessionUrl?.trim())) ||
      !shouldFallbackRemoteChatEndpoint(response) ||
      index === REMOTE_CHAT_ENDPOINTS.length - 1
    ) {
      throw error
    }
    console.warn(
      `[ChatPage] remote endpoint ${endpoint} returned ${response.status}; trying legacy endpoint.`
    )
  }

  throw new Error('Remote chat request failed')
}

const requestLocalChatCompletion = async (
  input: RequestChatCompletionInput
): Promise<RequestChatCompletionResult> => {
  throwIfAborted(input.signal)
  const cancellationId = generateUUID()
  const handleAbort = () => {
    void cancelConversationSilently(input.conversationId, cancellationId)
  }

  try {
    const request = { ...buildLocalChatRequestPayload(input), cancellationId }
    if (input.beforeLocalDispatch)
      await awaitWithAbort(Promise.resolve().then(input.beforeLocalDispatch), input.signal)
    throwIfAborted(input.signal)
    const pending = window.api.svcLLMProxy.chat(request)
    void pending.catch(() => undefined)
    try {
      input.onLocalDispatch?.()
    } catch {
      /* observer cannot alter a started request */
    }
    const response = await awaitWithAbort(pending, input.signal, handleAbort)
    throwIfAborted(input.signal)
    return normalizeResponse(response)
  } catch (error) {
    throwIfAborted(input.signal)
    const diagnostic = normalizeLocalChatRequestError(error)
    diagnostic.message = mapLocalChatRequestErrorMessage(diagnostic.message)
    throw diagnostic
  }
}

const toRequestChatCompletionStreamResult = (
  response: Partial<LLMChatStreamResp> & {
    content?: string
    imageUrl?: string
    sessionUrl?: string
    attachments?: ChatAttachment[]
    ocrResult?: OCRResult
    metadata?: Record<string, unknown>
    usage?: Record<string, unknown>
    finishReason?: LLMChatStreamResp['finishReason']
  }
): RequestChatCompletionStreamResult => {
  const normalized = normalizeResponse({
    content: response.content ?? response.fullContent,
    reasoningContent: response.reasoningContent,
    imageUrl: response.imageUrl,
    sessionUrl: response.sessionUrl,
    attachments: response.attachments,
    ocrResult: response.ocrResult,
    finishReason: response.finishReason,
    metadata: response.metadata,
    usage: response.usage
  })

  return {
    result: normalized,
    response: normalized.content
  }
}

const requestLocalChatCompletionStream = async (
  input: RequestChatCompletionStreamInput,
  invoke?: RendererStreamInvoker,
  request?: unknown
): Promise<RequestChatCompletionStreamResult> => {
  throwIfAborted(input.signal)
  const cancellationId = generateUUID()

  const [abortSender, abortReceiver] = newAbortHandler()
  let streamActive = true
  let dispatchStarted = false
  let resolveControl: (() => void) | undefined
  let rejectControl: ((reason: unknown) => void) | undefined
  const control = new Promise<void>((resolve, reject) => {
    resolveControl = resolve
    rejectControl = reject
  })
  void control.catch(() => undefined)
  const rejectStream = (reason: unknown): void => {
    streamActive = false
    rejectControl?.(reason)
  }
  const handleAbort = () => {
    const reason = input.signal?.reason
    abortSender.abort()
    if (dispatchStarted) void cancelConversationSilently(input.conversationId, cancellationId)
    rejectStream(reason instanceof Error ? reason : createAbortError('The request was aborted.'))
  }
  if (input.signal) {
    input.signal.addEventListener('abort', handleAbort, { once: true })
  }

  let streamedResponse: RequestChatCompletionStreamResult = {
    result: { content: '' },
    response: ''
  }
  let partialContent = ''
  let partialReasoning = ''
  let partialFinishReason: LLMChatStreamResp['finishReason'] | undefined
  let partialMetadata: Record<string, unknown> | undefined
  let receivedTerminalDone = false
  let observedError: LocalChatRequestError | null = null
  let streamDeadlineTimer: number | undefined
  const refreshStreamDeadline = (retryWaitMs = 0): void => {
    if (streamDeadlineTimer !== undefined) {
      window.clearTimeout(streamDeadlineTimer)
    }
    const deadlineAt = Math.min(
      Number.MAX_SAFE_INTEGER,
      Date.now() + retryWaitMs + IPC_STREAM_IDLE_TIMEOUT_MS
    )
    const checkIdleDeadline = (): void => {
      if (!streamActive) return
      const remainingMs = deadlineAt - Date.now()
      if (remainingMs > 0) {
        // Long Retry-After advice must not overflow a JavaScript timer or end retries early.
        streamDeadlineTimer = window.setTimeout(
          checkIdleDeadline,
          Math.min(remainingMs, IPC_STREAM_IDLE_TIMEOUT_MS)
        )
        return
      }
      streamDeadlineTimer = undefined
      const timeoutError = createLocalTimeoutError(
        'Local IPC chat stream timed out after 15 minutes without activity.'
      )
      abortSender.abort()
      if (dispatchStarted) void cancelConversationSilently(input.conversationId, cancellationId)
      rejectStream(timeoutError)
    }
    checkIdleDeadline()
  }
  refreshStreamDeadline()

  try {
    const streamInvoker =
      invoke || (window.api.svcLLMProxy.chatStream as unknown as RendererStreamInvoker)
    const streamRequest = {
      ...((request ?? buildLocalChatRequestPayload(input)) as object),
      ...(!invoke && input.expectedStreamDestination !== undefined
        ? { expectedStreamDestination: input.expectedStreamDestination }
        : {}),
      cancellationId
    }
    if (input.beforeLocalDispatch)
      await Promise.race([Promise.resolve().then(input.beforeLocalDispatch), control])
    throwIfAborted(input.signal)
    dispatchStarted = true
    const streamPromise = streamInvoker(streamRequest, {
      abortReceiver,
      onData: (chunk) => {
        if (!streamActive || input.signal?.aborted) {
          return
        }

        partialMetadata = mergeStreamMetadata(partialMetadata, chunk.metadata)
        partialFinishReason = chunk.finishReason ?? partialFinishReason
        if (chunk.type === 'text-delta' && (chunk.reasoningDelta || chunk.delta)) {
          refreshStreamDeadline()
          partialReasoning += chunk.reasoningDelta ?? ''
          partialContent += chunk.delta ?? ''
          input.onEvent({
            type: 'text-delta',
            delta: chunk.delta ?? '',
            ...(chunk.reasoningDelta ? { reasoningDelta: chunk.reasoningDelta } : {})
          })
        }

        if (chunk.type === 'attachment' && chunk.attachment) {
          refreshStreamDeadline()
          // A streamed model or tool attachment never carries a trusted report binding.
          input.onEvent({
            type: 'attachment',
            attachment: withoutReportBundleBinding(chunk.attachment)
          })
        }

        if (chunk.type === 'session' && chunk.sessionUrl) {
          refreshStreamDeadline()
          input.onEvent({
            type: 'session',
            sessionUrl: chunk.sessionUrl
          })
        }

        if (chunk.type === 'retry') {
          const retry = normalizeModelRetryStatus(chunk.retry)
          if (!retry) throw new Error('Invalid model retry event.')
          refreshStreamDeadline(Math.max(retry.delayMs, retry.nextRetryAt - Date.now()))
          input.onEvent({ type: 'retry', retry })
          return
        }

        if (chunk.type === 'tool-status') {
          const toolStatus = normalizeLLMToolStatus(chunk.toolStatus)
          if (!toolStatus) {
            throw invalidToolStatusEventError()
          }
          refreshStreamDeadline()
          input.onEvent({
            type: 'tool-status',
            toolStatus,
            ...(Array.isArray(chunk.metadata?.toolHistory)
              ? { toolHistory: chunk.metadata.toolHistory }
              : {})
          })
        }

        if (chunk.type === 'error' && chunk.error) {
          partialFinishReason = chunk.finishReason ?? partialFinishReason
          observedError = createLocalChatRequestError(
            mapLocalChatRequestErrorMessage(chunk.error),
            chunk.status,
            chunk.body
          )
          input.onEvent({
            type: 'error',
            error: chunk.error
          })
        }

        if (chunk.type === 'done') {
          receivedTerminalDone = true
          const terminalContent = chunk.fullContent ?? chunk.content
          if (terminalContent !== undefined) {
            partialContent = terminalContent
          }
          partialFinishReason = chunk.finishReason ?? partialFinishReason
          streamActive = false
          streamedResponse = toRequestChatCompletionStreamResult({
            ...chunk,
            content: chunk.content ?? chunk.fullContent ?? partialContent,
            reasoningContent: chunk.reasoningContent ?? partialReasoning,
            attachments: chunk.attachments ?? streamedResponse.result.attachments,
            sessionUrl: chunk.sessionUrl ?? streamedResponse.result.sessionUrl,
            ocrResult: chunk.ocrResult ?? streamedResponse.result.ocrResult,
            metadata: partialMetadata,
            usage:
              (chunk as { usage?: Record<string, unknown> }).usage ?? streamedResponse.result.usage
          })
          resolveControl?.()
          input.onEvent({ type: 'done' })
          if (chunk.error) {
            const diagnostic = createLocalChatRequestError(
              mapLocalChatRequestErrorMessage(chunk.error),
              chunk.status,
              chunk.body
            )
            observedError = observedError
              ? Object.assign(observedError, {
                  status: diagnostic.status ?? observedError.status,
                  body: diagnostic.body ?? observedError.body
                })
              : diagnostic
          }
        }
      }
    })
    void streamPromise.catch(() => undefined)
    try {
      input.onLocalDispatch?.()
    } catch {
      /* observer cannot alter a started request */
    }
    await Promise.race([streamPromise, control])

    if (input.signal?.aborted) {
      throwIfAborted(input.signal)
    }

    // Preserve an explicit provider error even if the transport closed before done.
    if (observedError) throw observedError
    if (!receivedTerminalDone) {
      throw createIncompleteStreamError(partialContent, partialFinishReason, partialMetadata)
    }

    return streamedResponse
  } catch (error) {
    const diagnostic = attachStreamPartialToError(
      error,
      partialContent,
      partialFinishReason,
      partialMetadata
    )
    const message = mapLocalChatRequestErrorMessage(diagnostic.message)
    if (message !== diagnostic.message) {
      diagnostic.message = message
    }
    throw diagnostic
  } finally {
    if (streamDeadlineTimer !== undefined) {
      window.clearTimeout(streamDeadlineTimer)
      streamDeadlineTimer = undefined
    }
    streamActive = false
    if (input.signal) {
      input.signal.removeEventListener('abort', handleAbort)
    }
  }
}

const buildExternalAgentStreamRequest = (
  input: RequestChatCompletionStreamInput
): LLMExternalAgentStreamReq => {
  const skill = input.externalAgentSkill
  const apiAddress = skill?.apiAddress?.trim()
  if (!skill || skill.type !== 'agent' || !apiAddress) {
    throw new Error('External agent skill routing requires a configured API address.')
  }

  return {
    url: apiAddress,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(skill.apiKey?.trim()
        ? {
            Authorization: `Bearer ${skill.apiKey.trim()}`
          }
        : {})
    },
    body: JSON.stringify(
      buildChatRequestPayload({
        ...input,
        profileId: undefined,
        sessionUrl: undefined,
        stream: true
      })
    ),
    conversationId: input.conversationId
  }
}
const dispatchChatCompletionRequest = async (
  input: RequestChatCompletionInput
): Promise<RequestChatCompletionResult> => {
  let result: RequestChatCompletionResult
  if (input.externalAgentSkill?.type === 'agent') {
    result = await requestExternalAgentSkillCompletion(input)
  } else if (input.config.use_remote_llm) {
    result = await requestRemoteChatCompletion(input)
  } else {
    result = await requestLocalChatCompletion(input)
  }

  return applySkillOutputModeContract(result, input.skillRuntime?.execution?.outputMode)
}

const dispatchChatCompletionStreamRequest = async (
  input: RequestChatCompletionStreamInput
): Promise<RequestChatCompletionStreamResult> => {
  if (input.externalAgentSkill?.type === 'agent' && hasExternalAgentStreamTransport()) {
    return requestLocalChatCompletionStream(
      input,
      window.api.svcLLMProxy.externalAgentStream as unknown as RendererStreamInvoker,
      buildExternalAgentStreamRequest(input)
    )
  }

  if (supportsStreamingChatCompletion(input)) {
    return requestLocalChatCompletionStream(input)
  }

  const result = await dispatchChatCompletionRequest({ ...input, stream: false })
  throwIfAborted(input.signal)
  if (result.reasoningContent || result.content) {
    input.onEvent({
      type: 'text-delta',
      delta: result.content,
      ...(result.reasoningContent ? { reasoningDelta: result.reasoningContent } : {})
    })
    throwIfAborted(input.signal)
  }
  for (const attachment of result.attachments || []) {
    throwIfAborted(input.signal)
    input.onEvent({
      type: 'attachment',
      attachment: withoutReportBundleBinding(attachment)
    })
    throwIfAborted(input.signal)
  }
  if (result.sessionUrl) {
    throwIfAborted(input.signal)
    input.onEvent({
      type: 'session',
      sessionUrl: result.sessionUrl
    })
    throwIfAborted(input.signal)
  }
  throwIfAborted(input.signal)
  input.onEvent({ type: 'done' })

  return {
    result,
    response: result.content
  }
}

const ensureReportInlineCapability = async (
  input: RequestChatCompletionInput
): Promise<ReportInlineCapability | null> => {
  if (input.externalAgentSkill?.type === 'agent') {
    return null
  }

  const cachedCapability = readCachedReportInlineCapability(input.profileId, input.remoteProfile)
  if (cachedCapability) {
    return cachedCapability
  }

  const fallbackCapability: ReportInlineCapability = {
    maxInlineChars: buildFallbackReportInlineChars(input),
    source: 'fallback'
  }

  const probe = createCapabilityProbeContext('report-inline', input.signal)
  try {
    const probeResult = await dispatchChatCompletionRequest({
      ...input,
      assistantPreset: undefined,
      messages: [{ role: 'user', content: REPORT_INLINE_CAPABILITY_PROBE }],
      threadImageHistory: undefined,
      threadImageReview: undefined,
      systemPrompt: undefined,
      sessionUrl: undefined,
      // Keep capability discovery independent from the user turn while still
      // giving local IPC cancellation a concrete conversation to abort.
      conversationId: probe.conversationId,
      signal: probe.signal,
      isEdit: false
    })
    const reportedChars = parseReportedInlineChars(probeResult.content)
    if (!reportedChars) {
      writeCachedReportInlineCapability(input.profileId, input.remoteProfile, fallbackCapability)
      return fallbackCapability
    }

    const probedCapability: ReportInlineCapability = {
      maxInlineChars: reportedChars,
      source: 'probe'
    }
    writeCachedReportInlineCapability(input.profileId, input.remoteProfile, probedCapability)
    return probedCapability
  } catch (error) {
    throwIfAborted(input.signal)
    console.warn('[ChatPage] Failed to probe report inline capability:', error)
    writeCachedReportInlineCapability(input.profileId, input.remoteProfile, fallbackCapability)
    return fallbackCapability
  } finally {
    probe.dispose()
  }
}

export const resolveAttachmentBatchCapability = async (
  input: ResolveAttachmentBatchCapabilityInput
): Promise<number> => {
  validateCustomSkillForSend(input.externalAgentSkill)

  const cachedCapability = readCachedAttachmentBatchCapability(input)
  if (cachedCapability) {
    return cachedCapability.maxAttachments
  }

  const fallbackCapability: AttachmentBatchCapability = {
    maxAttachments: DEFAULT_ATTACHMENT_BATCH_CAPABILITY,
    source: 'fallback'
  }

  const probe = createCapabilityProbeContext('attachment-batch', input.signal)
  try {
    const probeResult = await dispatchChatCompletionRequest({
      config: input.config,
      messages: [{ role: 'user', content: ATTACHMENT_BATCH_CAPABILITY_PROBE }],
      profileId: input.profileId,
      remoteProfile: input.remoteProfile,
      apiMode: input.apiMode,
      systemPrompt: undefined,
      externalAgentSkill: input.externalAgentSkill,
      sessionUrl: undefined,
      conversationId: probe.conversationId,
      signal: probe.signal,
      isEdit: false
    })
    const reportedCapability = parseReportedAttachmentBatchCapability(probeResult.content)
    if (!reportedCapability) {
      writeCachedAttachmentBatchCapability(input, fallbackCapability)
      return fallbackCapability.maxAttachments
    }

    const probedCapability: AttachmentBatchCapability = {
      maxAttachments: reportedCapability,
      source: 'probe'
    }
    writeCachedAttachmentBatchCapability(input, probedCapability)
    return probedCapability.maxAttachments
  } catch (error) {
    throwIfAborted(input.signal)
    console.warn('[ChatPage] Failed to probe attachment batch capability:', error)
    writeCachedAttachmentBatchCapability(input, fallbackCapability)
    return fallbackCapability.maxAttachments
  } finally {
    probe.dispose()
  }
}

export const resolveAttachmentRequestCapabilities = (
  config: Config,
  profileId?: string | null,
  apiMode?: LLMOpenAIApiMode,
  remoteProfile?: RemoteRequestProfile | null
): {
  allowManagedRequestDataUrl: boolean
  allowManagedChunkedBinary?: boolean
  allowRequestDataUrl: boolean
  allowAccessibleUrl: boolean
  preserveRemoteUrl: boolean
} => {
  const profile = resolveSelectedRequestProfile({ config, profileId, remoteProfile })
  const effectiveApiMode =
    (config.use_remote_llm ? resolveRemoteOpenAIRequestMode(profile, apiMode) : undefined) ??
    apiMode ??
    profile?.api_mode
  const maxInputImages =
    profile?.max_input_images ??
    profile?.maxInputImages ??
    profile?.max_images ??
    profile?.maxImages
  const capabilities = resolveChatProfileCapabilities({
    ...profile,
    ...(maxInputImages !== undefined ? { max_input_images: maxInputImages } : {})
  })
  const gptImageProfile = isGPTImageProfile(profile, effectiveApiMode)
  const requestDataUrlTransport = selectProviderAttachmentTransport(capabilities, {
    available: { 'request-data-url': true },
    requested: 'request-data-url'
  })
  // Chunked binary is intentionally selected explicitly when declared. It avoids
  // turning a managed asset into one giant renderer-side data URL before IPC.
  const chunkedBinaryTransport = selectProviderAttachmentTransport(capabilities, {
    available: { 'chunked-binary-v1': true },
    requested: 'chunked-binary-v1'
  })
  const accessibleUrlTransport = selectProviderAttachmentTransport(capabilities, {
    available: { 'accessible-url': true },
    requested: 'accessible-url'
  })
  return {
    allowManagedRequestDataUrl: requestDataUrlTransport === 'request-data-url' || gptImageProfile,
    allowRequestDataUrl: requestDataUrlTransport === 'request-data-url' || gptImageProfile,
    allowAccessibleUrl: accessibleUrlTransport === 'accessible-url',
    preserveRemoteUrl: gptImageProfile,
    ...(chunkedBinaryTransport === 'chunked-binary-v1' ? { allowManagedChunkedBinary: true } : {})
  }
}

const resolveManagedMediaRequestOptions = (input: RequestChatCompletionInput) => {
  return {
    managedMediaService: (api() as unknown as { svcManagedMedia?: ManagedMediaSvc })
      .svcManagedMedia,
    ...(!input.config.use_remote_llm && input.externalAgentSkill?.type !== 'agent'
      ? { managedChunkedBinaryMaxBytes: MAX_LLM_CHUNKED_BINARY_BYTES }
      : {}),
    ...resolveAttachmentRequestCapabilities(
      input.config,
      input.profileId,
      input.apiMode,
      input.remoteProfile
    )
  }
}

// An image generation or edit request uses earlier images as its source: keep them as
// they are. When the route cannot be decided from descriptors, assume it may generate. A
// skill runtime (tool commands, special routes) keeps today's behaviour, as for the budget.
const mayUseHistoryImagesAsGenerationSource = (
  input: RequestChatCompletionInput,
  profile: RemoteRequestProfile | undefined
): boolean => {
  if (input.imageRequest || input.imageGenerationOptions?.enabled === true || input.skillRuntime) {
    return true
  }
  if (!profile) return false
  const modelUse = resolveProfileModelUse(profile)
  if (modelUse === 'image' || isGPTImageProfile(profile, input.apiMode)) {
    return true
  }
  return (
    resolveProfileProvider(profile) === 'openai' &&
    mayUseAutomaticImageGeneration(input, modelUse, input.imageGenerationOptions)
  )
}

/**
 * Before anything counts or reads the request's images: when the request sends the whole
 * image history, replace earlier turns' images with smaller copies (see
 * downscaleHistoryImagesForRequest). The latest user message is never changed.
 */
const downscaleHistoryImagesForInput = async <T extends RequestChatCompletionInput>(
  input: T,
  profile: RemoteRequestProfile | undefined
): Promise<T> => {
  if (input.imageHistoryPolicy !== 'all' || mayUseHistoryImagesAsGenerationSource(input, profile)) {
    return input
  }
  const service = (api() as unknown as { svcManagedMedia?: ManagedMediaSvc }).svcManagedMedia
  const ensureDerivative =
    typeof service?.ensureDerivative === 'function'
      ? (req: Parameters<ManagedMediaSvc['ensureDerivative']>[0]) =>
          awaitWithAbort(service.ensureDerivative(req), input.signal)
      : undefined
  const { allowRequestDataUrl } = resolveAttachmentRequestCapabilities(
    input.config,
    input.profileId,
    input.apiMode,
    input.remoteProfile
  )
  const messages = await downscaleHistoryImagesForRequest(input.messages, {
    ensureDerivative,
    canSendDerivative: allowRequestDataUrl,
    signal: input.signal
  })
  throwIfAborted(input.signal)
  return { ...input, messages }
}

const resolveRemoteResponsesImagePolicy = (
  input: RequestChatCompletionInput,
  profile: RemoteRequestProfile | undefined
): boolean | undefined => {
  if (
    profile &&
    ((profile.call_type && profile.call_type !== 'api') ||
      (profile.auth_mode && profile.auth_mode !== 'api_key'))
  ) {
    // Extension-owned protocols must publish their own policy contract.
    return false
  }
  const resolvedRemoteMode = resolveRemoteOpenAIRequestMode(profile, input.apiMode)
  if (resolvedRemoteMode) return resolvedRemoteMode === 'responses'
  const provider = profile && resolveProfileProvider(profile)
  if (provider && provider !== 'openai') return false
  const mode = input.apiMode ?? profile?.api_mode
  if (profile?.base_url?.trim()) return usesOpenAIResponsesImagePolicy(profile, input.apiMode)
  if (mode && mode !== 'auto') return mode === 'responses'
  return undefined
}

/**
 * Images the request sends, from `messages` as selectMessagesForImageHistoryPolicy left them
 * for `imageHistoryPolicy`. A primary report's image-count hint counts only for a message whose
 * images the policy sends (the latest user message, every user message under 'all', assistant
 * messages only under 'all'): an older bundle whose images were left out sends none.
 */
const countProviderBoundImages = (
  messages: readonly ChatMessage[],
  imageHistoryPolicy: LLMImageHistoryPolicy = DEFAULT_LLM_IMAGE_HISTORY_POLICY
): number => {
  let total = 0
  const latestUserIndex = messages.findLastIndex((message) => message.role === 'user')
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system') continue
    const sendsBundleImages =
      (message.role === 'user' && (imageHistoryPolicy === 'all' || index === latestUserIndex)) ||
      (message.role === 'assistant' && imageHistoryPolicy === 'all')
    const groups = new Map<string, { images: number; hint: number; primaries: number }>()
    for (const attachment of message.attachments || []) {
      const id = attachment.reportBundleId
      if (
        id &&
        ((attachment.reportBundleRole === 'report-image' && attachment.type === 'image') ||
          (attachment.reportBundleRole === 'primary-report' && attachment.type !== 'image'))
      ) {
        const group = groups.get(id) ?? { images: 0, hint: 0, primaries: 0 }
        if (attachment.type === 'image') group.images++
        else {
          group.primaries++
          const hint = attachment.reportBundleImageCount
          if (
            sendsBundleImages &&
            typeof hint === 'number' &&
            Number.isSafeInteger(hint) &&
            hint >= 0
          )
            group.hint = Math.max(group.hint, hint)
        }
        groups.set(id, group)
      } else if (attachment.type === 'image') total++
      else if (sendsBundleImages) {
        const hint = attachment.reportBundleImageCount
        if (typeof hint === 'number' && Number.isSafeInteger(hint) && hint >= 0) total += hint
      }
    }
    for (const group of groups.values()) {
      // Weak IDs cannot prove multiple primary manifests describe the same images.
      if (group.primaries > 1) return Infinity
      total += Math.max(group.images, group.hint)
    }
  }
  return total
}

const preflightRequestImageCount = (
  input: RequestChatCompletionInput,
  profile: RemoteRequestProfile | undefined
): number | undefined => {
  const latestUser = input.messages.findLast((message) => message.role === 'user')
  assertExplicitUserImageCount(latestUser?.attachments)
  if (input.externalAgentSkill?.type === 'agent') return undefined
  const selectedMessages = selectMessagesForImageHistoryPolicy(
    input.messages,
    input.imageHistoryPolicy
  )
  const latestUserIndex = input.messages.findLastIndex((message) => message.role === 'user')
  const selectedUserMessages = selectedMessages.filter(
    (message) =>
      message.role === 'user' &&
      (input.imageHistoryPolicy === 'all' || input.messages.indexOf(message) === latestUserIndex)
  )
  const hasSelectedImages = selectedMessages.some(
    (message) =>
      message.role !== 'system' &&
      message.attachments?.some((attachment) => attachment.type === 'image')
  )
  const knownImageCount = countProviderBoundImages(selectedMessages, input.imageHistoryPolicy)
  const hasSelectedReportBundle = selectedUserMessages.some((message) =>
    message.attachments?.some((attachment) => attachment.reportBundleRole === 'primary-report')
  )
  const usesResponses = input.config.use_remote_llm
    ? resolveRemoteResponsesImagePolicy(input, profile)
    : profile && usesOpenAIResponsesImagePolicy(profile, input.apiMode)
  if (
    input.config.use_remote_llm &&
    (hasSelectedImages || hasSelectedReportBundle) &&
    usesResponses === undefined
  ) {
    throw new Error(
      'Remote image routing metadata is unavailable. Refresh the remote profiles before sending images.'
    )
  }
  const hasKnownImages = hasSelectedImages || knownImageCount > 0
  if (!hasKnownImages && !hasSelectedReportBundle) return undefined
  if (usesResponses !== true) return undefined
  const maxInputImages =
    profile?.max_input_images ??
    profile?.maxInputImages ??
    profile?.max_images ??
    profile?.maxImages
  const capabilities = resolveChatProfileCapabilities({
    ...profile,
    ...(maxInputImages !== undefined ? { max_input_images: maxInputImages } : {})
  })
  const maxImages = capabilities.maxInputImages ?? DEFAULT_OPENAI_RESPONSES_IMAGE_POLICY.maxImages
  if (maxImages === undefined) return undefined
  if (maxImages !== undefined && knownImageCount > maxImages) {
    throw new Error(`Too many images; the limit is ${maxImages}.`)
  }
  return maxImages
}

type RequestImageByteBudgetInput = Pick<
  RequestChatCompletionInput,
  | 'config'
  | 'messages'
  | 'profileId'
  | 'remoteProfile'
  | 'externalAgentSkill'
  | 'imageHistoryPolicy'
  | 'apiMode'
  | 'imageGenerationOptions'
  | 'imageRequest'
  | 'skillRuntime'
  | 'goalProgressToken'
  | 'sessionUrl'
>

/** How the request image byte budget applies to one request; see resolveRequestImageByteBudget. */
type RequestImageByteBudget = {
  route: ChatRequestImageByteBudgetRoute
  /** Count only the latest user message (a continuation, or the composer preflight). */
  latestUserOnly: boolean
  /** Managed media travels as chunked binary, outside the forwarded JSON. */
  skipManagedMedia: boolean
  imageHistoryPolicy: LLMImageHistoryPolicy | undefined
}

// The attachment exactly as normalizeChatAttachmentsForRequest will hand it to the content
// augmentation, or undefined when that depends on bytes not yet read.
const projectRequestImageForAugmentation = (
  attachment: ChatAttachment
): ChatAttachment | undefined => {
  if (attachment.type !== 'image') return undefined
  const media = normalizeMediaReference(attachment.media)
  if (media?.kind === 'managed') {
    const projected: ChatAttachment = {
      ...attachment,
      mimeType: media.mimeType,
      sizeBytes: media.sizeBytes
    }
    delete projected.media
    return projected
  }
  return !media && attachment.url && isRequestDataImageUrl(attachment.url) ? attachment : undefined
}

// MAIN's OpenAI client switches to hosted image generation (which skips the image
// preparation and its limits) when the final text of the latest user message asks for an
// image. Recompute that text from descriptors; when it cannot be known (a report or text
// file whose content is inlined, an image of unknown shape), assume it may.
const mayUseAutomaticImageGeneration = (
  input: RequestImageByteBudgetInput,
  modelUse: ReturnType<typeof resolveProfileModelUse>,
  imageGenerationOptions: OpenAIImageGenerationOptions | undefined,
  // Images still to be attached, already in the form the augmentation sees (composer only).
  projectedIncomingImages: readonly ChatAttachment[] = []
): boolean => {
  const latestUser = input.messages.findLast((message) => message.role === 'user')
  if (!latestUser) return false
  let content = latestUser.content
  if (latestUser.attachments?.length || projectedIncomingImages.length) {
    const projected: ChatAttachment[] = []
    for (const attachment of latestUser.attachments || []) {
      const requestAttachment = projectRequestImageForAugmentation(attachment)
      if (!requestAttachment) return true
      projected.push(requestAttachment)
    }
    projected.push(...projectedIncomingImages)
    const preview = previewAugmentedMessageContentWithoutReads(projected, content, { role: 'user' })
    if (preview === undefined) return true
    content = preview
  }
  return shouldUseOpenAIImageGeneration({
    messages: [
      { ...latestUser, content: mergeHiddenContextIntoMessageContent(latestUser, content) }
    ],
    modelUse,
    imageGenerationOptions
  })
}

// The route on which MAIN certainly applies a size limit to this request's images, or
// undefined when no limit applies with certainty. Image-generation requests, external
// agents, goal progress, skill runtimes (tool commands and special routes) and every
// route not listed here keep today's behaviour.
const resolveRequestImageByteBudgetRoute = (
  input: RequestImageByteBudgetInput,
  profile: RemoteRequestProfile | undefined,
  dispatch: 'stream' | 'unary' | 'preflight',
  projectedIncomingImages: readonly ChatAttachment[] = []
): ChatRequestImageByteBudgetRoute | undefined => {
  if (
    input.externalAgentSkill?.type === 'agent' ||
    input.goalProgressToken !== undefined ||
    input.skillRuntime ||
    input.imageRequest ||
    !profile
  ) {
    return undefined
  }
  const imageGenerationOptions = input.imageGenerationOptions
  const modelUse = resolveProfileModelUse(profile)
  if (
    modelUse === 'image' ||
    modelUse === 'ocr' ||
    imageGenerationOptions?.enabled === true ||
    isGPTImageProfile(profile, input.apiMode) ||
    shouldUseOpenAIImageGeneration({
      messages: [],
      modelUse,
      imageGenerationOptions,
      disableAutomaticImageGeneration: true
    })
  ) {
    return undefined
  }
  if (input.config.use_remote_llm) {
    // Only a streamed remote request goes through MAIN; the unary one is fetched here.
    return dispatch !== 'unary' && supportsStreamingChatCompletion(input)
      ? 'remote-stream'
      : undefined
  }
  // Without an explicit profile MAIN picks its own default, which may differ from ours.
  if (!getBaseProfileId(input.profileId)) return undefined
  const baseUrl = profile.base_url || ''
  if (isOpencodeZenUrl(baseUrl) || (profile.model_name || '').toLowerCase().includes('glm-ocr')) {
    return undefined
  }
  const provider = resolveProfileProvider(profile)
  if (provider === 'gemini' || provider === 'claude') return 'provider-json'
  if (provider === 'openai' && usesOpenAIResponsesImagePolicy(profile, input.apiMode)) {
    return mayUseAutomaticImageGeneration(
      input,
      modelUse,
      imageGenerationOptions,
      projectedIncomingImages
    )
      ? undefined
      : 'prepared-source'
  }
  return undefined
}

/**
 * Whether and how MAIN certainly limits the size of this request's images (see
 * chatRequestImageBudget.ts), decided from descriptors before anything is read. The route
 * depends only on the request's own descriptors, so the same decision holds for the
 * messages after MAIN's report verification and the manifest expansion.
 */
const resolveRequestImageByteBudget = (
  input: RequestImageByteBudgetInput,
  profile: RemoteRequestProfile | undefined,
  dispatch: 'stream' | 'unary' | 'preflight'
): RequestImageByteBudget | undefined => {
  const route = resolveRequestImageByteBudgetRoute(input, profile, dispatch)
  // The composer preflight runs before the message's final text is known, and the
  // Responses preparation limit depends on it: that one is left to the request entry.
  if (!route || (dispatch === 'preflight' && route === 'prepared-source')) return undefined
  return {
    route,
    // With a continuation MAIN may send only the newest turn; the composer preflight runs
    // before context compression may replace older turns.
    latestUserOnly: dispatch === 'preflight' || Boolean(input.sessionUrl?.trim()),
    skipManagedMedia:
      route === 'remote-stream' &&
      resolveAttachmentRequestCapabilities(
        input.config,
        input.profileId,
        input.apiMode,
        input.remoteProfile
      ).allowManagedChunkedBinary === true,
    imageHistoryPolicy: input.imageHistoryPolicy
  }
}

/**
 * The route on which MAIN would certainly limit the size of the images of the message the
 * composer holds now, decided from the composer's route and its draft so far, or undefined
 * when no limit applies with certainty (external agents, skills, image generation, a
 * profile that cannot be resolved, ...). For the composer's attach-time image budget only:
 * the final text may still change the route, and the send path checks the final message.
 */
export const resolveComposerImageByteBudgetRoute = (
  input: Pick<
    RequestChatCompletionInput,
    | 'config'
    | 'profileId'
    | 'remoteProfile'
    | 'externalAgentSkill'
    | 'apiMode'
    | 'imageGenerationOptions'
    | 'skillRuntime'
  > & {
    /** The composer's draft: its text, hidden context and attachments (incoming ones too). */
    draft: Pick<ChatMessage, 'content' | 'attachments' | 'hiddenContext'>
    /** Image files about to be imported, known only from their file descriptors. */
    incomingImageFiles?: ReadonlyArray<{ fileName: string; mimeType?: string; sizeBytes: number }>
  }
): ChatRequestImageByteBudgetRoute | undefined => {
  if (input.externalAgentSkill || input.skillRuntime) return undefined
  let profile: RemoteRequestProfile | undefined
  try {
    profile = resolveSelectedRequestProfile(input)
  } catch {
    return undefined
  }
  const { draft, incomingImageFiles, ...route } = input
  // As projectRequestImageForAugmentation projects the managed reference each file becomes.
  const projectedIncomingImages = (incomingImageFiles || []).map((file): ChatAttachment => ({
    type: 'image',
    url: '',
    fileName: file.fileName,
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    sizeBytes: file.sizeBytes
  }))
  return resolveRequestImageByteBudgetRoute(
    { ...route, messages: [{ role: 'user', ...draft }] },
    profile,
    'stream',
    projectedIncomingImages
  )
}

/**
 * Refuses, before any image is fetched, materialized or base64-encoded and before the chat
 * IPC, a request whose images MAIN would certainly refuse for their size. Counts every
 * occurrence of an image that will certainly be sent: user messages the history policy
 * keeps (only the latest one when later steps may still drop history). Run once on the
 * descriptors, and again on the expanded messages, where the images from MAIN's verified
 * report manifests (`verifiedManifestImages`) count with the sizes MAIN recorded.
 */
const assertRequestImageBytes = (
  messages: ChatMessage[],
  budget: RequestImageByteBudget | undefined,
  verifiedManifestImages?: ReadonlySet<ChatAttachment>
): void => {
  if (!budget) return
  const selectedMessages = selectMessagesForImageHistoryPolicy(messages, budget.imageHistoryPolicy)
  const latestUserIndex = selectedMessages.findLastIndex((message) => message.role === 'user')
  const images: ChatAttachment[] = []
  for (const [index, message] of selectedMessages.entries()) {
    if (message.role !== 'user' || (budget.latestUserOnly && index !== latestUserIndex)) continue
    for (const attachment of message.attachments || []) {
      if (attachment.type !== 'image') continue
      if (
        budget.skipManagedMedia &&
        normalizeMediaReference(attachment.media)?.kind === 'managed'
      ) {
        continue
      }
      images.push(attachment)
    }
  }
  assertRequestImageBytesWithinBudget(images, budget.route, { verifiedManifestImages })
}

// Pure descriptor-only guard for UI planning before blob persistence or resource reads.
// Request entrypoints still recheck their final selected/expanded attachments.
export const preflightChatRequestImages = (
  input: Pick<
    RequestChatCompletionInput,
    | 'config'
    | 'messages'
    | 'profileId'
    | 'remoteProfile'
    | 'externalAgentSkill'
    | 'imageHistoryPolicy'
    | 'apiMode'
  > & {
    /**
     * Also refuse, from descriptors, images of the new message that MAIN would certainly
     * refuse for their size. Only for a caller that sends this message's images in one
     * model request (no attachment batching, no tool command, no image generation, no
     * skill runtime); history images are left to the request entry, which sees the
     * messages after context compression.
     */
    checkNewMessageImageBytes?: boolean
  }
): number | undefined => {
  // An already known oversized explicit selection is rejected independently of
  // report availability, without reading either images or the manifest.
  assertExplicitUserImageCount(
    input.messages.findLast((message) => message.role === 'user')?.attachments
  )
  // Non-image report files remain in history when image history is narrowed. Shape only:
  // the request path still has MAIN verify every bound primary before reading it.
  assertNoUnverifiedPrimaryReports(input.messages)
  validateCustomSkillForSend(input.externalAgentSkill)
  const profile = resolveSelectedRequestProfile(input)
  const maxImages = preflightRequestImageCount(input, profile)
  if (input.checkNewMessageImageBytes) {
    assertRequestImageBytes(
      input.messages,
      resolveRequestImageByteBudget(input, profile, 'preflight')
    )
  }
  return maxImages
}

type ChatRequestReportRoute = Pick<
  RequestChatCompletionInput,
  'config' | 'profileId' | 'remoteProfile' | 'externalAgentSkill' | 'imageHistoryPolicy' | 'apiMode'
>

export type PreflightChatRequestReportsInput = Pick<
  RequestChatCompletionInput,
  'messages' | 'conversationId' | 'storageScope' | 'signal'
> &
  Partial<ChatRequestReportRoute> & {
    /** Bound on MAIN's verify and the manifest reads; the default is REPORT_PREFLIGHT_TIMEOUT_MS. */
    timeoutMs?: number
  }

/**
 * The page holds the conversation's send lock (or the edit form its Save) while MAIN verifies,
 * and MAIN may be rehashing files on a slow or disconnected network share. Past this bound the
 * send is refused and the draft is kept.
 */
export const REPORT_PREFLIGHT_TIMEOUT_MS = 30_000

const REPORT_PREFLIGHT_TIMED_OUT_FALLBACK =
  'Checking the report took too long. Your message was kept; try again.'
// i18next returns nothing, not the default value, before it is initialised.
const reportPreflightTimedOutMessage = (): string =>
  i18next.t('chat.report_check_timed_out', { defaultValue: REPORT_PREFLIGHT_TIMED_OUT_FALLBACK }) ||
  REPORT_PREFLIGHT_TIMED_OUT_FALLBACK

/** `signal` aborted by the caller's signal or after `timeoutMs`; `expired` tells which. */
const createPreflightDeadline = (outer: AbortSignal | undefined, timeoutMs: number) => {
  const controller = new AbortController()
  let expired = false
  const onOuterAbort = () => controller.abort(outer?.reason)
  if (outer?.aborted) onOuterAbort()
  else outer?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    expired = true
    controller.abort(createAbortError(reportPreflightTimedOutMessage()))
  }, timeoutMs)
  return {
    signal: controller.signal,
    expired: () => expired,
    dispose: () => {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuterAbort)
    }
  }
}

/**
 * The first stage of the request path for primary reports, run by the page before it gives up
 * the draft (video frames, blob persistence, the placeholder message): the synchronous shape
 * guards, MAIN's verify of every bound primary for this conversation, the projection onto what
 * MAIN vouched for and, when the route is given (`config`), the expansion the image history
 * policy selects with the image count re-check. The request path repeats all of it, so a
 * successful send reads each verified manifest twice (once here, once in the request);
 * nothing read here is passed on.
 *
 * Returns null, synchronously, when the messages hold no primary report: no bridge call, no
 * read, no extra await for ordinary sends. Synchronous guard failures throw synchronously;
 * every later failure rejects with the same messages as the request path.
 */
export const preflightChatRequestReports = (
  input: PreflightChatRequestReportsInput
): Promise<void> | null => {
  const routeInput = input.config
    ? projectRequestInputForTransport(input as RequestChatCompletionInput)
    : undefined
  const messages = routeInput?.messages ?? input.messages
  assertExplicitUserImageCount(messages.findLast((message) => message.role === 'user')?.attachments)
  assertNoUnverifiedPrimaryReports(messages)
  if (!messages.some((message) => message.attachments?.some(isPrimaryReportFileDescriptor))) {
    return null
  }
  let maxImages: number | undefined
  let imageByteBudget: RequestImageByteBudget | undefined
  if (routeInput) {
    validateCustomSkillForSend(routeInput.externalAgentSkill)
    const profile = resolveSelectedRequestProfile(routeInput)
    maxImages = preflightRequestImageCount(routeInput, profile)
    // The composer's byte check, now with the images of MAIN's verified manifests: a refusal
    // for their size comes here, before the draft is given up, not at the request entry.
    imageByteBudget = resolveRequestImageByteBudget(routeInput, profile, 'preflight')
  }
  const deadline = createPreflightDeadline(
    input.signal,
    Math.max(1, input.timeoutMs ?? REPORT_PREFLIGHT_TIMEOUT_MS)
  )
  return (async () => {
    try {
      const verifiedMessages = await verifyPrimaryReportBundles(messages, input, deadline.signal)
      if (!routeInput) return
      const { messages: preflightMessages, verifiedManifestImages } =
        await expandMessagesForImagePreflight(
          verifiedMessages,
          routeInput.imageHistoryPolicy,
          maxImages,
          deadline.signal
        )
      throwIfAborted(deadline.signal)
      assertRequestImageBytes(preflightMessages, imageByteBudget, verifiedManifestImages)
    } catch (error) {
      if (deadline.expired() && !input.signal?.aborted)
        throw new Error(reportPreflightTimedOutMessage())
      throw error
    } finally {
      deadline.dispose()
    }
  })()
}

const assertLocalProfileRevisionInput = (input: RequestChatCompletionInput): void => {
  if (input.expectedProfileRevision === undefined) return
  if (
    input.config.use_remote_llm ||
    input.externalAgentSkill?.type === 'agent' ||
    typeof input.profileId !== 'string' ||
    !input.profileId.trim() ||
    typeof input.expectedProfileRevision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.expectedProfileRevision)
  ) {
    throw new Error('Invalid local profile revision request.')
  }
}

const assertGoalProgressInput = (input: RequestChatCompletionInput): void => {
  if (input.goalProgressToken === undefined) return
  if (
    typeof input.goalProgressToken !== 'string' ||
    !input.goalProgressToken ||
    input.config.use_remote_llm ||
    input.externalAgentSkill ||
    input.skillRuntime ||
    input.sessionUrl ||
    input.isEdit ||
    input.imageRequest ||
    (input.imageGenerationOptions && input.imageGenerationOptions.enabled !== false) ||
    input.messages.some((message) => message.attachments?.length || message.hiddenContext)
  )
    throw new Error(
      'Goal progress sharing supports only the explicit plain local text request; no remote/skill/media/continuation fallback.'
    )
}
/**
 * Local diagnostics: tells the main process which send stage this renderer reached, so that a
 * renderer death can be placed in the send. Counts, sizes and enumerated names only (never text,
 * error messages, names or paths); it never changes the request or the visible status, and a
 * missing bridge is a no-op.
 */
const sendChatSendStage = (breadcrumb: ChatSendStageBreadcrumb): void => {
  try {
    const report =
      typeof window === 'undefined' ? undefined : window.appDiagnostics?.reportChatSendStage
    if (report) report(breadcrumb)
  } catch {
    // Diagnostics must never affect a send.
  }
}
type ChatSendStageMessages = Parameters<typeof summarizeChatSendStage>[1]
type ReportChatSendStage = (stage: ChatSendStage, messages: ChatSendStageMessages) => void
// Numbers the requests of this page, so that main can tell overlapping sends apart (a background
// request that ends must not hide an image send that is still running). Restarts with the page.
let chatSendSeq = 0
/**
 * One request's reporter. Every stage of the request carries the same number. A request that ends
 * with an error or an abort reports 'reply-failed' with the stage it had reached, the counts of
 * that stage and the error's enumerated name, so that main closes exactly this send; one that
 * failed before it reported anything reports nothing. The error itself is passed on untouched.
 */
const createChatSendStageReporter = () => {
  const sendSeq = ++chatSendSeq
  let last: ChatSendStageBreadcrumb | null = null
  const report: ReportChatSendStage = (stage, messages) => {
    try {
      last = summarizeChatSendStage(stage, messages, sendSeq)
    } catch {
      return
    }
    sendChatSendStage(last)
  }
  const fail = (error: unknown): never => {
    const failed = last ? failedChatSendStage(last, error) : null
    if (failed) sendChatSendStage(failed)
    throw error
  }
  return { report, fail }
}
export const requestChatCompletion = (
  input: RequestChatCompletionInput
): Promise<RequestChatCompletionResult> => {
  const stages = createChatSendStageReporter()
  return requestChatCompletionInStages(input, stages.report).catch(stages.fail)
}
const requestChatCompletionInStages = async (
  input: RequestChatCompletionInput,
  reportChatSendStage: ReportChatSendStage
): Promise<RequestChatCompletionResult> => {
  if (input.kohakuTerrarium !== undefined) {
    throw new Error(KT_PLAIN_REQUEST_ERROR)
  }
  if (
    input.teamMessageHop &&
    (input.config.use_remote_llm || input.externalAgentSkill?.type === 'agent')
  )
    throw new Error('Team messages require local transport.')
  if (
    input.threadEvent &&
    (input.config.use_remote_llm || input.externalAgentSkill || input.goalProgressToken)
  )
    throw new Error('Thread events require local transport.')
  assertLocalProfileRevisionInput(input)
  assertGoalProgressInput(input)
  validateCustomSkillForSend(input.externalAgentSkill)
  throwIfAborted(input.signal)
  const projectedInput = projectRequestInputForTransport(input)
  reportChatSendStage('request-start', projectedInput.messages)
  assertExplicitUserImageCount(
    projectedInput.messages.findLast((message) => message.role === 'user')?.attachments
  )
  // Shape only: refuse primary reports without a binding before any IPC, I/O or probe.
  assertNoUnverifiedPrimaryReports(projectedInput.messages)
  const profile = resolveSelectedRequestProfile(projectedInput)
  // Earlier turns' images are replaced by smaller copies before any count or size check.
  const requestInput = await downscaleHistoryImagesForInput(projectedInput, profile)
  const maxImages = preflightRequestImageCount(requestInput, profile)
  // Nothing is verified, read or sent for a request MAIN would refuse for the size of its
  // images: first from the descriptors, before MAIN's report verification.
  const imageByteBudget = resolveRequestImageByteBudget(requestInput, profile, 'unary')
  assertRequestImageBytes(requestInput.messages, imageByteBudget)
  // MAIN verifies every bound primary report before any manifest is read. Every later stage
  // (preflight expansion, probe, preparation and dispatch) sees only its projection.
  const verifiedInput = {
    ...requestInput,
    messages: await verifyPrimaryReportBundles(
      requestInput.messages,
      requestInput,
      requestInput.signal
    )
  }
  const {
    messages: preflightMessages,
    expandedIndexes,
    verifiedManifestImages
  } = await expandMessagesForImagePreflight(
    verifiedInput.messages,
    verifiedInput.imageHistoryPolicy,
    maxImages,
    verifiedInput.signal,
    { expandHistoryBundles: imageByteBudget !== undefined && !imageByteBudget.latestUserOnly }
  )
  throwIfAborted(verifiedInput.signal)
  // Again with the images of MAIN's verified report manifests, before any image is read.
  assertRequestImageBytes(preflightMessages, imageByteBudget, verifiedManifestImages)
  reportChatSendStage('images-checked', preflightMessages)

  const useNativeOpenAIFileSearch = supportsNativeOpenAIFileSearch(profile)
  const reportInlineCapability =
    !useNativeOpenAIFileSearch &&
    !verifiedInput.teamMember &&
    !verifiedInput.teamMessageHop &&
    verifiedInput.expectedProfileRevision === undefined &&
    hasPrimaryReportBundleInMessages(verifiedInput.messages)
      ? await ensureReportInlineCapability({
          ...verifiedInput,
          expectedProfileRevision: undefined,
          beforeLocalDispatch: undefined,
          onLocalDispatch: undefined
        })
      : null
  const requestMessages = await prepareMessagesForRequest(preflightMessages, {
    expandedReportBundleIndexes: expandedIndexes,
    reportInlineCharLimit: reportInlineCapability?.maxInlineChars,
    ...resolveManagedMediaRequestOptions(verifiedInput),
    imageHistoryPolicy: verifiedInput.imageHistoryPolicy,
    signal: verifiedInput.signal,
    skipInlineAttachmentSummary: (attachment) =>
      shouldSkipInlineAttachmentSummary(profile, attachment)
  })

  reportChatSendStage('request-built', requestMessages)
  const result = await dispatchChatCompletionRequest({
    ...verifiedInput,
    messages: requestMessages
  })
  reportChatSendStage('reply-finished', requestMessages)
  return result
}

export const requestChatCompletionStream = (
  input: RequestChatCompletionStreamInput
): Promise<RequestChatCompletionStreamResult> => {
  const stages = createChatSendStageReporter()
  return requestChatCompletionStreamInStages(input, stages.report).catch(stages.fail)
}
const requestChatCompletionStreamInStages = async (
  input: RequestChatCompletionStreamInput,
  reportChatSendStage: ReportChatSendStage
): Promise<RequestChatCompletionStreamResult> => {
  if (
    input.teamMessageHop &&
    (input.config.use_remote_llm || input.externalAgentSkill?.type === 'agent')
  )
    throw new Error('Team messages require local transport.')
  if (
    input.threadEvent &&
    (input.config.use_remote_llm || input.externalAgentSkill || input.goalProgressToken)
  )
    throw new Error('Thread events require local transport.')
  assertPlainKtRequest(input)
  assertLocalProfileRevisionInput(input)
  assertGoalProgressInput(input)
  validateCustomSkillForSend(input.externalAgentSkill)
  throwIfAborted(input.signal)
  const projectedInput = projectRequestInputForTransport(input)
  reportChatSendStage('request-start', projectedInput.messages)
  assertExplicitUserImageCount(
    projectedInput.messages.findLast((message) => message.role === 'user')?.attachments
  )
  // Shape only: refuse primary reports without a binding before any IPC, I/O or probe.
  assertNoUnverifiedPrimaryReports(projectedInput.messages)
  const profile = resolveSelectedRequestProfile(projectedInput)
  // Earlier turns' images are replaced by smaller copies before any count or size check.
  const requestInput = await downscaleHistoryImagesForInput(projectedInput, profile)
  const maxImages = preflightRequestImageCount(requestInput, profile)
  // Nothing is verified, read or sent for a request MAIN would refuse for the size of its
  // images: first from the descriptors, before MAIN's report verification.
  const imageByteBudget = resolveRequestImageByteBudget(requestInput, profile, 'stream')
  assertRequestImageBytes(requestInput.messages, imageByteBudget)
  // MAIN verifies every bound primary report before any manifest is read. Every later stage
  // (preflight expansion, probe, preparation and dispatch) sees only its projection.
  const verifiedInput = {
    ...requestInput,
    messages: await verifyPrimaryReportBundles(
      requestInput.messages,
      requestInput,
      requestInput.signal
    )
  }
  const {
    messages: preflightMessages,
    expandedIndexes,
    verifiedManifestImages
  } = await expandMessagesForImagePreflight(
    verifiedInput.messages,
    verifiedInput.imageHistoryPolicy,
    maxImages,
    verifiedInput.signal,
    { expandHistoryBundles: imageByteBudget !== undefined && !imageByteBudget.latestUserOnly }
  )
  throwIfAborted(verifiedInput.signal)
  // Again with the images of MAIN's verified report manifests, before any image is read.
  assertRequestImageBytes(preflightMessages, imageByteBudget, verifiedManifestImages)
  reportChatSendStage('images-checked', preflightMessages)

  const useNativeOpenAIFileSearch = supportsNativeOpenAIFileSearch(profile)
  const reportInlineCapability =
    !useNativeOpenAIFileSearch &&
    !verifiedInput.teamMember &&
    !verifiedInput.teamMessageHop &&
    verifiedInput.expectedProfileRevision === undefined &&
    !verifiedInput.kohakuTerrarium &&
    hasPrimaryReportBundleInMessages(verifiedInput.messages)
      ? await ensureReportInlineCapability({
          ...verifiedInput,
          expectedProfileRevision: undefined,
          beforeLocalDispatch: undefined,
          onLocalDispatch: undefined
        })
      : null
  const requestMessages = await prepareMessagesForRequest(preflightMessages, {
    expandedReportBundleIndexes: expandedIndexes,
    reportInlineCharLimit: reportInlineCapability?.maxInlineChars,
    ...resolveManagedMediaRequestOptions(verifiedInput),
    imageHistoryPolicy: verifiedInput.imageHistoryPolicy,
    signal: verifiedInput.signal,
    skipInlineAttachmentSummary: (attachment) =>
      shouldSkipInlineAttachmentSummary(profile, attachment)
  })

  reportChatSendStage('request-built', requestMessages)
  const result = await dispatchChatCompletionStreamRequest({
    ...verifiedInput,
    messages: requestMessages
  })
  reportChatSendStage('reply-finished', requestMessages)

  const normalizedResult = applySkillOutputModeContract(
    result.result,
    verifiedInput.skillRuntime?.execution?.outputMode
  )

  return {
    result: normalizedResult,
    response: normalizedResult.content
  }
}
