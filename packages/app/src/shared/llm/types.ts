import type { LLMRetryStatus } from './modelCapacityRetry'
import type { LLMFunctionCall, LLMFunctionTool, LLMToolTurn } from './nativeTools'
import type { OCRResult } from '@shared/api/svcLLMProxy'
import type { AgentThreadEventOrigin } from '@shared/api/agentThreadInbox'
import type { ImageRequestContract } from './imageRequestContract'
export type { ImageRequestContract } from './imageRequestContract'
import type { MediaReference } from '@shared/mediaReference'
import type { ReportBundleRole } from '@shared/reportBundle'
import type { LLMReasoningEffort } from './profileCapabilities'
import type { LLMStructuredOutput } from './structuredOutput'
export type { LLMStructuredOutput } from './structuredOutput'
import type { BinaryChunkFrame, BinaryChunkReference } from '../binaryChunkProtocol'
import type { ModelInvocationContract } from './modelInvocationContract'

/**
 * Shared LLM types used by both main process and renderer process.
 */

/** Attachment in a chat message (image, video, 3D model, generic file, etc.) */
export interface ChatAttachment {
  type: 'image' | 'video' | 'model3d' | 'file'
  url: string
  mimeType?: string
  fileName?: string
  relativePath?: string
  media?: MediaReference
  hiddenFromChatView?: boolean
  metadata?: Record<string, unknown>
  sizeBytes?: number
  sourceWidth?: number
  sourceHeight?: number
  /** Caller-requested image budget hint, not a guarantee of provider billing. */
  imageDetail?: 'low'
  ocrResult?: OCRResult
  reportBundleId?: string
  reportBundleRole?: ReportBundleRole
  reportBundleRefName?: string
  reportBundleManifestUrl?: string
  reportBundleLabel?: string
  /** Optional pre-discovered image count for a provider-owned report bundle; no I/O is implied. */
  reportBundleImageCount?: number
  /**
   * MAIN-issued bearer secret for a registered primary report (see shared/reportBundle.ts).
   * Only MAIN's verification honours it; it must never enter prompt text, logs or errors.
   */
  reportBundleBinding?: string
  /** Optional content-addressed binary payload used at the main-process LLM boundary. */
  binary?: {
    transport: 'chunked-binary-v1'
    reference: BinaryChunkReference
    chunks: BinaryChunkFrame[]
  }
}

export type ToolHistoryEntry = {
  runId: string
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  content?: string
  error?: string
  metadata?: Record<string, unknown>
}

export type LLMToolStatus = {
  runId: string
  toolCallId: string
  toolName: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
}

/** A single chat message */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  reasoningContent?: string
  reasoningDurationMs?: number
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  hiddenContext?: string
  preferredDownloadBaseName?: string
  modelName?: string
  /** Local display state; never add transport diagnostics to assistant prose. */
  responseInterrupted?: boolean
  /** See ChatMessage.runState in svcLLMProxy: set while the reply is being written. */
  runState?: 'streaming'
  /** See ChatMessage.threadEvent in svcLLMProxy: an injected thread event turn (display label). */
  threadEvent?: AgentThreadEventOrigin
  /** Structured tool-loop records persisted separately from visible assistant prose. */
  toolHistory?: ToolHistoryEntry[]
}

/** Parameters for prompt generation (renderer-only feature) */
export interface GeneratePromptParams {
  prompt: string
  systemPrompt?: string
  imageObjUrl?: string
}

export type LLMChatFinishReason = 'stop' | 'length' | 'tool_call' | 'cancelled' | 'error'

export type LLMChatMetadata = Record<string, unknown>

/** The Agent loop budget that ended a turn. The turn is then answered by one final model call
 * without tools, returned with finishReason 'length' and metadata.limitReached set to this value. */
export type LLMAgentLoopLimit = 'tool_calls' | 'model_steps' | 'transcript'

export type LLMChatTokenUsage = {
  promptTokens?: number
  inputTextTokens?: number
  inputImageTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export type LLMImageHistoryPolicy = 'latest-user-turn' | 'all'

export interface LLMChatResult {
  toolCalls?: LLMFunctionCall[]
  toolResponseItems?: Record<string, unknown>[]
  content: string
  reasoningContent?: string
  imageUrl?: string
  sessionUrl?: string
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  finishReason?: LLMChatFinishReason
  metadata?: LLMChatMetadata
  usage?: LLMChatTokenUsage
}

export interface LLMDeltaEvent {
  type: 'text-delta' | 'attachment' | 'session' | 'tool-status' | 'retry' | 'done' | 'error'
  retry?: LLMRetryStatus
  delta?: string
  reasoningDelta?: string
  attachment?: ChatAttachment
  sessionUrl?: string
  content?: string
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  finishReason?: LLMChatFinishReason
  error?: string
  metadata?: LLMChatMetadata
  toolStatus?: LLMToolStatus
}

export type OpenAIImageGenerationAction = 'auto' | 'generate' | 'edit'
export type OpenAIImageGenerationBackground = 'auto' | 'opaque' | 'transparent'
export type OpenAIImageGenerationOutputFormat = 'png' | 'webp' | 'jpeg'
export type OpenAIImageGenerationQuality = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface OpenAIImageGenerationOptions {
  action?: OpenAIImageGenerationAction
  model?: string
  background?: OpenAIImageGenerationBackground
  enabled?: boolean
  outputFormat?: OpenAIImageGenerationOutputFormat
  quality?: OpenAIImageGenerationQuality
  size?: string
}

export type VideoGenerationJsonPrimitive = string | number | boolean | null
export type VideoGenerationJsonValue =
  | VideoGenerationJsonPrimitive
  | VideoGenerationJsonValue[]
  | { [key: string]: VideoGenerationJsonValue }
export type VideoGenerationJsonObject = { [key: string]: VideoGenerationJsonValue }

export type VideoGenerationMode = 'std' | 'pro' | '4k'
export type VideoGenerationSound = 'on' | 'off'
export type VideoGenerationDurationMode = 'fixed' | 'adaptive'
export type VideoGenerationCameraPreset =
  'none' | 'down_back' | 'forward_up' | 'right_turn_forward' | 'left_turn_forward'
export type VideoGenerationCameraControlType = 'simple' | VideoGenerationCameraPreset
export interface VideoGenerationCameraSimpleControls {
  horizontal?: number
  vertical?: number
  pan?: number
  tilt?: number
  roll?: number
  zoom?: number
}
export interface VideoGenerationCameraControl {
  type: VideoGenerationCameraControlType
  config?: VideoGenerationCameraSimpleControls
}
export type VideoGenerationImageReferenceRole = 'first_frame' | 'last_frame' | 'reference_image'
export type VideoGenerationVideoReferenceRole =
  'video' | 'source_video' | 'reference_video' | 'video_reference'
export type VideoGenerationAudioReferenceRole =
  'audio' | 'source_audio' | 'reference_audio' | 'audio_reference' | 'voiceover' | 'music'
export type VideoGenerationReferenceRole =
  | VideoGenerationImageReferenceRole
  | VideoGenerationVideoReferenceRole
  | VideoGenerationAudioReferenceRole
export interface VideoGenerationReferenceRoles {
  image?: VideoGenerationImageReferenceRole | VideoGenerationImageReferenceRole[]
  video?: VideoGenerationVideoReferenceRole | VideoGenerationVideoReferenceRole[]
  audio?: VideoGenerationAudioReferenceRole | VideoGenerationAudioReferenceRole[]
}

export interface VideoGenerationOptions {
  aspectRatio?: string
  duration?: number
  durationMode?: VideoGenerationDurationMode
  negativePrompt?: string
  cfgScale?: number
  mode?: VideoGenerationMode
  sound?: VideoGenerationSound
  watermark?: boolean
  callbackUrl?: string
  externalTaskId?: string
  advancedJson?: string | VideoGenerationJsonObject
  requestOverride?: VideoGenerationJsonObject
  cameraPreset?: VideoGenerationCameraPreset
  cameraControl?: VideoGenerationCameraControl
  cameraSimpleControls?: VideoGenerationCameraSimpleControls
  resolution?: string
  frames?: number
  generateAudio?: boolean
  returnLastFrame?: boolean
  referenceRole?: VideoGenerationReferenceRole
  referenceRoles?: VideoGenerationReferenceRoles
  videoReferenceRole?: VideoGenerationVideoReferenceRole
  audioReferenceRole?: VideoGenerationAudioReferenceRole
}

export interface LLMChatParams {
  /** Main-issued identifier propagated to provider requests for end-to-end diagnostics. */
  correlationId?: string
  /** Main-selected native tools; not renderer-supplied execution authority. */
  tools?: LLMFunctionTool[]
  toolTurns?: LLMToolTurn[]
  /** Main-owned interactive Agent policy, not a permission or remote retry directive. */
  retryCapacity?: boolean
  /** MAIN-only review of a selected image: no discovery, auth refresh, tools or replay. */
  readOnlyImageReview?: true
  /** Main-owned isolated helper mode: forbid provider-hosted tools/uploads/media. */
  disableProviderTools?: boolean
  /** Main-owned ordinary image tool routing: suppress text-intent auto-generation only. */
  disableAutomaticImageGeneration?: boolean
  messages: ChatMessage[]
  systemPrompt?: string
  reasoningEffort?: LLMReasoningEffort
  maxOutputTokens?: number
  temperature?: number
  imageGenerationOptions?: OpenAIImageGenerationOptions
  imageRequest?: ImageRequestContract
  imageHistoryPolicy?: LLMImageHistoryPolicy
  videoGenerationOptions?: VideoGenerationOptions
  signal?: AbortSignal
  sessionUrl?: string
  conversationId?: string
  onDelta?: (event: LLMDeltaEvent) => void
  /** Optional provider-native JSON output hint; callers still validate the result. */
  structuredOutput?: LLMStructuredOutput
  /** Main-issued provider-neutral invocation metadata; never carries model input. */
  invocation?: ModelInvocationContract
}

const LLM_CHAT_FINISH_REASONS = new Set<LLMChatFinishReason>([
  'stop',
  'length',
  'tool_call',
  'cancelled',
  'error'
])

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const isImageUrlContent = (value: string): boolean => {
  const trimmed = value.trim()
  if (!trimmed) {
    return false
  }

  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return false
    }

    const pathname = parsed.pathname.toLowerCase()
    return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].some((extension) =>
      pathname.includes(extension)
    )
  } catch {
    return false
  }
}

export const parseStructuredLLMChatResult = (content: string): LLMChatResult | null => {
  const trimmed = content.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!isPlainRecord(parsed)) {
      return null
    }

    const hasKnownShape =
      typeof parsed.content === 'string' ||
      typeof parsed.imageUrl === 'string' ||
      typeof parsed.sessionUrl === 'string' ||
      Array.isArray(parsed.attachments) ||
      isPlainRecord(parsed.ocrResult) ||
      typeof parsed.finishReason === 'string' ||
      isPlainRecord(parsed.metadata)

    if (!hasKnownShape) {
      return null
    }

    return {
      content: typeof parsed.content === 'string' ? parsed.content : '',
      ...(typeof parsed.imageUrl === 'string' ? { imageUrl: parsed.imageUrl } : {}),
      ...(typeof parsed.sessionUrl === 'string' ? { sessionUrl: parsed.sessionUrl } : {}),
      ...(Array.isArray(parsed.attachments)
        ? { attachments: parsed.attachments as ChatAttachment[] }
        : {}),
      ...(isPlainRecord(parsed.ocrResult) ? { ocrResult: parsed.ocrResult as OCRResult } : {}),
      ...(typeof parsed.finishReason === 'string' &&
      LLM_CHAT_FINISH_REASONS.has(parsed.finishReason as LLMChatFinishReason)
        ? { finishReason: parsed.finishReason as LLMChatFinishReason }
        : {}),
      ...(isPlainRecord(parsed.metadata) ? { metadata: parsed.metadata as LLMChatMetadata } : {}),
      ...(isPlainRecord(parsed.usage) ? { usage: parsed.usage as LLMChatTokenUsage } : {})
    }
  } catch {
    return null
  }
}

export const normalizeLLMChatResult = (value: string | LLMChatResult): LLMChatResult => {
  if (typeof value !== 'string') {
    return {
      content: typeof value.content === 'string' ? value.content : '',
      ...(typeof value.reasoningContent === 'string'
        ? { reasoningContent: value.reasoningContent }
        : {}),
      ...(Array.isArray(value.toolCalls) ? { toolCalls: value.toolCalls } : {}),
      ...(Array.isArray(value.toolResponseItems)
        ? { toolResponseItems: value.toolResponseItems }
        : {}),
      ...(typeof value.imageUrl === 'string' ? { imageUrl: value.imageUrl } : {}),
      ...(typeof value.sessionUrl === 'string' ? { sessionUrl: value.sessionUrl } : {}),
      ...(Array.isArray(value.attachments) ? { attachments: value.attachments } : {}),
      ...(value.ocrResult ? { ocrResult: value.ocrResult } : {}),
      ...(value.finishReason ? { finishReason: value.finishReason } : {}),
      ...(value.metadata ? { metadata: value.metadata } : {}),
      ...(value.usage ? { usage: value.usage } : {})
    }
  }

  const structured = parseStructuredLLMChatResult(value)
  if (structured) {
    return structured
  }

  if (isImageUrlContent(value)) {
    return {
      content: '',
      imageUrl: value.trim()
    }
  }

  return {
    content: value
  }
}

/** Common LLM client interface chat only (shared) */
export interface LLMCli {
  /** Transport opt-in for one inline user image, hosted/local tools off, text output only.
   * Not evidence that an arbitrary upstream model supports vision. */
  readonly supportsToolFreeImageReview?: boolean
  /** Exact model POST endpoint, declared without discovery by this client, never by chat IPC. */
  readonly toolFreeImageReviewEndpoint?: string
  /** Explicit opt-in: fresh stateless turns, honoring disableProviderTools and cancellation. */
  readonly supportsIsolatedReadOnlyTurns?: boolean
  /** Independent opt-in: bounded stateless text turns, provider-hosted tools off,
   * supplied calls returned to MAIN for validation. Grants no execution/write authority. */
  readonly supportsIsolatedMainToolTurns?: boolean
  readonly supportsNativeTools?: boolean
  chat(params: LLMChatParams): Promise<LLMChatResult>
}

/** Extended LLM client interface with generatePrompt (renderer-only) */
export interface LLMCliWithPrompt extends LLMCli {
  generatePrompt(params: GeneratePromptParams): Promise<string>
}
