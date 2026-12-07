import type { ChatCapabilityProfile } from '@shared/llm'
import type { ChatMessage } from '../QuickAppPage/QAppExecutePanel/qAppExecuteInputs/api/LLM'
import { estimateTextTokenCount } from './chatContextCompression'

export type ChatContextTokenCalibration = {
  textRatios: number[]
  imageRatios: number[]
  aggregateRatios?: number[]
}

export const buildChatContextTokenCalibrationFingerprint = (scope: {
  profileId?: string | null
  profile?: ChatCapabilityProfile | null
  imageHistoryPolicy?: 'latest-user-turn' | 'all'
}): string =>
  JSON.stringify({
    profileId: String(scope.profileId || '').trim(),
    provider: String(scope.profile?.provider || '').trim(),
    deployment: String(scope.profile?.deployment || '').trim(),
    callType: String(scope.profile?.call_type || '').trim(),
    baseUrl: String(scope.profile?.base_url || '').trim(),
    model: String(scope.profile?.model_name || '').trim(),
    attachmentTransports: [
      ...((scope.profile as { attachment_transports?: string[] } | null | undefined)
        ?.attachment_transports || [])
    ]
      .map(String)
      .sort(),
    preferredAttachmentTransport: String(
      (scope.profile as { preferred_attachment_transport?: string } | null | undefined)
        ?.preferred_attachment_transport || ''
    ).trim(),
    imageHistoryPolicy: scope.imageHistoryPolicy || 'latest-user-turn'
  })

export const resetChatContextTokenCalibration = (
  items: Map<string, ChatContextTokenCalibration>,
  fingerprint?: string
): void => {
  if (fingerprint) items.delete(fingerprint)
  else items.clear()
}
const boundedRatio = (actual: number, estimated: number): number | null =>
  Number.isFinite(actual) && actual >= 0 && Number.isFinite(estimated) && estimated > 0
    ? Math.min(2, Math.max(1, actual / estimated))
    : null
export const recordChatContextTokenObservation = (
  calibration: ChatContextTokenCalibration | undefined,
  observation: {
    estimatedTextTokens: number
    estimatedImageTokens: number
    actualInputTextTokens?: number
    actualInputImageTokens?: number
    actualInputTokens?: number
  }
): ChatContextTokenCalibration => {
  const next: ChatContextTokenCalibration = {
    textRatios: [...(calibration?.textRatios || [])],
    imageRatios: [...(calibration?.imageRatios || [])],
    ...(calibration?.aggregateRatios ? { aggregateRatios: [...calibration.aggregateRatios] } : {})
  }
  const text =
    observation.actualInputTextTokens === undefined
      ? null
      : boundedRatio(observation.actualInputTextTokens, observation.estimatedTextTokens)
  const image =
    observation.actualInputImageTokens === undefined
      ? null
      : boundedRatio(observation.actualInputImageTokens, observation.estimatedImageTokens)
  if (text !== null) next.textRatios.push(text)
  if (image !== null) next.imageRatios.push(image)
  if (text === null && image === null && observation.actualInputTokens !== undefined) {
    const aggregate = boundedRatio(
      observation.actualInputTokens,
      observation.estimatedTextTokens + observation.estimatedImageTokens
    )
    if (aggregate !== null) next.aggregateRatios = [...(next.aggregateRatios || []), aggregate]
  }
  next.textRatios = next.textRatios.slice(-8)
  next.imageRatios = next.imageRatios.slice(-8)
  if (next.aggregateRatios) next.aggregateRatios = next.aggregateRatios.slice(-8)
  return next
}
const multiplier = (values?: readonly number[]): number =>
  values?.length ? Math.max(...values) : 1
export const estimateChatMessageImageTokenCount = (message: ChatMessage): number =>
  (message.attachments || []).reduce((total, attachment) => {
    if (attachment.type !== 'image') return total
    const width = attachment.sourceWidth || attachment.media?.width
    const height = attachment.sourceHeight || attachment.media?.height
    if (width && height) return total + 85 + Math.ceil(width / 512) * Math.ceil(height / 512) * 170
    const bytes = attachment.sizeBytes || attachment.media?.sizeBytes
    return total + (bytes ? Math.max(85, Math.ceil(bytes / 1024) * 8) : 1024)
  }, 0)
const computeChatMessageRawTextTokenCount = (message: ChatMessage): number =>
  10 +
  estimateTextTokenCount(message.content) +
  estimateTextTokenCount(message.hiddenContext) +
  (message.attachments || [])
    .filter((a) => a.type !== 'image')
    .reduce(
      (n, a) =>
        n +
        estimateTextTokenCount(
          [a.type, a.fileName, a.mimeType, a.ocrResult?.text].filter(Boolean).join(' ')
        ),
      0
    )

/**
 * The raw text term of a message, cached per message object because the context meter
 * re-estimates the whole history on every streamed token. An entry is reused only when every
 * value the term is computed from is still identical (`===`), so a message or attachment that
 * was changed in place is estimated again. Only the text term is cached; the image term is
 * cheap arithmetic and is always computed fresh.
 */
type RawTextTokenCacheEntry = { inputs: unknown[]; text: number }
const rawTextTokenCache = new WeakMap<object, RawTextTokenCacheEntry>()
const ATTACHMENT_TEXT_INPUT_COUNT = 4

const collectRawTextTokenInputs = (message: ChatMessage): unknown[] => {
  const inputs: unknown[] = [message.content, message.hiddenContext]
  for (const a of message.attachments || []) {
    inputs.push(a.type, a.fileName, a.mimeType, a.ocrResult?.text)
  }
  return inputs
}

const rawTextTokenInputsMatch = (message: ChatMessage, inputs: readonly unknown[]): boolean => {
  const attachments = message.attachments || []
  if (
    !Array.isArray(attachments) ||
    inputs.length !== 2 + attachments.length * ATTACHMENT_TEXT_INPUT_COUNT ||
    inputs[0] !== message.content ||
    inputs[1] !== message.hiddenContext
  ) {
    return false
  }
  for (let index = 0; index < attachments.length; index += 1) {
    const a = attachments[index]
    const offset = 2 + index * ATTACHMENT_TEXT_INPUT_COUNT
    if (
      inputs[offset] !== a.type ||
      inputs[offset + 1] !== a.fileName ||
      inputs[offset + 2] !== a.mimeType ||
      inputs[offset + 3] !== a.ocrResult?.text
    ) {
      return false
    }
  }
  return true
}

/** 10 + content + hidden context + non-image attachment descriptors, before calibration. */
export const estimateChatMessageRawTextTokenCount = (message: ChatMessage): number => {
  if (typeof message !== 'object' || message === null) {
    return computeChatMessageRawTextTokenCount(message)
  }
  const cached = rawTextTokenCache.get(message)
  if (cached && rawTextTokenInputsMatch(message, cached.inputs)) {
    return cached.text
  }
  const text = computeChatMessageRawTextTokenCount(message)
  rawTextTokenCache.set(message, { inputs: collectRawTextTokenInputs(message), text })
  return text
}

const breakdownFromRawTokens = (
  rawText: number,
  rawImage: number,
  calibration?: ChatContextTokenCalibration
) => {
  const textTokens = Math.ceil(rawText * multiplier(calibration?.textRatios))
  const imageTokens = Math.ceil(rawImage * multiplier(calibration?.imageRatios))
  return {
    textTokens,
    imageTokens,
    totalTokens: Math.max(
      textTokens + imageTokens,
      Math.ceil((rawText + rawImage) * multiplier(calibration?.aggregateRatios))
    )
  }
}

/**
 * Same result as estimateChatMessagesTokenBreakdown(imageMessages), for callers whose
 * imageMessages are copies of textMessages that differ only in their image attachments (the
 * image history policy). The text term is read from the originals, so their cache entries are
 * reused instead of re-estimating every copied message.
 */
export const estimateChatMessagesTokenBreakdownFromParts = (
  textMessages: readonly ChatMessage[],
  imageMessages: readonly ChatMessage[],
  calibration?: ChatContextTokenCalibration
) => {
  const rawImage = imageMessages.reduce(
    (sum, message) => sum + estimateChatMessageImageTokenCount(message),
    0
  )
  const rawText = textMessages.reduce(
    (sum, message) => sum + estimateChatMessageRawTextTokenCount(message),
    0
  )
  return breakdownFromRawTokens(rawText, rawImage, calibration)
}

export const estimateChatMessagesTokenBreakdown = (
  messages: readonly ChatMessage[],
  calibration?: ChatContextTokenCalibration
) => estimateChatMessagesTokenBreakdownFromParts(messages, messages, calibration)
