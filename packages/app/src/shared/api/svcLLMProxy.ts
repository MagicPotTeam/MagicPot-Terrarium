import type { AgentThreadTriggerListScope, AgentThreadTriggerView } from './agentThreadTrigger'
import type {
  AgentTeamActionReq,
  AgentTeamActionResp,
  AgentTeamImportReq,
  AgentTeamImportResp,
  AgentTeamListReq,
  AgentTeamListResp,
  AgentTeamRosterView,
  AgentTeamScope
} from './agentTeam'
import type {
  AgentTeamMessageClaim,
  AgentTeamMessageIntent,
  AgentTeamMessageQueueScope
} from './agentTeamMessage'
import type {
  AgentThreadEventClaim,
  AgentThreadEventDelivery,
  AgentThreadEventExpire,
  AgentThreadEventHold,
  AgentThreadEventListScope,
  AgentThreadEventOrigin,
  AgentThreadEventRelease,
  AgentThreadEventType,
  AgentThreadEventView
} from './agentThreadInbox'
import type {
  AgentThreadNotes,
  AgentArchiveQuery,
  ResolveAgentArchiveQueryReq
} from './agentThreadMemory'
import type {
  AgentGoalScope,
  AgentGoalScopeReq,
  AgentGoalShareReq,
  AgentGoalShare,
  AgentGoalMutationReq,
  AgentGoalMutationResult,
  AgentGoalView
} from './agentThreadGoal'
import type {
  AgentSkillScope,
  AgentSkillScopeReq,
  AgentSkillPreferenceReq,
  AgentSkillSessionList,
  AgentSkillPreferenceResult,
  AgentSkillShowReq,
  AgentSkillUserDetail
} from './agentThreadSkillSession'
import type {
  AgentHtmlApp,
  AgentHtmlReq,
  AgentHtmlStorageStatus,
  AgentHtmlSaved,
  AgentHtmlSaveReq,
  AgentHtmlSavedReq,
  AgentHtmlRestoreReq,
  AgentHtmlScope,
  AgentHtmlScopeReq
} from './agentThreadHtml'
import type {
  AgentSideStartReq,
  AgentSideContinueReq,
  AgentSideReq,
  AgentSideMutationReq,
  AgentSideSummary,
  AgentSideOpen
} from './agentThreadSide'
import type {
  AgentProcessJob,
  AgentProcessJobReq,
  AgentProcessReadReq,
  AgentProcessReadResult
} from './agentThreadProcessJob'
import type { AgentThreadJob, AgentThreadJobReq, AgentThreadJobReadReq } from './agentThreadJob'
import type { ThreadImageHistoryEntry } from '../llm/imageHistory'
import type { LLMRetryStatus } from '../llm/modelCapacityRetry'
import type {
  AgentThreadInteraction,
  AgentThreadInteractionScope,
  ResolveAgentThreadInteractionReq
} from './agentThreadInteraction'
import type { ManagedFirstRunPaneScopeReq } from './agentThreadManagedFirstRun'
// LLM 代理服务 API 定义
// 用于 AIEngine 实例之间的 LLM 请求转发

import { ServerStreaming } from './apiUtils/streaming'
import { ServiceDefSheet } from './apiUtils/serviceDefSheet'
import type { AgentRouteLike } from '@shared/agent'
import {
  LLMDeployment,
  LLMModelUse,
  LLMOpenAIApiMode,
  LLMProfileCallType,
  LLMProvider,
  TaggerProviderOption,
  TaggerRuntimeCacheScopeOption
} from '@shared/config/config'
import type {
  ImageRequestContract,
  LLMImageHistoryPolicy,
  OpenAIImageGenerationOptions,
  ToolHistoryEntry,
  LLMToolStatus
} from '@shared/llm/types'
import type {
  LLMReasoningEffort,
  ProviderAttachmentTransport
} from '@shared/llm/profileCapabilities'
import type { MediaReference } from '@shared/mediaReference'
import type { ReportBundleRole } from '@shared/reportBundle'
import type { LLMStructuredOutput } from '@shared/llm/structuredOutput'
import type { BinaryChunkFrame, BinaryChunkReference } from '../binaryChunkProtocol'

export type { LLMToolStatus } from '@shared/llm/types'

// ==================== 聊天相关类型 ====================

export type ChatAttachment = {
  type: 'image' | 'video' | 'model3d' | 'file'
  url: string // data URL 或 base64
  mimeType?: string
  fileName?: string
  relativePath?: string
  media?: MediaReference
  hiddenFromChatView?: boolean
  sizeBytes?: number
  sourceWidth?: number
  sourceHeight?: number
  /** Caller-requested image budget hint, not a guarantee of provider billing. */
  imageDetail?: 'low'
  ocrResult?: OCRResult
  finishReason?: 'stop' | 'length' | 'tool_call' | 'cancelled' | 'error'
  metadata?: Record<string, unknown>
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

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string
  reasoningContent?: string
  reasoningDurationMs?: number
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  hiddenContext?: string
  /** 生成此消息的模型名称（仅 assistant 消息，用于 UI 显示） */
  preferredDownloadBaseName?: string
  modelName?: string
  /** Renderer display metadata, separate from the text sent to the model. */
  responseInterrupted?: boolean
  /**
   * 'streaming' while the reply is being written (set on the placeholder, dropped by every
   * ending, which writes a new message). Still set when not live: the run was cut off by a
   * reload, a crash or quitting. Absent: finished, or stored before this field existed.
   */
  runState?: 'streaming'
  /** An injected thread event turn (display label only): rendered as an event, never as the user's
   * own message, consent or approval. The model sees the untrusted-data prefix in content. */
  threadEvent?: AgentThreadEventOrigin
  /** Structured tool-loop records persisted with assistant messages. */
  toolHistory?: ToolHistoryEntry[]
  /** Local-only marker: this user message was sent through KohakuTerrarium in this conversation.
   * Stored on disk for history comparison; never sent to a model. */
  ktUserKey?: string
  /** Local-only marker: this assistant reply came from KohakuTerrarium. Never sent to a model. */
  ktReply?: true
}

export type OCRBoundingBox = {
  id?: string
  x: number
  y: number
  width: number
  height: number
  page?: number
  label?: string
  confidence?: number
}

export type OCRTableCell = {
  id: string
  row: number
  col: number
  text: string
  confidence?: number
  bboxIds?: string[]
}

export type OCRTableSheet = {
  id: string
  name: string
  rows: number
  cols: number
  cells: OCRTableCell[]
}

export type OCRResult = {
  kind: 'text' | 'table' | 'document'
  text?: string
  sourceImageUrl?: string
  boxes?: OCRBoundingBox[]
  sheets?: OCRTableSheet[]
}

export type LLMChatSkillRuntimeBinding = {
  appId: string
  appName?: string
  transport?: string
  source?: string
  toolNames?: string[]
  resourceUris?: string[]
}

export type LLMChatSkillRuntime = {
  skillId?: string
  instructions?: {
    systemPrompt?: string
    userPrompt?: string
  }
  execution?: {
    mode?: string
    allowHistory?: boolean
    outputMode?: string
    fallbackStrategy?: string
    persistSessionUrl?: boolean
    contextMessageLimit?: number | 'all'
  }
  resources?: string[]
  scripts?: string[]
  bindings?: LLMChatSkillRuntimeBinding[]
  outputSchema?: Record<string, unknown>
}

export type LLMProfileScope = 'agent' | 'qapp'

// ==================== 请求/响应类型 ====================

/**
 * 聊天请求
 */
export type LLMTeamIdentity = { scope: string; thread: string; lead: string }
export type LLMTeamMember = LLMTeamIdentity & { member: string }

export type LLMChatReq = {
  /** Functional End check for controlled renderer; not an IPC authorization identity. */
  teamMember?: LLMTeamMember
  /** Controlled renderer reports a member-message hop (1 or 2); not an authorization boundary. */
  teamMessageHop?: 1 | 2
  /** The claim of the member message this request delivers (local MAIN only). MAIN records the start of
   * the request before it goes on and removes the field: never sent to a provider or a remote host. */
  teamMessageDelivery?: { id: string; lease: string }
  /** The claim of the thread event this turn runs (local MAIN only). MAIN records its start before the
   * request goes on and removes the field: never sent to a provider or a remote host. */
  threadEvent?: AgentThreadEventDelivery
  /** Set by MAIN on an admitted event turn: not the user's own turn, no consent and no approval. */
  threadEventOrigin?: AgentThreadEventType
  /** Request-scoped cancellation ownership; never forwarded as provider authority. */
  cancellationId?: string
  /** Local ordinary chat preference, consumed at MAIN ingress; not a tool or permission grant. */
  assistantPreset?: 'general'
  /** Main-issued identifier used to correlate Desktop, Bridge and Provider stages. */
  correlationId?: string
  messages: ChatMessage[]
  systemPrompt?: string
  reasoningEffort?: LLMReasoningEffort
  maxOutputTokens?: number
  /** Main-owned provider output hint; it does not authorize host execution. */
  structuredOutput?: LLMStructuredOutput
  temperature?: number
  imageGenerationOptions?: OpenAIImageGenerationOptions
  imageRequest?: ImageRequestContract
  imageHistoryPolicy?: LLMImageHistoryPolicy
  /** Local canvas image tool only. Never forward to a model, extension or remote proxy. */
  threadImageHistory?: (ThreadImageHistoryEntry | null)[]
  /** Local canvas review intent only, not permission to read an image. Never provider-facing. */
  threadImageReview?: 'last-output'
  /**
   * Run this turn in KohakuTerrarium. One stable key per user message, in order and ending with the
   * new one, only for comparing histories. Never forward to a model, extension or remote proxy.
   */
  kohakuTerrarium?: { userKeys: (string | null)[] }
  skillRuntime?: LLMChatSkillRuntime
  route?: AgentRouteLike
  /** 指定使用的模型配置 ID，如果不指定则使用服务端默认配置 */
  profileId?: string
  /** Main-issued one-use data-sharing token, never provider-facing authority. */
  goalProgressToken?: string
  /** Opaque main-issued revision for explicit consent to a model configuration snapshot. */
  expectedProfileRevision?: string
  /** Explicit comparison transport; local is for the authenticated receiving proxy, never recursive. */
  comparisonRouting?: 'configured' | 'local'
  /** Optional per-request override for OpenAI-compatible API routing. */
  apiMode?: LLMOpenAIApiMode
  profileScope?: LLMProfileScope
  /** 会话续传 URL（可选） */
  sessionUrl?: string
  /** 前端会话ID，用于稳定地映射后端 Playwright 窗口（可选） */
  conversationId?: string
  /** 是否是编辑已有提示词 */
  isEdit?: boolean
  /** 是否由重试/重新生成触发 */
  isRegenerate?: boolean
}

export type LLMChatResp = {
  content: string
  reasoningContent?: string
  /** 如果返回的是图片 URL */
  imageUrl?: string
  /** 会话续传 URL */
  sessionUrl?: string
  attachments?: ChatAttachment[]
  ocrResult?: OCRResult
  finishReason?: 'stop' | 'length' | 'tool_call' | 'cancelled' | 'error'
  metadata?: Record<string, unknown>
  usage?: {
    promptTokens?: number
    inputTextTokens?: number
    inputImageTokens?: number
    completionTokens?: number
    totalTokens?: number
  }
}

export type LLMChatOptions = {
  signal?: AbortSignal
}

/**
 * 流式聊天请求（用于实时显示生成内容）
 */
export type LLMChatStreamReq = LLMChatReq & {
  /** Renderer IPC only: route consistency, not authorization. MAIN strips it before dispatch. */
  expectedStreamDestination?: string
}

export type LLMChatStreamResp = {
  type: 'text-delta' | 'attachment' | 'session' | 'tool-status' | 'retry' | 'done' | 'error'
  retry?: LLMRetryStatus
  /** 增量内容 */
  delta: string
  reasoningDelta?: string
  reasoningContent?: string
  /** 是否完成 */
  done: boolean
  /** 完整内容（仅在 done=true 时有值） */
  fullContent?: string
  content?: string
  imageUrl?: string
  attachment?: ChatAttachment
  attachments?: ChatAttachment[]
  sessionUrl?: string
  ocrResult?: OCRResult
  finishReason?: 'stop' | 'length' | 'tool_call' | 'cancelled' | 'error'
  error?: string
  /** Reserved code for a helper-branded MAIN error; this does not prove that this request exceeded its limit. */
  errorCode?: 'PROVIDER_JSON_BUDGET_EXCEEDED'
  /** Sanitized diagnostic HTTP status from the main process, when available. */
  status?: number
  /** Bounded/redacted diagnostic body from the main process; never raw upstream content. */
  body?: string
  metadata?: Record<string, unknown>
  toolStatus?: LLMToolStatus
  usage?: {
    promptTokens?: number
    inputTextTokens?: number
    inputImageTokens?: number
    completionTokens?: number
    totalTokens?: number
  }
}

/** Deliberate local canvas action, separate from chat. References are hints, not read authority. */
export type LLMGenerateThreadImageReq = {
  scope: AgentThreadInteractionScope
  profileId: string
  prompt: string
  cancellationId: string
  referenceCount?: number
  threadImageHistory?: (ThreadImageHistoryEntry | null)[]
}

/** 获取可用的模型配置列表 */
export type LLMListProfilesReq = {
  includeConfigurationRevision?: boolean
  comparisonRouting?: 'configured' | 'local'
}

export type LLMListProfilesResp = {
  comparisonDestination?: { kind: 'local' } | { kind: 'remote'; origin: string }
  profiles: Array<{
    id: string
    /** Base config profile ID when `id` represents a model-specific composite selection. */
    base_profile_id?: string
    /** Opaque consent revision; absent when snapshot-pinned requests are unavailable. */
    configurationRevision?: string
    model_name: string
    /** Resolved standard API route; absent for extension-owned/local runtime routes. */
    provider?: LLMProvider
    /** Effective OpenAI wire mode, not the configured `auto` value. */
    api_mode?: Exclude<LLMOpenAIApiMode, 'auto'>
    /** Wire modes by request override; `default` keeps config, `auto` forces auto resolution. */
    openai_api_modes?: Record<'default' | LLMOpenAIApiMode, Exclude<LLMOpenAIApiMode, 'auto'>>
    call_type?: LLMProfileCallType
    auth_mode?: string
    deployment?: LLMDeployment
    model_use?: LLMModelUse
    context_window_tokens?: number
    context_budget_tokens?: number
    max_input_images?: number
    maxInputImages?: number
    max_images?: number
    maxImages?: number
    is_vision_model?: boolean
    is_ocr_model?: boolean
    /** Normalized declared capabilities, never inferred from model names. */
    attachment_transports?: ProviderAttachmentTransport[]
    preferred_attachment_transport?: ProviderAttachmentTransport
    supports_session_continuation?: boolean
    tagger_provider?: TaggerProviderOption
    tagger_endpoint?: string
    tagger_runtime_cache_scope?: TaggerRuntimeCacheScopeOption
    tagger_runtime_key?: string
  }>
}

/**
 * 服务器状态检查
 */
export type LLMServerStatusReq = {}

export type LLMServerStatusResp = {
  online: boolean
  version: string
  availableProfiles: number
}

/**
 * 远程 HTTP 请求代理（通过 main 进程的 net.fetch 发起，正确处理系统代理和 SSL）
 */
export type LLMRemoteFetchReq = {
  cancellationId?: string
  url: string
  method: 'GET' | 'POST'
  body?: string
  headers?: Record<string, string>
  timeoutMs?: number
  conversationId?: string
}

export type LLMRemoteFetchResp = {
  status: number
  statusText: string
  body: string
}

export type LLMExternalAgentStreamReq = {
  cancellationId?: string
  url: string
  method: 'POST'
  body?: string
  headers?: Record<string, string>
  timeoutMs?: number
  conversationId?: string
  runId?: string
}

export type LLMExternalAgentStreamResp = LLMChatStreamResp & {
  eventId?: string
  runId?: string
  terminal?: boolean
}

export type LLMCancelConversationReq = {
  conversationId: string
  /** When supplied, a delayed cancel cannot abort a later request in the same chat. */
  cancellationId?: string
}

export type LLMCancelConversationResp = {
  cancelled: boolean
}

// ==================== 服务定义 ====================

/**
 * LLM 代理服务
 *
 * 用于在 AIEngine 实例之间转发 LLM 请求
 * - 服务端：配置了 API Key，可以调用三大家 API
 * - 客户端：通过服务端转发请求，不需要本地配置 API Key
 */
export type LLMProxySvc = {
  /**
   * 发送聊天请求（非流式）
   */
  endTeam(req: LLMTeamIdentity): Promise<{ ended: true }>

  chat(req: LLMChatReq, options?: LLMChatOptions): Promise<LLMChatResp>

  /**
   * 发送聊天请求（流式）
   */
  chatStream(req: LLMChatStreamReq, resp: ServerStreaming<LLMChatStreamResp>): Promise<void>

  /** Explicit user-click image action; MAIN selects the saved image backend and never starts chat. */
  generateThreadImage(req: LLMGenerateThreadImageReq): Promise<LLMChatResp>

  /**
   * 获取可用的模型配置列表
   */
  listProfiles(req: LLMListProfilesReq): Promise<LLMListProfilesResp>

  /**
   * 检查服务器状态
   */
  serverStatus(req: LLMServerStatusReq): Promise<LLMServerStatusResp>

  /**
   * 远程 HTTP 请求代理（通过 main 进程发起，解决 renderer 跨域/SSL 问题）
   */
  remoteFetch(req: LLMRemoteFetchReq): Promise<LLMRemoteFetchResp>

  /**
   * Stream a configured external-agent endpoint without buffering the response.
   * The main process validates the endpoint and forwards only raw SSE/NDJSON
   * events; JSON-only responses use an explicit non-stream fallback event.
   */
  externalAgentStream(
    req: LLMExternalAgentStreamReq,
    resp: ServerStreaming<LLMExternalAgentStreamResp>
  ): Promise<void>

  /** Trusted local desktop only. A claim is a lease on a durable record (given out once), not a delivery. */
  listAgentTeamMessages(
    req: AgentTeamMessageQueueScope
  ): Promise<{ intents: AgentTeamMessageIntent[] }>
  claimAgentTeamMessage(req: AgentTeamMessageClaim): Promise<{ intent?: AgentTeamMessageIntent }>
  /** Trusted local desktop only. MAIN's roster of a team of the sender's own canvas thread; data only. */
  getAgentTeam(req: AgentTeamScope): Promise<{ team?: AgentTeamRosterView }>
  /** One-time, idempotent import of the renderer's legacy team fields; the fields are not changed. */
  importAgentTeam(req: AgentTeamImportReq): Promise<AgentTeamImportResp>
  /** Trusted local desktop only. Every team of the sender's own canvas thread, for showing and running members. */
  listAgentTeams(req: AgentTeamListReq): Promise<AgentTeamListResp>
  /** The user's own team commands; never called for a model or an event. */
  agentTeamAction(req: AgentTeamActionReq): Promise<AgentTeamActionResp>
  /** Trusted local desktop only. Queued thread events of the sender's own canvas thread route. */
  listAgentThreadEvents(req: AgentThreadEventListScope): Promise<{ events: AgentThreadEventView[] }>
  /** A claim is a lease on a durable event (given out once), not a delivery. */
  claimAgentThreadEvent(req: AgentThreadEventClaim): Promise<{ event?: AgentThreadEventView }>
  /** The claimed event's turn did not start: queued again. */
  releaseAgentThreadEvent(req: AgentThreadEventRelease): Promise<{ released: boolean }>
  /** The session was removed for good: its waiting events expire. */
  expireAgentThreadEvents(req: AgentThreadEventExpire): Promise<{ expired: number }>
  /** Stopped by the user (held) or resumed by the user's own send: durable, survives a restart. */
  setAgentThreadEventHold(req: AgentThreadEventHold): Promise<{ held: boolean }>
  /**
   * The user's /triggers command (trusted local desktop only): the conversation's installed
   * triggers, read-only. It never fires, edits or removes one.
   */
  listAgentTriggers(
    req: AgentThreadTriggerListScope
  ): Promise<{ triggers: AgentThreadTriggerView[] }>
  /** Conversation feedback, never operation approval. */
  getAgentNotes(req: AgentThreadInteractionScope): Promise<AgentThreadNotes>
  listAgentArchiveQueries(
    req: AgentThreadInteractionScope
  ): Promise<{ queries: AgentArchiveQuery[] }>
  resolveAgentArchiveQuery(req: ResolveAgentArchiveQueryReq): Promise<{ ok: true }>
  listAgentInteractions(
    req: AgentThreadInteractionScope
  ): Promise<{ interactions: AgentThreadInteraction[] }>
  resolveAgentInteraction(req: ResolveAgentThreadInteractionReq): Promise<void>

  prepareAgentGoalProgress(req: AgentGoalShareReq): Promise<AgentGoalShare>
  /** Retires an unclaimed share only; already-claimed does not cancel provider work. */
  retireAgentGoalProgress(
    req: AgentGoalScope & { token: string }
  ): Promise<{ status: 'retired' | 'already-claimed' | 'unknown' }>
  agentGoalScopeRevision(req: AgentThreadInteractionScope): Promise<{ revision: number }>
  setAgentGoalScope(req: AgentGoalScopeReq): Promise<{ documentToken?: string }>
  listAgentGoals(req: AgentGoalScope): Promise<AgentGoalView>
  /** Read-only thread goals snapshot authorized by the calling pane alone; never touches the /goal document binding. */
  agentGoalSnapshot(req: AgentThreadInteractionScope): Promise<AgentGoalView>
  mutateAgentGoal(req: AgentGoalMutationReq): Promise<AgentGoalMutationResult>
  /** Original-pane identity DATA only; no managed execution/approval entry is exposed. */
  managedFirstRunPaneRevision(req: AgentThreadInteractionScope): Promise<{ revision: number }>
  setManagedFirstRunPaneScope(req: ManagedFirstRunPaneScopeReq): Promise<{ documentToken?: string }>
  agentSkillScopeRevision(req: AgentThreadInteractionScope): Promise<{ revision: number }>
  setAgentSkillScope(req: AgentSkillScopeReq): Promise<{ documentToken?: string }>
  listAgentSessionSkills(req: AgentSkillScope): Promise<AgentSkillSessionList>
  showAgentSessionSkill(req: AgentSkillShowReq): Promise<AgentSkillUserDetail>
  setAgentSkillPreference(req: AgentSkillPreferenceReq): Promise<AgentSkillPreferenceResult>
  setAgentHtmlScope(req: AgentHtmlScopeReq): Promise<{ documentToken?: string }>
  saveAgentHtmlApp(req: AgentHtmlSaveReq): Promise<{ app: AgentHtmlApp; saved: AgentHtmlSaved }>
  listSavedAgentHtmlApps(req: AgentHtmlScope): Promise<{ apps: AgentHtmlSaved[] }>
  restoreAgentHtmlApp(req: AgentHtmlRestoreReq): Promise<{ app: AgentHtmlApp }>
  deleteSavedAgentHtmlApp(req: AgentHtmlSavedReq): Promise<void>
  agentHtmlStorageStatus(req: AgentHtmlScope): Promise<AgentHtmlStorageStatus>
  initializeAgentHtmlStorage(req: AgentHtmlScope): Promise<AgentHtmlStorageStatus>
  listAgentHtmlApps(req: AgentThreadInteractionScope): Promise<{ apps: AgentHtmlApp[] }>
  openAgentHtmlApp(req: AgentHtmlReq): Promise<{ app: AgentHtmlApp }>
  closeAgentHtmlApp(req: AgentHtmlReq): Promise<{ app: AgentHtmlApp }>
  listAgentSides(req: AgentThreadInteractionScope): Promise<{ branches: AgentSideSummary[] }>
  openAgentSide(req: AgentSideReq): Promise<AgentSideOpen>
  startAgentSide(req: AgentSideStartReq): Promise<{ branch: AgentSideSummary }>
  continueAgentSide(req: AgentSideContinueReq): Promise<{ branch: AgentSideSummary }>
  stopAgentSide(req: AgentSideMutationReq): Promise<{ branch: AgentSideSummary }>
  deleteAgentSide(req: AgentSideMutationReq): Promise<void>
  listAgentProcesses(req: AgentThreadInteractionScope): Promise<{ jobs: AgentProcessJob[] }>
  readAgentProcess(req: AgentProcessReadReq): Promise<AgentProcessReadResult>
  stopAgentProcess(req: AgentProcessJobReq): Promise<{ job: AgentProcessJob }>
  listAgentJobs(req: AgentThreadInteractionScope): Promise<{ jobs: AgentThreadJob[] }>
  readAgentJob(req: AgentThreadJobReadReq): Promise<{
    job: AgentThreadJob
    text: string
    nextOffset: number
    totalCharacters: number
    untrustedData: boolean
  }>
  stopAgentJob(req: AgentThreadJobReq): Promise<{ job: AgentThreadJob }>
  cancelConversation(req: LLMCancelConversationReq): Promise<LLMCancelConversationResp>
}

export const llmProxySvcDef: ServiceDefSheet<LLMProxySvc> = {
  endTeam: { type: 'unary' },
  chat: {
    type: 'unary',
    ipcResult: 'service-error'
  },
  chatStream: {
    type: 'serverStreaming'
  },
  generateThreadImage: { type: 'unary', ipcResult: 'service-error' },
  listProfiles: {
    type: 'unary'
  },
  serverStatus: {
    type: 'unary'
  },
  remoteFetch: {
    type: 'unary'
  },
  externalAgentStream: {
    type: 'serverStreaming'
  },
  prepareAgentGoalProgress: { type: 'unary' },
  retireAgentGoalProgress: { type: 'unary' },
  agentGoalScopeRevision: { type: 'unary' },
  setAgentGoalScope: { type: 'unary' },
  listAgentGoals: { type: 'unary' },
  agentGoalSnapshot: { type: 'unary' },
  mutateAgentGoal: { type: 'unary' },
  managedFirstRunPaneRevision: { type: 'unary' },
  setManagedFirstRunPaneScope: { type: 'unary' },
  agentSkillScopeRevision: { type: 'unary' },
  setAgentSkillScope: { type: 'unary' },
  listAgentSessionSkills: { type: 'unary' },
  showAgentSessionSkill: { type: 'unary' },
  setAgentSkillPreference: { type: 'unary' },
  setAgentHtmlScope: { type: 'unary' },
  saveAgentHtmlApp: { type: 'unary' },
  listSavedAgentHtmlApps: { type: 'unary' },
  restoreAgentHtmlApp: { type: 'unary' },
  deleteSavedAgentHtmlApp: { type: 'unary' },
  agentHtmlStorageStatus: { type: 'unary' },
  initializeAgentHtmlStorage: { type: 'unary' },
  listAgentHtmlApps: { type: 'unary' },
  openAgentHtmlApp: { type: 'unary' },
  closeAgentHtmlApp: { type: 'unary' },
  listAgentSides: { type: 'unary' },
  openAgentSide: { type: 'unary' },
  startAgentSide: { type: 'unary' },
  continueAgentSide: { type: 'unary' },
  stopAgentSide: { type: 'unary' },
  deleteAgentSide: { type: 'unary' },
  listAgentProcesses: { type: 'unary' },
  readAgentProcess: { type: 'unary' },
  stopAgentProcess: { type: 'unary' },
  listAgentJobs: { type: 'unary' },
  readAgentJob: { type: 'unary' },
  stopAgentJob: { type: 'unary' },
  listAgentTeamMessages: { type: 'unary' },
  claimAgentTeamMessage: { type: 'unary' },
  getAgentTeam: { type: 'unary' },
  importAgentTeam: { type: 'unary' },
  listAgentTeams: { type: 'unary' },
  agentTeamAction: { type: 'unary' },
  listAgentThreadEvents: { type: 'unary' },
  claimAgentThreadEvent: { type: 'unary' },
  releaseAgentThreadEvent: { type: 'unary' },
  expireAgentThreadEvents: { type: 'unary' },
  setAgentThreadEventHold: { type: 'unary' },
  listAgentTriggers: { type: 'unary' },
  getAgentNotes: { type: 'unary' },
  listAgentArchiveQueries: { type: 'unary' },
  resolveAgentArchiveQuery: { type: 'unary' },
  listAgentInteractions: { type: 'unary' },
  resolveAgentInteraction: { type: 'unary' },
  cancelConversation: {
    type: 'unary'
  }
}
