import type { ChatAttachment, LLMChatReq } from '@shared/api/svcLLMProxy'
import type { LLMAPIProfile } from '@shared/config/config'
import {
  isOpencodeZenUrl,
  isRunnableProfile,
  resolveProfileModelUse,
  resolveProfileProvider,
  validateProviderBaseUrl
} from '@shared/llm'
import { chatCompletionsEndpoint, resolveOpenAIClientApiMode } from '@shared/llm/clients'
import type { KtContentPart, KtModelRoute } from '@magicpot/terrarium-core'

export type KtChatRequest = Readonly<{
  content: KtContentPart[]
  model: KtModelRoute
  contextTokens: number
}>

type AttachmentSnapshot = Readonly<{
  type: ChatAttachment['type']
  url: string
  fileName: string | undefined
}>

type UserMessageSnapshot = Readonly<{
  text: string
  attachments: readonly AttachmentSnapshot[]
}>

const DEFAULT_CONTEXT_TOKENS = 128_000
const MAX_USER_KEYS = 10_000
const MAX_USER_KEY_LENGTH = 256

export function parseKtUserKeys(value: unknown): (string | null)[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('userKeys must be a non-empty array of strings or null.')
  }
  if (value.length > MAX_USER_KEYS) {
    throw new Error('userKeys cannot contain more than 10000 entries.')
  }
  const keys: (string | null)[] = []
  for (const item of value) {
    if (item === null) {
      keys.push(null)
      continue
    }
    if (typeof item !== 'string' || item.length < 1 || item.length > MAX_USER_KEY_LENGTH) {
      throw new Error('Each userKeys entry must be null or a string of 1 to 256 characters.')
    }
    keys.push(item)
  }
  if (keys[keys.length - 1] === null) {
    throw new Error('The last userKeys entry cannot be null.')
  }
  return keys
}

const snapshotAttachments = (
  attachments: readonly ChatAttachment[] | undefined
): readonly AttachmentSnapshot[] => {
  if (attachments === undefined) return []
  const snapshots: AttachmentSnapshot[] = []
  for (const attachment of attachments) {
    snapshots.push({
      type: attachment.type,
      url: typeof attachment.url === 'string' ? attachment.url : '',
      fileName:
        typeof attachment.fileName === 'string' && attachment.fileName.length > 0
          ? attachment.fileName
          : undefined
    })
  }
  return snapshots
}

const contentForMessage = (message: UserMessageSnapshot): KtContentPart[] => {
  const parts: KtContentPart[] = []
  if (message.text.length > 0) {
    parts.push({ type: 'text', text: message.text })
  }
  for (const attachment of message.attachments) {
    if (attachment.type === 'image' && attachment.url.startsWith('data:image/')) {
      parts.push({ type: 'image_url', image_url: { url: attachment.url } })
      continue
    }
    const label = attachment.fileName === undefined ? attachment.type : attachment.fileName
    parts.push({ type: 'text', text: `[Attachment not included: ${label}]` })
  }
  return parts
}

/** Which model a profile means to KohakuTerrarium. Throws when it cannot use it. */
export function resolveKtModel(
  profile: LLMAPIProfile,
  apiModeOverride?: LLMChatReq['apiMode']
): Pick<KtChatRequest, 'model' | 'contextTokens'> {
  if (profile.auth_mode && profile.auth_mode !== 'api_key') {
    throw new Error('KohakuTerrarium supports only API-key authentication.')
  }
  const baseUrl = typeof profile.base_url === 'string' ? profile.base_url : ''
  validateProviderBaseUrl(baseUrl)
  if (isOpencodeZenUrl(baseUrl)) {
    throw new Error('opencode Zen models are not supported with KohakuTerrarium.')
  }
  const modelName = typeof profile.model_name === 'string' ? profile.model_name : ''
  if (modelName.trim().length === 0) {
    throw new Error('The selected model profile is missing a model name.')
  }
  if (!isRunnableProfile(profile)) {
    throw new Error('The selected model profile is missing an API key.')
  }
  const rawApiKey = typeof profile.api_key === 'string' ? profile.api_key : ''
  const apiKey = rawApiKey.trim().length === 0 ? '' : rawApiKey
  if (resolveProfileProvider(profile) !== 'openai') {
    throw new Error('The selected model profile is not OpenAI-compatible.')
  }

  const effectiveProfile = apiModeOverride ? { ...profile, api_mode: apiModeOverride } : profile
  const modelUse = resolveProfileModelUse(effectiveProfile)
  const codexGateway = profile.call_type === 'cliproxyapi' || profile.call_type === 'codex'
  const apiMode = resolveOpenAIClientApiMode(baseUrl, modelName, {
    apiMode: codexGateway ? 'responses' : effectiveProfile.api_mode,
    modelUse,
    callType: profile.call_type
  })
  if (apiMode !== 'chat-completions') {
    throw new Error('The selected model profile does not use the Chat Completions API.')
  }

  const contextTokens =
    typeof profile.context_window_tokens === 'number' &&
    Number.isInteger(profile.context_window_tokens) &&
    profile.context_window_tokens > 0
      ? profile.context_window_tokens
      : DEFAULT_CONTEXT_TOKENS

  const model: KtModelRoute = {
    endpoint: chatCompletionsEndpoint(baseUrl),
    apiKey,
    model: modelName
  }

  return { model, contextTokens }
}

export function prepareKtChatRequest(input: {
  req: LLMChatReq
  profile: LLMAPIProfile
  missed: number
}): KtChatRequest {
  const { req, profile, missed } = input
  if (typeof missed !== 'number' || !Number.isInteger(missed) || missed < 0) {
    throw new Error('missed must be a non-negative integer.')
  }

  if (req.isEdit === true) {
    throw new Error('Editing messages is not supported with KohakuTerrarium.')
  }
  if (req.isRegenerate === true) {
    throw new Error('Regenerating messages is not supported with KohakuTerrarium.')
  }

  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    throw new Error('The last message must be a user message.')
  }
  const lastMessage = req.messages[req.messages.length - 1]
  if (lastMessage === undefined || lastMessage.role !== 'user') {
    throw new Error('The last message must be a user message.')
  }

  const lastAttachments = lastMessage.attachments ?? []
  for (const attachment of lastAttachments) {
    if (attachment.type !== 'image') {
      throw new Error('Only image attachments are supported with KohakuTerrarium.')
    }
    if (typeof attachment.url !== 'string' || !attachment.url.startsWith('data:image/')) {
      throw new Error('Image attachments must use a data:image/ URL.')
    }
  }
  const lastText = typeof lastMessage.content === 'string' ? lastMessage.content : ''
  if (lastText.length === 0 && lastAttachments.length === 0) {
    throw new Error('The last user message has no text or images.')
  }

  const { model, contextTokens } = resolveKtModel(profile, req.apiMode)

  if (req.structuredOutput !== undefined) {
    throw new Error('Structured output is not supported with KohakuTerrarium.')
  }
  if (req.goalProgressToken !== undefined) {
    throw new Error('Goal progress is not supported with KohakuTerrarium.')
  }
  if (req.teamMember !== undefined) {
    throw new Error('Team member requests are not supported with KohakuTerrarium.')
  }
  if (req.threadEventOrigin !== undefined) {
    throw new Error('Thread event requests are not supported with KohakuTerrarium.')
  }
  if (req.threadImageReview !== undefined) {
    throw new Error('Thread image review is not supported with KohakuTerrarium.')
  }

  const userMessages: UserMessageSnapshot[] = []
  for (const message of req.messages) {
    if (message.role !== 'user') continue
    userMessages.push({
      text: typeof message.content === 'string' ? message.content : '',
      attachments: snapshotAttachments(message.attachments)
    })
  }
  const selectedCount = missed + 1
  if (userMessages.length < selectedCount) {
    throw new Error(
      'The request does not include enough user messages for the requested missed count.'
    )
  }
  const content: KtContentPart[] = []
  for (const message of userMessages.slice(userMessages.length - selectedCount)) {
    content.push(...contentForMessage(message))
  }

  return { content, model, contextTokens }
}
